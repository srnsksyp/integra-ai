import assert from "node:assert/strict";
import { test } from "node:test";
import { isLiveChatParticipant } from "../live-chat-access";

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
