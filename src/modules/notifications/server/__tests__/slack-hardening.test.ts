import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { TRPCError } from "@trpc/server";

import {
  addRetryingDeliveryId,
  buildCleanedSlackCallbackUrl,
  formatDestinationSubtitle,
  getOAuthBannerMessage,
  isDeliveryRetrying,
  normalizeSlackStatusParam,
  OAUTH_BANNER_MESSAGES,
  removeRetryingDeliveryId,
} from "@/modules/settings/ui/components/slack-notifications-utils";
import { runSlackDispatchDestinations } from "@/inngest/slack-notifications";
import {
  exchangeSlackOAuthCode,
  fetchSlackOAuthChannels,
  revokeSlackOAuthToken,
} from "../slack-api";
import {
  decryptSlackCredentials,
  decryptSlackCredentialsWithKeys,
  encryptSlackCredentials,
  getSlackEncryptionSecret,
  getSlackEncryptionSecrets,
  getSlackOAuthStateSecret,
  resetSlackCryptoWarningsForTest,
} from "../slack-crypto";
import {
  computeUpdatedDestinationFields,
  listSlackOAuthChannelsWithDeps,
  revokeSlackDestinationWithDeps,
  type SlackIntegrationRow,
} from "../slack-destination-service";
import {
  dispatchSlackDeliveryById,
  dispatchSlackToDestination,
  emitSlackLifecycleNotificationDurableWith,
  emitSlackLifecycleNotificationWith,
  hydrateSlackDispatchEventWith,
  recoverStaleSlackDeliveries,
  retrySlackDeliveryById,
  type SlackDeliveryRecord,
  type SlackDeliveryStore,
  type SlackDestinationRecord,
} from "../slack-dispatch-core";
import {
  buildSlackNotificationPayload,
  MAX_SECTION_MRKDWN_CHARS,
  sanitizeEventContext,
} from "../slack-payload";

const TEST_SECRET = "hardening-test-slack-secret-32-chars-ok";
const VALID_WEBHOOK =
  "https://hooks.slack.com/services/T00000001/B00000002/SecretTokenValue9876";

describe("Inngest payload minimization & server-side hydration (Finding #7)", () => {
  it("strips unredacted summaries, titles, tasks, emails, and tokens before calling inngest.send", async () => {
    const sentPayloads: Array<Record<string, unknown>> = [];

    await emitSlackLifecycleNotificationWith(
      async (payload) => {
        sentPayloads.push(payload as unknown as Record<string, unknown>);
      },
      // Simulate a caller passing extra unredacted fields at runtime
      {
        eventType: "meeting.completed",
        userId: "user_1",
        meetingId: "mtg_1",
        lifecycleKey: "hash_abc",
        meetingName: "Private CEO sync with alice@example.com",
        summaryPreview: "Raw summary containing xoxb-999999999-secret",
        followUpTasks: [{ title: "Secret task", priority: "high" }],
      } as unknown as Parameters<typeof emitSlackLifecycleNotificationWith>[1]
    );

    assert.strictEqual(sentPayloads.length, 1);
    assert.deepStrictEqual(sentPayloads[0].data, {
      eventType: "meeting.completed",
      userId: "user_1",
      meetingId: "mtg_1",
      lifecycleKey: "hash_abc",
    });
    const serialized = JSON.stringify(sentPayloads[0]);
    assert.strictEqual(serialized.includes("alice@example.com"), false);
    assert.strictEqual(serialized.includes("xoxb-999999999-secret"), false);
    assert.strictEqual(serialized.includes("Private CEO sync"), false);
    assert.strictEqual(serialized.includes("Secret task"), false);
  });

  it("hydrates meeting & follow-up task context server-side only at dispatch time", async () => {
    const hydrated = await hydrateSlackDispatchEventWith(
      {
        getMeeting: async (meetingId, userId) =>
          meetingId === "mtg_1" && userId === "user_1"
            ? {
                id: "mtg_1",
                name: "Ops Sync",
                scheduledAt: new Date("2026-02-01T10:00:00.000Z"),
                startedAt: new Date("2026-02-01T10:00:00.000Z"),
                endedAt: new Date("2026-02-01T10:25:00.000Z"),
                summary: "Discussed rollout",
              }
            : null,
        getFollowUpTasks: async () => ({
          tasks: [{ title: "Send checklist", priority: "high" }],
          totalCount: 3,
        }),
      },
      {
        eventType: "meeting.follow_up_tasks_generated",
        userId: "user_1",
        meetingId: "mtg_1",
        lifecycleKey: "sumhash",
      }
    );

    assert.ok(hydrated);
    assert.strictEqual(hydrated.meetingName, "Ops Sync");
    assert.strictEqual(hydrated.followUpTaskCount, 3);
    assert.deepStrictEqual(hydrated.followUpTasks, [
      { title: "Send checklist", priority: "high" },
    ]);
  });
});

