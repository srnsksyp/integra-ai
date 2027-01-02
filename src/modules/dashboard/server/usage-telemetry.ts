import { TRPCError } from "@trpc/server";
import { and, desc, eq, gte, lte, sql, type SQL } from "drizzle-orm";
import { z } from "zod";

import { db } from "@/db";
import {
  aiUsageEvents,
  meetings,
  type AiUsagePipelineValue,
  type AiUsageStatusValue,
} from "@/db/schema";
import {
  AI_MODEL_PRICING,
  isKnownAiModelPricing,
  microsToUsdDecimalString,
} from "@/lib/ai-pricing";
import { serializeCsv, type CsvColumn } from "@/lib/csv";
import { REVERSED_DATE_RANGE_MESSAGE } from "@/lib/filters";

export const MAX_CSV_EXPORT_ROWS = 10_000;
const MEETING_LIMIT = 50;
const DATE_ONLY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

export function parseDateBoundary(
  value: string | null | undefined,
  boundary: "start" | "end"
): Date | null {
  if (!value) return null;
  const trimmed = value.trim();
  if (!trimmed) return null;

  if (DATE_ONLY_PATTERN.test(trimmed)) {
    const suffix =
      boundary === "start" ? "T00:00:00.000Z" : "T23:59:59.999Z";
    const parsed = new Date(`${trimmed}${suffix}`);
    if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== trimmed) {
      return null;
    }
    return parsed;
  }

  const parsed = new Date(trimmed);
  if (Number.isNaN(parsed.getTime())) {
    return null;
  }
  return parsed;
}

export const usageDateRangeSchema = z
  .object({
    from: z.string().nullable().optional(),
    to: z.string().nullable().optional(),
  })
  .superRefine((value, ctx) => {
    const hasFrom = Boolean(value.from && value.from.trim().length > 0);
    const hasTo = Boolean(value.to && value.to.trim().length > 0);

    const parsedFrom = hasFrom ? parseDateBoundary(value.from, "start") : null;
    const parsedTo = hasTo ? parseDateBoundary(value.to, "end") : null;

    if (hasFrom && !parsedFrom) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["from"],
        message: "Invalid start date.",
      });
    }

    if (hasTo && !parsedTo) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["to"],
        message: "Invalid end date.",
      });
    }

    if (parsedFrom && parsedTo && parsedFrom.getTime() > parsedTo.getTime()) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["from"],
        message: REVERSED_DATE_RANGE_MESSAGE,
      });
    }
  });

export const usageSummaryInputSchema = usageDateRangeSchema.default({});

const calendarDate = z.string().refine((value) =>
  DATE_ONLY_PATTERN.test(value) && parseDateBoundary(value, "start") !== null
);
export const usageCsvInputSchema = usageDateRangeSchema.and(z.object({
  localFrom: calendarDate.optional(),
  localTo: calendarDate.optional(),
})).default({});

export const usageByMeetingInputSchema = z
  .object({
    meetingId: z.string().trim().min(1, "Meeting ID is required"),
    from: z.string().nullable().optional(),
    to: z.string().nullable().optional(),
  })
  .superRefine((value, ctx) => {
    const parsedRange = usageDateRangeSchema.safeParse({
      from: value.from,
      to: value.to,
    });
    if (!parsedRange.success) {
      for (const issue of parsedRange.error.issues) {
        ctx.addIssue(issue);
      }
    }
  });

export interface UsageTotals {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  estimatedCostUsdMicros: number;
  avgLatencyMs: number;
  totalAttemptDurationMs: number;
  eventCount: number;
  succeededCount: number;
  failedCount: number;
  retryCount: number;
  missingRetryEventsCount: number;
  unknownPricingEventsCount: number;
  missingUsageEventsCount: number;
  pricedEventsCount: number;
}

export interface PipelineUsageBreakdown {
  pipeline: AiUsagePipelineValue;
  eventCount: number;
  succeededCount: number;
  failedCount: number;
  retryCount: number;
  missingRetryEventsCount: number;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  estimatedCostUsdMicros: number;
  avgLatencyMs: number;
  totalAttemptDurationMs: number;
  pricedEventsCount: number;
}

