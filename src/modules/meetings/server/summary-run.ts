import { and, eq, isNotNull, isNull, lte, sql } from "drizzle-orm";
import { meetings } from "@/db/schema";
import type { SummaryProcessingEvent } from "@/inngest/summary-processing-event";
import { SUMMARY_RUN_TIMEOUT_MS } from "../utils/summary-processing";

/** Only the currently claimed job may read or overwrite a summary.
 * Signed transcript URLs can refresh without changing the run identity.
 */
export function summaryRunWhere(data: SummaryProcessingEvent) {
  return and(
    eq(meetings.id, data.meetingId),
    eq(meetings.status, "processing"),
    isNull(meetings.transcriptPurgedAt),
    isNull(meetings.redactedAt),
    data.runId !== undefined ? eq(meetings.summaryRunId, data.runId) : isNull(meetings.summaryRunId)
  );
}


/** The read snapshot, owner and completed status must still match atomically. */
export function regenerationClaimWhere(data: {
  meetingId: string;
  userId: string;
  transcriptUrl: string;
  previousRunId: string | null;
}) {
  return and(
    eq(meetings.id, data.meetingId),
    eq(meetings.userId, data.userId),
    eq(meetings.status, "completed"),
    eq(meetings.transcriptUrl, data.transcriptUrl),
    isNull(meetings.transcriptPurgedAt),
    isNull(meetings.redactedAt),
    data.previousRunId === null
      ? isNull(meetings.summaryRunId)
      : eq(meetings.summaryRunId, data.previousRunId)
  );
}

/** A bounded recovery window for claimed runs whose dispatch or failure write
 * never completed. Use last update (not the original meeting end time).
 */
export function staleSummaryRunWhere(now: Date) {
  return and(
    eq(meetings.status, "processing"),
    isNotNull(meetings.summaryRunId),
    isNotNull(meetings.transcriptUrl),
    sql`btrim(${meetings.transcriptUrl}) <> ''`,
    isNull(meetings.transcriptPurgedAt),
    isNull(meetings.redactedAt),
    lte(meetings.updatedAt, new Date(now.getTime() - SUMMARY_RUN_TIMEOUT_MS))
  );
}
