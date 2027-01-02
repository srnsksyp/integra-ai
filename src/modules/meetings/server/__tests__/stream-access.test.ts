import assert from "node:assert/strict";
import test from "node:test";

import { meetingIdFromCallCid, syncCallMembers } from "../stream-access";

test("call members are exactly the owner and the agent", async () => {
  const updates: unknown[] = [];
  const call = (members: string[]) => ({
    get: async () => ({ members: members.map((user_id) => ({ user_id })) }),
    updateCallMembers: async (request: unknown) => updates.push(request),
  });

  await syncCallMembers(call(["owner", "old-agent", "intruder"]), ["owner", "agent"]);
  await syncCallMembers(call([]), ["owner"]);

  assert.deepEqual(updates, [
    {
      update_members: [{ user_id: "owner" }, { user_id: "agent" }],
      remove_members: ["old-agent", "intruder"],
    },
    { update_members: [{ user_id: "owner" }] },
  ]);
});

test("only default-type call IDs map to a meeting", () => {
  assert.equal(meetingIdFromCallCid("default:abc"), "abc");
  assert.equal(meetingIdFromCallCid("default:series:2027-01-01"), "series:2027-01-01");
  for (const cid of ["livestream:abc", "default:", "abc", undefined]) {
    assert.equal(meetingIdFromCallCid(cid), null);
  }
});
