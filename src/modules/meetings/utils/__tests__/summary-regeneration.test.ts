import assert from "node:assert/strict";
import { test } from "node:test";
import { dispatchClaimedSummary, regenerationEligibility } from "../summary-regeneration";

const completed = {
  status: "completed", transcriptUrl: "https://example.test/transcript",
  transcriptPurgedAt: null, redactedAt: null,
};

test("regeneration requires completed status and a retained transcript", () => {
  assert.equal(regenerationEligibility(completed), "eligible");
  assert.equal(regenerationEligibility({ ...completed, status: "processing" }), "conflict");
  for (const changes of [
    { status: "active" }, { status: "cancelled" }, { status: "upcoming" },
    { transcriptUrl: null }, { transcriptUrl: "   " },
    { transcriptPurgedAt: new Date() }, { redactedAt: new Date() },
  ]) {
    assert.equal(regenerationEligibility({ ...completed, ...changes }), "unavailable");
  }
});

test("successful dispatch never rolls back the claim", async () => {
  let rollbacks = 0;
  assert.equal(await dispatchClaimedSummary(async () => ({ ids: ["job"] }), async () => { rollbacks++; }), true);
  assert.equal(rollbacks, 0);
});

test("dispatch failure calls rollback exactly once", async () => {
  let rollbacks = 0;
  assert.equal(await dispatchClaimedSummary(
    async () => { throw new Error("dispatch failed"); },
    async () => { rollbacks++; }
  ), false);
  assert.equal(rollbacks, 1);
});
