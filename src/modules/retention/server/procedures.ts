import { personalWorkspaceId, requireMeetingPermission } from "@/modules/workspaces/server/access";
import { hasWorkspacePermission } from "@/modules/workspaces/server/permissions";
import { z } from "zod";
import { TRPCError } from "@trpc/server";
import { and, count, desc, eq, inArray, or, sql } from "drizzle-orm";

import { db } from "@/db";
import {
  agents,
  meetingAccessPolicies,
  meetingDecisionItems,
  meetingDeletionAudit,
  meetingDeletionRequests,
  meetingExportRequests,
  meetings,
  meetingTasks,
  piiRedactionPreferences,
  retentionPolicies,
  user,
} from "@/db/schema";
import {
  fetchTranscriptText,
  parseTranscript,
  TranscriptError,
} from "@/modules/meetings/server/fetch-transcript";
import { redactMeetingMediaFields } from "@/modules/meetings/server/media-access";
import { issueSignedMediaUrl } from "@/modules/meetings/server/media-access-service";
import { createTRPCRouter, protectedProcedure, workspaceProcedure } from "@/trpc/init";

import {
  deletionRequestIdSchema,
  exportComplianceReportSchema,
  exportRequestIdSchema,
  piiRedactionPreferenceSchema,
  requestDeletionSchema,
  requestExportSchema,
  retentionPolicyUpsertSchema,
  setLegalHoldSchema,
} from "../schemas";
import {
  type ComplianceAuditLogInput,
  createComplianceReportExport,
} from "./compliance-report";
import {
  GENERIC_COMPLIANCE_EXPORT_ERROR,
  redactComplianceText,
} from "../utils/compliance-redaction";
import type { RetentionPolicyConfig } from "../types";
import {
  cancelDeletionRequest,
  executeDeletionRequest,
  listAllCandidateMeetingsForUser,
  runRetentionSweepForPolicy,
  type DeletionRequestRecord,
} from "./deletion-executor";
import { createDrizzleDeletionStore } from "./drizzle-store";
import {
  cancelMeetingExportRequest,
  createAndExecuteMeetingExport,
  type ExportRequestRecord,
} from "./export-service";
import {
  createDrizzleManualDeletionDeps,
  requestManualMeetingDeletion,
} from "./manual-deletion";
import {
  buildLegalHoldAuditDetails,
  canRetryDeletionStatus,
  evaluateMeetingRetention,
  getDefaultRetentionPolicy,
} from "./policy-logic";
import { getPiiRedactionEnabledForUser } from "./pii-redaction-preferences";
import { createStreamAssetDeleter } from "./stream-assets";

async function getUserPolicyRow(
  userId: string
): Promise<RetentionPolicyConfig> {
  const [policy] = await db
    .select()
    .from(retentionPolicies)
    .where(eq(retentionPolicies.userId, userId));

  return policy ?? getDefaultRetentionPolicy(userId);
}

