import { describe, it } from "node:test";
import assert from "node:assert/strict";

import type {
  DeletionRequestStatus,
  DeletionScope,
  RetentionPolicyConfig,
} from "../../types";
import {
  cancelDeletionRequest,
  dispatchRetentionPolicySweeps,
  executeDeletionRequest,
  runRetentionSweepForPolicy,
  type AuditLogInput,
  type DeletionRequestRecord,
  type MeetingAssetRedactionPatch,
  type RetentionDeletionStore,
  type StreamAssetDeleter,
} from "../deletion-executor";
import {
  createInitialStepStates,
  type RetentionCandidateMeeting,
} from "../policy-logic";

interface InMemoryHarness {
  meetings: Map<string, RetentionCandidateMeeting & { userId: string; summary: string | null }>;
  requests: Map<string, DeletionRequestRecord>;
  audits: AuditLogInput[];
  providerCalls: string[];
  store: RetentionDeletionStore;
}

function createTestHarness(initialNow = new Date("2026-12-28T00:00:00.000Z")): InMemoryHarness {
  const meetings = new Map<
    string,
    RetentionCandidateMeeting & { userId: string; summary: string | null }
  >();
  const requests = new Map<string, DeletionRequestRecord>();
  const audits: AuditLogInput[] = [];
  const providerCalls: string[] = [];
  let seq = 1;

  const store: RetentionDeletionStore = {
    async getDeletionRequest(id, userId) {
      const req = requests.get(id);
      return req && req.userId === userId ? structuredClone(req) : null;
    },
    async claimDeletionRequest(id, userId) {
      const req = requests.get(id);
      if (
        !req ||
        req.userId !== userId ||
        (req.status !== "pending" &&
          req.status !== "partial_failure" &&
          req.status !== "failed")
      ) {
        return null;
      }
      req.status = "in_progress";
      req.attemptCount += 1;
      req.updatedAt = initialNow;
      return structuredClone(req);
    },
    async updateDeletionRequest(id, userId, patch) {
      const req = requests.get(id);
      if (!req || req.userId !== userId) {
        throw new Error("Request not found");
      }
      if (patch.status !== undefined) req.status = patch.status;
      if (patch.stepStates !== undefined) req.stepStates = patch.stepStates;
      if (patch.lastError !== undefined) req.lastError = patch.lastError;
      if (patch.completedAt !== undefined) req.completedAt = patch.completedAt;
      req.updatedAt = initialNow;
      return structuredClone(req);
    },
    async cancelDeletionRequestRecord(id, userId, cancelledBy, cancelledAt) {
      const req = requests.get(id);
      if (
        !req ||
        req.userId !== userId ||
        (req.status !== "pending" &&
          req.status !== "partial_failure" &&
          req.status !== "failed")
      ) {
        return null;
      }
      req.status = "cancelled";
      req.cancelledBy = cancelledBy;
      req.cancelledAt = cancelledAt;
      req.updatedAt = cancelledAt;
      return structuredClone(req);
    },
    async createOrFindRetentionRequest(input) {
      for (const req of requests.values()) {
        if (
          req.idempotencyKey === input.idempotencyKey &&
          req.userId === input.userId &&
          req.status !== "cancelled"
        ) {
          return { created: false, request: structuredClone(req) };
        }
      }
      for (const req of requests.values()) {
        if (
          req.userId === input.userId &&
          req.targetMeetingId === input.meetingId &&
          req.scope === input.scope &&
          (req.status === "pending" || req.status === "in_progress")
        ) {
          return { created: false, request: structuredClone(req) };
        }
      }
      const id = `req-${seq++}`;
      const record: DeletionRequestRecord = {
        id,
        userId: input.userId,
        meetingId: input.meetingId,
        targetMeetingId: input.meetingId,
        targetMeetingName: input.meetingName,
        scope: input.scope,
        trigger: "retention_policy",
        status: "pending",
        idempotencyKey: input.idempotencyKey,
        stepStates: input.stepStates,
        attemptCount: 0,
        lastError: null,
        reason: input.reason,
        scheduledFor: null,
        cancelledAt: null,
        cancelledBy: null,
        completedAt: null,
        createdAt: initialNow,
        updatedAt: initialNow,
      };
      requests.set(id, record);
      return { created: true, request: structuredClone(record) };
    },
    async getMeetingForDeletion(meetingId, userId) {
      const m = meetings.get(meetingId);
      return m && m.userId === userId ? structuredClone(m) : null;
    },
    async listCandidateMeetingsForUser(userId, options) {
      const limit = options?.limit ?? 100;
      const cursor = options?.cursor ?? null;
      const sorted = [...meetings.values()]
        .filter(
          (m) =>
            m.userId === userId &&
            (m.status === "completed" || m.status === "cancelled")
        )
        .sort((a, b) => {
          const diff = b.createdAt.getTime() - a.createdAt.getTime();
          if (diff !== 0) return diff;
          return b.id.localeCompare(a.id);
        })
        .filter((m) => {
          if (!cursor) return true;
          const time = m.createdAt.getTime();
          const cTime = cursor.createdAt.getTime();
          return time < cTime || (time === cTime && m.id < cursor.id);
        })
        .slice(0, limit);
      return sorted.map((m) => structuredClone(m));
    },
    async redactMeetingAssets(
      meetingId,
      userId,
      patch: MeetingAssetRedactionPatch
    ) {
      const m = meetings.get(meetingId);
      if (!m || m.userId !== userId || m.legalHold) return false;
      if ("transcriptUrl" in patch) m.transcriptUrl = null;
      if ("recordingUrl" in patch) m.recordingUrl = null;
      if ("summary" in patch) m.summary = null;
      if (patch.transcriptPurgedAt) m.transcriptPurgedAt = patch.transcriptPurgedAt;
      if (patch.recordingPurgedAt) m.recordingPurgedAt = patch.recordingPurgedAt;
      if (patch.redactedAt) m.redactedAt = patch.redactedAt;
      return true;
    },
    async deleteMeetingRow(meetingId, userId) {
      const m = meetings.get(meetingId);
      if (m && m.userId === userId && !m.legalHold) {
        meetings.delete(meetingId);
        return true;
      }
      return false;
    },
    async appendAuditLog(entry) {
      audits.push(entry);
    },
  };

  return { meetings, requests, audits, providerCalls, store };
}

