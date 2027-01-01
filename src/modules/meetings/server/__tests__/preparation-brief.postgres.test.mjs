import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import test from "node:test";
import pg from "pg";
import "tsx/cjs";

const load = createRequire(import.meta.url);
const { drizzle } = load("drizzle-orm/node-postgres");

function deferred() {
  let resolve;
  const promise = new Promise(r => { resolve = r; });
  return { promise, resolve };
}

test("preparation briefs persist safely in PostgreSQL", { timeout: 30_000 }, async t => {
  assert.ok(process.env.TEST_DATABASE_URL, "Set TEST_DATABASE_URL to a test PostgreSQL database");
  const client = new pg.Client({ connectionString: process.env.TEST_DATABASE_URL });
  await client.connect();
  t.after(() => client.end());

  // Isolate fixtures in session-local tables, and apply the real migration.
  await client.query(`
    CREATE TEMP TABLE agents (id text PRIMARY KEY, user_id text, instructions text);
    CREATE TEMP TABLE meetings (
      id text PRIMARY KEY, name text NOT NULL, agenda text, user_id text NOT NULL,
      agent_id text, status text NOT NULL DEFAULT 'upcoming',
      scheduled_at timestamptz, started_at timestamp, ended_at timestamp,
      transcript_url text, recording_url text, summary text,
      created_at timestamp DEFAULT now(), updated_at timestamp DEFAULT now(),
      legal_hold boolean DEFAULT false, legal_hold_reason text, legal_hold_set_at timestamp,
      transcript_purged_at timestamp, recording_purged_at timestamp, redacted_at timestamp,
      reminder_sent_at timestamp, series_id text, occurrence_key text,
      original_occurrence_key text, occurrence_modified boolean DEFAULT false,
      provisioning_status text DEFAULT 'pending', database_provisioned boolean DEFAULT true,
      stream_provisioned boolean DEFAULT false, webhook_provisioned boolean DEFAULT false
    );
    INSERT INTO agents VALUES ('agent', 'owner', 'Facilitate'), ('foreign-agent', 'other', 'Private');
    INSERT INTO meetings (id, name, agenda, user_id, agent_id, status, summary) VALUES
      ('upcoming', 'Planning', 'Agenda', 'owner', 'agent', 'upcoming', NULL),
      ('previous', 'Prior meeting', NULL, 'owner', 'agent', 'completed', 'Prior decision'),
      ('foreign-history', 'Private meeting', NULL, 'other', 'agent', 'completed', 'Private data'),
      ('wrong-agent', 'Wrong agent', NULL, 'owner', 'foreign-agent', 'upcoming', NULL);
  `);
  const migration = await readFile("drizzle/0014_preparation_brief.sql", "utf8");
  await client.query(migration);
  await client.query(migration); // safe on partially migrated development DBs
  const persisted = async () => (await client.query(
    "SELECT preparation_brief, preparation_context_hash, preparation_request_id FROM meetings WHERE id = 'upcoming'"
  )).rows[0];
  assert.deepEqual(await persisted(), {
    preparation_brief: null, preparation_context_hash: null, preparation_request_id: null,
  });

  // Keep production Drizzle queries and request fencing; only replace Neon
  // transport and the external OpenAI call. Deferred responses create races
  // deterministically instead of depending on timers.
  let respond = async () => "Initial brief";
  let providerCalls = 0;
  function mock(filename, exports) {
    const previous = load.cache[filename];
    load.cache[filename] = { filename, loaded: true, exports };
    t.after(() => {
      if (previous) load.cache[filename] = previous;
      else delete load.cache[filename];
    });
  }
  class FakeOpenAI {
    chat = { completions: { create: async request => {
      providerCalls++;
      const content = await respond(request);
      return { choices: [{ message: { content } }] };
    } } };
  }
  mock(load.resolve("../../../../db/index.ts"), { db: drizzle(client) });
  mock(load.resolve("openai"), { __esModule: true, default: FakeOpenAI });
  const { generatePreparationBrief: generate, getPreparationBrief: get,
    dismissPreparationBrief: dismiss } = load("../preparation-brief.ts");

  await t.test("authorization, historical grounding, and cache are enforced", async () => {
    await assert.rejects(generate("upcoming", "other", false), { code: "NOT_FOUND" });
    await assert.rejects(generate("wrong-agent", "owner", false), { code: "NOT_FOUND" });
    await assert.rejects(generate("previous", "owner", false), { code: "BAD_REQUEST" });
    await assert.rejects(dismiss("upcoming", "other"), { code: "NOT_FOUND" });
    assert.equal(providerCalls, 0);
    respond = async request => {
      const context = JSON.parse(request.messages[1].content);
      assert.deepEqual(context.history.map(row => row.id), ["previous"]);
      return "Initial brief";
    };
    const result = await generate("upcoming", "owner", false);
    assert.match(result.brief, /Initial brief/);
    assert.deepEqual(result.sources, [{ id: "previous", name: "Prior meeting" }]);
    assert.equal((await persisted()).preparation_request_id, null);
    assert.deepEqual(await generate("upcoming", "owner", false), result);
    assert.equal(providerCalls, 1);
  });

  await t.test("provider failure preserves cached brief and hides provider details", async () => {
    const before = await persisted();
    respond = async () => { throw new Error("private provider error"); };
    await assert.rejects(generate("upcoming", "owner", true), {
      code: "SERVICE_UNAVAILABLE", message: "Unable to generate preparation brief. Please retry.",
    });
    const after = await persisted();
    assert.equal(after.preparation_brief, before.preparation_brief);
    assert.equal(after.preparation_context_hash, before.preparation_context_hash);
    assert.equal((await get("upcoming", "owner")).brief, before.preparation_brief);
  });

  function pauseGeneration() {
    const started = deferred();
    const release = deferred();
    respond = async () => {
      started.resolve();
      return release.promise;
    };
    const pending = generate("upcoming", "owner", true);
    // Attach immediately so an unexpected early error cannot become unhandled.
    pending.catch(() => started.resolve());
    return { started: started.promise, release: release.resolve, pending };
  }

  await t.test("changed context while generation is in flight rejects the stale write", async () => {
    const old = await persisted();
    const run = pauseGeneration();
    const rejected = assert.rejects(run.pending, { code: "CONFLICT" });
    await run.started;
    await client.query("UPDATE meetings SET agenda = 'Changed' WHERE id = 'upcoming'");
    run.release("Stale brief");
    await rejected;
    assert.equal((await persisted()).preparation_brief, old.preparation_brief);
    assert.equal((await get("upcoming", "owner")).brief, null);
  });

  await t.test("newer generation wins over a delayed older request", async () => {
    const old = pauseGeneration();
    const rejected = assert.rejects(old.pending, { code: "CONFLICT" });
    await old.started;
    const oldRequestId = (await persisted()).preparation_request_id;
    assert.ok(oldRequestId);
    const newer = pauseGeneration();
    await newer.started;
    assert.notEqual((await persisted()).preparation_request_id, oldRequestId);
    newer.release("Newer brief");
    assert.match((await newer.pending).brief, /Newer brief/);
    old.release("Older brief");
    await rejected;
    assert.match((await persisted()).preparation_brief, /Newer brief/);
    assert.equal((await persisted()).preparation_request_id, null);
  });

  await t.test("dismissal fences an in-flight generation", async () => {
    const run = pauseGeneration();
    const rejected = assert.rejects(run.pending, { code: "CONFLICT" });
    await run.started;
    assert.deepEqual(await dismiss("upcoming", "owner"), { dismissed: true });
    run.release("Must not reappear");
    await rejected;
    assert.deepEqual(await persisted(), {
      preparation_brief: null, preparation_context_hash: null, preparation_request_id: null,
    });
    assert.equal((await get("upcoming", "owner")).brief, null);
  });
});
