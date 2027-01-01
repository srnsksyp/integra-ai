import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { z } from "zod";

/**
 * Pure policy, token-signing, URL-validation, and redaction helpers for
 * meeting recordings and transcripts (issue #219).
 *
 * Kept free of database, Next.js, and Stream SDK imports so every security
 * boundary can be unit tested directly with `node:test`.
 */

export const MEDIA_ASSET_TYPES = ["recording", "transcript"] as const;
export type MediaAssetType = (typeof MEDIA_ASSET_TYPES)[number];

export const MEDIA_ACCESS_ACTIONS = [
  "issue_url",
  "download",
  "transcript_view",
] as const;
export type MediaAccessAction = (typeof MEDIA_ACCESS_ACTIONS)[number];

export const MEDIA_ACCESS_OUTCOMES = ["allowed", "denied"] as const;
export type MediaAccessOutcome = (typeof MEDIA_ACCESS_OUTCOMES)[number];

export const WORKSPACE_MEDIA_ROLES = [
  "owner",
  "admin",
  "member",
  "viewer",
] as const;
export type WorkspaceMediaRole = (typeof WORKSPACE_MEDIA_ROLES)[number];

export const DEFAULT_ALLOWED_WORKSPACE_ROLES: readonly WorkspaceMediaRole[] = [
  "owner",
  "admin",
  "member",
];

export const DEFAULT_MEDIA_URL_TTL_SECONDS = 300;
export const MIN_MEDIA_URL_TTL_SECONDS = 60;
export const MAX_MEDIA_URL_TTL_SECONDS = 3600;

export interface MeetingMediaPolicy {
  allowRecording: boolean;
  allowTranscript: boolean;
  ttlSeconds: number;
  policyVersion: number;
  revokedAt: Date | null;
}

export const DEFAULT_MEDIA_POLICY: MeetingMediaPolicy = {
  allowRecording: true,
  allowTranscript: true,
  ttlSeconds: DEFAULT_MEDIA_URL_TTL_SECONDS,
  policyVersion: 1,
  revokedAt: null,
};

export const updateMediaPolicyInputSchema = z.object({
  meetingId: z.string().min(1),
  allowRecording: z.boolean().optional(),
  allowTranscript: z.boolean().optional(),
  ttlSeconds: z
    .number()
    .int()
    .min(MIN_MEDIA_URL_TTL_SECONDS)
    .max(MAX_MEDIA_URL_TTL_SECONDS)
    .optional(),
  revoked: z.boolean().optional(),
});

export type UpdateMediaPolicyPatch = Omit<
  z.infer<typeof updateMediaPolicyInputSchema>,
  "meetingId"
>;

export function clampMediaTtlSeconds(ttlSeconds: number): number {
  if (!Number.isFinite(ttlSeconds)) {
    return DEFAULT_MEDIA_URL_TTL_SECONDS;
  }
  const rounded = Math.trunc(ttlSeconds);
  return Math.min(
    MAX_MEDIA_URL_TTL_SECONDS,
    Math.max(MIN_MEDIA_URL_TTL_SECONDS, rounded)
  );
}

export function resolveEffectiveMediaPolicy(
  row?: Partial<MeetingMediaPolicy> | null
): MeetingMediaPolicy {
  if (!row) {
    return { ...DEFAULT_MEDIA_POLICY };
  }

  return {
    allowRecording: row.allowRecording ?? DEFAULT_MEDIA_POLICY.allowRecording,
    allowTranscript:
      row.allowTranscript ?? DEFAULT_MEDIA_POLICY.allowTranscript,
    ttlSeconds: clampMediaTtlSeconds(
      row.ttlSeconds ?? DEFAULT_MEDIA_POLICY.ttlSeconds
    ),
    policyVersion:
      typeof row.policyVersion === "number" &&
      Number.isInteger(row.policyVersion) &&
      row.policyVersion >= 1
        ? row.policyVersion
        : DEFAULT_MEDIA_POLICY.policyVersion,
    revokedAt: row.revokedAt ?? null,
  };
}

/**
 * Compute updated policy fields and always increment `policyVersion` so any
 * previously minted signed URLs are invalidated after a policy change.
 */
export function computeUpdatedMediaPolicy(
  current: MeetingMediaPolicy,
  patch: UpdateMediaPolicyPatch,
  now: Date = new Date()
): MeetingMediaPolicy {
  let revokedAt = current.revokedAt;
  if (patch.revoked === true) {
    revokedAt = current.revokedAt ?? now;
  } else if (patch.revoked === false) {
    revokedAt = null;
  }

  return {
    allowRecording: patch.allowRecording ?? current.allowRecording,
    allowTranscript: patch.allowTranscript ?? current.allowTranscript,
    ttlSeconds:
      patch.ttlSeconds !== undefined
        ? clampMediaTtlSeconds(patch.ttlSeconds)
        : current.ttlSeconds,
    policyVersion: current.policyVersion + 1,
    revokedAt,
  };
}

