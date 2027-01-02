import { TRPCError } from "@trpc/server";
import { and, desc, eq, inArray, sql } from "drizzle-orm";

import { db } from "@/db";
import {
  meetingDecisionItems,
  meetingDeletionRequests,
  meetingShareLinks,
  meetingTasks,
  meetings,
} from "@/db/schema";
import { getPiiRedactionEnabledForUser } from "@/modules/retention/server/pii-redaction-preferences";
import {
  buildSanitizedPublicSharePayload,
  buildShareUrl,
  computeShareExpiresAt,
  evaluatePublicShareEligibility,
  generateShareToken,
  getShareLinkStatus,
  hashPasscode,
  hashShareToken,
  isValidShareTokenFormat,
  signShareAccessCookie,
  toOwnerShareLinkMetadata,
  verifyPasscode,
  verifyShareAccessCookie,
  type SanitizedPublicSharePayload,
  type ShareExpirationPreset,
} from "./share-links";
import {
  allowUnknownShareToken,
  consumePostgresRateLimit,
  releasePasscodeReservation,
  SHARE_PASSCODE_MAX_ATTEMPTS,
  SHARE_PASSCODE_WINDOW_MS,
  SHARE_VIEW_MAX_REQUESTS,
  SHARE_VIEW_WINDOW_MS,
} from "./share-rate-limit";

async function hasActiveMeetingDeletion(meetingId: string): Promise<boolean> {
  const [row] = await db
    .select({ id: meetingDeletionRequests.id })
    .from(meetingDeletionRequests)
    .where(
      and(
        eq(meetingDeletionRequests.targetMeetingId, meetingId),
        eq(meetingDeletionRequests.scope, "meeting"),
        inArray(meetingDeletionRequests.status, [
          "pending",
          "in_progress",
          "partial_failure",
        ])
      )
    )
    .limit(1);
  return Boolean(row);
}

export async function createOwnerShareLink(
  userId: string,
  input: {
    meetingId: string;
    label: string;
    expiration: ShareExpirationPreset;
    passcode?: string | null;
    includeDecisions: boolean;
    includeTasks: boolean;
  }
) {
  const [meeting] = await db
    .select({
      id: meetings.id,
      userId: meetings.userId,
      status: meetings.status,
      redactedAt: meetings.redactedAt,
      summary: meetings.summary,
    })
    .from(meetings)
    .where(and(eq(meetings.id, input.meetingId), eq(meetings.userId, userId)));

  if (!meeting) {
    throw new TRPCError({ code: "NOT_FOUND", message: "Meeting not found" });
  }

  const activeDeletion = await hasActiveMeetingDeletion(meeting.id);
  const eligibility = evaluatePublicShareEligibility({
    meeting,
    hasActiveMeetingDeletion: activeDeletion,
  });
  if (!eligibility.eligible) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message:
        eligibility.reason === "meeting_redacted"
          ? "Redacted meetings cannot be shared externally."
          : eligibility.reason === "meeting_pending_deletion"
            ? "Meetings pending deletion cannot be shared."
            : "Only completed meetings with a summary can be shared.",
    });
  }

  const token = generateShareToken();
  const tokenHash = hashShareToken(token);
  const passcodeHash = input.passcode ? hashPasscode(input.passcode) : null;
  const now = new Date();
  const expiresAt = computeShareExpiresAt(input.expiration, now);

  const [created] = await db
    .insert(meetingShareLinks)
    .values({
      meetingId: meeting.id,
      createdByUserId: userId,
      tokenHash,
      label: input.label.trim(),
      includeDecisions: input.includeDecisions,
      includeTasks: input.includeTasks,
      passcodeHash,
      expiresAt,
    })
    .returning();

  const shareUrl = buildShareUrl(token, process.env.NEXT_PUBLIC_APP_URL);

  return {
    link: toOwnerShareLinkMetadata(created, now),
    shareUrl,
    token,
  };
}

