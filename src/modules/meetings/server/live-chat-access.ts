import { resolveEffectiveMediaPolicy, type MeetingMediaPolicy } from "./media-access";
import { shouldSkipWebhookForRetention } from "@/modules/retention/server/policy-logic";
import type { DeletionScope } from "@/modules/retention/types";

export function isLiveChatParticipant(
  status: string,
  agentId: string | null,
  userId: string,
  participants: readonly { user: { id: string } }[] | undefined,
): boolean {
  return status === "active" && !!agentId && userId !== agentId &&
    (participants ?? []).some((participant) => participant.user.id === userId);
}

export function permitsLiveChat(
  meeting: { status: string; agentId: string | null; redactedAt: Date | null; transcriptPurgedAt: Date | null; recordingPurgedAt: Date | null },
  policy: Partial<MeetingMediaPolicy> | null,
  deletionScopes: DeletionScope[],
) {
  const effective = resolveEffectiveMediaPolicy(policy);
  const retention = shouldSkipWebhookForRetention(meeting, deletionScopes);
  // Conservatively fail closed for restricted/purged meeting media, even though
  // live text replies deliberately do not fetch any recording or transcript.
  return meeting.status === "active" && !!meeting.agentId &&
    !effective.revokedAt && effective.allowTranscript && effective.allowRecording &&
    !retention.skipTranscript && !retention.skipRecording;
}

/** Stream grants are additive. Deny access if any untrusted role has grants,
 * or if a member can do more than the narrow text-chat operations. */
export function hasPrivateLiveChatGrants(grants: Record<string, string[]> | undefined) {
  if (!grants) return false;
  const member = grants.channel_member ?? [];
  const allowed = new Set(["read-channel", "create-message", "update-message-owner", "delete-message-owner", "add-links", "send-typing-events", "mark-channel-read"]);
  return member.includes("read-channel") && member.includes("create-message") &&
    member.every((grant) => allowed.has(grant)) &&
    Object.entries(grants).every(([role, permissions]) =>
      role === "channel_member" || role === "admin" || permissions.length === 0
    );
}

/** A participant may open the narrow call view, not the owner's meeting record.
 * Stream membership is explicit; mere knowledge of a meeting ID is insufficient. */
export function canOpenCallView(
  meeting: { userId: string; status: string; agentId: string | null },
  userId: string,
  members: readonly { user_id: string; deleted_at?: Date }[],
  participants: readonly { user: { id: string } }[] | undefined,
) {
  if (meeting.userId === userId) return true;
  if (!meeting.agentId || meeting.agentId === userId || !["active", "upcoming"].includes(meeting.status)) return false;
  return members.some((member) => member.user_id === userId && !member.deleted_at) ||
    isLiveChatParticipant(meeting.status, meeting.agentId, userId, participants);
}

/** Server-side authorization boundary used by the protected tRPC mutation.
 * No token is issued before verified membership, and a race with leave/revoke
 * after adding the member triggers a compensating removal. */
export async function grantLiveChatAccess<T>(deps: {
  authorize: () => Promise<boolean>;
  verifyPermissions: () => Promise<void>;
  addMember: () => Promise<void>;
  removeMember: () => Promise<void>;
  issueToken: () => T;
}): Promise<T | null> {
  if (!(await deps.authorize())) return null;
  await deps.verifyPermissions();
  if (!(await deps.authorize())) return null;
  await deps.addMember();
  try {
    if (await deps.authorize()) return deps.issueToken();
  } catch (error) {
    await deps.removeMember();
    throw error;
  }
  await deps.removeMember();
  return null;
}
