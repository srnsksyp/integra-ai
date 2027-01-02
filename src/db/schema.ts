import { nanoid } from "nanoid";
import { sql } from "drizzle-orm";
import {
  pgTable,
  text,
  timestamp,
  boolean,
  pgEnum,
  real,
  integer,
  bigint,
  jsonb,
  index,
  primaryKey,
  uniqueIndex,
  check,
} from "drizzle-orm/pg-core";
import type { DeletionStepStates } from "@/modules/retention/types";

export const user = pgTable("user", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  email: text("email").notNull().unique(),
  emailVerified: boolean("email_verified")
    .$defaultFn(() => false)
    .notNull(),
  image: text("image"),
  createdAt: timestamp("created_at")
    .$defaultFn(() => new Date())
    .notNull(),
  updatedAt: timestamp("updated_at")
    .$defaultFn(() => new Date())
    .notNull(),
});

export const session = pgTable("session", {
  id: text("id").primaryKey(),
  expiresAt: timestamp("expires_at").notNull(),
  token: text("token").notNull().unique(),
  createdAt: timestamp("created_at").notNull(),
  updatedAt: timestamp("updated_at").notNull(),
  ipAddress: text("ip_address"),
  userAgent: text("user_agent"),
  userId: text("user_id")
    .notNull()
    .references(() => user.id, { onDelete: "cascade" }),
});

export const account = pgTable("account", {
  id: text("id").primaryKey(),
  accountId: text("account_id").notNull(),
  providerId: text("provider_id").notNull(),
  userId: text("user_id")
    .notNull()
    .references(() => user.id, { onDelete: "cascade" }),
  accessToken: text("access_token"),
  refreshToken: text("refresh_token"),
  idToken: text("id_token"),
  accessTokenExpiresAt: timestamp("access_token_expires_at"),
  refreshTokenExpiresAt: timestamp("refresh_token_expires_at"),
  scope: text("scope"),
  password: text("password"),
  createdAt: timestamp("created_at").notNull(),
  updatedAt: timestamp("updated_at").notNull(),
});

export const verification = pgTable("verification", {
  id: text("id").primaryKey(),
  identifier: text("identifier").notNull(),
  value: text("value").notNull(),
  expiresAt: timestamp("expires_at").notNull(),
  createdAt: timestamp("created_at").$defaultFn(() => new Date()),
  updatedAt: timestamp("updated_at").$defaultFn(() => new Date()),
});

export const rateLimit = pgTable("rate_limit", {
  id: text("id").primaryKey(),
  key: text("key").notNull().unique(),
  count: integer("count").notNull(),
  lastRequest: bigint("last_request", { mode: "number" }).notNull(),
});

export const agents = pgTable("agents", {
  id: text("id")
    .primaryKey()
    .$defaultFn(() => nanoid()),
  name: text("name").notNull(),
  userId: text("user_id")
    .notNull()
    .references(() => user.id, { onDelete: "cascade" }),
  instructions: text("instructions").notNull(),
  voice: text("voice").notNull().default("alloy"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
});

export const agentPromptVersions = pgTable(
  "agent_prompt_versions",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => nanoid()),
    agentId: text("agent_id")
      .notNull()
      .references(() => agents.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    versionNumber: integer("version_number").notNull(),
    name: text("name").notNull(),
    instructions: text("instructions").notNull(),
    voice: text("voice").notNull(),
    createdAt: timestamp("created_at").notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("agent_prompt_versions_agent_version_idx").on(
      table.agentId,
      table.versionNumber
    ),
  ]
);

export const meetingStatus = pgEnum("meeting_status", [
  "upcoming",
  "active",
  "completed",
  "processing",
  "cancelled"
]);

