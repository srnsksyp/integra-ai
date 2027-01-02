import { randomBytes, timingSafeEqual } from "node:crypto";

import {
  exchangeSlackOAuthCode,
  type FetchLike,
  type SlackOAuthTokenResult,
} from "./slack-api";
import {
  encryptSlackCredentials,
  getSlackEncryptionSecret,
  getSlackOAuthStateSecret,
  signSlackOAuthState,
  verifySlackOAuthState,
} from "./slack-crypto";
import { formatOAuthMaskedDestination } from "./slack-validation";

export const SLACK_OAUTH_COOKIE_NAME = "slack_oauth_nonce";
export const SLACK_OAUTH_STATE_TTL_MS = 10 * 60 * 1000;
export const SLACK_OAUTH_COOKIE_MAX_AGE_SECONDS = 600;
export const SLACK_OAUTH_COOKIE_PATH = "/api/integrations/slack";

/**
 * Returns the canonical configured application origin (`NEXT_PUBLIC_APP_URL` or
 * `BETTER_AUTH_URL`). Never trusts request URLs, `Host`, or `X-Forwarded-Host`.
 */
export function getConfiguredAppOrigin(
  env: Record<string, string | undefined> = process.env
): string | null {
  const base = (env.NEXT_PUBLIC_APP_URL ?? env.BETTER_AUTH_URL ?? "")
    .trim()
    .replace(/\/+$/, "");
  if (!base) return null;

  try {
    const parsed = new URL(base);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      return null;
    }
    if (parsed.username || parsed.password) {
      return null;
    }
    return parsed.origin;
  } catch {
    return null;
  }
}

/**
 * Canonical configured OAuth redirect URI shared identically between OAuth
 * start (`authorize`), token exchange (`oauth.v2.access`), and callbacks.
 */
export function getOAuthRedirectUri(
  env: Record<string, string | undefined> = process.env
): string | null {
  const origin = getConfiguredAppOrigin(env);
  if (!origin) return null;
  return `${origin}/api/integrations/slack/callback`;
}

export function buildSettingsRedirectUrl(
  status: string,
  appOrigin: string | null
): string {
  const path = `/settings?slack=${encodeURIComponent(status)}`;
  return appOrigin ? `${appOrigin}${path}` : path;
}

export function buildSignInRedirectUrl(appOrigin: string | null): string {
  return appOrigin ? `${appOrigin}/sign-in` : "/sign-in";
}

export function isSecureSlackCookie(
  redirectUri: string | null,
  nodeEnv: string | undefined = process.env.NODE_ENV
): boolean {
  return nodeEnv === "production" || Boolean(redirectUri?.startsWith("https://"));
}

export function constantTimeEqualStrings(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) {
    return false;
  }
  return timingSafeEqual(bufA, bufB);
}

export interface SlackOAuthStartDeps {
  getClientId: () => string | null;
  getClientSecret: () => string | null;
  getAppOrigin: () => string | null;
  getRedirectUri: () => string | null;
  getStateSecret: () => string;
  saveState: (input: {
    userId: string;
    nonce: string;
    expiresAt: Date;
  }) => Promise<void>;
  nowMs?: () => number;
  generateNonce?: () => string;
  isProduction?: boolean;
}

export type SlackOAuthStartResult =
  | {
      ok: true;
      authorizeUrl: string;
      cookieNonce: string;
      cookieMaxAgeSeconds: number;
      secureCookie: boolean;
    }
  | {
      ok: false;
      status: "not_configured" | "server_error";
      redirectTo: string;
    };