function isDisallowedHostname(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");

  if (
    !host ||
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host === "0.0.0.0" ||
    host === "::" ||
    host === "::1"
  ) {
    return true;
  }

  // Reject IPv6 link-local / unique-local addresses and IPv4-mapped loopback.
  if (
    host.startsWith("fe80:") ||
    (host.includes(":") && (host.startsWith("fc") || host.startsWith("fd"))) ||
    host.startsWith("::ffff:")
  ) {
    return true;
  }

  // Reject private, loopback, CGNAT, benchmark, and link-local IPv4 ranges.
  const ipv4Match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (ipv4Match) {
    const [, aStr, bStr] = ipv4Match;
    const a = Number(aStr);
    const b = Number(bStr);
    if (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 198 && (b === 18 || b === 19))
    ) {
      return true;
    }
  }

  return false;
}

export type ProviderUrlValidationResult =
  | { ok: true; url: string }
  | { ok: false; reason: string };

/**
 * Validate a stored Stream/provider media URL before storing or proxying it.
 * Enforces HTTPS, forbids embedded credentials, and blocks local/private hosts.
 */
export function validateProviderAssetUrl(
  rawUrl: string | null | undefined,
  options?: { allowHttp?: boolean }
): ProviderUrlValidationResult {
  const trimmed = typeof rawUrl === "string" ? rawUrl.trim() : "";
  if (!trimmed) {
    return { ok: false, reason: "empty_url" };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, reason: "malformed_url" };
  }

  const allowedProtocols = options?.allowHttp
    ? ["https:", "http:"]
    : ["https:"];
  if (!allowedProtocols.includes(parsed.protocol)) {
    return { ok: false, reason: "disallowed_protocol" };
  }

  if (parsed.username || parsed.password) {
    return { ok: false, reason: "embedded_credentials" };
  }

  if (isDisallowedHostname(parsed.hostname)) {
    return { ok: false, reason: "disallowed_host" };
  }

  return { ok: true, url: parsed.toString() };
}

export type MediaAccessDenialReason =
  | "unauthorized"
  | "meeting_not_found"
  | "forbidden"
  | "policy_revoked"
  | "recording_disabled"
  | "transcript_disabled"
  | "asset_missing"
  | "invalid_provider_url"
  | "invalid_token"
  | "token_expired"
  | "user_mismatch"
  | "policy_changed";

export interface MeetingAccessTarget {
  id: string;
  userId: string;
  recordingUrl?: string | null;
  transcriptUrl?: string | null;
}

export type MediaAccessEvaluation =
  | {
      allowed: true;
      policy: MeetingMediaPolicy;
      providerUrl: string;
      role: WorkspaceMediaRole;
    }
  | {
      allowed: false;
      status: 401 | 403 | 404 | 502;
      reason: MediaAccessDenialReason;
      message: string;
      policy: MeetingMediaPolicy | null;
    };

/**
 * Evaluate whether `actorUserId` may access `asset` for `meeting` under
 * `policy`. Currently meetings are personal resources (`actorUserId ===
 * meeting.userId`), while `workspaceRole` supports verified workspace role
 * evaluation without inferring cross-user access when omitted.
 */