export const meetingRecurrence = pgEnum("meeting_recurrence", ["daily", "weekly", "biweekly", "monthly"]);
export const meetingSeriesStatus = pgEnum("meeting_series_status", ["active", "cancelled", "completed"]);
export const meetingProvisioningStatus = pgEnum("meeting_provisioning_status", ["pending", "provisioning", "ready", "failed"]);
export const meetingSeries = pgTable("meeting_series", {
  id: text("id").primaryKey().$defaultFn(() => nanoid()),
  userId: text("user_id").notNull().references(() => user.id, { onDelete: "cascade" }),
  agentId: text("agent_id").references(() => agents.id, { onDelete: "set null" }),
  name: text("name").notNull(), agenda: text("agenda"),
  recurrence: meetingRecurrence("recurrence").notNull(),
  recurrenceDay: integer("recurrence_day"),
  startsAt: timestamp("starts_at", { withTimezone: true }).notNull(),
  timezone: text("timezone").notNull(), endsAt: timestamp("ends_at", { withTimezone: true }),
  status: meetingSeriesStatus("status").notNull().default("active"),
  createdAt: timestamp("created_at").notNull().defaultNow(), updatedAt: timestamp("updated_at").notNull().defaultNow(),
}, (table) => [index("meeting_series_user_status_idx").on(table.userId, table.status)]);

export const meetings = pgTable("meetings", {
  id: text("id")
    .primaryKey()
    .$defaultFn(() => nanoid()),
  name: text("name").notNull(),
  agenda: text("agenda"),
  userId: text("user_id")
    .notNull()
    .references(() => user.id, { onDelete: "cascade" }),
  agentId: text("agent_id")
    .references(() => agents.id, { onDelete: "set null" }),
  status: meetingStatus("status").notNull().default("upcoming"),
  scheduledAt: timestamp("scheduled_at", { withTimezone: true }),
  startedAt: timestamp("started_at"),
  endedAt: timestamp("ended_at"),
  transcriptUrl: text("transcript_url"),
  recordingUrl: text("recording_url"),
  summary: text("summary"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
  legalHold: boolean("legal_hold").notNull().default(false),
  legalHoldReason: text("legal_hold_reason"),
  legalHoldSetAt: timestamp("legal_hold_set_at"),
  transcriptPurgedAt: timestamp("transcript_purged_at"),
  recordingPurgedAt: timestamp("recording_purged_at"),
  redactedAt: timestamp("redacted_at"),
  reminderSentAt: timestamp("reminder_sent_at"),
  seriesId: text("series_id").references(() => meetingSeries.id, { onDelete: "set null" }),
  occurrenceKey: text("occurrence_key"),
  originalOccurrenceKey: text("original_occurrence_key"),
  occurrenceModified: boolean("occurrence_modified").notNull().default(false),
  provisioningStatus: meetingProvisioningStatus("provisioning_status").notNull().default("pending"),
  databaseProvisioned: boolean("database_provisioned").notNull().default(true),
  streamProvisioned: boolean("stream_provisioned").notNull().default(false),
  webhookProvisioned: boolean("webhook_provisioned").notNull().default(false),
});

export const meetingNotes = pgTable(
  "meeting_notes",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => nanoid()),
    meetingId: text("meeting_id")
      .notNull()
      .references(() => meetings.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    timestampMs: integer("timestamp_ms"),
    content: text("content").notNull(),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    updatedAt: timestamp("updated_at").notNull().defaultNow(),
  },
  (table) => [
    index("meeting_notes_meeting_user_timestamp_idx").on(
      table.meetingId,
      table.userId,
      table.timestampMs
    ),
  ]
);

// One reusable window per meeting and Stream sender, including after a restart.
export const askAiRateLimits = pgTable(
  "ask_ai_rate_limits",
  {
    meetingId: text("meeting_id").notNull().references(() => meetings.id, { onDelete: "cascade" }),
    userId: text("user_id").notNull(),
    windowStart: timestamp("window_start", { withTimezone: true }).notNull().defaultNow(),
    requests: integer("requests").notNull().default(1),
    allowedEventIds: text("allowed_event_ids").array().notNull().default(sql`ARRAY[]::text[]`),
    noticeEventId: text("notice_event_id"),
  },
  (table) => [primaryKey({ columns: [table.meetingId, table.userId] })]
);

export const decisionItemType = pgEnum("decision_item_type", [
  "decision",
  "question",
]);

export const decisionItemStatus = pgEnum("decision_item_status", [
  "suggested",
  "open",
  "resolved",
]);