describe("Atomic retry claim & outbound redirect='error' (Findings #8 & #9)", () => {
  it("prevents duplicate Slack sends when concurrent retries race on a failed delivery", async () => {
    const encrypted = encryptSlackCredentials(
      { authMode: "webhook", webhookUrl: VALID_WEBHOOK },
      TEST_SECRET
    );
    const dest: SlackDestinationRecord = {
      id: "int_1",
      userId: "user_1",
      authMode: "webhook",
      status: "active",
      channelId: null,
      channelName: "#ops",
      maskedDestination: "https://hooks.slack.com/services/.../9876",
      encryptedCredentials: encrypted,
      enabledEvents: ["meeting.created"],
    };
    const delivery: SlackDeliveryRecord = {
      id: "del_race",
      integrationId: "int_1",
      userId: "user_1",
      meetingId: "mtg_1",
      eventType: "meeting.created",
      dedupKey: "dedup_1",
      status: "failed",
      attemptCount: 1,
      httpStatus: 503,
      errorMessage: "Service unavailable",
      eventContext: {
        eventType: "meeting.created",
        userId: "user_1",
        meetingId: "mtg_1",
        meetingName: "Race Test",
      },
      payloadPreview: null,
      lastAttemptAt: new Date(),
      sentAt: null,
    };

    const store: SlackDeliveryStore = {
      async getDestinationById(id) {
        return id === dest.id ? dest : null;
      },
      async claimDelivery() {
        return { claimed: false };
      },
      async claimDeliveryForRetry({ deliveryId, userId, now }) {
        if (
          delivery.id !== deliveryId ||
          delivery.userId !== userId ||
          delivery.status !== "failed"
        ) {
          return null;
        }
        delivery.status = "processing";
        delivery.lastAttemptAt = now;
        return { ...delivery };
      },
      async getDeliveryById(deliveryId, userId) {
        return delivery.id === deliveryId && delivery.userId === userId
          ? { ...delivery }
          : null;
      },
      async getDeliveryByDedupKey() {
        return { ...delivery };
      },
      async markDeliverySent({ attemptCount, httpStatus, now }) {
        delivery.status = "sent";
        delivery.attemptCount = attemptCount;
        delivery.httpStatus = httpStatus;
        delivery.sentAt = now;
      },
      async markDeliveryFailed({ attemptCount, httpStatus, errorMessage, now }) {
        delivery.status = "failed";
        delivery.attemptCount = attemptCount;
        delivery.httpStatus = httpStatus;
        delivery.errorMessage = errorMessage;
        delivery.lastAttemptAt = now;
      },
      async markDeliverySkipped({ errorMessage }) {
        delivery.status = "skipped";
        delivery.errorMessage = errorMessage;
      },
    };

    const fetchInits: Array<RequestInit | undefined> = [];
    const slowFetch = async (_url: string, init?: RequestInit) => {
      fetchInits.push(init);
      await new Promise((r) => setTimeout(r, 25));
      return new Response("ok", { status: 200 });
    };

    const [a, b] = await Promise.all([
      retrySlackDeliveryById({
        store,
        deliveryId: "del_race",
        userId: "user_1",
        encryptionSecret: TEST_SECRET,
        fetchFn: slowFetch,
      }),
      retrySlackDeliveryById({
        store,
        deliveryId: "del_race",
        userId: "user_1",
        encryptionSecret: TEST_SECRET,
        fetchFn: slowFetch,
      }),
    ]);

    assert.strictEqual(fetchInits.length, 1);
    assert.strictEqual(fetchInits[0]?.redirect, "error");
    assert.deepStrictEqual(
      [a.outcome, b.outcome].sort(),
      ["conflict", "sent"]
    );
    assert.strictEqual(delivery.attemptCount, 2);
  });

  it("enforces redirect='error' across chat.postMessage and oauth.v2.access", async () => {
    const encryptedOAuth = encryptSlackCredentials(
      { authMode: "oauth", botToken: "xoxb-oauth-bot-123456" },
      TEST_SECRET
    );
    const dest: SlackDestinationRecord = {
      id: "int_oauth",
      userId: "user_1",
      authMode: "oauth",
      status: "active",
      channelId: "C01234567",
      channelName: "#general",
      maskedDestination: "#general (Acme)",
      encryptedCredentials: encryptedOAuth,
      enabledEvents: ["meeting.created"],
    };

    let delivered = false;
    const store: SlackDeliveryStore = {
      async getDestinationById() {
        return dest;
      },
      async claimDelivery() {
        if (delivered) return { claimed: false };
        delivered = true;
        return { claimed: true, deliveryId: "del_1" };
      },
      async claimDeliveryForRetry() {
        return null;
      },
      async getDeliveryById() {
        return null;
      },
      async getDeliveryByDedupKey() {
        return null;
      },
      async markDeliverySent() {},
      async markDeliveryFailed() {},
      async markDeliverySkipped() {},
    };

    const redirects: Array<RequestRedirect | undefined> = [];
    await dispatchSlackToDestination({
      store,
      destination: dest,
      event: {
        eventType: "meeting.created",
        userId: "user_1",
        meetingId: "mtg_1",
        meetingName: "Sync",
      },
      encryptionSecret: TEST_SECRET,
      fetchFn: async (_url, init) => {
        redirects.push(init?.redirect);
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      },
    });

    await exchangeSlackOAuthCode({
      clientId: "cid",
      clientSecret: "csec",
      code: "code_1",
      redirectUri: "https://app.integra.test/api/integrations/slack/callback",
      fetchFn: async (_url, init) => {
        redirects.push(init?.redirect);
        return new Response(
          JSON.stringify({ ok: true, access_token: "xoxb-123" }),
          { status: 200 }
        );
      },
    });

    assert.deepStrictEqual(redirects, ["error", "error"]);
  });
});

