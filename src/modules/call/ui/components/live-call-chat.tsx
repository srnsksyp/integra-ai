"use client";

import { useCallback, useEffect, useState } from "react";
import { useMutation } from "@tanstack/react-query";
import { Chat, Channel, Window, MessageList, MessageInput, useCreateChatClient } from "stream-chat-react";
import type { Channel as StreamChannel } from "stream-chat";
import { liveChatChannelId, LIVE_CHAT_CHANNEL_TYPE } from "@/modules/meetings/utils/live-chat-config";
import { authClient } from "@/lib/auth-client";
import { useTRPC } from "@/trpc/client";
import "stream-chat-react/dist/css/v2/index.css";

function ConnectedChat({ meetingId, userId }: { meetingId: string; userId: string }) {
  const trpc = useTRPC();
  const { mutateAsync } = useMutation(trpc.meetings.prepareLiveChat.mutationOptions());
  const [error, setError] = useState(false);
  const [channel, setChannel] = useState<StreamChannel>();
  const tokenProvider = useCallback(async () => {
    try {
      return (await mutateAsync({ meetingId })).token;
    } catch (cause) {
      setError(true);
      throw cause;
    }
  }, [meetingId, mutateAsync]);
  const client = useCreateChatClient({
    apiKey: process.env.NEXT_PUBLIC_STREAM_CHAT_API_KEY!,
    tokenOrProvider: tokenProvider,
    userData: { id: userId },
  });
  useEffect(() => {
    if (!client) return;
    let disposed = false;
    const room = client.channel(LIVE_CHAT_CHANNEL_TYPE, liveChatChannelId(meetingId));
    void room.watch().then(() => {
      if (!disposed) setChannel(room);
      else void room.stopWatching().catch(() => {});
    }).catch(() => { if (!disposed) setError(true); });
    return () => {
      disposed = true;
      void room.stopWatching().catch(() => {});
    };
  }, [client, meetingId]);
  if (error) return <p role="alert">Chat unavailable. Close and reopen to retry.</p>;
  if (!client || !channel) return <p role="status">Connecting to chat…</p>;
  return <Chat client={client}><Channel channel={channel}><Window><MessageList /><MessageInput /></Window></Channel></Chat>;
}

export function LiveCallChat({ meetingId }: { meetingId: string }) {
  const { data } = authClient.useSession();
  return (
    <aside id="live-call-chat" aria-label="In-call chat" className="h-[40vh] min-h-0 shrink-0 overflow-hidden rounded-xl bg-white text-black sm:h-auto sm:w-80 lg:w-96">
      {data?.user ? <ConnectedChat key={meetingId + ":" + data.user.id} meetingId={meetingId} userId={data.user.id} /> : <p role="status">Loading chat session…</p>}
    </aside>
  );
}
