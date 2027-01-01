import { nanoid } from "nanoid";
import { and, eq, inArray } from "drizzle-orm";

import { db } from "@/db";
import {
  meetingDeletionAudit,
  meetingDeletionRequests,
  meetingExportRequests,
  meetings,
  retentionPolicies,
} from "@/db/schema";
import { personalWorkspaceId } from "@/modules/workspaces/server/access";
import { inngest } from "@/inngest/client";

import type { DeletionRequestRecord } from "./deletion-executor";
import { executeDeletionRequest } from "./deletion-executor";
import { createDrizzleDeletionStore } from "./drizzle-store";
import type { ManualDeletionDeps } from "./manual-deletion-service";
import {
  createInitialStepStates,
  getDefaultRetentionPolicy,
} from "./policy-logic";
import { createStreamAssetDeleter } from "./stream-assets";

export {
  requestManualMeetingDeletion,
  sanitizeEnqueueError,
  type ManualDeletionDeps,
  type ManualDeletionMeetingSnapshot,
  type RequestManualDeletionInput,
} from "./manual-deletion-service";

export type ManualDeletionMeetingRow = typeof meetings.$inferSelect;

export function createDrizzleManualDeletionDeps(workspaceId?: string): ManualDeletionDeps<ManualDeletionMeetingRow> {
  const store = createDrizzleDeletionStore(workspaceId);

  return {
    async getMeeting(meetingId, userId) {
      const [row] = await db
        .select()
        .from(meetings)
        .where(and(eq(meetings.id, meetingId), eq(meetings.userId, userId), eq(meetings.workspaceId, workspaceId ?? personalWorkspaceId(userId))));
      return row ?? null;
    },
    async getPolicy(userId) {
      const [policy] = await db
        .select()
        .from(retentionPolicies)
        .where(eq(retentionPolicies.userId, userId));
      return policy ?? getDefaultRetentionPolicy(userId);
    },
    async hasCompletedExport(meetingId, userId) {
      const [completedExport] = await db
        .select({ id: meetingExportRequests.id })
        .from(meetingExportRequests)
        .where(
          and(
            eq(meetingExportRequests.userId, userId),
            eq(meetingExportRequests.targetMeetingId, meetingId),
            eq(meetingExportRequests.status, "completed")
          )
        )
        .limit(1);
      return Boolean(completedExport);
    },
    async findActiveDeletionRequests(meetingId, userId) {
      return db
        .select({
          id: meetingDeletionRequests.id,
          scope: meetingDeletionRequests.scope,
          status: meetingDeletionRequests.status,
        })
        .from(meetingDeletionRequests)
        .where(
          and(
            eq(meetingDeletionRequests.userId, userId),
            eq(meetingDeletionRequests.targetMeetingId, meetingId),
            inArray(meetingDeletionRequests.status, ["pending", "in_progress"])
          )
        );
    },
    async createDeletionRequest(input) {
      const [created] = await db
        .insert(meetingDeletionRequests)
        .values({
          workspaceId: workspaceId ?? personalWorkspaceId(input.userId),
          userId: input.userId,
          meetingId: input.meetingId,
          targetMeetingId: input.meetingId,
          targetMeetingName: input.meetingName,
          scope: input.scope,
          trigger: "manual",
          status: "pending",
          idempotencyKey: `manual:${nanoid()}`,
          stepStates: createInitialStepStates(input.scope),
          reason: input.reason,
          scheduledFor: input.scheduledFor,
        })
        .returning();
      return created as DeletionRequestRecord;
    },
    async markEnqueueFailed(requestId, userId, errorMessage) {
      return store.updateDeletionRequest(requestId, userId, {
        status: "failed",
        lastError: errorMessage,
      });
    },
    async appendAuditLog(entry) {
      await db.insert(meetingDeletionAudit).values({
        workspaceId: workspaceId ?? personalWorkspaceId(entry.userId),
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
    async enqueueDeletion(payload) {
      await inngest.send({
        id: payload.id,
        name: "meetings/deletion.requested",
        data: {
          requestId: payload.requestId,
          userId: payload.userId,
          scheduledFor: payload.scheduledFor,
        },
      });
    },
    async executeDeletion(requestId, userId, actorId) {
      return executeDeletionRequest(
        {
          store,
          provider: createStreamAssetDeleter(),
        },
        {
          requestId,
          userId,
          actorId,
        }
      );
    },
  };
}
