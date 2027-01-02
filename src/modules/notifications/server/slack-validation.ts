import {
  SLACK_NOTIFICATION_EVENTS,
  type SlackNotificationEventType,
} from "../types";

const ALLOWED_SLACK_WEBHOOK_HOSTS = new Set([
  "hooks.slack.com",
  "hooks.slack-gov.com",
]);

const SLACK_WEBHOOK_PATH_REGEX =
  /^\/services\/([A-Za-z0-9_-]{4,64})\/([A-Za-z0-9_-]{4,64})\/([A-Za-z0-9_-]{8,128})$/;

const SLACK_CHANNEL_ID_REGEX = /^[CGD][A-Z0-9]{4,32}$/;

const SLACK_EVENT_SET = new Set<string>(SLACK_NOTIFICATION_EVENTS);

export type SlackWebhookUrlValidationResult =
  | { ok: true; url: string }
  | { ok: false; error: string };

/**
 * Validates that a user-supplied Slack Incoming Webhook URL strictly targets
 * Slack's HTTPS webhook endpoint without embedded credentials, custom ports,
 * query strings, or SSRF-prone hosts.
 */
export function validateSlackWebhookUrl(
  rawUrl: string
): SlackWebhookUrlValidationResult {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    return { ok: false, error: "Slack webhook URL is required." };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, error: "Enter a valid Slack webhook URL." };
  }

  if (parsed.protocol !== "https:") {
    return { ok: false, error: "Slack webhook URL must use HTTPS." };
  }

  if (parsed.username || parsed.password) {
    return {
      ok: false,
      error: "Slack webhook URL must not include embedded credentials.",
    };
  }

  if (parsed.port && parsed.port !== "443") {
    return {
      ok: false,
      error: "Slack webhook URL must use the default HTTPS port.",
    };
  }

  const host = parsed.hostname.toLowerCase();
  if (!ALLOWED_SLACK_WEBHOOK_HOSTS.has(host)) {
    return {
      ok: false,
      error:
        "Slack webhook URL host must be hooks.slack.com or hooks.slack-gov.com.",
    };
  }

  if (parsed.search || parsed.hash) {
    return {
      ok: false,
      error: "Slack webhook URL must not include query parameters or fragments.",
    };
  }

  if (!SLACK_WEBHOOK_PATH_REGEX.test(parsed.pathname)) {
    return {
      ok: false,
      error:
        "Slack webhook URL path must match /services/<workspace>/<channel>/<token>.",
    };
  }

  return {
    ok: true,
    url: `https://${host}${parsed.pathname}`,
  };
}

/**
 * Produces a non-secret display label for a validated Slack webhook URL.
 */
export function maskSlackWebhookUrl(rawUrl: string): string {
  const validated = validateSlackWebhookUrl(rawUrl);
  if (!validated.ok) {
    return "https://hooks.slack.com/services/...";
  }

  const parsed = new URL(validated.url);
  const parts = parsed.pathname.split("/").filter(Boolean);
  const token = parts[3] ?? "";
  const suffix = token.length >= 4 ? token.slice(-4) : "****";
  return `https://${parsed.hostname}/services/.../${suffix}`;
}

export function validateSlackChannelId(channelId: string): boolean {
  return SLACK_CHANNEL_ID_REGEX.test(channelId.trim());
}

/**
 * Formats the non-secret destination label for a Slack OAuth integration.
 * When `channelName` is cleared to `null`, resets to `<team> (select channel)`
 * so no stale channel label remains.
 */
export function formatOAuthMaskedDestination(
  channelName: string | null | undefined,
  teamName: string | null | undefined
): string {
  const safeTeam = teamName?.trim() || "Slack Workspace";
  const trimmedChannel = channelName?.trim();
  if (!trimmedChannel) {
    return `${safeTeam} (select channel)`;
  }
  const normalizedChannel = trimmedChannel.startsWith("#")
    ? trimmedChannel
    : `#${trimmedChannel}`;
  return `${normalizedChannel} (${safeTeam})`;
}

/**
 * Deduplicates and orders selected notification event types canonically.
 */
export function normalizeEnabledEvents(
  events: readonly string[]
): SlackNotificationEventType[] {
  const selected = new Set<string>();
  for (const event of events) {
    if (SLACK_EVENT_SET.has(event)) {
      selected.add(event);
    }
  }
  return SLACK_NOTIFICATION_EVENTS.filter((event) => selected.has(event));
}

/**
 * Builds a safe, validated application URL for a meeting detail page, or null
 * when no valid origin or meeting ID is available.
 */
export function buildSafeMeetingUrl(
  meetingId: string,
  appUrl?: string | null
): string | null {
  const trimmedId = meetingId.trim();
  if (!trimmedId) return null;

  const candidateOrigin = (
    appUrl ??
    process.env.NEXT_PUBLIC_APP_URL ??
    process.env.BETTER_AUTH_URL ??
    ""
  ).trim();

  if (!candidateOrigin) return null;

  let parsed: URL;
  try {
    parsed = new URL(candidateOrigin);
  } catch {
    return null;
  }

  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    return null;
  }

  if (parsed.username || parsed.password) {
    return null;
  }

  const origin = parsed.origin.replace(/\/+$/, "");
  return `${origin}/meetings/${encodeURIComponent(trimmedId)}`;
}