export async function startSlackOAuthWithDeps(
  deps: SlackOAuthStartDeps,
  userId: string
): Promise<SlackOAuthStartResult> {
  const appOrigin = deps.getAppOrigin();
  const redirectUri = deps.getRedirectUri();
  const clientId = deps.getClientId();
  const clientSecret = deps.getClientSecret();

  if (!clientId || !clientSecret || !redirectUri) {
    return {
      ok: false,
      status: "not_configured",
      redirectTo: buildSettingsRedirectUrl("not_configured", appOrigin),
    };
  }

  let stateSecret: string;
  try {
    stateSecret = deps.getStateSecret();
  } catch {
    return {
      ok: false,
      status: "server_error",
      redirectTo: buildSettingsRedirectUrl("server_error", appOrigin),
    };
  }

  const now = (deps.nowMs ?? Date.now)();
  const expiresAtMs = now + SLACK_OAUTH_STATE_TTL_MS;
  const nonce = (deps.generateNonce ?? (() => randomBytes(16).toString("hex")))();

  try {
    await deps.saveState({
      userId,
      nonce,
      expiresAt: new Date(expiresAtMs),
    });
  } catch {
    return {
      ok: false,
      status: "server_error",
      redirectTo: buildSettingsRedirectUrl("server_error", appOrigin),
    };
  }

  const state = signSlackOAuthState(
    {
      userId,
      nonce,
      issuedAt: now,
      expiresAt: expiresAtMs,
    },
    stateSecret
  );

  const authorizeUrl = new URL("https://slack.com/oauth/v2/authorize");
  authorizeUrl.searchParams.set("client_id", clientId);
  authorizeUrl.searchParams.set(
    "scope",
    "chat:write,channels:read,groups:read"
  );
  authorizeUrl.searchParams.set("redirect_uri", redirectUri);
  authorizeUrl.searchParams.set("state", state);

  return {
    ok: true,
    authorizeUrl: authorizeUrl.toString(),
    cookieNonce: nonce,
    cookieMaxAgeSeconds: SLACK_OAUTH_COOKIE_MAX_AGE_SECONDS,
    secureCookie: isSecureSlackCookie(
      redirectUri,
      deps.isProduction ? "production" : process.env.NODE_ENV
    ),
  };
}

export interface SlackOAuthUpsertInput {
  userId: string;
  teamId: string | null;
  teamName: string;
  channelId: string | null;
  channelName: string | null;
  maskedDestination: string;
  encryptedCredentials: string;
}

export interface SlackOAuthCallbackDeps {
  getClientId: () => string | null;
  getClientSecret: () => string | null;
  getAppOrigin: () => string | null;
  getRedirectUri: () => string | null;
  getStateSecret: () => string;
  getEncryptionSecret: () => string;
  consumeState: (input: {
    nonce: string;
    userId: string;
    now: Date;
  }) => Promise<boolean>;
  exchangeCode: (input: {
    clientId: string;
    clientSecret: string;
    code: string;
    redirectUri: string;
  }) => Promise<SlackOAuthTokenResult>;
  upsertOAuthIntegration: (input: SlackOAuthUpsertInput) => Promise<void>;
  nowMs?: () => number;
}

export interface SlackOAuthCallbackResult {
  ok: boolean;
  status:
    | "connected"
    | "cancelled"
    | "invalid_request"
    | "invalid_state"
    | "not_configured"
    | "oauth_failed"
    | "server_error";
  redirectTo: string;
  clearCookie: boolean;
}

function shouldClearNonceCookie(options: {
  state?: string | null;
  cookieNonce?: string | null;
  stateSecret?: string;
  userId: string;
}): boolean {
  const cookieNonce = options.cookieNonce?.trim() || "";
  const state = options.state?.trim() || "";
  if (!cookieNonce || !state || !options.stateSecret) {
    return false;
  }

  // Verify signature without failing on TTL so an expired callback from the
  // same OAuth attempt clears its own cookie while an older/mismatched tab
  // never clobbers a newer OAuth flow's active cookie.
  const verified = verifySlackOAuthState(state, options.stateSecret, 0);
  if (!verified.ok || verified.payload.userId !== options.userId) {
    return false;
  }
  return constantTimeEqualStrings(cookieNonce, verified.payload.nonce);
}

