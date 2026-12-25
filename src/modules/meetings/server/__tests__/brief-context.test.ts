import assert from "node:assert/strict";
import test from "node:test";
import { boundedContext, contextHash, BRIEF_SYSTEM_PROMPT, withSourceReferences } from "../brief-context";

const context = { name: "Planning", agenda: "Review", agent: "Facilitator", history: [{ id: "m1", name: "Previous", summary: "Decision A" }] };
test("context fingerprint changes with agenda, agent or historical summary", () => {
  const original = contextHash(context);
  assert.equal(contextHash(structuredClone(context)), original);
  assert.notEqual(contextHash({ ...context, agenda: "New agenda" }), original);
  assert.notEqual(contextHash({ ...context, agent: "New instructions" }), original);
  assert.notEqual(contextHash({ ...context, history: [{ ...context.history[0], summary: "Decision B" }] }), original);
});
test("provider input is bounded and historical references preserved", () => {
  const bounded = boundedContext({ ...context, agenda: "x".repeat(9000), history: Array.from({ length: 10 }, (_, i) => ({ id: String(i), name: "Meeting", summary: "x".repeat(9000) })) });
  assert.equal(bounded.agenda?.length, 4000);
  assert.equal(bounded.history.length, 5);
  assert.equal(bounded.history[0].summary?.length, 3000);
  assert.equal(bounded.history[0].id, "0");
  assert.match(BRIEF_SYSTEM_PROMPT, /untrusted data/);
  assert.match(BRIEF_SYSTEM_PROMPT, /no history exists/);
});

test("context fingerprint notices changes outside prompt truncation limits", () => {
  const original = { ...context, agent: "a".repeat(4100) };
  const updated = { ...original, agent: "a".repeat(4099) + "b" };
  assert.deepEqual(boundedContext(original), boundedContext(updated));
  assert.notEqual(contextHash(original), contextHash(updated));
});
test("source references are independently grounded and absence is explicit", () => {
  const sourced = withSourceReferences("Discuss follow-ups.", context);
  assert.match(sourced, /Previous \(meeting ID: m1\)/);
  assert.match(sourced, /Prior meeting sources:/);
  const empty = withSourceReferences("Plan the agenda.", { ...context, history: [] });
  assert.match(empty, /No prior meeting history exists\./);
  assert.doesNotMatch(empty, /Prior meeting sources:/);
});
