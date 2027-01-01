import assert from "node:assert/strict";
import test from "node:test";
import { hasWorkspacePermission, type WorkspaceRole, type WorkspacePermission } from "../permissions";

test("workspace role matrix is deny by default", () => {
  const matrix: Record<WorkspaceRole, WorkspacePermission[]> = {
    owner: ["view", "create", "join", "manage", "export", "members", "delete"],
    admin: ["view", "create", "join", "manage", "export", "members"],
    member: ["view", "create", "join"],
    viewer: ["view"],
  };
  const actions = matrix.owner;
  for (const role of Object.keys(matrix) as WorkspaceRole[]) {
    for (const action of actions) assert.equal(hasWorkspacePermission(role, action), matrix[role].includes(action), role + ":" + action);
  }
  for (const action of actions) {
    assert.equal(hasWorkspacePermission(undefined, action), false);
    assert.equal(hasWorkspacePermission("unknown" as WorkspaceRole, action), false);
  }
});
