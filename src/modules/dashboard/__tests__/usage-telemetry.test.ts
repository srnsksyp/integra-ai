import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import { describe, it } from "node:test";
import { initTRPC, TRPCError } from "@trpc/server";
import { drizzle } from "drizzle-orm/pg-proxy";

import { REVERSED_DATE_RANGE_MESSAGE } from "@/lib/filters";
import {
  buildAiUsageEventRecord,
  getAiProcessingElapsedMs,
  type RecordAiUsageInput,
} from "@/lib/ai-usage-telemetry";
import { isKnownAiModelPricing } from "@/lib/ai-pricing";
import { formatRetryCount } from "../ui/components/usage-formatting";
import {
  parseDateBoundary,
  usageByMeetingInputSchema,
  usageSummaryInputSchema,
} from "../server/usage-telemetry";

const load = createRequire(import.meta.url);

interface StoredMeeting {
  id: string;
  userId: string;
  name: string;
  status: string;
  aiProcessingElapsedMs?: number;
}

interface StoredUsageEvent {
  id: string;
  userId: string;
  meetingId: string | null;
  pipeline: "summary" | "tasks" | "risks" | "ask_ai" | "chapters";
  model: string;
  promptTokens: number | null;
  completionTokens: number | null;
  totalTokens: number | null;
  latencyMs: number;
  retryCount?: number | null;
  estimatedCostUsdMicros: number | null;
  status: "succeeded" | "failed";
  createdAt: Date;
}

const toPgTs = (d: Date) =>
  d.toISOString().replace("T", " ").replace("Z", "");

