import { createHash } from "node:crypto";

import type {
  SlackDispatchEventInput,
  SlackFollowUpTaskSummary,
  SlackInngestEventData,
  SlackNotificationEventType,
} from "../types";
import {
  decryptSlackCredentialsWithKeys,
  type SlackStoredCredentials,
} from "./slack-crypto";
import {
  buildSlackNotificationPayload,
  sanitizeErrorForLog,
  sanitizeEventContext,
} from "./slack-payload";
import {
  validateSlackChannelId,
  validateSlackWebhookUrl,
} from "./slack-validation";

export type SlackAuthMode = "webhook" | "oauth";
export type SlackIntegrationStatus = "active" | "revoked";
export type SlackDeliveryStatus =
  | "pending"
  | "processing"
  | "sent"
  | "failed"
  | "skipped";

export interface SlackDestinationRecord {
  id: string;
  userId: string;
  authMode: SlackAuthMode;
  status: SlackIntegrationStatus;
  channelId: string | null;
  channelName: string | null;
  maskedDestination: string;
  encryptedCredentials: string;
  enabledEvents: string[];
}

export interface SlackDeliveryRecord {
  id: string;
  integrationId: string;
  userId: string;
  meetingId: string | null;
  eventType: string;
  dedupKey: string;
  status: SlackDeliveryStatus;
  attemptCount: number;
  httpStatus: number | null;
  errorMessage: string | null;
  eventContext: Record<string, unknown> | null;
  payloadPreview: Record<string, unknown> | null;
  lastAttemptAt: Date | null;
  sentAt: Date | null;
  createdAt?: Date | null;
  updatedAt?: Date | null;
}

export const DEFAULT_SLACK_PROCESSING_LEASE_MS = 60_000;
export const DEFAULT_SLACK_PENDING_STALE_MS = 60_000;
export const MAX_SLACK_RECOVERY_ATTEMPTS = 4;

export interface SlackDeliveryStore {
  getDestinationById(integrationId: string): Promise<SlackDestinationRecord | null>;
  claimDelivery(input: {
    integrationId: string;
    userId: string;
    meetingId: string;
    eventType: SlackNotificationEventType;
    dedupKey: string;
    eventContext: Record<string, unknown>;
    payloadPreview: Record<string, unknown>;
  }): Promise<
    | { claimed: true; deliveryId: string }
    | { claimed: false; reason?: "duplicate" | "revoked" | "not_subscribed" }
  >;
  claimDeliveryForSend?(input: {
    deliveryId: string;
    userId: string;
    now: Date;
    staleBefore: Date;
  }): Promise<
    | {
        outcome: "claimed";
        delivery: SlackDeliveryRecord;
        destination: SlackDestinationRecord;
      }
    | { outcome: "revoked" | "conflict" | "duplicate" | "not_found" }
  >;
  claimDeliveryForRetry(input: {
    deliveryId: string;
    userId: string;
    now: Date;
    staleBefore?: Date;
  }): Promise<SlackDeliveryRecord | null>;
  getDeliveryById(
    deliveryId: string,
    userId: string
  ): Promise<SlackDeliveryRecord | null>;
  getDeliveryByDedupKey(
    integrationId: string,
    dedupKey: string
  ): Promise<SlackDeliveryRecord | null>;
  markDeliverySent(input: {
    deliveryId: string;
    attemptCount: number;
    httpStatus: number;
    now: Date;
  }): Promise<void>;
  markDeliveryFailed(input: {
    deliveryId: string;
    attemptCount: number;
    httpStatus: number | null;
    errorMessage: string;
    now: Date;
  }): Promise<void>;
  markDeliverySkipped(input: {
    deliveryId: string;
    errorMessage: string;
    now: Date;
  }): Promise<void>;
  markEnqueueFailed?(
    deliveryIds: readonly string[],
    errorMessage: string,
    now: Date
  ): Promise<void>;
  findStaleRecoverableDeliveries?(input: {
    processingStaleBefore: Date;
    pendingStaleBefore: Date;
    limit?: number;
  }): Promise<SlackDeliveryRecord[]>;
  reclaimStaleDelivery?(input: {
    deliveryId: string;
    expectedAttemptCount: number;
    expectedStatus: SlackDeliveryStatus;
    processingStaleBefore: Date;
    pendingStaleBefore: Date;
    maxAttempts: number;
    now: Date;
  }): Promise<"reclaimed" | "exhausted" | "skipped">;
}

export type FetchLike = (
  input: string,
  init?: RequestInit
) => Promise<Response>;