export async function handleSlackOAuthCallbackWithDeps(
  deps: SlackOAuthCallbackDeps,
  params: {
    userId: string;
    oauthError?: string | null;
    code?: string | null;
    state?: string | null;
    cookieNonce?: string | null;
  }
): Promise<SlackOAuthCallbackResult> {
  const appOrigin = deps.getAppOrigin();

  let stateSecret: string | undefined;
  try {
    stateSecret = deps.getStateSecret();
  } catch {
    stateSecret = undefined;
  }

  const ownsCookie = shouldClearNonceCookie({
    state: params.state,
    cookieNonce: params.cookieNonce,
    stateSecret,
    userId: params.userId,
  });

  if (params.oauthError) {
    return {
      ok: false,
      status: "cancelled",
      redirectTo: buildSettingsRedirectUrl("cancelled", appOrigin),
      clearCookie: ownsCookie,
    };
  }

  const code = params.code?.trim();
  const state = params.state?.trim();
  if (!code || !state) {
    return {
      ok: false,
      status: "invalid_request",
      redirectTo: buildSettingsRedirectUrl("invalid_request", appOrigin),
      clearCookie: ownsCookie,
    };
  }

  if (!stateSecret) {
    return {
      ok: false,
      status: "server_error",
      redirectTo: buildSettingsRedirectUrl("server_error", appOrigin),
      clearCookie: false,
    };
  }

  const nowMs = (deps.nowMs ?? Date.now)();
  const stateCheck = verifySlackOAuthState(state, stateSecret, nowMs);
  const cookieNonce = params.cookieNonce?.trim() || "";

  if (
    !stateCheck.ok ||
    stateCheck.payload.userId !== params.userId ||
    !cookieNonce ||
    !constantTimeEqualStrings(cookieNonce, stateCheck.payload.nonce)
  ) {
    return {
      ok: false,
      status: "invalid_state",
      redirectTo: buildSettingsRedirectUrl("invalid_state", appOrigin),
      clearCookie: ownsCookie,
    };
  }

  let consumed = false;
  try {
    consumed = await deps.consumeState({
      nonce: stateCheck.payload.nonce,
      userId: params.userId,
      now: new Date(nowMs),
    });
  } catch {
    return {
      ok: false,
      status: "server_error",
      redirectTo: buildSettingsRedirectUrl("server_error", appOrigin),
      clearCookie: ownsCookie,
    };
  }

  if (!consumed) {
    return {
      ok: false,
      status: "invalid_state",
      redirectTo: buildSettingsRedirectUrl("invalid_state", appOrigin),
      clearCookie: ownsCookie,
    };
  }

  const clientId = deps.getClientId();
  const clientSecret = deps.getClientSecret();
  const redirectUri = deps.getRedirectUri();
  if (!clientId || !clientSecret || !redirectUri) {
    return {
      ok: false,
      status: "not_configured",
      redirectTo: buildSettingsRedirectUrl("not_configured", appOrigin),
      clearCookie: ownsCookie,
    };
  }

  let encryptionSecret: string;
  try {
    encryptionSecret = deps.getEncryptionSecret();
  } catch {
    return {
      ok: false,
      status: "server_error",
      redirectTo: buildSettingsRedirectUrl("server_error", appOrigin),
      clearCookie: ownsCookie,
    };
  }

  let tokenData: SlackOAuthTokenResult;
  try {
    tokenData = await deps.exchangeCode({
      clientId,
      clientSecret,
      code,
      redirectUri,
    });
  } catch {
    return {
      ok: false,
      status: "oauth_failed",
      redirectTo: buildSettingsRedirectUrl("oauth_failed", appOrigin),
      clearCookie: ownsCookie,
    };
  }

  const teamName = tokenData.teamName || "Slack Workspace";
  const maskedDestination = formatOAuthMaskedDestination(
    tokenData.channelName,
    teamName
  );
  const encryptedCredentials = encryptSlackCredentials(
    { authMode: "oauth", botToken: tokenData.accessToken },
    encryptionSecret
  );

  try {
    await deps.upsertOAuthIntegration({
      userId: params.userId,
      teamId: tokenData.teamId,
      teamName,
      channelId: tokenData.channelId,
      channelName: tokenData.channelName,
      maskedDestination,
      encryptedCredentials,
    });
  } catch {
    return {
      ok: false,
      status: "server_error",
      redirectTo: buildSettingsRedirectUrl("server_error", appOrigin),
      clearCookie: ownsCookie,
    };
  }

  return {
    ok: true,
    status: "connected",
    redirectTo: buildSettingsRedirectUrl("connected", appOrigin),
    clearCookie: ownsCookie,
  };
}

export function createDefaultOAuthEnvDeps(fetchFn?: FetchLike) {
  return {
    getClientId: () => process.env.SLACK_CLIENT_ID?.trim() || null,
    getClientSecret: () => process.env.SLACK_CLIENT_SECRET?.trim() || null,
    getAppOrigin: () => getConfiguredAppOrigin(),
    getRedirectUri: () => getOAuthRedirectUri(),
    getStateSecret: () => getSlackOAuthStateSecret(),
    getEncryptionSecret: () => getSlackEncryptionSecret(),
    exchangeCode: (input: {
      clientId: string;
      clientSecret: string;
      code: string;
      redirectUri: string;
    }) => exchangeSlackOAuthCode({ ...input, fetchFn }),
  };
}
