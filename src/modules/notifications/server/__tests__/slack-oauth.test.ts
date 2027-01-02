import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { signSlackOAuthState } from "../slack-crypto";
import {
  buildSettingsRedirectUrl,
  getConfiguredAppOrigin,
  getOAuthRedirectUri,
  handleSlackOAuthCallbackWithDeps,
  startSlackOAuthWithDeps,
  type SlackOAuthUpsertInput,
} from "../slack-oauth";

const STATE_SECRET = "oauth-state-test-secret-32-chars-min";
const ENC_SECRET = "oauth-enc-test-secret-32-chars-minimum";

function createOAuthMemoryHarness() {
  const states = new Map<
    string,
    { userId: string; expiresAt: Date; usedAt: Date | null }
  >();
  const activeOAuth = new Map<string, SlackOAuthUpsertInput>();
  const exchangeCalls: Array<{
    code: string;
    redirectUri: string;
  }> = [];

  const commonDeps = {
    getClientId: () => "slack_client_123",
    getClientSecret: () => "slack_secret_456",
    getAppOrigin: () => "https://app.integra.test",
    getRedirectUri: () => "https://app.integra.test/api/integrations/slack/callback",
    getStateSecret: () => STATE_SECRET,
    getEncryptionSecret: () => ENC_SECRET,
  };

  const startDeps = {
    ...commonDeps,
    saveState: async ({
      userId,
      nonce,
      expiresAt,
    }: {
      userId: string;
      nonce: string;
      expiresAt: Date;
    }) => {
      states.set(nonce, { userId, expiresAt, usedAt: null });
    },
  };

  const callbackDeps = {
    ...commonDeps,
    consumeState: async ({
      nonce,
      userId,
      now,
    }: {
      nonce: string;
      userId: string;
      now: Date;
    }) => {
      const record = states.get(nonce);
      if (
        !record ||
        record.userId !== userId ||
        record.usedAt !== null ||
        record.expiresAt.getTime() <= now.getTime()
      ) {
        return false;
      }
      record.usedAt = now;
      return true;
    },
    exchangeCode: async ({
      code,
      redirectUri,
    }: {
      clientId: string;
      clientSecret: string;
      code: string;
      redirectUri: string;
    }) => {
      exchangeCalls.push({ code, redirectUri });
      return {
        accessToken: `xoxb-token-for-${code}`,
        teamId: "T_ACME",
        teamName: "Acme Corp",
        channelId: "C01234567",
        channelName: "#alerts",
      };
    },
    upsertOAuthIntegration: async (input: SlackOAuthUpsertInput) => {
      const uniqueKey = `${input.userId}::${input.teamId}::${input.channelId}`;
      activeOAuth.set(uniqueKey, input);
    },
  };

  return { states, activeOAuth, exchangeCalls, startDeps, callbackDeps };
}

describe("Canonical OAuth origin and redirect URI helpers", () => {
  it("uses only configured NEXT_PUBLIC_APP_URL / BETTER_AUTH_URL and rejects unsafe values", () => {
    assert.strictEqual(
      getConfiguredAppOrigin({
        NEXT_PUBLIC_APP_URL: "https://app.integra.test/some/path",
        BETTER_AUTH_URL: "https://other.example",
      }),
      "https://app.integra.test"
    );
    assert.strictEqual(
      getOAuthRedirectUri({
        BETTER_AUTH_URL: "http://localhost:3000/",
      }),
      "http://localhost:3000/api/integrations/slack/callback"
    );
    assert.strictEqual(
      getConfiguredAppOrigin({
        NEXT_PUBLIC_APP_URL: "https://user:pass@evil.example",
      }),
      null
    );
    assert.strictEqual(
      getConfiguredAppOrigin({
        NEXT_PUBLIC_APP_URL: "javascript:alert(1)",
      }),
      null
    );
    assert.strictEqual(
      buildSettingsRedirectUrl("connected", "https://app.integra.test"),
      "https://app.integra.test/settings?slack=connected"
    );
    assert.strictEqual(
      buildSettingsRedirectUrl("invalid_state", null),
      "/settings?slack=invalid_state"
    );
  });
});

