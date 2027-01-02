import { TRPCError } from "@trpc/server";
import { and, eq, sql } from "drizzle-orm";

import { db } from "@/db";
import { usageLimits } from "@/db/schema";
import {
  consumeUsageLimit,
  DAILY_WINDOW_MS,
  getUsageLimitConfig,
  type UsageLimitAction,
  type UsageLimitStore,
} from "@/lib/usage-limits-core";

export * from "@/lib/usage-limits-core";

export function createPgUsageLimitStore(dbClient: typeof db = db): UsageLimitStore {
  return {
    async tryConsume({ scopeKey, action, limit, windowMs }) {
      const nowExpr = sql`now()`;
      const cutoffExpr =
        windowMs === null
          ? null
          : sql`now() - (${windowMs} * interval '1 millisecond')`;

      const result =
        cutoffExpr === null
          ? await dbClient
              .insert(usageLimits)
              .values({
                scopeKey,
                action,
                windowStart: nowExpr,
                count: 1,
                updatedAt: nowExpr,
              })
              .onConflictDoUpdate({
                target: [usageLimits.scopeKey, usageLimits.action],
                set: {
                  count: sql`${usageLimits.count} + 1`,
                  updatedAt: nowExpr,
                },
                setWhere: sql`${usageLimits.count} < ${limit}`,
              })
              .returning({
                count: usageLimits.count,
                windowStart: usageLimits.windowStart,
              })
          : await dbClient
              .insert(usageLimits)
              .values({
                scopeKey,
                action,
                windowStart: nowExpr,
                count: 1,
                updatedAt: nowExpr,
              })
              .onConflictDoUpdate({
                target: [usageLimits.scopeKey, usageLimits.action],
                set: {
                  count: sql`CASE WHEN ${usageLimits.windowStart} <= ${cutoffExpr} THEN 1 ELSE ${usageLimits.count} + 1 END`,
                  windowStart: sql`CASE WHEN ${usageLimits.windowStart} <= ${cutoffExpr} THEN ${nowExpr} ELSE ${usageLimits.windowStart} END`,
                  updatedAt: nowExpr,
                },
                setWhere: sql`${usageLimits.windowStart} <= ${cutoffExpr} OR ${usageLimits.count} < ${limit}`,
              })
              .returning({
                count: usageLimits.count,
                windowStart: usageLimits.windowStart,
              });

      return result[0] ?? null;
    },

    async getCurrent(scopeKey, action) {
      const [row] = await dbClient
        .select({
          count: usageLimits.count,
          windowStart: usageLimits.windowStart,
        })
        .from(usageLimits)
        .where(
          and(
            eq(usageLimits.scopeKey, scopeKey),
            eq(usageLimits.action, action)
          )
        );
      return row ?? null;
    },
  };
}

const pgUsageLimitStore = createPgUsageLimitStore();

async function enforceLimit(params: {
  scopeKey: string;
  action: UsageLimitAction;
  limit: number;
  windowMs: number | null;
  message: string;
}) {
  const result = await consumeUsageLimit(pgUsageLimitStore, {
    scopeKey: params.scopeKey,
    action: params.action,
    limit: params.limit,
    windowMs: params.windowMs,
  });

  if (!result.allowed) {
    throw new TRPCError({
      code: "TOO_MANY_REQUESTS",
      message: params.message,
    });
  }

  return result;
}

export async function enforceDailyMeetingCreateLimit(userId: string) {
  const { dailyMeetingsLimit } = getUsageLimitConfig();
  return enforceLimit({
    scopeKey: `user:${userId}`,
    action: "meetings.create",
    limit: dailyMeetingsLimit,
    windowMs: DAILY_WINDOW_MS,
    message: `Daily meeting creation limit reached (${dailyMeetingsLimit} per 24 hours). Please try again later.`,
  });
}

export async function enforceDailyTaskSuggestionLimit(userId: string) {
  const { dailyTaskSuggestionsLimit } = getUsageLimitConfig();
  return enforceLimit({
    scopeKey: `user:${userId}`,
    action: "tasks.suggestFromSummary",
    limit: dailyTaskSuggestionsLimit,
    windowMs: DAILY_WINDOW_MS,
    message: `Daily AI task suggestion limit reached (${dailyTaskSuggestionsLimit} per 24 hours). Please try again later.`,
  });
}

export async function enforceMeetingSummaryRetryLimit(meetingId: string) {
  const { maxSummaryRetriesPerMeeting } = getUsageLimitConfig();
  return enforceLimit({
    scopeKey: `meeting:${meetingId}`,
    action: "meetings.retrySummaryProcessing",
    limit: maxSummaryRetriesPerMeeting,
    windowMs: null,
    message: `Maximum summary retries reached for this meeting (${maxSummaryRetriesPerMeeting}).`,
  });
}
