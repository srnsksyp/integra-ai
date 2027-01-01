import crypto from "node:crypto";

export type EmailNotificationScope = "all" | "summary" | "risk" | "reminder";

export type EmailProvider = "resend" | "console";

export interface EmailMessage {
  to: string;
  subject: string;
  html: string;
  text: string;
  headers?: Record<string, string>;
}

export interface EmailSendResult {
  ok: boolean;
  provider: EmailProvider;
  messageId?: string;
  error?: string;
}

export interface EmailConfig {
  provider: EmailProvider;
  from: string;
  resendApiKey?: string;
}

const DEFAULT_FROM_ADDRESS = "Integra.AI <notifications@integra.local>";
const DEFAULT_UNSUBSCRIBE_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
const RAW_STREAM_URL_PATTERN =
  /https?:\/\/(?:[^\s"'<>]*\.)?(?:stream-io-cdn\.com|getstream\.io|stream-video-cdn\.com)(?::\d{1,5})?\/[^\s"'<>)]*/gi;

const VALID_SCOPES = new Set<EmailNotificationScope>([
  "all",
  "summary",
  "risk",
  "reminder",
]);

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/**
 * Strip raw Stream recording/transcript media URLs so authenticated or signed
 * provider URLs are never exposed inside outbound notification emails.
 */
export function redactStreamMediaUrls(text: string): string {
  return text.replace(RAW_STREAM_URL_PATTERN, "[redacted media URL]");
}

/**
 * Build an absolute authenticated application route URL.
 */
export function createAppUrl(
  path: string,
  baseUrl = process.env.NEXT_PUBLIC_APP_URL ?? process.env.BETTER_AUTH_URL
): string {
  const safeBase = (baseUrl?.trim() || "http://localhost:3000").replace(
    /\/+$/,
    ""
  );
  const normalizedPath = path.startsWith("/") ? path : `/${path}`;
  return `${safeBase}${normalizedPath}`;
}

/**
 * Resolve the configured email transport from environment variables.
 * Uses Resend when `RESEND_API_KEY` is configured and falls back to console
 * logging in development/test environments.
 */
export function resolveEmailConfig(
  env: Record<string, string | undefined> = process.env
): EmailConfig {
  const resendApiKey = env.RESEND_API_KEY?.trim();
  const from = env.EMAIL_FROM?.trim() || DEFAULT_FROM_ADDRESS;

  if (resendApiKey) {
    return {
      provider: "resend",
      from,
      resendApiKey,
    };
  }

  return {
    provider: "console",
    from,
  };
}

function resolveUnsubscribeSecret(
  env: Record<string, string | undefined> = process.env
): string {
  const secret =
    env.EMAIL_UNSUBSCRIBE_SECRET?.trim() || env.BETTER_AUTH_SECRET?.trim();
  if (secret) return secret;

  if (env.NODE_ENV === "production") {
    throw new Error(
      "EMAIL_UNSUBSCRIBE_SECRET or BETTER_AUTH_SECRET must be set in production"
    );
  }
  return "dev-email-unsubscribe-secret";
}

function signTokenPayload(encodedPayload: string, secret: string): string {
  return crypto
    .createHmac("sha256", secret)
    .update(encodedPayload)
    .digest("base64url");
}

/**
 * Create a signed, expiring token for RFC 8058 one-click unsubscribe links.
 */
export function createUnsubscribeToken(
  userId: string,
  scope: EmailNotificationScope = "all",
  options?: {
    nowMs?: number;
    ttlMs?: number;
    env?: Record<string, string | undefined>;
  }
): string {
  const nowMs = options?.nowMs ?? Date.now();
  const ttlMs = options?.ttlMs ?? DEFAULT_UNSUBSCRIBE_TTL_MS;
  const payload = JSON.stringify({
    uid: userId,
    scope,
    exp: nowMs + ttlMs,
  });
  const encodedPayload = Buffer.from(payload, "utf8").toString("base64url");
  const signature = signTokenPayload(
    encodedPayload,
    resolveUnsubscribeSecret(options?.env)
  );
  return `${encodedPayload}.${signature}`;
}

/**
 * Verify a signed one-click unsubscribe token using constant-time comparison.
 */
export function verifyUnsubscribeToken(
  token: string,
  options?: {
    nowMs?: number;
    env?: Record<string, string | undefined>;
  }
): { userId: string; scope: EmailNotificationScope } | null {
  if (!token || typeof token !== "string") return null;
  const parts = token.split(".");
  if (parts.length !== 2) return null;

  const [encodedPayload, receivedSig] = parts;
  if (!encodedPayload || !receivedSig) return null;

  const secret = resolveUnsubscribeSecret(options?.env);
  const expectedSig = signTokenPayload(encodedPayload, secret);

  const receivedBuf = Buffer.from(receivedSig, "utf8");
  const expectedBuf = Buffer.from(expectedSig, "utf8");
  if (receivedBuf.length !== expectedBuf.length) return null;
  if (!crypto.timingSafeEqual(receivedBuf, expectedBuf)) return null;

  try {
    const parsed = JSON.parse(
      Buffer.from(encodedPayload, "base64url").toString("utf8")
    ) as { uid?: unknown; scope?: unknown; exp?: unknown };

    if (typeof parsed.uid !== "string" || parsed.uid.length === 0) {
      return null;
    }
    if (
      typeof parsed.scope !== "string" ||
      !VALID_SCOPES.has(parsed.scope as EmailNotificationScope)
    ) {
      return null;
    }
    const nowMs = options?.nowMs ?? Date.now();
    if (typeof parsed.exp !== "number" || !Number.isFinite(parsed.exp) || parsed.exp < nowMs) {
      return null;
    }

    return {
      userId: parsed.uid,
      scope: parsed.scope as EmailNotificationScope,
    };
  } catch {
    return null;
  }
}

export function buildUnsubscribeUrl(
  userId: string,
  scope: EmailNotificationScope = "all",
  options?: {
    baseUrl?: string;
    nowMs?: number;
    env?: Record<string, string | undefined>;
  }
): string {
  const token = createUnsubscribeToken(userId, scope, options);
  return createAppUrl(
    `/api/notifications/unsubscribe?token=${encodeURIComponent(token)}`,
    options?.baseUrl
  );
}

/**
 * Verification URLs are credentials: never send them through the console fallback.
 */
export async function sendAccountVerificationEmail(
  to: string,
  url: string,
  options?: Parameters<typeof sendEmail>[1]
): Promise<void> {
  if (resolveEmailConfig(options?.env).provider !== "resend") {
    throw new Error("Email verification delivery is not configured");
  }
  const result = await sendEmail({
    to,
    subject: "Verify your Integra.AI email",
    text: `Verify your email: ${url}\nIf you did not request this, ignore this email.`,
    html: `<p><a href="${escapeHtml(url)}">Verify your email</a></p><p>If you did not request this, ignore this email.</p>`,
  }, options);
  if (!result.ok || result.provider !== "resend") {
    throw new Error("Unable to send verification email");
  }
}

/**
 * Send an email through the configured provider abstraction.
 * Defaults to a safe console fallback when no provider credentials exist.
 */
export async function sendEmail(
  message: EmailMessage,
  options?: {
    env?: Record<string, string | undefined>;
    fetchImpl?: typeof fetch;
    logger?: Pick<Console, "info" | "error">;
  }
): Promise<EmailSendResult> {
  const config = resolveEmailConfig(options?.env);
  const logger = options?.logger ?? console;

  if (config.provider === "resend" && config.resendApiKey) {
    const fetchImpl = options?.fetchImpl ?? fetch;
    try {
      const response = await fetchImpl("https://api.resend.com/emails", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${config.resendApiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          from: config.from,
          to: [message.to],
          subject: message.subject,
          html: message.html,
          text: message.text,
          headers: message.headers,
        }),
      });

      if (!response.ok) {
        return {
          ok: false,
          provider: "resend",
          error: `Resend responded with status ${response.status}`,
        };
      }

      const data = (await response.json().catch(() => ({}))) as {
        id?: unknown;
      };
      return {
        ok: true,
        provider: "resend",
        messageId: typeof data.id === "string" ? data.id : undefined,
      };
    } catch (error) {
      logger.error("Failed to send email via Resend", {
        error: error instanceof Error ? error.message : String(error),
      });
      return {
        ok: false,
        provider: "resend",
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  if (config.provider === "console" && (options?.env ?? process.env).NODE_ENV === "production") {
    logger.error("Email provider is not configured in production", {
      to: message.to,
      subject: message.subject,
    });
    return {
      ok: false,
      provider: "console",
      error: "Email provider is not configured in production",
    };
  }

  logger.info("Email notification (console fallback)", {
    from: config.from,
    to: message.to,
    subject: message.subject,
    preview: redactStreamMediaUrls(message.text).slice(0, 200),
  });

  return {
    ok: true,
    provider: "console",
    messageId: `console-${crypto.randomUUID()}`,
  };
}

function buildUnsubscribeHeaders(unsubscribeUrl: string): Record<string, string> {
  return {
    "List-Unsubscribe": `<${unsubscribeUrl}>`,
    "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
  };
}

function truncateExcerpt(text: string, maxLength = 420): string {
  const cleaned = redactStreamMediaUrls(text).trim();
  if (cleaned.length <= maxLength) return cleaned;
  return `${cleaned.slice(0, maxLength).trimEnd()}…`;
}

export function buildMeetingSummaryEmail(params: {
  to: string;
  userId: string;
  recipientName: string;
  meetingId: string;
  meetingName: string;
  summary: string;
  baseUrl?: string;
}): EmailMessage {
  const meetingUrl = createAppUrl(
    `/meetings/${encodeURIComponent(params.meetingId)}`,
    params.baseUrl
  );
  const unsubscribeUrl = buildUnsubscribeUrl(params.userId, "summary", {
    baseUrl: params.baseUrl,
  });
  const safeRecipientName = redactStreamMediaUrls(params.recipientName);
  const safeMeetingName = redactStreamMediaUrls(params.meetingName);
  const excerpt = truncateExcerpt(params.summary);

  const subject = `Meeting summary ready: ${safeMeetingName}`;
  const text = [
    `Hi ${safeRecipientName},`,
    "",
    `Your summary for "${safeMeetingName}" is ready.`,
    "",
    excerpt,
    "",
    `View full summary (sign-in required): ${meetingUrl}`,
    "",
    `Manage notifications or unsubscribe: ${unsubscribeUrl}`,
  ].join("\n");

  const html = `
    <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; line-height: 1.5; color: #111827;">
      <p>Hi ${escapeHtml(safeRecipientName)},</p>
      <p>Your summary for <strong>${escapeHtml(safeMeetingName)}</strong> is ready.</p>
      <blockquote style="margin: 16px 0; padding: 12px 16px; border-left: 3px solid #6366f1; background: #f9fafb; white-space: pre-wrap;">${escapeHtml(excerpt)}</blockquote>
      <p><a href="${escapeHtml(meetingUrl)}" style="color: #4f46e5; font-weight: 600;">Open meeting summary in Integra.AI</a></p>
      <hr style="border: none; border-top: 1px solid #e5e7eb; margin: 24px 0;" />
      <p style="font-size: 12px; color: #6b7280;">Media links are omitted from email for security. <a href="${escapeHtml(unsubscribeUrl)}" style="color: #6b7280;">Unsubscribe from meeting summary emails</a>.</p>
    </div>
  `.trim();

  return {
    to: params.to,
    subject,
    text,
    html,
    headers: buildUnsubscribeHeaders(unsubscribeUrl),
  };
}

export function buildRiskAlertEmail(params: {
  to: string;
  userId: string;
  recipientName: string;
  meetingId: string;
  meetingName: string;
  highestSeverity: string;
  riskCount: number;
  summary: string;
  digestOnly: boolean;
  baseUrl?: string;
}): EmailMessage {
  const risksUrl = createAppUrl(
    `/meetings/${encodeURIComponent(params.meetingId)}?tab=summary`,
    params.baseUrl
  );
  const unsubscribeUrl = buildUnsubscribeUrl(params.userId, "risk", {
    baseUrl: params.baseUrl,
  });
  const safeRecipientName = redactStreamMediaUrls(params.recipientName);
  const safeMeetingName = redactStreamMediaUrls(params.meetingName);
  const safeSummary = truncateExcerpt(params.summary, 600);
  const severityLabel = params.highestSeverity.toUpperCase();

  const subject = params.digestOnly
    ? `[Risk Digest] ${params.riskCount} ${params.riskCount === 1 ? "finding" : "findings"} in ${safeMeetingName}`
    : `[${severityLabel} Risk] ${safeMeetingName}`;

  const intro = params.digestOnly
    ? `Here is your post-meeting risk digest for "${safeMeetingName}" (${params.riskCount} ${params.riskCount === 1 ? "finding" : "findings"}, highest severity: ${severityLabel}).`
    : `A ${severityLabel} risk alert was raised for "${safeMeetingName}" (${params.riskCount} ${params.riskCount === 1 ? "finding" : "findings"}).`;

  const text = [
    `Hi ${safeRecipientName},`,
    "",
    intro,
    "",
    safeSummary,
    "",
    `Review in Integra.AI (sign-in required): ${risksUrl}`,
    "",
    `Unsubscribe from risk alert emails: ${unsubscribeUrl}`,
  ].join("\n");

  const html = `
    <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; line-height: 1.5; color: #111827;">
      <p>Hi ${escapeHtml(safeRecipientName)},</p>
      <p>${escapeHtml(intro)}</p>
      <div style="margin: 16px 0; padding: 12px 16px; border-left: 3px solid #dc2626; background: #fef2f2; white-space: pre-wrap;">${escapeHtml(safeSummary)}</div>
      <p><a href="${escapeHtml(risksUrl)}" style="color: #dc2626; font-weight: 600;">Review risks in Integra.AI</a></p>
      <hr style="border: none; border-top: 1px solid #e5e7eb; margin: 24px 0;" />
      <p style="font-size: 12px; color: #6b7280;">Media links are omitted from email for security. <a href="${escapeHtml(unsubscribeUrl)}" style="color: #6b7280;">Unsubscribe from risk alert emails</a>.</p>
    </div>
  `.trim();

  return {
    to: params.to,
    subject,
    text,
    html,
    headers: buildUnsubscribeHeaders(unsubscribeUrl),
  };
}

export function buildUpcomingMeetingReminderEmail(params: {
  to: string;
  userId: string;
  recipientName: string;
  meetingId: string;
  meetingName: string;
  scheduledAt: Date;
  baseUrl?: string;
}): EmailMessage {
  const meetingUrl = createAppUrl(
    `/meetings/${encodeURIComponent(params.meetingId)}`,
    params.baseUrl
  );
  const unsubscribeUrl = buildUnsubscribeUrl(params.userId, "reminder", {
    baseUrl: params.baseUrl,
  });
  const safeRecipientName = redactStreamMediaUrls(params.recipientName);
  const safeMeetingName = redactStreamMediaUrls(params.meetingName);
  const scheduledIso = params.scheduledAt.toISOString();

  const subject = `Starting soon: ${safeMeetingName}`;
  const text = [
    `Hi ${safeRecipientName},`,
    "",
    `Reminder: "${safeMeetingName}" is scheduled to start at ${scheduledIso}.`,
    "",
    `Open meeting (sign-in required): ${meetingUrl}`,
    "",
    `Unsubscribe from meeting reminders: ${unsubscribeUrl}`,
  ].join("\n");

  const html = `
    <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; line-height: 1.5; color: #111827;">
      <p>Hi ${escapeHtml(safeRecipientName)},</p>
      <p>Reminder: <strong>${escapeHtml(safeMeetingName)}</strong> is scheduled to start at <strong>${escapeHtml(scheduledIso)}</strong>.</p>
      <p><a href="${escapeHtml(meetingUrl)}" style="color: #4f46e5; font-weight: 600;">Open meeting in Integra.AI</a></p>
      <hr style="border: none; border-top: 1px solid #e5e7eb; margin: 24px 0;" />
      <p style="font-size: 12px; color: #6b7280;">Media links are omitted from email for security. <a href="${escapeHtml(unsubscribeUrl)}" style="color: #6b7280;">Unsubscribe from meeting reminders</a>.</p>
    </div>
  `.trim();

  return {
    to: params.to,
    subject,
    text,
    html,
    headers: buildUnsubscribeHeaders(unsubscribeUrl),
  };
}
