import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";

import { getTableConfig } from "drizzle-orm/pg-core";
import * as schema from "@/db/schema";

const ROOT = path.resolve(process.cwd());
const DRIZZLE_DIR = path.join(ROOT, "drizzle");

describe("Slack notifications SQL migration and Drizzle schema parity", () => {
  it("uses SQL-only migrations with 0015_slack_notifications.sql and no prefix collisions", () => {
    assert.strictEqual(
      existsSync(path.join(DRIZZLE_DIR, "0004_slack_notifications.sql")),
      false,
      "Old colliding 0004_slack_notifications.sql must be removed"
    );
    assert.strictEqual(
      existsSync(path.join(DRIZZLE_DIR, "0008_slack_notifications.sql")),
      false,
      "Outdated 0008_slack_notifications.sql must not collide with 0008_pii_redaction_preferences.sql"
    );
    assert.strictEqual(
      existsSync(path.join(DRIZZLE_DIR, "0014_slack_notifications.sql")),
      false,
      "0014_slack_notifications.sql must be renumbered to avoid colliding with 0014_meeting_notes.sql"
    );
    assert.strictEqual(
      existsSync(path.join(DRIZZLE_DIR, "meta", "_journal.json")),
      false,
      "Repo uses SQL-only migrations without drizzle/meta/_journal.json"
    );

    const files = readdirSync(DRIZZLE_DIR).sort();
    for (const expected of [
      "0004_media_access_policies.sql",
      "0005_meeting_risks.sql",
      "0006_webhook_subscriptions.sql",
      "0007_retention_deletion.sql",
      "0008_pii_redaction_preferences.sql",
      "0009_ask_ai_rate_limits.sql",
      "0010_auth_rate_limit.sql",
      "0011_email_notification_preferences.sql",
      "0012_agent_prompt_versions.sql",
      "0013_meeting_series.sql",
      "0014_meeting_notes.sql",
      "0015_slack_notifications.sql",
    ]) {
      assert.ok(files.includes(expected), `Expected migration ${expected}`);
    }

    const prefixCounts = new Map<string, number>();
    for (const file of files) {
      const match = /^(\d{4})_/.exec(file);
      if (!match) continue;
      const prefix = match[1];
      prefixCounts.set(prefix, (prefixCounts.get(prefix) ?? 0) + 1);
    }
    assert.strictEqual(
      prefixCounts.get("0014"),
      1,
      "0014 prefix must be unique"
    );
    assert.strictEqual(
      prefixCounts.get("0015"),
      1,
      "0015 prefix must be unique"
    );
  });

  it("defines all enums, tables, partial unique OAuth index, and OAuth state table in 0015 SQL", () => {
    const sqlText = readFileSync(
      path.join(DRIZZLE_DIR, "0015_slack_notifications.sql"),
      "utf8"
    );

    assert.match(
      sqlText,
      /CREATE TYPE "slack_integration_auth_mode" AS ENUM \('webhook', 'oauth'\)/
    );
    assert.match(
      sqlText,
      /CREATE TYPE "slack_integration_status" AS ENUM \('active', 'revoked'\)/
    );
    assert.match(
      sqlText,
      /CREATE TYPE "slack_delivery_status" AS ENUM \('pending', 'processing', 'sent', 'failed', 'skipped'\)/
    );

    assert.match(sqlText, /CREATE TABLE "slack_integrations"/);
    assert.match(sqlText, /CREATE TABLE "slack_oauth_states"/);
    assert.match(sqlText, /CREATE TABLE "slack_notification_deliveries"/);

    assert.match(
      sqlText,
      /CREATE UNIQUE INDEX "slack_integrations_active_oauth_channel_idx"\s+ON "slack_integrations" \("user_id", "team_id", "channel_id"\)\s+WHERE "auth_mode" = 'oauth' AND "status" = 'active' AND "team_id" IS NOT NULL AND "channel_id" IS NOT NULL/
    );
    assert.match(
      sqlText,
      /CREATE UNIQUE INDEX "slack_oauth_states_nonce_idx"\s+ON "slack_oauth_states" \("nonce"\)/
    );
    assert.match(
      sqlText,
      /CREATE UNIQUE INDEX "slack_deliveries_integration_dedup_idx"\s+ON "slack_notification_deliveries" \("integration_id", "dedup_key"\)/
    );
  });

  it("matches Drizzle schema definitions and preserves upstream tables through #373", () => {
    assert.deepStrictEqual(schema.slackDeliveryStatus.enumValues, [
      "pending",
      "processing",
      "sent",
      "failed",
      "skipped",
    ]);

    const integrationsCfg = getTableConfig(schema.slackIntegrations);
    assert.strictEqual(integrationsCfg.name, "slack_integrations");
    assert.ok(
      integrationsCfg.indexes.some(
        (idx) =>
          idx.config.name === "slack_integrations_active_oauth_channel_idx" &&
          idx.config.unique === true &&
          Boolean(idx.config.where)
      ),
      "Drizzle schema must define the active OAuth partial unique index"
    );

    const statesCfg = getTableConfig(schema.slackOauthStates);
    assert.strictEqual(statesCfg.name, "slack_oauth_states");
    assert.deepStrictEqual(
      statesCfg.columns.map((c) => c.name).sort(),
      ["created_at", "expires_at", "id", "nonce", "used_at", "user_id"]
    );
    assert.ok(
      statesCfg.indexes.some(
        (idx) =>
          idx.config.name === "slack_oauth_states_nonce_idx" &&
          idx.config.unique === true
      )
    );

    const deliveriesCfg = getTableConfig(schema.slackNotificationDeliveries);
    assert.strictEqual(deliveriesCfg.name, "slack_notification_deliveries");

    // Preserve upstream #286, #287, #288, #290, #333, #373, #382 tables
    assert.strictEqual(
      getTableConfig(schema.meetingAccessPolicies).name,
      "meeting_access_policies"
    );
    assert.strictEqual(
      getTableConfig(schema.meetingRisks).name,
      "meeting_risks"
    );
    assert.strictEqual(
      getTableConfig(schema.webhookSubscriptions).name,
      "webhook_subscriptions"
    );
    assert.strictEqual(
      getTableConfig(schema.retentionPolicies).name,
      "retention_policies"
    );
    assert.strictEqual(
      getTableConfig(schema.emailNotificationPreferences).name,
      "email_notification_preferences"
    );
    assert.strictEqual(
      getTableConfig(schema.meetingSeries).name,
      "meeting_series"
    );
    assert.strictEqual(
      getTableConfig(schema.meetingNotes).name,
      "meeting_notes"
    );
  });
});