export function evaluateMediaAccess(input: {
  actorUserId: string | null | undefined;
  meeting: MeetingAccessTarget | null | undefined;
  policy?: Partial<MeetingMediaPolicy> | null;
  asset: MediaAssetType;
  workspaceRole?: WorkspaceMediaRole | null;
  allowedRoles?: readonly WorkspaceMediaRole[];
}): MediaAccessEvaluation {
  if (!input.actorUserId) {
    return {
      allowed: false,
      status: 401,
      reason: "unauthorized",
      message: "Authentication is required to access meeting media.",
      policy: null,
    };
  }

  if (!input.meeting) {
    return {
      allowed: false,
      status: 404,
      reason: "meeting_not_found",
      message: "Meeting not found.",
      policy: null,
    };
  }

  const effectivePolicy = resolveEffectiveMediaPolicy(input.policy);
  const allowedRoles = input.allowedRoles ?? DEFAULT_ALLOWED_WORKSPACE_ROLES;
  const effectiveRole: WorkspaceMediaRole | null =
    input.workspaceRole !== undefined ? input.workspaceRole :
      input.actorUserId === input.meeting.userId ? "owner" : null;

  if (!effectiveRole || !allowedRoles.includes(effectiveRole)) {
    return {
      allowed: false,
      status: 403,
      reason: "forbidden",
      message: "You do not have permission to access this meeting's media.",
      policy: effectivePolicy,
    };
  }

  if (effectivePolicy.revokedAt !== null) {
    return {
      allowed: false,
      status: 403,
      reason: "policy_revoked",
      message: "Media access has been revoked for this meeting.",
      policy: effectivePolicy,
    };
  }

  if (input.asset === "recording" && !effectivePolicy.allowRecording) {
    return {
      allowed: false,
      status: 403,
      reason: "recording_disabled",
      message: "Recording access is disabled by meeting policy.",
      policy: effectivePolicy,
    };
  }

  if (input.asset === "transcript" && !effectivePolicy.allowTranscript) {
    return {
      allowed: false,
      status: 403,
      reason: "transcript_disabled",
      message: "Transcript access is disabled by meeting policy.",
      policy: effectivePolicy,
    };
  }

  const rawUrl =
    input.asset === "recording"
      ? input.meeting.recordingUrl
      : input.meeting.transcriptUrl;

  if (!rawUrl || !rawUrl.trim()) {
    return {
      allowed: false,
      status: 404,
      reason: "asset_missing",
      message:
        input.asset === "recording"
          ? "Recording is not available for this meeting."
          : "Transcript is not available for this meeting.",
      policy: effectivePolicy,
    };
  }

  const validated = validateProviderAssetUrl(rawUrl);
  if (!validated.ok) {
    return {
      allowed: false,
      status: 502,
      reason: "invalid_provider_url",
      message: "Stored provider media URL is invalid.",
      policy: effectivePolicy,
    };
  }

  return {
    allowed: true,
    policy: effectivePolicy,
    providerUrl: validated.url,
    role: effectiveRole,
  };
}

const tokenPayloadSchema = z.object({
  jti: z.string().min(1),
  mid: z.string().min(1),
  uid: z.string().min(1),
  asset: z.enum(MEDIA_ASSET_TYPES),
  pv: z.number().int().min(1),
  iat: z.number().int().min(0),
  exp: z.number().int().min(0),
});

export type MediaAccessTokenPayload = z.infer<typeof tokenPayloadSchema>;

function signPayloadSegment(payloadSegment: string, secret: string): string {
  return createHmac("sha256", secret)
    .update(payloadSegment)
    .digest("base64url");
}

export function signMediaAccessToken(params: {
  meetingId: string;
  userId: string;
  asset: MediaAssetType;
  policyVersion: number;
  ttlSeconds?: number;
  secret: string;
  nowMs?: number;
}): {
  token: string;
  tokenId: string;
  expiresAt: Date;
} {
  if (!params.secret) {
    throw new Error("Media access signing secret is not configured.");
  }

  const nowSeconds = Math.floor((params.nowMs ?? Date.now()) / 1000);
  const ttlSeconds = clampMediaTtlSeconds(
    params.ttlSeconds ?? DEFAULT_MEDIA_URL_TTL_SECONDS
  );
  const tokenId = randomBytes(12).toString("base64url");

  const payload: MediaAccessTokenPayload = {
    jti: tokenId,
    mid: params.meetingId,
    uid: params.userId,
    asset: params.asset,
    pv: params.policyVersion,
    iat: nowSeconds,
    exp: nowSeconds + ttlSeconds,
  };

  const payloadSegment = Buffer.from(JSON.stringify(payload), "utf8").toString(
    "base64url"
  );
  const signatureSegment = signPayloadSegment(payloadSegment, params.secret);

  return {
    token: `${payloadSegment}.${signatureSegment}`,
    tokenId,
    expiresAt: new Date(payload.exp * 1000),
  };
}

export type VerifyMediaTokenResult =
  | { valid: true; payload: MediaAccessTokenPayload }
  | {
      valid: false;
      status: 403;
      reason:
        | "invalid_token"
        | "token_expired"
        | "user_mismatch"
        | "policy_changed";
      message: string;
      tokenId?: string;
    };

