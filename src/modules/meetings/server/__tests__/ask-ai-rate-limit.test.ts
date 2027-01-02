import assert from "node:assert/strict";
import test from "node:test";
import { Pool } from "@neondatabase/serverless";
import { drizzle } from "drizzle-orm/neon-serverless";
import { processWebhookOnce } from "../webhook-events";
import {
  isAskAiAllowedByMediaPolicy,
  reserveAskAiReply,
  reserveAskAiReplyForMediaPolicy,
} from "../ask-ai-rate-limit";

// Exercise the real Drizzle statement without connecting to a live Neon database.
function database(query: (sql: string, params: unknown[]) => Promise<unknown>) {
  const pool = new Pool({ connectionString: "postgresql://test:test@example.invalid/test" });
  // The pooled driver sends a query config and a separate parameter array.
  Object.assign(pool, {
    query: (config: { text: string }, params: unknown[]) => query(config.text, params),
  });
  return drizzle(pool);
}

test("allow through the limit, notify on the next request, then skip until reset", async () => {
  const results = [true, true, false, undefined, true];
  const db = database(async () => {
    const allowed = results.shift();
    return { rows: allowed === undefined ? [] : [[allowed]] };
  });
  for (const [i, expected] of ["allow", "allow", "notify", "skip", "allow"].entries()) {
    assert.equal(await reserveAskAiReply(db, "meeting", "user", String(i)), expected);
  }
  assert.equal(results.length, 0);
});

test("each reservation binds the meeting, sender and notice delivery in one upsert", async () => {
  const pairs = [["m1", "u1"], ["m1", "u2"], ["m2", "u1"]];
  const calls: unknown[][] = [];
  const db = database(async (statement, params) => {
    assert.match(statement, /on conflict\s*\("meeting_id",\s*"user_id"\) do update/i);
    assert.match(statement, /interval '1 hour'/i);
    calls.push(params);
    return { rows: [[true]] };
  });
  for (const [meeting, sender] of pairs) {
    await reserveAskAiReply(db, meeting, sender, "delivery");
  }
  assert.deepEqual(calls.map((params) => params.slice(0, 2)), pairs);
  assert.ok(calls.every((params) => params.includes("delivery")));
});

test("a database failure never grants a slot", async () => {
  const db = database(async () => { throw new Error("unavailable"); });
  await assert.rejects(reserveAskAiReply(db, "meeting", "user", "event"), (error: Error) =>
    /unavailable/.test(String((error.cause as Error | undefined)?.message ?? error.message)));
});

test("a failed twentieth reply retries as an answer even after the limit notice", async () => {
  const claims = new Set<string>();
  const store = {
    async claim(id: string) {
      if (claims.has(id)) return false;
      claims.add(id);
      return true;
    },
    async release(id: string) { claims.delete(id); },
  };
  const replies: string[] = [];
  const db = database(async (statement, params) => {
    assert.match(statement, /array_append/i);
    assert.match(statement, /when .* = any\(.*"allowed_event_ids"\) or .*"notice_event_id" is not null then .*"requests"/i);
    assert.match(statement, /where .* or .* = any\(.*"allowed_event_ids"\)/i);
    assert.match(statement, /returning .* = any\(.*"allowed_event_ids"\)/i);
    return { rows: [[params.includes("event-20")]] };
  });
  let fail = true;
  const deliver = (id: string) => processWebhookOnce(store, id, async (runEffect) => {
    const decision = await reserveAskAiReply(db, "meeting", "user", id);
    assert.notEqual(decision, "skip");
    await runEffect("reply", async () => {
      if (fail) {
        fail = false;
        throw new Error("Stream unavailable");
      }
      replies.push(decision === "allow" ? "answer" : "notice");
    });
    return Response.json({ status: "ok" });
  });

  await assert.rejects(deliver("event-20"), /Stream unavailable/);
  await deliver("event-21");
  await deliver("event-20");
  await deliver("event-20");
  assert.deepEqual(replies, ["notice", "answer"]);
});

test("policy-blocked Ask AI requests are denied without consuming rate-limit quota", async () => {
  let insertCalls = 0;
  const db = database(async () => {
    insertCalls += 1;
    return { rows: [[true]] };
  });

  const revokedPolicy = { revokedAt: new Date("2026-12-30T00:00:00Z"), allowTranscript: true };
  const transcriptDisabledPolicy = { revokedAt: null, allowTranscript: false };
  const allowedPolicy = { revokedAt: null, allowTranscript: true };

  assert.equal(isAskAiAllowedByMediaPolicy(revokedPolicy), false);
  assert.equal(isAskAiAllowedByMediaPolicy(transcriptDisabledPolicy), false);
  assert.equal(isAskAiAllowedByMediaPolicy(allowedPolicy), true);

  assert.equal(
    await reserveAskAiReplyForMediaPolicy(db, "meeting", "user", "evt-revoked", revokedPolicy),
    "deny"
  );
  assert.equal(
    await reserveAskAiReplyForMediaPolicy(
      db,
      "meeting",
      "user",
      "evt-disabled",
      transcriptDisabledPolicy
    ),
    "deny"
  );
  assert.equal(insertCalls, 0);

  assert.equal(
    await reserveAskAiReplyForMediaPolicy(db, "meeting", "user", "evt-allowed", allowedPolicy),
    "allow"
  );
  assert.equal(insertCalls, 1);
});