export const retentionRouter = createTRPCRouter({
  getPolicy: protectedProcedure.query(async ({ ctx }) => {
    return getUserPolicyRow(ctx.auth.user.id);
  }),

  getPiiRedactionPreference: protectedProcedure.query(async ({ ctx }) => ({
    enabled: await getPiiRedactionEnabledForUser(ctx.auth.user.id),
  })),

  updatePiiRedactionPreference: protectedProcedure
    .input(piiRedactionPreferenceSchema)
    .mutation(async ({ ctx, input }) => {
      const now = new Date();
      const [saved] = await db
        .insert(piiRedactionPreferences)
        .values({
          userId: ctx.auth.user.id,
          enabled: input.enabled,
          createdAt: now,
          updatedAt: now,
        })
        .onConflictDoUpdate({
          target: piiRedactionPreferences.userId,
          set: {
            enabled: input.enabled,
            updatedAt: now,
          },
        })
        .returning({ enabled: piiRedactionPreferences.enabled });

      return saved;
    }),

  upsertPolicy: protectedProcedure
    .input(retentionPolicyUpsertSchema)
    .mutation(async ({ ctx, input }) => {
      const userId = ctx.auth.user.id;
      const now = new Date();
      const [existing] = await db
        .select({ id: retentionPolicies.id })
        .from(retentionPolicies)
        .where(eq(retentionPolicies.userId, userId));

      let saved: typeof retentionPolicies.$inferSelect;
      if (existing) {
        const [updated] = await db
          .update(retentionPolicies)
          .set({
            transcriptRetentionDays: input.transcriptRetentionDays,
            recordingRetentionDays: input.recordingRetentionDays,
            autoDeleteEnabled: input.autoDeleteEnabled,
            deletionMode: input.deletionMode,
            requireExportBeforeDelete: input.requireExportBeforeDelete,
            updatedAt: now,
          })
          .where(eq(retentionPolicies.userId, userId))
          .returning();
        saved = updated;
      } else {
        const [inserted] = await db
          .insert(retentionPolicies)
          .values({
            userId,
            transcriptRetentionDays: input.transcriptRetentionDays,
            recordingRetentionDays: input.recordingRetentionDays,
            autoDeleteEnabled: input.autoDeleteEnabled,
            deletionMode: input.deletionMode,
            requireExportBeforeDelete: input.requireExportBeforeDelete,
            createdAt: now,
            updatedAt: now,
          })
          .returning();
        saved = inserted;
      }

      await db.insert(meetingDeletionAudit).values({
        workspaceId: personalWorkspaceId(userId),
        userId,
        actorId: userId,
        action: "policy_updated",
        status: "success",
        details: {
          transcriptRetentionDays: saved.transcriptRetentionDays,
          recordingRetentionDays: saved.recordingRetentionDays,
          autoDeleteEnabled: saved.autoDeleteEnabled,
          deletionMode: saved.deletionMode,
          requireExportBeforeDelete: saved.requireExportBeforeDelete,
        },
      });

      return saved;
    }),

  setLegalHold: workspaceProcedure("manage")
    .input(setLegalHoldSchema)
    .mutation(async ({ ctx, input }) => {
      const userId = ctx.workspace.ownerUserId;
      const now = new Date();
      const trimmedReason = input.reason?.trim() || null;

      const [existing] = await db
        .select({
          id: meetings.id,
          legalHoldReason: meetings.legalHoldReason,
        })
        .from(meetings)
        .where(and(eq(meetings.id, input.meetingId), eq(meetings.workspaceId, ctx.workspace.id)));

      if (!existing) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "Meeting not found",
        });
      }

      const [updated] = await db
        .update(meetings)
        .set({
          legalHold: input.legalHold,
          legalHoldReason: input.legalHold ? trimmedReason : null,
          legalHoldSetAt: input.legalHold ? now : null,
          updatedAt: now,
        })
        .where(and(eq(meetings.id, input.meetingId), eq(meetings.workspaceId, ctx.workspace.id)))
        .returning();

      if (!updated) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "Meeting not found",
        });
      }

      await db.insert(meetingDeletionAudit).values({
        workspaceId: ctx.workspace.id,
        userId,
        actorId: ctx.auth.user.id,
        meetingId: updated.id,
        targetMeetingId: updated.id,
        targetMeetingName: updated.name,
        action: input.legalHold
          ? "legal_hold_enabled"
          : "legal_hold_released",
        status: "success",
        details: buildLegalHoldAuditDetails({
          nextLegalHold: updated.legalHold,
          previousLegalHoldReason: existing.legalHoldReason,
          nextLegalHoldReason: updated.legalHoldReason,
          releaseReason: trimmedReason,
        }),
      });

      return redactMeetingMediaFields(updated);
    }),

  requestExport: workspaceProcedure("export")
    .input(requestExportSchema)
    .mutation(async ({ ctx, input }) => {
      const userId = ctx.workspace.ownerUserId;
      await requireMeetingPermission(ctx.auth.user.id, ctx.workspace.id, input.meetingId, "export");
      const piiRedactionEnabled = await getPiiRedactionEnabledForUser(userId);

      const result = await createAndExecuteMeetingExport(
        {
          async createRequest(reqInput) {
            const [row] = await db
              .insert(meetingExportRequests)
              .values({
                workspaceId: ctx.workspace.id,
                userId: reqInput.userId,
                meetingId: reqInput.meetingId,
                targetMeetingId: reqInput.meetingId,
                targetMeetingName: reqInput.meetingName,
                format: reqInput.format,
                status: "pending",
                includeTranscript: reqInput.includeTranscript,
                includeSummary: reqInput.includeSummary,
                includeDecisions: reqInput.includeDecisions,
                includeTasks: reqInput.includeTasks,
                includeRecordingUrl: reqInput.includeRecordingUrl,
              })
              .returning();
            return row as ExportRequestRecord;
          },
          async getRequest(id, ownerId) {
            const [row] = await db
              .select()
              .from(meetingExportRequests)
              .where(
                and(
                  eq(meetingExportRequests.id, id),
                  eq(meetingExportRequests.userId, ownerId), eq(meetingExportRequests.workspaceId, ctx.workspace.id)
                )
              );
            return (row as ExportRequestRecord | undefined) ?? null;
          },
          async updateRequest(id, ownerId, patch) {
            const [row] = await db
              .update(meetingExportRequests)
              .set({
                ...patch,
                updatedAt: new Date(),
              })
              .where(
                and(
                  eq(meetingExportRequests.id, id),
                  eq(meetingExportRequests.userId, ownerId), eq(meetingExportRequests.workspaceId, ctx.workspace.id)
                )
              )
              .returning();
            if (!row) {
              throw new TRPCError({
                code: "NOT_FOUND",
                message: "Export request not found",
              });
            }
            return row as ExportRequestRecord;
          },
          async getMeetingData(meetingId, ownerId) {
            const [row] = await db
              .select({
                meeting: meetings,
                policy: meetingAccessPolicies,
              })
              .from(meetings)
              .leftJoin(
                meetingAccessPolicies,
                eq(meetingAccessPolicies.meetingId, meetings.id)
              )
              .where(
                and(eq(meetings.id, meetingId), eq(meetings.workspaceId, ctx.workspace.id))
              );

            if (!row) {
              return null;
            }
            const meeting = row.meeting;

            const [decisions, tasks] = await Promise.all([
              db
                .select({
                  id: meetingDecisionItems.id,
                  type: meetingDecisionItems.type,
                  text: meetingDecisionItems.text,
                  status: meetingDecisionItems.status,
                  ownerName: meetingDecisionItems.ownerName,
                  sourceEvidence: meetingDecisionItems.sourceEvidence,
                })
                .from(meetingDecisionItems)
                .where(
                  and(
                    eq(meetingDecisionItems.meetingId, meetingId),
                    eq(meetingDecisionItems.userId, ownerId)
                  )
                ),
              db
                .select({
                  id: meetingTasks.id,
                  title: meetingTasks.title,
                  description: meetingTasks.description,
                  status: meetingTasks.status,
                  priority: meetingTasks.priority,
                  dueAt: meetingTasks.dueAt,
                })
                .from(meetingTasks)
                .where(
                  and(
                    eq(meetingTasks.meetingId, meetingId),
                    eq(meetingTasks.ownerId, ownerId)
                  )
                ),
            ]);

            return {
              meeting,
              mediaPolicy: row.policy ?? null,
              decisions,
              tasks: tasks.map((task) => ({
                ...task,
                dueAt: task.dueAt?.toISOString() ?? null,
              })),
            };
          },
          async resolveRecordingUrl(meeting) {
            try {
              const signed = await issueSignedMediaUrl({
                meetingId: meeting.id,
                actorUserId: ctx.auth.user.id,
                asset: "recording",
                download: true,
              });
              return signed.url;
            } catch {
              return null;
            }
          },
          async fetchTranscript(transcriptUrl) {
            try {
              const raw = await fetchTranscriptText(transcriptUrl, {
                timeoutMs: 10_000,
              });
              const items = parseTranscript(raw);
              const speakerIds = [
                ...new Set(items.map((item) => item.speaker_id).filter(Boolean)),
              ];
              const [users, agentSpeakers] = await Promise.all([
                speakerIds.length
                  ? db
                      .select({ id: user.id, name: user.name })
                      .from(user)
                      .where(inArray(user.id, speakerIds))
                  : [],
                speakerIds.length
                  ? db
                      .select({ id: agents.id, name: agents.name })
                      .from(agents)
                      .where(inArray(agents.id, speakerIds))
                  : [],
              ]);
              const speakerNames = new Map(
                [...users, ...agentSpeakers].map((s) => [s.id, s.name])
              );
              return items.map((item) => ({
                speaker: speakerNames.get(item.speaker_id) ?? "Unknown",
                text: item.text,
                start_ts: item.start_ts,
                stop_ts: item.stop_ts,
              }));
            } catch (error) {
              if (error instanceof TranscriptError && error.code === "EMPTY") {
                return [];
              }
              throw error;
            }
          },
          async appendAudit(entry) {
            await db.insert(meetingDeletionAudit).values({
              workspaceId: ctx.workspace.id,
              userId: entry.userId,
              actorId: ctx.auth.user.id,
              meetingId: entry.meetingId,
              targetMeetingId: entry.targetMeetingId,
              targetMeetingName: entry.targetMeetingName,
              exportRequestId: entry.exportRequestId,
              action: entry.action,
              status: entry.status,
              details: entry.details ?? null,
            });
          },
        },
        {
          userId,
          meetingId: input.meetingId,
          format: input.format,
          includeTranscript: input.includeTranscript,
          includeSummary: input.includeSummary,
          includeDecisions: input.includeDecisions,
          includeTasks: input.includeTasks,
          includeRecordingUrl: input.includeRecordingUrl,
          piiRedactionEnabled,
        }
      ).catch((error) => {
        if (error instanceof Error && error.message === "Meeting not found") {
          throw new TRPCError({
            code: "NOT_FOUND",
            message: "Meeting not found",
          });
        }
        throw error;
      });

      return result;
    }),

  cancelExport: workspaceProcedure("export")
    .input(exportRequestIdSchema)
    .mutation(async ({ ctx, input }) => {
      const userId = ctx.workspace.ownerUserId;
      const result = await cancelMeetingExportRequest(
        {
          async getRequest(id, ownerId) {
            const [row] = await db
              .select()
              .from(meetingExportRequests)
              .where(
                and(
                  eq(meetingExportRequests.id, id),
                  eq(meetingExportRequests.userId, ownerId), eq(meetingExportRequests.workspaceId, ctx.workspace.id)
                )
              );
            return (row as ExportRequestRecord | undefined) ?? null;
          },
          async updateRequest(id, ownerId, patch) {
            const [row] = await db
              .update(meetingExportRequests)
              .set({
                ...patch,
                updatedAt: new Date(),
              })
              .where(
                and(
                  eq(meetingExportRequests.id, id),
                  eq(meetingExportRequests.userId, ownerId), eq(meetingExportRequests.workspaceId, ctx.workspace.id)
                )
              )
              .returning();
            if (!row) {
              throw new TRPCError({
                code: "NOT_FOUND",
                message: "Export request not found",
              });
            }
            return row as ExportRequestRecord;
          },
          async appendAudit(entry) {
            await db.insert(meetingDeletionAudit).values({
              workspaceId: ctx.workspace.id,
              userId: entry.userId,
              actorId: ctx.auth.user.id,
              meetingId: entry.meetingId,
              targetMeetingId: entry.targetMeetingId,
              targetMeetingName: entry.targetMeetingName,
              exportRequestId: entry.exportRequestId,
              action: entry.action,
              status: entry.status,
              details: entry.details ?? null,
            });
          },
        },
        { id: input.id, userId }
      );

      if (!result.cancelled) {
        if (result.reason === "not_found") {
          throw new TRPCError({
            code: "NOT_FOUND",
            message: "Export request not found",
          });
        }
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: `Export request cannot be cancelled in "${result.request?.status}" status`,
        });
      }

      return result.request;
    }),

  listExports: workspaceProcedure("export")
    .input(z.object({ meetingId: z.string().optional() }).default({}))
    .query(async ({ ctx, input }) => {
      return db
        .select()
        .from(meetingExportRequests)
        .where(
          and(
            eq(meetingExportRequests.userId, ctx.workspace.ownerUserId), eq(meetingExportRequests.workspaceId, ctx.workspace.id),
            input.meetingId
              ? eq(meetingExportRequests.targetMeetingId, input.meetingId)
              : undefined
          )
        )
        .orderBy(desc(meetingExportRequests.createdAt))
        .limit(50);
    }),

  requestDeletion: workspaceProcedure("delete")
    .input(requestDeletionSchema)
    .mutation(async ({ ctx, input }) => {
      const { request } = await requestManualMeetingDeletion(
        createDrizzleManualDeletionDeps(ctx.workspace.id),
        {
          userId: ctx.workspace.ownerUserId,
          meetingId: input.meetingId,
          scope: input.scope,
          reason: input.reason,
          executeImmediately: input.executeImmediately,
          scheduledFor: input.scheduledFor,
          confirmPermanentDelete: input.confirmPermanentDelete,
          via: "retention.requestDeletion",
        }
      );

      return request;
    }),

  retryDeletion: workspaceProcedure("delete")
    .input(deletionRequestIdSchema)
    .mutation(async ({ ctx, input }) => {
      const userId = ctx.workspace.ownerUserId;
      const store = createDrizzleDeletionStore(ctx.workspace.id);
      const existing = await store.getDeletionRequest(input.id, userId);

      if (!existing) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "Deletion request not found",
        });
      }

      if (!canRetryDeletionStatus(existing.status)) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: `Deletion request cannot be retried in "${existing.status}" status`,
        });
      }

      await store.appendAuditLog({
        userId,
        actorId: ctx.auth.user.id,
        meetingId: existing.meetingId,
        targetMeetingId: existing.targetMeetingId,
        targetMeetingName: existing.targetMeetingName,
        deletionRequestId: existing.id,
        action: "deletion_retried",
        status: "pending",
        details: {
          previousStatus: existing.status,
          attemptCount: existing.attemptCount,
        },
      });

      const result = await executeDeletionRequest(
        {
          store,
          provider: createStreamAssetDeleter(),
        },
        {
          requestId: existing.id,
          userId,
          actorId: ctx.auth.user.id,
        }
      );

      return (result.request ?? existing) as DeletionRequestRecord;
    }),

  cancelDeletion: workspaceProcedure("delete")
    .input(deletionRequestIdSchema)
    .mutation(async ({ ctx, input }) => {
      const userId = ctx.workspace.ownerUserId;
      const existing = await createDrizzleDeletionStore(ctx.workspace.id).getDeletionRequest(input.id, userId);
      if (!existing) throw new TRPCError({ code: "NOT_FOUND" });
      const result = await cancelDeletionRequest(
        {
          store: createDrizzleDeletionStore(ctx.workspace.id),
        },
        {
          requestId: input.id,
          userId,
          actorId: ctx.auth.user.id,
        }
      );

      if (!result.cancelled) {
        if (result.reason === "not_found") {
          throw new TRPCError({
            code: "NOT_FOUND",
            message: "Deletion request not found",
          });
        }
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: `Deletion request cannot be cancelled in "${result.request?.status}" status`,
        });
      }

      return result.request;
    }),

  listDeletionRequests: workspaceProcedure("manage")
    .input(z.object({ meetingId: z.string().optional() }).default({}))
    .query(async ({ ctx, input }) => {
      return db
        .select()
        .from(meetingDeletionRequests)
        .where(
          and(
            eq(meetingDeletionRequests.userId, ctx.workspace.ownerUserId), eq(meetingDeletionRequests.workspaceId, ctx.workspace.id),
            input.meetingId
              ? eq(meetingDeletionRequests.targetMeetingId, input.meetingId)
              : undefined
          )
        )
        .orderBy(desc(meetingDeletionRequests.createdAt))
        .limit(50);
    }),

  listAuditLogs: workspaceProcedure("manage")
    .input(z.object({ meetingId: z.string().optional() }).default({}))
    .query(async ({ ctx, input }) => {
      return db
        .select()
        .from(meetingDeletionAudit)
        .where(
          and(
            eq(meetingDeletionAudit.userId, ctx.workspace.ownerUserId), eq(meetingDeletionAudit.workspaceId, ctx.workspace.id),
            input.meetingId
              ? eq(meetingDeletionAudit.targetMeetingId, input.meetingId)
              : undefined
          )
        )
        .orderBy(desc(meetingDeletionAudit.createdAt))
        .limit(100);
    }),

  previewRetentionSweep: workspaceProcedure("manage").query(async ({ ctx }) => {
    const userId = ctx.workspace.ownerUserId;
    const policy = await getUserPolicyRow(userId);
    const store = createDrizzleDeletionStore(ctx.workspace.id);
    const candidates = await listAllCandidateMeetingsForUser(store, userId);
    const now = new Date();

    const items = candidates
      .map((meeting) => ({
        meetingId: meeting.id,
        meetingName: meeting.name,
        legalHold: meeting.legalHold,
        evaluation: evaluateMeetingRetention(meeting, policy, now),
      }))
      .filter(
        (item) =>
          item.evaluation.action === "purge" ||
          item.evaluation.action === "skip_legal_hold"
      );

    return {
      policy,
      canRunSweep: hasWorkspacePermission(ctx.workspace.role, "delete"),
      eligibleCount: items.filter((i) => i.evaluation.action === "purge")
        .length,
      legalHoldCount: items.filter(
        (i) => i.evaluation.action === "skip_legal_hold"
      ).length,
      items,
    };
  }),

  runRetentionSweep: workspaceProcedure("delete").mutation(async ({ ctx }) => {
    const userId = ctx.workspace.ownerUserId;
    const policy = await getUserPolicyRow(userId);

    if (
      policy.transcriptRetentionDays === null &&
      policy.recordingRetentionDays === null
    ) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message:
          "Configure at least one retention period (transcript or recording) before running a retention sweep.",
      });
    }

    return runRetentionSweepForPolicy(
      {
        store: createDrizzleDeletionStore(ctx.workspace.id),
        provider: createStreamAssetDeleter(),
      },
      {
        ...policy,
        autoDeleteEnabled: true,
      }
    );
  }),

  exportComplianceReport: workspaceProcedure("export")
    .input(exportComplianceReportSchema)
    .mutation(async ({ ctx, input }) => {
      const userId = ctx.workspace.ownerUserId;
      try {
        const [
          policy,
          heldMeetings,
          deletionCountRows,
          exportCountRows,
          auditTotalRows,
          recentAuditRows,
          holdSnapshotRows,
        ] = await Promise.all([
          getUserPolicyRow(userId),
          db
            .select({
              id: meetings.id,
              userId: meetings.userId,
              name: meetings.name,
              status: meetings.status,
              legalHold: meetings.legalHold,
              legalHoldReason: meetings.legalHoldReason,
              transcriptPurgedAt: meetings.transcriptPurgedAt,
              recordingPurgedAt: meetings.recordingPurgedAt,
              redactedAt: meetings.redactedAt,
              endedAt: meetings.endedAt,
              createdAt: meetings.createdAt,
            })
            .from(meetings)
            .where(
              and(eq(meetings.workspaceId, ctx.workspace.id), eq(meetings.legalHold, true))
            ),
          db
            .select({
              status: meetingDeletionRequests.status,
              count: count(),
            })
            .from(meetingDeletionRequests)
            .where(and(eq(meetingDeletionRequests.userId, userId), eq(meetingDeletionRequests.workspaceId, ctx.workspace.id)))
            .groupBy(meetingDeletionRequests.status),
          db
            .select({
              status: meetingExportRequests.status,
              count: count(),
            })
            .from(meetingExportRequests)
            .where(and(eq(meetingExportRequests.userId, userId), eq(meetingExportRequests.workspaceId, ctx.workspace.id)))
            .groupBy(meetingExportRequests.status),
          db
            .select({ total: count() })
            .from(meetingDeletionAudit)
            .where(and(eq(meetingDeletionAudit.userId, userId), eq(meetingDeletionAudit.workspaceId, ctx.workspace.id))),
          db
            .select({
              id: meetingDeletionAudit.id,
              userId: meetingDeletionAudit.userId,
              actorId: meetingDeletionAudit.actorId,
              meetingId: meetingDeletionAudit.meetingId,
              targetMeetingId: meetingDeletionAudit.targetMeetingId,
              targetMeetingName: meetingDeletionAudit.targetMeetingName,
              deletionRequestId: meetingDeletionAudit.deletionRequestId,
              exportRequestId: meetingDeletionAudit.exportRequestId,
              action: meetingDeletionAudit.action,
              status: meetingDeletionAudit.status,
              details: meetingDeletionAudit.details,
              createdAt: meetingDeletionAudit.createdAt,
            })
            .from(meetingDeletionAudit)
            .where(and(eq(meetingDeletionAudit.userId, userId), eq(meetingDeletionAudit.workspaceId, ctx.workspace.id)))
            .orderBy(desc(meetingDeletionAudit.createdAt))
            .limit(input.auditLimit),
          db
            .select({
              id: meetingDeletionAudit.id,
              userId: meetingDeletionAudit.userId,
              actorId: meetingDeletionAudit.actorId,
              meetingId: meetingDeletionAudit.meetingId,
              targetMeetingId: meetingDeletionAudit.targetMeetingId,
              targetMeetingName: meetingDeletionAudit.targetMeetingName,
              deletionRequestId: meetingDeletionAudit.deletionRequestId,
              exportRequestId: meetingDeletionAudit.exportRequestId,
              action: meetingDeletionAudit.action,
              status: meetingDeletionAudit.status,
              details: meetingDeletionAudit.details,
              createdAt: meetingDeletionAudit.createdAt,
            })
            .from(meetingDeletionAudit)
            .where(
              and(
                eq(meetingDeletionAudit.userId, userId),
                eq(meetingDeletionAudit.workspaceId, ctx.workspace.id),
                or(
                  sql`left(${meetingDeletionAudit.action}, 10) = 'legal_hold'`,
                  sql`${meetingDeletionAudit.details} ? 'legalHoldReason'`,
                  sql`${meetingDeletionAudit.details} ? 'legalHold'`
                )
              )
            )
            .orderBy(desc(meetingDeletionAudit.createdAt)),
        ]);

        const toRequiredUserAudits = (
          rows: typeof recentAuditRows
        ): ComplianceAuditLogInput[] =>
          rows.flatMap((row) =>
            row.userId
              ? [{ ...row, userId: row.userId }]
              : []
          );

        const exported = createComplianceReportExport(
          {
            userId,
            policy,
            meetings: heldMeetings,
            deletionStatusCounts: deletionCountRows.map((row) => ({
              userId,
              status: row.status,
              count: Number(row.count),
            })),
            exportStatusCounts: exportCountRows.map((row) => ({
              userId,
              status: row.status,
              count: Number(row.count),
            })),
            auditEventsTotal: Number(auditTotalRows[0]?.total ?? 0),
            auditLogs: toRequiredUserAudits(recentAuditRows),
            holdSnapshotAudits: toRequiredUserAudits(holdSnapshotRows),
            auditLimit: input.auditLimit,
          },
          input.format
        );

        await db.insert(meetingDeletionAudit).values({
          workspaceId: ctx.workspace.id,
          userId,
          actorId: ctx.auth.user.id,
          meetingId: null,
          targetMeetingId: null,
          targetMeetingName: null,
          action: "compliance_report_exported",
          status: "success",
          details: {
            format: input.format,
            reportHash: exported.report.verification.reportHash,
            heldMeetingsCount: exported.report.counts.heldMeetings,
            auditEventsIncluded: exported.report.counts.auditEventsIncluded,
          },
        });

        return exported;
      } catch (error) {
        if (error instanceof TRPCError) {
          throw error;
        }
        console.error("Failed to export compliance report", {
          userId,
          error: redactComplianceText(
            error instanceof Error ? error.message : String(error)
          ),
        });
        throw new TRPCError({
          code: "INTERNAL_SERVER_ERROR",
          message: GENERIC_COMPLIANCE_EXPORT_ERROR,
        });
      }
    }),
});
