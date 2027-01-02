import { nanoid } from "nanoid";
import { headers } from "next/headers";
import { assertAgentChangeAllowed, meetingUpdateFields } from "@/lib/update-fields";
import { z } from "zod";
import { TRPCError } from "@trpc/server";
import {
  and,
  asc,
  count,
  desc,
  eq,
  exists,
  getTableColumns,
  gte,
  ilike,
  isNull,
  lte,
  inArray,
  sql,
} from "drizzle-orm";

import { db } from "@/db";
import {
  agents,
  meetingAccessPolicies,
  meetingDecisionItems,
  meetingEngagementSegments,
  meetingMediaAccessLogs,
  meetingNotes,
  meetingRiskAlerts,
  meetingRisks,
  meetings,
  meetingSeries,
  riskAlertPreferences,
  user,
} from "@/db/schema";
import { containsPattern } from "@/lib/like-pattern";
import {
  createDrizzleManualDeletionDeps,
  requestManualMeetingDeletion,
} from "@/modules/retention/server/manual-deletion";
import { streamVideo } from "@/lib/stream-video";
import { generateAvatarUri } from "@/lib/avatar";
import { createTRPCRouter, protectedProcedure } from "@/trpc/init";

import { MeetingStatus, StreamTranscriptItem } from "../types";
import {
  bulkCancelMeetingsSchema,
  bulkDeleteMeetingsSchema,
  meetingNoteCreateSchema,
  meetingNoteDeleteSchema,
  meetingNotesQuerySchema,
  meetingNoteUpdateSchema,
  meetingsGetManySchema,
  meetingsInsertSchema,
  meetingsUpdateSchema,
} from "../schemas";
import { isValidIanaTimezone, nextOccurrenceInTimeZone, occurrenceKey, type Recurrence } from "../utils/recurrence";
import { provisionMeeting, retireMeetingCall } from "./provision-meeting";
import { bulkCancelMeetings, bulkDeleteMeetings } from "./bulk-actions";
import { streamChat } from "@/lib/stream-chat";
import { fetchTranscriptText, parseTranscript, TranscriptError } from "./fetch-transcript";
import { withRegularStreamRole } from "./stream-user";
import { generateJoinToken } from "./meeting-join-authorization";
import { toTranscriptTRPCError } from "./transcript-trpc-error";
import { inngest } from "@/inngest/client";
import { canRetrySummary } from "../utils/summary-processing";
import {
  computeSpeakerAnalytics,
  UNKNOWN_SPEAKER_ID,
} from "../utils/speaker-analytics";
import {
  buildDecisionItemUpdate,
  DECISION_ITEM_STATUSES,
  DECISION_ITEM_TYPES,
} from "./decision-items";
import {
  computeUpdatedMediaPolicy,
  evaluateMediaAccess,
  MEDIA_ASSET_TYPES,
  redactMeetingMediaFields,
  resolveEffectiveMediaPolicy,
  updateMediaPolicyInputSchema,
} from "./media-access";
import {
  extractRequestContext,
  issueSignedMediaUrl,
  recordMediaAccessEvent,
  toMediaTRPCError,
} from "./media-access-service";
import {
  buildRiskUpdate,
  DEFAULT_RISK_ALERT_PREFERENCES,
  reconcileMeetingRiskAlerts,
  RISK_CATEGORIES,
  RISK_SEVERITIES,
  RISK_STATUSES,
  riskAlertPreferencesSchema,
} from "./risk-detection";
import {
  buildMeetingWebhookIdempotencyKey,
  emitMeetingWebhookEvent,
} from "@/modules/webhooks/server/emit";

const decisionItemSelection = {
  ...getTableColumns(meetingDecisionItems),
  owner: {
    id: user.id,
    name: user.name,
    email: user.email,
    image: user.image,
  },
};

type DbTransaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

async function reconcileAlertsAfterRiskChange(
  tx: DbTransaction,
  params: {
    userId: string;
    meetingId: string;
    closedOrDeletedRiskIds?: readonly string[];
  }
) {
  const [meeting] = await tx
    .select({ name: meetings.name })
    .from(meetings)
    .where(
      and(eq(meetings.id, params.meetingId), eq(meetings.userId, params.userId))
    );

  if (!meeting) {
    return;
  }

  const [prefRow] = await tx
    .select({ digestOnly: riskAlertPreferences.digestOnly })
    .from(riskAlertPreferences)
    .where(eq(riskAlertPreferences.userId, params.userId));

  await reconcileMeetingRiskAlerts(
    {
      loadMeetingAlerts: async (userId, meetingId) =>
        tx
          .select({
            id: meetingRiskAlerts.id,
            userId: meetingRiskAlerts.userId,
            meetingId: meetingRiskAlerts.meetingId,
            highestSeverity: meetingRiskAlerts.highestSeverity,
            riskCount: meetingRiskAlerts.riskCount,
            summary: meetingRiskAlerts.summary,
            riskIds: meetingRiskAlerts.riskIds,
            acknowledgedAt: meetingRiskAlerts.acknowledgedAt,
            dedupKey: meetingRiskAlerts.dedupKey,
          })
          .from(meetingRiskAlerts)
          .where(
            and(
              eq(meetingRiskAlerts.userId, userId),
              eq(meetingRiskAlerts.meetingId, meetingId)
            )
          )
          .for("update"),
      loadOpenMeetingRisks: async (userId, meetingId) =>
        tx
          .select({
            id: meetingRisks.id,
            category: meetingRisks.category,
            severity: meetingRisks.severity,
            title: meetingRisks.title,
            confidence: meetingRisks.confidence,
            status: meetingRisks.status,
          })
          .from(meetingRisks)
          .where(
            and(
              eq(meetingRisks.userId, userId),
              eq(meetingRisks.meetingId, meetingId),
              eq(meetingRisks.status, "open")
            )
          ),
      updateAlert: async (update) => {
        await tx
          .update(meetingRiskAlerts)
          .set({
            riskIds: update.riskIds,
            riskCount: update.riskCount,
            highestSeverity: update.highestSeverity,
            summary: update.summary,
            acknowledgedAt: update.acknowledgedAt,
            dedupKey: update.dedupKey,
            updatedAt: new Date(),
          })
          .where(
            and(
              eq(meetingRiskAlerts.id, update.id),
              eq(meetingRiskAlerts.userId, params.userId)
            )
          );
      },
    },
    {
      userId: params.userId,
      meetingId: params.meetingId,
      meetingName: meeting.name,
      closedOrDeletedRiskIds: params.closedOrDeletedRiskIds,
      digestOnly: prefRow?.digestOnly,
    }
  );
}

const meetingRiskSelection = {
  ...getTableColumns(meetingRisks),
  owner: {
    id: user.id,
    name: user.name,
    email: user.email,
    image: user.image,
  },
};

const isUniqueViolation = (error: unknown) =>
  typeof error === "object" &&
  error !== null &&
  "code" in error &&
  (error as { code?: unknown }).code === "23505";

