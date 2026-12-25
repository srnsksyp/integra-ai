import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { verifyWebhookApiKey } from "../webhook-auth";

describe("verifyWebhookApiKey (#203)", () => {
  it("accepts a matching API key", () => {
    assert.deepEqual(verifyWebhookApiKey("stream-key-123", "stream-key-123"), { ok: true });
    assert.deepEqual(verifyWebhookApiKey("  stream-key-123  ", "stream-key-123"), { ok: true });
  });

  it("rejects when expected key is missing or blank", () => {
    assert.deepEqual(verifyWebhookApiKey("any", undefined), {
      ok: false,
      error: "Webhook API key is not configured",
    });
    assert.deepEqual(verifyWebhookApiKey("any", "   "), {
      ok: false,
      error: "Webhook API key is not configured",
    });
  });

  it("rejects when provided key is missing, blank, or mismatched", () => {
    assert.deepEqual(verifyWebhookApiKey(null, "secret"), {
      ok: false,
      error: "Invalid API key",
    });
    assert.deepEqual(verifyWebhookApiKey("", "secret"), {
      ok: false,
      error: "Invalid API key",
    });
    assert.deepEqual(verifyWebhookApiKey("wrong", "secret"), {
      ok: false,
      error: "Invalid API key",
    });
    assert.deepEqual(verifyWebhookApiKey("secret-extra", "secret"), {
      ok: false,
      error: "Invalid API key",
    });
  });
});
