import { serve } from "inngest/next";
import { inngest } from "@/inngest/client";
import {
  cleanupShareRateLimits,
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

export const { GET, POST, PUT } = serve({
  client: inngest,
  functions: [
    meetingsProcessing,
    meetingsDeletionProcessor,
    meetingsRetentionSweep,
    meetingsRetentionUserSweep,
    cleanupShareRateLimits,
    deliverWebhook,
    recoverStaleWebhooks,
    upcomingMeetingReminders,
    failStuckProcessingMeetings,
    recurringMeetingInstanceGenerator,
  ],
});
