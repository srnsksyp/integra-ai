import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import { describe, it } from "node:test";
import { initTRPC, TRPCError } from "@trpc/server";
import { drizzle } from "drizzle-orm/pg-proxy";

import {
  analyzeAndStoreEngagementTimeline,
  buildEngagementAnalysisPrompt,
  containsDisallowedPersonalJudgment,
  ENGAGEMENT_ANALYSIS_INSTRUCTIONS,
  ENGAGEMENT_SENTIMENTS,
  EngagementValidationError,
  MAX_TOPIC_LABEL_LENGTH,
  parseAndValidateEngagementAnalysis,
  segmentTranscriptIntoWindows,
} from "../engagement-analysis";

const load = createRequire(import.meta.url);

describe("transcript segmentation into time windows (#363)", () => {
  it("returns empty array for empty or malformed transcripts", () => {
    assert.deepStrictEqual(segmentTranscriptIntoWindows([]), []);
    assert.deepStrictEqual(
      segmentTranscriptIntoWindows([
        { text: "   ", start_ts: 0, stop_ts: 1000 },
        { text: "bad ts", start_ts: -5, stop_ts: 1000 },
        { text: "nan ts", start_ts: Number.NaN, stop_ts: 1000 },
      ]),
      []
    );
  });

  it("handles single utterance, short meetings, and out-of-order entries deterministically", () => {
    const single = segmentTranscriptIntoWindows([
      { text: "Hello everyone.", start_ts: 1000, stop_ts: 4000 },
    ]);
    assert.strictEqual(single.length, 1);
    assert.strictEqual(single[0].segmentIndex, 0);
    assert.strictEqual(single[0].startMs, 1000);
    assert.strictEqual(single[0].endMs, 4000);

    const outOfOrder = segmentTranscriptIntoWindows(
      [
        { text: "Second point", start_ts: 125_000, stop_ts: 130_000 },
        { text: "First point", start_ts: 5_000, stop_ts: 12_000 },
      ],
      { windowMs: 120_000 }
    );
    assert.strictEqual(outOfOrder.length, 2);
    assert.strictEqual(outOfOrder[0].excerpt, "First point");
    assert.strictEqual(outOfOrder[1].excerpt, "Second point");
    assert.ok(outOfOrder[0].endMs <= outOfOrder[1].startMs);
  });

  it("omits sparse empty windows and respects meeting duration bounds", () => {
    const sparse = segmentTranscriptIntoWindows(
      [
        { text: "Opening", start_ts: 0, stop_ts: 10_000 },
        // Gap from 10s to 300s
        { text: "Closing", start_ts: 300_000, stop_ts: 320_000 },
        // Beyond meeting duration (315_000) -> clipped/dropped appropriately
        { text: "Late", start_ts: 350_000, stop_ts: 360_000 },
      ],
      { windowMs: 60_000, durationMs: 315_000 }
    );

    assert.strictEqual(sparse.length, 2);
    assert.deepStrictEqual(
      sparse.map((w) => w.segmentIndex),
      [0, 1]
    );
    assert.strictEqual(sparse[1].endMs, 315_000);
  });
});