const SLACK_CHAT_POST_MESSAGE_URL = "https://slack.com/api/chat.postMessage";
const DEFAULT_SEND_TIMEOUT_MS = 10_000;
const NON_RETRYABLE_SLACK_ERRORS = new Set([
  "invalid_auth",
  "token_revoked",
  "account_inactive",
  "channel_not_found",
  "not_in_channel",
  "is_archived",
  "missing_scope",
  "invalid_arguments",
  "no_text",
]);

/**
 * Generates a deterministic deduplication key for a lifecycle event on a
 * specific Slack destination so duplicate triggers never spam channels.
 */
export function buildLifecycleDedupKey(
  integrationId: string,
  eventType: SlackNotificationEventType,
  meetingId: string,
  lifecycleKey?: string | null
): string {
  const normalizedSuffix = lifecycleKey?.trim() || "default";
  return createHash("sha256")
    .update(
      `${integrationId}:${eventType}:${meetingId.trim()}:${normalizedSuffix}`,
      "utf8"
    )
    .digest("hex");
}

function isRetryableHttpStatus(status: number): boolean {
  return status === 429 || status >= 500;
}

export interface SendSlackResult {
  ok: boolean;
  retryable: boolean;
  skipped?: boolean;
  httpStatus: number | null;
  errorMessage: string | null;
}

/**
 * Sends a pre-built, redacted payload to a Slack destination using either an
 * incoming webhook URL or an OAuth bot token. Enforces `redirect: "error"`
 * and bounded request timeouts.
 */
export async function sendSlackMessage(options: {
  destination: SlackDestinationRecord;
  credentials: SlackStoredCredentials;
  payload: ReturnType<typeof buildSlackNotificationPayload>;
  fetchFn?: FetchLike;
  timeoutMs?: number;
}): Promise<SendSlackResult> {
  const { destination, credentials, payload } = options;
  if (destination.status !== "active") {
    return {
      ok: false,
      retryable: false,
      skipped: true,
      httpStatus: null,
      errorMessage: "Slack integration has been revoked.",
    };
  }

  const fetchFn = options.fetchFn ?? fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_SEND_TIMEOUT_MS;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    if (destination.authMode === "webhook") {
      if (credentials.authMode !== "webhook") {
        return {
          ok: false,
          retryable: false,
          httpStatus: null,
          errorMessage: "Mismatched Slack webhook credentials.",
        };
      }
      const urlCheck = validateSlackWebhookUrl(credentials.webhookUrl);
      if (!urlCheck.ok) {
        return {
          ok: false,
          retryable: false,
          httpStatus: null,
          errorMessage: urlCheck.error,
        };
      }

      const response = await fetchFn(urlCheck.url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          text: payload.text,
          blocks: payload.blocks,
        }),
        redirect: "error",
        signal: controller.signal,
      });

      if (response.ok) {
        return {
          ok: true,
          retryable: false,
          httpStatus: response.status,
          errorMessage: null,
        };
      }

      const bodyText = sanitizeErrorForLog(await response.text().catch(() => ""));
      return {
        ok: false,
        retryable: isRetryableHttpStatus(response.status),
        httpStatus: response.status,
        errorMessage:
          bodyText || `Slack webhook returned HTTP ${response.status}.`,
      };
    }

    // OAuth mode via chat.postMessage
    if (credentials.authMode !== "oauth") {
      return {
        ok: false,
        retryable: false,
        httpStatus: null,
        errorMessage: "Mismatched Slack OAuth credentials.",
      };
    }
    if (!destination.channelId || !validateSlackChannelId(destination.channelId)) {
      return {
        ok: false,
        retryable: false,
        httpStatus: null,
        errorMessage: "No valid Slack channel is selected for this integration.",
      };
    }

    const response = await fetchFn(SLACK_CHAT_POST_MESSAGE_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        Authorization: `Bearer ${credentials.botToken}`,
      },
      body: JSON.stringify({
        channel: destination.channelId,
        text: payload.text,
        blocks: payload.blocks,
      }),
      redirect: "error",
      signal: controller.signal,
    });

    const data = (await response.json().catch(() => null)) as {
      ok?: boolean;
      error?: string;
    } | null;

    if (response.ok && data?.ok === true) {
      return {
        ok: true,
        retryable: false,
        httpStatus: response.status,
        errorMessage: null,
      };
    }

    const slackError = data?.error ? String(data.error) : "";
    const retryable =
      isRetryableHttpStatus(response.status) ||
      (slackError !== "" && !NON_RETRYABLE_SLACK_ERRORS.has(slackError));

    return {
      ok: false,
      retryable,
      httpStatus: response.status,
      errorMessage: sanitizeErrorForLog(
        slackError || `Slack API returned HTTP ${response.status}.`
      ),
    };
  } catch (error) {
    return {
      ok: false,
      retryable: true,
      httpStatus: null,
      errorMessage: sanitizeErrorForLog(error),
    };
  } finally {
    clearTimeout(timer);
  }
}