export interface ModelUsageBreakdown {
  model: string;
  hasKnownPricing: boolean;
  eventCount: number;
  succeededCount: number;
  failedCount: number;
  retryCount: number;
  missingRetryEventsCount: number;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  estimatedCostUsdMicros: number;
  avgLatencyMs: number;
}

export interface MeetingUsageSummaryRow {
  meetingId: string | null;
  meetingName: string | null;
  meetingStatus: string | null;
  eventCount: number;
  succeededCount: number;
  failedCount: number;
  retryCount: number;
  missingRetryEventsCount: number;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  estimatedCostUsdMicros: number;
  avgLatencyMs: number;
  lastUsedAt: string;
}

export interface UsageEventMetadataRow {
  id: string;
  meetingId: string | null;
  pipeline: AiUsagePipelineValue;
  model: string;
  promptTokens: number | null;
  completionTokens: number | null;
  totalTokens: number | null;
  latencyMs: number;
  estimatedCostUsdMicros: number | null;
  status: AiUsageStatusValue;
  retryCount: number | null;
  createdAt: string;
}

export interface UsageCsvRow extends Record<string, unknown> {
  timestamp: string;
  meetingId: string;
  pipeline: AiUsagePipelineValue;
  model: string;
  promptTokens: number | string;
  completionTokens: number | string;
  totalTokens: number | string;
  latencyMs: number;
  estimatedCostUsd: string;
  status: AiUsageStatusValue;
  retryCount: number | null;
}

const USAGE_CSV_COLUMNS: ReadonlyArray<CsvColumn<UsageCsvRow>> = [
  { key: "timestamp", header: "Timestamp" },
  { key: "meetingId", header: "Meeting ID" },
  { key: "pipeline", header: "Pipeline" },
  { key: "model", header: "Model" },
  { key: "promptTokens", header: "Prompt tokens" },
  { key: "completionTokens", header: "Completion tokens" },
  { key: "totalTokens", header: "Total tokens" },
  { key: "latencyMs", header: "Latency (ms)" },
  { key: "estimatedCostUsd", header: "Estimated cost (USD)" },
  { key: "status", header: "Status" },
  { key: "retryCount", header: "Retries" },
];

export function buildUsageCsv(
  rows: ReadonlyArray<{
    createdAt: Date | string;
    meetingId: string | null;
    pipeline: AiUsagePipelineValue;
    model: string;
    promptTokens: number | null;
    completionTokens: number | null;
    totalTokens: number | null;
    latencyMs: number;
    estimatedCostUsdMicros: number | null;
    status: AiUsageStatusValue;
    retryCount: number | null;
  }>
): string {
  const csvRows: UsageCsvRow[] = rows.map((row) => ({
    timestamp:
      row.createdAt instanceof Date
        ? row.createdAt.toISOString()
        : new Date(row.createdAt).toISOString(),
    meetingId: row.meetingId ?? "",
    pipeline: row.pipeline,
    model: row.model,
    promptTokens: row.promptTokens ?? "",
    completionTokens: row.completionTokens ?? "",
    totalTokens: row.totalTokens ?? "",
    latencyMs: row.latencyMs,
    estimatedCostUsd: isKnownAiModelPricing(row.model)
      ? microsToUsdDecimalString(row.estimatedCostUsdMicros)
      : "",
    status: row.status,
    retryCount: row.retryCount,
  }));

  return serializeCsv(USAGE_CSV_COLUMNS, csvRows);
}

export function buildUsageCsvFilename(
  from?: string | null,
  to?: string | null,
  now: Date = new Date(),
  localDates: { localFrom?: string; localTo?: string } = {}
): string {
  const fromDate = parseDateBoundary(from, "start");
  const toDate = parseDateBoundary(to, "end");
  const fromPart = fromDate
    ? localDates.localFrom ?? fromDate.toISOString().slice(0, 10)
    : "start";
  const toPart = toDate
    ? localDates.localTo ?? toDate.toISOString().slice(0, 10)
    : now.toISOString().slice(0, 10);
  if (!fromDate && !toDate) {
    return `integra-ai-usage-${now.toISOString().slice(0, 10)}.csv`;
  }
  return `integra-ai-usage-${fromPart}-to-${toPart}.csv`;
}