function createInMemoryUsageDb(seed: {
  meetings: StoredMeeting[];
  events: StoredUsageEvent[];
}) {
  function filterEvents(sqlText: string, params: unknown[]) {
    const normalized = sqlText.replace(/\s+/g, " ").trim();
    const whereParams = normalized.match(/where \(?"ai_usage_events"\."user_id" = \$(\d+)/);
    const userIndex = whereParams ? Number(whereParams[1]) - 1 : 0;
    const userId = params[userIndex] as string;
    let idx = userIndex + 1;
    let meetingIdFilter: string | undefined;
    let fromDate: Date | undefined;
    let toDate: Date | undefined;

    if (normalized.includes('"ai_usage_events"."meeting_id" = $')) {
      meetingIdFilter = params[idx++] as string;
    }
    if (normalized.includes('"ai_usage_events"."created_at" >= $')) {
      const raw = params[idx++];
      fromDate = raw instanceof Date ? raw : new Date(String(raw));
    }
    if (normalized.includes('"ai_usage_events"."created_at" <= $')) {
      const raw = params[idx++];
      toDate = raw instanceof Date ? raw : new Date(String(raw));
    }

    return seed.events.filter((ev) => {
      if (ev.userId !== userId) return false;
      if (meetingIdFilter !== undefined && ev.meetingId !== meetingIdFilter) {
        return false;
      }
      if (fromDate && ev.createdAt.getTime() < fromDate.getTime()) return false;
      if (toDate && ev.createdAt.getTime() > toDate.getTime()) return false;
      return true;
    });
  }

  function summarize(list: StoredUsageEvent[]) {
    const promptTokens = list.reduce((acc, e) => acc + (e.promptTokens ?? 0), 0);
    const completionTokens = list.reduce(
      (acc, e) => acc + (e.completionTokens ?? 0),
      0
    );
    const totalTokens = list.reduce((acc, e) => acc + (e.totalTokens ?? 0), 0);
    const cost = list.reduce(
      (acc, e) => acc + (e.estimatedCostUsdMicros ?? 0),
      0
    );
    const avgLatency =
      list.length === 0
        ? 0
        : list.reduce((acc, e) => acc + e.latencyMs, 0) / list.length;
    const succeededCount = list.filter((e) => e.status === "succeeded").length;
    const failedCount = list.filter((e) => e.status === "failed").length;
    const missingUsageCount = list.filter(
      (e) => e.promptTokens === null || e.completionTokens === null
    ).length;

    return {
      promptTokens: String(promptTokens),
      completionTokens: String(completionTokens),
      totalTokens: String(totalTokens),
      estimatedCostUsdMicros: String(cost),
      avgLatencyMs: String(avgLatency),
      totalAttemptDurationMs: String(list.reduce((acc, e) => acc + e.latencyMs, 0)),
      eventCount: String(list.length),
      succeededCount: String(succeededCount),
      failedCount: String(failedCount),
      retryCount: String(list.reduce((sum, e) => sum + (e.retryCount ?? 0), 0)),
      missingRetryEventsCount: String(list.filter((e) => e.retryCount == null).length),
      pricedEventsCount: String(list.filter((e) => e.estimatedCostUsdMicros !== null).length),
      knownPricedEventsCount: String(list.filter((e) =>
        isKnownAiModelPricing(e.model) && e.estimatedCostUsdMicros !== null
      ).length),
      missingUsageEventsCount: String(missingUsageCount),
    };
  }

  return drizzle(async (sqlText, params) => {
    const normalized = sqlText.replace(/\s+/g, " ").trim();

    // Meeting ownership check in getUsageByMeeting
    if (
      normalized.includes('from "meetings"') &&
      normalized.includes('"meetings"."id" = $1') &&
      normalized.includes('"meetings"."user_id" = $2')
    ) {
      const meetingId = params[0] as string;
      const userId = params[1] as string;
      const match = seed.meetings.find(
        (m) => m.id === meetingId && m.userId === userId
      );
      return {
        rows: match ? [[match.id, match.name, match.status, match.aiProcessingElapsedMs ?? null]] : [],
      };
    }

    // Has-any-history existence check
    if (
      normalized ===
      'select "id" from "ai_usage_events" where "ai_usage_events"."user_id" = $1 limit $2'
    ) {
      const userId = params[0] as string;
      const first = seed.events.find((e) => e.userId === userId);
      return { rows: first ? [[first.id]] : [] };
    }

    // Export CSV query or event list query
    if (
      normalized.includes('from "ai_usage_events"') &&
      !normalized.includes("count(*)")
    ) {
      const matching = filterEvents(sqlText, params).sort(
        (a, b) =>
          b.createdAt.getTime() - a.createdAt.getTime() ||
          b.id.localeCompare(a.id)
      );
      const limitParam = Number(params[params.length - 1] ?? 100);
      const sliced = matching.slice(0, limitParam);

      if (normalized.includes('"ai_usage_events"."id",')) {
        return {
          rows: sliced.map((e) => [
            e.id,
            e.meetingId,
            e.pipeline,
            e.model,
            e.promptTokens,
            e.completionTokens,
            e.totalTokens,
            e.latencyMs,
            e.estimatedCostUsdMicros,
            e.status,
            e.retryCount ?? null,
            toPgTs(e.createdAt),
          ]),
        };
      }

      return {
        rows: sliced.map((e) => [
          toPgTs(e.createdAt),
          e.meetingId,
          e.pipeline,
          e.model,
          e.promptTokens,
          e.completionTokens,
          e.totalTokens,
          e.latencyMs,
          e.estimatedCostUsdMicros,
          e.status,
          e.retryCount ?? null,
        ]),
      };
    }

    // Group by pipeline
    if (normalized.includes('group by "ai_usage_events"."pipeline"')) {
      const matching = filterEvents(sqlText, params);
      const byPipe = new Map<string, StoredUsageEvent[]>();
      for (const ev of matching) {
        const arr = byPipe.get(ev.pipeline) ?? [];
        arr.push(ev);
        byPipe.set(ev.pipeline, arr);
      }
      const rows = [...byPipe.entries()]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([pipeline, list]) => {
          const s = summarize(list);
          return [
            pipeline,
            s.eventCount,
            s.succeededCount,
            s.retryCount,
            s.missingRetryEventsCount,
            s.failedCount,
            s.promptTokens,
            s.completionTokens,
            s.totalTokens,
            s.estimatedCostUsdMicros,
            s.avgLatencyMs,
            s.totalAttemptDurationMs,
            s.knownPricedEventsCount,
          ];
        });
      return { rows };
    }

    // Group by model
    if (normalized.includes('group by "ai_usage_events"."model"')) {
      const matching = filterEvents(sqlText, params);
      const byModel = new Map<string, StoredUsageEvent[]>();
      for (const ev of matching) {
        const arr = byModel.get(ev.model) ?? [];
        arr.push(ev);
        byModel.set(ev.model, arr);
      }
      const rows = [...byModel.entries()]
        .map(([model, list]) => ({ model, list, s: summarize(list) }))
        .sort(
          (a, b) =>
            Number(b.s.estimatedCostUsdMicros) -
              Number(a.s.estimatedCostUsdMicros) ||
            Number(b.s.totalTokens) - Number(a.s.totalTokens) ||
            a.model.localeCompare(b.model)
        )
        .map(({ model, s }) => [
          model,
          s.pricedEventsCount,
          s.eventCount,
          s.succeededCount,
          s.retryCount,
          s.missingRetryEventsCount,
          s.failedCount,
          s.promptTokens,
          s.completionTokens,
          s.totalTokens,
          s.estimatedCostUsdMicros,
          s.avgLatencyMs,
        ]);
      return { rows };
    }

    // Group by meeting
    if (normalized.includes('group by "ai_usage_events"."meeting_id"')) {
      const userId = params[0] as string;
      const matching = filterEvents(sqlText, params);
      const byMeeting = new Map<string | null, StoredUsageEvent[]>();
      for (const ev of matching) {
        const arr = byMeeting.get(ev.meetingId) ?? [];
        arr.push(ev);
        byMeeting.set(ev.meetingId, arr);
      }
      const rows = [...byMeeting.entries()]
        .map(([meetingId, list]) => {
          const meeting = meetingId
            ? seed.meetings.find(
                (m) => m.id === meetingId && m.userId === userId
              )
            : null;
          const s = summarize(list);
          const maxCreated = new Date(
            Math.max(...list.map((e) => e.createdAt.getTime()))
          );
          return {
            meetingId,
            meetingName: meeting?.name ?? null,
            meetingStatus: meeting?.status ?? null,
            s,
            maxCreated,
          };
        })
        .sort(
          (a, b) =>
            b.maxCreated.getTime() - a.maxCreated.getTime() ||
            Number(b.s.estimatedCostUsdMicros) -
              Number(a.s.estimatedCostUsdMicros)
        )
        .map(({ meetingId, meetingName, meetingStatus, s, maxCreated }) => [
          meetingId,
          meetingName,
          meetingStatus,
          s.eventCount,
          s.succeededCount,
          s.retryCount,
          s.missingRetryEventsCount,
          s.failedCount,
          s.promptTokens,
          s.completionTokens,
          s.totalTokens,
          s.estimatedCostUsdMicros,
          s.avgLatencyMs,
          toPgTs(maxCreated),
        ]).slice(0, Number(params.at(-1)));
      return { rows };
    }

    // Overall totals query
    if (normalized.includes('from "ai_usage_events"')) {
      const matching = filterEvents(sqlText, params);
      const s = summarize(matching);
      return {
        rows: [
          [
            s.promptTokens,
            s.completionTokens,
            s.totalTokens,
            s.estimatedCostUsdMicros,
            s.avgLatencyMs,
            s.totalAttemptDurationMs,
            s.eventCount,
            s.succeededCount,
            s.retryCount,
            s.missingRetryEventsCount,
            s.failedCount,
            s.missingUsageEventsCount,
          ],
        ],
      };
    }

    return { rows: [] };
  });
}

