import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { SLACK_NOTIFICATION_EVENTS } from "../../types";
import {
  decryptSlackCredentials,
  encryptSlackCredentials,
  signSlackOAuthState,
  verifySlackOAuthState,
} from "../slack-crypto";
import {
  buildLifecycleDedupKey,
  dispatchSlackToDestination,
  emitSlackLifecycleNotificationWith,
  retrySlackDeliveryById,
  type SlackDeliveryRecord,
  type SlackDeliveryStore,
  type SlackDestinationRecord,
} from "../slack-dispatch-core";
import {
  buildSlackNotificationPayload,
  buildSlackNotificationPreview,
  escapeSlackMrkdwn,
  redactSensitiveText,
  sanitizeErrorForLog,
  sanitizeEventContext,
} from "../slack-payload";
import {
  buildSafeMeetingUrl,
  maskSlackWebhookUrl,
  normalizeEnabledEvents,
  validateSlackChannelId,
  validateSlackWebhookUrl,
} from "../slack-validation";

const TEST_SECRET = "unit-test-slack-encryption-secret-32-chars";
const VALID_WEBHOOK =
  "https://hooks.slack.com/services/T00000001/B00000002/SecretTokenValue9876";

function createMemoryStore(initialDestinations: SlackDestinationRecord[]): {
  store: SlackDeliveryStore;
  deliveries: Map<string, SlackDeliveryRecord>;
  destinations: Map<string, SlackDestinationRecord>;
} {
  const destinations = new Map(initialDestinations.map((d) => [d.id, d]));
  const deliveries = new Map<string, SlackDeliveryRecord>();
  const dedupIndex = new Map<string, string>();
  let seq = 0;

  const store: SlackDeliveryStore = {
    async getDestinationById(integrationId) {
      return destinations.get(integrationId) ?? null;
    },
    async claimDelivery(input) {
      const composite = `${input.integrationId}::${input.dedupKey}`;
      if (dedupIndex.has(composite)) {
        return { claimed: false };
      }
      const id = `del_${++seq}`;
      dedupIndex.set(composite, id);
      deliveries.set(id, {
        id,
        integrationId: input.integrationId,
        userId: input.userId,
        meetingId: input.meetingId,
        eventType: input.eventType,
        dedupKey: input.dedupKey,
        status: "pending",
        attemptCount: 0,
        httpStatus: null,
        errorMessage: null,
        eventContext: input.eventContext,
        payloadPreview: input.payloadPreview,
        lastAttemptAt: new Date(),
        sentAt: null,
      });
      return { claimed: true, deliveryId: id };
    },
    async claimDeliveryForRetry({ deliveryId, userId, now }) {
      const row = deliveries.get(deliveryId);
      if (!row || row.userId !== userId || row.status !== "failed") {
        return null;
      }
      row.status = "processing";
      row.lastAttemptAt = now;
      return { ...row };
    },
    async getDeliveryById(deliveryId, userId) {
      const row = deliveries.get(deliveryId);
      if (!row || row.userId !== userId) return null;
      return row;
    },
    async getDeliveryByDedupKey(integrationId, dedupKey) {
      const id = dedupIndex.get(`${integrationId}::${dedupKey}`);
      return id ? deliveries.get(id) ?? null : null;
    },
    async markDeliverySent({ deliveryId, attemptCount, httpStatus, now }) {
      const row = deliveries.get(deliveryId);
      if (!row) return;
      row.status = "sent";
      row.attemptCount = attemptCount;
      row.httpStatus = httpStatus;
      row.errorMessage = null;
      row.lastAttemptAt = now;
      row.sentAt = now;
    },
    async markDeliveryFailed({
      deliveryId,
      attemptCount,
      httpStatus,
      errorMessage,
      now,
    }) {
      const row = deliveries.get(deliveryId);
      if (!row) return;
      row.status = "failed";
      row.attemptCount = attemptCount;
      row.httpStatus = httpStatus;
      row.errorMessage = errorMessage;
      row.lastAttemptAt = now;
    },
    async markDeliverySkipped({ deliveryId, errorMessage }) {
      const row = deliveries.get(deliveryId);
      if (!row) return;
      row.status = "skipped";
      row.errorMessage = errorMessage;
    },
  };

  return { store, deliveries, destinations };
}