function addManualRequest(
  harness: InMemoryHarness,
  {
    id = "manual-1",
    userId = "user-1",
    meetingId = "mtg-1",
    meetingName = "Design Review",
    scope = "meeting" as DeletionScope,
    status = "pending" as DeletionRequestStatus,
  } = {}
) {
  const req: DeletionRequestRecord = {
    id,
    userId,
    meetingId,
    targetMeetingId: meetingId,
    targetMeetingName: meetingName,
    scope,
    trigger: "manual",
    status,
    idempotencyKey: `manual:${id}`,
    stepStates: createInitialStepStates(scope),
    attemptCount: 0,
    lastError: null,
    reason: "Manual test",
    scheduledFor: null,
    cancelledAt: null,
    cancelledBy: null,
    completedAt: null,
    createdAt: new Date("2026-12-28T00:00:00.000Z"),
    updatedAt: new Date("2026-12-28T00:00:00.000Z"),
  };
  harness.requests.set(id, req);
  return req;
}

describe("manual deletion & asset redaction", () => {
  it("redacts transcript only and keeps recording and meeting row", async () => {
    const harness = createTestHarness();
    harness.meetings.set("mtg-1", {
      id: "mtg-1",
      userId: "user-1",
      name: "Design Review",
      status: "completed",
      legalHold: false,
      endedAt: new Date("2026-12-01T00:00:00.000Z"),
      createdAt: new Date("2026-12-01T00:00:00.000Z"),
      transcriptUrl: "https://stream/t.jsonl",
      recordingUrl: "https://stream/r.mp4",
      summary: "Summary text",
      transcriptPurgedAt: null,
      recordingPurgedAt: null,
      redactedAt: null,
    });
    addManualRequest(harness, { scope: "transcript" });

    const provider: StreamAssetDeleter = {
      async deleteTranscriptions(id) {
        harness.providerCalls.push(`transcript:${id}`);
        return { deletedCount: 1 };
      },
      async deleteRecordings(id) {
        harness.providerCalls.push(`recording:${id}`);
        return { deletedCount: 1 };
      },
      async deleteChatChannel(id) {
        harness.providerCalls.push(`chat:${id}`);
        return { deleted: true };
      },
      async deleteCall(id) {
        harness.providerCalls.push(`call:${id}`);
        return { deleted: true };
      },
    };

    const result = await executeDeletionRequest(
      { store: harness.store, provider },
      { requestId: "manual-1", userId: "user-1" }
    );

    assert.equal(result.claimed, true);
    assert.equal(result.request?.status, "completed");
    assert.deepEqual(harness.providerCalls, ["transcript:mtg-1"]);
    const m = harness.meetings.get("mtg-1")!;
    assert.equal(m.transcriptUrl, null);
    assert.ok(m.transcriptPurgedAt instanceof Date);
    assert.equal(m.recordingUrl, "https://stream/r.mp4");
    assert.ok(
      harness.audits.some((a) => a.action === "deletion_completed" && a.status === "success")
    );
  });

  it("removes all provider assets and meeting row for meeting scope", async () => {
    const harness = createTestHarness();
    harness.meetings.set("mtg-1", {
      id: "mtg-1",
      userId: "user-1",
      name: "Design Review",
      status: "completed",
      legalHold: false,
      endedAt: new Date("2026-12-01T00:00:00.000Z"),
      createdAt: new Date("2026-12-01T00:00:00.000Z"),
      transcriptUrl: "https://stream/t.jsonl",
      recordingUrl: "https://stream/r.mp4",
      summary: "Summary text",
      transcriptPurgedAt: null,
      recordingPurgedAt: null,
      redactedAt: null,
    });
    addManualRequest(harness, { scope: "meeting" });

    const provider: StreamAssetDeleter = {
      async deleteTranscriptions(id) {
        harness.providerCalls.push(`transcript:${id}`);
        return { deletedCount: 1 };
      },
      async deleteRecordings(id) {
        harness.providerCalls.push(`recording:${id}`);
        return { deletedCount: 1 };
      },
      async deleteChatChannel(id) {
        harness.providerCalls.push(`chat:${id}`);
        return { deleted: true };
      },
      async deleteCall(id) {
        harness.providerCalls.push(`call:${id}`);
        return { deleted: true };
      },
    };

    const result = await executeDeletionRequest(
      { store: harness.store, provider },
      { requestId: "manual-1", userId: "user-1" }
    );

    assert.equal(result.request?.status, "completed");
    assert.deepEqual(harness.providerCalls, [
      "transcript:mtg-1",
      "recording:mtg-1",
      "chat:mtg-1",
      "call:mtg-1",
    ]);
    assert.equal(harness.meetings.has("mtg-1"), false);
  });
});

