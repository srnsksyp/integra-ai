import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { drizzle } from "drizzle-orm/pg-proxy";

import { enforceRateLimit, PROCEDURE_LIMITS } from "../rate-limit";

/** Answers the upsert with the given running count. */
function database(count: () => number) {
  const queries: { sql: string; params: unknown[] }[] = [];
  const db = drizzle(async (sql, params) => {
    queries.push({ sql, params });
    return { rows: [[count()]] };
  });
  return { db: db as never, queries };
}

test("calls past the limit are refused", async () => {
  const { max } = PROCEDURE_LIMITS["meetings.create"];
  let count = max - 1;
  const { db, queries } = database(() => ++count);

  await enforceRateLimit("meetings.create", "user", db, 10_000_000);
  await assert.rejects(enforceRateLimit("meetings.create", "user", db), {
    code: "TOO_MANY_REQUESTS",
  });
  assert.ok(queries[0].params.includes("trpc:meetings.create:user"));
  assert.match(queries[0].sql, /on conflict \("key"\) do update set "count" = case when/);
});

test("unlisted calls cost no query, and database failures refuse the call", async () => {
  const { db, queries } = database(() => 1);
  await enforceRateLimit("meetings.getOne", "user", db);
  assert.equal(queries.length, 0);

  const broken = drizzle(async () => {
    throw new Error("down");
  });
  await assert.rejects(enforceRateLimit("meetings.create", "user", broken as never));
});

test("every limited path is a real procedure and the middleware applies it", () => {
  for (const path of Object.keys(PROCEDURE_LIMITS)) {
    const [router, name] = path.split(".");
    const source = readFileSync(`src/modules/${router}/server/procedures.ts`, "utf8");
    assert.match(source, new RegExp(`\\b${name}:`), path);
  }
  assert.match(
    readFileSync("src/trpc/init.ts", "utf8"),
    /await enforceRateLimit\(path, session\.user\.id\)/
  );
});