function buildUsageFilterConditions(
  userId: string,
  range: { from?: string | null; to?: string | null },
  extra: SQL[] = []
): SQL {
  const conditions: SQL[] = [eq(aiUsageEvents.userId, userId), ...extra];
  const fromDate = parseDateBoundary(range.from, "start");
  const toDate = parseDateBoundary(range.to, "end");

  if (fromDate) {
    conditions.push(gte(aiUsageEvents.createdAt, fromDate));
  }
  if (toDate) {
    conditions.push(lte(aiUsageEvents.createdAt, toDate));
  }

  return and(...conditions)!;
}

function toSafeNumber(value: unknown): number {
  const parsed = Number(value ?? 0);
  return Number.isFinite(parsed) ? parsed : 0;
}

function toRoundedAvg(value: unknown, count: number): number {
  if (count <= 0) return 0;
  const parsed = Number(value ?? 0);
  return Number.isFinite(parsed) ? Math.round(parsed) : 0;
}

async function queryAggregates(whereClause: SQL) {
  const knownPricing = sql`lower(trim(${aiUsageEvents.model})) in (${sql.join(
    Object.keys(AI_MODEL_PRICING).map((model) => sql`${model}`),
    sql`, `
  )})`;
  const [totalsRows, pipelineRows, modelRows] = await Promise.all([
    db
      .select({
        promptTokens: sql<string>`coalesce(sum(${aiUsageEvents.promptTokens}), 0)`,
        completionTokens: sql<string>`coalesce(sum(${aiUsageEvents.completionTokens}), 0)`,
        totalTokens: sql<string>`coalesce(sum(${aiUsageEvents.totalTokens}), 0)`,
        estimatedCostUsdMicros: sql<string>`coalesce(sum(${aiUsageEvents.estimatedCostUsdMicros}), 0)`,
        avgLatencyMs: sql<string>`coalesce(avg(${aiUsageEvents.latencyMs}), 0)`,
        totalAttemptDurationMs: sql<string>`coalesce(sum(${aiUsageEvents.latencyMs}), 0)`,
        eventCount: sql<string>`count(*)`,
        succeededCount: sql<string>`count(*) filter (where ${aiUsageEvents.status} = 'succeeded')`,
        retryCount: sql<string>`coalesce(sum(${aiUsageEvents.retryCount}), 0)`,
        missingRetryEventsCount: sql<string>`count(*) filter (where ${aiUsageEvents.retryCount} is null)`,
        failedCount: sql<string>`count(*) filter (where ${aiUsageEvents.status} = 'failed')`,
        missingUsageEventsCount: sql<string>`count(*) filter (where ${aiUsageEvents.promptTokens} is null or ${aiUsageEvents.completionTokens} is null)`,
      })
      .from(aiUsageEvents)
      .where(whereClause),
    db
      .select({
        pipeline: aiUsageEvents.pipeline,
        eventCount: sql<string>`count(*)`,
        succeededCount: sql<string>`count(*) filter (where ${aiUsageEvents.status} = 'succeeded')`,
        retryCount: sql<string>`coalesce(sum(${aiUsageEvents.retryCount}), 0)`,
        missingRetryEventsCount: sql<string>`count(*) filter (where ${aiUsageEvents.retryCount} is null)`,
        failedCount: sql<string>`count(*) filter (where ${aiUsageEvents.status} = 'failed')`,
        promptTokens: sql<string>`coalesce(sum(${aiUsageEvents.promptTokens}), 0)`,
        completionTokens: sql<string>`coalesce(sum(${aiUsageEvents.completionTokens}), 0)`,
        totalTokens: sql<string>`coalesce(sum(${aiUsageEvents.totalTokens}), 0)`,
        estimatedCostUsdMicros: sql<string>`coalesce(sum(${aiUsageEvents.estimatedCostUsdMicros}), 0)`,
        avgLatencyMs: sql<string>`coalesce(avg(${aiUsageEvents.latencyMs}), 0)`,
        totalAttemptDurationMs: sql<string>`coalesce(sum(${aiUsageEvents.latencyMs}), 0)`,
        pricedEventsCount: sql<string>`count(${aiUsageEvents.estimatedCostUsdMicros}) filter (where ${knownPricing})`,
      })
      .from(aiUsageEvents)
      .where(whereClause)
      .groupBy(aiUsageEvents.pipeline)
      .orderBy(aiUsageEvents.pipeline),
    db
      .select({
        model: aiUsageEvents.model,
        pricedEventsCount: sql<string>`count(${aiUsageEvents.estimatedCostUsdMicros})`,
        eventCount: sql<string>`count(*)`,
        succeededCount: sql<string>`count(*) filter (where ${aiUsageEvents.status} = 'succeeded')`,
        retryCount: sql<string>`coalesce(sum(${aiUsageEvents.retryCount}), 0)`,
        missingRetryEventsCount: sql<string>`count(*) filter (where ${aiUsageEvents.retryCount} is null)`,
        failedCount: sql<string>`count(*) filter (where ${aiUsageEvents.status} = 'failed')`,
        promptTokens: sql<string>`coalesce(sum(${aiUsageEvents.promptTokens}), 0)`,
        completionTokens: sql<string>`coalesce(sum(${aiUsageEvents.completionTokens}), 0)`,
        totalTokens: sql<string>`coalesce(sum(${aiUsageEvents.totalTokens}), 0)`,
        estimatedCostUsdMicros: sql<string>`coalesce(sum(${aiUsageEvents.estimatedCostUsdMicros}), 0)`,
        avgLatencyMs: sql<string>`coalesce(avg(${aiUsageEvents.latencyMs}), 0)`,
      })
      .from(aiUsageEvents)
      .where(whereClause)
      .groupBy(aiUsageEvents.model)
      .orderBy(
        desc(sql`coalesce(sum(${aiUsageEvents.estimatedCostUsdMicros}), 0)`),
        desc(sql`coalesce(sum(${aiUsageEvents.totalTokens}), 0)`),
        aiUsageEvents.model
      ),
  ]);

  const rawTotals = totalsRows[0];
  const eventCount = toSafeNumber(rawTotals?.eventCount);

  const byPipeline: PipelineUsageBreakdown[] = pipelineRows.map((row) => {
    const count = toSafeNumber(row.eventCount);
    return {
      pipeline: row.pipeline,
      eventCount: count,
      succeededCount: toSafeNumber(row.succeededCount),
      failedCount: toSafeNumber(row.failedCount),
      retryCount: toSafeNumber(row.retryCount),
      missingRetryEventsCount: toSafeNumber(row.missingRetryEventsCount),
      promptTokens: toSafeNumber(row.promptTokens),
      completionTokens: toSafeNumber(row.completionTokens),
      totalTokens: toSafeNumber(row.totalTokens),
      estimatedCostUsdMicros: toSafeNumber(row.estimatedCostUsdMicros),
      avgLatencyMs: toRoundedAvg(row.avgLatencyMs, count),
      totalAttemptDurationMs: toSafeNumber(row.totalAttemptDurationMs),
      pricedEventsCount: toSafeNumber(row.pricedEventsCount),
    };
  });

  let unknownPricingEventsCount = 0;
  let pricedEventsCount = 0;
  const byModel: ModelUsageBreakdown[] = modelRows.map((row) => {
    const count = toSafeNumber(row.eventCount);
    const hasKnownPricing = isKnownAiModelPricing(row.model);
    if (hasKnownPricing) {
      pricedEventsCount += toSafeNumber(row.pricedEventsCount);
    } else {
      unknownPricingEventsCount += count;
    }
    return {
      model: row.model,
      hasKnownPricing,
      eventCount: count,
      succeededCount: toSafeNumber(row.succeededCount),
      failedCount: toSafeNumber(row.failedCount),
      retryCount: toSafeNumber(row.retryCount),
      missingRetryEventsCount: toSafeNumber(row.missingRetryEventsCount),
      promptTokens: toSafeNumber(row.promptTokens),
      completionTokens: toSafeNumber(row.completionTokens),
      totalTokens: toSafeNumber(row.totalTokens),
      estimatedCostUsdMicros: toSafeNumber(row.estimatedCostUsdMicros),
      avgLatencyMs: toRoundedAvg(row.avgLatencyMs, count),
    };
  });

  const totals: UsageTotals = {
    promptTokens: toSafeNumber(rawTotals?.promptTokens),
    completionTokens: toSafeNumber(rawTotals?.completionTokens),
    totalTokens: toSafeNumber(rawTotals?.totalTokens),
    estimatedCostUsdMicros: toSafeNumber(rawTotals?.estimatedCostUsdMicros),
    avgLatencyMs: toRoundedAvg(rawTotals?.avgLatencyMs, eventCount),
    totalAttemptDurationMs: toSafeNumber(rawTotals?.totalAttemptDurationMs),
    eventCount,
    succeededCount: toSafeNumber(rawTotals?.succeededCount),
    failedCount: toSafeNumber(rawTotals?.failedCount),
    retryCount: toSafeNumber(rawTotals?.retryCount),
    missingRetryEventsCount: toSafeNumber(rawTotals?.missingRetryEventsCount),
    unknownPricingEventsCount,
    pricedEventsCount,
    missingUsageEventsCount: toSafeNumber(rawTotals?.missingUsageEventsCount),
  };

  return { totals, byPipeline, byModel };
}