// Structured post-meeting register (issue #212). One row per extracted
// decision or unresolved question. `userId` mirrors the meeting owner so
// every read and write can be scoped to the signed-in user without a join,
// and `dedupKey` makes reprocessing idempotent per meeting.
export const meetingDecisionItems = pgTable(
  "meeting_decision_items",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => nanoid()),
    meetingId: text("meeting_id")
      .notNull()
      .references(() => meetings.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    type: decisionItemType("type").notNull(),
    text: text("text").notNull(),
    status: decisionItemStatus("status").notNull().default("suggested"),
    // Name exactly as suggested by extraction; kept even when it cannot be
    // linked to a workspace member yet.
    ownerName: text("owner_name"),
    ownerUserId: text("owner_user_id").references(() => user.id, {
      onDelete: "set null",
    }),
    // Short transcript quote supporting the item, plus extraction confidence.
    sourceEvidence: text("source_evidence"),
    confidence: real("confidence"),
    dedupKey: text("dedup_key").notNull(),
    resolvedAt: timestamp("resolved_at"),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    updatedAt: timestamp("updated_at").notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("meeting_decision_items_meeting_dedup_idx").on(
      table.meetingId,
      table.dedupKey
    ),
    index("meeting_decision_items_user_status_idx").on(
      table.userId,
      table.status
    ),
    index("meeting_decision_items_meeting_idx").on(table.meetingId),
    check(
      "meeting_decision_items_confidence_range",
      sql`${table.confidence} IS NULL OR (${table.confidence} >= 0 AND ${table.confidence} <= 1)`
    ),
  ]
);

export const webhookEvents = pgTable("webhook_events", {
  eventId: text("event_id").primaryKey(),
  createdAt: timestamp("created_at").defaultNow().notNull(),
});

// Tasks are personal resources until organization membership authorization is merged.
// An assignee is either the meeting owner or unset; no cross-user access is inferred.
export const meetingTaskStatus = pgEnum("meeting_task_status", [
  "draft", "open", "in_progress", "blocked", "completed",
]);
export const meetingTaskPriority = pgEnum("meeting_task_priority", [
  "low", "medium", "high",
]);
export const meetingSuggestionStatus = pgEnum("meeting_suggestion_status", [
  "pending", "accepted", "rejected",
]);

export const meetingTaskSuggestions = pgTable("meeting_task_suggestions", {
  id: text("id").primaryKey().$defaultFn(() => nanoid()),
  meetingId: text("meeting_id").notNull().references(() => meetings.id, { onDelete: "cascade" }),
  ownerId: text("owner_id").notNull().references(() => user.id, { onDelete: "cascade" }),
  sourceKey: text("source_key").notNull(),
  summaryHash: text("summary_hash").notNull(),
  title: text("title").notNull(),
  description: text("description"),
  priority: meetingTaskPriority("priority").notNull().default("medium"),
  status: meetingSuggestionStatus("status").notNull().default("pending"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
});

export const meetingTasks = pgTable("meeting_tasks", {
  id: text("id").primaryKey().$defaultFn(() => nanoid()),
  meetingId: text("meeting_id").notNull().references(() => meetings.id, { onDelete: "cascade" }),
  ownerId: text("owner_id").notNull().references(() => user.id, { onDelete: "cascade" }),
  assigneeId: text("assignee_id").references(() => user.id, { onDelete: "set null" }),
  suggestionId: text("suggestion_id").references(() => meetingTaskSuggestions.id, { onDelete: "set null" }),
  title: text("title").notNull(),
  description: text("description"),
  status: meetingTaskStatus("status").notNull().default("open"),
  priority: meetingTaskPriority("priority").notNull().default("medium"),
  dueAt: timestamp("due_at"),
  completedAt: timestamp("completed_at"),
  changedBy: text("changed_by").notNull().references(() => user.id),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
});

export const meetingTaskAudit = pgTable("meeting_task_audit", {
  id: text("id").primaryKey().$defaultFn(() => nanoid()),
  taskId: text("task_id").notNull().references(() => meetingTasks.id, { onDelete: "cascade" }),
  changedBy: text("changed_by").notNull().references(() => user.id),
  field: text("field").notNull(),
  oldValue: text("old_value"),
  newValue: text("new_value"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
});

export const meetingMediaAssetType = pgEnum("meeting_media_asset_type", [
  "recording",
  "transcript",
]);

export const meetingMediaAccessAction = pgEnum("meeting_media_access_action", [
  "issue_url",
  "download",
  "transcript_view",
]);

export const meetingMediaAccessOutcome = pgEnum(
  "meeting_media_access_outcome",
  ["allowed", "denied"]
);

// Per-meeting media access policy (issue #219). Scoped to `userId` while
// workspace membership is personal; `policyVersion` increments on every policy
// change or revocation so previously minted signed URLs cannot be reused.
export const meetingAccessPolicies = pgTable(
  "meeting_access_policies",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => nanoid()),
    meetingId: text("meeting_id")
      .notNull()
      .references(() => meetings.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    allowRecording: boolean("allow_recording").notNull().default(true),
    allowTranscript: boolean("allow_transcript").notNull().default(true),
    ttlSeconds: integer("ttl_seconds").notNull().default(300),
    policyVersion: integer("policy_version").notNull().default(1),
    revokedAt: timestamp("revoked_at"),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    updatedAt: timestamp("updated_at").notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("meeting_access_policies_meeting_idx").on(table.meetingId),
    index("meeting_access_policies_user_idx").on(table.userId),
    check(
      "meeting_access_policies_ttl_range",
      sql`${table.ttlSeconds} >= 60 AND ${table.ttlSeconds} <= 3600`
    ),
    check(
      "meeting_access_policies_version_positive",
      sql`${table.policyVersion} >= 1`
    ),
  ]
);

// Audit trail for recording/transcript access attempts (issue #219).
// `meetingId` uses SET NULL so audit entries survive meeting deletion, while
// `targetMeetingId` retains the requested meeting identifier. Signed URLs and
// raw tokens are never stored here.
export const meetingMediaAccessLogs = pgTable(
  "meeting_media_access_logs",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => nanoid()),
    meetingId: text("meeting_id").references(() => meetings.id, {
      onDelete: "set null",
    }),
    targetMeetingId: text("target_meeting_id").notNull(),
    actorUserId: text("actor_user_id").references(() => user.id, {
      onDelete: "set null",
    }),
    assetType: meetingMediaAssetType("asset_type").notNull(),
    action: meetingMediaAccessAction("action").notNull(),
    outcome: meetingMediaAccessOutcome("outcome").notNull(),
    denialReason: text("denial_reason"),
    policyVersion: integer("policy_version"),
    tokenId: text("token_id"),
    ipAddress: text("ip_address"),
    userAgent: text("user_agent"),
    createdAt: timestamp("created_at").notNull().defaultNow(),
  },
  (table) => [
    index("meeting_media_access_logs_target_meeting_created_idx").on(
      table.targetMeetingId,
      table.createdAt
    ),
    index("meeting_media_access_logs_actor_created_idx").on(
      table.actorUserId,
      table.createdAt
    ),
  ]
);