describe("Slack OAuth start and callback state/cookie/replay/uniqueness protection", () => {
  it("starts OAuth with canonical redirect_uri, saves nonce, and returns HttpOnly cookie nonce", async () => {
    const harness = createOAuthMemoryHarness();
    const start = await startSlackOAuthWithDeps(
      {
        ...harness.startDeps,
        nowMs: () => 1_700_000_000_000,
        generateNonce: () => "nonce_fixed_01",
      },
      "user_1"
    );

    assert.strictEqual(start.ok, true);
    if (!start.ok) return;

    const authUrl = new URL(start.authorizeUrl);
    assert.strictEqual(
      authUrl.searchParams.get("redirect_uri"),
      "https://app.integra.test/api/integrations/slack/callback"
    );
    assert.strictEqual(start.cookieNonce, "nonce_fixed_01");
    assert.strictEqual(start.secureCookie, true);
    assert.ok(harness.states.has("nonce_fixed_01"));
  });

  it("rejects state replay, concurrent callback race, expired/tampered/cookie-mismatched state, and missing params", async () => {
    const harness = createOAuthMemoryHarness();
    const now = 1_700_000_000_000;

    const start = await startSlackOAuthWithDeps(
      {
        ...harness.startDeps,
        nowMs: () => now,
        generateNonce: () => "nonce_race_1",
      },
      "user_1"
    );
    assert.strictEqual(start.ok, true);
    if (!start.ok) return;

    const stateToken = new URL(start.authorizeUrl).searchParams.get("state")!;

    // Cookie mismatch is rejected before consuming state and preserves the newer flow's cookie
    const badCookie = await handleSlackOAuthCallbackWithDeps(
      { ...harness.callbackDeps, nowMs: () => now + 1_000 },
      {
        userId: "user_1",
        code: "code_1",
        state: stateToken,
        cookieNonce: "wrong_cookie_nonce",
      }
    );
    assert.strictEqual(badCookie.status, "invalid_state");
    assert.strictEqual(badCookie.clearCookie, false);
    assert.strictEqual(harness.exchangeCalls.length, 0);

    // Same-flow invalid/cancelled request clears only its matching cookie
    const sameFlowCancelled = await handleSlackOAuthCallbackWithDeps(
      { ...harness.callbackDeps, nowMs: () => now + 1_000 },
      {
        userId: "user_1",
        oauthError: "access_denied",
        state: stateToken,
        cookieNonce: "nonce_race_1",
      }
    );
    assert.strictEqual(sameFlowCancelled.status, "cancelled");
    assert.strictEqual(sameFlowCancelled.clearCookie, true);

    // Wrong user is rejected
    const wrongUser = await handleSlackOAuthCallbackWithDeps(
      { ...harness.callbackDeps, nowMs: () => now + 1_000 },
      {
        userId: "user_2",
        code: "code_1",
        state: stateToken,
        cookieNonce: "nonce_race_1",
      }
    );
    assert.strictEqual(wrongUser.status, "invalid_state");
    assert.strictEqual(harness.exchangeCalls.length, 0);

    // Concurrent callback race: only one succeeds, second gets invalid_state
    const [r1, r2] = await Promise.all([
      handleSlackOAuthCallbackWithDeps(
        { ...harness.callbackDeps, nowMs: () => now + 2_000 },
        {
          userId: "user_1",
          code: "code_1",
          state: stateToken,
          cookieNonce: "nonce_race_1",
        }
      ),
      handleSlackOAuthCallbackWithDeps(
        { ...harness.callbackDeps, nowMs: () => now + 2_000 },
        {
          userId: "user_1",
          code: "code_1",
          state: stateToken,
          cookieNonce: "nonce_race_1",
        }
      ),
    ]);

    const statuses = [r1.status, r2.status].sort();
    assert.deepStrictEqual(statuses, ["connected", "invalid_state"]);
    assert.strictEqual(harness.exchangeCalls.length, 1);
    assert.strictEqual(
      harness.exchangeCalls[0].redirectUri,
      "https://app.integra.test/api/integrations/slack/callback"
    );

    // Replay after completion fails
    const replay = await handleSlackOAuthCallbackWithDeps(
      { ...harness.callbackDeps, nowMs: () => now + 3_000 },
      {
        userId: "user_1",
        code: "code_1",
        state: stateToken,
        cookieNonce: "nonce_race_1",
      }
    );
    assert.strictEqual(replay.status, "invalid_state");
    assert.strictEqual(harness.exchangeCalls.length, 1);

    // Expired state fails
    const expiredState = signSlackOAuthState(
      {
        userId: "user_1",
        nonce: "nonce_exp",
        issuedAt: now,
        expiresAt: now + 10_000,
      },
      STATE_SECRET
    );
    await harness.startDeps.saveState({
      userId: "user_1",
      nonce: "nonce_exp",
      expiresAt: new Date(now + 10_000),
    });
    const expired = await handleSlackOAuthCallbackWithDeps(
      { ...harness.callbackDeps, nowMs: () => now + 10_001 },
      {
        userId: "user_1",
        code: "code_2",
        state: expiredState,
        cookieNonce: "nonce_exp",
      }
    );
    assert.strictEqual(expired.status, "invalid_state");

    // Missing code/state returns invalid_request; error returns cancelled
    const missing = await handleSlackOAuthCallbackWithDeps(
      harness.callbackDeps,
      { userId: "user_1", code: "", state: "" }
    );
    assert.strictEqual(missing.status, "invalid_request");

    const cancelled = await handleSlackOAuthCallbackWithDeps(
      harness.callbackDeps,
      { userId: "user_1", oauthError: "access_denied" }
    );
    assert.strictEqual(cancelled.status, "cancelled");
  });

  it("reconnecting the same (userId, teamId, channelId) upserts cleanly without duplicate active rows", async () => {
    const harness = createOAuthMemoryHarness();
    const now = 1_700_000_000_000;

    for (const [idx, nonce] of ["n1", "n2"].entries()) {
      const start = await startSlackOAuthWithDeps(
        {
          ...harness.startDeps,
          nowMs: () => now + idx * 1000,
          generateNonce: () => nonce,
        },
        "user_1"
      );
      assert.strictEqual(start.ok, true);
      if (!start.ok) return;

      const state = new URL(start.authorizeUrl).searchParams.get("state")!;
      const cb = await handleSlackOAuthCallbackWithDeps(
        { ...harness.callbackDeps, nowMs: () => now + idx * 1000 + 500 },
        {
          userId: "user_1",
          code: `code_${idx}`,
          state,
          cookieNonce: nonce,
        }
      );
      assert.strictEqual(cb.status, "connected");
    }

    assert.strictEqual(harness.activeOAuth.size, 1);
  });
});