export async function getOwnerUsageSummary(
  userId: string,
  range: { from?: string | null; to?: string | null } = {}
) {
  const whereClause = buildUsageFilterConditions(userId, range);

  const [{ totals, byPipeline, byModel }, meetingRows, anyHistoryRows] =
    await Promise.all([
      queryAggregates(whereClause),
      db
        .select({
          meetingId: aiUsageEvents.meetingId,
          meetingName: meetings.name,
          meetingStatus: meetings.status,
          eventCount: sql<string>`count(*)`,
          succeededCount: sql<string>`count(*) filter (where ${aiUsageEvents.status} = 'succeeded')`,
          retryCount: sql<string>`coalesce(sum(${aiUsageEvents.retryCount}), 0)`,
          missingRetryEventsCount: sql<string>`count(*) filter (where ${aiUsageEvents.retryCount} is null)`,
          failedCount: sql<string>`count(*) filter (where ${aiUsageEvents.status} = 'failed')`,
          promptTokens: sql<string>`coalesce(sum(${aiUsageEvents.promptTokens}), 0)`,
          completionTokens: sql<string>`coalesce(sum(${aiUsageEvents.completionTokens}), 0)`,
          totalTokens: sql<string>`coalesce(sum(${aiUsageEvents.totalTokens}), 0)`,
          estimatedCostUsdMicros: sql<string>`coalesce(sum(${aiUsageEvents.estimatedCostUsdMicros}), 0)`,
          avgLatencyMs: sql<string>`coalesce(avg(${aiUsageEvents.latencyMs}), 0)`,
          lastUsedAt: sql<Date | string>`max(${aiUsageEvents.createdAt})`,
        })
        .from(aiUsageEvents)
        .leftJoin(
          meetings,
          and(
            eq(meetings.id, aiUsageEvents.meetingId),
            eq(meetings.userId, userId)
          )
        )
        .where(whereClause)
        .groupBy(aiUsageEvents.meetingId, meetings.name, meetings.status)
        .orderBy(
          desc(sql`max(${aiUsageEvents.createdAt})`),
          desc(sql`coalesce(sum(${aiUsageEvents.estimatedCostUsdMicros}), 0)`),
          aiUsageEvents.meetingId
        )
        .limit(MEETING_LIMIT + 1),
      db
        .select({ id: aiUsageEvents.id })
        .from(aiUsageEvents)
        .where(eq(aiUsageEvents.userId, userId))
        .limit(1),
    ]);

  const meetingsBreakdown: MeetingUsageSummaryRow[] = meetingRows.slice(0, MEETING_LIMIT).map((row) => {
    const count = toSafeNumber(row.eventCount);
    return {
      meetingId: row.meetingId,
      meetingName: row.meetingName,
      meetingStatus: row.meetingStatus,
      eventCount: count,
      succeededCount: toSafeNumber(row.succeededCount),
      failedCount: toSafeNumber(row.failedCount),
      retryCount: toSafeNumber(row.retryCount),
      missingRetryEventsCount: toSafeNumber(row.missingRetryEventsCount),
      promptTokens: toSafeNumber(row.promptTokens),
      completionTokens: toSafeNumber(row.completionTokens),
      totalTokens: toSafeNumber(row.totalTokens),
      estimatedCostUsdMicros: toSafeNumber(row.estimatedCostUsdMicros),
      avgLatencyMs: toRoundedAvg(row.avgLatencyMs, count),
      lastUsedAt:
        row.lastUsedAt instanceof Date
          ? row.lastUsedAt.toISOString()
          : new Date(row.lastUsedAt).toISOString(),
    };
  });

  return {
    hasAnyHistory: anyHistoryRows.length > 0,
    totals,
    byPipeline,
    byModel,
    meetings: meetingsBreakdown,
    meetingsTruncated: meetingRows.length > MEETING_LIMIT,
  };
}

