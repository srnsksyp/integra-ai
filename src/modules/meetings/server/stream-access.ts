/** Everything here runs on the server, with the Stream secret. */

export const CALL_TYPE = "default";
export const CHAT_CHANNEL_TYPE = "messaging";

export const meetingCallCid = (meetingId: string) =>
  `${CALL_TYPE}:${meetingId}`;

/**
 * The meeting a call belongs to, from the identifier Stream assigns. Call
 * custom data is set by whoever created the call, so it is not used for this.
 */
export function meetingIdFromCallCid(cid: string | undefined): string | null {
  const prefix = `${CALL_TYPE}:`;
  if (!cid?.startsWith(prefix)) return null;
  return cid.slice(prefix.length).trim() || null;
}

interface MemberCall {
  get(): Promise<{ members?: { user_id: string }[] }>;
  updateCallMembers(request: {
    update_members?: { user_id: string }[];
    remove_members?: string[];
  }): Promise<unknown>;
}

/** Make the call's member list exactly the given users. */
export async function syncCallMembers(call: MemberCall, userIds: string[]) {
  const { members = [] } = await call.get();
  const stale = members
    .map((member) => member.user_id)
    .filter((id) => !userIds.includes(id));

  await call.updateCallMembers({
    update_members: userIds.map((user_id) => ({ user_id })),
    ...(stale.length > 0 ? { remove_members: stale } : {}),
  });
}

interface ServerChannel {
  create(): Promise<{ members?: { user_id?: string }[] }>;
  addMembers(ids: string[]): Promise<unknown>;
  removeMembers(ids: string[]): Promise<unknown>;
}

interface ChannelFactory<C> {
  channel(
    type: string,
    id: string,
    data: { created_by_id: string }
  ): C;
}

/**
 * Create the meeting's chat channel on the server (a no-op if it exists) and
 * leave the owner as its only human member.
 */
export async function ensureMeetingChannel<C extends ServerChannel>(
  client: ChannelFactory<C>,
  meetingId: string,
  { ownerId, agentId }: { ownerId: string; agentId: string | null }
) {
  const channel = client.channel(CHAT_CHANNEL_TYPE, meetingId, {
    created_by_id: ownerId,
  });
  const { members = [] } = await channel.create();
  await channel.addMembers([ownerId]);

  const stale = members
    .map((member) => member.user_id)
    .filter((id): id is string => !!id && id !== ownerId && id !== agentId);
  if (stale.length > 0) await channel.removeMembers(stale);
}