export interface DispatchOutcome {
  outcome:
    | "sent"
    | "failed"
    | "duplicate"
    | "conflict"
    | "revoked"
    | "not_subscribed"
    | "unauthorized";
  retryable: boolean;
  deliveryId?: string;
  httpStatus?: number | null;
  errorMessage?: string | null;
}

/**
 * Dispatches one lifecycle event to a single Slack destination while enforcing
 * workspace ownership, active status (revocation), opt-in event configuration,
 * deduplication, credential decryption, and audit logging.
 */
export async function dispatchSlackToDestination(options: {
  store: SlackDeliveryStore;
  destination: SlackDestinationRecord;
  event: SlackDispatchEventInput;
  encryptionSecret: string | readonly string[];
  fetchFn?: FetchLike;
  appUrl?: string | null;
  now?: Date;
  allowRetryOnExistingFailure?: boolean;
}): Promise<DispatchOutcome> {
  const { store, destination, event, encryptionSecret } = options;
  const now = options.now ?? new Date();

  if (destination.userId !== event.userId) {
    return { outcome: "unauthorized", retryable: false };
  }

  if (destination.status !== "active") {
    return { outcome: "revoked", retryable: false };
  }

  if (!destination.enabledEvents.includes(event.eventType)) {
    return { outcome: "not_subscribed", retryable: false };
  }

  const dedupKey = buildLifecycleDedupKey(
    destination.id,
    event.eventType,
    event.meetingId,
    event.lifecycleKey
  );

  const payload = buildSlackNotificationPayload(event, {
    appUrl: options.appUrl,
    channelId: destination.channelId,
  });

  const claimResult = await store.claimDelivery({
    integrationId: destination.id,
    userId: event.userId,
    meetingId: event.meetingId,
    eventType: event.eventType,
    dedupKey,
    eventContext: sanitizeEventContext(event),
    payloadPreview: payload.sanitizedPreview as unknown as Record<
      string,
      unknown
    >,
  });

  if (!claimResult.claimed) {
    if (claimResult.reason === "revoked") {
      return { outcome: "revoked", retryable: false };
    }
    if (claimResult.reason === "not_subscribed") {
      return { outcome: "not_subscribed", retryable: false };
    }
    if (options.allowRetryOnExistingFailure) {
      const existing = await store.getDeliveryByDedupKey(
        destination.id,
        dedupKey
      );
      if (existing && existing.status === "failed") {
        return retrySlackDeliveryById({
          store,
          deliveryId: existing.id,
          userId: event.userId,
          encryptionSecret,
          fetchFn: options.fetchFn,
          appUrl: options.appUrl,
          now,
        });
      }
      if (existing && existing.status === "processing") {
        return {
          outcome: "conflict",
          retryable: false,
          deliveryId: existing.id,
        };
      }
    }
    return { outcome: "duplicate", retryable: false };
  }

  // Re-verify destination status before decrypting/sending so a revocation that
  // completed concurrently with delivery creation aborts before any HTTP call.
  const freshDestination = await store.getDestinationById(destination.id);
  if (
    !freshDestination ||
    freshDestination.userId !== event.userId ||
    freshDestination.status !== "active"
  ) {
    await store.markDeliverySkipped({
      deliveryId: claimResult.deliveryId,
      errorMessage: "Slack integration revoked before delivery.",
      now,
    });
    return {
      outcome: "revoked",
      retryable: false,
      deliveryId: claimResult.deliveryId,
    };
  }

  let credentials: SlackStoredCredentials;
  try {
    credentials = decryptSlackCredentialsWithKeys(
      freshDestination.encryptedCredentials,
      encryptionSecret
    );
  } catch (error) {
    const errorMessage = sanitizeErrorForLog(error);
    await store.markDeliveryFailed({
      deliveryId: claimResult.deliveryId,
      attemptCount: 1,
      httpStatus: null,
      errorMessage,
      now,
    });
    return {
      outcome: "failed",
      retryable: false,
      deliveryId: claimResult.deliveryId,
      httpStatus: null,
      errorMessage,
    };
  }

  const result = await sendSlackMessage({
    destination: freshDestination,
    credentials,
    payload,
    fetchFn: options.fetchFn,
  });

  if (result.ok) {
    try {
      await store.markDeliverySent({
        deliveryId: claimResult.deliveryId,
        attemptCount: 1,
        httpStatus: result.httpStatus ?? 200,
        now,
      });
    } catch (persistError) {
      console.error("Slack message sent but failed to persist sent status", {
        deliveryId: claimResult.deliveryId,
        error: sanitizeErrorForLog(persistError),
      });
    }
    return {
      outcome: "sent",
      retryable: false,
      deliveryId: claimResult.deliveryId,
      httpStatus: result.httpStatus,
    };
  }

  await store.markDeliveryFailed({
    deliveryId: claimResult.deliveryId,
    attemptCount: 1,
    httpStatus: result.httpStatus,
    errorMessage: result.errorMessage ?? "Slack delivery failed.",
    now,
  });

  return {
    outcome: "failed",
    retryable: result.retryable,
    deliveryId: claimResult.deliveryId,
    httpStatus: result.httpStatus,
    errorMessage: result.errorMessage,
  };
}