describe("Slack configuration and URL validation", () => {
  it("accepts valid Slack incoming webhook URLs and rejects SSRF or non-HTTPS URLs", () => {
    assert.deepStrictEqual(validateSlackWebhookUrl(VALID_WEBHOOK), {
      ok: true,
      url: VALID_WEBHOOK,
    });

    const govUrl =
      "https://hooks.slack-gov.com/services/T111111/B222222/TokenGov1234";
    assert.deepStrictEqual(validateSlackWebhookUrl(govUrl), {
      ok: true,
      url: govUrl,
    });

    const rejected = [
      "",
      "http://hooks.slack.com/services/T1/B2/Token12345",
      "https://127.0.0.1/services/T1/B2/Token12345",
      "https://169.254.169.254/latest/meta-data",
      "https://hooks.slack.com.evil.example/services/T1/B2/Token12345",
      "https://user:pass@hooks.slack.com/services/T1/B2/Token12345",
      "https://hooks.slack.com:8443/services/T1/B2/Token12345",
      "https://hooks.slack.com/services/T1/B2/Token12345?foo=bar",
      "https://hooks.slack.com/api/chat.postMessage",
    ];
    for (const candidate of rejected) {
      assert.strictEqual(
        validateSlackWebhookUrl(candidate).ok,
        false,
        `Expected ${candidate} to be rejected`
      );
    }
  });

  it("masks webhook URLs and validates channel IDs and event lists", () => {
    assert.strictEqual(
      maskSlackWebhookUrl(VALID_WEBHOOK),
      "https://hooks.slack.com/services/.../9876"
    );
    assert.strictEqual(validateSlackChannelId("C012AB34CD"), true);
    assert.strictEqual(validateSlackChannelId("G012AB34CD"), true);
    assert.strictEqual(validateSlackChannelId("bad-channel"), false);

    assert.deepStrictEqual(
      normalizeEnabledEvents([
        "meeting.completed",
        "unknown.event",
        "meeting.created",
        "meeting.completed",
      ]),
      ["meeting.created", "meeting.completed"]
    );
  });
});

describe("Slack credential encryption and signed OAuth state", () => {
  it("encrypts and decrypts credentials and rejects tampering or wrong keys", () => {
    const encrypted = encryptSlackCredentials(
      { authMode: "webhook", webhookUrl: VALID_WEBHOOK },
      TEST_SECRET
    );
    assert.strictEqual(encrypted.includes(VALID_WEBHOOK), false);

    assert.deepStrictEqual(decryptSlackCredentials(encrypted, TEST_SECRET), {
      authMode: "webhook",
      webhookUrl: VALID_WEBHOOK,
    });

    assert.throws(() => decryptSlackCredentials(encrypted, "wrong-secret"));
    assert.throws(() =>
      decryptSlackCredentials(encrypted.slice(0, -4) + "AAAA", TEST_SECRET)
    );
  });

  it("verifies signed OAuth state and rejects tampered or expired tokens", () => {
    const now = 1_700_000_000_000;
    const state = signSlackOAuthState(
      {
        userId: "user_1",
        nonce: "nonce_abc",
        issuedAt: now,
        expiresAt: now + 60_000,
      },
      TEST_SECRET
    );

    const valid = verifySlackOAuthState(state, TEST_SECRET, now + 10_000);
    assert.strictEqual(valid.ok, true);
    if (valid.ok) {
      assert.strictEqual(valid.payload.userId, "user_1");
    }

    assert.strictEqual(
      verifySlackOAuthState(state, TEST_SECRET, now + 60_001).ok,
      false
    );
    assert.strictEqual(
      verifySlackOAuthState(state, "other-secret", now + 1_000).ok,
      false
    );
    const tampered = "a" + state.slice(1);
    assert.strictEqual(
      verifySlackOAuthState(tampered, TEST_SECRET, now + 1_000).ok,
      false
    );
  });
});