export async function getOwnerUsageByMeeting(
  userId: string,
  input: { meetingId: string; from?: string | null; to?: string | null }
) {
  const [meeting] = await db
    .select({
      id: meetings.id,
      name: meetings.name,
      status: meetings.status,
      aiProcessingElapsedMs: meetings.aiProcessingElapsedMs,
    })
    .from(meetings)
    .where(and(eq(meetings.id, input.meetingId), eq(meetings.userId, userId)));

  if (!meeting) {
    throw new TRPCError({ code: "NOT_FOUND", message: "Meeting not found" });
  }

  const whereClause = buildUsageFilterConditions(userId, input, [
    eq(aiUsageEvents.meetingId, meeting.id),
  ]);

  const [{ totals, byPipeline, byModel }, eventRows] = await Promise.all([
    queryAggregates(whereClause),
    db
      .select({
        id: aiUsageEvents.id,
        meetingId: aiUsageEvents.meetingId,
        pipeline: aiUsageEvents.pipeline,
        model: aiUsageEvents.model,
        promptTokens: aiUsageEvents.promptTokens,
        completionTokens: aiUsageEvents.completionTokens,
        totalTokens: aiUsageEvents.totalTokens,
        latencyMs: aiUsageEvents.latencyMs,
        estimatedCostUsdMicros: aiUsageEvents.estimatedCostUsdMicros,
        status: aiUsageEvents.status,
        retryCount: aiUsageEvents.retryCount,
        createdAt: aiUsageEvents.createdAt,
      })
      .from(aiUsageEvents)
      .where(whereClause)
      .orderBy(desc(aiUsageEvents.createdAt), desc(aiUsageEvents.id))
      .limit(100),
  ]);

  const events: UsageEventMetadataRow[] = eventRows.map((row) => ({
    ...row,
    estimatedCostUsdMicros: isKnownAiModelPricing(row.model)
      ? row.estimatedCostUsdMicros
      : null,
    createdAt:
      row.createdAt instanceof Date
        ? row.createdAt.toISOString()
        : new Date(row.createdAt).toISOString(),
  }));

  return {
    meeting,
    totals,
    byPipeline,
    byModel,
    events,
  };
}

