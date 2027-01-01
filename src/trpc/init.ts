import { personalWorkspaceId, requireWorkspacePermission, WORKSPACE_COOKIE } from "@/modules/workspaces/server/access";
import type { WorkspacePermission } from "@/modules/workspaces/server/permissions";
import { auth } from "@/lib/auth";
import { initTRPC, TRPCError } from "@trpc/server";
import { cookies, headers } from "next/headers";
import { cache } from "react";
export const createTRPCContext = cache(async () => {
  /**
   * @see: https://trpc.io/docs/server/context
   */
  return { userId: "user_123" };
});
// Avoid exporting the entire t-object
// since it's not very descriptive.
// For instance, the use of a t variable
// is common in i18n libraries.
const t = initTRPC.create({
  /**
   * @see https://trpc.io/docs/server/data-transformers
   */
  // transformer: superjson,
});
// Base router and procedure helpers
export const createTRPCRouter = t.router;
export const createCallerFactory = t.createCallerFactory;
export const baseProcedure = t.procedure;
export const protectedProcedure = baseProcedure.use(async ({ ctx, next }) => {
  const session = await auth.api.getSession({
    headers: await headers(),
  });

  if (!session) {
    throw new TRPCError({ code: "UNAUTHORIZED", message: "Unauthorized" });
  }

  return next({
    ctx: {
      ...ctx,
      auth: session
    },
  });
});


// Workspace choice is untrusted; a current DB membership is mandatory on every call.
export const workspaceProcedure = (permission: WorkspacePermission) => protectedProcedure.use(async ({ ctx, next }) => {
  const workspaceId = (await cookies()).get(WORKSPACE_COOKIE)?.value ?? personalWorkspaceId(ctx.auth.user.id);
  const workspace = await requireWorkspacePermission(ctx.auth.user.id, workspaceId, permission);
  return next({ ctx: { ...ctx, workspace } });
});
