import { serve } from "inngest/next";
import { inngest } from "@/inngest/client";
import {
  deliverWebhook,
  meetingsDeletionProcessor,
  meetingsProcessing, meetingsTranscriptTranslation,
  meetingsRetentionSweep,
  meetingsRetentionUserSweep,
  recoverStaleWebhooks,
  upcomingMeetingReminders,
} from "@/inngest/functions";

export const { GET, POST, PUT } = serve({
  client: inngest,
  functions: [
    meetingsProcessing, meetingsTranscriptTranslation,
    meetingsDeletionProcessor,
    meetingsRetentionSweep,
    meetingsRetentionUserSweep,
    deliverWebhook,
    recoverStaleWebhooks,
    upcomingMeetingReminders,
  ],
});
