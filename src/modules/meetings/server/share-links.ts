import {
  createHash,
  createHmac,
  randomBytes,
  scryptSync,
  timingSafeEqual,
} from "node:crypto";
import { z } from "zod";

import { redactPiiText } from "@/lib/pii-redaction";
import { redactSignedUrlsInText } from "./media-access";

/**
 * Pure cryptographic, expiration, policy-evaluation, and PII-sanitization
 * helpers for revocable external meeting summary share links (issue #362).
 */

export const SHARE_EXPIRATION_PRESETS = ["24h", "7d", "30d", "never"] as const;
export type ShareExpirationPreset = (typeof SHARE_EXPIRATION_PRESETS)[number];

export const MAX_SHARE_LABEL_LENGTH = 80;
export const MIN_PASSCODE_LENGTH = 4;
export const MAX_PASSCODE_LENGTH = 64;

const SHARE_TOKEN_BYTES = 32; // 256 bits
const SHARE_TOKEN_PATTERN = /^[A-Za-z0-9_-]{32,128}$/;

const SCRYPT_N = 16_384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const SCRYPT_KEY_BYTES = 32;
const SCRYPT_SALT_BYTES = 16;
const SCRYPT_MAXMEM = 32 * 1024 * 1024;
const SCRYPT_HASH_PATTERN =
  /^scrypt\$(\d+)\$(\d+)\$(\d+)\$([0-9a-f]{32})\$([0-9a-f]{64})$/;

export const SHARE_SESSION_TTL_SECONDS = 15 * 60;
export const SHARE_COOKIE_NAME = "integra_share_access";

export const createShareLinkInputSchema = z.object({
  meetingId: z.string().trim().min(1, "Meeting ID is required"),
  label: z
    .string()
    .trim()
    .min(1, "Link label is required")
    .max(
      MAX_SHARE_LABEL_LENGTH,
      `Link label must be at most ${MAX_SHARE_LABEL_LENGTH} characters`
    ),
  expiration: z.enum(SHARE_EXPIRATION_PRESETS),
  passcode: z
    .string()
    .trim()
    .min(
      MIN_PASSCODE_LENGTH,
      `Passcode must be at least ${MIN_PASSCODE_LENGTH} characters`
    )
    .max(
      MAX_PASSCODE_LENGTH,
      `Passcode must be at most ${MAX_PASSCODE_LENGTH} characters`
    )
    .nullable()
    .optional(),
  includeDecisions: z.boolean().default(false),
  includeTasks: z.boolean().default(false),
});

export const listShareLinksInputSchema = z.object({
  meetingId: z.string().trim().min(1, "Meeting ID is required"),
});

export const revokeShareLinkInputSchema = z.object({
  meetingId: z.string().trim().min(1, "Meeting ID is required"),
  shareLinkId: z.string().trim().min(1, "Share link ID is required"),
});

export function generateShareToken(): string {
  return randomBytes(SHARE_TOKEN_BYTES).toString("base64url");
}

export function isValidShareTokenFormat(
  token: unknown
): token is string {
  return typeof token === "string" && SHARE_TOKEN_PATTERN.test(token);
}

export function hashShareToken(token: string): string {
  if (!isValidShareTokenFormat(token)) {
    throw new Error("Invalid share token format");
  }
  return createHash("sha256").update(token, "utf8").digest("hex");
}

export function hashPasscode(passcode: string): string {
  if (typeof passcode !== "string") {
    throw new Error("Passcode must be a string");
  }
  const normalized = passcode.trim();
  if (
    normalized.length < MIN_PASSCODE_LENGTH ||
    normalized.length > MAX_PASSCODE_LENGTH
  ) {
    throw new Error("Passcode length out of bounds");
  }

  const salt = randomBytes(SCRYPT_SALT_BYTES);
  const derived = scryptSync(normalized, salt, SCRYPT_KEY_BYTES, {
    N: SCRYPT_N,
    r: SCRYPT_R,
    p: SCRYPT_P,
    maxmem: SCRYPT_MAXMEM,
  });

  return `scrypt$${SCRYPT_N}$${SCRYPT_R}$${SCRYPT_P}$${salt.toString("hex")}$${derived.toString("hex")}`;
}

