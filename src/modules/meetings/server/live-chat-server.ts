import { and, eq } from "drizzle-orm";
import { db } from "@/db";
import { agents, meetingAccessPolicies, meetings, webhookEvents } from "@/db/schema";
import { streamChat } from "@/lib/stream-chat";
import { streamVideo } from "@/lib/stream-video";
import { drizzleWebhookGuardDeps } from "@/modules/retention/server/webhook-guard";
import { grantLiveChatAccess, hasPrivateLiveChatGrants, isLiveChatParticipant, permitsLiveChat } from "./live-chat-access";
import { liveChatChannelId, LIVE_CHAT_CHANNEL_TYPE } from "../utils/live-chat-config";
import type { LiveChatContext } from "./live-chat-reply";
import { withRegularStreamRole } from "./stream-user";

export async function loadLiveChatContext(meetingId: string, userId: string): Promise<LiveChatContext | null> {
  const [row] = await db.select({ meeting: meetings, policy: meetingAccessPolicies, agent: agents })
    .from(meetings)
    .leftJoin(meetingAccessPolicies, eq(meetings.id, meetingAccessPolicies.meetingId))
    .innerJoin(agents, and(eq(meetings.agentId, agents.id), eq(meetings.userId, agents.userId)))
    .where(eq(meetings.id, meetingId));
  if (!row || row.meeting.agentId === userId || !permitsLiveChat(row.meeting, row.policy,
    await drizzleWebhookGuardDeps.listDeletionScopes(meetingId))) return null;
  const { call } = await streamVideo.video.call("default", meetingId).get();
  if (call.session?.ended_at || !isLiveChatParticipant(row.meeting.status, row.meeting.agentId, userId, call.session?.participants)) return null;
  return {
    agentId: row.agent.id,
    agentName: row.agent.name,
    instructions: row.agent.instructions,
    meetingName: row.meeting.name,
    agenda: row.meeting.agenda,
  };
}

export async function verifyLiveChatChannelType() {
  const config = await streamChat.getChannelType(LIVE_CHAT_CHANNEL_TYPE);
  if (!hasPrivateLiveChatGrants(config.grants)) {
    throw new Error("Live chat channel permissions are not configured safely");
  }
}

export async function prepareLiveChatMembership(meetingId: string, userId: string) {
  const context = await loadLiveChatContext(meetingId, userId);
  if (!context) return null;
  const channelId = liveChatChannelId(meetingId);
  const channel = streamChat.channel(LIVE_CHAT_CHANNEL_TYPE, channelId, {
    created_by_id: context.agentId,
    members: [context.agentId],
  });
  return grantLiveChatAccess({
    authorize: async () => (await loadLiveChatContext(meetingId, userId))?.agentId === context.agentId,
    verifyPermissions: verifyLiveChatChannelType,
    addMember: async () => {
      await streamChat.upsertUsers([
        withRegularStreamRole({ id: userId }),
        withRegularStreamRole({ id: context.agentId, name: context.agentName }),
      ]);
      // The marker lets leave/end skip provider calls for meetings that never used chat.
      await db.insert(webhookEvents).values({ eventId: "live-chat-room:" + meetingId }).onConflictDoNothing();
      await channel.create();
      await channel.addMembers([{ user_id: userId, channel_role: "channel_member" }]);
    },
    removeMember: async () => { await channel.removeMembers([userId]); },
    issueToken: () => {
      const now = Math.floor(Date.now() / 1000);
      return { channelId, token: streamChat.createToken(userId, now + 900, now - 60) };
    },
  });
}

export async function authorizeLiveChatMessage(meetingId: string, userId: string) {
  const context = await loadLiveChatContext(meetingId, userId);
  if (!context) return null;
  await verifyLiveChatChannelType();
  const room = streamChat.channel(LIVE_CHAT_CHANNEL_TYPE, liveChatChannelId(meetingId));
  const { members } = await room.queryMembers({ id: { $eq: userId } });
  return members.some((member) => member.user_id === userId && member.channel_role === "channel_member" && !member.banned)
    ? context : null;
}

/** No creation on leave/end, and no changes to existing post-meeting channels. */
export async function revokeLiveChatMembership(meetingId: string, userId?: string) {
  const [configured] = await db.select({ eventId: webhookEvents.eventId }).from(webhookEvents)
    .where(eq(webhookEvents.eventId, "live-chat-room:" + meetingId));
  if (!configured) return;
  const channels = await streamChat.queryChannels({
    type: LIVE_CHAT_CHANNEL_TYPE,
    id: liveChatChannelId(meetingId),
  }, [], { watch: false, state: false });
  const room = channels[0];
  if (!room) return;
  if (userId) {
    await room.removeMembers([userId]);
    return;
  }
  await room.updatePartial({ set: { frozen: true } });
  // Remove bounded pages until no members remain; clients cannot add members.
  for (let page = 0; page < 100; page++) {
    const { members } = await room.queryMembers({}, [], { limit: 100 });
    const ids = members.flatMap((member) => member.user_id ? [member.user_id] : []);
    if (!ids.length) return;
    await room.removeMembers(ids);
  }
  throw new Error("Live chat membership cleanup did not finish");
}