describe("ai_usage_events migration and schema alignment (#364)", () => {
  it("uses unique migration 0020 after current main migrations and defines required columns, FKs, constraints, and indexes", async () => {
    const drizzleDir = join(process.cwd(), "drizzle");
    const entries = await readdir(drizzleDir);
    const sqlFiles = entries.filter((name) => name.endsWith(".sql")).sort();

    assert.ok(sqlFiles.includes("0011_email_notification_preferences.sql"));
    assert.ok(sqlFiles.includes("0020_ai_usage_events.sql"));
    assert.strictEqual(
      sqlFiles.filter((name) => name.startsWith("0020_")).length,
      1
    );

    const [sql, retryCoverage, schema] = await Promise.all([
      readFile(join(drizzleDir, "0020_ai_usage_events.sql"), "utf8"),
      readFile(join(drizzleDir, "0021_ai_usage_retry_coverage.sql"), "utf8"),
      readFile(join(process.cwd(), "src", "db", "schema.ts"), "utf8"),
    ]);

    assert.match(sql, /CREATE TYPE "public"\."ai_usage_pipeline" AS ENUM/i);
    for (const pipeline of ["summary", "tasks", "risks", "ask_ai", "chapters"]) {
      assert.match(sql, new RegExp(`'${pipeline}'`));
    }
    assert.match(sql, /CREATE TYPE "public"\."ai_usage_status" AS ENUM/i);
    assert.match(sql, /'succeeded'/);
    assert.match(sql, /'failed'/);

    assert.match(
      sql,
      /"user_id" text NOT NULL REFERENCES "user"\("id"\) ON DELETE CASCADE/i
    );
    assert.match(
      sql,
      /"meeting_id" text REFERENCES "meetings"\("id"\) ON DELETE SET NULL/i
    );
    assert.match(
      sql,
      /CREATE INDEX "ai_usage_events_user_created_idx"\s+ON "ai_usage_events" \("user_id", "created_at"\);/i
    );
    assert.match(
      sql,
      /CREATE INDEX "ai_usage_events_meeting_pipeline_idx"\s+ON "ai_usage_events" \("meeting_id", "pipeline"\);/i
    );
    assert.match(sql, /CHECK \("latency_ms" >= 0\)/i);
    assert.match(sql, /CHECK \("retry_count" >= 0\)/i);
    assert.match(sql, /"estimated_cost_usd_micros" bigint/i);

    assert.match(retryCoverage, /ALTER COLUMN "retry_count" DROP NOT NULL/);
    assert.match(retryCoverage, /ALTER COLUMN "retry_count" DROP DEFAULT/);
    assert.match(retryCoverage, /UPDATE "ai_usage_events" SET "retry_count" = NULL/);
    assert.match(schema, /retryCount: integer\("retry_count"\),/);
    assert.match(schema, /ai_usage_events/);
    assert.match(schema, /ai_usage_events_user_created_idx/);
    assert.match(schema, /ai_usage_events_meeting_pipeline_idx/);
  });
});

