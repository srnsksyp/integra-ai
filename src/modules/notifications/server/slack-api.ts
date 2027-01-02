import { sanitizeErrorForLog } from "./slack-payload";
import { validateSlackChannelId } from "./slack-validation";

export type FetchLike = (
  input: string,
  init?: RequestInit
) => Promise<Response>;

const SLACK_CONVERSATIONS_LIST_URL = "https://slack.com/api/conversations.list";
const SLACK_OAUTH_ACCESS_URL = "https://slack.com/api/oauth.v2.access";
const SLACK_AUTH_REVOKE_URL = "https://slack.com/api/auth.revoke";

export const DEFAULT_SLACK_API_TIMEOUT_MS = 10_000;
export const DEFAULT_SLACK_CHANNEL_MAX_PAGES = 10;

export class SlackApiError extends Error {
  readonly isTimeout: boolean;
  readonly httpStatus: number | null;
  readonly slackErrorCode: string | null;

  constructor(
    message: string,
    options?: {
      isTimeout?: boolean;
      httpStatus?: number | null;
      slackErrorCode?: string | null;
    }
  ) {
    super(sanitizeErrorForLog(message));
    this.name = "SlackApiError";
    this.isTimeout = Boolean(options?.isTimeout);
    this.httpStatus = options?.httpStatus ?? null;
    this.slackErrorCode = options?.slackErrorCode ?? null;
  }
}

export interface SlackChannelItem {
  id: string;
  name: string;
  isPrivate: boolean;
}

export interface SlackOAuthTokenResult {
  accessToken: string;
  teamId: string | null;
  teamName: string | null;
  channelId: string | null;
  channelName: string | null;
}

function isAbortError(error: unknown): boolean {
  return (
    (error instanceof Error && error.name === "AbortError") ||
    (typeof error === "object" &&
      error !== null &&
      "name" in error &&
      (error as { name?: unknown }).name === "AbortError")
  );
}

