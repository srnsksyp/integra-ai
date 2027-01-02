import assert from "node:assert/strict";
import { test } from "node:test";
import { hasVisibleTranscript } from "../utils/visible-transcript";

test("cached transcript results disappear when their source is removed", () => {
  const meeting = { hasTranscript: true, transcriptPurgedAt: null, redactedAt: null };
  assert.equal(hasVisibleTranscript(meeting), true);
  assert.equal(hasVisibleTranscript({ ...meeting, hasTranscript: false }), false);
  assert.equal(hasVisibleTranscript({ ...meeting, transcriptPurgedAt: new Date() }), false);
  assert.equal(hasVisibleTranscript({ ...meeting, redactedAt: new Date() }), false);
});