describe("Safe meeting links, transcript omission, and redaction", () => {
  it("builds safe meeting URLs and rejects unsafe or invalid origins", () => {
    assert.strictEqual(
      buildSafeMeetingUrl("mtg 123#frag", "https://app.integra.test/"),
      "https://app.integra.test/meetings/mtg%20123%23frag"
    );
    assert.strictEqual(
      buildSafeMeetingUrl("mtg_1", "javascript:alert(1)"),
      null
    );
    assert.strictEqual(
      buildSafeMeetingUrl("mtg_1", "https://user:pass@app.integra.test"),
      null
    );
    assert.strictEqual(buildSafeMeetingUrl("", "https://app.integra.test"), null);
  });

  it("escapes Slack mrkdwn, redacts secrets, and omits transcript content", () => {
    assert.strictEqual(
      escapeSlackMrkdwn("<!channel> <https://evil.test|Click> & check"),
      "&lt;!channel&gt; &lt;https://evil.test|Click&gt; &amp; check"
    );

    const redacted = redactSensitiveText(
      `Token xoxb-123456789-abcdef webhook ${VALID_WEBHOOK} email alice@example.com`
    );
    assert.strictEqual(redacted.includes("xoxb-"), false);
    assert.strictEqual(redacted.includes("SecretTokenValue9876"), false);
    assert.strictEqual(redacted.includes("alice@example.com"), false);

    const payload = buildSlackNotificationPayload(
      {
        eventType: "meeting.completed",
        userId: "user_1",
        meetingId: "mtg_42",
        meetingName: "Sync <!here> with xoxb-999999999-token",
        durationSeconds: 900,
        summaryPreview: "Summary notes for bob@example.com",
        // Ensure extra unknown fields if passed at runtime never leak
        ...({
          transcriptUrl: "https://cdn.example.com/transcript.jsonl",
          transcript: "SPEAKER_1: secret discussion",
        } as Record<string, unknown>),
      },
      { appUrl: "https://app.integra.test" }
    );

    const serialized = JSON.stringify(payload);
    assert.strictEqual(serialized.includes("transcript.jsonl"), false);
    assert.strictEqual(serialized.includes("SPEAKER_1: secret discussion"), false);
    assert.strictEqual(serialized.includes("xoxb-999999999-token"), false);
    assert.strictEqual(serialized.includes("bob@example.com"), false);
    assert.strictEqual(serialized.includes("<!here>"), false);
    assert.strictEqual(
      serialized.includes("https://app.integra.test/meetings/mtg_42"),
      true
    );
    assert.strictEqual(payload.sanitizedPreview.transcriptIncluded, false);

    const cleanedContext = sanitizeEventContext({
      eventType: "meeting.created",
      userId: "user_1",
      meetingId: "mtg_42",
      meetingName: `Meeting ${VALID_WEBHOOK}`,
      ...({ transcript: "should be dropped" } as Record<string, unknown>),
    });
    assert.strictEqual("transcript" in cleanedContext, false);
    assert.strictEqual(
      String(cleanedContext.meetingName).includes("SecretTokenValue9876"),
      false
    );
  });

  it("produces previews for all four event types and redacts error logs", () => {
    for (const eventType of SLACK_NOTIFICATION_EVENTS) {
      const preview = buildSlackNotificationPreview(
        eventType,
        "https://app.integra.test"
      );
      assert.strictEqual(preview.sanitizedPreview.eventType, eventType);
      assert.strictEqual(preview.sanitizedPreview.transcriptIncluded, false);
      assert.strictEqual(
        preview.sanitizedPreview.meetingUrl,
        "https://app.integra.test/meetings/mtg_example_123"
      );
    }

    const sanitizedErr = sanitizeErrorForLog(
      new Error(`POST ${VALID_WEBHOOK} failed with Bearer supersecret123`)
    );
    assert.strictEqual(sanitizedErr.includes("SecretTokenValue9876"), false);
    assert.strictEqual(sanitizedErr.includes("supersecret123"), false);
  });
});

