import assert from "node:assert/strict";
import { test } from "node:test";

import {
  consumeUsageLimit,
  createInMemoryUsageLimitStore,
  DAILY_WINDOW_MS,
  DEFAULT_DAILY_MEETINGS_LIMIT,
  DEFAULT_DAILY_TASK_SUGGESTIONS_LIMIT,
  DEFAULT_MAX_SUMMARY_RETRIES_PER_MEETING,
  getUsageLimitConfig,
  parsePositiveIntEnv,
} from "../usage-limits-core";

test("allowed up to limit and blocked once reached", async () => {
  const store = createInMemoryUsageLimitStore();
  const t0 = new Date("2026-12-28T10:00:00.000Z");

  const r1 = await consumeUsageLimit(store, {
    scopeKey: "user:u1",
    action: "meetings.create",
    limit: 2,
    windowMs: DAILY_WINDOW_MS,
    now: t0,
  });
  assert.equal(r1.allowed, true);
  assert.equal(r1.count, 1);
  assert.equal(r1.remaining, 1);

  const r2 = await consumeUsageLimit(store, {
    scopeKey: "user:u1",
    action: "meetings.create",
    limit: 2,
    windowMs: DAILY_WINDOW_MS,
    now: new Date(t0.getTime() + 60_000),
  });
  assert.equal(r2.allowed, true);
  assert.equal(r2.count, 2);
  assert.equal(r2.remaining, 0);

  const r3 = await consumeUsageLimit(store, {
    scopeKey: "user:u1",
    action: "meetings.create",
    limit: 2,
    windowMs: DAILY_WINDOW_MS,
    now: new Date(t0.getTime() + 120_000),
  });
  assert.equal(r3.allowed, false);
  assert.equal(r3.count, 2);
  assert.equal(r3.remaining, 0);
  assert.equal(r3.resetAt?.getTime(), t0.getTime() + DAILY_WINDOW_MS);
});

test("daily limit resets after the 24-hour window elapses", async () => {
  const store = createInMemoryUsageLimitStore();
  const t0 = new Date("2026-12-28T10:00:00.000Z");

  const first = await consumeUsageLimit(store, {
    scopeKey: "user:u1",
    action: "tasks.suggestFromSummary",
    limit: 1,
    windowMs: DAILY_WINDOW_MS,
    now: t0,
  });
  assert.equal(first.allowed, true);

  const blocked = await consumeUsageLimit(store, {
    scopeKey: "user:u1",
    action: "tasks.suggestFromSummary",
    limit: 1,
    windowMs: DAILY_WINDOW_MS,
    now: new Date(t0.getTime() + DAILY_WINDOW_MS - 1_000),
  });
  assert.equal(blocked.allowed, false);

  const afterReset = await consumeUsageLimit(store, {
    scopeKey: "user:u1",
    action: "tasks.suggestFromSummary",
    limit: 1,
    windowMs: DAILY_WINDOW_MS,
    now: new Date(t0.getTime() + DAILY_WINDOW_MS),
  });
  assert.equal(afterReset.allowed, true);
  assert.equal(afterReset.count, 1);
  assert.equal(afterReset.remaining, 0);
  assert.equal(
    afterReset.resetAt?.getTime(),
    t0.getTime() + 2 * DAILY_WINDOW_MS
  );
});

test("limits are isolated per user and per action", async () => {
  const store = createInMemoryUsageLimitStore();
  const now = new Date("2026-12-28T10:00:00.000Z");

  assert.equal(
    (
      await consumeUsageLimit(store, {
        scopeKey: "user:alice",
        action: "meetings.create",
        limit: 1,
        windowMs: DAILY_WINDOW_MS,
        now,
      })
    ).allowed,
    true
  );
  // Different user is unaffected
  assert.equal(
    (
      await consumeUsageLimit(store, {
        scopeKey: "user:bob",
        action: "meetings.create",
        limit: 1,
        windowMs: DAILY_WINDOW_MS,
        now,
      })
    ).allowed,
    true
  );
  // Same user on different action is unaffected
  assert.equal(
    (
      await consumeUsageLimit(store, {
        scopeKey: "user:alice",
        action: "tasks.suggestFromSummary",
        limit: 1,
        windowMs: DAILY_WINDOW_MS,
        now,
      })
    ).allowed,
    true
  );
});

test("per-meeting retry cap does not reset after 24 hours", async () => {
  const store = createInMemoryUsageLimitStore();
  const t0 = new Date("2026-12-28T10:00:00.000Z");

  for (let i = 0; i < 3; i++) {
    const res = await consumeUsageLimit(store, {
      scopeKey: "meeting:m1",
      action: "meetings.retrySummaryProcessing",
      limit: 3,
      windowMs: null,
      now: new Date(t0.getTime() + i * 1_000),
    });
    assert.equal(res.allowed, true);
    assert.equal(res.resetAt, null);
  }

  const blockedLater = await consumeUsageLimit(store, {
    scopeKey: "meeting:m1",
    action: "meetings.retrySummaryProcessing",
    limit: 3,
    windowMs: null,
    now: new Date(t0.getTime() + 5 * DAILY_WINDOW_MS),
  });
  assert.equal(blockedLater.allowed, false);
  assert.equal(blockedLater.resetAt, null);
});

