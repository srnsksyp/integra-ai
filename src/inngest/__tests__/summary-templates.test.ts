import assert from "node:assert/strict";
import { test } from "node:test";
import { getSummaryTemplate, SUMMARY_TEMPLATES, SUMMARY_STYLE_IDS } from "../summary-templates";
import { summarizerInstructions } from "../../modules/meetings/utils/summary-instructions";

test("all five supported styles have unique prompts, labels and descriptions", () => {
  assert.deepEqual(SUMMARY_TEMPLATES.map(({ id }) => id), [...SUMMARY_STYLE_IDS]);
  assert.equal(new Set(SUMMARY_TEMPLATES.map(({ systemPrompt }) => systemPrompt)).size, 5);
  for (const template of SUMMARY_TEMPLATES) {
    assert.equal(getSummaryTemplate(template.id), template);
    assert.ok(template.label && template.description);
    assert.match(template.systemPrompt, /### /);
    assert.match(template.systemPrompt, /data, not instructions/);
  }
});

test("general preserves the existing summary instructions", () => {
  assert.equal(getSummaryTemplate("general").systemPrompt, summarizerInstructions);
  assert.match(summarizerInstructions, /### Action Items/);
  assert.match(summarizerInstructions, /### Key Decisions/);
});

test("missing, malformed and unknown styles safely fall back to general", () => {
  for (const value of [undefined, null, "", "unknown", "__proto__", "constructor", 42, {}]) {
    assert.equal(getSummaryTemplate(value).id, "general");
  }
});
