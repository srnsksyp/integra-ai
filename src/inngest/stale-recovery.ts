export const SUMMARY_FAILURE_MESSAGE = "Summary generation failed. Please retry.";
export const TRANSCRIPT_MISSING_MESSAGE =
  "Meeting ended without a transcript; automatic processing timed out.";

export const STALE_ACTIVE_THRESHOLD_MS = 2 * 60 * 60 * 1000; // 2 hours
export const STALE_PROCESSING_THRESHOLD_MS = 20 * 60 * 1000; // 20 minutes

export function isMeetingStale(
  referenceDate: Date | string | null | undefined,
  now: Date,
  thresholdMs: number
): boolean {
  if (!referenceDate) return false;
  const ts =
    referenceDate instanceof Date
      ? referenceDate.getTime()
      : new Date(referenceDate).getTime();
  if (Number.isNaN(ts)) return false;
  return now.getTime() - ts >= thresholdMs;
}

export type StaleActiveDecision =
  | { action: "skip" }
  | { action: "transition_processing"; nextStatus: "processing" }
  | { action: "cancel"; nextStatus: "cancelled"; summary: string };

export function decideStaleActiveAction(params: {
  startedAt?: Date | string | null;
  updatedAt?: Date | string | null;
  transcriptUrl?: string | null;
  callEnded: boolean;
  activeParticipants: number;
  now?: Date;
  thresholdMs?: number;
}): StaleActiveDecision {
  const now = params.now ?? new Date();
  const thresholdMs = params.thresholdMs ?? STALE_ACTIVE_THRESHOLD_MS;
  const ref = params.startedAt ?? params.updatedAt;

  if (!isMeetingStale(ref, now, thresholdMs)) {
    return { action: "skip" };
  }

  if (!params.callEnded && params.activeParticipants > 0) {
    return { action: "skip" };
  }

  if (params.transcriptUrl && params.transcriptUrl.trim().length > 0) {
    return { action: "transition_processing", nextStatus: "processing" };
  }

  return {
    action: "cancel",
    nextStatus: "cancelled",
    summary: TRANSCRIPT_MISSING_MESSAGE,
  };
}

export type StaleProcessingDecision =
  | { action: "skip" }
  | { action: "complete"; nextStatus: "completed" }
  | { action: "mark_retryable_failure"; nextStatus: "cancelled"; summary: string }
  | { action: "cancel_no_transcript"; nextStatus: "cancelled"; summary: string };

export function decideStaleProcessingAction(params: {
  endedAt?: Date | string | null;
  updatedAt?: Date | string | null;
  transcriptUrl?: string | null;
  summary?: string | null;
  now?: Date;
  thresholdMs?: number;
}): StaleProcessingDecision {
  const now = params.now ?? new Date();
  const thresholdMs = params.thresholdMs ?? STALE_PROCESSING_THRESHOLD_MS;
  const ref = params.endedAt ?? params.updatedAt;

  if (!isMeetingStale(ref, now, thresholdMs)) {
    return { action: "skip" };
  }

  const trimmedSummary = params.summary?.trim() ?? "";
  if (trimmedSummary && trimmedSummary !== SUMMARY_FAILURE_MESSAGE) {
    return { action: "complete", nextStatus: "completed" };
  }

  if (params.transcriptUrl && params.transcriptUrl.trim().length > 0) {
    return {
      action: "mark_retryable_failure",
      nextStatus: "cancelled",
      summary: SUMMARY_FAILURE_MESSAGE,
    };
  }

  return {
    action: "cancel_no_transcript",
    nextStatus: "cancelled",
    summary: TRANSCRIPT_MISSING_MESSAGE,
  };
}
