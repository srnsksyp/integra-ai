import { auth } from "@/lib/auth";
import { clientSafeMessage } from "@/lib/db-errors";
import { enforceRateLimit } from "@/lib/rate-limit";
import { initTRPC, TRPCError } from "@trpc/server";
import { headers } from "next/headers";
import { cache } from "react";
export const createTRPCContext = cache(async () => {
  /**
   * @see: https://trpc.io/docs/server/context
   */
  // The signed-in user comes from the session in protectedProcedure.
  return {};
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
  errorFormatter: ({ shape, error }) => ({
    ...shape,
    message: clientSafeMessage(error),
  }),
});
// Base router and procedure helpers
export const createTRPCRouter = t.router;
export const createCallerFactory = t.createCallerFactory;
export const baseProcedure = t.procedure;
export const protectedProcedure = baseProcedure.use(async ({ ctx, next, path }) => {
  const session = await auth.api.getSession({
    headers: await headers(),
  });

  if (!session) {
    throw new TRPCError({ code: "UNAUTHORIZED", message: "Unauthorized" });
  }

  await enforceRateLimit(path, session.user.id);

  return next({
    ctx: {
      ...ctx,
      auth: session
    },
  });
});