describe("Slack event dispatch, opt-in, dedupe, retry, revocation, and isolation", () => {
  it("dispatches only opted-in events for the owning workspace and supports OAuth mode", async () => {
    const encryptedWebhook = encryptSlackCredentials(
      { authMode: "webhook", webhookUrl: VALID_WEBHOOK },
      TEST_SECRET
    );
    const encryptedOAuth = encryptSlackCredentials(
      { authMode: "oauth", botToken: "xoxb-oauth-bot-token-12345" },
      TEST_SECRET
    );

    const destWebhook: SlackDestinationRecord = {
      id: "int_wh",
      userId: "user_1",
      authMode: "webhook",
      status: "active",
      channelId: null,
      channelName: "#alerts",
      maskedDestination: maskSlackWebhookUrl(VALID_WEBHOOK),
      encryptedCredentials: encryptedWebhook,
      enabledEvents: ["meeting.created"],
    };
    const destOAuth: SlackDestinationRecord = {
      id: "int_oauth",
      userId: "user_1",
      authMode: "oauth",
      status: "active",
      channelId: "C01234567",
      channelName: "#tasks",
      maskedDestination: "#tasks (Acme)",
      encryptedCredentials: encryptedOAuth,
      enabledEvents: ["meeting.follow_up_tasks_generated"],
    };

    const { store, deliveries } = createMemoryStore([destWebhook, destOAuth]);
    const calls: Array<{ url: string; authHeader?: string }> = [];
    const fetchMock = async (url: string, init?: RequestInit) => {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      calls.push({ url, authHeader: headers.Authorization });
      if (url.includes("chat.postMessage")) {
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      return new Response("ok", { status: 200 });
    };

    // Opt-out event is not dispatched
    const notSubscribed = await dispatchSlackToDestination({
      store,
      destination: destWebhook,
      event: {
        eventType: "meeting.cancelled",
        userId: "user_1",
        meetingId: "mtg_1",
        meetingName: "Cancelled sync",
      },
      encryptionSecret: TEST_SECRET,
      fetchFn: fetchMock,
    });
    assert.strictEqual(notSubscribed.outcome, "not_subscribed");
    assert.strictEqual(calls.length, 0);

    // Cross-user destination is blocked
    const wrongOwner = await dispatchSlackToDestination({
      store,
      destination: destWebhook,
      event: {
        eventType: "meeting.created",
        userId: "user_2",
        meetingId: "mtg_1",
        meetingName: "Other user sync",
      },
      encryptionSecret: TEST_SECRET,
      fetchFn: fetchMock,
    });
    assert.strictEqual(wrongOwner.outcome, "unauthorized");

    // Opted-in webhook dispatch succeeds
    const createdResult = await dispatchSlackToDestination({
      store,
      destination: destWebhook,
      event: {
        eventType: "meeting.created",
        userId: "user_1",
        meetingId: "mtg_1",
        meetingName: "Design Review",
      },
      encryptionSecret: TEST_SECRET,
      fetchFn: fetchMock,
      appUrl: "https://app.integra.test",
    });
    assert.strictEqual(createdResult.outcome, "sent");
    assert.strictEqual(calls[0].url, VALID_WEBHOOK);

    // Opted-in OAuth dispatch succeeds
    const tasksResult = await dispatchSlackToDestination({
      store,
      destination: destOAuth,
      event: {
        eventType: "meeting.follow_up_tasks_generated",
        userId: "user_1",
        meetingId: "mtg_1",
        meetingName: "Design Review",
        lifecycleKey: "hash_1",
        followUpTaskCount: 1,
        followUpTasks: [{ title: "Ship Slack notifications", priority: "high" }],
      },
      encryptionSecret: TEST_SECRET,
      fetchFn: fetchMock,
      appUrl: "https://app.integra.test",
    });
    assert.strictEqual(tasksResult.outcome, "sent");
    assert.strictEqual(
      calls[1].url,
      "https://slack.com/api/chat.postMessage"
    );
    assert.strictEqual(
      calls[1].authHeader,
      "Bearer xoxb-oauth-bot-token-12345"
    );
    assert.strictEqual(deliveries.size, 2);
  });

  it("deduplicates repeated lifecycle events so channels are not spammed", async () => {
    const encryptedWebhook = encryptSlackCredentials(
      { authMode: "webhook", webhookUrl: VALID_WEBHOOK },
      TEST_SECRET
    );
    const dest: SlackDestinationRecord = {
      id: "int_dedupe",
      userId: "user_1",
      authMode: "webhook",
      status: "active",
      channelId: null,
      channelName: "#general",
      maskedDestination: maskSlackWebhookUrl(VALID_WEBHOOK),
      encryptedCredentials: encryptedWebhook,
      enabledEvents: ["meeting.completed"],
    };

    const { store } = createMemoryStore([dest]);
    let sendCount = 0;
    const fetchMock = async () => {
      sendCount++;
      return new Response("ok", { status: 200 });
    };

    const event = {
      eventType: "meeting.completed" as const,
      userId: "user_1",
      meetingId: "mtg_99",
      meetingName: "Weekly Ops",
    };

    const first = await dispatchSlackToDestination({
      store,
      destination: dest,
      event,
      encryptionSecret: TEST_SECRET,
      fetchFn: fetchMock,
    });
    const duplicate = await dispatchSlackToDestination({
      store,
      destination: dest,
      event,
      encryptionSecret: TEST_SECRET,
      fetchFn: fetchMock,
    });

    assert.strictEqual(first.outcome, "sent");
    assert.strictEqual(duplicate.outcome, "duplicate");
    assert.strictEqual(sendCount, 1);
    assert.strictEqual(
      buildLifecycleDedupKey("int_dedupe", "meeting.completed", "mtg_99"),
      buildLifecycleDedupKey("int_dedupe", "meeting.completed", "mtg_99")
    );
  });

  it("logs failed deliveries, retries transient failures, and distinguishes non-retryable errors", async () => {
    const encryptedWebhook = encryptSlackCredentials(
      { authMode: "webhook", webhookUrl: VALID_WEBHOOK },
      TEST_SECRET
    );
    const dest: SlackDestinationRecord = {
      id: "int_retry",
      userId: "user_1",
      authMode: "webhook",
      status: "active",
      channelId: null,
      channelName: "#ops",
      maskedDestination: maskSlackWebhookUrl(VALID_WEBHOOK),
      encryptedCredentials: encryptedWebhook,
      enabledEvents: ["meeting.cancelled", "meeting.created"],
    };

    const { store, deliveries } = createMemoryStore([dest]);
    let attempt = 0;
    const fetchTransientThenSuccess = async () => {
      attempt++;
      if (attempt === 1) {
        return new Response("upstream unavailable", { status: 503 });
      }
      return new Response("ok", { status: 200 });
    };

    const firstAttempt = await dispatchSlackToDestination({
      store,
      destination: dest,
      event: {
        eventType: "meeting.cancelled",
        userId: "user_1",
        meetingId: "mtg_retry",
        meetingName: "Budget Review",
      },
      encryptionSecret: TEST_SECRET,
      fetchFn: fetchTransientThenSuccess,
    });

    assert.strictEqual(firstAttempt.outcome, "failed");
    assert.strictEqual(firstAttempt.retryable, true);
    assert.strictEqual(firstAttempt.httpStatus, 503);

    // Inngest retry attempt resumes the failed delivery row
    const retryAttempt = await dispatchSlackToDestination({
      store,
      destination: dest,
      event: {
        eventType: "meeting.cancelled",
        userId: "user_1",
        meetingId: "mtg_retry",
        meetingName: "Budget Review",
      },
      encryptionSecret: TEST_SECRET,
      fetchFn: fetchTransientThenSuccess,
      allowRetryOnExistingFailure: true,
    });

    assert.strictEqual(retryAttempt.outcome, "sent");
    const recorded = deliveries.get(firstAttempt.deliveryId!);
    assert.strictEqual(recorded?.attemptCount, 2);
    assert.strictEqual(recorded?.status, "sent");

    // Permanent 404 is logged as failed and marked non-retryable
    const permFailure = await dispatchSlackToDestination({
      store,
      destination: dest,
      event: {
        eventType: "meeting.created",
        userId: "user_1",
        meetingId: "mtg_perm",
        meetingName: "Gone Webhook",
      },
      encryptionSecret: TEST_SECRET,
      fetchFn: async () => new Response("no_service", { status: 404 }),
    });
    assert.strictEqual(permFailure.outcome, "failed");
    assert.strictEqual(permFailure.retryable, false);
  });

  it("stops future sends and blocks retries when integration is revoked", async () => {
    const encryptedWebhook = encryptSlackCredentials(
      { authMode: "webhook", webhookUrl: VALID_WEBHOOK },
      TEST_SECRET
    );
    const dest: SlackDestinationRecord = {
      id: "int_revoke",
      userId: "user_1",
      authMode: "webhook",
      status: "active",
      channelId: null,
      channelName: "#general",
      maskedDestination: maskSlackWebhookUrl(VALID_WEBHOOK),
      encryptedCredentials: encryptedWebhook,
      enabledEvents: ["meeting.created"],
    };

    const { store, destinations } = createMemoryStore([dest]);
    let sendCalls = 0;

    // Initial failure while active
    const failed = await dispatchSlackToDestination({
      store,
      destination: dest,
      event: {
        eventType: "meeting.created",
        userId: "user_1",
        meetingId: "mtg_before_revoke",
        meetingName: "Pre-revoke",
      },
      encryptionSecret: TEST_SECRET,
      fetchFn: async () => {
        sendCalls++;
        return new Response("rate limited", { status: 429 });
      },
    });
    assert.strictEqual(failed.outcome, "failed");

    // Revoke destination and clear credentials
    destinations.set(dest.id, {
      ...dest,
      status: "revoked",
      enabledEvents: [],
      encryptedCredentials: "",
    });

    // Future dispatch is blocked
    const afterRevoke = await dispatchSlackToDestination({
      store,
      destination: destinations.get(dest.id)!,
      event: {
        eventType: "meeting.created",
        userId: "user_1",
        meetingId: "mtg_after_revoke",
        meetingName: "Post-revoke",
      },
      encryptionSecret: TEST_SECRET,
      fetchFn: async () => {
        sendCalls++;
        return new Response("ok", { status: 200 });
      },
    });
    assert.strictEqual(afterRevoke.outcome, "revoked");

    // Retrying earlier failed delivery is also blocked
    const retryAfterRevoke = await retrySlackDeliveryById({
      store,
      deliveryId: failed.deliveryId!,
      userId: "user_1",
      encryptionSecret: TEST_SECRET,
      fetchFn: async () => {
        sendCalls++;
        return new Response("ok", { status: 200 });
      },
    });
    assert.strictEqual(retryAfterRevoke.outcome, "revoked");
    assert.strictEqual(sendCalls, 1);
  });

  it("isolates enqueue errors so meeting processing never fails", async () => {
    const errors: Array<{ eventType: string; meetingId: string; error: string }> =
      [];
    const result = await emitSlackLifecycleNotificationWith(
      async () => {
        throw new Error(`Inngest down for ${VALID_WEBHOOK}`);
      },
      {
        eventType: "meeting.completed",
        userId: "user_1",
        meetingId: "mtg_iso",
      },
      (meta) => errors.push(meta)
    );

    assert.deepStrictEqual(result, { enqueued: false });
    assert.strictEqual(errors.length, 1);
    assert.strictEqual(errors[0].error.includes("SecretTokenValue9876"), false);
  });
});