export const meetingsRouter = createTRPCRouter({
  createSeries: protectedProcedure
    .input(meetingsInsertSchema.extend({ timezone: z.string().min(1).max(100), recurrence: z.enum(["daily", "weekly", "biweekly", "monthly"]), recurrenceEndsAt: z.string().datetime({ offset: true }).nullable().optional() }))
    .mutation(async ({ ctx, input }) => {
      const [agent] = await db.select({ id: agents.id }).from(agents).where(and(eq(agents.id, input.agentId), eq(agents.userId, ctx.auth.user.id)));
      if (!agent) throw new TRPCError({ code: "NOT_FOUND", message: "Agent not found" });
      if (!isValidIanaTimezone(input.timezone)) throw new TRPCError({ code: "BAD_REQUEST", message: "Invalid IANA timezone" });
      if (!input.scheduledAt) throw new TRPCError({ code: "BAD_REQUEST", message: "A recurring meeting needs a start time" });
      if (input.recurrenceEndsAt && new Date(input.recurrenceEndsAt) < new Date(input.scheduledAt)) throw new TRPCError({ code: "BAD_REQUEST", message: "Series end must be after its start" });
      const localParts = new Intl.DateTimeFormat("en-US", { timeZone: input.timezone, day: "numeric" }).formatToParts(new Date(input.scheduledAt));
      const recurrenceDay = Number(localParts.find((part) => part.type === "day")?.value);
      const [series] = await db.insert(meetingSeries).values({ userId: ctx.auth.user.id, agentId: input.agentId, name: input.name, agenda: input.agenda ?? null, recurrence: input.recurrence, recurrenceDay, startsAt: new Date(input.scheduledAt), timezone: input.timezone, endsAt: input.recurrenceEndsAt ? new Date(input.recurrenceEndsAt) : null }).returning();
      const initialKey = new Date(input.scheduledAt).toISOString();
      await provisionMeeting({ id: `${series.id}:${initialKey}`, userId: ctx.auth.user.id, agentId: input.agentId, name: input.name, agenda: input.agenda, scheduledAt: new Date(input.scheduledAt), seriesId: series.id, occurrenceKey: initialKey, originalOccurrenceKey: initialKey });
      return series;
    }),
  getSeries: protectedProcedure.input(z.object({ id: z.string().min(1) })).query(async ({ ctx, input }) => {
    const [series] = await db.select().from(meetingSeries).where(and(eq(meetingSeries.id, input.id), eq(meetingSeries.userId, ctx.auth.user.id)));
    if (!series) throw new TRPCError({ code: "NOT_FOUND", message: "Meeting series not found" });
    const occurrences = await db.select().from(meetings).where(and(eq(meetings.seriesId, input.id), eq(meetings.userId, ctx.auth.user.id))).orderBy(asc(meetings.scheduledAt));
    return { series, occurrences };
  }),
  cancelSeriesFuture: protectedProcedure.input(z.object({ id: z.string().min(1), from: z.string().datetime({ offset: true }) })).mutation(async ({ ctx, input }) => {
    const cutoff = new Date(input.from);
    const [series] = await db.update(meetingSeries).set({ endsAt: cutoff, updatedAt: new Date() }).where(and(eq(meetingSeries.id, input.id), eq(meetingSeries.userId, ctx.auth.user.id), eq(meetingSeries.status, "active"))).returning();
    if (!series) throw new TRPCError({ code: "NOT_FOUND", message: "Meeting series not found" });
    const future = await db.select({ id: meetings.id }).from(meetings).where(and(eq(meetings.seriesId, input.id), eq(meetings.userId, ctx.auth.user.id), gte(meetings.scheduledAt, cutoff), eq(meetings.status, "upcoming"), eq(meetings.occurrenceModified, false), eq(meetings.streamProvisioned, true)));
    for (const meeting of future) await retireMeetingCall(meeting.id);
    await db.update(meetings).set({ status: "cancelled", occurrenceModified: true, updatedAt: new Date() }).where(and(eq(meetings.seriesId, input.id), eq(meetings.userId, ctx.auth.user.id), gte(meetings.scheduledAt, cutoff), eq(meetings.status, "upcoming"), eq(meetings.occurrenceModified, false)));
    return series;
  }),
  updateSeriesFuture: protectedProcedure.input(z.object({ id: z.string().min(1), from: z.string().datetime({ offset: true }), name: z.string().trim().min(1).max(200).optional(), agenda: z.string().trim().max(4000).nullable().optional(), recurrence: z.enum(["daily", "weekly", "biweekly", "monthly"]).optional(), timezone: z.string().min(1).max(100).optional(), endsAt: z.string().datetime({ offset: true }).nullable().optional() })).mutation(async ({ ctx, input }) => {
    const cutoff = new Date(input.from);
    if (Number.isNaN(cutoff.getTime())) throw new TRPCError({ code: "BAD_REQUEST", message: "Invalid future-series cutoff" });
    if (input.timezone && !isValidIanaTimezone(input.timezone)) throw new TRPCError({ code: "BAD_REQUEST", message: "Invalid IANA timezone" });
    if (input.endsAt && new Date(input.endsAt) < cutoff) throw new TRPCError({ code: "BAD_REQUEST", message: "Series end must be after the edit cutoff" });
    const [existingSeries] = await db.select().from(meetingSeries).where(and(eq(meetingSeries.id, input.id), eq(meetingSeries.userId, ctx.auth.user.id), eq(meetingSeries.status, "active")));
    if (!existingSeries) throw new TRPCError({ code: "NOT_FOUND", message: "Active meeting series not found" });
    const future = await db.select({ id: meetings.id }).from(meetings).where(and(eq(meetings.seriesId, input.id), eq(meetings.userId, ctx.auth.user.id), gte(meetings.scheduledAt, cutoff), eq(meetings.status, "upcoming"), eq(meetings.occurrenceModified, false), eq(meetings.streamProvisioned, true)));
    for (const meeting of future) await retireMeetingCall(meeting.id);
    return db.transaction(async (tx) => {
      const [current] = await tx.select().from(meetingSeries).where(and(eq(meetingSeries.id, input.id), eq(meetingSeries.userId, ctx.auth.user.id), eq(meetingSeries.status, "active")));
      if (!current) throw new TRPCError({ code: "NOT_FOUND", message: "Active meeting series not found" });
      const [series] = await tx.update(meetingSeries).set({ name: input.name ?? current.name, agenda: input.agenda === undefined ? current.agenda : input.agenda, recurrence: input.recurrence ?? current.recurrence, timezone: input.timezone ?? current.timezone, endsAt: input.endsAt === undefined ? current.endsAt : input.endsAt ? new Date(input.endsAt) : null, updatedAt: new Date() }).where(and(eq(meetingSeries.id, input.id), eq(meetingSeries.userId, ctx.auth.user.id))).returning();
      await tx.delete(meetings).where(and(eq(meetings.seriesId, input.id), eq(meetings.userId, ctx.auth.user.id), gte(meetings.scheduledAt, cutoff), eq(meetings.status, "upcoming"), eq(meetings.occurrenceModified, false)));
      const end = series.endsAt && new Date(series.endsAt) < new Date(Date.now() + 30 * 86400000) ? new Date(series.endsAt) : new Date(Date.now() + 30 * 86400000);
      const rows = []; let cursor = new Date(series.startsAt);
      while (cursor < cutoff) cursor = nextOccurrenceInTimeZone(cursor, series.recurrence as Recurrence, series.timezone, series.recurrenceDay ?? undefined);
      while (cursor <= end && rows.length < 366) { const key = occurrenceKey(cursor); rows.push({ id: nanoid(), name: series.name, agenda: series.agenda, userId: series.userId, agentId: series.agentId, scheduledAt: new Date(cursor), seriesId: series.id, occurrenceKey: key, originalOccurrenceKey: key, occurrenceModified: false }); cursor = nextOccurrenceInTimeZone(cursor, series.recurrence as Recurrence, series.timezone, series.recurrenceDay ?? undefined); }
      if (rows.length) await tx.insert(meetings).values(rows).onConflictDoNothing({ target: [meetings.seriesId, meetings.occurrenceKey] });
      return series;
    });
  }),
  cancelOccurrence: protectedProcedure.input(z.object({ id: z.string().min(1) })).mutation(async ({ ctx, input }) => {
    const [meeting] = await db.update(meetings).set({ status: "cancelled", occurrenceModified: true, updatedAt: new Date() }).where(and(eq(meetings.id, input.id), eq(meetings.userId, ctx.auth.user.id), eq(meetings.status, "upcoming"))).returning();
    if (!meeting) throw new TRPCError({ code: "NOT_FOUND", message: "Upcoming occurrence not found" });
    return meeting;
  }),
  updateOccurrence: protectedProcedure.input(meetingsUpdateSchema).mutation(async ({ ctx, input }) => {
    const [agent] = await db.select({ id: agents.id }).from(agents).where(and(eq(agents.id, input.agentId), eq(agents.userId, ctx.auth.user.id)));
    if (!agent) throw new TRPCError({ code: "NOT_FOUND", message: "Agent not found" });
    const [meeting] = await db.update(meetings).set({ name: input.name, agenda: input.agenda ?? null, agentId: input.agentId, scheduledAt: input.scheduledAt ? new Date(input.scheduledAt) : null, occurrenceModified: true, updatedAt: new Date() }).where(and(eq(meetings.id, input.id), eq(meetings.userId, ctx.auth.user.id), eq(meetings.status, "upcoming"))).returning();
    if (!meeting) throw new TRPCError({ code: "NOT_FOUND", message: "Upcoming occurrence not found" });
    return meeting;
  }),

  listNotes: protectedProcedure
    .input(meetingNotesQuerySchema)
    .query(async ({ ctx, input }) => {
      const [ownedMeeting] = await db
        .select({ id: meetings.id })
        .from(meetings)
        .where(
          and(
            eq(meetings.id, input.meetingId),
            eq(meetings.userId, ctx.auth.user.id)
          )
        );

      if (!ownedMeeting) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Meeting not found" });
      }

      return db
        .select({
          ...getTableColumns(meetingNotes),
        })
        .from(meetingNotes)
        .where(
          and(
            eq(meetingNotes.meetingId, input.meetingId),
            eq(meetingNotes.userId, ctx.auth.user.id)
          )
        )
        .orderBy(
          sql`case when ${meetingNotes.timestampMs} is null then 1 else 0 end`,
          asc(meetingNotes.timestampMs),
          asc(meetingNotes.createdAt),
          asc(meetingNotes.id)
        );
    }),

  createNote: protectedProcedure
    .input(meetingNoteCreateSchema)
    .mutation(async ({ ctx, input }) => {
      const [ownedMeeting] = await db
        .select({ id: meetings.id, status: meetings.status })
        .from(meetings)
        .where(
          and(
            eq(meetings.id, input.meetingId),
            eq(meetings.userId, ctx.auth.user.id)
          )
        );

      if (!ownedMeeting) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Meeting not found" });
      }
      if (ownedMeeting.status !== MeetingStatus.Completed) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Notes can only be added to completed meetings",
        });
      }

      const [note] = await db
        .insert(meetingNotes)
        .values({
          meetingId: input.meetingId,
          userId: ctx.auth.user.id,
          timestampMs: input.timestampMs ?? null,
          content: input.content,
        })
        .returning();

      return note;
    }),

  updateNote: protectedProcedure
    .input(meetingNoteUpdateSchema)
    .mutation(async ({ ctx, input }) => {
      const [ownedMeeting] = await db
        .select({ id: meetings.id })
        .from(meetings)
        .where(
          and(
            eq(meetings.id, input.meetingId),
            eq(meetings.userId, ctx.auth.user.id)
          )
        );

      if (!ownedMeeting) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Meeting not found" });
      }

      const [note] = await db
        .update(meetingNotes)
        .set({
          content: input.content,
          ...(input.timestampMs === undefined
            ? {}
            : { timestampMs: input.timestampMs }),
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(meetingNotes.id, input.id),
            eq(meetingNotes.meetingId, input.meetingId),
            eq(meetingNotes.userId, ctx.auth.user.id)
          )
        )
        .returning();

      if (!note) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Note not found" });
      }
      return note;
    }),

  deleteNote: protectedProcedure
    .input(meetingNoteDeleteSchema)
    .mutation(async ({ ctx, input }) => {
      const [ownedMeeting] = await db
        .select({ id: meetings.id })
        .from(meetings)
        .where(
          and(
            eq(meetings.id, input.meetingId),
            eq(meetings.userId, ctx.auth.user.id)
          )
        );

      if (!ownedMeeting) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Meeting not found" });
      }

      const [note] = await db
        .delete(meetingNotes)
        .where(
          and(
            eq(meetingNotes.id, input.id),
            eq(meetingNotes.meetingId, input.meetingId),
            eq(meetingNotes.userId, ctx.auth.user.id)
          )
        )
        .returning({ id: meetingNotes.id });

      if (!note) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Note not found" });
      }
      return note;
    }),

  retrySummaryProcessing: protectedProcedure
    .input(z.object({ id: z.string() }))
    .mutation(async ({ ctx, input }) => {
      const [meeting] = await db
        .select()
        .from(meetings)
        .where(
          and(eq(meetings.id, input.id), eq(meetings.userId, ctx.auth.user.id))
        );

      if (!meeting) throw new TRPCError({ code: "NOT_FOUND", message: "Meeting not found" });
      if (meeting.status === "completed") {
        throw new TRPCError({ code: "BAD_REQUEST", message: "This meeting is already completed" });
      }
      if (meeting.status === "processing") {
        throw new TRPCError({ code: "CONFLICT", message: "Summary processing is already in progress" });
      }
      if (!canRetrySummary(meeting)) {
        throw new TRPCError({ code: "BAD_REQUEST", message: "This meeting cannot be retried" });
      }

      const previousSummary = meeting.summary!;
      const [claimedMeeting] = await db
        .update(meetings)
        .set({ status: "processing", summary: null, updatedAt: new Date() })
        .where(
          and(
            eq(meetings.id, input.id),
            eq(meetings.userId, ctx.auth.user.id),
            eq(meetings.status, "cancelled"),
            eq(meetings.summary, previousSummary)
          )
        )
        .returning();

      if (!claimedMeeting) {
        throw new TRPCError({ code: "CONFLICT", message: "Summary processing is already in progress" });
      }

      let inngestEventId: string | undefined;
      try {
        const sendResult = await inngest.send({
          name: "meetings/processing",
          data: { meetingId: claimedMeeting.id, transcriptUrl: claimedMeeting.transcriptUrl },
        });
        const ids = (sendResult as { ids?: unknown[] } | undefined)?.ids;
        if (Array.isArray(ids) && typeof ids[0] === "string") {
          inngestEventId = ids[0];
        }
      } catch (error) {
        await db
          .update(meetings)
          .set({ status: "cancelled", summary: previousSummary, updatedAt: new Date() })
          .where(and(eq(meetings.id, claimedMeeting.id), eq(meetings.status, "processing")));
        console.error("Failed to dispatch meeting summary retry", { meetingId: claimedMeeting.id, error });
        throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "Unable to retry summary processing" });
      }

      await emitMeetingWebhookEvent({
        eventType: "meeting.processing",
        meeting: claimedMeeting,
        idempotencyKey: buildMeetingWebhookIdempotencyKey({
          eventType: "meeting.processing",
          meeting: claimedMeeting,
          qualifier: inngestEventId,
        }),
      });

      return { status: "processing" as const };
    }),
  generateChatToken: protectedProcedure.mutation(async ({ ctx }) => {
    const now = Math.floor(Date.now() / 1000);
    // Expires after one hour, so a leaked token does not work forever. The
    // issued-at time is 60 seconds back to allow for small clock differences.
    const token = streamChat.createToken(
      ctx.auth.user.id,
      now + 3600,
      now - 60
    );
    await streamChat.upsertUser(
      withRegularStreamRole({
        id: ctx.auth.user.id,
        name: ctx.auth.user.name,
        image:
          ctx.auth.user.image ??
          generateAvatarUri({ seed: ctx.auth.user.name, variant: "initials" }),
      })
    );
    return token;
  }),
  getTranscript: protectedProcedure
    .input(z.object({ id: z.string() }))
    .query(async ({ input, ctx }) => {
      const reqContext = extractRequestContext(await headers());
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
        .where(eq(meetings.id, input.id));

      const existingMeeting = row?.meeting ?? null;

      if (!existingMeeting) {
        await recordMediaAccessEvent({
          meetingExists: false,
          targetMeetingId: input.id,
          actorUserId: ctx.auth.user.id,
          assetType: "transcript",
          action: "transcript_view",
          outcome: "denied",
          denialReason: "meeting_not_found",
          ...reqContext,
        });
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "Meeting not found",
        });
      }

      if (existingMeeting.userId !== ctx.auth.user.id) {
        await recordMediaAccessEvent({
          meetingExists: true,
          targetMeetingId: existingMeeting.id,
          actorUserId: ctx.auth.user.id,
          assetType: "transcript",
          action: "transcript_view",
          outcome: "denied",
          denialReason: "forbidden",
          policyVersion: row?.policy?.policyVersion ?? 1,
          ...reqContext,
        });
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "Meeting not found",
        });
      }

      const evaluation = evaluateMediaAccess({
        actorUserId: ctx.auth.user.id,
        meeting: existingMeeting,
        policy: row?.policy ?? null,
        asset: "transcript",
      });

      if (!evaluation.allowed) {
        if (evaluation.reason === "asset_missing") {
          await recordMediaAccessEvent({
            meetingExists: true,
            targetMeetingId: existingMeeting.id,
            actorUserId: ctx.auth.user.id,
            assetType: "transcript",
            action: "transcript_view",
            outcome: "denied",
            denialReason: "asset_missing",
            policyVersion: evaluation.policy?.policyVersion ?? null,
            ...reqContext,
          });
          return [];
        }

        await recordMediaAccessEvent({
          meetingExists: true,
          targetMeetingId: existingMeeting.id,
          actorUserId: ctx.auth.user.id,
          assetType: "transcript",
          action: "transcript_view",
          outcome: "denied",
          denialReason: evaluation.reason,
          policyVersion: evaluation.policy?.policyVersion ?? null,
          ...reqContext,
        });
        throw toMediaTRPCError(evaluation);
      }

      await recordMediaAccessEvent({
        meetingExists: true,
        targetMeetingId: existingMeeting.id,
        actorUserId: ctx.auth.user.id,
        assetType: "transcript",
        action: "transcript_view",
        outcome: "allowed",
        policyVersion: evaluation.policy.policyVersion,
        ...reqContext,
      });

      let transcript: StreamTranscriptItem[];
      try {
        transcript = parseTranscript(
          await fetchTranscriptText(evaluation.providerUrl, {
            timeoutMs: 10_000,
          })
        );
      } catch (error) {
        // An empty file means nobody spoke, which the UI already handles.
        if (error instanceof TranscriptError && error.code === "EMPTY") {
          return [];
        }
        throw toTranscriptTRPCError(error);
      }

      const speakerIds = [
        ...new Set(transcript.map((item) => item.speaker_id)),
      ];

      const userSpeakers = await db
        .select()
        .from(user)
        .where(inArray(user.id, speakerIds))
        .then((users) =>
          users.map((user) => ({
            ...user,
            image:
              user.image ??
              generateAvatarUri({ seed: user.name, variant: "initials" }),
          }))
        );

      const agentSpeakers = await db
        .select()
        .from(agents)
        .where(inArray(agents.id, speakerIds))
        .then((agents) =>
          agents.map((agent) => ({
            ...agent,
            image: generateAvatarUri({
              seed: agent.name,
              variant: "botttsNeutral",
            }),
          }))
        );

      const speakers = [...userSpeakers, ...agentSpeakers];

      const transcriptWithSpeakers = transcript.map((item) => {
        const speaker = speakers.find(
          (speaker) => speaker.id === item.speaker_id
        );

        if (!speaker) {
          return {
            ...item,
            user: {
              name: "Unknown",
              image: generateAvatarUri({
                seed: "Unknown",
                variant: "initials",
              }),
            },
          };
        }

        return {
          ...item,
          user: {
            name: speaker.name,
            image: speaker.image,
          },
        };
      });

      return transcriptWithSpeakers;
    }),
  getSpeakerAnalytics: protectedProcedure
    .input(z.object({ id: z.string() }))
    .query(async ({ input, ctx }) => {
      const emptyAnalytics = {
        totalTalkTimeMs: 0,
        totalTurns: 0,
        speakers: [] as Array<{
          speakerId: string;
          name: string;
          image: string;
          totalDurationMs: number;
          turnCount: number;
          longestMonologueMs: number;
          percentage: number;
        }>,
      };

      const reqContext = extractRequestContext(await headers());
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
        .where(eq(meetings.id, input.id));

      const existingMeeting = row?.meeting ?? null;

      if (!existingMeeting) {
        await recordMediaAccessEvent({
          meetingExists: false,
          targetMeetingId: input.id,
          actorUserId: ctx.auth.user.id,
          assetType: "transcript",
          action: "transcript_view",
          outcome: "denied",
          denialReason: "meeting_not_found",
          ...reqContext,
        });
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "Meeting not found",
        });
      }

      if (existingMeeting.userId !== ctx.auth.user.id) {
        await recordMediaAccessEvent({
          meetingExists: true,
          targetMeetingId: existingMeeting.id,
          actorUserId: ctx.auth.user.id,
          assetType: "transcript",
          action: "transcript_view",
          outcome: "denied",
          denialReason: "forbidden",
          policyVersion: row?.policy?.policyVersion ?? 1,
          ...reqContext,
        });
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "Meeting not found",
        });
      }

      const evaluation = evaluateMediaAccess({
        actorUserId: ctx.auth.user.id,
        meeting: existingMeeting,
        policy: row?.policy ?? null,
        asset: "transcript",
      });

      if (!evaluation.allowed) {
        await recordMediaAccessEvent({
          meetingExists: true,
          targetMeetingId: existingMeeting.id,
          actorUserId: ctx.auth.user.id,
          assetType: "transcript",
          action: "transcript_view",
          outcome: "denied",
          denialReason: evaluation.reason,
          policyVersion: evaluation.policy?.policyVersion ?? null,
          ...reqContext,
        });
        if (evaluation.reason === "asset_missing") {
          return emptyAnalytics;
        }
        throw toMediaTRPCError(evaluation);
      }

      await recordMediaAccessEvent({
        meetingExists: true,
        targetMeetingId: existingMeeting.id,
        actorUserId: ctx.auth.user.id,
        assetType: "transcript",
        action: "transcript_view",
        outcome: "allowed",
        policyVersion: evaluation.policy.policyVersion,
        ...reqContext,
      });

      let transcript: StreamTranscriptItem[];
      try {
        transcript = parseTranscript(
          await fetchTranscriptText(evaluation.providerUrl, {
            timeoutMs: 10_000,
          })
        );
      } catch (error) {
        if (error instanceof TranscriptError && error.code === "EMPTY") {
          return emptyAnalytics;
        }
        throw toTranscriptTRPCError(error);
      }

      const analytics = computeSpeakerAnalytics(transcript);
      const speakerIds = analytics.speakers
        .map((speaker) => speaker.speakerId)
        .filter((speakerId) => speakerId !== UNKNOWN_SPEAKER_ID);

      const speakerMap = new Map<string, { name: string; image: string }>();
      if (speakerIds.length > 0) {
        const [userSpeakers, agentSpeakers] = await Promise.all([
          db
            .select({
              id: user.id,
              name: user.name,
              image: user.image,
            })
            .from(user)
            .where(inArray(user.id, speakerIds)),
          db
            .select({
              id: agents.id,
              name: agents.name,
            })
            .from(agents)
            .where(inArray(agents.id, speakerIds)),
        ]);

        for (const speaker of userSpeakers) {
          speakerMap.set(speaker.id, {
            name: speaker.name,
            image:
              speaker.image ??
              generateAvatarUri({ seed: speaker.name, variant: "initials" }),
          });
        }

        for (const speaker of agentSpeakers) {
          speakerMap.set(speaker.id, {
            name: speaker.name,
            image: generateAvatarUri({
              seed: speaker.name,
              variant: "botttsNeutral",
            }),
          });
        }
      }

      return {
        totalTalkTimeMs: analytics.totalTalkTimeMs,
        totalTurns: analytics.totalTurns,
        speakers: analytics.speakers.map((speaker) => {
          const resolved = speakerMap.get(speaker.speakerId);
          return {
            ...speaker,
            name: resolved?.name ?? "Unknown",
            image:
              resolved?.image ??
              generateAvatarUri({ seed: "Unknown", variant: "initials" }),
          };
        }),
      };
    }),
  getDecisionItems: protectedProcedure
    .input(
      z.object({
        meetingId: z.string().min(1),
        type: z.enum(DECISION_ITEM_TYPES).nullish(),
        status: z.enum(DECISION_ITEM_STATUSES).nullish(),
      })
    )
    .query(async ({ ctx, input }) => {
      const [existingMeeting] = await db
        .select({ id: meetings.id })
        .from(meetings)
        .where(
          and(
            eq(meetings.id, input.meetingId),
            eq(meetings.userId, ctx.auth.user.id)
          )
        );

      if (!existingMeeting) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Meeting not found" });
      }

      return db
        .select(decisionItemSelection)
        .from(meetingDecisionItems)
        .leftJoin(user, eq(meetingDecisionItems.ownerUserId, user.id))
        .where(
          and(
            eq(meetingDecisionItems.meetingId, input.meetingId),
            eq(meetingDecisionItems.userId, ctx.auth.user.id),
            input.type ? eq(meetingDecisionItems.type, input.type) : undefined,
            input.status
              ? eq(meetingDecisionItems.status, input.status)
              : undefined
          )
        )
        .orderBy(
          desc(meetingDecisionItems.createdAt),
          desc(meetingDecisionItems.id)
        );
    }),
  getOpenDecisionItems: protectedProcedure
    .input(
      z.object({
        type: z.enum(DECISION_ITEM_TYPES).nullish(),
        status: z.enum(DECISION_ITEM_STATUSES).nullish(),
      })
    )
    .query(async ({ ctx, input }) => {
      // Account-wide register: by default everything still needing review
      // or an answer (suggested and open), across all of the user's meetings.
      return db
        .select({
          ...decisionItemSelection,
          meetingName: meetings.name,
        })
        .from(meetingDecisionItems)
        .innerJoin(meetings, eq(meetingDecisionItems.meetingId, meetings.id))
        .leftJoin(user, eq(meetingDecisionItems.ownerUserId, user.id))
        .where(
          and(
            eq(meetingDecisionItems.userId, ctx.auth.user.id),
            eq(meetings.userId, ctx.auth.user.id),
            input.type ? eq(meetingDecisionItems.type, input.type) : undefined,
            input.status
              ? eq(meetingDecisionItems.status, input.status)
              : inArray(meetingDecisionItems.status, ["suggested", "open"])
          )
        )
        .orderBy(
          desc(meetingDecisionItems.createdAt),
          desc(meetingDecisionItems.id)
        )
        .limit(200);
    }),
  updateDecisionItem: protectedProcedure
    .input(
      z.object({
        id: z.string().min(1),
        type: z.enum(DECISION_ITEM_TYPES).optional(),
        text: z.string().trim().min(1).max(500).optional(),
        status: z.enum(DECISION_ITEM_STATUSES).optional(),
        ownerName: z.string().trim().max(120).nullable().optional(),
        // Only the signed-in user can be linked manually; extraction links
        // other workspace members who took part in the meeting.
        assignToMe: z.boolean().optional(),
        clearOwner: z.boolean().optional(),
      })
    )
    .mutation(async ({ ctx, input }) => {
      const [existingItem] = await db
        .select()
        .from(meetingDecisionItems)
        .where(
          and(
            eq(meetingDecisionItems.id, input.id),
            eq(meetingDecisionItems.userId, ctx.auth.user.id)
          )
        );

      if (!existingItem) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "Decision item not found",
        });
      }

      const fields = buildDecisionItemUpdate(existingItem, {
        type: input.type,
        text: input.text,
        status: input.status,
        ownerName: input.clearOwner
          ? null
          : input.assignToMe
            ? ctx.auth.user.name
            : input.ownerName,
        ownerUserId: input.clearOwner
          ? null
          : input.assignToMe
            ? ctx.auth.user.id
            : undefined,
      });

      try {
        const [updatedItem] = await db
          .update(meetingDecisionItems)
          .set(fields)
          .where(
            and(
              eq(meetingDecisionItems.id, input.id),
              eq(meetingDecisionItems.userId, ctx.auth.user.id)
            )
          )
          .returning();

        if (!updatedItem) {
          throw new TRPCError({
            code: "NOT_FOUND",
            message: "Decision item not found",
          });
        }
        return updatedItem;
      } catch (error) {
        if (isUniqueViolation(error)) {
          throw new TRPCError({
            code: "CONFLICT",
            message: "Another item with the same text already exists in this meeting",
          });
        }
        throw error;
      }
    }),
  resolveDecisionItem: protectedProcedure
    .input(z.object({ id: z.string().min(1), resolved: z.boolean() }))
    .mutation(async ({ ctx, input }) => {
      const [existingItem] = await db
        .select()
        .from(meetingDecisionItems)
        .where(
          and(
            eq(meetingDecisionItems.id, input.id),
            eq(meetingDecisionItems.userId, ctx.auth.user.id)
          )
        );

      if (!existingItem) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "Decision item not found",
        });
      }

      const [updatedItem] = await db
        .update(meetingDecisionItems)
        .set(
          buildDecisionItemUpdate(existingItem, {
            status: input.resolved ? "resolved" : "open",
          })
        )
        .where(
          and(
            eq(meetingDecisionItems.id, input.id),
            eq(meetingDecisionItems.userId, ctx.auth.user.id)
          )
        )
        .returning();

      if (!updatedItem) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "Decision item not found",
        });
      }
      return updatedItem;
    }),
  removeDecisionItem: protectedProcedure
    .input(z.object({ id: z.string().min(1) }))
    .mutation(async ({ ctx, input }) => {
      const [removedItem] = await db
        .delete(meetingDecisionItems)
        .where(
          and(
            eq(meetingDecisionItems.id, input.id),
            eq(meetingDecisionItems.userId, ctx.auth.user.id)
          )
        )
        .returning();

      if (!removedItem) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "Decision item not found",
        });
      }
      return removedItem;
    }),
  getRisks: protectedProcedure
    .input(
      z.object({
        meetingId: z.string().min(1),
        category: z.enum(RISK_CATEGORIES).nullish(),
        severity: z.enum(RISK_SEVERITIES).nullish(),
        status: z.enum(RISK_STATUSES).nullish(),
      })
    )
    .query(async ({ ctx, input }) => {
      const [existingMeeting] = await db
        .select({ id: meetings.id })
        .from(meetings)
        .where(
          and(
            eq(meetings.id, input.meetingId),
            eq(meetings.userId, ctx.auth.user.id)
          )
        );

      if (!existingMeeting) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Meeting not found" });
      }

      return db
        .select(meetingRiskSelection)
        .from(meetingRisks)
        .leftJoin(user, eq(meetingRisks.ownerUserId, user.id))
        .where(
          and(
            eq(meetingRisks.meetingId, input.meetingId),
            eq(meetingRisks.userId, ctx.auth.user.id),
            input.category ? eq(meetingRisks.category, input.category) : undefined,
            input.severity ? eq(meetingRisks.severity, input.severity) : undefined,
            input.status ? eq(meetingRisks.status, input.status) : undefined
          )
        )
        .orderBy(
          sql`case ${meetingRisks.status} when 'open' then 0 when 'resolved' then 1 else 2 end`,
          sql`case ${meetingRisks.severity} when 'critical' then 0 when 'high' then 1 when 'medium' then 2 else 3 end`,
          desc(meetingRisks.createdAt),
          desc(meetingRisks.id)
        );
    }),
  updateRisk: protectedProcedure
    .input(
      z
        .object({
          id: z.string().min(1),
          category: z.enum(RISK_CATEGORIES).optional(),
          severity: z.enum(RISK_SEVERITIES).optional(),
          status: z.enum(RISK_STATUSES).optional(),
          title: z.string().trim().min(1).max(240).optional(),
          description: z.string().trim().max(1_000).nullable().optional(),
          ownerName: z.string().trim().max(120).nullable().optional(),
          assignToMe: z.boolean().optional(),
          clearOwner: z.boolean().optional(),
        })
        .refine((val) => !(val.assignToMe && val.clearOwner), {
          message: "Cannot pass both assignToMe and clearOwner",
        })
    )
    .mutation(async ({ ctx, input }) => {
      const [existingRisk] = await db
        .select()
        .from(meetingRisks)
        .where(
          and(
            eq(meetingRisks.id, input.id),
            eq(meetingRisks.userId, ctx.auth.user.id)
          )
        );

      if (!existingRisk) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "Risk finding not found",
        });
      }

      const fields = buildRiskUpdate(existingRisk, {
        category: input.category,
        severity: input.severity,
        status: input.status,
        title: input.title,
        description: input.description,
        ownerName: input.clearOwner
          ? null
          : input.assignToMe
            ? ctx.auth.user.name
            : input.ownerName,
        ownerUserId: input.clearOwner
          ? null
          : input.assignToMe
            ? ctx.auth.user.id
            : input.ownerName !== undefined
              ? null
              : undefined,
      });

      try {
        return await db.transaction(async (tx) => {
          const [updatedRisk] = await tx
            .update(meetingRisks)
            .set(fields)
            .where(
              and(
                eq(meetingRisks.id, input.id),
                eq(meetingRisks.userId, ctx.auth.user.id)
              )
            )
            .returning();

          if (!updatedRisk) {
            throw new TRPCError({
              code: "NOT_FOUND",
              message: "Risk finding not found",
            });
          }

          await reconcileAlertsAfterRiskChange(tx, {
            userId: ctx.auth.user.id,
            meetingId: updatedRisk.meetingId,
            closedOrDeletedRiskIds:
              updatedRisk.status !== "open" ? [updatedRisk.id] : [],
          });

          return updatedRisk;
        });
      } catch (error) {
        if (isUniqueViolation(error)) {
          throw new TRPCError({
            code: "CONFLICT",
            message: "Another risk with the same category and title already exists in this meeting",
          });
        }
        throw error;
      }
    }),
  resolveRisk: protectedProcedure
    .input(
      z.object({
        id: z.string().min(1),
        status: z.enum(RISK_STATUSES),
      })
    )
    .mutation(async ({ ctx, input }) => {
      return db.transaction(async (tx) => {
        const [existingRisk] = await tx
          .select()
          .from(meetingRisks)
          .where(
            and(
              eq(meetingRisks.id, input.id),
              eq(meetingRisks.userId, ctx.auth.user.id)
            )
          );

        if (!existingRisk) {
          throw new TRPCError({
            code: "NOT_FOUND",
            message: "Risk finding not found",
          });
        }

        const [updatedRisk] = await tx
          .update(meetingRisks)
          .set(buildRiskUpdate(existingRisk, { status: input.status }))
          .where(
            and(
              eq(meetingRisks.id, input.id),
              eq(meetingRisks.userId, ctx.auth.user.id)
            )
          )
          .returning();

        if (!updatedRisk) {
          throw new TRPCError({
            code: "NOT_FOUND",
            message: "Risk finding not found",
          });
        }

        if (updatedRisk.status !== "open") {
          await reconcileAlertsAfterRiskChange(tx, {
            userId: ctx.auth.user.id,
            meetingId: updatedRisk.meetingId,
            closedOrDeletedRiskIds: [updatedRisk.id],
          });
        }

        return updatedRisk;
      });
    }),
  removeRisk: protectedProcedure
    .input(z.object({ id: z.string().min(1) }))
    .mutation(async ({ ctx, input }) => {
      return db.transaction(async (tx) => {
        const [removedRisk] = await tx
          .delete(meetingRisks)
          .where(
            and(
              eq(meetingRisks.id, input.id),
              eq(meetingRisks.userId, ctx.auth.user.id)
            )
          )
          .returning();

        if (!removedRisk) {
          throw new TRPCError({
            code: "NOT_FOUND",
            message: "Risk finding not found",
          });
        }

        await reconcileAlertsAfterRiskChange(tx, {
          userId: ctx.auth.user.id,
          meetingId: removedRisk.meetingId,
          closedOrDeletedRiskIds: [removedRisk.id],
        });

        return removedRisk;
      });
    }),
  getRiskAlertPreferences: protectedProcedure.query(async ({ ctx }) => {
    const [existing] = await db
      .select()
      .from(riskAlertPreferences)
      .where(eq(riskAlertPreferences.userId, ctx.auth.user.id));

    return (
      existing ?? {
        id: null,
        userId: ctx.auth.user.id,
        ...DEFAULT_RISK_ALERT_PREFERENCES,
        createdAt: null,
        updatedAt: null,
      }
    );
  }),
  updateRiskAlertPreferences: protectedProcedure
    .input(riskAlertPreferencesSchema)
    .mutation(async ({ ctx, input }) => {
      const now = new Date();
      const [saved] = await db
        .insert(riskAlertPreferences)
        .values({
          userId: ctx.auth.user.id,
          enabled: input.enabled,
          inAppEnabled: input.inAppEnabled,
          minSeverity: input.minSeverity,
          minConfidence: input.minConfidence,
          categories: input.categories,
          digestOnly: input.digestOnly,
          createdAt: now,
          updatedAt: now,
        })
        .onConflictDoUpdate({
          target: riskAlertPreferences.userId,
          set: {
            enabled: input.enabled,
            inAppEnabled: input.inAppEnabled,
            minSeverity: input.minSeverity,
            minConfidence: input.minConfidence,
            categories: input.categories,
            digestOnly: input.digestOnly,
            updatedAt: now,
          },
        })
        .returning();

      return saved;
    }),
  getRiskAlerts: protectedProcedure
    .input(
      z
        .object({
          meetingId: z.string().min(1).optional(),
          includeAcknowledged: z.boolean().default(false),
        })
        .default({ includeAcknowledged: false })
    )
    .query(async ({ ctx, input }) => {
      return db
        .select({
          ...getTableColumns(meetingRiskAlerts),
          meetingName: meetings.name,
        })
        .from(meetingRiskAlerts)
        .innerJoin(meetings, eq(meetingRiskAlerts.meetingId, meetings.id))
        .where(
          and(
            eq(meetingRiskAlerts.userId, ctx.auth.user.id),
            eq(meetings.userId, ctx.auth.user.id),
            input.meetingId
              ? eq(meetingRiskAlerts.meetingId, input.meetingId)
              : undefined,
            input.includeAcknowledged
              ? undefined
              : isNull(meetingRiskAlerts.acknowledgedAt)
          )
        )
        .orderBy(desc(meetingRiskAlerts.createdAt), desc(meetingRiskAlerts.id))
        .limit(50);
    }),
  acknowledgeRiskAlert: protectedProcedure
    .input(z.object({ id: z.string().min(1) }))
    .mutation(async ({ ctx, input }) => {
      const now = new Date();
      const [updated] = await db
        .update(meetingRiskAlerts)
        .set({ acknowledgedAt: now, updatedAt: now })
        .where(
          and(
            eq(meetingRiskAlerts.id, input.id),
            eq(meetingRiskAlerts.userId, ctx.auth.user.id)
          )
        )
        .returning();

      if (!updated) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "Risk alert not found",
        });
      }
      return updated;
    }),
  acknowledgeAllRiskAlerts: protectedProcedure.mutation(async ({ ctx }) => {
    const now = new Date();
    const updated = await db
      .update(meetingRiskAlerts)
      .set({ acknowledgedAt: now, updatedAt: now })
      .where(
        and(
          eq(meetingRiskAlerts.userId, ctx.auth.user.id),
          isNull(meetingRiskAlerts.acknowledgedAt)
        )
      )
      .returning({ id: meetingRiskAlerts.id });

    return { count: updated.length };
  }),
  generateToken: protectedProcedure
    .input(z.object({ id: z.string().min(1) }))
    .mutation(async ({ ctx, input }) =>
      generateJoinToken({
        meetingId: input.id,
        userId: ctx.auth.user.id,
        findOwnedMeetingStatus: async (meetingId, userId) => {
          const [meeting] = await db
            .select({ status: meetings.status })
            .from(meetings)
            .where(
              and(
                eq(meetings.id, meetingId),
                eq(meetings.userId, userId)
              )
            );
          return meeting ? z.nativeEnum(MeetingStatus).parse(meeting.status) : null;
        },
        upsertStreamUser: async () => {
          await streamVideo.upsertUsers([
            withRegularStreamRole({
              id: ctx.auth.user.id,
              name: ctx.auth.user.name,
              image:
                ctx.auth.user.image ??
                generateAvatarUri({ seed: ctx.auth.user.name, variant: "initials" }),
            }),
          ]);
        },
        createToken: () => {
          const now = Math.floor(Date.now() / 1000);
          return streamVideo.generateUserToken({
            user_id: ctx.auth.user.id,
            exp: now + 3600,
            iat: now - 60,
          });
        },
      })
    ),
  cancel: protectedProcedure
    .input(z.object({ id: z.string() }))
    .mutation(async ({ ctx, input }) => {
      const [existingMeeting] = await db
        .select({ id: meetings.id, status: meetings.status })
        .from(meetings)
        .where(
          and(eq(meetings.id, input.id), eq(meetings.userId, ctx.auth.user.id))
        );

      if (!existingMeeting) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "Meeting not found",
        });
      }

      if (existingMeeting.status !== "upcoming") {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message:
            existingMeeting.status === "cancelled"
              ? "This meeting has already been cancelled"
              : `This meeting cannot be cancelled because its status is "${existingMeeting.status}"`,
        });
      }

      // Include the current status in the update condition so concurrent
      // starts or cancellations cannot overwrite a newer meeting state.
      const [cancelledMeeting] = await db
        .update(meetings)
        .set({ status: "cancelled" })
        .where(
          and(
            eq(meetings.id, input.id),
            eq(meetings.userId, ctx.auth.user.id),
            eq(meetings.status, "upcoming")
          )
        )
        .returning();

      if (!cancelledMeeting) {
        throw new TRPCError({
          code: "CONFLICT",
          message: "This meeting is no longer upcoming. Refresh and try again.",
        });
      }

      await emitMeetingWebhookEvent({
        eventType: "meeting.cancelled",
        meeting: cancelledMeeting,
        idempotencyKey: buildMeetingWebhookIdempotencyKey({
          eventType: "meeting.cancelled",
          meeting: cancelledMeeting,
        }),
      });

      return redactMeetingMediaFields(cancelledMeeting);
    }),
  remove: protectedProcedure
    .input(
      z.object({
        id: z.string().min(1),
        confirmPermanentDelete: z.boolean().optional(),
        reason: z.string().trim().max(500).optional(),
      })
    )
    .mutation(async ({ ctx, input }) => {
      const { meeting, request } = await requestManualMeetingDeletion(
        createDrizzleManualDeletionDeps(),
        {
          userId: ctx.auth.user.id,
          meetingId: input.id,
          scope: "meeting",
          reason: input.reason,
          executeImmediately: true,
          confirmPermanentDelete: input.confirmPermanentDelete,
          via: "meetings.remove",
        }
      );

      if (request.status !== "completed") {
        const isLegalHold = Boolean(
          request.lastError?.toLowerCase().includes("legal hold")
        );
        throw new TRPCError({
          code: isLegalHold ? "PRECONDITION_FAILED" : "INTERNAL_SERVER_ERROR",
          message:
            request.lastError ||
            "Meeting deletion failed partway through. Retry from Settings > Retention & Deletion.",
        });
      }

      await emitMeetingWebhookEvent({
        eventType: "meeting.deleted",
        meeting,
        idempotencyKey: buildMeetingWebhookIdempotencyKey({
          eventType: "meeting.deleted",
          meeting,
        }),
      });

      return redactMeetingMediaFields(meeting);
    }),
  bulkCancel: protectedProcedure
    .input(bulkCancelMeetingsSchema)
    .mutation(async ({ ctx, input }) => {
      return bulkCancelMeetings(
        {
          getMeetingsByIds: async (ids, userId) =>
            db
              .select({
                id: meetings.id,
                userId: meetings.userId,
                name: meetings.name,
                agentId: meetings.agentId,
                status: meetings.status,
              })
              .from(meetings)
              .where(
                and(eq(meetings.userId, userId), inArray(meetings.id, [...ids]))
              ),
          cancelUpcomingMeeting: async (meetingId, userId) => {
            const [cancelledMeeting] = await db
              .update(meetings)
              .set({ status: "cancelled" })
              .where(
                and(
                  eq(meetings.id, meetingId),
                  eq(meetings.userId, userId),
                  eq(meetings.status, "upcoming")
                )
              )
              .returning({
                id: meetings.id,
                userId: meetings.userId,
                name: meetings.name,
                agentId: meetings.agentId,
                status: meetings.status,
              });
            return cancelledMeeting ?? null;
          },
          emitCancelledWebhook: async (meeting) => {
            await emitMeetingWebhookEvent({
              eventType: "meeting.cancelled",
              meeting,
              idempotencyKey: buildMeetingWebhookIdempotencyKey({
                eventType: "meeting.cancelled",
                meeting,
              }),
            });
          },
        },
        {
          userId: ctx.auth.user.id,
          ids: input.ids,
        }
      );
    }),
  bulkDelete: protectedProcedure
    .input(bulkDeleteMeetingsSchema)
    .mutation(async ({ ctx, input }) => {
      const deletionDeps = createDrizzleManualDeletionDeps();
      return bulkDeleteMeetings(
        {
          requestDeletion: (deletionInput) =>
            requestManualMeetingDeletion(deletionDeps, deletionInput),
          emitDeletedWebhook: async (meeting) => {
            await emitMeetingWebhookEvent({
              eventType: "meeting.deleted",
              meeting,
              idempotencyKey: buildMeetingWebhookIdempotencyKey({
                eventType: "meeting.deleted",
                meeting,
              }),
            });
          },
        },
        {
          userId: ctx.auth.user.id,
          ids: input.ids,
          confirmPermanentDelete: input.confirmPermanentDelete,
          reason: input.reason,
        }
      );
    }),
  update: protectedProcedure
    .input(meetingsUpdateSchema)
    .mutation(async ({ ctx, input }) => {
      const [existingMeeting] = await db
        .select({ id: meetings.id, agentId: meetings.agentId, status: meetings.status })
        .from(meetings)
        .where(
          and(eq(meetings.id, input.id), eq(meetings.userId, ctx.auth.user.id))
        );

      if (!existingMeeting) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "Meeting not found",
        });
      }

      const agentChanged = input.agentId !== existingMeeting.agentId;
      assertAgentChangeAllowed(agentChanged, existingMeeting.status);
      if (agentChanged) {
        const [ownedAgent] = await db
          .select({ id: agents.id })
          .from(agents)
          .where(
            and(
              eq(agents.id, input.agentId),
              eq(agents.userId, ctx.auth.user.id)
            )
          );

        if (!ownedAgent) {
          throw new TRPCError({
            code: "NOT_FOUND",
            message: "Agent not found",
          });
        }
      }

      const [updatedMeeting] = await db
        .update(meetings)
        .set(meetingUpdateFields(input, agentChanged))
        .where(
          and(
            eq(meetings.id, input.id),
            eq(meetings.userId, ctx.auth.user.id),
            // Recheck status at write time to guard concurrent lifecycle transitions.
            agentChanged ? eq(meetings.status, MeetingStatus.Upcoming) : undefined,
            agentChanged
              ? exists(
                  db
                    .select({ id: agents.id })
                    .from(agents)
                    .where(
                      and(
                        eq(agents.id, input.agentId),
                        eq(agents.userId, ctx.auth.user.id)
                      )
                    )
                )
              : undefined
          )
        )
        .returning();

      if (!updatedMeeting) {
        const [currentMeeting] = await db
          .select({ status: meetings.status })
          .from(meetings)
          .where(
            and(eq(meetings.id, input.id), eq(meetings.userId, ctx.auth.user.id))
          );

        if (!currentMeeting) {
          throw new TRPCError({ code: "NOT_FOUND", message: "Meeting not found" });
        }
        assertAgentChangeAllowed(agentChanged, currentMeeting.status);
        throw new TRPCError({
          code: "NOT_FOUND",
          message: agentChanged ? "Agent not found" : "Meeting not found",
        });
      }
      await emitMeetingWebhookEvent({
        eventType: "meeting.updated",
        meeting: updatedMeeting,
        idempotencyKey: buildMeetingWebhookIdempotencyKey({
          eventType: "meeting.updated",
          meeting: updatedMeeting,
        }),
      });

      return redactMeetingMediaFields(updatedMeeting);
    }),
  create: protectedProcedure
    .input(meetingsInsertSchema)
    .mutation(async ({ input, ctx }) => {
      const [existingAgent] = await db
        .select({ id: agents.id, name: agents.name })
        .from(agents)
        .where(
          and(
            eq(agents.id, input.agentId),
            eq(agents.userId, ctx.auth.user.id)
          )
        );

      if (!existingAgent) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "Agent not found",
        });
      }

      const meetingId = nanoid();
      const call = streamVideo.video.call("default", meetingId);
      await call.create({
        data: {
          created_by_id: ctx.auth.user.id,
          custom: {
            meetingId,
            meetingName: input.name,
          },
          settings_override: {
            transcription: {
              language: "en",
              mode: "auto-on",
              closed_caption_mode: "auto-on",
            },
            recording: {
              mode: "auto-on",
              quality: "1080p",
            },
          },
        },
      });

      // Only publish the meeting after Stream has both the call and its agent.
      try {
        await streamVideo.upsertUsers([
          {
            id: existingAgent.id,
            name: existingAgent.name,
            role: "user",
            image: generateAvatarUri({
              seed: existingAgent.name,
              variant: "botttsNeutral",
            }),
          },
        ]);

        // Recheck ownership atomically after the network calls. Drizzle requires
        // insert-select fields to match the table's complete column order.
        const [createdMeeting] = await db
          .insert(meetings)
          .select(
            db.select({
              id: sql<string>`${meetingId}::text`.as("id"),
              name: sql<string>`${input.name}::text`.as("name"),
              agenda: sql<string | null>`${input.agenda || null}::text`.as("agenda"),
              userId: agents.userId,
              agentId: agents.id,
              status: sql`'upcoming'::meeting_status`.as("status"),
              scheduledAt: sql<Date | null>`${input.scheduledAt ?? null}::timestamptz`.as(
                "scheduled_at"
              ),
              startedAt: sql`null::timestamp`.as("started_at"),
              endedAt: sql`null::timestamp`.as("ended_at"),
              transcriptUrl: sql`null::text`.as("transcript_url"),
              recordingUrl: sql`null::text`.as("recording_url"),
              summary: sql`null::text`.as("summary"),
              createdAt: sql`now()`.as("created_at"),
              updatedAt: sql`now()`.as("updated_at"),
              legalHold: sql`false`.as("legal_hold"),
              legalHoldReason: sql`null::text`.as("legal_hold_reason"),
              legalHoldSetAt: sql`null::timestamp`.as("legal_hold_set_at"),
              transcriptPurgedAt: sql`null::timestamp`.as("transcript_purged_at"),
              recordingPurgedAt: sql`null::timestamp`.as("recording_purged_at"),
              redactedAt: sql`null::timestamp`.as("redacted_at"),
              reminderSentAt: sql`null::timestamp`.as("reminder_sent_at"),
              seriesId: sql`null::text`.as("series_id"),
              occurrenceKey: sql`null::text`.as("occurrence_key"),
              originalOccurrenceKey: sql`null::text`.as("original_occurrence_key"),
              occurrenceModified: sql`false`.as("occurrence_modified"),
              provisioningStatus: sql`'ready'::meeting_provisioning_status`.as(
                "provisioning_status"
              ),
              databaseProvisioned: sql`true`.as("database_provisioned"),
              streamProvisioned: sql`true`.as("stream_provisioned"),
              webhookProvisioned: sql`false`.as("webhook_provisioned"),
            })
            .from(agents)
            .where(and(
              eq(agents.id, input.agentId),
              eq(agents.userId, ctx.auth.user.id)
            ))
          )
          .returning();

        if (!createdMeeting) {
          throw new TRPCError({ code: "NOT_FOUND", message: "Agent not found" });
        }
        await emitMeetingWebhookEvent({
          eventType: "meeting.created",
          meeting: createdMeeting,
          idempotencyKey: buildMeetingWebhookIdempotencyKey({
            eventType: "meeting.created",
            meeting: createdMeeting,
          }),
        });

        return redactMeetingMediaFields(createdMeeting);
      } catch (error) {
        try {
          await call.delete();
        } catch (cleanupError) {
          console.error("Failed to clean up Stream call", { meetingId, cleanupError });
        }
        throw error;
      }
    }),
  requestMediaAccess: protectedProcedure
    .input(
      z.object({
        meetingId: z.string().min(1),
        asset: z.enum(MEDIA_ASSET_TYPES),
        download: z.boolean().optional(),
      })
    )
    .mutation(async ({ ctx, input }) => {
      const reqContext = extractRequestContext(await headers());
      return issueSignedMediaUrl({
        meetingId: input.meetingId,
        actorUserId: ctx.auth.user.id,
        asset: input.asset,
        download: input.download,
        context: reqContext,
      });
    }),
  getMediaPolicy: protectedProcedure
    .input(z.object({ meetingId: z.string().min(1) }))
    .query(async ({ ctx, input }) => {
      const [row] = await db
        .select({
          id: meetings.id,
          recordingUrl: meetings.recordingUrl,
          transcriptUrl: meetings.transcriptUrl,
          policy: meetingAccessPolicies,
        })
        .from(meetings)
        .leftJoin(
          meetingAccessPolicies,
          eq(meetingAccessPolicies.meetingId, meetings.id)
        )
        .where(
          and(
            eq(meetings.id, input.meetingId),
            eq(meetings.userId, ctx.auth.user.id)
          )
        );

      if (!row) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "Meeting not found",
        });
      }

      return {
        meetingId: row.id,
        ...resolveEffectiveMediaPolicy(row.policy),
        hasRecording: Boolean(row.recordingUrl?.trim()),
        hasTranscript: Boolean(row.transcriptUrl?.trim()),
      };
    }),
  updateMediaPolicy: protectedProcedure
    .input(updateMediaPolicyInputSchema)
    .mutation(async ({ ctx, input }) => {
      const [row] = await db
        .select({
          id: meetings.id,
          policy: meetingAccessPolicies,
        })
        .from(meetings)
        .leftJoin(
          meetingAccessPolicies,
          eq(meetingAccessPolicies.meetingId, meetings.id)
        )
        .where(
          and(
            eq(meetings.id, input.meetingId),
            eq(meetings.userId, ctx.auth.user.id)
          )
        );

      if (!row) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "Meeting not found",
        });
      }

      const now = new Date();
      const saved = await db.transaction(async (tx) => {
        const [existingPolicy] = await tx
          .select()
          .from(meetingAccessPolicies)
          .where(eq(meetingAccessPolicies.meetingId, row.id));

        const next = computeUpdatedMediaPolicy(
          resolveEffectiveMediaPolicy(existingPolicy),
          {
            allowRecording: input.allowRecording,
            allowTranscript: input.allowTranscript,
            ttlSeconds: input.ttlSeconds,
            revoked: input.revoked,
          },
          now
        );

        const updateSet: {
          updatedAt: Date;
          allowRecording?: boolean;
          allowTranscript?: boolean;
          ttlSeconds?: number;
          revokedAt?: Date | null | ReturnType<typeof sql>;
        } = {
          updatedAt: now,
        };
        if (input.allowRecording !== undefined) {
          updateSet.allowRecording = input.allowRecording;
        }
        if (input.allowTranscript !== undefined) {
          updateSet.allowTranscript = input.allowTranscript;
        }
        if (input.ttlSeconds !== undefined) {
          updateSet.ttlSeconds = next.ttlSeconds;
        }
        if (input.revoked === true) {
          updateSet.revokedAt = sql`COALESCE(${meetingAccessPolicies.revokedAt}, ${now})`;
        } else if (input.revoked === false) {
          updateSet.revokedAt = null;
        }

        const [upserted] = await tx
          .insert(meetingAccessPolicies)
          .values({
            meetingId: row.id,
            userId: ctx.auth.user.id,
            allowRecording: next.allowRecording,
            allowTranscript: next.allowTranscript,
            ttlSeconds: next.ttlSeconds,
            policyVersion: 1,
            revokedAt: next.revokedAt,
            createdAt: now,
            updatedAt: now,
          })
          .onConflictDoUpdate({
            target: meetingAccessPolicies.meetingId,
            set: {
              ...updateSet,
              policyVersion: sql`${meetingAccessPolicies.policyVersion} + 1`,
            },
          })
          .returning();

        return upserted;
      });

      return {
        meetingId: row.id,
        ...resolveEffectiveMediaPolicy(saved),
      };
    }),
  getMediaAccessLogs: protectedProcedure
    .input(z.object({ meetingId: z.string().min(1) }))
    .query(async ({ ctx, input }) => {
      const [meeting] = await db
        .select({ id: meetings.id })
        .from(meetings)
        .where(
          and(
            eq(meetings.id, input.meetingId),
            eq(meetings.userId, ctx.auth.user.id)
          )
        );

      if (!meeting) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "Meeting not found",
        });
      }

      return db
        .select({
          id: meetingMediaAccessLogs.id,
          assetType: meetingMediaAccessLogs.assetType,
          action: meetingMediaAccessLogs.action,
          outcome: meetingMediaAccessLogs.outcome,
          denialReason: meetingMediaAccessLogs.denialReason,
          policyVersion: meetingMediaAccessLogs.policyVersion,
          tokenId: meetingMediaAccessLogs.tokenId,
          actorUserId: meetingMediaAccessLogs.actorUserId,
          createdAt: meetingMediaAccessLogs.createdAt,
        })
        .from(meetingMediaAccessLogs)
        .where(eq(meetingMediaAccessLogs.targetMeetingId, meeting.id))
        .orderBy(
          desc(meetingMediaAccessLogs.createdAt),
          desc(meetingMediaAccessLogs.id)
        )
        .limit(50);
    }),
  getOne: protectedProcedure
    .input(z.object({ id: z.string() }))
    .query(async ({ input, ctx }) => {
      const [existingMeeting] = await db
        .select({
          ...getTableColumns(meetings),
          agent: agents,
          mediaPolicy: meetingAccessPolicies,
          duration: sql<number>`EXTRACT(EPOCH FROM (ended_at - started_at))`.as(
            "duration"
          ),
        })
        .from(meetings)
        .leftJoin(agents, eq(meetings.agentId, agents.id))
        .leftJoin(
          meetingAccessPolicies,
          eq(meetingAccessPolicies.meetingId, meetings.id)
        )
        .where(
          and(eq(meetings.id, input.id), eq(meetings.userId, ctx.auth.user.id))
        );

      if (!existingMeeting) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "Meeting not found",
        });
      }

      const { mediaPolicy, ...meetingRow } = existingMeeting;
      return {
        ...redactMeetingMediaFields(meetingRow),
        mediaPolicy: resolveEffectiveMediaPolicy(mediaPolicy),
      };
    }),

  getEngagementTimeline: protectedProcedure
    .input(z.object({ meetingId: z.string().trim().min(1) }))
    .query(async ({ ctx, input }) => {
      const [row] = await db
        .select({
          meeting: {
            id: meetings.id,
            userId: meetings.userId,
            redactedAt: meetings.redactedAt,
            transcriptPurgedAt: meetings.transcriptPurgedAt,
            transcriptUrl: meetings.transcriptUrl,
          },
          policy: meetingAccessPolicies,
        })
        .from(meetings)
        .leftJoin(
          meetingAccessPolicies,
          eq(meetingAccessPolicies.meetingId, meetings.id)
        )
        .where(eq(meetings.id, input.meetingId));

      if (!row?.meeting || row.meeting.userId !== ctx.auth.user.id) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "Meeting not found",
        });
      }

      if (row.meeting.redactedAt || row.meeting.transcriptPurgedAt || !row.meeting.transcriptUrl?.trim()) {
        return [];
      }

      const evaluation = evaluateMediaAccess({
        actorUserId: ctx.auth.user.id,
        meeting: {
          id: row.meeting.id,
          userId: row.meeting.userId,
          transcriptUrl: row.meeting.transcriptUrl,
        },
        policy: row.policy ?? null,
        asset: "transcript",
      });

      if (!evaluation.allowed) {
        throw toMediaTRPCError(evaluation);
      }

      return db
        .select({
          id: meetingEngagementSegments.id,
          meetingId: meetingEngagementSegments.meetingId,
          segmentIndex: meetingEngagementSegments.segmentIndex,
          startMs: meetingEngagementSegments.startMs,
          endMs: meetingEngagementSegments.endMs,
          sentiment: meetingEngagementSegments.sentiment,
          engagementScore: meetingEngagementSegments.engagementScore,
          topicLabel: meetingEngagementSegments.topicLabel,
          createdAt: meetingEngagementSegments.createdAt,
        })
        .from(meetingEngagementSegments)
        .where(eq(meetingEngagementSegments.meetingId, row.meeting.id))
        .orderBy(
          asc(meetingEngagementSegments.segmentIndex),
          asc(meetingEngagementSegments.startMs)
        );
    }),

  getMany: protectedProcedure
    .input(meetingsGetManySchema)
    .query(async ({ ctx, input }) => {
      const { search, page, pageSize, status, agentId, from, to } = input;

      const conditions = and(
        eq(meetings.userId, ctx.auth.user.id),
        search ? ilike(meetings.name, containsPattern(search)) : undefined,
        status ? eq(meetings.status, status) : undefined,
        agentId ? eq(meetings.agentId, agentId) : undefined,
        from ? gte(meetings.createdAt, new Date(from)) : undefined,
        to ? lte(meetings.createdAt, new Date(to)) : undefined
      );

      const data = await db
        .select({
          ...getTableColumns(meetings),
          agent: agents,
          duration: sql<number>`EXTRACT(EPOCH FROM (ended_at - started_at))`.as(
            "duration"
          ),
        })
        .from(meetings)
        .leftJoin(agents, eq(meetings.agentId, agents.id))
        .where(conditions)
        .orderBy(
          sql`case when ${meetings.status} = 'upcoming' then 0 else 1 end`,
          sql`case when ${meetings.status} = 'upcoming' and ${meetings.scheduledAt} is null then 1 else 0 end`,
          asc(
            sql`case when ${meetings.status} = 'upcoming' then ${meetings.scheduledAt} end`
          ),
          desc(meetings.createdAt),
          desc(meetings.id)
        )
        .limit(pageSize)
        .offset((page - 1) * pageSize);

      const [total] = await db
        .select({ count: count() })
        .from(meetings)
        .where(conditions);

      const totalPages = Math.ceil(total.count / pageSize);
      return {
        items: data.map((row) => redactMeetingMediaFields(row)),
        total: total.count,
        totalPages,
      };
    }),
});