export const riskCategory = pgEnum("risk_category", [
  "blocker",
  "delivery_risk",
  "owner_gap",
  "repeated_concern",
]);

export const riskSeverity = pgEnum("risk_severity", [
  "low",
  "medium",
  "high",
  "critical",
]);

export const riskStatus = pgEnum("risk_status", [
  "open",
  "resolved",
  "dismissed",
]);

export type RiskCategoryValue = (typeof riskCategory.enumValues)[number];
export type RiskSeverityValue = (typeof riskSeverity.enumValues)[number];
export type RiskStatusValue = (typeof riskStatus.enumValues)[number];

// Structured post-meeting risk & blocker register (issue #221).
// Scoped to `userId` (meeting owner) until organization workspaces merge.
export const meetingRisks = pgTable(
  "meeting_risks",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => nanoid()),
    meetingId: text("meeting_id")
      .notNull()
      .references(() => meetings.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    category: riskCategory("category").notNull(),
    severity: riskSeverity("severity").notNull().default("medium"),
    status: riskStatus("status").notNull().default("open"),
    title: text("title").notNull(),
    description: text("description"),
    ownerName: text("owner_name"),
    ownerUserId: text("owner_user_id").references(() => user.id, {
      onDelete: "set null",
    }),
    sourceEvidence: text("source_evidence").notNull(),
    sourceTimestampMs: bigint("source_timestamp_ms", { mode: "number" }),
    confidence: real("confidence").notNull(),
    dedupKey: text("dedup_key").notNull(),
    resolvedAt: timestamp("resolved_at"),
    dismissedAt: timestamp("dismissed_at"),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    updatedAt: timestamp("updated_at").notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("meeting_risks_meeting_dedup_idx").on(
      table.meetingId,
      table.dedupKey
    ),
    index("meeting_risks_user_status_idx").on(table.userId, table.status),
    index("meeting_risks_meeting_idx").on(table.meetingId),
    check(
      "meeting_risks_confidence_range",
      sql`${table.confidence} >= 0 AND ${table.confidence} <= 1`
    ),
    check(
      "meeting_risks_timestamp_non_negative",
      sql`${table.sourceTimestampMs} IS NULL OR ${table.sourceTimestampMs} >= 0`
    ),
  ]
);