describe("Slack API channel pagination, timeouts, errors, and crypto safety (Findings #10, #11, #15, #16)", () => {
  it("paginates conversations.list via next_cursor and enforces maxPages cap", async () => {
    const seenCursors: string[] = [];
    const seenRedirects: Array<RequestRedirect | undefined> = [];

    const channels = await fetchSlackOAuthChannels({
      botToken: "xoxb-test-token",
      maxPages: 2,
      fetchFn: async (url, init) => {
        const parsed = new URL(url);
        const cursor = parsed.searchParams.get("cursor") ?? "";
        seenCursors.push(cursor);
        seenRedirects.push(init?.redirect);

        if (!cursor) {
          return new Response(
            JSON.stringify({
              ok: true,
              channels: [{ id: "C00001", name: "general", is_private: false }],
              response_metadata: { next_cursor: "cursor_page_2" },
            }),
            { status: 200 }
          );
        }

        return new Response(
          JSON.stringify({
            ok: true,
            channels: [{ id: "G00002", name: "eng-private", is_private: true }],
            response_metadata: { next_cursor: "cursor_page_3_ignored" },
          }),
          { status: 200 }
        );
      },
    });

    assert.deepStrictEqual(seenCursors, ["", "cursor_page_2"]);
    assert.deepStrictEqual(seenRedirects, ["error", "error"]);
    assert.deepStrictEqual(channels, [
      { id: "C00001", name: "#general", isPrivate: false },
      { id: "G00002", name: "#eng-private", isPrivate: true },
    ]);
  });

  it("wraps Slack HTTP 200 {ok:false}, AbortError timeouts, network failures, and decryption failures as sanitized TRPCErrors", async () => {
    const encrypted = encryptSlackCredentials(
      { authMode: "oauth", botToken: "xoxb-secret-token-value" },
      TEST_SECRET
    );
    const integration = {
      authMode: "oauth" as const,
      status: "active" as const,
      encryptedCredentials: encrypted,
    };

    // HTTP 200 { ok: false, error: "invalid_auth" }
    await assert.rejects(
      () =>
        listSlackOAuthChannelsWithDeps({
          integration,
          getEncryptionSecrets: () => [TEST_SECRET],
          fetchFn: async () =>
            new Response(JSON.stringify({ ok: false, error: "invalid_auth" }), {
              status: 200,
            }),
        }),
      (err: unknown) =>
        err instanceof TRPCError &&
        err.code === "BAD_GATEWAY" &&
        err.message.includes("invalid_auth")
    );

    // AbortError timeout
    await assert.rejects(
      () =>
        listSlackOAuthChannelsWithDeps({
          integration,
          getEncryptionSecrets: () => [TEST_SECRET],
          timeoutMs: 10,
          fetchFn: async () => {
            const abortErr = new Error("Aborted");
            abortErr.name = "AbortError";
            throw abortErr;
          },
        }),
      (err: unknown) =>
        err instanceof TRPCError &&
        err.code === "TIMEOUT" &&
        err.message.includes("timed out")
    );

    // Network failure
    await assert.rejects(
      () =>
        listSlackOAuthChannelsWithDeps({
          integration,
          getEncryptionSecrets: () => [TEST_SECRET],
          fetchFn: async () => {
            throw new Error("ECONNREFUSED https://hooks.slack.com/services/T1/B2/secret");
          },
        }),
      (err: unknown) =>
        err instanceof TRPCError &&
        err.code === "BAD_GATEWAY" &&
        !err.message.includes("secret")
    );

    // Corrupted ciphertext / key mismatch never leaks secret or raw ciphertext
    await assert.rejects(
      () =>
        listSlackOAuthChannelsWithDeps({
          integration: {
            ...integration,
            encryptedCredentials: "v1:AAAA:BBBB:corrupted_payload",
          },
          getEncryptionSecrets: () => [TEST_SECRET],
        }),
      (err: unknown) =>
        err instanceof TRPCError &&
        err.code === "INTERNAL_SERVER_ERROR" &&
        !err.message.includes(TEST_SECRET) &&
        !err.message.includes("corrupted_payload")
    );

    assert.throws(
      () => decryptSlackCredentials("v1:invalid:tag:data", TEST_SECRET),
      (err: unknown) =>
        err instanceof Error &&
        !err.message.includes(TEST_SECRET) &&
        !err.message.includes("Unsupported state")
    );
  });

  it("enforces dedicated SLACK_ENCRYPTION_KEY & SLACK_OAUTH_STATE_SECRET in production and supports key rotation", () => {
    const prevEnv = { ...process.env };
    try {
      resetSlackCryptoWarningsForTest();
      const env = process.env as Record<string, string | undefined>;
      env.NODE_ENV = "production";
      env.BETTER_AUTH_SECRET = "auth-only-secret";
      delete env.SLACK_ENCRYPTION_KEY;
      delete env.SLACK_CREDENTIALS_ENCRYPTION_KEY;
      delete env.SLACK_OAUTH_STATE_SECRET;

      assert.throws(() => getSlackEncryptionSecret());
      assert.throws(() => getSlackOAuthStateSecret());

      // Dev fallback works with explicit warning
      env.NODE_ENV = "development";
      const warnings: string[] = [];
      const origWarn = console.warn;
      console.warn = (...args: unknown[]) => {
        warnings.push(args.map(String).join(" "));
      };
      try {
        assert.strictEqual(getSlackEncryptionSecret(), "auth-only-secret");
        assert.strictEqual(getSlackOAuthStateSecret(), "auth-only-secret");
        assert.strictEqual(warnings.length, 2);
      } finally {
        console.warn = origWarn;
      }

      // Key rotation via SLACK_ENCRYPTION_KEY_PREVIOUS
      env.NODE_ENV = "production";
      env.SLACK_ENCRYPTION_KEY = "new-key-2027";
      env.SLACK_ENCRYPTION_KEY_PREVIOUS = "old-key-2026";
      env.SLACK_OAUTH_STATE_SECRET = "dedicated-oauth-state-secret";

      const oldCipher = encryptSlackCredentials(
        { authMode: "webhook", webhookUrl: VALID_WEBHOOK },
        "old-key-2026"
      );
      const secrets = getSlackEncryptionSecrets();
      assert.deepStrictEqual(secrets, ["new-key-2027", "old-key-2026"]);
      assert.deepStrictEqual(
        decryptSlackCredentialsWithKeys(oldCipher, secrets),
        { authMode: "webhook", webhookUrl: VALID_WEBHOOK }
      );
    } finally {
      process.env = prevEnv;
      resetSlackCryptoWarningsForTest();
    }
  });
});