describe("provider failure & partial failure recovery", () => {
  it("records partial_failure without deleting DB row and recovers cleanly on retry", async () => {
    const harness = createTestHarness();
    harness.meetings.set("mtg-1", {
      id: "mtg-1",
      userId: "user-1",
      name: "Board Sync",
      status: "completed",
      legalHold: false,
      endedAt: new Date("2026-12-01T00:00:00.000Z"),
      createdAt: new Date("2026-12-01T00:00:00.000Z"),
      transcriptUrl: "https://stream/t.jsonl",
      recordingUrl: "https://stream/r.mp4",
      summary: "Summary",
      transcriptPurgedAt: null,
      recordingPurgedAt: null,
      redactedAt: null,
    });
    addManualRequest(harness, { scope: "meeting" });

    let recordingFails = true;
    const provider: StreamAssetDeleter = {
      async deleteTranscriptions(id) {
        harness.providerCalls.push(`transcript:${id}`);
        return { deletedCount: 1 };
      },
      async deleteRecordings(id) {
        harness.providerCalls.push(`recording:${id}`);
        if (recordingFails) {
          throw new Error("Stream 503 unavailable");
        }
        return { deletedCount: 1 };
      },
      async deleteChatChannel(id) {
        harness.providerCalls.push(`chat:${id}`);
        return { deleted: true };
      },
      async deleteCall(id) {
        harness.providerCalls.push(`call:${id}`);
        return { deleted: true };
      },
    };

    const firstAttempt = await executeDeletionRequest(
      { store: harness.store, provider },
      { requestId: "manual-1", userId: "user-1" }
    );

    assert.equal(firstAttempt.request?.status, "partial_failure");
    assert.equal(
      firstAttempt.request?.stepStates.stream_transcription.status,
      "completed"
    );
    assert.equal(
      firstAttempt.request?.stepStates.stream_recording.status,
      "failed"
    );
    assert.equal(
      firstAttempt.request?.stepStates.stream_call.status,
      "pending"
    );
    assert.equal(
      firstAttempt.request?.stepStates.database.status,
      "pending"
    );
    assert.match(
      firstAttempt.request?.lastError ?? "",
      /Stream 503 unavailable/
    );
    // Meeting row must survive partial failure.
    assert.equal(harness.meetings.has("mtg-1"), true);
    assert.ok(
      harness.audits.some((a) => a.action === "deletion_partial_failure")
    );

    // Retry once Stream recovers: completed steps must not re-run!
    recordingFails = false;
    harness.providerCalls.length = 0;

    const retryAttempt = await executeDeletionRequest(
      { store: harness.store, provider },
      { requestId: "manual-1", userId: "user-1" }
    );

    assert.equal(retryAttempt.request?.status, "completed");
    assert.equal(retryAttempt.request?.attemptCount, 2);
    assert.equal(retryAttempt.request?.lastError, null);
    // Only failed/pending steps run on retry.
    assert.deepEqual(harness.providerCalls, [
      "recording:mtg-1",
      "call:mtg-1",
    ]);
    assert.equal(harness.meetings.has("mtg-1"), false);
  });

  it("redacts already-purged asset URLs on partial assets failure", async () => {
    const harness = createTestHarness();
    harness.meetings.set("mtg-1", {
      id: "mtg-1",
      userId: "user-1",
      name: "Asset Sync",
      status: "completed",
      legalHold: false,
      endedAt: new Date("2026-12-01T00:00:00.000Z"),
      createdAt: new Date("2026-12-01T00:00:00.000Z"),
      transcriptUrl: "https://stream/t.jsonl",
      recordingUrl: "https://stream/r.mp4",
      summary: "Summary",
      transcriptPurgedAt: null,
      recordingPurgedAt: null,
      redactedAt: null,
    });
    addManualRequest(harness, { scope: "assets" });

    const provider: StreamAssetDeleter = {
      async deleteTranscriptions() {
        return { deletedCount: 1 };
      },
      async deleteRecordings() {
        throw new Error("Stream timeout");
      },
      async deleteChatChannel() {
        return { deleted: true };
      },
      async deleteCall() {
        return { deleted: true };
      },
    };

    const res = await executeDeletionRequest(
      { store: harness.store, provider },
      { requestId: "manual-1", userId: "user-1" }
    );

    assert.equal(res.request?.status, "partial_failure");
    const meeting = harness.meetings.get("mtg-1")!;
    // Deleted transcription URL is cleared immediately; failed recording URL stays until retry.
    assert.equal(meeting.transcriptUrl, null);
    assert.equal(meeting.recordingUrl, "https://stream/r.mp4");
  });
});

