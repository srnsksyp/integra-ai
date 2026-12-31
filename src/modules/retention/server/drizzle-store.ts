import { and, desc, eq, inArray, lt, ne, or, sql } from "drizzle-orm";

import { db } from "@/db";
import {
  meetingDeletionAudit,
  meetingDeletionRequests,
  meetings,
  meetingTranscriptTranslations,
} from "@/db/schema";

import {
  DEFAULT_RETENTION_SWEEP_BATCH_SIZE,
  type AuditLogInput,
  type CandidateMeetingListOptions,
  type DeletionRequestRecord,
  type MeetingAssetRedactionPatch,
  type RetentionDeletionStore,
} from "./deletion-executor";
import type { RetentionCandidateMeeting } from "./policy-logic";

const MAX_CANDIDATE_BATCH_SIZE = 500;

export function createDrizzleDeletionStore(): RetentionDeletionStore {
  return {
    async getDeletionRequest(id: string, userId: string) {
      const [row] = await db
        .select()
        .from(meetingDeletionRequests)
        .where(
          and(
            eq(meetingDeletionRequests.id, id),
            eq(meetingDeletionRequests.userId, userId)
          )
        );
      return (row as DeletionRequestRecord | undefined) ?? null;
    },

    async claimDeletionRequest(id: string, userId: string) {
      const [row] = await db
        .update(meetingDeletionRequests)
        .set({
          status: "in_progress",
          attemptCount: sql`${meetingDeletionRequests.attemptCount} + 1`,
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(meetingDeletionRequests.id, id),
            eq(meetingDeletionRequests.userId, userId),
            inArray(meetingDeletionRequests.status, [
              "pending",
              "partial_failure",
              "failed",
            ])
          )
        )
        .returning();

      return (row as DeletionRequestRecord | undefined) ?? null;
    },

    async updateDeletionRequest(id, userId, patch) {
      const [row] = await db
        .update(meetingDeletionRequests)
        .set({
          ...patch,
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(meetingDeletionRequests.id, id),
            eq(meetingDeletionRequests.userId, userId)
          )
        )
        .returning();

      if (!row) {
        throw new Error(`Deletion request ${id} not found`);
      }

      return row as DeletionRequestRecord;
    },

    async cancelDeletionRequestRecord(id, userId, cancelledBy, cancelledAt) {
      const [row] = await db
        .update(meetingDeletionRequests)
        .set({
          status: "cancelled",
          cancelledAt,
          cancelledBy,
          updatedAt: cancelledAt,
        })
        .where(
          and(
            eq(meetingDeletionRequests.id, id),
            eq(meetingDeletionRequests.userId, userId),
            inArray(meetingDeletionRequests.status, [
              "pending",
              "partial_failure",
              "failed",
            ])
          )
        )
        .returning();

      return (row as DeletionRequestRecord | undefined) ?? null;
    },

    async createOrFindRetentionRequest(input) {
      // Catch conflicts against both the non-cancelled idempotency partial index
      // and the active (pending/in_progress) (target_meeting_id, scope) index.
      const inserted = await db
        .insert(meetingDeletionRequests)
        .values({
          userId: input.userId,
          meetingId: input.meetingId,
          targetMeetingId: input.meetingId,
          targetMeetingName: input.meetingName,
          scope: input.scope,
          trigger: "retention_policy",
          status: "pending",
          idempotencyKey: input.idempotencyKey,
          stepStates: input.stepStates,
          reason: input.reason,
        })
        .onConflictDoNothing()
        .returning();

      if (inserted[0]) {
        return {
          created: true,
          request: inserted[0] as DeletionRequestRecord,
        };
      }

      const [existingByIdempotency] = await db
        .select()
        .from(meetingDeletionRequests)
        .where(
          and(
            eq(meetingDeletionRequests.idempotencyKey, input.idempotencyKey),
            eq(meetingDeletionRequests.userId, input.userId),
            ne(meetingDeletionRequests.status, "cancelled")
          )
        );

      if (existingByIdempotency) {
        return {
          created: false,
          request: existingByIdempotency as DeletionRequestRecord,
        };
      }

      const [existingActive] = await db
        .select()
        .from(meetingDeletionRequests)
        .where(
          and(
            eq(meetingDeletionRequests.userId, input.userId),
            eq(meetingDeletionRequests.targetMeetingId, input.meetingId),
            eq(meetingDeletionRequests.scope, input.scope),
            inArray(meetingDeletionRequests.status, ["pending", "in_progress"])
          )
        );

      if (!existingActive) {
        throw new Error("Unable to create or load retention deletion request");
      }

      return {
        created: false,
        request: existingActive as DeletionRequestRecord,
      };
    },

    async getMeetingForDeletion(meetingId: string, userId: string) {
      const [row] = await db
        .select({
          id: meetings.id,
          name: meetings.name,
          status: meetings.status,
          legalHold: meetings.legalHold,
          endedAt: meetings.endedAt,
          createdAt: meetings.createdAt,
          transcriptUrl: meetings.transcriptUrl,
          recordingUrl: meetings.recordingUrl,
          transcriptPurgedAt: meetings.transcriptPurgedAt,
          recordingPurgedAt: meetings.recordingPurgedAt,
          redactedAt: meetings.redactedAt,
        })
        .from(meetings)
        .where(and(eq(meetings.id, meetingId), eq(meetings.userId, userId)));

      return (row as RetentionCandidateMeeting | undefined) ?? null;
    },

    async listCandidateMeetingsForUser(
      userId: string,
      options?: CandidateMeetingListOptions
    ) {
      const limit = Math.min(
        MAX_CANDIDATE_BATCH_SIZE,
        Math.max(
          1,
          Math.trunc(options?.limit ?? DEFAULT_RETENTION_SWEEP_BATCH_SIZE)
        )
      );
      const cursor = options?.cursor ?? null;

      const rows = await db
        .select({
          id: meetings.id,
          name: meetings.name,
          status: meetings.status,
          legalHold: meetings.legalHold,
          endedAt: meetings.endedAt,
          createdAt: meetings.createdAt,
          transcriptUrl: meetings.transcriptUrl,
          recordingUrl: meetings.recordingUrl,
          transcriptPurgedAt: meetings.transcriptPurgedAt,
          recordingPurgedAt: meetings.recordingPurgedAt,
          redactedAt: meetings.redactedAt,
        })
        .from(meetings)
        .where(
          and(
            eq(meetings.userId, userId),
            inArray(meetings.status, ["completed", "cancelled"]),
            cursor
              ? or(
                  lt(meetings.createdAt, cursor.createdAt),
                  and(
                    eq(meetings.createdAt, cursor.createdAt),
                    lt(meetings.id, cursor.id)
                  )
                )
              : undefined
          )
        )
        .orderBy(desc(meetings.createdAt), desc(meetings.id))
        .limit(limit);

      return rows as RetentionCandidateMeeting[];
    },

    async redactMeetingAssets(
      meetingId: string,
      userId: string,
      patch: MeetingAssetRedactionPatch
    ) {
      return db.transaction(async (tx) => {
      const updated = await tx
        .update(meetings)
        .set({
          ...patch,
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(meetings.id, meetingId),
            eq(meetings.userId, userId),
            eq(meetings.legalHold, false)
          )
        )
        .returning({ id: meetings.id });

      if (updated.length > 0 && (patch.transcriptPurgedAt || patch.redactedAt || patch.transcriptUrl === null)) { await tx.delete(meetingTranscriptTranslations).where(eq(meetingTranscriptTranslations.meetingId, meetingId)); } else if (updated.length > 0 && patch.summary === null) { await tx.update(meetingTranscriptTranslations).set({ summary: null, updatedAt: new Date() }).where(eq(meetingTranscriptTranslations.meetingId, meetingId)); }
      return updated.length > 0;
      });
    },

    async deleteMeetingRow(meetingId: string, userId: string) {
      const deleted = await db
        .delete(meetings)
        .where(
          and(
            eq(meetings.id, meetingId),
            eq(meetings.userId, userId),
            eq(meetings.legalHold, false)
          )
        )
        .returning({ id: meetings.id });

      return deleted.length > 0;
    },

    async appendAuditLog(entry: AuditLogInput) {
      await db.insert(meetingDeletionAudit).values({
        userId: entry.userId,
        actorId: entry.actorId,
        meetingId: entry.meetingId ?? null,
        targetMeetingId: entry.targetMeetingId ?? null,
        targetMeetingName: entry.targetMeetingName ?? null,
        deletionRequestId: entry.deletionRequestId ?? null,
        exportRequestId: entry.exportRequestId ?? null,
        action: entry.action,
        status: entry.status,
        details: entry.details ?? null,
      });
    },
  };
}
