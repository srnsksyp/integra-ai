-- Issue #218: Workspace-scoped Slack notifications, OAuth state nonces, and delivery audit log.
CREATE TYPE "slack_integration_auth_mode" AS ENUM ('webhook', 'oauth');
CREATE TYPE "slack_integration_status" AS ENUM ('active', 'revoked');
CREATE TYPE "slack_delivery_status" AS ENUM ('pending', 'processing', 'sent', 'failed', 'skipped');

CREATE TABLE "slack_integrations" (
  "id" text PRIMARY KEY NOT NULL,
  "user_id" text NOT NULL REFERENCES "user"("id") ON DELETE CASCADE,
  "auth_mode" "slack_integration_auth_mode" NOT NULL,
  "status" "slack_integration_status" DEFAULT 'active' NOT NULL,
  "team_id" text,
  "team_name" text,
  "channel_id" text,
  "channel_name" text,
  "masked_destination" text NOT NULL,
  "encrypted_credentials" text NOT NULL,
  "enabled_events" jsonb DEFAULT '[]'::jsonb NOT NULL,
  "revoked_at" timestamp,
  "created_at" timestamp DEFAULT now() NOT NULL,
  "updated_at" timestamp DEFAULT now() NOT NULL
);

CREATE INDEX "slack_integrations_user_status_idx"
  ON "slack_integrations" ("user_id", "status");

CREATE UNIQUE INDEX "slack_integrations_active_oauth_channel_idx"
  ON "slack_integrations" ("user_id", "team_id", "channel_id")
  WHERE "auth_mode" = 'oauth' AND "status" = 'active' AND "team_id" IS NOT NULL AND "channel_id" IS NOT NULL;

CREATE TABLE "slack_oauth_states" (
  "id" text PRIMARY KEY NOT NULL,
  "nonce" text NOT NULL,
  "user_id" text NOT NULL REFERENCES "user"("id") ON DELETE CASCADE,
  "expires_at" timestamp NOT NULL,
  "used_at" timestamp,
  "created_at" timestamp DEFAULT now() NOT NULL
);

CREATE UNIQUE INDEX "slack_oauth_states_nonce_idx"
  ON "slack_oauth_states" ("nonce");

CREATE INDEX "slack_oauth_states_user_expires_idx"
  ON "slack_oauth_states" ("user_id", "expires_at");

CREATE TABLE "slack_notification_deliveries" (
  "id" text PRIMARY KEY NOT NULL,
  "integration_id" text NOT NULL REFERENCES "slack_integrations"("id") ON DELETE CASCADE,
  "user_id" text NOT NULL REFERENCES "user"("id") ON DELETE CASCADE,
  "meeting_id" text REFERENCES "meetings"("id") ON DELETE SET NULL,
  "event_type" text NOT NULL,
  "dedup_key" text NOT NULL,
  "status" "slack_delivery_status" DEFAULT 'pending' NOT NULL,
  "attempt_count" integer DEFAULT 0 NOT NULL,
  "http_status" integer,
  "error_message" text,
  "event_context" jsonb,
  "payload_preview" jsonb,
  "last_attempt_at" timestamp,
  "sent_at" timestamp,
  "created_at" timestamp DEFAULT now() NOT NULL,
  "updated_at" timestamp DEFAULT now() NOT NULL
);

CREATE UNIQUE INDEX "slack_deliveries_integration_dedup_idx"
  ON "slack_notification_deliveries" ("integration_id", "dedup_key");

CREATE INDEX "slack_deliveries_user_created_idx"
  ON "slack_notification_deliveries" ("user_id", "created_at");

CREATE INDEX "slack_deliveries_integration_status_idx"
  ON "slack_notification_deliveries" ("integration_id", "status");
