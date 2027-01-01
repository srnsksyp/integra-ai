import type { MeetingGetOne } from "../types";

export const SUMMARY_FAILURE_MESSAGE = "Summary generation failed. Please retry.";
export const TRANSCRIPT_TIMEOUT_MESSAGE =
  "Transcript was not received in time. Transcription may have been disabled or failed — if a transcript becomes available later, processing will resume or can be retried.";

export const PROCESSING_TIMEOUT_MS = 30 * 60 * 1000;
// Allow a claimed summary run time for provider/model retries before recovery.
export const SUMMARY_RUN_TIMEOUT_MS = 60 * 60 * 1000;

export const RETRYABLE_FAILURE_MESSAGES = [
  SUMMARY_FAILURE_MESSAGE,
  TRANSCRIPT_TIMEOUT_MESSAGE,
] as const;

export function isTranscriptTimeoutFailure(
  meeting: Pick<MeetingGetOne, "status" | "summary">
) {
  return (
    meeting.status === "cancelled" &&
    meeting.summary === TRANSCRIPT_TIMEOUT_MESSAGE
  );
}

export function isFailedProcessingState(
  meeting: Pick<MeetingGetOne, "status" | "summary">
) {
  return (
    meeting.status === "cancelled" &&
    (meeting.summary === SUMMARY_FAILURE_MESSAGE ||
      meeting.summary === TRANSCRIPT_TIMEOUT_MESSAGE)
  );
}

export function canRetrySummary(
  meeting: Pick<MeetingGetOne, "status" | "summary"> & {
    transcriptUrl?: string | null;
    hasTranscript?: boolean;
  }
) {
  const hasTranscript =
    meeting.hasTranscript !== undefined
      ? meeting.hasTranscript
      : Boolean(meeting.transcriptUrl?.trim());
  return isFailedProcessingState(meeting) && hasTranscript;
}

export interface StuckMeetingCandidate {
  status: string;
  transcriptUrl: string | null;
  endedAt: Date | string | null;
  updatedAt?: Date | string | null;
}

function toTimestamp(value: Date | string | null | undefined): number | null {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  const time = date.getTime();
  return Number.isNaN(time) ? null : time;
}

export function isMeetingStuckInProcessing(
  meeting: StuckMeetingCandidate,
  now: Date = new Date(),
  timeoutMs: number = PROCESSING_TIMEOUT_MS
): boolean {
  if (meeting.status !== "processing") return false;
  if (meeting.transcriptUrl && meeting.transcriptUrl.trim() !== "") return false;

  const refTimestamp = toTimestamp(meeting.endedAt) ?? toTimestamp(meeting.updatedAt);
  if (refTimestamp === null) return false;

  return now.getTime() - refTimestamp >= timeoutMs;
}

export type TranscriptReadyDecision =
  | { action: "process"; fromStatus: "processing" | "active" | "cancelled" }
  | { action: "ignore" };

/**
 * Determines how a `call.transcription_ready` webhook should transition a
 * meeting based on its current status and summary marker.
 */
export function resolveTranscriptReadyTransition(
  meeting: Pick<MeetingGetOne, "status" | "summary"> & {
    transcriptUrl?: string | null;
  }
): TranscriptReadyDecision {
  if (meeting.status === "processing") {
    if (meeting.transcriptUrl && meeting.transcriptUrl.trim() !== "") {
      return { action: "ignore" };
    }
    return { action: "process", fromStatus: "processing" };
  }
  if (meeting.status === "active") {
    return { action: "process", fromStatus: "active" };
  }
  if (isTranscriptTimeoutFailure(meeting)) {
    return { action: "process", fromStatus: "cancelled" };
  }
  return { action: "ignore" };
}