/**
 * Executes a single pre-claimed delivery row by ID using an atomic
 * send lease (`status = 'pending'` or expired `'processing'` lease -> `'processing'`)
 * coordinated with integration revocation.
 */
export async function dispatchSlackDeliveryById(options: {
  store: SlackDeliveryStore;
  deliveryId: string;
  userId: string;
  encryptionSecret: string | readonly string[];
  fetchFn?: FetchLike;
  appUrl?: string | null;
  now?: Date;
  leaseMs?: number;
}): Promise<DispatchOutcome> {
  const { store, deliveryId, userId, encryptionSecret } = options;
  const now = options.now ?? new Date();
  const staleBefore = new Date(
    now.getTime() - (options.leaseMs ?? DEFAULT_SLACK_PROCESSING_LEASE_MS)
  );

  if (!store.claimDeliveryForSend) {
    return retrySlackDeliveryById(options);
  }

  const claim = await store.claimDeliveryForSend({
    deliveryId,
    userId,
    now,
    staleBefore,
  });

  if (claim.outcome !== "claimed") {
    if (claim.outcome === "not_found") {
      return { outcome: "unauthorized", retryable: false };
    }
    return {
      outcome: claim.outcome,
      retryable: false,
      deliveryId,
    };
  }

  const { delivery, destination } = claim;
  const nextAttempt = delivery.attemptCount + 1;
  let slackAccepted = false;

  try {
    // Defense-in-depth re-check immediately prior to credential decryption and
    // outbound HTTP send. Note: once an HTTPS request is already in flight on
    // the wire, concurrent revocation cannot cancel packets already sent.
    const latestDestination = await store.getDestinationById(
      destination.id
    );
    if (
      !latestDestination ||
      latestDestination.userId !== userId ||
      latestDestination.status !== "active"
    ) {
      await store.markDeliverySkipped({
        deliveryId: delivery.id,
        errorMessage: "Slack integration revoked before delivery.",
        now,
      });
      return {
        outcome: "revoked",
        retryable: false,
        deliveryId: delivery.id,
      };
    }

    const eventInput = rebuildEventFromDelivery(delivery);
    const payload = buildSlackNotificationPayload(eventInput, {
      appUrl: options.appUrl,
      channelId: latestDestination.channelId,
    });

    let credentials: SlackStoredCredentials;
    try {
      credentials = decryptSlackCredentialsWithKeys(
        latestDestination.encryptedCredentials,
        encryptionSecret
      );
    } catch (error) {
      const errorMessage = sanitizeErrorForLog(error);
      await store.markDeliveryFailed({
        deliveryId: delivery.id,
        attemptCount: nextAttempt,
        httpStatus: null,
        errorMessage,
        now,
      });
      return {
        outcome: "failed",
        retryable: false,
        deliveryId: delivery.id,
        httpStatus: null,
        errorMessage,
      };
    }

    const result = await sendSlackMessage({
      destination: latestDestination,
      credentials,
      payload,
      fetchFn: options.fetchFn,
    });

    if (result.ok) {
      slackAccepted = true;
      await store.markDeliverySent({
        deliveryId: delivery.id,
        attemptCount: nextAttempt,
        httpStatus: result.httpStatus ?? 200,
        now,
      });
      return {
        outcome: "sent",
        retryable: false,
        deliveryId: delivery.id,
        httpStatus: result.httpStatus,
      };
    }

    await store.markDeliveryFailed({
      deliveryId: delivery.id,
      attemptCount: nextAttempt,
      httpStatus: result.httpStatus,
      errorMessage: result.errorMessage ?? "Slack delivery failed.",
      now,
    });

    return {
      outcome: "failed",
      retryable: result.retryable,
      deliveryId: delivery.id,
      httpStatus: result.httpStatus,
      errorMessage: result.errorMessage,
    };
  } catch (error) {
    if (slackAccepted) {
      console.error("Slack message sent but failed to persist sent status", {
        deliveryId: delivery.id,
        error: sanitizeErrorForLog(error),
      });
      return {
        outcome: "sent",
        retryable: false,
        deliveryId: delivery.id,
        httpStatus: 200,
      };
    }
    const errorMessage = sanitizeErrorForLog(error);
    await store.markDeliveryFailed({
      deliveryId: delivery.id,
      attemptCount: nextAttempt,
      httpStatus: null,
      errorMessage,
      now,
    });
    return {
      outcome: "failed",
      retryable: false,
      deliveryId: delivery.id,
      httpStatus: null,
      errorMessage,
    };
  }
}