export function verifyPasscode(
  passcode: unknown,
  storedHash: unknown
): boolean {
  if (typeof passcode !== "string" || typeof storedHash !== "string") {
    return false;
  }

  const normalized = passcode.trim();
  if (
    normalized.length < MIN_PASSCODE_LENGTH ||
    normalized.length > MAX_PASSCODE_LENGTH
  ) {
    return false;
  }

  const match = SCRYPT_HASH_PATTERN.exec(storedHash);
  if (!match) {
    return false;
  }

  const n = Number(match[1]);
  const r = Number(match[2]);
  const p = Number(match[3]);
  const saltHex = match[4];
  const expectedHex = match[5];

  // Bound scrypt cost parameters to prevent CPU/memory DoS on malformed hashes.
  if (
    !Number.isInteger(n) ||
    !Number.isInteger(r) ||
    !Number.isInteger(p) ||
    n < 1024 ||
    n > 65_536 ||
    r < 1 ||
    r > 16 ||
    p < 1 ||
    p > 4
  ) {
    return false;
  }

  try {
    const salt = Buffer.from(saltHex, "hex");
    const expected = Buffer.from(expectedHex, "hex");
    const derived = scryptSync(normalized, salt, expected.length, {
      N: n,
      r,
      p,
      maxmem: SCRYPT_MAXMEM,
    });

    if (derived.length !== expected.length) {
      return false;
    }

    return timingSafeEqual(derived, expected);
  } catch {
    return false;
  }
}

export function computeShareExpiresAt(
  preset: ShareExpirationPreset,
  now: Date = new Date()
): Date | null {
  const baseMs = now.getTime();
  switch (preset) {
    case "24h":
      return new Date(baseMs + 24 * 60 * 60 * 1000);
    case "7d":
      return new Date(baseMs + 7 * 24 * 60 * 60 * 1000);
    case "30d":
      return new Date(baseMs + 30 * 24 * 60 * 60 * 1000);
    case "never":
      return null;
  }
}

export function isShareLinkExpired(
  expiresAt: Date | string | null | undefined,
  now: Date = new Date()
): boolean {
  if (!expiresAt) return false;
  const expiry = expiresAt instanceof Date ? expiresAt : new Date(expiresAt);
  if (Number.isNaN(expiry.getTime())) return true;
  return now.getTime() >= expiry.getTime();
}

export type ShareLinkStatus = "active" | "expired" | "revoked";

export function getShareLinkStatus(
  link: {
    revokedAt: Date | string | null | undefined;
    expiresAt: Date | string | null | undefined;
  },
  now: Date = new Date()
): ShareLinkStatus {
  if (link.revokedAt) {
    return "revoked";
  }
  if (isShareLinkExpired(link.expiresAt, now)) {
    return "expired";
  }
  return "active";
}

export function toOwnerShareLinkMetadata(row: {
  id: string;
  meetingId: string;
  label: string;
  includeDecisions: boolean;
  includeTasks: boolean;
  passcodeHash: string | null;
  expiresAt: Date | null;
  revokedAt: Date | null;
  viewCount: number;
  lastViewedAt: Date | null;
  createdAt: Date;
}, now: Date = new Date()) {
  return {
    id: row.id,
    meetingId: row.meetingId,
    label: row.label,
    includeDecisions: row.includeDecisions,
    includeTasks: row.includeTasks,
    hasPasscode: Boolean(row.passcodeHash),
    status: getShareLinkStatus(row, now),
    expiresAt: row.expiresAt,
    revokedAt: row.revokedAt,
    viewCount: row.viewCount,
    lastViewedAt: row.lastViewedAt,
    createdAt: row.createdAt,
  };
}

export function buildShareUrl(token: string, origin?: string | null): string {
  const path = `/share/${encodeURIComponent(token)}`;
  if (!origin) return path;
  try {
    const parsed = new URL(origin);
    if (parsed.protocol === "http:" || parsed.protocol === "https:") {
      return `${parsed.origin}${path}`;
    }
  } catch {
    // Fall back to relative path when configured origin is invalid.
  }
  return path;
}

export function getShareSessionSecret(): string {
  const dedicated = process.env.SHARE_LINK_SESSION_SECRET?.trim();
  if (dedicated) return dedicated;

  const fallback = process.env.BETTER_AUTH_SECRET?.trim();
  if (fallback) {
    return createHash("sha256")
      .update(`integra-share-session-v1:${fallback}`)
      .digest("hex");
  }

  throw new Error(
    "Missing SHARE_LINK_SESSION_SECRET or BETTER_AUTH_SECRET for share passcode sessions."
  );
}

export function signShareAccessCookie(
  tokenHash: string,
  secret: string = getShareSessionSecret(),
  now: Date = new Date(),
  ttlSeconds: number = SHARE_SESSION_TTL_SECONDS
): string {
  const expSec = Math.floor(now.getTime() / 1000) + ttlSeconds;
  const payload = `${tokenHash}.${expSec}`;
  const sig = createHmac("sha256", secret)
    .update(`share-passcode-v1:${payload}`)
    .digest("hex");
  return `${payload}.${sig}`;
}

