import test from "node:test";
import assert from "node:assert/strict";
import { cosineSimilarity, chunkSummary } from "../semantic-ranking";
test("cosine ranks aligned vectors above unrelated vectors", () => {
  assert.equal(cosineSimilarity([1,0],[1,0]), 1);
  assert.equal(cosineSimilarity([1,0],[0,1]), 0);
  assert.equal(cosineSimilarity([1,0],[-1,0]), -1);
});
test("invalid vectors fail safely", () => {
  assert.equal(cosineSimilarity([1],[1,2]), 0);
  assert.equal(cosineSimilarity([NaN],[1]), 0);
  assert.equal(cosineSimilarity([0],[1]), 0);
});
test("summary chunking handles empty input and preserves overlap", () => {
  assert.deepEqual(chunkSummary("  "), []);
  const words = Array.from({length: 300}, (_, i) => String(i));
  const chunks = chunkSummary(words.join(" "));
  assert.equal(chunks.length, 2);
  assert.equal(chunks[1].split(" ")[0], "180");
});