export async function listOwnerShareLinks(userId: string, meetingId: string) {
  const [meeting] = await db
    .select({ id: meetings.id })
    .from(meetings)
    .where(and(eq(meetings.id, meetingId), eq(meetings.userId, userId)));

  if (!meeting) {
    throw new TRPCError({ code: "NOT_FOUND", message: "Meeting not found" });
  }

  const rows = await db
    .select()
    .from(meetingShareLinks)
    .where(
      and(
        eq(meetingShareLinks.meetingId, meeting.id),
        eq(meetingShareLinks.createdByUserId, userId)
      )
    )
    .orderBy(desc(meetingShareLinks.createdAt), desc(meetingShareLinks.id));

  const now = new Date();
  return rows.map((row) => toOwnerShareLinkMetadata(row, now));
}

export async function revokeOwnerShareLink(
  userId: string,
  input: { meetingId: string; shareLinkId: string }
) {
  const [existing] = await db
    .select()
    .from(meetingShareLinks)
    .innerJoin(meetings, eq(meetings.id, meetingShareLinks.meetingId))
    .where(
      and(
        eq(meetingShareLinks.id, input.shareLinkId),
        eq(meetingShareLinks.meetingId, input.meetingId),
        eq(meetingShareLinks.createdByUserId, userId),
        eq(meetings.userId, userId)
      )
    );

  if (!existing) {
    throw new TRPCError({
      code: "NOT_FOUND",
      message: "Share link not found",
    });
  }

  const now = new Date();
  if (existing.meeting_share_links.revokedAt) {
    return toOwnerShareLinkMetadata(existing.meeting_share_links, now);
  }

  const [updated] = await db
    .update(meetingShareLinks)
    .set({ revokedAt: now })
    .where(
      and(
        eq(meetingShareLinks.id, input.shareLinkId),
        eq(meetingShareLinks.meetingId, input.meetingId),
        eq(meetingShareLinks.createdByUserId, userId)
      )
    )
    .returning();

  return toOwnerShareLinkMetadata(updated ?? existing.meeting_share_links, now);
}

export type PublicShareResolution =
  | { status: "unavailable"; httpStatus: 404 | 410 }
  | { status: "rate_limited" }
  | { status: "passcode_required" }
  | { status: "ok"; payload: SanitizedPublicSharePayload };

export async function resolvePublicShareLink(params: {
  token: string;
  rateLimitBucket: string;
  accessCookieValue?: string | null;
  now?: Date;
}): Promise<PublicShareResolution> {
  const now = params.now ?? new Date();
  const unavailable = () =>
    allowUnknownShareToken("view", params.rateLimitBucket, now.getTime())
      ? ({ status: "unavailable", httpStatus: 404 } as const)
      : ({ status: "rate_limited" } as const);
  if (!isValidShareTokenFormat(params.token)) return unavailable();

  const tokenHash = hashShareToken(params.token);
  const [row] = await db
    .select({
      link: meetingShareLinks,
      meeting: {
        id: meetings.id,
        userId: meetings.userId,
        name: meetings.name,
        summary: meetings.summary,
        status: meetings.status,
        endedAt: meetings.endedAt,
        redactedAt: meetings.redactedAt,
      },
    })
    .from(meetingShareLinks)
    .innerJoin(meetings, eq(meetings.id, meetingShareLinks.meetingId))
    .where(eq(meetingShareLinks.tokenHash, tokenHash))
    .limit(1);

  if (!row) return unavailable();

  const viewLimit = await consumePostgresRateLimit(db, {
    key: `share:view:${tokenHash}:${params.rateLimitBucket}`,
    windowMs: SHARE_VIEW_WINDOW_MS,
    maxRequests: SHARE_VIEW_MAX_REQUESTS,
    nowMs: now.getTime(),
  });

  if (!viewLimit.allowed) return { status: "rate_limited" };

  const linkStatus = getShareLinkStatus(row.link, now);
  if (linkStatus !== "active") {
    return { status: "unavailable", httpStatus: 410 };
  }

  const activeDeletion = await hasActiveMeetingDeletion(row.meeting.id);
  const eligibility = evaluatePublicShareEligibility({
    meeting: row.meeting,
    hasActiveMeetingDeletion: activeDeletion,
  });

  if (!eligibility.eligible) {
    return { status: "unavailable", httpStatus: 410 };
  }

  if (row.link.passcodeHash) {
    const cookieValid = verifyShareAccessCookie(
      params.accessCookieValue,
      tokenHash,
      undefined,
      now
    );
    if (!cookieValid) {
      return { status: "passcode_required" };
    }
  }

  const piiRedactionEnabled = await getPiiRedactionEnabledForUser(
    row.meeting.userId
  );

  const [decisions, tasks] = await Promise.all([
    row.link.includeDecisions
      ? db
          .select({
            type: meetingDecisionItems.type,
            text: meetingDecisionItems.text,
            status: meetingDecisionItems.status,
            ownerName: meetingDecisionItems.ownerName,
          })
          .from(meetingDecisionItems)
          .where(eq(meetingDecisionItems.meetingId, row.meeting.id))
      : Promise.resolve([]),
    row.link.includeTasks
      ? db
          .select({
            title: meetingTasks.title,
            description: meetingTasks.description,
            status: meetingTasks.status,
            priority: meetingTasks.priority,
          })
          .from(meetingTasks)
          .where(eq(meetingTasks.meetingId, row.meeting.id))
      : Promise.resolve([]),
  ]);

  let payload: SanitizedPublicSharePayload;
  try {
    payload = buildSanitizedPublicSharePayload({
      meetingName: row.meeting.name,
      summary: row.meeting.summary!,
      shareLabel: row.link.label,
      endedAt: row.meeting.endedAt,
      includeDecisions: row.link.includeDecisions,
      includeTasks: row.link.includeTasks,
      decisions,
      tasks,
      piiRedactionEnabled,
    });
  } catch {
    // Fail closed if redaction or sanitization errors.
    return { status: "unavailable", httpStatus: 410 };
  }

  await db
    .update(meetingShareLinks)
    .set({
      viewCount: sql`${meetingShareLinks.viewCount} + 1`,
      lastViewedAt: now,
    })
    .where(eq(meetingShareLinks.id, row.link.id));

  return { status: "ok", payload };
}