export async function exportOwnerUsageCsv(
  userId: string,
  range: z.infer<typeof usageCsvInputSchema> = {}
) {
  const whereClause = buildUsageFilterConditions(userId, range);

  const rows = await db
    .select({
      createdAt: aiUsageEvents.createdAt,
      meetingId: aiUsageEvents.meetingId,
      pipeline: aiUsageEvents.pipeline,
      model: aiUsageEvents.model,
      promptTokens: aiUsageEvents.promptTokens,
      completionTokens: aiUsageEvents.completionTokens,
      totalTokens: aiUsageEvents.totalTokens,
      latencyMs: aiUsageEvents.latencyMs,
      estimatedCostUsdMicros: aiUsageEvents.estimatedCostUsdMicros,
      status: aiUsageEvents.status,
      retryCount: aiUsageEvents.retryCount,
    })
    .from(aiUsageEvents)
    .where(whereClause)
    .orderBy(desc(aiUsageEvents.createdAt), desc(aiUsageEvents.id))
    .limit(MAX_CSV_EXPORT_ROWS + 1);

  const truncated = rows.length > MAX_CSV_EXPORT_ROWS;
  const limitedRows = truncated ? rows.slice(0, MAX_CSV_EXPORT_ROWS) : rows;

  return {
    csv: buildUsageCsv(limitedRows),
    filename: buildUsageCsvFilename(range.from, range.to, new Date(), range),
    rowCount: limitedRows.length,
    truncated,
  };
}