/**
 * Retries a previously failed delivery (or reclaims an abandoned `processing`
 * lease) for the owning user using an atomic conditional claim, guaranteeing
 * concurrent manual or automatic retries cannot send duplicate messages.
 */
export async function retrySlackDeliveryById(options: {
  store: SlackDeliveryStore;
  deliveryId: string;
  userId: string;
  encryptionSecret: string | readonly string[];
  fetchFn?: FetchLike;
  appUrl?: string | null;
  now?: Date;
  leaseMs?: number;
}): Promise<DispatchOutcome> {
  const { store, deliveryId, userId, encryptionSecret } = options;
  const now = options.now ?? new Date();
  const staleBefore = new Date(
    now.getTime() - (options.leaseMs ?? DEFAULT_SLACK_PROCESSING_LEASE_MS)
  );

  const claimed = await store.claimDeliveryForRetry({
    deliveryId,
    userId,
    now,
    staleBefore,
  });

  if (!claimed) {
    const existing = await store.getDeliveryById(deliveryId, userId);
    if (!existing || existing.userId !== userId) {
      return { outcome: "unauthorized", retryable: false };
    }
    if (existing.status === "sent") {
      return {
        outcome: "duplicate",
        retryable: false,
        deliveryId: existing.id,
      };
    }
    if (existing.status === "skipped") {
      return {
        outcome: "revoked",
        retryable: false,
        deliveryId: existing.id,
      };
    }
    return {
      outcome: "conflict",
      retryable: false,
      deliveryId: existing.id,
    };
  }

  const nextAttempt = claimed.attemptCount + 1;
  let slackAccepted = false;

  try {
    const destination = await store.getDestinationById(claimed.integrationId);
    if (!destination || destination.userId !== userId) {
      await store.markDeliverySkipped({
        deliveryId: claimed.id,
        errorMessage: "Slack integration is unavailable for this delivery.",
        now,
      });
      return { outcome: "unauthorized", retryable: false };
    }

    if (destination.status !== "active") {
      await store.markDeliverySkipped({
        deliveryId: claimed.id,
        errorMessage: "Slack integration was revoked; retry cancelled.",
        now,
      });
      return {
        outcome: "revoked",
        retryable: false,
        deliveryId: claimed.id,
      };
    }

    const eventInput = rebuildEventFromDelivery(claimed);
    const payload = buildSlackNotificationPayload(eventInput, {
      appUrl: options.appUrl,
      channelId: destination.channelId,
    });

    let credentials: SlackStoredCredentials;
    try {
      credentials = decryptSlackCredentialsWithKeys(
        destination.encryptedCredentials,
        encryptionSecret
      );
    } catch (error) {
      const errorMessage = sanitizeErrorForLog(error);
      await store.markDeliveryFailed({
        deliveryId: claimed.id,
        attemptCount: nextAttempt,
        httpStatus: null,
        errorMessage,
        now,
      });
      return {
        outcome: "failed",
        retryable: false,
        deliveryId: claimed.id,
        httpStatus: null,
        errorMessage,
      };
    }

    const result = await sendSlackMessage({
      destination,
      credentials,
      payload,
      fetchFn: options.fetchFn,
    });

    if (result.ok) {
      slackAccepted = true;
      await store.markDeliverySent({
        deliveryId: claimed.id,
        attemptCount: nextAttempt,
        httpStatus: result.httpStatus ?? 200,
        now,
      });
      return {
        outcome: "sent",
        retryable: false,
        deliveryId: claimed.id,
        httpStatus: result.httpStatus,
      };
    }

    await store.markDeliveryFailed({
      deliveryId: claimed.id,
      attemptCount: nextAttempt,
      httpStatus: result.httpStatus,
      errorMessage: result.errorMessage ?? "Slack delivery failed.",
      now,
    });

    return {
      outcome: "failed",
      retryable: result.retryable,
      deliveryId: claimed.id,
      httpStatus: result.httpStatus,
      errorMessage: result.errorMessage,
    };
  } catch (error) {
    if (slackAccepted) {
      console.error("Slack retry sent but failed to persist sent status", {
        deliveryId: claimed.id,
        error: sanitizeErrorForLog(error),
      });
      return {
        outcome: "sent",
        retryable: false,
        deliveryId: claimed.id,
        httpStatus: 200,
      };
    }
    const errorMessage = sanitizeErrorForLog(error);
    await store.markDeliveryFailed({
      deliveryId: claimed.id,
      attemptCount: nextAttempt,
      httpStatus: null,
      errorMessage,
      now,
    });
    return {
      outcome: "failed",
      retryable: false,
      deliveryId: claimed.id,
      httpStatus: null,
      errorMessage,
    };
  }
}

