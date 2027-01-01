import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  buildMeetingSummaryEmail,
  buildRiskAlertEmail,
  buildUpcomingMeetingReminderEmail,
  createUnsubscribeToken,
  redactStreamMediaUrls,
  resolveEmailConfig,
  sendEmail,
  sendAccountVerificationEmail,
  verifyUnsubscribeToken,
} from "../email";

describe("email transport and templates (#333)", () => {
  it("redacts raw Stream media URLs while keeping app URLs intact", () => {
    const input =
      "Recording: https://ohio.stream-io-cdn.com/123/video.mp4?token=secret port: https://ohio.stream-io-cdn.com:443/123/video.mp4?token=s2 and app: https://app.integra.ai/meetings/m1";
    const output = redactStreamMediaUrls(input);
    assert.equal(output.includes("stream-io-cdn.com"), false);
    assert.equal(output.includes("token=secret"), false);
    assert.equal(output.includes("token=s2"), false);
    assert.equal(output.includes("[redacted media URL]"), true);
    assert.equal(output.includes("https://app.integra.ai/meetings/m1"), true);
  });

  it("signs and verifies one-click unsubscribe tokens and rejects tampering/expiry", () => {
    const env = { EMAIL_UNSUBSCRIBE_SECRET: "test-secret-key" };
    const nowMs = 1_700_000_000_000;
    const token = createUnsubscribeToken("user_42", "risk", {
      nowMs,
      ttlMs: 60_000,
      env,
    });

    assert.deepEqual(
      verifyUnsubscribeToken(token, { nowMs: nowMs + 10_000, env }),
      { userId: "user_42", scope: "risk" }
    );

    // Expired
    assert.equal(
      verifyUnsubscribeToken(token, { nowMs: nowMs + 120_000, env }),
      null
    );

    // Tampered signature
    const [payload, sig] = token.split(".");
    const tampered = `${payload}.${sig.slice(0, -1)}${sig.endsWith("a") ? "b" : "a"}`;
    assert.equal(verifyUnsubscribeToken(tampered, { nowMs, env }), null);

    // Wrong secret
    assert.equal(
      verifyUnsubscribeToken(token, {
        nowMs,
        env: { EMAIL_UNSUBSCRIBE_SECRET: "other-secret" },
      }),
      null
    );
  });

  it("builds summary emails with redacted media URLs, app link, and RFC 8058 headers", () => {
    const message = buildMeetingSummaryEmail({
      to: "alice@example.com",
      userId: "u1",
      recipientName: "Alice",
      meetingId: "mtg_1",
      meetingName: "Sprint Sync",
      summary: "Summary ready. Transcript: https://cdn.getstream.io/raw.jsonl?sig=xyz",
      baseUrl: "https://integra.example.com",
    });

    assert.equal(message.subject, "Meeting summary ready: Sprint Sync");
    assert.equal(message.text.includes("getstream.io"), false);
    assert.equal(message.html.includes("getstream.io"), false);
    assert.equal(
      message.text.includes("https://integra.example.com/meetings/mtg_1"),
      true
    );
    assert.equal(
      message.headers?.["List-Unsubscribe-Post"],
      "List-Unsubscribe=One-Click"
    );
    assert.match(
      message.headers?.["List-Unsubscribe"] ?? "",
      /^<https:\/\/integra\.example\.com\/api\/notifications\/unsubscribe\?token=/
    );
  });

  it("honors digestOnly in risk alert email subject and body", () => {
    const digest = buildRiskAlertEmail({
      to: "bob@example.com",
      userId: "u2",
      recipientName: "Bob",
      meetingId: "mtg_2",
      meetingName: "Release Review",
      highestSeverity: "high",
      riskCount: 3,
      summary: "3 unresolved blockers detected.",
      digestOnly: true,
      baseUrl: "https://integra.example.com",
    });

    assert.equal(
      digest.subject,
      "[Risk Digest] 3 findings in Release Review"
    );
    assert.equal(digest.text.includes("post-meeting risk digest"), true);

    const direct = buildRiskAlertEmail({
      to: "bob@example.com",
      userId: "u2",
      recipientName: "Bob",
      meetingId: "mtg_2",
      meetingName: "Release Review",
      highestSeverity: "critical",
      riskCount: 1,
      summary: "Production deploy blocked.",
      digestOnly: false,
      baseUrl: "https://integra.example.com",
    });

    assert.equal(direct.subject, "[CRITICAL Risk] Release Review");
  });

  it("builds upcoming meeting reminder emails with authenticated route", () => {
    const message = buildUpcomingMeetingReminderEmail({
      to: "carol@example.com",
      userId: "u3",
      recipientName: "Carol",
      meetingId: "mtg_3",
      meetingName: "Design Critique",
      scheduledAt: new Date("2026-12-30T10:15:00.000Z"),
      baseUrl: "https://integra.example.com",
    });

    assert.equal(message.subject, "Starting soon: Design Critique");
    assert.equal(
      message.text.includes("https://integra.example.com/meetings/mtg_3"),
      true
    );
    assert.equal(message.text.includes("2026-12-30T10:15:00.000Z"), true);
  });

  it("falls back to console provider in dev and sends via Resend when configured", async () => {
    assert.equal(resolveEmailConfig({}).provider, "console");

    const logs: unknown[] = [];
    const consoleRes = await sendEmail(
      {
        to: "dev@example.com",
        subject: "Test",
        text: "Hello https://stream-io-cdn.com/secret.mp4",
        html: "<p>Hello</p>",
      },
      {
        env: {},
        logger: {
          info: (...args: unknown[]) => logs.push(args),
          error: () => {},
        },
      }
    );
    assert.equal(consoleRes.ok, true);
    assert.equal(consoleRes.provider, "console");
    assert.equal(JSON.stringify(logs).includes("stream-io-cdn.com"), false);

    // Production without RESEND_API_KEY must fail loudly instead of reporting ok: true.
    const prodMissingRes = await sendEmail(
      {
        to: "prod@example.com",
        subject: "Test",
        text: "Hello",
        html: "<p>Hello</p>",
      },
      {
        env: { NODE_ENV: "production" },
        logger: {
          info: () => {},
          error: () => {},
        },
      }
    );
    assert.equal(prodMissingRes.ok, false);
    assert.equal(prodMissingRes.provider, "console");

    // Recipient names containing Stream URLs are redacted in all 3 templates.
    const dirtyName = "Alice https://cdn.getstream.io/avatar.png?sig=1";
    assert.equal(
      buildMeetingSummaryEmail({
        to: "a@example.com",
        userId: "u1",
        recipientName: dirtyName,
        meetingId: "m1",
        meetingName: "Sync",
        summary: "Done",
        baseUrl: "https://integra.example.com",
      }).text.includes("getstream.io"),
      false
    );
    assert.equal(
      buildRiskAlertEmail({
        to: "a@example.com",
        userId: "u1",
        recipientName: dirtyName,
        meetingId: "m1",
        meetingName: "Sync",
        highestSeverity: "high",
        riskCount: 1,
        summary: "Risk",
        digestOnly: false,
        baseUrl: "https://integra.example.com",
      }).html.includes("getstream.io"),
      false
    );
    assert.equal(
      buildUpcomingMeetingReminderEmail({
        to: "a@example.com",
        userId: "u1",
        recipientName: dirtyName,
        meetingId: "m1",
        meetingName: "Sync",
        scheduledAt: new Date("2026-12-30T10:15:00.000Z"),
        baseUrl: "https://integra.example.com",
      }).text.includes("getstream.io"),
      false
    );

    let capturedAuth = "";
    const resendRes = await sendEmail(
      {
        to: "prod@example.com",
        subject: "Prod Test",
        text: "Hello",
        html: "<p>Hello</p>",
      },
      {
        env: { RESEND_API_KEY: "re_test_123", EMAIL_FROM: "no-reply@integra.ai" },
        fetchImpl: (async (_url: string | URL | Request, init?: RequestInit) => {
          const headers = init?.headers as Record<string, string>;
          capturedAuth = headers.Authorization;
          return new Response(JSON.stringify({ id: "email_999" }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }) as typeof fetch,
      }
    );
    assert.equal(capturedAuth, "Bearer re_test_123");
    assert.deepEqual(resendRes, {
      ok: true,
      provider: "resend",
      messageId: "email_999",
    });
  });
});

describe("account verification delivery", () => {
  it("rejects console fallback without logging the verification credential", async () => {
    const messages: unknown[] = [];
    await assert.rejects(sendAccountVerificationEmail("user@example.test", "https://example.test/verify?token=test", {
      env: {}, logger: { info: (...args) => messages.push(args), error: (...args) => messages.push(args) },
      fetchImpl: async () => { throw new Error("unexpected request"); },
    }), /not configured/);
    assert.deepEqual(messages, []);
  });

  it("sends a safely escaped verification link with configured transport", async () => {
    const url = "https://example.test/verify?token=test&callbackURL=%2Fsettings";
    let body: { html: string; text: string } | undefined;
    await sendAccountVerificationEmail("user@example.test", url, {
      env: { RESEND_API_KEY: "test-key", EMAIL_FROM: "sender@example.test" },
      fetchImpl: async (_url, init) => {
        body = JSON.parse(String(init?.body));
        return new Response(JSON.stringify({ id: "test" }), { status: 200 });
      },
    });
    assert.ok(body?.html.includes("&amp;callbackURL"));
    assert.ok(body?.text.includes(url));
  });
});
