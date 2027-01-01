import assert from "node:assert/strict";
import test from "node:test";
import { assignmentEditState, type AssignmentIntent } from "../task-assignment-edit";

test("title-only edit preserves existing assignment when session loads after Edit opens", () => {
  // Edit opened before the client session is loaded; no checkbox action.
  const intent: AssignmentIntent | null = null;
  assert.deepEqual(assignmentEditState("alice", undefined, intent), { checked: false, patch: {} });
  // The editor remains open and the checkbox reflects the resolved session.
  const whenSessionResolves = assignmentEditState("alice", "alice", intent);
  assert.deepEqual(whenSessionResolves, { checked: true, patch: {} });
  assert.deepEqual({ title: "Updated title", ...whenSessionResolves.patch }, { title: "Updated title" });
  assert.deepEqual(assignmentEditState("bob", "alice", intent), { checked: false, patch: {} });
});

test("only an explicit change by the current session can modify the assignee", () => {
  assert.deepEqual(assignmentEditState("alice", "alice", { actorId: "alice", checked: false }),
    { checked: false, patch: { assigneeId: null } });
  assert.deepEqual(assignmentEditState("bob", "alice", { actorId: "alice", checked: true }),
    { checked: true, patch: { assigneeId: "alice" } });
  assert.deepEqual(assignmentEditState("bob", "alice", { actorId: "alice", checked: false }),
    { checked: false, patch: {} });
  assert.deepEqual(assignmentEditState("alice", undefined, { actorId: "alice", checked: false }),
    { checked: false, patch: {} });
  assert.deepEqual(assignmentEditState("bob", "bob", { actorId: "alice", checked: false }),
    { checked: true, patch: {} });
});
