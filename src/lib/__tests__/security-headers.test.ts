import assert from "node:assert/strict";
import { test } from "node:test";

import nextConfig, { securityHeaders } from "../../../next.config";

test("next.config.ts applies security headers to every route", async () => {
  assert.equal(typeof nextConfig.headers, "function");
  const rules = await nextConfig.headers!();
  assert.equal(rules.length, 1);
  assert.equal(rules[0].source, "/:path*");
  assert.deepEqual(rules[0].headers, securityHeaders);
});

test("required baseline security headers and anti-clickjacking protections are present", () => {
  const byKey = new Map(securityHeaders.map((h) => [h.key, h.value]));

  assert.equal(byKey.get("X-Content-Type-Options"), "nosniff");
  assert.equal(byKey.get("Referrer-Policy"), "strict-origin-when-cross-origin");
  assert.equal(byKey.get("X-Frame-Options"), "DENY");
  assert.equal(byKey.get("Strict-Transport-Security"), "max-age=31536000");
  assert.equal(
    byKey.get("Permissions-Policy"),
    "camera=(self), microphone=(self), display-capture=(self)"
  );
});

test("the enforced CSP includes Stream, OpenAI, OAuth, and avatar hosts without breaking call/auth flows", () => {
  const csp = securityHeaders.find(
    (h) => h.key === "Content-Security-Policy"
  )?.value;
  assert.ok(csp, "Content-Security-Policy header must be set");
  assert.doesNotMatch(csp, /'unsafe-eval'/);

  for (const requiredToken of [
    "default-src 'self'",
    "frame-ancestors 'none'",
    "https://*.stream-io-api.com",
    "wss://*.stream-io-api.com",
    "https://*.stream-io-video.com",
    "wss://*.stream-io-video.com",
    "https://api.openai.com",
    "wss://api.openai.com",
    "img-src 'self' data: blob: https:",
    "https://accounts.google.com",
    "https://github.com",
  ]) {
    assert.ok(
      csp.includes(requiredToken),
      `CSP missing ${requiredToken}`
    );
  }
});
