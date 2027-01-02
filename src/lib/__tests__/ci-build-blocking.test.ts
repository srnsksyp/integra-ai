import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

test("no CI step is allowed to fail silently", () => {
  const workflow = readFileSync(".github/workflows/ci.yml", "utf8");
  assert.doesNotMatch(workflow, /continue-on-error/);
});
