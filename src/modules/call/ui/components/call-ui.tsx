
"use client";

import { useRef, useState } from "react";
import { StreamTheme, useCall } from "@stream-io/video-react-sdk";

import { CallLobby } from "./call-lobby";
import { CallActive } from "./call-active";
import { CallEnded } from "./call-ended";

interface Props {
  meetingName: string;
  agentId: string;
  agentName: string;
}

export const CallUI = ({ meetingName, agentId, agentName }: Props) => {
  const call = useCall();

  const [show, setShow] = useState<"lobby" | "call" | "ended">("lobby");
  const [isJoining, setIsJoining] = useState(false);
  const [joinError, setJoinError] = useState("");

  const joining = useRef(false);
  const leaving = useRef(false);

  const handleJoin = async () => {
    if (!call || joining.current) return;

    joining.current = true;
    setIsJoining(true);
    setJoinError("");

    try {
      await call.join();
      setShow("call");
    } catch (error) {
      console.error("Failed to join Stream call:", error);
      setJoinError("Unable to join the call. Please try again.");
    } finally {
      joining.current = false;
      setIsJoining(false);
    }
  };

  const handleLeave = async () => {
    if (!call || leaving.current) return;

    leaving.current = true;

    try {
      if (call.isCreatedByMe) {
        try {
          await call.endCall();
        } catch (error) {
          console.error("Failed to end Stream call:", error);

          try {
            await call.leave();
          } catch (leaveError) {
            console.error("Failed to leave Stream call:", leaveError);
          }
        }
      } else {
        try {
          await call.leave();
        } catch (error) {
          console.error("Failed to leave Stream call:", error);
        }
      }
    } finally {
      setShow("ended");
    }
  };

  return (
    <StreamTheme className="h-full">
      {show === "lobby" && (
        <CallLobby
          onJoin={handleJoin}
          isJoining={isJoining}
          joinError={joinError}
        />
      )}

      {show === "call" && (
        <CallActive
          onLeave={handleLeave}
          meetingName={meetingName}
          agentId={agentId}
          agentName={agentName}
        />
      )}

      {show === "ended" && <CallEnded meetingName={meetingName} />}
    </StreamTheme>
  );
};