describe("authorization, legal hold, and cancellation", () => {
  it("denies claiming or cancelling another user's request", async () => {
    const harness = createTestHarness();
    addManualRequest(harness, { userId: "user-1" });

    const provider: StreamAssetDeleter = {
      async deleteTranscriptions() {
        return { deletedCount: 0 };
      },
      async deleteRecordings() {
        return { deletedCount: 0 };
      },
      async deleteChatChannel() {
        return { deleted: false };
      },
      async deleteCall() {
        return { deleted: false };
      },
    };

    const execOther = await executeDeletionRequest(
      { store: harness.store, provider },
      { requestId: "manual-1", userId: "user-2" }
    );
    assert.equal(execOther.claimed, false);
    assert.equal(execOther.request, null);

    const cancelOther = await cancelDeletionRequest(
      { store: harness.store },
      { requestId: "manual-1", userId: "user-2", actorId: "user-2" }
    );
    assert.equal(cancelOther.cancelled, false);
    assert.equal(cancelOther.reason, "not_found");
  });

  it("blocks deletion when meeting is under legal hold", async () => {
    const harness = createTestHarness();
    harness.meetings.set("mtg-1", {
      id: "mtg-1",
      userId: "user-1",
      name: "Held Meeting",
      status: "completed",
      legalHold: true,
      endedAt: new Date("2026-10-01T00:00:00.000Z"),
      createdAt: new Date("2026-10-01T00:00:00.000Z"),
      transcriptUrl: "https://stream/t.jsonl",
      recordingUrl: "https://stream/r.mp4",
      summary: "Summary",
      transcriptPurgedAt: null,
      recordingPurgedAt: null,
      redactedAt: null,
    });
    addManualRequest(harness, { scope: "meeting" });

    const provider: StreamAssetDeleter = {
      async deleteTranscriptions() {
        harness.providerCalls.push("transcript");
        return { deletedCount: 1 };
      },
      async deleteRecordings() {
        harness.providerCalls.push("recording");
        return { deletedCount: 1 };
      },
      async deleteChatChannel() {
        harness.providerCalls.push("chat");
        return { deleted: true };
      },
      async deleteCall() {
        harness.providerCalls.push("call");
        return { deleted: true };
      },
    };

    const res = await executeDeletionRequest(
      { store: harness.store, provider },
      { requestId: "manual-1", userId: "user-1" }
    );

    assert.equal(res.request?.status, "failed");
    assert.match(res.request?.lastError ?? "", /legal hold/i);
    assert.deepEqual(harness.providerCalls, []);
    assert.equal(harness.meetings.has("mtg-1"), true);
    assert.ok(
      harness.audits.some((a) => a.action === "deletion_blocked_legal_hold")
    );
  });

  it("keeps partial failure retryable when asset redaction cleanup fails", async () => {
    const harness = createTestHarness();
    harness.meetings.set("mtg-1", {
      id: "mtg-1",
      userId: "user-1",
      name: "Board Sync",
      status: "completed",
      legalHold: false,
      endedAt: new Date("2026-12-01T00:00:00.000Z"),
      createdAt: new Date("2026-12-01T00:00:00.000Z"),
      transcriptUrl: "https://stream/t.jsonl",
      recordingUrl: "https://stream/r.mp4",
      summary: "Summary",
      transcriptPurgedAt: null,
      recordingPurgedAt: null,
      redactedAt: null,
    });
    addManualRequest(harness, { scope: "assets" });
    const failingStore: RetentionDeletionStore = {
      ...harness.store,
      async redactMeetingAssets() {
        throw new Error("translation cleanup failed");
      },
    };
    const provider: StreamAssetDeleter = {
      async deleteTranscriptions() {
        return { deletedCount: 1 };
      },
      async deleteRecordings() {
        throw new Error("Stream 503 unavailable");
      },
      async deleteChatChannel() {
        return { deleted: true };
      },
      async deleteCall() {
        return { deleted: true };
      },
    };
    const result = await executeDeletionRequest(
      { store: failingStore, provider },
      { requestId: "manual-1", userId: "user-1" }
    );
    assert.equal(result.request?.status, "partial_failure");
    assert.match(result.request?.lastError ?? "", /translation cleanup failed/);
    assert.equal(harness.requests.get("manual-1")?.status, "partial_failure");
  });

  it("cancels pending or partial_failure requests and rejects cancelling completed ones", async () => {
    const harness = createTestHarness();
    addManualRequest(harness, { id: "req-pending", status: "pending" });
    addManualRequest(harness, { id: "req-done", status: "completed" });

    const cancelled = await cancelDeletionRequest(
      { store: harness.store },
      { requestId: "req-pending", userId: "user-1", actorId: "user-1" }
    );
    assert.equal(cancelled.cancelled, true);
    assert.equal(cancelled.request?.status, "cancelled");
    assert.ok(harness.audits.some((a) => a.action === "deletion_cancelled"));

    const rejected = await cancelDeletionRequest(
      { store: harness.store },
      { requestId: "req-done", userId: "user-1", actorId: "user-1" }
    );
    assert.equal(rejected.cancelled, false);
    assert.equal(rejected.reason, "invalid_status");
  });
});

