import assert from "node:assert/strict";
import test from "node:test";

// Run against a local production build with node --test and SHARE_TEST_ORIGIN set.
test("an unavailable share returns a private 404 with the generic share page", async () => {
  const origin = new URL(process.env.SHARE_TEST_ORIGIN);
  assert.equal(origin.hostname, "127.0.0.1");
  const response = await fetch(new URL("/share/invalid-token", origin), {
    redirect: "manual",
  });
  assert.equal(response.status, 404);
  assert.match(response.headers.get("cache-control"), /\bprivate\b/);
  assert.match(response.headers.get("cache-control"), /\bno-store\b/);
  const body = await response.text();
  // Next.js can deliver the segment's fallback in the React payload.
  assert.match(body, /Share link unavailable/);
  assert.match(body, /This share link is invalid, expired, or has been revoked\./);
  assert.doesNotMatch(body, /Read-only shared summary/);
});

test("ordinary, public share and verification responses retain the baseline CSP", async () => {
  const origin = new URL(process.env.SHARE_TEST_ORIGIN);
  assert.equal(origin.hostname, "127.0.0.1");
  const ordinary = await fetch(new URL("/", origin), { redirect: "manual" });
  assert.equal(ordinary.headers.get("referrer-policy"), "strict-origin-when-cross-origin");
  assert.equal(ordinary.headers.get("content-security-policy"), "frame-ancestors 'none'");
  assert.match(ordinary.headers.get("content-security-policy-report-only"), /default-src 'self'/);
  const responses = [
    await fetch(new URL("/share/invalid-token", origin)),
    await fetch(new URL("/api/share/invalid-token/verify", origin), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    }),
  ];
  assert.deepEqual(responses.map(response => response.status), [404, 400]);
  for (const response of responses) {
    for (const key of ["content-security-policy", "content-security-policy-report-only", "permissions-policy", "x-frame-options"]) {
      assert.ok(ordinary.headers.get(key));
      assert.equal(response.headers.get(key), ordinary.headers.get(key));
    }
    assert.equal(response.headers.get("x-content-type-options"), "nosniff");
    assert.equal(response.headers.get("referrer-policy"), "no-referrer");
    assert.equal(response.headers.get("x-robots-tag"), "noindex, nofollow");
    assert.match(response.headers.get("cache-control"), /\bno-store\b/);
  }
});
