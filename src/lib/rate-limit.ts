import { sql } from "drizzle-orm";
import { TRPCError } from "@trpc/server";

import { db } from "@/db";
import { rateLimit } from "@/db/schema";

const MINUTE = 60;
const HOUR = 60 * MINUTE;

/** Per user limits for calls that cost money or do heavy work. */
export const PROCEDURE_LIMITS: Record<string, { max: number; window: number }> = {
  "agents.create": { max: 30, window: HOUR },
  "meetings.create": { max: 30, window: HOUR },
  "meetings.createSeries": { max: 10, window: HOUR },
  "meetings.updateSeriesFuture": { max: 10, window: HOUR },
  "meetings.retrySummaryProcessing": { max: 5, window: HOUR },
  "meetings.generateToken": { max: 30, window: MINUTE },
  "meetings.generateChatToken": { max: 30, window: MINUTE },
  "meetings.getTranscript": { max: 60, window: MINUTE },
  "meetings.getSpeakerAnalytics": { max: 60, window: MINUTE },
  "meetings.requestMediaAccess": { max: 30, window: MINUTE },
  "retention.requestExport": { max: 10, window: HOUR },
  "retention.exportComplianceReport": { max: 10, window: HOUR },
  "retention.previewRetentionSweep": { max: 10, window: MINUTE },
  "retention.runRetentionSweep": { max: 5, window: HOUR },
  "webhooks.createSubscription": { max: 20, window: HOUR },
  "webhooks.retryDelivery": { max: 30, window: MINUTE },
  "webhooks.bulkRetryDeliveries": { max: 5, window: MINUTE },
  "webhooks.exportDeliveries": { max: 10, window: MINUTE },
};

/**
 * Fixed window counter in the shared rate limit table, so the limit holds
 * across server instances. A database failure refuses the call.
 */
export async function enforceRateLimit(
  path: string,
  userId: string,
  database: Pick<typeof db, "insert"> = db,
  now = Date.now()
) {
  const limit = PROCEDURE_LIMITS[path];
  if (!limit) return;

  const key = `trpc:${path}:${userId}`;
  const expired = sql`${rateLimit.lastRequest} <= ${now - limit.window * 1000}`;
  const [row] = await database
    .insert(rateLimit)
    .values({ id: key, key, count: 1, lastRequest: now })
    .onConflictDoUpdate({
      target: rateLimit.key,
      set: {
        // lastRequest holds the start of the window.
        count: sql`case when ${expired} then 1 else ${rateLimit.count} + 1 end`,
        lastRequest: sql`case when ${expired} then ${now}::bigint else ${rateLimit.lastRequest} end`,
      },
    })
    .returning({ count: rateLimit.count });

  if (row.count > limit.max) {
    throw new TRPCError({
      code: "TOO_MANY_REQUESTS",
      message: "Too many requests. Please try again later.",
    });
  }
}
