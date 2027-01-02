/** Everything here runs on the server, with the Stream secret. */

export const CALL_TYPE = "default";
export const CHAT_CHANNEL_TYPE = "messaging";

export const meetingCallCid = (meetingId: string) =>
  `${CALL_TYPE}:${meetingId}`;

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
