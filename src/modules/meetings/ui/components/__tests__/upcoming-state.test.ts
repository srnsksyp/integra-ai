import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const source = readFileSync(new URL("../upcoming-state.tsx", import.meta.url), "utf8");

test("upcoming meeting renders each scheduling control once", () => {
  assert.equal((source.match(/<MeetingScheduleDisplay\b/g) ?? []).length, 1);
  assert.equal((source.match(/<AddToCalendarButton\b/g) ?? []).length, 1);
});

test("start meeting is guarded by agent availability", () => {
  assert.match(source, /\{hasAgent && \([\s\S]*?Start meeting[\s\S]*?\)\}/);
  assert.match(source, /Edit this meeting to select another agent/);
});