describe("date range validation (#364)", () => {
  it("keeps elapsed processing unknown without valid request and completion boundaries", () => {
    assert.strictEqual(getAiProcessingElapsedMs(undefined, 4_200), null);
    assert.strictEqual(getAiProcessingElapsedMs(5_000, 4_200), null);
    assert.strictEqual(getAiProcessingElapsedMs(4_200, Number.NaN), null);
    assert.strictEqual(getAiProcessingElapsedMs(4_200, 4_200), 0);
  });

  it("parses inclusive date-only boundaries and rejects reversed or invalid dates", () => {
    const start = parseDateBoundary("2026-12-01", "start");
    const end = parseDateBoundary("2026-12-01", "end");
    assert.strictEqual(start?.toISOString(), "2026-12-01T00:00:00.000Z");
    assert.strictEqual(end?.toISOString(), "2026-12-01T23:59:59.999Z");

    assert.strictEqual(parseDateBoundary("2026-02-31", "start"), null);

    const reversed = usageSummaryInputSchema.safeParse({
      from: "2026-12-10",
      to: "2026-12-01",
    });
    assert.strictEqual(reversed.success, false);
    if (!reversed.success) {
      assert.ok(
        reversed.error.issues.some((i) => i.message === REVERSED_DATE_RANGE_MESSAGE)
      );
    }

    assert.strictEqual(
      usageByMeetingInputSchema.safeParse({
        meetingId: "mtg_1",
        from: "2026-12-01",
        to: "2026-12-01",
      }).success,
      true
    );
  });
});

