import { and, eq } from "drizzle-orm";
import { nanoid } from "nanoid";
import { cookies } from "next/headers";
import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { db } from "@/db";
import { user, workspaces, workspaceMembers } from "@/db/schema";
import { createTRPCRouter, protectedProcedure } from "@/trpc/init";
import { ensurePersonalWorkspace, personalWorkspaceId, requireWorkspacePermission, WORKSPACE_COOKIE } from "./access";
import { canChangeMember } from "./permissions";

export const workspacesRouter = createTRPCRouter({
  list: protectedProcedure.query(async ({ ctx }) => {
    const actor = ctx.auth.user.id;
    const personal = personalWorkspaceId(actor);
    const load = () => db.select({ id: workspaces.id, name: workspaces.name, personalUserId: workspaces.personalUserId, role: workspaceMembers.role })
      .from(workspaceMembers).innerJoin(workspaces, eq(workspaces.id, workspaceMembers.workspaceId))
      .where(eq(workspaceMembers.userId, actor));
    let items = await load();
    if (!items.some(w => w.id === personal)) {
      await ensurePersonalWorkspace(actor);
      items = await load();
    }
    const selected = (await cookies()).get(WORKSPACE_COOKIE)?.value ?? personal;
    return { items, selected };
  }),
  select: protectedProcedure.input(z.object({ id: z.string().min(1).max(200) })).mutation(async ({ ctx, input }) => {
    await requireWorkspacePermission(ctx.auth.user.id, input.id, "view");
    (await cookies()).set(WORKSPACE_COOKIE, input.id, { httpOnly: true, sameSite: "lax", secure: process.env.NODE_ENV === "production", path: "/" });
    return { id: input.id };
  }),
  create: protectedProcedure.input(z.object({ name: z.string().trim().min(1).max(80) })).mutation(async ({ ctx, input }) => {
    const actor = ctx.auth.user.id;
    const id = "org:" + nanoid();
    await db.transaction(async tx => {
      await tx.insert(workspaces).values({ id, name: input.name, ownerUserId: actor });
      await tx.insert(workspaceMembers).values({ workspaceId: id, userId: actor, role: "owner" });
    });
    return { id };
  }),
  members: protectedProcedure.input(z.object({ workspaceId: z.string().min(1).max(200) })).query(async ({ ctx, input }) => {
    const workspace = await requireWorkspacePermission(ctx.auth.user.id, input.workspaceId, "members");
    return db.select({
      userId: user.id, name: user.name, email: user.email, role: workspaceMembers.role,
    }).from(workspaceMembers).innerJoin(user, eq(user.id, workspaceMembers.userId))
      .where(eq(workspaceMembers.workspaceId, workspace.id));
  }),
  setMember: protectedProcedure.input(z.object({
    workspaceId: z.string().min(1).max(200),
    email: z.string().trim().email().max(254), role: z.enum(["admin", "member", "viewer"]),
  })).mutation(async ({ ctx, input }) => {
    const workspace = await requireWorkspacePermission(ctx.auth.user.id, input.workspaceId, "members");
    if (workspace.personalUserId) throw new TRPCError({ code: "FORBIDDEN", message: "Personal workspaces cannot be shared" });
    return db.transaction(async tx => {
      await tx.select({ id: workspaces.id }).from(workspaces).where(eq(workspaces.id, workspace.id)).for("update");
      const [actor] = await tx.select().from(workspaceMembers).where(and(eq(workspaceMembers.workspaceId, workspace.id), eq(workspaceMembers.userId, ctx.auth.user.id)));
      const [target] = await tx.select({ id: user.id }).from(user).where(and(eq(user.email, input.email), eq(user.emailVerified, true)));
      if (!target) throw new TRPCError({ code: "NOT_FOUND", message: "Verified account not found" });
      const [current] = await tx.select().from(workspaceMembers).where(and(eq(workspaceMembers.workspaceId, workspace.id), eq(workspaceMembers.userId, target.id)));
      if (!canChangeMember(actor?.role, current?.role, input.role) || target.id === workspace.ownerUserId) throw new TRPCError({ code: "FORBIDDEN", message: "Cannot change this role" });
      await tx.insert(workspaceMembers).values({ workspaceId: workspace.id, userId: target.id, role: input.role })
        .onConflictDoUpdate({ target: [workspaceMembers.workspaceId, workspaceMembers.userId], set: { role: input.role } });
      return { ok: true };
    });
  }),
  removeMember: protectedProcedure.input(z.object({ workspaceId: z.string().min(1).max(200), userId: z.string().min(1) })).mutation(async ({ ctx, input }) => {
    const workspace = await requireWorkspacePermission(ctx.auth.user.id, input.workspaceId, "members");
    if (workspace.personalUserId) throw new TRPCError({ code: "FORBIDDEN", message: "Personal membership cannot change" });
    return db.transaction(async tx => {
      await tx.select({ id: workspaces.id }).from(workspaces).where(eq(workspaces.id, workspace.id)).for("update");
      const [actor] = await tx.select().from(workspaceMembers).where(and(eq(workspaceMembers.workspaceId, workspace.id), eq(workspaceMembers.userId, ctx.auth.user.id)));
      const [target] = await tx.select().from(workspaceMembers).where(and(eq(workspaceMembers.workspaceId, workspace.id), eq(workspaceMembers.userId, input.userId)));
      if (!target || !canChangeMember(actor?.role, target.role, null) || input.userId === workspace.ownerUserId) throw new TRPCError({ code: "FORBIDDEN", message: "Cannot remove this member" });
      await tx.delete(workspaceMembers).where(and(eq(workspaceMembers.workspaceId, workspace.id), eq(workspaceMembers.userId, input.userId)));
      return { ok: true };
    });
  }),
});
