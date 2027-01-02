import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { it } from "node:test";
import { drizzle } from "drizzle-orm/pg-proxy";
import { hasCurrentTranscript, withCurrentTranscript } from "../transcript-source";
import type { db } from "@/db";

const load = createRequire(import.meta.url);

it("cleans meeting_engagement_segments only for successful transcript mutations in the same transaction", async (t) => {
  const queries: string[] = [];
  let matched = true;
  let failDelete = false;
  const tx = drizzle(async (query) => {
    queries.push(query);
    if (query.startsWith("delete")) {
      if (failDelete) throw new Error("cleanup failed");
      return { rows: [] };
    }
    return { rows: matched ? [["meeting"]] : [] };
  });
  const path = load.resolve("../../../../db");
  const original = load.cache[path];
  const storePath = load.resolve("../drizzle-store");
  const originalStore = load.cache[storePath];
  t.after(() => {
    if (original) load.cache[path] = original;
    else delete load.cache[path];
    if (originalStore) load.cache[storePath] = originalStore;
    else delete load.cache[storePath];
  });
  load.cache[path] = { exports: { db: {
    transaction: (fn: (client: typeof tx) => Promise<boolean>) => fn(tx),
  } } } as NodeJS.Module;
  delete load.cache[storePath];
  const { createDrizzleDeletionStore } = load(storePath) as typeof import("../drizzle-store");
  const store = createDrizzleDeletionStore();
  const redact = store.redactMeetingAssets;
  for (const patch of [{ transcriptUrl: null }, { redactedAt: new Date() }, { transcriptPurgedAt: new Date() }]) {
    queries.length = 0;
    assert.equal(await redact("meeting", "owner", patch), true);
    assert.match(queries[0], /"user_id".*"legal_hold"/);
    assert.match(queries[1], /delete from "meeting_engagement_segments" where .*"meeting_id"/);
  }
  queries.length = 0;
  await redact("meeting", "owner", { recordingUrl: null });
  matched = false;
  assert.equal(await redact("meeting", "other", { transcriptUrl: null }), false);
  assert.equal(await redact("held", "owner", { transcriptUrl: null }), false);
  assert.equal(queries.length, 3);
  matched = true;
  failDelete = true;
  await assert.rejects(redact("meeting", "owner", { transcriptUrl: null }), /cleanup failed|Failed query/i);
});

it("locks the original transcript before writes and rejects purged or replayed work", async () => {
  let eligible = true;
  let writes = 0;
  const tx = drizzle(async (query, params) => {
    assert.match(query, /"transcript_url".*"transcript_purged_at" is null.*"redacted_at" is null/);
    assert.deepEqual(params, ["meeting", "owner", "original"]);
    if (writes || !eligible) assert.match(query, /for update$/);
    return { rows: eligible ? [["meeting"]] : [] };
  });
  const client = Object.assign(tx, {
    transaction: (fn: (client: typeof tx) => Promise<number>) => fn(tx),
  }) as unknown as typeof db;
  const source = { meetingId: "meeting", userId: "owner", transcriptUrl: "original" };
  const save = () => withCurrentTranscript(client, source, async () => ++writes);
  assert.equal(await hasCurrentTranscript(client, source), true);
  assert.equal(await save(), 1);
  eligible = false;
  assert.equal(await save(), 0);
  assert.equal(await save(), 0);
  assert.equal(writes, 1);
});
