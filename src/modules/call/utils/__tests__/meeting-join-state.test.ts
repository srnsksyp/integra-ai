import assert from "node:assert/strict";
import test from "node:test";
import { MeetingStatus } from "../../../meetings/types";
import { getBlockedMeetingState } from "../meeting-join-state";

test("completed, cancelled and processing meetings have distinct blocked states", () => {
  const cases = [
    [MeetingStatus.Completed, "Meeting has ended"],
    [MeetingStatus.Cancelled, "Meeting was cancelled"],
    [MeetingStatus.Processing, "Meeting is processing"],
  ] as const;
  for (const [status, title] of cases) {
    const state = getBlockedMeetingState(status);
    assert.equal(state?.title, title);
    assert.ok(state?.description);
  }
});

test("upcoming and active meetings remain joinable", () => {
  assert.equal(getBlockedMeetingState(MeetingStatus.Upcoming), null);
  assert.equal(getBlockedMeetingState(MeetingStatus.Active), null);
});
