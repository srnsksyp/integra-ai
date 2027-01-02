export const SLACK_NOTIFICATION_EVENTS = [
  "meeting.created",
  "meeting.cancelled",
  "meeting.completed",
  "meeting.follow_up_tasks_generated",
] as const;

export type SlackNotificationEventType =
  (typeof SLACK_NOTIFICATION_EVENTS)[number];

export interface SlackEventMetadata {
  type: SlackNotificationEventType;
  label: string;
  description: string;
}

export const SLACK_EVENT_METADATA: Record<
  SlackNotificationEventType,
  SlackEventMetadata
> = {
  "meeting.created": {
    type: "meeting.created",
    label: "Meeting created",
    description:
      "Sent when a new meeting is scheduled or created in your workspace.",
  },
  "meeting.cancelled": {
    type: "meeting.cancelled",
    label: "Meeting cancelled",
    description: "Sent when an upcoming meeting is cancelled.",
  },
  "meeting.completed": {
    type: "meeting.completed",
    label: "Meeting completed",
    description:
      "Sent when meeting processing finishes and a summary is ready (transcript content omitted).",
  },
  "meeting.follow_up_tasks_generated": {
    type: "meeting.follow_up_tasks_generated",
    label: "Follow-up tasks generated",
    description:
      "Sent when post-meeting follow-up task suggestions are extracted from a summary.",
  },
};

export interface SlackFollowUpTaskSummary {
  title: string;
  priority: "low" | "medium" | "high";
}

/**
 * Minimal identifier-only payload stored in Inngest event history.
 * Meeting titles, summaries, and follow-up task descriptions are loaded and
 * redacted server-side at dispatch time so unredacted text never enters
 * Inngest event payloads.
 */
export interface SlackInngestEventData {
  eventType: SlackNotificationEventType;
  userId: string;
  meetingId: string;
  lifecycleKey?: string | null;
}

export interface SlackDeliverDestinationEventData {
  deliveryId: string;
  userId: string;
}

export interface SlackDispatchEventInput {
  eventType: SlackNotificationEventType;
  userId: string;
  meetingId: string;
  meetingName: string;
  lifecycleKey?: string | null;
  scheduledAt?: string | null;
  durationSeconds?: number | null;
  summaryPreview?: string | null;
  followUpTasks?: SlackFollowUpTaskSummary[];
  followUpTaskCount?: number;
}
