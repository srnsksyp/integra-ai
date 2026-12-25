import assert from "node:assert/strict";
import { test } from "node:test";
import { summaryHeadingKind } from "../summary-heading";

test("recognizes follow-up section headings", () => {
  assert.equal(summaryHeadingKind("Action Items"), "actions");
  assert.equal(summaryHeadingKind(" KEY DECISIONS "), "decisions");
});

test("preserves legacy and unrelated summary headings", () => {
  for (const heading of ["Overview", "Notes", "Thematic Notes", "No action items identified.", null]) {
    assert.equal(summaryHeadingKind(heading), null);
  }
});
