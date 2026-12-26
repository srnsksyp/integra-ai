import { createHash, timingSafeEqual } from "node:crypto";

export interface WebhookApiKeyCheck {
  ok: boolean;
  error?: string;
}

function sha256(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}

/**
 * Verifies the Stream webhook `x-api-key` header in constant time.
 * Fails closed when the configured key is missing/blank or does not match.
 */
export function verifyWebhookApiKey(
  providedKey: string | null | undefined,
  expectedKey: string | undefined
): WebhookApiKeyCheck {
  const configured = expectedKey?.trim();
  if (!configured) {
    return { ok: false, error: "Webhook API key is not configured" };
  }

  const received = providedKey?.trim();
  if (!received) {
    return { ok: false, error: "Invalid API key" };
  }

  // Hash both values so buffers always share a fixed 32-byte length before timingSafeEqual.
  const matches = timingSafeEqual(sha256(received), sha256(configured));
  if (!matches) {
    return { ok: false, error: "Invalid API key" };
  }

  return { ok: true };
}
