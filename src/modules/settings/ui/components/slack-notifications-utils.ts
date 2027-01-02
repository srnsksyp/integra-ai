export interface OAuthBannerMessage {
  type: "success" | "error";
  text: string;
}

export const OAUTH_BANNER_MESSAGES: Record<string, OAuthBannerMessage> = {
  connected: {
    type: "success",
    text: "Slack workspace connected. Select a channel and choose which events to send.",
  },
  cancelled: {
    type: "error",
    text: "Slack authorization was cancelled.",
  },
  invalid_request: {
    type: "error",
    text: "Slack authorization callback was missing required parameters. Please try again.",
  },
  invalid_state: {
    type: "error",
    text: "Slack authorization state could not be verified. Please try again.",
  },
  oauth_failed: {
    type: "error",
    text: "Slack authorization failed. Please retry or use an Incoming Webhook URL.",
  },
  not_configured: {
    type: "error",
    text: "Slack OAuth credentials are not configured on this server.",
  },
  server_error: {
    type: "error",
    text: "A server error occurred while verifying Slack authorization. Please try again.",
  },
};

export function normalizeSlackStatusParam(
  value: string | string[] | null | undefined
): string | undefined {
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed || undefined;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      if (typeof item === "string" && item.trim()) {
        return item.trim();
      }
    }
  }
  return undefined;
}

export function getOAuthBannerMessage(
  status: unknown
): OAuthBannerMessage | null {
  const normalized =
    typeof status === "string"
      ? status.trim()
      : Array.isArray(status)
        ? normalizeSlackStatusParam(status)
        : undefined;
  if (!normalized) return null;
  if (Object.hasOwn(OAUTH_BANNER_MESSAGES, normalized)) {
    return OAUTH_BANNER_MESSAGES[normalized];
  }
  return {
    type: "error",
    text: "Slack authorization did not complete cleanly. Please try again.",
  };
}

/**
 * Formats the destination subtitle without duplicating the channel name for
 * OAuth destinations whose `maskedDestination` already includes it.
 */
export function formatDestinationSubtitle(destination: {
  authMode: "webhook" | "oauth";
  channelName: string | null;
  maskedDestination: string;
}): string {
  if (destination.authMode === "oauth") {
    return destination.maskedDestination;
  }
  return destination.channelName
    ? `${destination.channelName} · ${destination.maskedDestination}`
    : destination.maskedDestination;
}

/**
 * Removes the transient `slack` query parameter from a callback URL while
 * preserving any unrelated query parameters so toast banners do not re-fire
 * on browser refresh.
 */
export function buildCleanedSlackCallbackUrl(
  pathname: string,
  search: string
): string | null {
  const params = new URLSearchParams(
    search.startsWith("?") ? search.slice(1) : search
  );
  if (!params.has("slack")) {
    return null;
  }
  params.delete("slack");
  const queryString = params.toString();
  return queryString ? `${pathname}?${queryString}` : pathname;
}

export function addRetryingDeliveryId(
  current: ReadonlySet<string>,
  deliveryId: string
): Set<string> {
  const next = new Set(current);
  next.add(deliveryId);
  return next;
}

export function removeRetryingDeliveryId(
  current: ReadonlySet<string>,
  deliveryId: string
): Set<string> {
  if (!current.has(deliveryId)) {
    return new Set(current);
  }
  const next = new Set(current);
  next.delete(deliveryId);
  return next;
}

export function isDeliveryRetrying(
  current: ReadonlySet<string>,
  deliveryId: string
): boolean {
  return current.has(deliveryId);
}