describe("retention sweep execution & idempotency", () => {
  it("executes retention policy, skips legal hold, and stays idempotent across re-runs", async () => {
    const now = new Date("2026-12-28T00:00:00.000Z");
    const harness = createTestHarness(now);

    // Expired & eligible
    harness.meetings.set("mtg-expired", {
      id: "mtg-expired",
      userId: "user-1",
      name: "Old Meeting",
      status: "completed",
      legalHold: false,
      endedAt: new Date("2026-11-01T00:00:00.000Z"),
      createdAt: new Date("2026-11-01T00:00:00.000Z"),
      transcriptUrl: "https://stream/t1.jsonl",
      recordingUrl: "https://stream/r1.mp4",
      summary: "Old summary",
      transcriptPurgedAt: null,
      recordingPurgedAt: null,
      redactedAt: null,
    });

    // Expired but under legal hold
    harness.meetings.set("mtg-held", {
      id: "mtg-held",
      userId: "user-1",
      name: "Held Meeting",
      status: "completed",
      legalHold: true,
      endedAt: new Date("2026-11-01T00:00:00.000Z"),
      createdAt: new Date("2026-11-01T00:00:00.000Z"),
      transcriptUrl: "https://stream/t2.jsonl",
      recordingUrl: "https://stream/r2.mp4",
      summary: "Held summary",
      transcriptPurgedAt: null,
      recordingPurgedAt: null,
      redactedAt: null,
    });

    // Not yet expired (10 days old vs 30 day policy)
    harness.meetings.set("mtg-recent", {
      id: "mtg-recent",
      userId: "user-1",
      name: "Recent Meeting",
      status: "completed",
      legalHold: false,
      endedAt: new Date("2026-12-18T00:00:00.000Z"),
      createdAt: new Date("2026-12-18T00:00:00.000Z"),
      transcriptUrl: "https://stream/t3.jsonl",
      recordingUrl: "https://stream/r3.mp4",
      summary: "Recent summary",
      transcriptPurgedAt: null,
      recordingPurgedAt: null,
      redactedAt: null,
    });

    const policy: RetentionPolicyConfig = {
      userId: "user-1",
      transcriptRetentionDays: 30,
      recordingRetentionDays: 30,
      autoDeleteEnabled: true,
      deletionMode: "redact_assets",
      requireExportBeforeDelete: false,
    };

    const provider: StreamAssetDeleter = {
      async deleteTranscriptions(id) {
        harness.providerCalls.push(`transcript:${id}`);
        return { deletedCount: 1 };
      },
      async deleteRecordings(id) {
        harness.providerCalls.push(`recording:${id}`);
        return { deletedCount: 1 };
      },
      async deleteChatChannel(id) {
        harness.providerCalls.push(`chat:${id}`);
        return { deleted: true };
      },
      async deleteCall(id) {
        harness.providerCalls.push(`call:${id}`);
        return { deleted: true };
      },
    };

    const firstSweep = await runRetentionSweepForPolicy(
      { store: harness.store, provider, now: () => now },
      policy
    );

    assert.equal(firstSweep.evaluated, 3);
    assert.equal(firstSweep.purged, 1);
    assert.equal(firstSweep.skippedLegalHold, 1);
    assert.equal(firstSweep.skipped, 1);
    assert.equal(harness.meetings.get("mtg-expired")?.transcriptUrl, null);
    assert.equal(harness.meetings.get("mtg-expired")?.recordingUrl, null);
    assert.equal(
      harness.meetings.get("mtg-held")?.transcriptUrl,
      "https://stream/t2.jsonl"
    );
    assert.equal(
      harness.meetings.get("mtg-recent")?.transcriptUrl,
      "https://stream/t3.jsonl"
    );

    // Second sweep must be completely idempotent (no additional Stream calls).
    harness.providerCalls.length = 0;
    const secondSweep = await runRetentionSweepForPolicy(
      { store: harness.store, provider, now: () => now },
      policy
    );

    assert.equal(secondSweep.purged, 0);
    assert.equal(secondSweep.skippedLegalHold, 1);
    assert.deepEqual(harness.providerCalls, []);
  });

  it("allows future sweeps to schedule a new request after a retention_policy request is cancelled", async () => {
    const now = new Date("2026-12-28T00:00:00.000Z");
    const harness = createTestHarness(now);

    harness.meetings.set("mtg-expired", {
      id: "mtg-expired",
      userId: "user-1",
      name: "Expired Meeting",
      status: "completed",
      legalHold: false,
      endedAt: new Date("2026-10-01T00:00:00.000Z"),
      createdAt: new Date("2026-10-01T00:00:00.000Z"),
      transcriptUrl: "https://stream/t1.jsonl",
      recordingUrl: null,
      summary: "Summary",
      transcriptPurgedAt: null,
      recordingPurgedAt: null,
      redactedAt: null,
    });

    const initial = await harness.store.createOrFindRetentionRequest({
      userId: "user-1",
      meetingId: "mtg-expired",
      meetingName: "Expired Meeting",
      scope: "transcript",
      idempotencyKey: "retention:user-1:mtg-expired:transcript",
      stepStates: createInitialStepStates("transcript"),
      reason: "Automatic retention policy",
    });
    assert.equal(initial.created, true);

    const cancelled = await cancelDeletionRequest(
      { store: harness.store, now: () => now },
      { requestId: initial.request.id, userId: "user-1", actorId: "user-1" }
    );
    assert.equal(cancelled.cancelled, true);

    const policy: RetentionPolicyConfig = {
      userId: "user-1",
      transcriptRetentionDays: 30,
      recordingRetentionDays: null,
      autoDeleteEnabled: true,
      deletionMode: "redact_assets",
      requireExportBeforeDelete: false,
    };

    const provider: StreamAssetDeleter = {
      async deleteTranscriptions(id) {
        harness.providerCalls.push(`transcript:${id}`);
        return { deletedCount: 1 };
      },
      async deleteRecordings() {
        return { deletedCount: 0 };
      },
      async deleteChatChannel() {
        return { deleted: false };
      },
      async deleteCall() {
        return { deleted: false };
      },
    };

    const sweep = await runRetentionSweepForPolicy(
      { store: harness.store, provider, now: () => now },
      policy
    );

    assert.equal(sweep.purged, 1);
    assert.deepEqual(harness.providerCalls, ["transcript:mtg-expired"]);
    assert.equal(harness.meetings.get("mtg-expired")?.transcriptUrl, null);
    assert.equal(harness.requests.size, 2);
  });

  it("aborts cleanly without modifying DB when legalHold is enabled mid-deletion (TOCTOU)", async () => {
    const now = new Date("2026-12-28T00:00:00.000Z");
    const harness = createTestHarness(now);

    harness.meetings.set("mtg-race", {
      id: "mtg-race",
      userId: "user-1",
      name: "TOCTOU Race Meeting",
      status: "completed",
      legalHold: false,
      endedAt: new Date("2026-11-01T00:00:00.000Z"),
      createdAt: new Date("2026-11-01T00:00:00.000Z"),
      transcriptUrl: "https://stream/t.jsonl",
      recordingUrl: "https://stream/r.mp4",
      summary: "Summary",
      transcriptPurgedAt: null,
      recordingPurgedAt: null,
      redactedAt: null,
    });
    addManualRequest(harness, { id: "race-1", meetingId: "mtg-race", scope: "meeting" });

    const provider: StreamAssetDeleter = {
      async deleteTranscriptions() {
        // Simulate admin enabling legal hold concurrently while Stream deletions run.
        harness.meetings.get("mtg-race")!.legalHold = true;
        return { deletedCount: 1 };
      },
      async deleteRecordings() {
        return { deletedCount: 1 };
      },
      async deleteChatChannel() {
        return { deleted: true };
      },
      async deleteCall() {
        return { deleted: true };
      },
    };

    const res = await executeDeletionRequest(
      { store: harness.store, provider, now: () => now },
      { requestId: "race-1", userId: "user-1", actorId: "user-1" }
    );

    assert.equal(res.claimed, true);
    assert.equal(res.request?.status, "partial_failure");
    assert.equal(res.request?.stepStates.database.status, "failed");
    assert.match(res.request?.lastError ?? "", /legal hold/i);
    assert.equal(harness.meetings.has("mtg-race"), true);

    const holdAudit = harness.audits.find(
      (a) => a.action === "deletion_blocked_legal_hold"
    );
    assert.ok(holdAudit);
    assert.equal(holdAudit.details?.concurrentLegalHold, true);
    assert.deepEqual(holdAudit.details?.partialExternalDeletion, [
      "stream_transcription",
      "stream_recording",
      "stream_chat",
      "stream_call",
    ]);
  });

  it("handles atomic DB legalHold=false returning 0 rows when hold is placed right at write time", async () => {
    const now = new Date("2026-12-28T00:00:00.000Z");
    const harness = createTestHarness(now);

    harness.meetings.set("mtg-atomic", {
      id: "mtg-atomic",
      userId: "user-1",
      name: "Atomic Race Meeting",
      status: "completed",
      legalHold: false,
      endedAt: new Date("2026-11-01T00:00:00.000Z"),
      createdAt: new Date("2026-11-01T00:00:00.000Z"),
      transcriptUrl: "https://stream/t.jsonl",
      recordingUrl: null,
      summary: "Summary",
      transcriptPurgedAt: null,
      recordingPurgedAt: null,
      redactedAt: null,
    });
    addManualRequest(harness, {
      id: "atomic-1",
      meetingId: "mtg-atomic",
      scope: "transcript",
    });

    let getCount = 0;
    const racingStore: RetentionDeletionStore = {
      ...harness.store,
      async getMeetingForDeletion(meetingId, userId) {
        getCount += 1;
        // First two checks see legalHold=false; post-write check sees legalHold=true.
        if (getCount >= 3) {
          harness.meetings.get(meetingId)!.legalHold = true;
        }
        return harness.store.getMeetingForDeletion(meetingId, userId);
      },
      async redactMeetingAssets() {
        // Simulate 0 rows updated by `WHERE legal_hold = false`.
        return false;
      },
    };

    const provider: StreamAssetDeleter = {
      async deleteTranscriptions() {
        return { deletedCount: 1 };
      },
      async deleteRecordings() {
        return { deletedCount: 0 };
      },
      async deleteChatChannel() {
        return { deleted: false };
      },
      async deleteCall() {
        return { deleted: false };
      },
    };

    const res = await executeDeletionRequest(
      { store: racingStore, provider, now: () => now },
      { requestId: "atomic-1", userId: "user-1", actorId: "user-1" }
    );

    assert.equal(res.request?.status, "partial_failure");
    assert.equal(res.request?.stepStates.database.status, "failed");
    assert.ok(
      harness.audits.some(
        (a) =>
          a.action === "deletion_blocked_legal_hold" &&
          a.details?.concurrentLegalHold === true
      )
    );
  });

  it("paginates candidate meetings with cursor batching and fans out per-user sweeps", async () => {
    const now = new Date("2026-12-28T00:00:00.000Z");
    const harness = createTestHarness(now);

    for (let i = 1; i <= 5; i += 1) {
      harness.meetings.set(`mtg-${i}`, {
        id: `mtg-${i}`,
        userId: "user-1",
        name: `Meeting ${i}`,
        status: "completed",
        legalHold: false,
        endedAt: new Date("2026-11-01T00:00:00.000Z"),
        createdAt: new Date(`2026-11-0${i}T00:00:00.000Z`),
        transcriptUrl: `https://stream/t-${i}.jsonl`,
        recordingUrl: null,
        summary: "Summary",
        transcriptPurgedAt: null,
        recordingPurgedAt: null,
        redactedAt: null,
      });
    }

    const pageSizes: number[] = [];
    const pagedStore: RetentionDeletionStore = {
      ...harness.store,
      async listCandidateMeetingsForUser(userId, options) {
        const res = await harness.store.listCandidateMeetingsForUser(
          userId,
          options
        );
        pageSizes.push(res.length);
        return res;
      },
    };

    const provider: StreamAssetDeleter = {
      async deleteTranscriptions() {
        return { deletedCount: 1 };
      },
      async deleteRecordings() {
        return { deletedCount: 0 };
      },
      async deleteChatChannel() {
        return { deleted: false };
      },
      async deleteCall() {
        return { deleted: false };
      },
    };

    const sweep = await runRetentionSweepForPolicy(
      { store: pagedStore, provider, now: () => now },
      {
        userId: "user-1",
        transcriptRetentionDays: 30,
        recordingRetentionDays: null,
        autoDeleteEnabled: true,
        deletionMode: "redact_assets",
        requireExportBeforeDelete: false,
      },
      { batchSize: 2 }
    );

    assert.equal(sweep.evaluated, 5);
    assert.equal(sweep.purged, 5);
    assert.deepEqual(pageSizes, [2, 2, 1]);

    const policyRows = [
      { id: "pol-1", userId: "u1" },
      { id: "pol-2", userId: "u2" },
      { id: "pol-3", userId: "u3" },
    ];
    const sentBatches: Array<{ stepId: string; userIds: string[] }> = [];

    const fanout = await dispatchRetentionPolicySweeps({
      pageSize: 2,
      fanoutChunkSize: 1,
      loadPolicyBatch: async (cursorId, limit) => {
        const filtered = cursorId
          ? policyRows.filter((row) => row.id > cursorId)
          : policyRows;
        return filtered.slice(0, limit);
      },
      sendEvents: async (stepId, events) => {
        sentBatches.push({
          stepId,
          userIds: events.map((e) => e.data.userId),
        });
      },
    });

    assert.equal(fanout.policiesDispatched, 3);
    assert.deepEqual(
      sentBatches.flatMap((b) => b.userIds),
      ["u1", "u2", "u3"]
    );
  });
});
