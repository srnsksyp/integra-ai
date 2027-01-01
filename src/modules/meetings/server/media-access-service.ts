import { createHash } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { TRPCError } from "@trpc/server";

import { db } from "@/db";
import {
  meetingAccessPolicies,
  meetingMediaAccessLogs,
  meetings,
  workspaceMembers,
} from "@/db/schema";
import { streamVideo } from "@/lib/stream-video";

import {
  redactSignedUrlsInText,
  sanitizeMediaAuditEntry,
  validateProviderAssetUrl,
  type MediaAssetType,
  type MediaAuditEntryInput,
} from "./media-access";
import {
  authorizeMediaDownloadWithDeps,
  issueSignedMediaUrlWithDeps,
  recordMediaAccessEventWithDeps,
  type MediaAccessOrchestratorDeps,
  type MediaAccessRequestContext,
} from "./media-access-orchestrator";

export function getMediaSigningSecret(): string {
  const dedicated = process.env.MEDIA_ACCESS_SIGNING_SECRET?.trim();
  if (dedicated) {
    return dedicated;
  }

  const fallback = process.env.BETTER_AUTH_SECRET?.trim();
  if (!fallback) {
    throw new Error(
      "Missing MEDIA_ACCESS_SIGNING_SECRET or BETTER_AUTH_SECRET for media access signing."
    );
  }

  return createHash("sha256")
    .update(`integra-media-access-signing-v1:${fallback}`)
    .digest("hex");
}

export function extractRequestContext(headers: Headers): MediaAccessRequestContext {
  const forwardedFor = headers.get("x-forwarded-for");
  const realIp = headers.get("x-real-ip");
  const ipAddress = forwardedFor
    ? forwardedFor.split(",")[0]?.trim() || null
    : realIp?.trim() || null;

  return {
    ipAddress,
    userAgent: headers.get("user-agent"),
  };
}

async function loadMeetingRecord(meetingId: string, actorUserId?: string) {
  const [row] = await db
    .select({
      id: meetings.id,
      userId: meetings.userId,
      workspaceRole: workspaceMembers.role,
      recordingUrl: meetings.recordingUrl,
      transcriptUrl: meetings.transcriptUrl,
      policyAllowRecording: meetingAccessPolicies.allowRecording,
      policyAllowTranscript: meetingAccessPolicies.allowTranscript,
      policyTtlSeconds: meetingAccessPolicies.ttlSeconds,
      policyVersion: meetingAccessPolicies.policyVersion,
      policyRevokedAt: meetingAccessPolicies.revokedAt,
    })
    .from(meetings)
    .leftJoin(
      meetingAccessPolicies,
      eq(meetingAccessPolicies.meetingId, meetings.id)
    )
    .innerJoin(workspaceMembers, and(eq(workspaceMembers.workspaceId, meetings.workspaceId), eq(workspaceMembers.userId, actorUserId ?? "")))
    .where(eq(meetings.id, meetingId));

  if (!row) return null;

  const hasPolicyRow = row.policyVersion !== null;

  return {
    workspaceRole: row.workspaceRole,
    meeting: {
      id: row.id,
      userId: row.userId,
      recordingUrl: row.recordingUrl,
      transcriptUrl: row.transcriptUrl,
    },
    policy: hasPolicyRow
      ? {
          allowRecording: row.policyAllowRecording ?? undefined,
          allowTranscript: row.policyAllowTranscript ?? undefined,
          ttlSeconds: row.policyTtlSeconds ?? undefined,
          policyVersion: row.policyVersion ?? undefined,
          revokedAt: row.policyRevokedAt,
        }
      : null,
  };
}

async function writeAuditLog(
  entry: ReturnType<typeof sanitizeMediaAuditEntry>
): Promise<void> {
  await db.insert(meetingMediaAccessLogs).values(entry);
}

const deps: MediaAccessOrchestratorDeps = {
  loadMeetingRecord,
  writeAuditLog,
  getSigningSecret: getMediaSigningSecret,
};

export function toMediaTRPCError(failure: {
  status: 401 | 403 | 404 | 502;
  message: string;
}): TRPCError {
  switch (failure.status) {
    case 401:
      return new TRPCError({ code: "UNAUTHORIZED", message: failure.message });
    case 403:
      return new TRPCError({ code: "FORBIDDEN", message: failure.message });
    case 404:
      return new TRPCError({ code: "NOT_FOUND", message: failure.message });
    default:
      return new TRPCError({ code: "BAD_GATEWAY", message: failure.message });
  }
}

export async function issueSignedMediaUrl(params: {
  meetingId: string;
  actorUserId: string;
  asset: MediaAssetType;
  download?: boolean;
  context?: MediaAccessRequestContext;
}) {
  const result = await issueSignedMediaUrlWithDeps(deps, params);
  if (!result.ok) {
    throw toMediaTRPCError(result);
  }
  return {
    url: result.url,
    expiresAt: result.expiresAt,
    asset: result.asset,
    policyVersion: result.policyVersion,
  };
}

export async function authorizeMediaDownload(params: {
  meetingId: string;
  asset: MediaAssetType;
  actorUserId: string | null | undefined;
  token: string | null | undefined;
  context?: MediaAccessRequestContext;
}) {
  return authorizeMediaDownloadWithDeps(deps, params);
}

export async function recordMediaAccessEvent(input: MediaAuditEntryInput) {
  await recordMediaAccessEventWithDeps(writeAuditLog, input);
}

/**
 * Attempt to refresh an expired Stream CDN asset URL from Stream Video when
 * upstream returns 401/403/404/410. Updates the stored URL if a valid newer
 * URL is returned; never logs provider URLs.
 */
export async function refreshStreamProviderUrl(
  meetingId: string,
  asset: MediaAssetType
): Promise<string | null> {
  try {
    const call = streamVideo.video.call("default", meetingId);
    let candidateUrl: string | undefined;

    if (asset === "recording") {
      const response = await call.listRecordings();
      const latest = response.recordings.at(-1);
      candidateUrl = latest?.url;
    } else {
      const response = await call.listTranscriptions();
      const latest = response.transcriptions.at(-1);
      candidateUrl = latest?.url;
    }

    const validated = validateProviderAssetUrl(candidateUrl);
    if (!validated.ok) {
      return null;
    }

    await db
      .update(meetings)
      .set(
        asset === "recording"
          ? { recordingUrl: validated.url, updatedAt: new Date() }
          : { transcriptUrl: validated.url, updatedAt: new Date() }
      )
      .where(eq(meetings.id, meetingId));

    return validated.url;
  } catch (error) {
    console.warn("Unable to refresh Stream provider media URL", {
      meetingId,
      asset,
      error: redactSignedUrlsInText(
        error instanceof Error ? error.message : String(error)
      ),
    });
    return null;
  }
}
