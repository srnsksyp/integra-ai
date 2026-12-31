import assert from "node:assert/strict";
import { test } from "node:test";
import { grantLiveChatAccess, isLiveChatParticipant } from "../live-chat-access";

const participants = [{ user: { id: "owner" } }, { user: { id: "guest" } }, { user: { id: "agent" } }];
test("active human participants including guests are authorized", () => {
  for (const id of ["owner", "guest"]) assert.equal(isLiveChatParticipant("active", "agent", id, participants), true);
});
test("foreign users, agents, missing sessions and inactive meetings are denied", () => {
  for (const id of ["foreign", "agent"]) assert.equal(isLiveChatParticipant("active", "agent", id, participants), false);
  assert.equal(isLiveChatParticipant("active", "agent", "guest", undefined), false);
  assert.equal(isLiveChatParticipant("active", null, "guest", participants), false);
  for (const status of ["upcoming", "completed", "processing", "cancelled"]) assert.equal(isLiveChatParticipant(status, "agent", "guest", participants), false);
});


test("authorized guests obtain a token only after member-only permissions and membership", async () => {
  const actions: string[] = [];
  const token = await grantLiveChatAccess({
    authorize: async () => isLiveChatParticipant("active", "agent", "guest", participants),
    verifyPermissions: async () => { actions.push("verify"); },
    addMember: async () => { actions.push("add-guest"); },
    removeMember: async () => { actions.push("remove"); },
    issueToken: () => { actions.push("token"); return "guest-token"; },
  });
  assert.equal(token, "guest-token");
  assert.deepEqual(actions, ["verify", "add-guest", "token"]);
});

test("foreign, other-meeting, and inactive participants never get membership or a token", async () => {
  for (const [status, id] of [["active", "foreign"], ["active", "other-meeting"], ["completed", "guest"]]) {
    assert.equal(await grantLiveChatAccess({
      authorize: async () => isLiveChatParticipant(status, "agent", id, participants),
      verifyPermissions: async () => { assert.fail("must not provision"); },
      addMember: async () => { assert.fail("must not add"); },
      removeMember: async () => { assert.fail("must not remove another user's membership"); },
      issueToken: () => assert.fail("must not issue token"),
    }), null);
  }
});

test("permission mismatch blocks provisioning; leaving during grant removes membership", async () => {
  await assert.rejects(grantLiveChatAccess({
    authorize: async () => true,
    verifyPermissions: async () => { throw new Error("unsafe grants"); },
    addMember: async () => { assert.fail("must not add"); },
    removeMember: async () => { assert.fail("must not remove"); },
    issueToken: () => assert.fail("must not issue token"),
  }), /unsafe grants/);
  let active = true;
  let removed = false;
  assert.equal(await grantLiveChatAccess({
    authorize: async () => active,
    verifyPermissions: async () => {},
    addMember: async () => { active = false; },
    removeMember: async () => { removed = true; },
    issueToken: () => assert.fail("must not issue token"),
  }), null);
  assert.equal(removed, true);
});