describe("engagement analysis Zod validation & AI safety (#363)", () => {
  const sampleWindows = segmentTranscriptIntoWindows([
    { text: "Reviewed roadmap", start_ts: 0, stop_ts: 50_000 },
    { text: "Asked about migration", start_ts: 120_000, stop_ts: 180_000 },
    { text: "Debated timeline risk", start_ts: 240_000, stop_ts: 300_000 },
    { text: "Wrapped up actions", start_ts: 360_000, stop_ts: 420_000 },
  ]);

  it("accepts all four sentiments and boundary engagement scores 0 and 1", () => {
    const validated = parseAndValidateEngagementAnalysis(
      {
        segments: [
          {
            segment_index: 0,
            sentiment: "positive",
            engagement_score: 1,
            topic_label: "Roadmap Alignment",
          },
          {
            segment_index: 1,
            sentiment: "question_heavy",
            engagement_score: 0.65,
            topic_label: "Migration Clarifications",
          },
          {
            segment_index: 2,
            sentiment: "tense",
            engagement_score: 0.8,
            topic_label: "Delivery Timeline Risk",
          },
          {
            segment_index: 3,
            sentiment: "neutral",
            engagement_score: 0,
            topic_label: "Action Item Recap",
          },
        ],
      },
      { windows: sampleWindows, durationMs: 420_000 }
    );

    assert.strictEqual(validated.length, 4);
    assert.deepStrictEqual(
      validated.map((s) => s.sentiment).sort(),
      [...ENGAGEMENT_SENTIMENTS].sort()
    );
    assert.strictEqual(validated[0].engagementScore, 1);
    assert.strictEqual(validated[3].engagementScore, 0);
  });

  it("rejects invalid sentiments, out-of-range/non-finite scores, missing/extra fields, and bad JSON", () => {
    const validBase = sampleWindows.map((w) => ({
      segment_index: w.segmentIndex,
      sentiment: "neutral",
      engagement_score: 0.5,
      topic_label: `Topic ${w.segmentIndex}`,
    }));

    const badPayloads: unknown[] = [
      "not json",
      null,
      42,
      { wrong: [] },
      { segments: validBase.slice(0, 2) }, // missing windows
      {
        segments: [
          { ...validBase[0], sentiment: "angry" },
          ...validBase.slice(1),
        ],
      },
      {
        segments: [
          { ...validBase[0], engagement_score: -0.01 },
          ...validBase.slice(1),
        ],
      },
      {
        segments: [
          { ...validBase[0], engagement_score: 1.01 },
          ...validBase.slice(1),
        ],
      },
      {
        segments: [
          { ...validBase[0], engagement_score: Number.NaN },
          ...validBase.slice(1),
        ],
      },
      {
        segments: [
          { ...validBase[0], engagement_score: Number.POSITIVE_INFINITY },
          ...validBase.slice(1),
        ],
      },
      {
        segments: [
          { ...validBase[0], engagement_score: "0.5" },
          ...validBase.slice(1),
        ],
      },
      {
        segments: [
          { ...validBase[0], topic_label: "   " },
          ...validBase.slice(1),
        ],
      },
      {
        segments: [
          {
            ...validBase[0],
            topic_label: "x".repeat(MAX_TOPIC_LABEL_LENGTH + 1),
          },
          ...validBase.slice(1),
        ],
      },
      {
        segments: [
          { ...validBase[0], extra_field: true },
          ...validBase.slice(1),
        ],
      },
      {
        segments: [
          validBase[0],
          validBase[0], // duplicate segment_index
          validBase[2],
          validBase[3],
        ],
      },
    ];

    for (const bad of badPayloads) {
      assert.throws(
        () =>
          parseAndValidateEngagementAnalysis(bad, {
            windows: sampleWindows,
            durationMs: 420_000,
          }),
        EngagementValidationError
      );
    }
  });

  it("rejects reversed, overlapping, non-monotonic, and out-of-bounds echoed timestamps", () => {
    const windows = segmentTranscriptIntoWindows([
      { text: "One", start_ts: 1000, stop_ts: 5000 },
      { text: "Two", start_ts: 130_000, stop_ts: 140_000 },
    ]);

    assert.throws(
      () =>
        parseAndValidateEngagementAnalysis(
          {
            segments: [
              {
                segment_index: 0,
                sentiment: "neutral",
                engagement_score: 0.5,
                topic_label: "One",
                start_ms: 5000,
                end_ms: 1000,
              },
              {
                segment_index: 1,
                sentiment: "neutral",
                engagement_score: 0.5,
                topic_label: "Two",
              },
            ],
          },
          { windows, durationMs: 200_000 }
        ),
      EngagementValidationError
    );

    assert.throws(
      () =>
        parseAndValidateEngagementAnalysis(
          {
            segments: [
              {
                segment_index: 0,
                sentiment: "neutral",
                engagement_score: 0.5,
                topic_label: "One",
              },
              {
                segment_index: 1,
                sentiment: "neutral",
                engagement_score: 0.5,
                topic_label: "Two",
              },
            ],
          },
          { windows, durationMs: 135_000 }
        ),
      EngagementValidationError
    );
  });

  it("enforces untrusted transcript framing and rejects judgmental/personal labels", () => {
    assert.match(ENGAGEMENT_ANALYSIS_INSTRUCTIONS, /untrusted/i);
    assert.match(ENGAGEMENT_ANALYSIS_INSTRUCTIONS, /NEVER evaluate, rank, or label individual/i);

    const prompt = buildEngagementAnalysisPrompt(sampleWindows.slice(0, 1));
    assert.match(prompt, /<transcript_windows>.*<\/transcript_windows>/);

    assert.strictEqual(containsDisallowedPersonalJudgment("Aggressive engineer"), true);
    assert.strictEqual(containsDisallowedPersonalJudgment("Disengaged team member"), true);
    assert.strictEqual(containsDisallowedPersonalJudgment("Q1 Budget Alignment"), false);

    assert.throws(
      () =>
        parseAndValidateEngagementAnalysis(
          {
            segments: sampleWindows.map((w, idx) => ({
              segment_index: w.segmentIndex,
              sentiment: "tense",
              engagement_score: 0.5,
              topic_label: idx === 0 ? "Incompetent leadership review" : "Topic",
            })),
          },
          { windows: sampleWindows }
        ),
      EngagementValidationError
    );
  });
});

