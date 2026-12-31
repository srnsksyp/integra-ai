// A dedicated channel type avoids weakening permissions for existing Ask AI chats.
export const LIVE_CHAT_CHANNEL_TYPE = "live_call";
export const liveChatChannelId = (meetingId: string) => "live-" + meetingId;