describe("Revocation, auth.revoke, and maskedDestination reset (Findings #12, #13, #14)", () => {
  it("calls auth.revoke with redirect='error' and revokes locally even when auth.revoke fails", async () => {
    const encryptedOAuth = encryptSlackCredentials(
      { authMode: "oauth", botToken: "xoxb-oauth-revoke-me" },
      TEST_SECRET
    );

    const makeRow = (): SlackIntegrationRow => ({
      id: "int_oauth_1",
      userId: "user_1",
      authMode: "oauth",
      status: "active",
      teamId: "T1",
      teamName: "Acme",
      channelId: "C12345",
      channelName: "#general",
      maskedDestination: "#general (Acme)",
      encryptedCredentials: encryptedOAuth,
      enabledEvents: ["meeting.created"],
      revokedAt: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    // Case 1: auth.revoke succeeds
    let row = makeRow();
    let skippedPending = false;
    const revokeCalls: Array<{ url: string; auth?: string; redirect?: RequestRedirect }> = [];

    const revokedOk = await revokeSlackDestinationWithDeps(
      {
        findActiveIntegration: async () => row,
        markIntegrationRevoked: async (_id, _userId, now) => {
          row = {
            ...row,
            status: "revoked",
            revokedAt: now,
            enabledEvents: [],
            encryptedCredentials: "",
          };
          return row;
        },
        markPendingDeliveriesSkipped: async () => {
          skippedPending = true;
        },
        getEncryptionSecrets: () => [TEST_SECRET],
        fetchFn: async (url, init) => {
          revokeCalls.push({
            url,
            auth: (init?.headers as Record<string, string>)?.Authorization,
            redirect: init?.redirect,
          });
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        },
      },
      { id: "int_oauth_1", userId: "user_1" }
    );

    assert.strictEqual(revokedOk.status, "revoked");
    assert.strictEqual(revokedOk.encryptedCredentials, "");
    assert.strictEqual(skippedPending, true);
    assert.deepStrictEqual(revokeCalls, [
      {
        url: "https://slack.com/api/auth.revoke",
        auth: "Bearer xoxb-oauth-revoke-me",
        redirect: "error",
      },
    ]);

    // Case 2: auth.revoke network failure still clears local credentials & marks revoked
    row = makeRow();
    skippedPending = false;
    const origWarn = console.warn;
    console.warn = () => {};
    try {
      const revokedDespiteFailure = await revokeSlackDestinationWithDeps(
        {
          findActiveIntegration: async () => row,
          markIntegrationRevoked: async (_id, _userId, now) => {
            row = {
              ...row,
              status: "revoked",
              revokedAt: now,
              enabledEvents: [],
              encryptedCredentials: "",
            };
            return row;
          },
          markPendingDeliveriesSkipped: async () => {
            skippedPending = true;
          },
          getEncryptionSecrets: () => [TEST_SECRET],
          fetchFn: async () => {
            throw new Error("Slack unreachable");
          },
        },
        { id: "int_oauth_1", userId: "user_1" }
      );

      assert.strictEqual(revokedDespiteFailure.status, "revoked");
      assert.strictEqual(revokedDespiteFailure.encryptedCredentials, "");
      assert.strictEqual(skippedPending, true);
    } finally {
      console.warn = origWarn;
    }

    const directRevokeFail = await revokeSlackOAuthToken({
      botToken: "xoxb-123",
      fetchFn: async () =>
        new Response(JSON.stringify({ ok: false, error: "token_revoked" }), {
          status: 200,
        }),
    });
    assert.strictEqual(directRevokeFail.ok, false);
  });

  it("resets stale maskedDestination when channelName is cleared to null in updateDestination", () => {
    const updated = computeUpdatedDestinationFields(
      {
        authMode: "oauth",
        teamName: "Acme Corp",
        channelId: "C01234567",
        channelName: "#old-channel",
        maskedDestination: "#old-channel (Acme Corp)",
      },
      {
        enabledEvents: ["meeting.created"],
        channelId: null,
        channelName: null,
      }
    );

    assert.strictEqual(updated.channelId, null);
    assert.strictEqual(updated.channelName, null);
    assert.strictEqual(updated.maskedDestination, "Acme Corp (select channel)");
  });
});

describe("Slack UI banner messages, per-row retry tracking, and URL cleanup (Findings #17, #18, #19)", () => {
  it("includes invalid_request, server_error, and unknown fallback OAuth banner messages", () => {
    assert.strictEqual(OAUTH_BANNER_MESSAGES.invalid_request?.type, "error");
    assert.strictEqual(OAUTH_BANNER_MESSAGES.server_error?.type, "error");
    assert.strictEqual(OAUTH_BANNER_MESSAGES.connected?.type, "success");
    assert.strictEqual(OAUTH_BANNER_MESSAGES.invalid_state?.type, "error");
    assert.strictEqual(getOAuthBannerMessage("invalid_request")?.type, "error");
    assert.strictEqual(getOAuthBannerMessage("unexpected_code")?.type, "error");
    assert.strictEqual(getOAuthBannerMessage(undefined), null);
  });

  it("formats destination subtitle without repeating OAuth channel names", () => {
    assert.strictEqual(
      formatDestinationSubtitle({
        authMode: "oauth",
        channelName: "#general",
        maskedDestination: "#general (Acme)",
      }),
      "#general (Acme)"
    );
    assert.strictEqual(
      formatDestinationSubtitle({
        authMode: "oauth",
        channelName: null,
        maskedDestination: "Acme (select channel)",
      }),
      "Acme (select channel)"
    );
    assert.strictEqual(
      formatDestinationSubtitle({
        authMode: "webhook",
        channelName: "#ops",
        maskedDestination: "https://hooks.slack.com/services/.../9876",
      }),
      "#ops · https://hooks.slack.com/services/.../9876"
    );
  });

  it("tracks retry pending state per delivery ID without disabling sibling rows", () => {
    let retrying = new Set<string>();
    retrying = addRetryingDeliveryId(retrying, "del_1");

    assert.strictEqual(isDeliveryRetrying(retrying, "del_1"), true);
    assert.strictEqual(isDeliveryRetrying(retrying, "del_2"), false);

    retrying = removeRetryingDeliveryId(retrying, "del_1");
    assert.strictEqual(isDeliveryRetrying(retrying, "del_1"), false);
  });

  it("cleans up slack query parameter from URL while preserving other query parameters", () => {
    assert.strictEqual(
      buildCleanedSlackCallbackUrl("/settings", "?slack=connected"),
      "/settings"
    );
    assert.strictEqual(
      buildCleanedSlackCallbackUrl("/settings", "?tab=deliveries&slack=invalid_state&page=2"),
      "/settings?tab=deliveries&page=2"
    );
    assert.strictEqual(
      buildCleanedSlackCallbackUrl("/settings", "?tab=deliveries"),
      null
    );
  });

  it("guards OAuth banner lookup against inherited prototype keys and normalizes string[] search params", () => {
    assert.strictEqual(
      getOAuthBannerMessage("__proto__")?.text,
      "Slack authorization did not complete cleanly. Please try again."
    );
    assert.strictEqual(
      getOAuthBannerMessage("constructor")?.text,
      "Slack authorization did not complete cleanly. Please try again."
    );
    assert.strictEqual(
      getOAuthBannerMessage("toString")?.text,
      "Slack authorization did not complete cleanly. Please try again."
    );
    assert.strictEqual(
      normalizeSlackStatusParam(["connected", "invalid_state"]),
      "connected"
    );
    assert.strictEqual(
      getOAuthBannerMessage(["invalid_state", "connected"])?.text,
      OAUTH_BANNER_MESSAGES.invalid_state.text
    );
  });
});

describe("CodeRabbit Major & Minor regression hardening", () => {
  it("aborts delivery before outbound HTTP when destination is revoked concurrently during claim", async () => {
    const encrypted = encryptSlackCredentials(
      { authMode: "webhook", webhookUrl: VALID_WEBHOOK },
      TEST_SECRET
    );
    let dest: SlackDestinationRecord = {
      id: "int_race_revoke",
      userId: "user_1",
      authMode: "webhook",
      status: "active",
      channelId: null,
      channelName: "#ops",
      maskedDestination: "https://hooks.slack.com/services/.../9876",
      encryptedCredentials: encrypted,
      enabledEvents: ["meeting.created"],
    };
    let delivery: SlackDeliveryRecord | null = null;
    let sendCount = 0;

    const store: SlackDeliveryStore = {
      async getDestinationById() {
        return dest;
      },
      async claimDelivery(input) {
        // Simulate concurrent revocation completing just before claim returns
        dest = { ...dest, status: "revoked", encryptedCredentials: "" };
        delivery = {
          id: "del_rev_1",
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
        };
        return { claimed: true, deliveryId: "del_rev_1" };
      },
      async claimDeliveryForRetry() {
        return null;
      },
      async getDeliveryById() {
        return delivery;
      },
      async getDeliveryByDedupKey() {
        return delivery;
      },
      async markDeliverySent() {},
      async markDeliveryFailed() {},
      async markDeliverySkipped({ errorMessage }) {
        if (delivery) {
          delivery.status = "skipped";
          delivery.errorMessage = errorMessage;
        }
      },
    };

    const result = await dispatchSlackToDestination({
      store,
      destination: { ...dest },
      event: {
        eventType: "meeting.created",
        userId: "user_1",
        meetingId: "mtg_rev",
        meetingName: "Revocation Race",
      },
      encryptionSecret: TEST_SECRET,
      fetchFn: async () => {
        sendCount++;
        return new Response("ok", { status: 200 });
      },
    });

    assert.strictEqual(result.outcome, "revoked");
    assert.strictEqual(sendCount, 0);
    assert.strictEqual((delivery as SlackDeliveryRecord | null)?.status, "skipped");
  });

  it("skips Slack auth.revoke when another active OAuth destination shares the workspace token", async () => {
    const encryptedOAuth = encryptSlackCredentials(
      { authMode: "oauth", botToken: "xoxb-shared-workspace-token" },
      TEST_SECRET
    );
    let row: SlackIntegrationRow = {
      id: "int_oauth_shared_1",
      userId: "user_1",
      authMode: "oauth",
      status: "active",
      teamId: "T_SHARED",
      teamName: "Shared Corp",
      channelId: "C11111",
      channelName: "#general",
      maskedDestination: "#general (Shared Corp)",
      encryptedCredentials: encryptedOAuth,
      enabledEvents: ["meeting.created"],
      revokedAt: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    };

    let revokeCalls = 0;
    const revoked = await revokeSlackDestinationWithDeps(
      {
        findActiveIntegration: async () => row,
        markIntegrationRevoked: async (_id, _userId, now) => {
          row = { ...row, status: "revoked", revokedAt: now, encryptedCredentials: "" };
          return row;
        },
        markPendingDeliveriesSkipped: async () => {},
        hasOtherActiveOAuthToken: async () => true,
        getEncryptionSecrets: () => [TEST_SECRET],
        fetchFn: async () => {
          revokeCalls++;
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        },
      },
      { id: row.id, userId: row.userId }
    );

    assert.strictEqual(revoked.status, "revoked");
    assert.strictEqual(revokeCalls, 0);
  });

  it("delivers to healthy destinations even when an earlier destination fails with a retryable error", async () => {
    const enc1 = encryptSlackCredentials(
      { authMode: "webhook", webhookUrl: VALID_WEBHOOK },
      TEST_SECRET
    );
    const enc2 = encryptSlackCredentials(
      {
        authMode: "webhook",
        webhookUrl:
          "https://hooks.slack.com/services/T00000001/B00000003/HealthyToken1234",
      },
      TEST_SECRET
    );
    const dest1: SlackDestinationRecord = {
      id: "dest_fail",
      userId: "user_1",
      authMode: "webhook",
      status: "active",
      channelId: null,
      channelName: "#fail",
      maskedDestination: "https://hooks.slack.com/services/.../9876",
      encryptedCredentials: enc1,
      enabledEvents: ["meeting.created"],
    };
    const dest2: SlackDestinationRecord = {
      id: "dest_ok",
      userId: "user_1",
      authMode: "webhook",
      status: "active",
      channelId: null,
      channelName: "#ok",
      maskedDestination: "https://hooks.slack.com/services/.../1234",
      encryptedCredentials: enc2,
      enabledEvents: ["meeting.created"],
    };

    const deliveries = new Map<string, SlackDeliveryRecord>();
    let seq = 0;
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("HealthyToken1234")) {
        return new Response("ok", { status: 200 });
      }
      return new Response("unavailable", { status: 503 });
    }) as typeof fetch;

    try {
      const store: SlackDeliveryStore = {
        async getDestinationById(id) {
          return id === dest1.id ? dest1 : id === dest2.id ? dest2 : null;
        },
        async claimDelivery(input) {
          const id = `del_${++seq}`;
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
        async claimDeliveryForRetry() {
          return null;
        },
        async getDeliveryById() {
          return null;
        },
        async getDeliveryByDedupKey() {
          return null;
        },
        async markDeliverySent({ deliveryId, attemptCount, httpStatus, now }) {
          const row = deliveries.get(deliveryId);
          if (row) {
            row.status = "sent";
            row.attemptCount = attemptCount;
            row.httpStatus = httpStatus;
            row.sentAt = now;
          }
        },
        async markDeliveryFailed({
          deliveryId,
          attemptCount,
          httpStatus,
          errorMessage,
          now,
        }) {
          const row = deliveries.get(deliveryId);
          if (row) {
            row.status = "failed";
            row.attemptCount = attemptCount;
            row.httpStatus = httpStatus;
            row.errorMessage = errorMessage;
            row.lastAttemptAt = now;
          }
        },
        async markDeliverySkipped() {},
      };

      const run = await runSlackDispatchDestinations({
        destinationIds: [dest1.id, dest2.id],
        eventRef: {
          eventType: "meeting.created",
          userId: "user_1",
          meetingId: "mtg_parallel",
        },
        attempt: 0,
        step: {
          async run(_id, fn) {
            return fn();
          },
        },
        store,
        encryptionSecrets: [TEST_SECRET],
        hydrateEvent: async () => ({
          eventType: "meeting.created",
          userId: "user_1",
          meetingId: "mtg_parallel",
          meetingName: "Parallel Dispatch",
        }),
      });

      assert.strictEqual(run.retryableFailures.length, 1);
      assert.deepStrictEqual(run.results, [
        { integrationId: "dest_fail", outcome: "retryable_error" },
        { integrationId: "dest_ok", outcome: "sent" },
      ]);
      const statuses = [...deliveries.values()].map((d) => ({
        integrationId: d.integrationId,
        status: d.status,
      }));
      assert.deepStrictEqual(statuses, [
        { integrationId: "dest_fail", status: "failed" },
        { integrationId: "dest_ok", status: "sent" },
      ]);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("persists enqueue failures as retryable delivery rows and recovers abandoned processing leases", async () => {
    const encrypted = encryptSlackCredentials(
      { authMode: "webhook", webhookUrl: VALID_WEBHOOK },
      TEST_SECRET
    );
    const dest: SlackDestinationRecord = {
      id: "dest_rec",
      userId: "user_1",
      authMode: "webhook",
      status: "active",
      channelId: null,
      channelName: "#alerts",
      maskedDestination: "https://hooks.slack.com/services/.../9876",
      encryptedCredentials: encrypted,
      enabledEvents: ["meeting.created"],
    };
    const rows = new Map<string, SlackDeliveryRecord>();
    let seq = 0;

    const store: SlackDeliveryStore = {
      async getDestinationById(id) {
        return id === dest.id ? dest : null;
      },
      async claimDelivery(input) {
        const id = `del_dur_${++seq}`;
        rows.set(id, {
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
          lastAttemptAt: new Date("2027-01-01T00:00:00.000Z"),
          sentAt: null,
          createdAt: new Date("2027-01-01T00:00:00.000Z"),
          updatedAt: new Date("2027-01-01T00:00:00.000Z"),
        });
        return { claimed: true, deliveryId: id };
      },
      async claimDeliveryForSend({ deliveryId, userId, now, staleBefore }) {
        const row = rows.get(deliveryId);
        if (!row || row.userId !== userId) return { outcome: "not_found" };
        const stale =
          row.status === "processing" &&
          (!row.lastAttemptAt ||
            row.lastAttemptAt.getTime() <= staleBefore.getTime());
        if (row.status !== "pending" && !stale) {
          return { outcome: "conflict" };
        }
        row.status = "processing";
        row.lastAttemptAt = now;
        return { outcome: "claimed", delivery: { ...row }, destination: dest };
      },
      async claimDeliveryForRetry({ deliveryId, userId, now, staleBefore }) {
        const row = rows.get(deliveryId);
        if (!row || row.userId !== userId) return null;
        const stale =
          staleBefore &&
          row.status === "processing" &&
          (!row.lastAttemptAt ||
            row.lastAttemptAt.getTime() <= staleBefore.getTime());
        if (row.status !== "failed" && !stale) return null;
        row.status = "processing";
        row.lastAttemptAt = now;
        return { ...row };
      },
      async getDeliveryById(id, userId) {
        const r = rows.get(id);
        return r && r.userId === userId ? r : null;
      },
      async getDeliveryByDedupKey() {
        return null;
      },
      async markDeliverySent({ deliveryId, attemptCount, httpStatus, now }) {
        const r = rows.get(deliveryId)!;
        r.status = "sent";
        r.attemptCount = attemptCount;
        r.httpStatus = httpStatus;
        r.sentAt = now;
      },
      async markDeliveryFailed({
        deliveryId,
        attemptCount,
        httpStatus,
        errorMessage,
        now,
      }) {
        const r = rows.get(deliveryId)!;
        r.status = "failed";
        r.attemptCount = attemptCount;
        r.httpStatus = httpStatus;
        r.errorMessage = errorMessage;
        r.lastAttemptAt = now;
        r.updatedAt = now;
      },
      async markDeliverySkipped() {},
      async markEnqueueFailed(ids, msg, now) {
        for (const id of ids) {
          const r = rows.get(id);
          if (r && r.status === "pending") {
            r.status = "failed";
            r.errorMessage = msg;
            r.updatedAt = now;
          }
        }
      },
      async findStaleRecoverableDeliveries({
        processingStaleBefore,
        pendingStaleBefore,
      }) {
        return [...rows.values()]
          .filter(
            (r) =>
              (r.status === "processing" &&
                (r.lastAttemptAt?.getTime() ?? 0) <=
                  processingStaleBefore.getTime()) ||
              (r.status === "failed" &&
                r.attemptCount === 0 &&
                (r.updatedAt?.getTime() ?? 0) <= pendingStaleBefore.getTime())
          )
          .map((r) => ({ ...r }));
      },
      async reclaimStaleDelivery({ deliveryId, expectedStatus, now }) {
        const r = rows.get(deliveryId);
        if (!r || r.status !== expectedStatus) return "skipped";
        r.status = "pending";
        r.attemptCount += 1;
        r.updatedAt = now;
        return "reclaimed";
      },
    };

    const loggedErrors: unknown[] = [];
    const enqResult = await emitSlackLifecycleNotificationDurableWith(
      {
        store,
        findSubscribedDestinations: async () => [dest],
        hydrateEvent: async () => ({
          eventType: "meeting.created",
          userId: "user_1",
          meetingId: "mtg_enq_fail",
          meetingName: "Enqueue Fail Test",
        }),
        enqueueDeliveryEvents: async () => {
          throw new Error("Inngest offline");
        },
        now: () => new Date("2027-01-01T00:00:00.000Z"),
        onError: (err) => loggedErrors.push(err),
      },
      {
        eventType: "meeting.created",
        userId: "user_1",
        meetingId: "mtg_enq_fail",
      }
    );

    assert.strictEqual(enqResult.enqueued, false);
    assert.strictEqual(enqResult.failedDeliveryIds.length, 1);
    assert.strictEqual(loggedErrors.length, 1);
    const failedRow = rows.get(enqResult.failedDeliveryIds[0])!;
    assert.strictEqual(failedRow.status, "failed");
    assert.strictEqual(failedRow.attemptCount, 0);

    // Recover enqueue-failed row after stale window
    const recoveredIds: string[] = [];
    const rec1 = await recoverStaleSlackDeliveries({
      store,
      enqueueDeliveryEvents: async (items) => {
        recoveredIds.push(...items.map((i) => i.deliveryId));
      },
      now: () => new Date("2027-01-01T00:05:00.000Z"),
    });
    assert.strictEqual(rec1.recoveredEnqueueFailed, 1);
    assert.deepStrictEqual(recoveredIds, [failedRow.id]);

    // Simulate active worker holding processing lease -> concurrent send gets conflict
    failedRow.status = "processing";
    failedRow.lastAttemptAt = new Date("2027-01-01T00:05:30.000Z");
    const activeConflict = await dispatchSlackDeliveryById({
      store,
      deliveryId: failedRow.id,
      userId: "user_1",
      encryptionSecret: TEST_SECRET,
      now: new Date("2027-01-01T00:05:45.000Z"),
      fetchFn: async () => new Response("ok", { status: 200 }),
    });
    assert.strictEqual(activeConflict.outcome, "conflict");

    // Once lease expires (> 60s), stale processing row can be reclaimed & delivered
    const sentAfterLeaseExpiry = await dispatchSlackDeliveryById({
      store,
      deliveryId: failedRow.id,
      userId: "user_1",
      encryptionSecret: TEST_SECRET,
      now: new Date("2027-01-01T00:07:00.000Z"),
      fetchFn: async () => new Response("ok", { status: 200 }),
    });
    assert.strictEqual(sentAfterLeaseExpiry.outcome, "sent");
    assert.strictEqual(failedRow.status, "sent");

    // Exhausted abandoned processing lease transitions to failed without re-enqueueing
    const exhaustedRow: SlackDeliveryRecord = {
      ...failedRow,
      id: "del_exhausted",
      status: "processing",
      attemptCount: 3,
      lastAttemptAt: new Date("2027-01-01T00:00:00.000Z"),
    };
    rows.set(exhaustedRow.id, exhaustedRow);
    store.reclaimStaleDelivery = async ({
      deliveryId,
      expectedStatus,
      maxAttempts,
      now,
    }) => {
      const r = rows.get(deliveryId);
      if (!r || r.status !== expectedStatus) return "skipped";
      const next = r.attemptCount + 1;
      r.attemptCount = next;
      r.updatedAt = now;
      if (next >= maxAttempts) {
        r.status = "failed";
        return "exhausted";
      }
      r.status = "pending";
      return "reclaimed";
    };
    const rec2 = await recoverStaleSlackDeliveries({
      store,
      enqueueDeliveryEvents: async () => {
        throw new Error("Should not enqueue exhausted row");
      },
      now: () => new Date("2027-01-01T00:05:00.000Z"),
      maxAttempts: 4,
    });
    assert.strictEqual(rec2.exhaustedProcessing, 1);
    assert.strictEqual(exhaustedRow.status, "failed");

    // If Slack accepts retry (HTTP 200) but markDeliverySent throws, status is NOT overwritten to failed
    let statusOverwrittenToFailed = false;
    const origWarnErr = console.error;
    console.error = () => {};
    try {
      const retryRes = await retrySlackDeliveryById({
        store: {
          ...store,
          async claimDeliveryForRetry({ deliveryId }) {
            const r = rows.get(deliveryId);
            if (!r) return null;
            r.status = "processing";
            return { ...r };
          },
          async markDeliverySent() {
            throw new Error("DB transient write error");
          },
          async markDeliveryFailed() {
            statusOverwrittenToFailed = true;
          },
        },
        deliveryId: exhaustedRow.id,
        userId: "user_1",
        encryptionSecret: TEST_SECRET,
        fetchFn: async () => new Response("ok", { status: 200 }),
      });
      assert.strictEqual(retryRes.outcome, "sent");
      assert.strictEqual(statusOverwrittenToFailed, false);
    } finally {
      console.error = origWarnErr;
    }
  });

  it("strips long (>320 chars) and unclosed fenced code blocks before truncation and bounds escaped section length", () => {
    const longFencedSummary = [
      "Key decisions approved.",
      "```transcript",
      "SPEAKER_1: " + "confidential transcript line ".repeat(25),
      "```",
    ].join("\n");

    const unclosedFencedSummary = [
      "Follow-up alignment completed.",
      "```transcript",
      "SPEAKER_2: secret unclosed transcript block",
    ].join("\n");

    for (const summary of [longFencedSummary, unclosedFencedSummary]) {
      const event = {
        eventType: "meeting.completed" as const,
        userId: "user_1",
        meetingId: "mtg_fence",
        meetingName: "R&D <Review>",
        summaryPreview: summary,
      };
      const firstPayload = buildSlackNotificationPayload(event, {
        appUrl: "https://app.integra.test",
      });
      const storedContext = sanitizeEventContext(event);
      const retryPayload = buildSlackNotificationPayload(
        {
          eventType: "meeting.completed",
          userId: "user_1",
          meetingId: "mtg_fence",
          meetingName: String(storedContext.meetingName),
          summaryPreview: storedContext.summaryPreview as string | null,
        },
        { appUrl: "https://app.integra.test" }
      );

      const firstJson = JSON.stringify(firstPayload);
      const retryJson = JSON.stringify(retryPayload);
      assert.strictEqual(firstJson.includes("SPEAKER_1"), false);
      assert.strictEqual(retryJson.includes("SPEAKER_1"), false);
      assert.strictEqual(firstJson.includes("SPEAKER_2"), false);
      assert.strictEqual(retryJson.includes("SPEAKER_2"), false);
      assert.strictEqual(retryJson.includes("&amp;amp;"), false);
    }

    // Worst-case escaping with 5 x 140-char '&' task titles stays <= 3000 chars without broken entities
    const maxEscapedPayload = buildSlackNotificationPayload(
      {
        eventType: "meeting.follow_up_tasks_generated",
        userId: "user_1",
        meetingId: "mtg_bound",
        meetingName: "&".repeat(120),
        followUpTaskCount: 5,
        followUpTasks: Array.from({ length: 5 }, () => ({
          title: "&".repeat(140),
          priority: "high" as const,
        })),
      },
      { appUrl: "https://app.integra.test" }
    );
    const section = maxEscapedPayload.blocks.find((b) => b.type === "section");
    assert.ok(section && section.type === "section");
    assert.ok(section.text.text.length <= MAX_SECTION_MRKDWN_CHARS);
    assert.doesNotMatch(section.text.text, /&(?:a|am|l|g)?$/);
  });

  it("keeps AbortController timeout active while reading Slack API response body", async () => {
    await assert.rejects(
      () =>
        fetchSlackOAuthChannels({
          botToken: "xoxb-slow-body",
          timeoutMs: 25,
          fetchFn: async (_url, init) =>
            ({
              ok: true,
              status: 200,
              json: () =>
                new Promise((_resolve, reject) => {
                  init?.signal?.addEventListener("abort", () => {
                    const err = new Error("Body read aborted");
                    err.name = "AbortError";
                    reject(err);
                  });
                }),
            }) as unknown as Response,
        }),
      (err: unknown) =>
        err instanceof Error &&
        "isTimeout" in err &&
        (err as { isTimeout: boolean }).isTimeout === true
    );
  });
});
