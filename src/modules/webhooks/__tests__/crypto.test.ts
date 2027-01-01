import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  decryptWebhookSecret,
  encryptWebhookSecret,
  generateWebhookSecret,
  maskWebhookSecret,
  signWebhookPayload,
  verifyWebhookSignature,
} from "../server/crypto";

describe("webhook crypto", () => {
  it("generates high-entropy whsec_ secrets and masks them safely", () => {
    const a = generateWebhookSecret();
    const b = generateWebhookSecret();

    assert.ok(a.secret.startsWith("whsec_"));
    assert.ok(b.secret.startsWith("whsec_"));
    assert.notEqual(a.secret, b.secret);
    assert.ok(a.secretPrefix.startsWith("whsec_"));
    assert.ok(a.secretPrefix.includes("..."));
    assert.ok(!a.secretPrefix.includes(a.secret.slice(12, 24)));
    assert.equal(maskWebhookSecret("short"), "whsec_****");
  });

  it("encrypts and decrypts secrets with AES-256-GCM and rejects tampering", () => {
    const key = "test-encryption-key-material";
    const { secret } = generateWebhookSecret();
    const encrypted1 = encryptWebhookSecret(secret, key);
    const encrypted2 = encryptWebhookSecret(secret, key);

    assert.ok(encrypted1.startsWith("enc:v1:"));
    assert.notEqual(encrypted1, encrypted2);
    assert.equal(decryptWebhookSecret(encrypted1, key), secret);
    assert.equal(decryptWebhookSecret(encrypted2, key), secret);

    assert.throws(() => decryptWebhookSecret(encrypted1, "wrong-key"));
    const encryptedParts = encrypted1.split(":");
    const tamperedCiphertext = Buffer.from(encryptedParts[4], "base64url");
    tamperedCiphertext[0] ^= 0x01;
    encryptedParts[4] = tamperedCiphertext.toString("base64url");
    const tampered = encryptedParts.join(":");
    assert.throws(() => decryptWebhookSecret(tampered, key));
  });

  it("signs payloads with HMAC-SHA256 and verifies with constant-time checks", () => {
    const secret = "whsec_primary_secret_123456";
    const rotatedSecret = "whsec_rotated_secret_789012";
    const body = JSON.stringify({ id: "evt_1", type: "meeting.completed" });
    const ts = 1_760_000_000;

    const signed = signWebhookPayload(body, secret, ts);
    assert.equal(signed.timestamp, ts);
    assert.ok(signed.signatureHeader.startsWith(`t=${ts},v1=`));

    assert.deepEqual(
      verifyWebhookSignature(body, signed.signatureHeader, secret, {
        nowSeconds: ts + 30,
      }),
      { valid: true, timestamp: ts }
    );

    // Wrong or rotated secret must fail
    const wrongSecretCheck = verifyWebhookSignature(
      body,
      signed.signatureHeader,
      rotatedSecret,
      { nowSeconds: ts + 30 }
    );
    assert.equal(wrongSecretCheck.valid, false);

    // Tampered payload must fail
    const tamperedBodyCheck = verifyWebhookSignature(
      body.replace("meeting.completed", "meeting.deleted"),
      signed.signatureHeader,
      secret,
      { nowSeconds: ts + 30 }
    );
    assert.equal(tamperedBodyCheck.valid, false);

    // Replay outside tolerance window must fail
    const expiredCheck = verifyWebhookSignature(
      body,
      signed.signatureHeader,
      secret,
      { nowSeconds: ts + 600, toleranceSeconds: 300 }
    );
    assert.equal(expiredCheck.valid, false);

    // Malformed headers must fail
    assert.equal(
      verifyWebhookSignature(body, "invalid-header", secret).valid,
      false
    );
  });

  it("enforces dedicated WEBHOOK_ENCRYPTION_KEY in production and decouples from BETTER_AUTH_SECRET", () => {
    const prevNodeEnv = process.env.NODE_ENV;
    const prevWebhookKey = process.env.WEBHOOK_ENCRYPTION_KEY;
    const prevAuthSecret = process.env.BETTER_AUTH_SECRET;

    try {
      (process.env as Record<string, string | undefined>).NODE_ENV = "production";
      delete process.env.WEBHOOK_ENCRYPTION_KEY;
      process.env.BETTER_AUTH_SECRET = "auth-secret-should-not-be-used-in-prod";

      assert.throws(
        () => encryptWebhookSecret("whsec_prod_test"),
        /WEBHOOK_ENCRYPTION_KEY is required in production/
      );

      process.env.WEBHOOK_ENCRYPTION_KEY = "dedicated-prod-webhook-key";
      const encrypted = encryptWebhookSecret("whsec_prod_test");

      // Rotating BETTER_AUTH_SECRET must not affect webhook secret decryption.
      process.env.BETTER_AUTH_SECRET = "rotated-auth-secret";
      assert.equal(decryptWebhookSecret(encrypted), "whsec_prod_test");

      delete process.env.WEBHOOK_ENCRYPTION_KEY;
      assert.throws(
        () => decryptWebhookSecret(encrypted),
        /WEBHOOK_ENCRYPTION_KEY is required in production/
      );

      // Non-production still allows BETTER_AUTH_SECRET fallback.
      (process.env as Record<string, string | undefined>).NODE_ENV = "test";
      const devEncrypted = encryptWebhookSecret("whsec_dev_test");
      assert.equal(decryptWebhookSecret(devEncrypted), "whsec_dev_test");
    } finally {
      (process.env as Record<string, string | undefined>).NODE_ENV = prevNodeEnv;
      if (prevWebhookKey === undefined) delete process.env.WEBHOOK_ENCRYPTION_KEY;
      else process.env.WEBHOOK_ENCRYPTION_KEY = prevWebhookKey;
      if (prevAuthSecret === undefined) delete process.env.BETTER_AUTH_SECRET;
      else process.env.BETTER_AUTH_SECRET = prevAuthSecret;
    }
  });

  it("rejects non-12-byte IVs and truncated or oversized GCM auth tags", () => {
    const key = "test-encryption-key-material";
    const encrypted = encryptWebhookSecret("whsec_strict_gcm_params", key);
    const parts = encrypted.split(":");
    assert.equal(parts.length, 5);

    const shortIv = Buffer.alloc(8, 1).toString("base64url");
    const longIv = Buffer.alloc(16, 1).toString("base64url");
    assert.throws(
      () =>
        decryptWebhookSecret(
          [parts[0], parts[1], shortIv, parts[3], parts[4]].join(":"),
          key
        ),
      /Invalid encrypted webhook secret IV length/
    );
    assert.throws(
      () =>
        decryptWebhookSecret(
          [parts[0], parts[1], longIv, parts[3], parts[4]].join(":"),
          key
        ),
      /Invalid encrypted webhook secret IV length/
    );

    const truncatedTag = Buffer.from(parts[3], "base64url")
      .subarray(0, 8)
      .toString("base64url");
    const oversizedTag = Buffer.concat([
      Buffer.from(parts[3], "base64url"),
      Buffer.from([1]),
    ]).toString("base64url");

    assert.throws(
      () =>
        decryptWebhookSecret(
          [parts[0], parts[1], parts[2], truncatedTag, parts[4]].join(":"),
          key
        ),
      /Invalid encrypted webhook secret authentication tag length/
    );
    assert.throws(
      () =>
        decryptWebhookSecret(
          [parts[0], parts[1], parts[2], oversizedTag, parts[4]].join(":"),
          key
        ),
      /Invalid encrypted webhook secret authentication tag length/
    );
  });
});
