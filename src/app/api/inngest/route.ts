import { serve } from "inngest/next";
import { inngest } from "@/inngest/client";
import {
  deliverWebhook,
  failStuckProcessingMeetings,
  meetingsDeletionProcessor,
  meetingsProcessing,
  meetingSemanticIndex,
  meetingSemanticSweep,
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
    meetingSemanticIndex,
    meetingSemanticSweep,
    meetingsDeletionProcessor,
    meetingsRetentionSweep,
    meetingsRetentionUserSweep,
    deliverWebhook,
    recoverStaleWebhooks,
    upcomingMeetingReminders,
    failStuckProcessingMeetings,
    recurringMeetingInstanceGenerator,
  ],
});
