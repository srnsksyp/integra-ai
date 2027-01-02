import { TRPCError } from "@trpc/server";

import { isUniqueViolation } from "@/lib/db-errors";
import { redactSignedUrlsInText } from "@/modules/meetings/server/media-access";

import type { DeletionScope, RetentionPolicyConfig } from "../types";
import type { AuditLogInput, DeletionRequestRecord } from "./deletion-executor";
import { doDeletionScopesConflict } from "./policy-logic";

export interface ManualDeletionMeetingSnapshot {
  id: string;
  name: string;
  userId: string;
  legalHold: boolean;
  transcriptUrl: string | null;
  recordingUrl: string | null;
}

export interface ManualDeletionDeps<
  TMeeting extends ManualDeletionMeetingSnapshot = ManualDeletionMeetingSnapshot,
> {
  getMeeting(meetingId: string, userId: string): Promise<TMeeting | null>;
  getPolicy(userId: string): Promise<RetentionPolicyConfig>;
  hasCompletedExport(meetingId: string, userId: string): Promise<boolean>;
  findActiveDeletionRequests(
    meetingId: string,
    userId: string
  ): Promise<Array<{ id: string; scope: DeletionScope; status: string }>>;
  createDeletionRequest(input: {
    userId: string;
    meetingId: string;
    meetingName: string;
    scope: DeletionScope;
    reason: string | null;
    scheduledFor: Date | null;
  }): Promise<DeletionRequestRecord>;
  markEnqueueFailed(
    requestId: string,
    userId: string,
    errorMessage: string
  ): Promise<DeletionRequestRecord>;
  appendAuditLog(entry: AuditLogInput): Promise<void>;
  enqueueDeletion(payload: {
    id: string;
    requestId: string;
    userId: string;
    scheduledFor: string | null;
  }): Promise<void>;
  executeDeletion(
    requestId: string,
    userId: string,
    actorId: string
  ): Promise<{ claimed: boolean; request: DeletionRequestRecord | null }>;
}

export interface RequestManualDeletionInput {
  userId: string;
  meetingId: string;
  scope: DeletionScope;
  reason?: string;
  executeImmediately: boolean;
  scheduledFor?: string;
  confirmPermanentDelete?: boolean;
  via?: "retention.requestDeletion" | "meetings.remove";
}

export function sanitizeEnqueueError(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  const redacted = redactSignedUrlsInText(raw).trim();
  const safe = redacted || "Unknown enqueue error";
  return safe.slice(0, 240);
}

export async function requestManualMeetingDeletion<
  TMeeting extends ManualDeletionMeetingSnapshot,
>(
  deps: ManualDeletionDeps<TMeeting>,
  input: RequestManualDeletionInput
): Promise<{
  meeting: TMeeting;
  request: DeletionRequestRecord;
}> {
  const meeting = await deps.getMeeting(input.meetingId, input.userId);
  if (!meeting) {
    throw new TRPCError({
      code: "NOT_FOUND",
      message: "Meeting not found",
    });
  }

  if (input.scope === "meeting" && input.confirmPermanentDelete !== true) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "Permanent meeting deletion requires explicit confirmation.",
    });
  }

  if (meeting.legalHold) {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message:
        "Meeting is under legal hold and cannot be deleted until the hold is released.",
    });
  }

  const policy = await deps.getPolicy(input.userId);
  if (
    policy.requireExportBeforeDelete &&
    (input.scope === "meeting" || input.scope === "assets")
  ) {
    const exported = await deps.hasCompletedExport(meeting.id, input.userId);
    if (!exported) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message:
          "Retention policy requires a completed meeting export before deleting assets or the meeting.",
      });
    }
  }

  const activeRequests = await deps.findActiveDeletionRequests(
    meeting.id,
    input.userId
  );
  const conflicting = activeRequests.find((req) =>
    doDeletionScopesConflict(req.scope, input.scope)
  );
  if (conflicting) {
    throw new TRPCError({
      code: "CONFLICT",
      message:
        "A deletion request for this meeting is already pending or in progress.",
    });
  }

  let created: DeletionRequestRecord;
  try {
    created = await deps.createDeletionRequest({
      userId: input.userId,
      meetingId: meeting.id,
      meetingName: meeting.name,
      scope: input.scope,
      reason: input.reason?.trim() || null,
      scheduledFor: input.scheduledFor ? new Date(input.scheduledFor) : null,
    });
  } catch (error) {
    if (isUniqueViolation(error)) {
      throw new TRPCError({
        code: "CONFLICT",
        message:
          "A deletion request for this meeting and scope is already pending or in progress.",
      });
    }
    throw error;
  }

  await deps.appendAuditLog({
    userId: input.userId,
    actorId: input.userId,
    meetingId: meeting.id,
    targetMeetingId: meeting.id,
    targetMeetingName: meeting.name,
    deletionRequestId: created.id,
    action: "deletion_requested",
    status: "pending",
    details: {
      scope: input.scope,
      trigger: "manual",
      executeImmediately: input.executeImmediately,
      ...(input.via ? { via: input.via } : {}),
    },
  });

  if (!input.executeImmediately) {
    try {
      await deps.enqueueDeletion({
        id: `deletion-${created.id}`,
        requestId: created.id,
        userId: input.userId,
        scheduledFor: input.scheduledFor ?? null,
      });
    } catch (error) {
      const sanitizedError = sanitizeEnqueueError(error);
      const fullMessage = `Failed to enqueue background deletion job: ${sanitizedError}`;
      await deps.markEnqueueFailed(created.id, input.userId, fullMessage);
      await deps.appendAuditLog({
        userId: input.userId,
        actorId: input.userId,
        meetingId: meeting.id,
        targetMeetingId: meeting.id,
        targetMeetingName: meeting.name,
        deletionRequestId: created.id,
        action: "deletion_enqueue_failed",
        status: "failed",
        details: {
          scope: input.scope,
          error: sanitizedError,
        },
      });
      throw new TRPCError({
        code: "INTERNAL_SERVER_ERROR",
        message:
          "Unable to queue background deletion job. Retry or cancel the failed request from Retention & Deletion settings.",
      });
    }

    return { meeting, request: created };
  }

  const result = await deps.executeDeletion(
    created.id,
    input.userId,
    input.userId
  );

  return {
    meeting,
    request: result.request ?? created,
  };
}