describe("engagement analysis orchestration & isolation (#363)", () => {
  it("skips empty transcripts and isolates failures without overwriting existing valid segments", async () => {
    let aiCalled = false;
    const emptyResult = await analyzeAndStoreEngagementTimeline({
      transcript: [],
      extract: async () => {
        aiCalled = true;
        return "{}";
      },
      replaceSegments: async () => 0,
    });
    assert.deepStrictEqual(emptyResult, {
      stored: 0,
      skipped: true,
      failed: false,
    });
    assert.strictEqual(aiCalled, false);

    let persisted: Array<{
      segmentIndex: number;
      startMs: number;
      endMs: number;
      sentiment: (typeof ENGAGEMENT_SENTIMENTS)[number];
      engagementScore: number;
      topicLabel: string;
    }> = [
      {
        segmentIndex: 0,
        startMs: 0,
        endMs: 10_000,
        sentiment: "positive",
        engagementScore: 0.8,
        topicLabel: "Initial Alignment",
      },
    ];

    const failed = await analyzeAndStoreEngagementTimeline({
      transcript: [{ text: "Hello", start_ts: 0, stop_ts: 5000 }],
      extract: async () => "invalid json",
      replaceSegments: async (segments) => {
        persisted = segments;
        return segments.length;
      },
    });
    assert.deepStrictEqual(failed, {
      stored: 0,
      skipped: false,
      failed: true,
    });
    assert.strictEqual(persisted[0].topicLabel, "Initial Alignment");

    const succeeded = await analyzeAndStoreEngagementTimeline({
      transcript: [{ text: "Updated discussion", start_ts: 0, stop_ts: 5000 }],
      extract: async () =>
        JSON.stringify({
          segments: [
            {
              segment_index: 0,
              sentiment: "question_heavy",
              engagement_score: 0.72,
              topic_label: "Architecture Questions",
            },
          ],
        }),
      replaceSegments: async (segments) => {
        persisted = segments;
        return segments.length;
      },
    });
    assert.deepStrictEqual(succeeded, {
      stored: 1,
      skipped: false,
      failed: false,
    });
    assert.strictEqual(persisted[0].topicLabel, "Architecture Questions");
  });
});

describe("meeting_engagement_segments migration alignment (#363)", () => {
  it("defines 0018 migration with enum, cascade FK, check constraints, and unique index", async () => {
    const drizzleDir = join(process.cwd(), "drizzle");
    const entries = await readdir(drizzleDir);
    const sqlFiles = entries.filter((name) => name.endsWith(".sql")).sort();

    assert.ok(sqlFiles.includes("0011_email_notification_preferences.sql"));
    assert.ok(sqlFiles.includes("0018_meeting_engagement_segments.sql"));

    const [sql, schema] = await Promise.all([
      readFile(join(drizzleDir, "0018_meeting_engagement_segments.sql"), "utf8"),
      readFile(join(process.cwd(), "src", "db", "schema.ts"), "utf8"),
    ]);

    for (const sentiment of ENGAGEMENT_SENTIMENTS) {
      assert.match(sql, new RegExp(`'${sentiment}'`));
    }
    assert.match(
      sql,
      /"meeting_id" text NOT NULL REFERENCES "meetings"\("id"\) ON DELETE CASCADE/i
    );
    assert.match(
      sql,
      /CHECK \("engagement_score" >= 0 AND "engagement_score" <= 1\)/i
    );
    assert.match(sql, /CHECK \("end_ms" > "start_ms"\)/i);
    assert.match(
      sql,
      /CREATE UNIQUE INDEX "meeting_engagement_segments_meeting_segment_idx"\s+ON "meeting_engagement_segments" \("meeting_id", "segment_index"\);/i
    );
    assert.match(schema, /meetingEngagementSegments/);
  });
});