export async function verifyPublicSharePasscode(params: {
  token: string;
  passcode: string;
  rateLimitBucket: string;
  now?: Date;
}): Promise<
  | { ok: true; cookieValue: string }
  | { ok: false; status: 401 | 404 | 410 | 429; error: string }
> {
  const now = params.now ?? new Date();
  const throttled = {
    ok: false,
    status: 429,
    error: "Too many passcode attempts. Please try again later.",
  } as const;
  const unavailable = () =>
    allowUnknownShareToken("passcode", params.rateLimitBucket, now.getTime())
      ? ({ ok: false, status: 404, error: "Share link is unavailable." } as const)
      : throttled;
  if (!isValidShareTokenFormat(params.token)) return unavailable();

  const tokenHash = hashShareToken(params.token);
  const [row] = await db
    .select({
      link: meetingShareLinks,
      meeting: {
        id: meetings.id,
        status: meetings.status,
        redactedAt: meetings.redactedAt,
        summary: meetings.summary,
      },
    })
    .from(meetingShareLinks)
    .innerJoin(meetings, eq(meetings.id, meetingShareLinks.meetingId))
    .where(eq(meetingShareLinks.tokenHash, tokenHash))
    .limit(1);

  if (!row) return unavailable();

  if (getShareLinkStatus(row.link, now) !== "active") {
    return { ok: false, status: 410, error: "Share link is unavailable." };
  }

  const activeDeletion = await hasActiveMeetingDeletion(row.meeting.id);
  const eligibility = evaluatePublicShareEligibility({
    meeting: row.meeting,
    hasActiveMeetingDeletion: activeDeletion,
  });

  if (!eligibility.eligible) {
    return { ok: false, status: 410, error: "Share link is unavailable." };
  }

  const passcodeLimit = await consumePostgresRateLimit(db, {
    key: `share:passcode:${tokenHash}:${params.rateLimitBucket}`,
    windowMs: SHARE_PASSCODE_WINDOW_MS,
    maxRequests: SHARE_PASSCODE_MAX_ATTEMPTS,
    nowMs: now.getTime(),
  });

  if (!passcodeLimit.allowed) return throttled;

  if (!row.link.passcodeHash) {
    return {
      ok: true,
      cookieValue: signShareAccessCookie(tokenHash, undefined, now),
    };
  }

  if (!verifyPasscode(params.passcode, row.link.passcodeHash)) {
    return {
      ok: false,
      status: 401,
      error: "Incorrect passcode. Please try again.",
    };
  }

  await releasePasscodeReservation(db, passcodeLimit);
  return {
    ok: true,
    cookieValue: signShareAccessCookie(tokenHash, undefined, now),
  };
}
