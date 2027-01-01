import { and, eq, sql } from "drizzle-orm";
import { TRPCError } from "@trpc/server";
import { db } from "@/db";
import { meetings, workspaces, workspaceMembers } from "@/db/schema";
import { hasWorkspacePermission, type WorkspacePermission } from "./permissions";

export const WORKSPACE_COOKIE = "integra-workspace";
export const personalWorkspaceId = (userId: string) => "personal:" + userId;

export async function ensurePersonalWorkspace(userId: string) {
  const id = personalWorkspaceId(userId);
  await db.transaction(async tx => {
    await tx.insert(workspaces).values({ id, name: "Personal", ownerUserId: userId, personalUserId: userId }).onConflictDoNothing();
    await tx.insert(workspaceMembers).values({ workspaceId: id, userId, role: "owner" }).onConflictDoNothing();
  });
  return id;
}

async function membership(userId: string, workspaceId: string) {
  const [row] = await db.select({ id: workspaces.id, name: workspaces.name, ownerUserId: workspaces.ownerUserId,
    personalUserId: workspaces.personalUserId, role: workspaceMembers.role })
    .from(workspaceMembers).innerJoin(workspaces, eq(workspaces.id, workspaceMembers.workspaceId))
    .where(and(eq(workspaceMembers.workspaceId, workspaceId), eq(workspaceMembers.userId, userId)));
  return row;
}
export async function requireWorkspacePermission(userId: string, workspaceId: string, permission: WorkspacePermission) {
  let row = await membership(userId, workspaceId);
  // Repair users created before deployment or during an interrupted signup only.
  if (!row && workspaceId === personalWorkspaceId(userId)) {
    await ensurePersonalWorkspace(userId);
    row = await membership(userId, workspaceId);
  }
  if (!row || !hasWorkspacePermission(row.role, permission)) {
    throw new TRPCError({ code: "FORBIDDEN", message: "Workspace access denied" });
  }
  return row;
}
export async function requireMeetingPermission(userId: string, workspaceId: string, meetingId: string, permission: WorkspacePermission) {
  const workspace = await requireWorkspacePermission(userId, workspaceId, permission);
  const [meeting] = await db.select({ id: meetings.id, userId: meetings.userId, status: meetings.status })
    .from(meetings).where(and(eq(meetings.id, meetingId), eq(meetings.workspaceId, workspace.id)));
  if (!meeting) throw new TRPCError({ code: "NOT_FOUND", message: "Meeting not found" });
  return { workspace, meeting };
}
export async function requireResourceMembership(userId: string, meetingId: string, permission: WorkspacePermission) {
  const [meeting] = await db.select({ workspaceId: meetings.workspaceId }).from(meetings).where(eq(meetings.id, meetingId));
  if (!meeting) throw new TRPCError({ code: "NOT_FOUND", message: "Meeting not found" });
  return requireWorkspacePermission(userId, meeting.workspaceId, permission);
}
// Correlated condition for writes after network calls.
export function membershipExists(userId: string, workspaceId: string, permission: WorkspacePermission) {
  const roles = (["owner", "admin", "member", "viewer"] as const).filter(role => hasWorkspacePermission(role, permission));
  return sql`exists (select 1 from workspace_members wm where wm.workspace_id = ${workspaceId} and wm.user_id = ${userId} and wm.role::text in (${sql.join(roles.map(role => sql`${role}`), sql`, `)}))`;
}

/**
 * Resolve a meeting link independently of the selected workspace. A caller
 * may learn the owning workspace only after its current view membership is
 * checked. Missing meetings and inaccessible meetings are indistinguishable.
 */
export async function resolveMeetingLinkWorkspace(userId: string, selectedWorkspaceId: string, meetingId: string) {
  try {
    const workspace = await requireResourceMembership(userId, meetingId, "view");
    return workspace.id === selectedWorkspaceId
      ? { status: "ready" as const }
      : { status: "switch" as const, workspaceId: workspace.id, workspaceName: workspace.name };
  } catch (error) {
    if (error instanceof TRPCError && (error.code === "FORBIDDEN" || error.code === "NOT_FOUND")) {
      throw new TRPCError({ code: "NOT_FOUND", message: "Meeting not found" });
    }
    throw error;
  }
}
