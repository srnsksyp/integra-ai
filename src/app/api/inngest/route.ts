import { serve } from "inngest/next";
import { inngest } from "@/inngest/client";
import {
  deliverWebhook,
  failStuckProcessingMeetings,
  meetingsDeletionProcessor,
  meetingsProcessing,
  meetingsRetentionSweep,
  meetingsRetentionUserSweep,
  recoverStaleWebhooks,
  upcomingMeetingReminders,
  recurringMeetingInstanceGenerator,
} from "@/inngest/functions";
import {
  recoverStaleSlack,
  slackDeliverDestination,
  slackNotificationDispatch,
} from "@/inngest/slack-notifications";

export const { GET, POST, PUT } = serve({
  client: inngest,
  functions: [
    meetingsProcessing,
    meetingsDeletionProcessor,
    meetingsRetentionSweep,
    meetingsRetentionUserSweep,
    deliverWebhook,
    recoverStaleWebhooks,
    upcomingMeetingReminders,
    failStuckProcessingMeetings,
    recurringMeetingInstanceGenerator,
    slackDeliverDestination,
    slackNotificationDispatch,
    recoverStaleSlack,
  ],
});