export function verifyMediaAccessToken(params: {
  token: string | null | undefined;
  expectedMeetingId: string;
  expectedAsset: MediaAssetType;
  expectedUserId: string;
  currentPolicyVersion: number;
  secret: string;
  nowMs?: number;
}): VerifyMediaTokenResult {
  if (!params.secret) {
    throw new Error("Media access signing secret is not configured.");
  }

  const rawToken = typeof params.token === "string" ? params.token.trim() : "";
  const parts = rawToken.split(".");
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    return {
      valid: false,
      status: 403,
      reason: "invalid_token",
      message: "Invalid media access token.",
    };
  }

  const [payloadSegment, signatureSegment] = parts;
  const expectedSignature = signPayloadSegment(payloadSegment, params.secret);

  const providedBuf = Buffer.from(signatureSegment, "utf8");
  const expectedBuf = Buffer.from(expectedSignature, "utf8");
  if (
    providedBuf.length !== expectedBuf.length ||
    !timingSafeEqual(providedBuf, expectedBuf)
  ) {
    return {
      valid: false,
      status: 403,
      reason: "invalid_token",
      message: "Invalid media access signature.",
    };
  }

  let parsedPayload: unknown;
  try {
    parsedPayload = JSON.parse(
      Buffer.from(payloadSegment, "base64url").toString("utf8")
    );
  } catch {
    return {
      valid: false,
      status: 403,
      reason: "invalid_token",
      message: "Malformed media access token.",
    };
  }

  const validated = tokenPayloadSchema.safeParse(parsedPayload);
  if (!validated.success) {
    return {
      valid: false,
      status: 403,
      reason: "invalid_token",
      message: "Invalid media access claims.",
    };
  }

  const payload = validated.data;

  if (
    payload.mid !== params.expectedMeetingId ||
    payload.asset !== params.expectedAsset
  ) {
    return {
      valid: false,
      status: 403,
      reason: "invalid_token",
      message: "Media access token does not match the requested resource.",
      tokenId: payload.jti,
    };
  }

  if (payload.uid !== params.expectedUserId) {
    return {
      valid: false,
      status: 403,
      reason: "user_mismatch",
      message: "Media access token belongs to another user.",
      tokenId: payload.jti,
    };
  }

  const nowSeconds = Math.floor((params.nowMs ?? Date.now()) / 1000);
  if (payload.exp <= nowSeconds) {
    return {
      valid: false,
      status: 403,
      reason: "token_expired",
      message: "Media access link has expired. Request a fresh link.",
      tokenId: payload.jti,
    };
  }

  if (payload.pv !== params.currentPolicyVersion) {
    return {
      valid: false,
      status: 403,
      reason: "policy_changed",
      message:
        "Media access link is no longer valid because the meeting policy changed.",
      tokenId: payload.jti,
    };
  }

  return { valid: true, payload };
}

export function buildSignedMediaProxyPath(
  meetingId: string,
  asset: MediaAssetType,
  token: string,
  options?: { download?: boolean }
): string {
  const query = new URLSearchParams({ token });
  if (options?.download) {
    query.set("download", "1");
  }
  return `/api/meetings/${encodeURIComponent(meetingId)}/media/${asset}?${query.toString()}`;
}

export type RedactedMeetingMedia<
  T extends { recordingUrl?: string | null; transcriptUrl?: string | null },
> = Omit<T, "recordingUrl" | "transcriptUrl"> & {
  recordingUrl: null;
  transcriptUrl: null;
  hasRecording: boolean;
  hasTranscript: boolean;
};

/**
 * Strip raw external Stream CDN URLs from meeting records sent to clients
 * while preserving boolean availability indicators.
 */
export function redactMeetingMediaFields<
  T extends { recordingUrl?: string | null; transcriptUrl?: string | null },
>(meeting: T): RedactedMeetingMedia<T> {
  return {
    ...meeting,
    recordingUrl: null,
    transcriptUrl: null,
    hasRecording: Boolean(meeting.recordingUrl?.trim()),
    hasTranscript: Boolean(meeting.transcriptUrl?.trim()),
  };
}

/**
 * Strip signed proxy tokens and external URLs from arbitrary log strings so
 * signed links and provider URLs are never written to logs.
 */
export function redactSignedUrlsInText(text: string): string {
  return text
    .replace(/([?&]token=)[^&\s"']+/gi, "$1[REDACTED]")
    .replace(/https?:\/\/[^\s"']+/gi, "[REDACTED_URL]");
}

export interface MediaAuditEntryInput {
  meetingExists: boolean;
  targetMeetingId: string;
  actorUserId?: string | null;
  assetType: MediaAssetType;
  action: MediaAccessAction;
  outcome: MediaAccessOutcome;
  denialReason?: string | null;
  policyVersion?: number | null;
  tokenId?: string | null;
  ipAddress?: string | null;
  userAgent?: string | null;
}

export function sanitizeMediaAuditEntry(input: MediaAuditEntryInput) {
  const sanitizedReason = input.denialReason
    ? redactSignedUrlsInText(input.denialReason).slice(0, 120)
    : null;
  const sanitizedUserAgent = input.userAgent
    ? redactSignedUrlsInText(input.userAgent).slice(0, 200)
    : null;
  const sanitizedIp = input.ipAddress
    ? input.ipAddress.trim().slice(0, 64)
    : null;

  return {
    meetingId: input.meetingExists ? input.targetMeetingId : null,
    targetMeetingId: input.targetMeetingId,
    actorUserId: input.actorUserId ?? null,
    assetType: input.assetType,
    action: input.action,
    outcome: input.outcome,
    denialReason: sanitizedReason,
    policyVersion: input.policyVersion ?? null,
    tokenId: input.tokenId ? input.tokenId.slice(0, 64) : null,
    ipAddress: sanitizedIp,
    userAgent: sanitizedUserAgent,
  };
}