function rebuildEventFromDelivery(
  delivery: SlackDeliveryRecord
): SlackDispatchEventInput {
  const ctx = delivery.eventContext ?? {};
  const preview = delivery.payloadPreview ?? {};
  const eventType = (delivery.eventType || "meeting.created") as SlackNotificationEventType;
  const meetingId =
    typeof ctx.meetingId === "string"
      ? ctx.meetingId
      : delivery.meetingId ?? "";
  const meetingName =
    typeof ctx.meetingName === "string"
      ? ctx.meetingName
      : typeof preview.meetingName === "string"
        ? preview.meetingName
        : "Untitled meeting";

  return {
    eventType,
    userId: delivery.userId,
    meetingId,
    meetingName,
    lifecycleKey:
      typeof ctx.lifecycleKey === "string" ? ctx.lifecycleKey : null,
    scheduledAt: typeof ctx.scheduledAt === "string" ? ctx.scheduledAt : null,
    durationSeconds:
      typeof ctx.durationSeconds === "number" ? ctx.durationSeconds : null,
    summaryPreview:
      typeof ctx.summaryPreview === "string" ? ctx.summaryPreview : null,
    followUpTasks: Array.isArray(ctx.followUpTasks)
      ? (ctx.followUpTasks as SlackDispatchEventInput["followUpTasks"])
      : undefined,
    followUpTaskCount:
      typeof ctx.followUpTaskCount === "number"
        ? ctx.followUpTaskCount
        : undefined,
  };
}

export interface HydratedMeetingData {
  id: string;
  name: string;
  scheduledAt: Date | string | null;
  startedAt: Date | string | null;
  endedAt: Date | string | null;
  summary: string | null;
}

export interface SlackEventHydrationLoader {
  getMeeting: (
    meetingId: string,
    userId: string
  ) => Promise<HydratedMeetingData | null>;
  getFollowUpTasks?: (
    meetingId: string,
    userId: string,
    lifecycleKey?: string | null
  ) => Promise<{ tasks: SlackFollowUpTaskSummary[]; totalCount: number }>;
}

/**
 * Loads meeting metadata and follow-up task context server-side at dispatch
 * time from minimal Inngest identifiers so unredacted meeting titles,
 * summaries, and tasks never enter Inngest event history.
 */
export async function hydrateSlackDispatchEventWith(
  loader: SlackEventHydrationLoader,
  event: SlackInngestEventData
): Promise<SlackDispatchEventInput | null> {
  const meeting = await loader.getMeeting(event.meetingId, event.userId);
  if (!meeting) {
    return null;
  }

  const scheduledAtIso =
    meeting.scheduledAt instanceof Date &&
    !Number.isNaN(meeting.scheduledAt.getTime())
      ? meeting.scheduledAt.toISOString()
      : typeof meeting.scheduledAt === "string"
        ? meeting.scheduledAt
        : null;

  const startMs = meeting.startedAt ? new Date(meeting.startedAt).getTime() : NaN;
  const endMs = meeting.endedAt ? new Date(meeting.endedAt).getTime() : NaN;
  const durationSeconds =
    Number.isFinite(startMs) && Number.isFinite(endMs)
      ? Math.max(0, Math.round((endMs - startMs) / 1000))
      : null;

  let followUpTasks: SlackFollowUpTaskSummary[] | undefined;
  let followUpTaskCount: number | undefined;
  if (
    event.eventType === "meeting.follow_up_tasks_generated" &&
    loader.getFollowUpTasks
  ) {
    const loaded = await loader.getFollowUpTasks(
      event.meetingId,
      event.userId,
      event.lifecycleKey
    );
    followUpTasks = loaded.tasks;
    followUpTaskCount = loaded.totalCount;
  }

  return {
    eventType: event.eventType,
    userId: event.userId,
    meetingId: meeting.id,
    meetingName: meeting.name || "Untitled meeting",
    lifecycleKey: event.lifecycleKey ?? null,
    scheduledAt: scheduledAtIso,
    durationSeconds:
      event.eventType === "meeting.completed" ? durationSeconds : null,
    summaryPreview:
      event.eventType === "meeting.completed" ? meeting.summary : null,
    followUpTasks,
    followUpTaskCount,
  };
}