export function verifyShareAccessCookie(
  cookieValue: string | undefined | null,
  expectedTokenHash: string,
  secret: string = getShareSessionSecret(),
  now: Date = new Date()
): boolean {
  if (typeof cookieValue !== "string" || !cookieValue) return false;
  const parts = cookieValue.split(".");
  if (parts.length !== 3) return false;

  const [tokenHash, expStr, providedSig] = parts;
  if (tokenHash !== expectedTokenHash) return false;

  const expSec = Number(expStr);
  if (!Number.isSafeInteger(expSec) || Math.floor(now.getTime() / 1000) >= expSec) {
    return false;
  }

  if (!/^[0-9a-f]{64}$/.test(providedSig)) {
    return false;
  }

  const expectedSig = createHmac("sha256", secret)
    .update(`share-passcode-v1:${tokenHash}.${expStr}`)
    .digest("hex");

  const providedBuf = Buffer.from(providedSig, "hex");
  const expectedBuf = Buffer.from(expectedSig, "hex");
  if (providedBuf.length !== expectedBuf.length) {
    return false;
  }

  return timingSafeEqual(providedBuf, expectedBuf);
}

export function evaluatePublicShareEligibility(params: {
  meeting: {
    status: string;
    redactedAt: Date | null;
    summary: string | null;
  } | null;
  hasActiveMeetingDeletion?: boolean;
}): { eligible: true } | { eligible: false; reason: string } {
  const { meeting, hasActiveMeetingDeletion } = params;
  if (!meeting) {
    return { eligible: false, reason: "meeting_not_found" };
  }
  if (meeting.status !== "completed") {
    return { eligible: false, reason: "meeting_not_completed" };
  }
  if (meeting.redactedAt) {
    return { eligible: false, reason: "meeting_redacted" };
  }
  if (hasActiveMeetingDeletion) {
    return { eligible: false, reason: "meeting_pending_deletion" };
  }
  if (!meeting.summary || meeting.summary.trim().length === 0) {
    return { eligible: false, reason: "summary_unavailable" };
  }
  return { eligible: true };
}

export interface PublicShareDecisionItem {
  type: "decision" | "question";
  text: string;
  status: string;
  ownerName: string | null;
}

export interface PublicShareTaskItem {
  title: string;
  description: string | null;
  status: string;
  priority: string;
}

export interface SanitizedPublicSharePayload {
  meetingTitle: string;
  summary: string;
  shareLabel: string;
  completedAt: string | null;
  redacted: boolean;
  includeDecisions: boolean;
  includeTasks: boolean;
  decisions: PublicShareDecisionItem[];
  tasks: PublicShareTaskItem[];
}

function sanitizePublicText(
  value: string,
  piiRedactionEnabled: boolean
): string {
  const noSignedUrls = redactSignedUrlsInText(value).replace(
    /\/\/[^\s"'<>()[\]]+/g,
    "[REDACTED_URL]"
  );
  return piiRedactionEnabled ? redactPiiText(noSignedUrls) : noSignedUrls;
}

/**
 * Constructs an explicitly allowlisted, sanitized public payload.
 * Fails closed if sanitization throws so unredacted content is never exposed.
 */
export function buildSanitizedPublicSharePayload(params: {
  meetingName: string;
  summary: string;
  shareLabel: string;
  endedAt: Date | string | null;
  includeDecisions: boolean;
  includeTasks: boolean;
  decisions: ReadonlyArray<{
    type: "decision" | "question";
    text: string;
    status: string;
    ownerName: string | null;
  }>;
  tasks: ReadonlyArray<{
    title: string;
    description: string | null;
    status: string;
    priority: string;
  }>;
  piiRedactionEnabled: boolean;
}): SanitizedPublicSharePayload {
  const sanitize = (text: string) =>
    sanitizePublicText(text, params.piiRedactionEnabled);

  const decisions: PublicShareDecisionItem[] = params.includeDecisions
    ? params.decisions.map((item) => ({
        type: item.type,
        text: sanitize(item.text),
        status: item.status,
        ownerName: item.ownerName ? sanitize(item.ownerName) : null,
      }))
    : [];

  const tasks: PublicShareTaskItem[] = params.includeTasks
    ? params.tasks.map((task) => ({
        title: sanitize(task.title),
        description: task.description ? sanitize(task.description) : null,
        status: task.status,
        priority: task.priority,
      }))
    : [];

  let completedAt: string | null = null;
  if (params.endedAt) {
    const parsed =
      params.endedAt instanceof Date ? params.endedAt : new Date(params.endedAt);
    if (!Number.isNaN(parsed.getTime())) {
      completedAt = parsed.toISOString();
    }
  }

  return {
    meetingTitle: sanitize(params.meetingName),
    summary: sanitize(params.summary),
    shareLabel: sanitize(params.shareLabel),
    completedAt,
    redacted: params.piiRedactionEnabled,
    includeDecisions: params.includeDecisions,
    includeTasks: params.includeTasks,
    decisions,
    tasks,
  };
}