export const riskAlertPreferences = pgTable(
  "risk_alert_preferences",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => nanoid()),
    userId: text("user_id")
      .notNull()
      .unique()
      .references(() => user.id, { onDelete: "cascade" }),
    enabled: boolean("enabled").notNull().default(true),
    inAppEnabled: boolean("in_app_enabled").notNull().default(true),
    minSeverity: riskSeverity("min_severity").notNull().default("high"),
    minConfidence: real("min_confidence").notNull().default(0.6),
    categories: jsonb("categories")
      .$type<RiskCategoryValue[]>()
      .notNull()
      .default(["blocker", "delivery_risk", "owner_gap", "repeated_concern"]),
    digestOnly: boolean("digest_only").notNull().default(false),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    updatedAt: timestamp("updated_at").notNull().defaultNow(),
  },
  (table) => [
    check(
      "risk_alert_preferences_confidence_range",
      sql`${table.minConfidence} >= 0 AND ${table.minConfidence} <= 1`
    ),
  ]
);

export const piiRedactionPreferences = pgTable(
  "pii_redaction_preferences",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => nanoid()),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    enabled: boolean("enabled").notNull().default(false),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    updatedAt: timestamp("updated_at").notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("pii_redaction_preferences_user_idx").on(table.userId),
  ]
);

export const meetingRiskAlerts = pgTable(
  "meeting_risk_alerts",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => nanoid()),
    meetingId: text("meeting_id")
      .notNull()
      .references(() => meetings.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    highestSeverity: riskSeverity("highest_severity").notNull(),
    riskCount: integer("risk_count").notNull(),
    summary: text("summary").notNull(),
    riskIds: jsonb("risk_ids").$type<string[]>().notNull().default([]),
    acknowledgedAt: timestamp("acknowledged_at"),
    dedupKey: text("dedup_key").notNull(),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    updatedAt: timestamp("updated_at").notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("meeting_risk_alerts_meeting_dedup_idx").on(
      table.meetingId,
      table.dedupKey
    ),
    index("meeting_risk_alerts_user_ack_idx").on(
      table.userId,
      table.acknowledgedAt
    ),
  ]
);

export const retentionDeletionMode = pgEnum("retention_deletion_mode", [
  "redact_assets",
  "delete_meeting",
]);

export const deletionScope = pgEnum("deletion_scope", [
  "transcript",
  "recording",
  "assets",
  "meeting",
]);

export const deletionTrigger = pgEnum("deletion_trigger", [
  "manual",
  "retention_policy",
]);

export const deletionRequestStatus = pgEnum("deletion_request_status", [
  "pending",
  "in_progress",
  "completed",
  "partial_failure",
  "failed",
  "cancelled",
]);

export const meetingExportFormat = pgEnum("meeting_export_format", [
  "json",
  "markdown",
]);

export const meetingExportStatus = pgEnum("meeting_export_status", [
  "pending",
  "processing",
  "completed",
  "failed",
  "cancelled",
]);

export const retentionPolicies = pgTable(
  "retention_policies",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => nanoid()),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    transcriptRetentionDays: integer("transcript_retention_days"),
    recordingRetentionDays: integer("recording_retention_days"),
    autoDeleteEnabled: boolean("auto_delete_enabled").notNull().default(false),
    deletionMode: retentionDeletionMode("deletion_mode")
      .notNull()
      .default("redact_assets"),
    requireExportBeforeDelete: boolean("require_export_before_delete")
      .notNull()
      .default(false),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    updatedAt: timestamp("updated_at").notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("retention_policies_user_idx").on(table.userId),
    check(
      "retention_policies_transcript_days_range",
      sql`${table.transcriptRetentionDays} IS NULL OR (${table.transcriptRetentionDays} >= 1 AND ${table.transcriptRetentionDays} <= 3650)`
    ),
    check(
      "retention_policies_recording_days_range",
      sql`${table.recordingRetentionDays} IS NULL OR (${table.recordingRetentionDays} >= 1 AND ${table.recordingRetentionDays} <= 3650)`
    ),
  ]
);