async function fetchJsonWithTimeout<T>(
  url: string,
  init: RequestInit,
  options?: { fetchFn?: FetchLike; timeoutMs?: number }
): Promise<{ status: number; ok: boolean; data: T | null }> {
  const fetchFn = options?.fetchFn ?? fetch;
  const timeoutMs = options?.timeoutMs ?? DEFAULT_SLACK_API_TIMEOUT_MS;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const response = await fetchFn(url, {
      ...init,
      redirect: "error",
      signal: controller.signal,
    });
    // Keep the timeout timer active while reading/parsing the response body so
    // a stalled body stream cannot hang past the configured timeout.
    let data: T | null = null;
    try {
      data = (await response.json()) as T;
    } catch (parseError) {
      if (isAbortError(parseError) || controller.signal.aborted) {
        throw parseError;
      }
      data = null;
    }
    return { status: response.status, ok: response.ok, data };
  } catch (error) {
    if (isAbortError(error)) {
      throw new SlackApiError("Slack API request timed out.", {
        isTimeout: true,
      });
    }
    throw new SlackApiError(
      sanitizeErrorForLog(error) || "Unable to reach Slack API."
    );
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Fetches OAuth workspace channels from Slack `conversations.list` with
 * bounded cursor pagination, timeout enforcement, and `redirect: "error"`.
 */
export async function fetchSlackOAuthChannels(options: {
  botToken: string;
  fetchFn?: FetchLike;
  timeoutMs?: number;
  maxPages?: number;
}): Promise<SlackChannelItem[]> {
  const maxPages = Math.max(
    1,
    Math.trunc(options.maxPages ?? DEFAULT_SLACK_CHANNEL_MAX_PAGES)
  );
  const channels: SlackChannelItem[] = [];
  const seenIds = new Set<string>();
  const seenCursors = new Set<string>();
  let cursor = "";

  for (let page = 0; page < maxPages; page++) {
    const url = new URL(SLACK_CONVERSATIONS_LIST_URL);
    url.searchParams.set("types", "public_channel,private_channel");
    url.searchParams.set("exclude_archived", "true");
    url.searchParams.set("limit", "200");
    if (cursor) {
      url.searchParams.set("cursor", cursor);
    }

    const response = await fetchJsonWithTimeout<{
      ok?: boolean;
      error?: string;
      channels?: Array<{ id?: string; name?: string; is_private?: boolean }>;
      response_metadata?: { next_cursor?: string };
    }>(
      url.toString(),
      {
        method: "GET",
        headers: {
          Authorization: `Bearer ${options.botToken}`,
        },
      },
      {
        fetchFn: options.fetchFn,
        timeoutMs: options.timeoutMs,
      }
    );

    const data = response.data;

    if (!response.ok || !data?.ok || !Array.isArray(data.channels)) {
      const slackCode = data?.error ? String(data.error) : null;
      throw new SlackApiError(
        slackCode
          ? `Slack API error: ${slackCode}`
          : `Unable to fetch Slack channels (HTTP ${response.status}).`,
        {
          httpStatus: response.status,
          slackErrorCode: slackCode,
        }
      );
    }

    for (const ch of data.channels) {
      if (
        typeof ch.id === "string" &&
        validateSlackChannelId(ch.id) &&
        typeof ch.name === "string" &&
        !seenIds.has(ch.id)
      ) {
        seenIds.add(ch.id);
        channels.push({
          id: ch.id,
          name: `#${ch.name}`,
          isPrivate: Boolean(ch.is_private),
        });
      }
    }

    const nextCursor =
      typeof data.response_metadata?.next_cursor === "string"
        ? data.response_metadata.next_cursor.trim()
        : "";
    if (!nextCursor || seenCursors.has(nextCursor)) {
      break;
    }
    seenCursors.add(nextCursor);
    cursor = nextCursor;
  }

  return channels;
}

/**
 * Exchanges an OAuth authorization code for a Slack bot token using the
 * canonical configured `redirect_uri`, timeout protection, and `redirect: "error"`.
 */
export async function exchangeSlackOAuthCode(options: {
  clientId: string;
  clientSecret: string;
  code: string;
  redirectUri: string;
  fetchFn?: FetchLike;
  timeoutMs?: number;
}): Promise<SlackOAuthTokenResult> {
  const response = await fetchJsonWithTimeout<{
    ok?: boolean;
    error?: string;
    access_token?: string;
    team?: { id?: string; name?: string };
    incoming_webhook?: { channel_id?: string; channel?: string };
  }>(
    SLACK_OAUTH_ACCESS_URL,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({
        client_id: options.clientId,
        client_secret: options.clientSecret,
        code: options.code,
        redirect_uri: options.redirectUri,
      }),
    },
    {
      fetchFn: options.fetchFn,
      timeoutMs: options.timeoutMs,
    }
  );

  const data = response.data;

  if (!response.ok || !data?.ok || !data.access_token) {
    const slackCode = data?.error ? String(data.error) : null;
    throw new SlackApiError(
      slackCode
        ? `Slack OAuth exchange failed: ${slackCode}`
        : `Slack OAuth exchange failed (HTTP ${response.status}).`,
      {
        httpStatus: response.status,
        slackErrorCode: slackCode,
      }
    );
  }

  const channelId =
    data.incoming_webhook?.channel_id &&
    validateSlackChannelId(data.incoming_webhook.channel_id)
      ? data.incoming_webhook.channel_id
      : null;

  return {
    accessToken: data.access_token,
    teamId: data.team?.id?.trim() || null,
    teamName: data.team?.name?.trim() || null,
    channelId,
    channelName: data.incoming_webhook?.channel?.trim() || null,
  };
}

/**
 * Best-effort, timeout-bounded Slack OAuth token revocation via `auth.revoke`.
 * Never throws so local credential deletion still completes when Slack is
 * unreachable or the token was already revoked remotely.
 */
export async function revokeSlackOAuthToken(options: {
  botToken: string;
  fetchFn?: FetchLike;
  timeoutMs?: number;
}): Promise<{ ok: boolean; errorMessage: string | null }> {
  try {
    const response = await fetchJsonWithTimeout<{
      ok?: boolean;
      error?: string;
    }>(
      SLACK_AUTH_REVOKE_URL,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${options.botToken}`,
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams(),
      },
      {
        fetchFn: options.fetchFn,
        timeoutMs: options.timeoutMs ?? 5_000,
      }
    );

    const data = response.data;

    if (response.ok && data?.ok === true) {
      return { ok: true, errorMessage: null };
    }

    return {
      ok: false,
      errorMessage: sanitizeErrorForLog(
        data?.error ?? `Slack auth.revoke returned HTTP ${response.status}.`
      ),
    };
  } catch (error) {
    return {
      ok: false,
      errorMessage: sanitizeErrorForLog(error),
    };
  }
}
