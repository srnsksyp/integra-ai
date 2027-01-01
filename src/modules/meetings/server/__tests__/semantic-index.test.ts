import test from "node:test";
import assert from "node:assert/strict";
import { indexMeeting, type IndexDependencies, type IndexedPassage } from "../search-index";
import { chunkTranscript, EMBEDDING_DIMENSION } from "../semantic-ranking";

const vector = () => Array.from({ length: EMBEDDING_DIMENSION }, (_, i) => i === 0 ? 1 : 0);
const provider = { model: "test-model", async embed(texts: string[]) { return texts.map(vector); } };

function fixture() {
  let source = { id: "a", sourceHash: "v1", summary: "Delivery agreed for Friday", transcriptUrl: "https://example.com/transcript" };
  let savedHash = "";
  let saved: IndexedPassage[] = [];
  const deps: IndexDependencies = {
    load: async () => source,
    isIndexed: async current => current.sourceHash === savedHash,
    transcript: async () => [{ text: "We agreed on delivery", start_ts: 2000, stop_ts: 4000 }],
    replace: async (current, _model, passages) => {
      if (current.sourceHash !== source.sourceHash) return false;
      savedHash = current.sourceHash;
      saved = passages;
      return true;
    },
  };
  return { deps, change: () => { source = { ...source, sourceHash: "v2", summary: "Delivery delayed" }; }, saved: () => saved };
}

test("indexes summary and timestamped transcript, skips repeated events, and replaces stale records", async () => {
  const f = fixture();
  assert.equal(await indexMeeting("a", provider, f.deps), true);
  assert.deepEqual(f.saved().map(p => [p.kind, p.timestamp]), [["summary", null], ["transcript", 2]]);
  assert.equal(await indexMeeting("a", provider, f.deps), false);
  f.change();
  assert.equal(await indexMeeting("a", provider, f.deps), true);
  assert.equal(f.saved()[0].excerpt, "Delivery delayed");
});

test("provider failure or invalid response never replaces a previously indexed source; retry succeeds", async () => {
  const f = fixture();
  await indexMeeting("a", provider, f.deps);
  f.change();
  await assert.rejects(indexMeeting("a", { ...provider, async embed() { throw new Error("offline"); } }, f.deps), /offline/);
  await assert.rejects(indexMeeting("a", { ...provider, async embed() { return [[0]]; } }, f.deps), /Invalid embedding/);
  assert.equal(f.saved()[0].excerpt, "Delivery agreed for Friday");
  assert.equal(await indexMeeting("a", provider, f.deps), true);
});

test("source change during embedding prevents stale commit; unavailable meeting never embeds", async () => {
  const f = fixture();
  assert.equal(await indexMeeting("a", { ...provider, async embed(texts) { f.change(); return texts.map(vector); } }, f.deps), false);
  assert.deepEqual(f.saved(), []);
  assert.equal(await indexMeeting("a", { ...provider, async embed() { throw new Error("should not run"); } }, { ...f.deps, load: async () => null }), false);
});

test("timestamp chunking skips invalid ranges and preserves source offsets", () => {
  assert.deepEqual(chunkTranscript([
    { text: "invalid", start_ts: -1, stop_ts: 10 },
    { text: "first", start_ts: 1250, stop_ts: 2000 },
    { text: "next", start_ts: 75000, stop_ts: 76000 },
  ]).map(p => [p.excerpt, p.timestamp]), [["first", 1.25], ["next", 75]]);
});

test("search avoids paid provider calls for empty owner indexes and handles provider failures safely", async () => {
  const { retrieveSemanticResults } = await import("../search-retrieval");
  const failing = { ...provider, async embed() { throw new Error("secret-provider-detail"); } };
  const deps = {
    hasPassages: async (ownerId: string) => ownerId === "alice",
    rank: async () => { throw new Error("rank must not run after provider failure"); },
  };
  assert.deepEqual(await retrieveSemanticResults("bob", "release", 10, failing, deps), []);
  await assert.rejects(retrieveSemanticResults("alice", "release", 10, failing, deps),
    (error: unknown) => error instanceof Error && /temporarily unavailable/.test(error.message) && !error.message.includes("secret-provider-detail"));
  const results = await retrieveSemanticResults("alice", "release", 10, provider, {
    ...deps, rank: async (ownerId, model, vector, limit) => [{ ownerId, model, dimension: vector.length, limit }],
  });
  assert.deepEqual(results, [{ ownerId: "alice", model: "test-model", dimension: EMBEDDING_DIMENSION, limit: 10 }]);
});