export const meetingExportRequests = pgTable(
  "meeting_export_requests",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => nanoid()),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    meetingId: text("meeting_id").references(() => meetings.id, {
      onDelete: "set null",
    }),
    targetMeetingId: text("target_meeting_id").notNull(),
    targetMeetingName: text("target_meeting_name").notNull(),
    format: meetingExportFormat("format").notNull().default("json"),
    status: meetingExportStatus("status").notNull().default("pending"),
    includeTranscript: boolean("include_transcript").notNull().default(true),
    includeSummary: boolean("include_summary").notNull().default(true),
    includeDecisions: boolean("include_decisions").notNull().default(true),
    includeTasks: boolean("include_tasks").notNull().default(true),
    includeRecordingUrl: boolean("include_recording_url")
      .notNull()
      .default(true),
    errorMessage: text("error_message"),
    completedAt: timestamp("completed_at"),
    cancelledAt: timestamp("cancelled_at"),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    updatedAt: timestamp("updated_at").notNull().defaultNow(),
  },
  (table) => [
    index("meeting_export_requests_user_created_idx").on(
      table.userId,
      table.createdAt
    ),
    index("meeting_export_requests_meeting_status_idx").on(
      table.targetMeetingId,
      table.status
    ),
  ]
);

export const meetingDeletionRequests = pgTable(
  "meeting_deletion_requests",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => nanoid()),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    meetingId: text("meeting_id").references(() => meetings.id, {
      onDelete: "set null",
    }),
    targetMeetingId: text("target_meeting_id").notNull(),
    targetMeetingName: text("target_meeting_name").notNull(),
    scope: deletionScope("scope").notNull(),
    trigger: deletionTrigger("trigger").notNull().default("manual"),
    status: deletionRequestStatus("status").notNull().default("pending"),
    idempotencyKey: text("idempotency_key").notNull(),
    stepStates: jsonb("step_states").$type<DeletionStepStates>().notNull(),
    attemptCount: integer("attempt_count").notNull().default(0),
    lastError: text("last_error"),
    reason: text("reason"),
    scheduledFor: timestamp("scheduled_for"),
    cancelledAt: timestamp("cancelled_at"),
    cancelledBy: text("cancelled_by").references(() => user.id, {
      onDelete: "set null",
    }),
    completedAt: timestamp("completed_at"),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    updatedAt: timestamp("updated_at").notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("meeting_deletion_requests_idempotency_idx")
      .on(table.idempotencyKey)
      .where(sql`${table.status} <> 'cancelled'`),
    uniqueIndex("meeting_deletion_requests_active_scope_idx")
      .on(table.targetMeetingId, table.scope)
      .where(sql`${table.status} IN ('pending', 'in_progress')`),
    index("meeting_deletion_requests_user_status_idx").on(
      table.userId,
      table.status,
      table.createdAt
    ),
    index("meeting_deletion_requests_meeting_status_idx").on(
      table.targetMeetingId,
      table.status
    ),
  ]
);

// Append-only audit log (enforced by DB trigger in 0007_retention_deletion.sql).
// `userId` uses SET NULL so account deletion retains immutable audit records.
export const meetingDeletionAudit = pgTable(
  "meeting_deletion_audit",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => nanoid()),
    userId: text("user_id").references(() => user.id, {
      onDelete: "set null",
    }),
    actorId: text("actor_id").references(() => user.id, {
      onDelete: "set null",
    }),
    meetingId: text("meeting_id").references(() => meetings.id, {
      onDelete: "set null",
    }),
    targetMeetingId: text("target_meeting_id"),
    targetMeetingName: text("target_meeting_name"),
    deletionRequestId: text("deletion_request_id").references(
      () => meetingDeletionRequests.id,
      { onDelete: "set null" }
    ),
    exportRequestId: text("export_request_id").references(
      () => meetingExportRequests.id,
      { onDelete: "set null" }
    ),
    action: text("action").notNull(),
    status: text("status").notNull(),
    details: jsonb("details").$type<Record<string, unknown>>(),
    createdAt: timestamp("created_at").notNull().defaultNow(),
  },
  (table) => [
    index("meeting_deletion_audit_user_created_idx").on(
      table.userId,
      table.createdAt
    ),
    index("meeting_deletion_audit_request_idx").on(table.deletionRequestId),
  ]
);