/**
 * Enqueues a minimal identifier-only Slack notification event while isolating
 * any queue/network error so meeting workflows continue uninterrupted.
 */
export async function emitSlackLifecycleNotificationWith(
  sendEvent: (payload: {
    id: string;
    name: "notifications/slack.dispatch";
    data: SlackInngestEventData;
  }) => Promise<unknown>,
  event: SlackInngestEventData,
  onError: (meta: { eventType: string; meetingId: string; error: string }) => void = (
    meta
  ) => console.error("Failed to enqueue Slack notification", meta)
): Promise<{ enqueued: boolean }> {
  const lifecyclePart = event.lifecycleKey?.trim() || "default";
  const id = `slack:${event.eventType}:${event.meetingId}:${lifecyclePart}`;
  const minimalData: SlackInngestEventData = {
    eventType: event.eventType,
    userId: event.userId,
    meetingId: event.meetingId,
    ...(event.lifecycleKey?.trim()
      ? { lifecycleKey: event.lifecycleKey.trim() }
      : {}),
  };

  try {
    await sendEvent({
      id,
      name: "notifications/slack.dispatch",
      data: minimalData,
    });
    return { enqueued: true };
  } catch (error) {
    onError({
      eventType: event.eventType,
      meetingId: event.meetingId,
      error: sanitizeErrorForLog(error),
    });
    return { enqueued: false };
  }
}

export interface DurableSlackEnqueueDeps {
  store: SlackDeliveryStore;
  findSubscribedDestinations: (
    userId: string,
    eventType: SlackNotificationEventType
  ) => Promise<SlackDestinationRecord[]>;
  hydrateEvent: (
    event: SlackInngestEventData
  ) => Promise<SlackDispatchEventInput | null>;
  enqueueDeliveryEvents: (
    items: Array<{ deliveryId: string; userId: string }>
  ) => Promise<void>;
  appUrl?: string | null;
  now?: () => Date;
  onError?: (meta: { eventType: string; meetingId: string; error: string }) => void;
}

/**
 * Durably creates `slack_notification_deliveries` rows for active subscribed
 * destinations before sending per-destination Inngest delivery events. If
 * queue submission rejects, the created rows are marked `failed` (`attemptCount = 0`)
 * so they remain visible in the Delivery Log, manually retryable, and eligible
 * for scheduled recovery without blocking the calling meeting workflow.
 */
export async function emitSlackLifecycleNotificationDurableWith(
  deps: DurableSlackEnqueueDeps,
  event: SlackInngestEventData
): Promise<{
  enqueued: boolean;
  deliveryIds: string[];
  failedDeliveryIds: string[];
}> {
  const logError =
    deps.onError ??
    ((meta: { eventType: string; meetingId: string; error: string }) =>
      console.error("Failed to enqueue Slack notification", meta));
  const now = (deps.now ?? (() => new Date()))();

  try {
    const destinations = await deps.findSubscribedDestinations(
      event.userId,
      event.eventType
    );
    if (destinations.length === 0) {
      return { enqueued: true, deliveryIds: [], failedDeliveryIds: [] };
    }

    const hydrated = await deps.hydrateEvent(event);
    if (!hydrated) {
      return { enqueued: true, deliveryIds: [], failedDeliveryIds: [] };
    }

    const createdDeliveries: Array<{ deliveryId: string; userId: string }> = [];
    for (const destination of destinations) {
      if (
        destination.userId !== event.userId ||
        destination.status !== "active" ||
        !destination.enabledEvents.includes(event.eventType)
      ) {
        continue;
      }

      const dedupKey = buildLifecycleDedupKey(
        destination.id,
        event.eventType,
        event.meetingId,
        event.lifecycleKey
      );
      const payload = buildSlackNotificationPayload(hydrated, {
        appUrl: deps.appUrl,
        channelId: destination.channelId,
      });
      const claim = await deps.store.claimDelivery({
        integrationId: destination.id,
        userId: event.userId,
        meetingId: event.meetingId,
        eventType: event.eventType,
        dedupKey,
        eventContext: sanitizeEventContext(hydrated),
        payloadPreview: payload.sanitizedPreview as unknown as Record<
          string,
          unknown
        >,
      });
      if (claim.claimed) {
        createdDeliveries.push({
          deliveryId: claim.deliveryId,
          userId: event.userId,
        });
      }
    }

    if (createdDeliveries.length === 0) {
      return { enqueued: true, deliveryIds: [], failedDeliveryIds: [] };
    }

    try {
      await deps.enqueueDeliveryEvents(createdDeliveries);
      return {
        enqueued: true,
        deliveryIds: createdDeliveries.map((d) => d.deliveryId),
        failedDeliveryIds: [],
      };
    } catch (enqueueErr) {
      const sanitized = sanitizeErrorForLog(enqueueErr);
      logError({
        eventType: event.eventType,
        meetingId: event.meetingId,
        error: sanitized,
      });

      const failedIds = createdDeliveries.map((d) => d.deliveryId);
      if (deps.store.markEnqueueFailed) {
        await deps.store.markEnqueueFailed(
          failedIds,
          `Enqueue failed (${sanitized}). Use Retry or await automatic recovery.`,
          now
        );
      } else {
        for (const deliveryId of failedIds) {
          await deps.store.markDeliveryFailed({
            deliveryId,
            attemptCount: 0,
            httpStatus: null,
            errorMessage: `Enqueue failed (${sanitized}). Use Retry or await automatic recovery.`,
            now,
          });
        }
      }
      return {
        enqueued: false,
        deliveryIds: [],
        failedDeliveryIds: failedIds,
      };
    }
  } catch (error) {
    logError({
      eventType: event.eventType,
      meetingId: event.meetingId,
      error: sanitizeErrorForLog(error),
    });
    return { enqueued: false, deliveryIds: [], failedDeliveryIds: [] };
  }
}