test("env configuration parses positive integers and falls back safely on invalid values", () => {
  assert.equal(parsePositiveIntEnv(undefined, 10), 10);
  assert.equal(parsePositiveIntEnv("", 10), 10);
  assert.equal(parsePositiveIntEnv("0", 10), 10);
  assert.equal(parsePositiveIntEnv("-5", 10), 10);
  assert.equal(parsePositiveIntEnv("abc", 10), 10);
  assert.equal(parsePositiveIntEnv("25", 10), 25);

  const defaults = getUsageLimitConfig({});
  assert.deepEqual(defaults, {
    dailyMeetingsLimit: DEFAULT_DAILY_MEETINGS_LIMIT,
    dailyTaskSuggestionsLimit: DEFAULT_DAILY_TASK_SUGGESTIONS_LIMIT,
    maxSummaryRetriesPerMeeting: DEFAULT_MAX_SUMMARY_RETRIES_PER_MEETING,
  });

  const custom = getUsageLimitConfig({
    DAILY_MEETINGS_LIMIT: "15",
    DAILY_TASK_SUGGESTIONS_LIMIT: "30",
    MAX_SUMMARY_RETRIES_PER_MEETING: "5",
  });
  assert.deepEqual(custom, {
    dailyMeetingsLimit: 15,
    dailyTaskSuggestionsLimit: 30,
    maxSummaryRetriesPerMeeting: 5,
  });
});

test("createPgUsageLimitStore builds Postgres now()/interval SQL without untyped Date params", async () => {
  const { PgDialect } = await import("drizzle-orm/pg-core");
  const { createPgUsageLimitStore } = await import("../usage-limits");

  const dialect = new PgDialect();
  const captured: Array<{
    values: Record<string, unknown>;
    set: Record<string, unknown>;
    setWhere: unknown;
  }> = [];

  const rowsToReturn: Array<Array<{ count: number; windowStart: Date }>> = [
    [{ count: 1, windowStart: new Date("2026-12-30T00:00:00.000Z") }],
    [],
    [{ count: 2, windowStart: new Date("2026-12-30T00:00:00.000Z") }],
  ];

  const mockDb = {
    insert() {
      let currentValues: Record<string, unknown> = {};
      return {
        values(vals: Record<string, unknown>) {
          currentValues = vals;
          return {
            onConflictDoUpdate(cfg: {
              set: Record<string, unknown>;
              setWhere: unknown;
            }) {
              captured.push({
                values: currentValues,
                set: cfg.set,
                setWhere: cfg.setWhere,
              });
              return {
                async returning() {
                  return rowsToReturn.shift() ?? [];
                },
              };
            },
          };
        },
      };
    },
    select() {
      return {
        from() {
          return {
            async where() {
              return [{ count: 3, windowStart: new Date("2026-12-30T00:00:00.000Z") }];
            },
          };
        },
      };
    },
  };

  const store = createPgUsageLimitStore(mockDb as never);

  // Windowed daily limit
  const first = await store.tryConsume({
    scopeKey: "user:u1",
    action: "meetings.create",
    limit: 5,
    windowMs: DAILY_WINDOW_MS,
    now: new Date("2026-12-30T00:00:00.000Z"),
  });
  assert.equal(first?.count, 1);

  // Exhausted returns null
  const blocked = await store.tryConsume({
    scopeKey: "user:u1",
    action: "meetings.create",
    limit: 5,
    windowMs: DAILY_WINDOW_MS,
    now: new Date("2026-12-30T00:01:00.000Z"),
  });
  assert.equal(blocked, null);

  // Lifetime cap (windowMs: null)
  const retry = await store.tryConsume({
    scopeKey: "meeting:m1",
    action: "meetings.retrySummaryProcessing",
    limit: 3,
    windowMs: null,
    now: new Date("2026-12-30T00:02:00.000Z"),
  });
  assert.equal(retry?.count, 2);

  // Inspect compiled SQL for windowed and lifetime queries
  const windowedWhere = dialect.sqlToQuery(captured[0].setWhere as never);
  assert.ok(windowedWhere.sql.includes("now()"), `expected now() in ${windowedWhere.sql}`);
  assert.ok(windowedWhere.sql.includes("interval '1 millisecond'"), `expected interval in ${windowedWhere.sql}`);
  assert.ok(
    windowedWhere.params.every((p) => !(p instanceof Date)),
    "SQL params should not interpolate raw JS Date objects"
  );

  const lifetimeWhere = dialect.sqlToQuery(captured[2].setWhere as never);
  assert.ok(lifetimeWhere.sql.includes("<"), `expected count < limit in ${lifetimeWhere.sql}`);
  assert.deepEqual(lifetimeWhere.params, [3]);

  assert.ok(store.getCurrent);
  const current = await store.getCurrent("user:u1", "meetings.create");
  assert.equal(current?.count, 3);
});