export const webhookDeliveryStatus = pgEnum("webhook_delivery_status", [
  "pending",
  "delivering",
  "succeeded",
  "retrying",
  "failed",
  "cancelled",
]);

export const webhookSubscriptions = pgTable(
  "webhook_subscriptions",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => nanoid()),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    url: text("url").notNull(),
    events: text("events").array().notNull(),
    includeTranscript: boolean("include_transcript").notNull().default(false),
    active: boolean("active").notNull().default(true),
    deletedAt: timestamp("deleted_at"),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    updatedAt: timestamp("updated_at").notNull().defaultNow(),
  },
  (table) => [
    index("webhook_subscriptions_user_active_idx").on(
      table.userId,
      table.deletedAt,
      table.active
    ),
  ]
);

export const webhookSubscriptionSecrets = pgTable(
  "webhook_subscription_secrets",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => nanoid()),
    subscriptionId: text("subscription_id")
      .notNull()
      .references(() => webhookSubscriptions.id, { onDelete: "cascade" }),
    secretPrefix: text("secret_prefix").notNull(),
    secretEncrypted: text("secret_encrypted").notNull(),
    version: integer("version").notNull().default(1),
    isActive: boolean("is_active").notNull().default(true),
    revokedAt: timestamp("revoked_at"),
    createdAt: timestamp("created_at").notNull().defaultNow(),
  },
  (table) => [
    index("webhook_subscription_secrets_sub_active_idx").on(
      table.subscriptionId,
      table.isActive
    ),
    uniqueIndex("webhook_subscription_secrets_one_active_idx")
      .on(table.subscriptionId)
      .where(sql`${table.isActive} = true`),
  ]
);

// Audit trail for recording/transcript access attempts (issue #219).
// `meetingId` uses SET NULL so audit entries survive meeting deletion, while
// `targetMeetingId` retains the requested meeting identifier. Signed URLs and
// raw tokens are never stored here.

export const outboundWebhookEvents = pgTable(
  "outbound_webhook_events",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => nanoid()),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    eventType: text("event_type").notNull(),
    resourceType: text("resource_type").notNull(),
    resourceId: text("resource_id").notNull(),
    idempotencyKey: text("idempotency_key").notNull(),
    payload: jsonb("payload").$type<Record<string, unknown>>().notNull(),
    createdAt: timestamp("created_at").notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("outbound_webhook_events_user_idempotency_idx").on(
      table.userId,
      table.idempotencyKey
    ),
    index("outbound_webhook_events_user_created_idx").on(
      table.userId,
      table.createdAt
    ),
  ]
);

export const webhookDeliveries = pgTable(
  "webhook_deliveries",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => nanoid()),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    subscriptionId: text("subscription_id")
      .notNull()
      .references(() => webhookSubscriptions.id, { onDelete: "cascade" }),
    secretId: text("secret_id").references(() => webhookSubscriptionSecrets.id, {
      onDelete: "set null",
    }),
    eventId: text("event_id")
      .notNull()
      .references(() => outboundWebhookEvents.id, { onDelete: "cascade" }),
    idempotencyKey: text("idempotency_key").notNull(),
    status: webhookDeliveryStatus("status").notNull().default("pending"),
    attemptCount: integer("attempt_count").notNull().default(0),
    maxAttempts: integer("max_attempts").notNull().default(5),
    nextRetryAt: timestamp("next_retry_at"),
    lockedAt: timestamp("locked_at"),
    lastAttemptAt: timestamp("last_attempt_at"),
    deliveredAt: timestamp("delivered_at"),
    responseStatus: integer("response_status"),
    responseBodyPreview: text("response_body_preview"),
    errorMessage: text("error_message"),
    requestDurationMs: integer("request_duration_ms"),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    updatedAt: timestamp("updated_at").notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("webhook_deliveries_sub_event_idx").on(
      table.subscriptionId,
      table.eventId
    ),
    uniqueIndex("webhook_deliveries_idempotency_idx").on(table.idempotencyKey),
    index("webhook_deliveries_user_created_idx").on(
      table.userId,
      table.createdAt
    ),
    index("webhook_deliveries_status_retry_idx").on(
      table.status,
      table.nextRetryAt
    ),
    index("webhook_deliveries_status_locked_idx").on(
      table.status,
      table.lockedAt
    ),
  ]
);

