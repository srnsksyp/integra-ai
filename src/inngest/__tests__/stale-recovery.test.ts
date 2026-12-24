import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  decideStaleActiveAction,
  decideStaleProcessingAction,
  STALE_ACTIVE_THRESHOLD_MS,
  STALE_PROCESSING_THRESHOLD_MS,
  SUMMARY_FAILURE_MESSAGE,
  TRANSCRIPT_MISSING_MESSAGE,
} from "../stale-recovery";

describe("Inngest stale meeting recovery decisions", () => {
  const now = new Date("2026-12-06T12:00:00Z");

  it("skips active meetings below the staleness threshold or with live participants", () => {
    const recent = new Date(now.getTime() - STALE_ACTIVE_THRESHOLD_MS + 60_000);
    assert.deepEqual(
      decideStaleActiveAction({
        startedAt: recent,
        callEnded: true,
        activeParticipants: 0,
        now,
      }),
      { action: "skip" }
    );

    const old = new Date(now.getTime() - STALE_ACTIVE_THRESHOLD_MS - 60_000);
    assert.deepEqual(
      decideStaleActiveAction({
        startedAt: old,
        callEnded: false,
        activeParticipants: 2,
        now,
      }),
      { action: "skip" }
    );
  });

  it("reconciles stale ended/empty active meetings to processing or cancelled", () => {
    const old = new Date(now.getTime() - STALE_ACTIVE_THRESHOLD_MS - 60_000);

    assert.deepEqual(
      decideStaleActiveAction({
        startedAt: old,
        transcriptUrl: "https://example.com/t.jsonl",
        callEnded: true,
        activeParticipants: 0,
        now,
      }),
      { action: "transition_processing", nextStatus: "processing" }
    );

    assert.deepEqual(
      decideStaleActiveAction({
        startedAt: old,
        transcriptUrl: null,
        callEnded: false,
        activeParticipants: 0,
        now,
      }),
      {
        action: "cancel",
        nextStatus: "cancelled",
        summary: TRANSCRIPT_MISSING_MESSAGE,
      }
    );
  });

  it("reconciles stale processing meetings safely based on summary and transcriptUrl", () => {
    const recent = new Date(
      now.getTime() - STALE_PROCESSING_THRESHOLD_MS + 60_000
    );
    assert.deepEqual(
      decideStaleProcessingAction({ endedAt: recent, now }),
      { action: "skip" }
    );

    const old = new Date(now.getTime() - STALE_PROCESSING_THRESHOLD_MS - 60_000);
    assert.deepEqual(
      decideStaleProcessingAction({
        endedAt: old,
        summary: "### Overview\nDone",
        now,
      }),
      { action: "complete", nextStatus: "completed" }
    );

    assert.deepEqual(
      decideStaleProcessingAction({
        endedAt: old,
        transcriptUrl: "https://example.com/t.jsonl",
        summary: null,
        now,
      }),
      {
        action: "mark_retryable_failure",
        nextStatus: "cancelled",
        summary: SUMMARY_FAILURE_MESSAGE,
      }
    );

    assert.deepEqual(
      decideStaleProcessingAction({
        endedAt: old,
        transcriptUrl: null,
        summary: null,
        now,
      }),
      {
        action: "cancel_no_transcript",
        nextStatus: "cancelled",
        summary: TRANSCRIPT_MISSING_MESSAGE,
      }
    );
  });
});
