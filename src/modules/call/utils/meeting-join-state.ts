import { MeetingStatus } from "../../meetings/types";

const blockedStates = {
  [MeetingStatus.Completed]: {
    title: "Meeting has ended",
    description: "You can no longer join this meeting.",
  },
  [MeetingStatus.Cancelled]: {
    title: "Meeting was cancelled",
    description: "This meeting is no longer available to join.",
  },
  [MeetingStatus.Processing]: {
    title: "Meeting is processing",
    description: "Your meeting is being processed. Return to the meeting details to check its status.",
  },
} satisfies Partial<Record<MeetingStatus, { title: string; description: string }>>;

export function getBlockedMeetingState(status: `${MeetingStatus}`) {
  switch (status) {
    case MeetingStatus.Completed:
    case MeetingStatus.Cancelled:
    case MeetingStatus.Processing:
      return blockedStates[status];
    default:
      return null;
  }
}