export const emailNotificationPreferences = pgTable(
  "email_notification_preferences",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => nanoid()),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    enabled: boolean("enabled").notNull().default(false),
    meetingSummariesEnabled: boolean("meeting_summaries_enabled")
      .notNull()
      .default(true),
    riskAlertsEnabled: boolean("risk_alerts_enabled").notNull().default(true),
    upcomingRemindersEnabled: boolean("upcoming_reminders_enabled")
      .notNull()
      .default(true),
    digestOnly: boolean("digest_only").notNull().default(false),
    unsubscribedAt: timestamp("unsubscribed_at"),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    updatedAt: timestamp("updated_at").notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("email_notification_preferences_user_idx").on(table.userId),
  ]
);

// Slack notification destinations, OAuth state nonces, and delivery logs (issue #218).
// Scoped to the workspace/account owner (`userId`) until organization
// workspaces (#211) are merged, mirroring `meetings` and `meetingTasks`.
export const slackIntegrationAuthMode = pgEnum("slack_integration_auth_mode", [
  "webhook",
  "oauth",
]);

export const slackIntegrationStatus = pgEnum("slack_integration_status", [
  "active",
  "revoked",
]);

export const slackDeliveryStatus = pgEnum("slack_delivery_status", [
  "pending",
  "processing",
  "sent",
  "failed",
  "skipped",
]);

export const slackIntegrations = pgTable(
  "slack_integrations",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => nanoid()),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    authMode: slackIntegrationAuthMode("auth_mode").notNull(),
    status: slackIntegrationStatus("status").notNull().default("active"),
    teamId: text("team_id"),
    teamName: text("team_name"),
    channelId: text("channel_id"),
    channelName: text("channel_name"),
    maskedDestination: text("masked_destination").notNull(),
    encryptedCredentials: text("encrypted_credentials").notNull(),
    enabledEvents: jsonb("enabled_events")
      .$type<string[]>()
      .notNull()
      .default(sql`'[]'::jsonb`),
    revokedAt: timestamp("revoked_at"),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    updatedAt: timestamp("updated_at").notNull().defaultNow(),
  },
  (table) => [
    index("slack_integrations_user_status_idx").on(table.userId, table.status),
    uniqueIndex("slack_integrations_active_oauth_channel_idx")
      .on(table.userId, table.teamId, table.channelId)
      .where(
        sql`${table.authMode} = 'oauth' AND ${table.status} = 'active' AND ${table.teamId} IS NOT NULL AND ${table.channelId} IS NOT NULL`
      ),
  ]
);

export const slackOauthStates = pgTable(
  "slack_oauth_states",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => nanoid()),
    nonce: text("nonce").notNull(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    expiresAt: timestamp("expires_at").notNull(),
    usedAt: timestamp("used_at"),
    createdAt: timestamp("created_at").notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("slack_oauth_states_nonce_idx").on(table.nonce),
    index("slack_oauth_states_user_expires_idx").on(
      table.userId,
      table.expiresAt
    ),
  ]
);

export const slackNotificationDeliveries = pgTable(
  "slack_notification_deliveries",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => nanoid()),
    integrationId: text("integration_id")
      .notNull()
      .references(() => slackIntegrations.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    meetingId: text("meeting_id").references(() => meetings.id, {
      onDelete: "set null",
    }),
    eventType: text("event_type").notNull(),
    dedupKey: text("dedup_key").notNull(),
    status: slackDeliveryStatus("status").notNull().default("pending"),
    attemptCount: integer("attempt_count").notNull().default(0),
    httpStatus: integer("http_status"),
    errorMessage: text("error_message"),
    eventContext: jsonb("event_context").$type<Record<string, unknown>>(),
    payloadPreview: jsonb("payload_preview").$type<Record<string, unknown>>(),
    lastAttemptAt: timestamp("last_attempt_at"),
    sentAt: timestamp("sent_at"),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    updatedAt: timestamp("updated_at").notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("slack_deliveries_integration_dedup_idx").on(
      table.integrationId,
      table.dedupKey
    ),
    index("slack_deliveries_user_created_idx").on(
      table.userId,
      table.createdAt
    ),
    index("slack_deliveries_integration_status_idx").on(
      table.integrationId,
      table.status
    ),
  ]
);
