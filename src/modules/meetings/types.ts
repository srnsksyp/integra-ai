import { inferRouterOutputs } from "@trpc/server";

import type { AppRouter } from "@/trpc/routers/_app";

export type MeetingGetMany =
  inferRouterOutputs<AppRouter>["meetings"]["getMany"]["items"];
export type MeetingGetOne = inferRouterOutputs<AppRouter>["meetings"]["getOne"];
export type DecisionItem =
  inferRouterOutputs<AppRouter>["meetings"]["getDecisionItems"][number];
export type OpenDecisionItem =
  inferRouterOutputs<AppRouter>["meetings"]["getOpenDecisionItems"][number];
export type MeetingRisk =
  inferRouterOutputs<AppRouter>["meetings"]["getRisks"][number];
export type RiskAlertPreference =
  inferRouterOutputs<AppRouter>["meetings"]["getRiskAlertPreferences"];
export type MeetingRiskAlert =
  inferRouterOutputs<AppRouter>["meetings"]["getRiskAlerts"][number];
export type MeetingEngagementSegment =
  inferRouterOutputs<AppRouter>["meetings"]["getEngagementTimeline"][number];

export enum MeetingStatus {
  Upcoming = "upcoming",
  Active = "active",
  Completed = "completed",
  Processing = "processing",
  Cancelled = "cancelled",
};

export type StreamTranscriptItem = {
  speaker_id: string;
  type: string;
  text: string;
  start_ts: number;
  stop_ts: number;
};
