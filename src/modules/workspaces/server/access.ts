import { and, eq } from "drizzle-orm";
import { TRPCError } from "@trpc/server";
import { db } from "@/db";
import { workspaces, workspaceMembers } from "@/db/schema";
import { hasWorkspacePermission, type WorkspacePermission } from "./permissions";

export async function ensurePersonalWorkspace(userId: string) {
  const id = "personal:" + userId;
  await db.insert(workspaces).values({ id, name: "Personal", personalUserId: userId }).onConflictDoNothing();
  const [workspace] = await db.select().from(workspaces).where(eq(workspaces.personalUserId, userId));
  if (!workspace) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "Personal workspace unavailable" });
  await db.insert(workspaceMembers).values({ workspaceId: workspace.id, userId, role: "owner" }).onConflictDoNothing();
  return workspace.id;
}

export async function requireWorkspacePermission(userId: string, workspaceId: string, permission: WorkspacePermission) {
  const [membership] = await db.select().from(workspaceMembers).where(and(eq(workspaceMembers.workspaceId, workspaceId), eq(workspaceMembers.userId, userId)));
  if (!membership || !hasWorkspacePermission(membership.role, permission)) {
    throw new TRPCError({ code: "FORBIDDEN", message: "Workspace access denied" });
  }
  return membership;
}