describe("dashboard AI usage router aggregation, owner isolation, and CSV export (#364)", () => {
  it("enforces auth, isolates owners, aggregates multi-model/pipeline metrics, and exports scoped CSV", async (t) => {
    function mockModule(resolvedPath: string, exportsObj: unknown) {
      const previous = load.cache[resolvedPath];
      load.cache[resolvedPath] = {
        filename: resolvedPath,
        loaded: true,
        exports: exportsObj,
      } as NodeJS.Module;
      t.after(() => {
        if (previous) load.cache[resolvedPath] = previous;
        else delete load.cache[resolvedPath];
      });
    }

    const seed: Parameters<typeof createInMemoryUsageDb>[0] = {
      meetings: [
        { id: "mtg_a1", userId: "user_a", name: "Roadmap Sync", status: "completed" },
        { id: "mtg_a2", userId: "user_a", name: "Design Review", status: "completed" },
        { id: "mtg_b1", userId: "user_b", name: "Secret Board", status: "completed" },
      ],
      events: [
        {
          id: "ev_1",
          userId: "user_a",
          meetingId: "mtg_a1",
          pipeline: "summary",
          model: "gpt-4o",
          promptTokens: 2_000,
          completionTokens: 500,
          totalTokens: 2_500,
          latencyMs: 1_200,
          retryCount: 1,
          estimatedCostUsdMicros: 10_000,
          status: "succeeded",
          createdAt: new Date("2026-12-10T10:00:00.000Z"),
        },
        {
          id: "ev_2",
          userId: "user_a",
          meetingId: "mtg_a1",
          pipeline: "tasks",
          model: "gpt-4o-mini",
          promptTokens: 1_000,
          completionTokens: 200,
          totalTokens: 1_200,
          latencyMs: 400,
          estimatedCostUsdMicros: 270,
          status: "succeeded",
          createdAt: new Date("2026-12-10T10:05:00.000Z"),
        },
        {
          id: "ev_3",
          userId: "user_a",
          meetingId: "mtg_a2",
          pipeline: "ask_ai",
          model: "custom-model-v1",
          promptTokens: 500,
          completionTokens: 100,
          totalTokens: 600,
          latencyMs: 500,
          estimatedCostUsdMicros: 0,
          status: "succeeded",
          createdAt: new Date("2026-12-15T12:00:00.000Z"),
        },
        {
          id: "ev_4",
          userId: "user_a",
          meetingId: null,
          pipeline: "risks",
          model: "gpt-4o",
          promptTokens: null,
          completionTokens: null,
          totalTokens: null,
          latencyMs: 900,
          estimatedCostUsdMicros: null,
          status: "failed",
          createdAt: new Date("2026-12-20T08:00:00.000Z"),
        },
        {
          id: "ev_b1",
          userId: "user_b",
          meetingId: "mtg_b1",
          pipeline: "summary",
          model: "gpt-4o",
          promptTokens: 9_000,
          completionTokens: 3_000,
          totalTokens: 12_000,
          latencyMs: 2_000,
          estimatedCostUsdMicros: 52_500,
          status: "succeeded",
          createdAt: new Date("2026-12-10T10:00:00.000Z"),
        },
      ],
    };
    const fakeDb = createInMemoryUsageDb(seed);

    const trpc = initTRPC
      .context<{ auth: { user: { id: string } } | null }>()
      .create();
    const protectedProcedure = trpc.procedure.use(({ ctx, next }) => {
      if (!ctx.auth) {
        throw new TRPCError({ code: "UNAUTHORIZED" });
      }
      return next({ ctx: { ...ctx, auth: ctx.auth } });
    });

    mockModule(load.resolve("../../../db"), { db: fakeDb });
    mockModule(load.resolve("../../../trpc/init"), {
      createTRPCRouter: trpc.router,
      protectedProcedure,
    });

    const usageServicePath = load.resolve("../server/usage-telemetry.ts");
    const proceduresPath = load.resolve("../server/procedures.ts");
    delete load.cache[usageServicePath];
    delete load.cache[proceduresPath];

    const { dashboardRouter } = load(proceduresPath);

    const anonCaller = dashboardRouter.createCaller({ auth: null });
    await assert.rejects(anonCaller.getUsageSummary({}), {
      code: "UNAUTHORIZED",
    });
    await assert.rejects(
      anonCaller.getUsageByMeeting({ meetingId: "mtg_a1" }),
      { code: "UNAUTHORIZED" }
    );
    await assert.rejects(anonCaller.exportUsageCsv({}), {
      code: "UNAUTHORIZED",
    });

    const callerA = dashboardRouter.createCaller({
      auth: { user: { id: "user_a" } },
    });
    const callerB = dashboardRouter.createCaller({
      auth: { user: { id: "user_b" } },
    });
    const callerEmpty = dashboardRouter.createCaller({
      auth: { user: { id: "user_empty" } },
    });

    // Empty user returns zeroed totals without division by zero
    const emptySummary = await callerEmpty.getUsageSummary({});
    assert.strictEqual(emptySummary.hasAnyHistory, false);
    assert.strictEqual(emptySummary.totals.eventCount, 0);
    assert.strictEqual(emptySummary.totals.avgLatencyMs, 0);
    assert.strictEqual(emptySummary.totals.estimatedCostUsdMicros, 0);

    // User A sees only User A's 4 events (including deleted meeting null meetingId & failed event)
    const summaryA = await callerA.getUsageSummary({});
    assert.strictEqual(summaryA.hasAnyHistory, true);
    assert.strictEqual(summaryA.totals.eventCount, 4);
    assert.strictEqual(summaryA.totals.succeededCount, 3);
    assert.strictEqual(summaryA.totals.failedCount, 1);
    assert.strictEqual(summaryA.totals.retryCount, 1);
    assert.strictEqual(summaryA.totals.missingRetryEventsCount, 3);
    assert.strictEqual(formatRetryCount(summaryA.totals), "1 retry measured · 3 unmeasured");
    assert.strictEqual(summaryA.totals.pricedEventsCount, 2);
    assert.strictEqual(summaryA.meetingsTruncated, false);
    assert.strictEqual(summaryA.meetings.find((row: { meetingId: string }) => row.meetingId === "mtg_a1").retryCount, 1);
    assert.strictEqual(summaryA.totals.promptTokens, 3_500);
    assert.strictEqual(summaryA.totals.completionTokens, 800);
    assert.strictEqual(summaryA.totals.totalTokens, 4_300);
    assert.strictEqual(summaryA.totals.estimatedCostUsdMicros, 10_270);
    assert.strictEqual(summaryA.totals.avgLatencyMs, 750);
    assert.strictEqual(summaryA.totals.unknownPricingEventsCount, 1);
    assert.strictEqual(summaryA.totals.missingUsageEventsCount, 1);
    assert.strictEqual(summaryA.byPipeline.length, 4);
    assert.strictEqual(summaryA.byModel.length, 3);

    // User B sees only User B's 1 event
    const summaryB = await callerB.getUsageSummary({});
    assert.strictEqual(summaryB.totals.eventCount, 1);
    assert.strictEqual(summaryB.totals.missingRetryEventsCount, 1);
    assert.strictEqual(formatRetryCount(summaryB.totals), "Retries unavailable");
    assert.strictEqual(summaryB.totals.estimatedCostUsdMicros, 52_500);

    // Date range filtering including exact boundary timestamps
    const filteredA = await callerA.getUsageSummary({
      from: "2026-12-10T10:00:00.000Z",
      to: "2026-12-10T10:05:00.000Z",
    });
    assert.strictEqual(filteredA.totals.eventCount, 2);
    assert.strictEqual(filteredA.totals.estimatedCostUsdMicros, 10_270);

    // Empty date range still reports hasAnyHistory = true
    const emptyRangeA = await callerA.getUsageSummary({
      from: "2026-01-01",
      to: "2026-01-31",
    });
    assert.strictEqual(emptyRangeA.hasAnyHistory, true);
    assert.strictEqual(emptyRangeA.totals.eventCount, 0);

    // Reversed date range throws BAD_REQUEST
    await assert.rejects(
      callerA.getUsageSummary({ from: "2026-12-20", to: "2026-12-10" }),
      { code: "BAD_REQUEST" }
    );

    // Cross-owner meeting telemetry is rejected with NOT_FOUND
    await assert.rejects(
      callerA.getUsageByMeeting({ meetingId: "mtg_b1" }),
      { code: "NOT_FOUND" }
    );
    await assert.rejects(
      callerB.getUsageByMeeting({ meetingId: "mtg_a1" }),
      { code: "NOT_FOUND" }
    );

    // Owner-scoped meeting telemetry succeeds
    const meetingA1 = await callerA.getUsageByMeeting({ meetingId: "mtg_a1" });
    assert.strictEqual(meetingA1.meeting.name, "Roadmap Sync");
    assert.strictEqual(meetingA1.totals.eventCount, 2);
    assert.strictEqual(meetingA1.meeting.aiProcessingElapsedMs, null);
    assert.strictEqual(meetingA1.events.length, 2);
    assert.strictEqual(meetingA1.totals.retryCount, 1);
    assert.strictEqual(meetingA1.events[1].retryCount, 1);
    assert.strictEqual(meetingA1.events[0].retryCount, null);

    // Owner-scoped & date-filtered CSV export
    const csvA = await callerA.exportUsageCsv({
      from: "2026-12-10",
      to: "2026-12-15",
    });
    assert.strictEqual(csvA.rowCount, 3);
    assert.ok(!csvA.csv.includes("mtg_b1"));
    assert.ok(csvA.csv.includes("mtg_a1"));
    assert.ok(csvA.csv.includes("custom-model-v1"));
    assert.ok(csvA.csv.includes('"custom-model-v1","500","100","600","500","","succeeded",""'));
    assert.ok(csvA.csv.includes('"succeeded","1"'));
    assert.ok(csvA.csv.includes('"succeeded",""'));

    const localCsv = await callerA.exportUsageCsv({
      from: "2026-12-10T08:00:00.000Z",
      to: "2026-12-16T07:59:59.999Z",
      localFrom: "2026-12-10",
      localTo: "2026-12-15",
    });
    assert.strictEqual(localCsv.filename, "integra-ai-usage-2026-12-10-to-2026-12-15.csv");
    assert.strictEqual(localCsv.csv, csvA.csv);

    await t.test("counts a retried summary and one extraction with separate elapsed and attempt duration", async () => {
      const requestedAt = new Date("2026-12-21T10:00:00.000Z").getTime();
      const aiProcessingElapsedMs = getAiProcessingElapsedMs(requestedAt, requestedAt + 4_200);
      assert.strictEqual(aiProcessingElapsedMs, 4_200);
      const userId = "fixture_owner";
      const meetingId = "mtg_retried";
      seed.meetings.push({
        id: meetingId,
        userId,
        name: "Retry review fixture",
        status: "completed",
        aiProcessingElapsedMs,
      });
      const step = { runId: "fixture-run", stepId: "generate-summary" };
      const firstAttempt: RecordAiUsageInput = {
        userId,
        meetingId,
        model: "gpt-4o",
        pipeline: "summary",
        workflowAttempt: { ...step, attempt: 0 },
        latencyMs: 1_000,
        usage: { promptTokens: 400, cachedTokens: 0, completionTokens: 50, totalTokens: 450 },
        status: "failed",
      };
      const successfulRetry: RecordAiUsageInput = {
        ...firstAttempt,
        workflowAttempt: { ...step, attempt: 1 },
        latencyMs: 2_000,
        usage: { promptTokens: 1_000, cachedTokens: 400, completionTokens: 200, totalTokens: 1_200 },
        status: "succeeded",
      };
      const extraction: RecordAiUsageInput = {
        userId,
        meetingId,
        model: "gpt-4o-mini",
        pipeline: "tasks",
        latencyMs: 2_000,
        usage: { promptTokens: 1_000, cachedTokens: 0, completionTokens: 200, totalTokens: 1_200 },
        retryCount: 0,
        status: "succeeded",
      };
      const uniqueEvents = new Map<string, StoredUsageEvent>();
      for (const [input, endedAt] of [
        [firstAttempt, 1_000],
        [successfulRetry, 3_200],
        [extraction, 4_200],
        [successfulRetry, 3_200],
      ] as const) {
        const row = buildAiUsageEventRecord(input);
        assert.ok(row);
        const id = row.id ?? "fixture-task";
        if (!uniqueEvents.has(id)) {
          uniqueEvents.set(id, {
            ...row,
            id,
            meetingId,
            promptTokens: row.promptTokens ?? null,
            completionTokens: row.completionTokens ?? null,
            totalTokens: row.totalTokens ?? null,
            estimatedCostUsdMicros: row.estimatedCostUsdMicros ?? null,
            createdAt: new Date(requestedAt + endedAt + 5_000),
          });
        }
      }
      seed.events.push(...uniqueEvents.values());

      const owner = dashboardRouter.createCaller({ auth: { user: { id: userId } } });
      const usage = await owner.getUsageByMeeting({ meetingId });
      assert.strictEqual(usage.meeting.aiProcessingElapsedMs, 4_200);
      assert.strictEqual(usage.totals.totalAttemptDurationMs, 5_000);
      assert.strictEqual(usage.totals.avgLatencyMs, 1_667);
      assert.strictEqual(usage.totals.totalTokens, 2_850);
      assert.strictEqual(usage.totals.estimatedCostUsdMicros, 5_770);
      assert.deepEqual(usage.byPipeline.map((row: {
        pipeline: string; succeededCount: number; eventCount: number; retryCount: number;
        totalAttemptDurationMs: number; estimatedCostUsdMicros: number;
      }) => [
        row.pipeline, row.succeededCount, row.eventCount, row.retryCount,
        row.totalAttemptDurationMs, row.estimatedCostUsdMicros
      ]), [
        ["summary", 1, 2, 1, 3_000, 5_500],
        ["tasks", 1, 1, 0, 2_000, 270],
      ]);
      assert.deepEqual(usage.events.map((row: StoredUsageEvent) => row.estimatedCostUsdMicros), [270, 4_000, 1_500]);
      const overall = await owner.getUsageSummary({});
      assert.deepEqual(overall.totals, usage.totals);
      assert.deepEqual(overall.byModel, usage.byModel);
      const csv = await owner.exportUsageCsv({});
      assert.strictEqual(csv.rowCount, 3);
      assert.match(csv.csv, /"0\.001500","failed","0"/);
      assert.match(csv.csv, /"0\.004000","succeeded","1"/);
      assert.match(csv.csv, /"0\.000270","succeeded","0"/);
      assert.doesNotMatch(csv.csv, /ask_ai/);
      await assert.rejects(callerA.getUsageByMeeting({ meetingId }), { code: "NOT_FOUND" });

      const failed = seed.events.find((row) => row.meetingId === meetingId && row.status === "failed")!;
      failed.promptTokens = failed.completionTokens = failed.totalTokens = null;
      failed.estimatedCostUsdMicros = null;
      const partial = await owner.getUsageByMeeting({ meetingId });
      assert.strictEqual(partial.totals.totalTokens, 2_400);
      assert.strictEqual(partial.totals.estimatedCostUsdMicros, 4_270);
      assert.strictEqual(partial.totals.missingUsageEventsCount, 1);
      assert.strictEqual(partial.byPipeline[0].pricedEventsCount, 1);
      assert.strictEqual(partial.totals.retryCount, 1);
      assert.match((await owner.exportUsageCsv({})).csv, /"1000","","failed","0"/);
      const noEvents = await owner.getUsageByMeeting({ meetingId, from: "2026-12-22" });
      assert.strictEqual(noEvents.totals.eventCount, 0);
      assert.strictEqual(noEvents.meeting.aiProcessingElapsedMs, 4_200);
    });

    for (let i = 0; i < 48; i++) {
      seed.events.push({ ...seed.events[0], id: `extra_${i}`, meetingId: `meeting_${i}` });
    }
    const limited = await callerA.getUsageSummary({});
    assert.strictEqual(limited.meetingsTruncated, true);
    assert.strictEqual(limited.meetings.length, 50);
    assert.strictEqual(limited.totals.eventCount, 52);
    assert.strictEqual(limited.totals.retryCount, 49);
  });
});