/**
 * Recovers abandoned Slack delivery rows whose worker lease expired (`processing`),
 * whose initial enqueue stalled (`pending`), or whose initial `inngest.send`
 * failed (`failed` with `attemptCount = 0`).
 */
export async function recoverStaleSlackDeliveries(deps: {
  store: SlackDeliveryStore;
  enqueueDeliveryEvents: (
    items: Array<{ deliveryId: string; userId: string; recoveryStamp?: number }>
  ) => Promise<void>;
  now?: () => Date;
  leaseMs?: number;
  pendingStaleMs?: number;
  maxAttempts?: number;
  limit?: number;
  onError?: (error: unknown) => void;
}): Promise<{
  reclaimedProcessing: number;
  exhaustedProcessing: number;
  recoveredPending: number;
  recoveredEnqueueFailed: number;
}> {
  if (
    !deps.store.findStaleRecoverableDeliveries ||
    !deps.store.reclaimStaleDelivery
  ) {
    return {
      reclaimedProcessing: 0,
      exhaustedProcessing: 0,
      recoveredPending: 0,
      recoveredEnqueueFailed: 0,
    };
  }

  const now = (deps.now ?? (() => new Date()))();
  const processingStaleBefore = new Date(
    now.getTime() - (deps.leaseMs ?? DEFAULT_SLACK_PROCESSING_LEASE_MS)
  );
  const pendingStaleBefore = new Date(
    now.getTime() - (deps.pendingStaleMs ?? DEFAULT_SLACK_PENDING_STALE_MS)
  );
  const maxAttempts = deps.maxAttempts ?? MAX_SLACK_RECOVERY_ATTEMPTS;

  const candidates = await deps.store.findStaleRecoverableDeliveries({
    processingStaleBefore,
    pendingStaleBefore,
    limit: deps.limit ?? 50,
  });

  const toEnqueue: Array<{
    deliveryId: string;
    userId: string;
    recoveryStamp: number;
  }> = [];
  let reclaimedProcessing = 0;
  let exhaustedProcessing = 0;
  let recoveredPending = 0;
  let recoveredEnqueueFailed = 0;

  for (const row of candidates) {
    const priorStatus = row.status;
    const outcome = await deps.store.reclaimStaleDelivery({
      deliveryId: row.id,
      expectedAttemptCount: row.attemptCount,
      expectedStatus: priorStatus,
      processingStaleBefore,
      pendingStaleBefore,
      maxAttempts,
      now,
    });

    if (outcome === "exhausted") {
      exhaustedProcessing += 1;
      continue;
    }
    if (outcome !== "reclaimed") {
      continue;
    }

    if (priorStatus === "processing") reclaimedProcessing += 1;
    else if (priorStatus === "pending") recoveredPending += 1;
    else if (priorStatus === "failed") recoveredEnqueueFailed += 1;

    toEnqueue.push({
      deliveryId: row.id,
      userId: row.userId,
      recoveryStamp: now.getTime(),
    });
  }

  if (toEnqueue.length > 0) {
    try {
      await deps.enqueueDeliveryEvents(toEnqueue);
    } catch (error) {
      deps.onError?.(error);
      if (deps.store.markEnqueueFailed) {
        try {
          await deps.store.markEnqueueFailed(
            toEnqueue.map((item) => item.deliveryId),
            "Unable to enqueue recovered Slack delivery.",
            new Date()
          );
        } catch (markError) {
          deps.onError?.(markError);
        }
      }
    }
  }

  return {
    reclaimedProcessing,
    exhaustedProcessing,
    recoveredPending,
    recoveredEnqueueFailed,
  };
}