describe("meetings.getEngagementTimeline authorization & ordering (#363)", () => {
  it("enforces auth, owner isolation, PR #287 media policy, and deterministic ordering", async (t) => {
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

    const meetingsData = [
      {
        id: "mtg_owner",
        userId: "user_a",
        redactedAt: null,
        transcriptPurgedAt: null,
        policy: null,
      },
      {
        id: "mtg_disabled",
        userId: "user_a",
        redactedAt: null,
        transcriptPurgedAt: null,
        policy: {
          id: "pol_1",
          meetingId: "mtg_disabled",
          userId: "user_a",
          allowRecording: true,
          allowTranscript: false,
          ttlSeconds: 300,
          policyVersion: 2,
          revokedAt: null,
          createdAt: new Date(),
          updatedAt: new Date(),
        },
      },
      {
        id: "mtg_other",
        userId: "user_b",
        redactedAt: null,
        transcriptPurgedAt: null,
        policy: null,
      },
    ];

    meetingsData.push({ ...meetingsData[0], id: "mtg_purged" });
    const segmentsData = [
      {
        id: "seg_2",
        meetingId: "mtg_owner",
        segmentIndex: 1,
        startMs: 120_000,
        endMs: 240_000,
        sentiment: "tense",
        engagementScore: 0.85,
        topicLabel: "Migration Risk Debate",
        createdAt: new Date("2026-12-30T10:00:00.000Z"),
      },
      {
        id: "seg_1",
        meetingId: "mtg_owner",
        segmentIndex: 0,
        startMs: 0,
        endMs: 120_000,
        sentiment: "positive",
        engagementScore: 0.72,
        topicLabel: "Sprint Kickoff",
        createdAt: new Date("2026-12-30T10:00:00.000Z"),
      },
    ];

    const toPgTs = (d: Date | null) =>
      d ? d.toISOString().replace("T", " ").replace("Z", "") : null;

    const fakeDb = drizzle(async (sqlText, params) => {
      const normalized = sqlText.replace(/\s+/g, " ").trim();

      if (
        normalized.includes('from "meetings"') &&
        normalized.includes('left join "meeting_access_policies"')
      ) {
        const meetingId = params[0] as string;
        const m = meetingsData.find((row) => row.id === meetingId);
        if (!m) return { rows: [] };
        const p = m.policy;
        return {
          rows: [
            [
              m.id,
              m.userId,
              toPgTs(m.redactedAt),
              toPgTs(m.transcriptPurgedAt),
              m.id === "mtg_purged" ? null : "https://example.com/transcript",
              p ? p.id : null,
              p ? p.meetingId : null,
              p ? p.userId : null,
              p ? p.allowRecording : null,
              p ? p.allowTranscript : null,
              p ? p.ttlSeconds : null,
              p ? p.policyVersion : null,
              p ? toPgTs(p.revokedAt) : null,
              p ? toPgTs(p.createdAt) : null,
              p ? toPgTs(p.updatedAt) : null,
            ],
          ],
        };
      }

      if (normalized.includes('from "meeting_engagement_segments"')) {
        const meetingId = params[0] as string;
        assert.notEqual(meetingId, "mtg_purged");
        return {
          rows: segmentsData
            .filter((s) => s.meetingId === meetingId)
            .sort((a, b) => a.segmentIndex - b.segmentIndex)
            .map((s) => [
              s.id,
              s.meetingId,
              s.segmentIndex,
              s.startMs,
              s.endMs,
              s.sentiment,
              s.engagementScore,
              s.topicLabel,
              toPgTs(s.createdAt),
            ]),
        };
      }

      return { rows: [] };
    });

    const trpc = initTRPC
      .context<{ auth: { user: { id: string } } | null }>()
      .create();
    const protectedProcedure = trpc.procedure.use(({ ctx, next }) => {
      if (!ctx.auth) {
        throw new TRPCError({ code: "UNAUTHORIZED" });
      }
      return next({ ctx: { ...ctx, auth: ctx.auth } });
    });

    mockModule(load.resolve("server-only"), {});
    mockModule(load.resolve("../../../../lib/stream-video"), { streamVideo: {} });
    mockModule(load.resolve("../../../../lib/stream-chat"), { streamChat: {} });
    mockModule(load.resolve("../../../../db"), { db: fakeDb });
    mockModule(load.resolve("../../../../trpc/init"), {
      createTRPCRouter: trpc.router,
      protectedProcedure,
    });

    const proceduresPath = load.resolve("../procedures.ts");
    delete load.cache[proceduresPath];
    const { meetingsRouter } = load(proceduresPath);

    const anon = meetingsRouter.createCaller({ auth: null });
    await assert.rejects(
      anon.getEngagementTimeline({ meetingId: "mtg_owner" }),
      { code: "UNAUTHORIZED" }
    );

    const callerA = meetingsRouter.createCaller({
      auth: { user: { id: "user_a" } },
    });
    const callerB = meetingsRouter.createCaller({
      auth: { user: { id: "user_b" } },
    });

    assert.deepEqual(await callerA.getEngagementTimeline({ meetingId: "mtg_purged" }), []);
    const result = await callerA.getEngagementTimeline({
      meetingId: "mtg_owner",
    });
    assert.deepStrictEqual(
      result.map((s: { id: string }) => s.id),
      ["seg_1", "seg_2"]
    );

    await assert.rejects(
      callerB.getEngagementTimeline({ meetingId: "mtg_owner" }),
      { code: "NOT_FOUND" }
    );
    await assert.rejects(
      callerA.getEngagementTimeline({ meetingId: "mtg_other" }),
      { code: "NOT_FOUND" }
    );
    await assert.rejects(
      callerA.getEngagementTimeline({ meetingId: "mtg_missing" }),
      { code: "NOT_FOUND" }
    );
    await assert.rejects(
      callerA.getEngagementTimeline({ meetingId: "mtg_disabled" }),
      { code: "FORBIDDEN" }
    );
  });
});
