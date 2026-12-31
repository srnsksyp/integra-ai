"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import { useRouter } from "next/navigation";
import Image from "next/image";
import { KeyboardIcon } from "lucide-react";

import {
  CallControls,
  SpeakerLayout,
  useCall,
  useCallStateHooks,
} from "@stream-io/video-react-sdk";

import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";

import { formatCallDuration } from "../../utils/call-duration";
import {
  isNewLiveCaption,
  type LiveCaption,
} from "../../utils/live-captions";
import { LiveCallChat } from "./live-call-chat";
import { LiveCaptionsPanel } from "./live-captions-panel";

interface Props {
  onLeave: () => Promise<void>;
  meetingName: string;
  agentId: string;
  agentName: string;
}

const StatusBadge = ({
  children,
  className,
  label,
}: {
  children: ReactNode;
  className: string;
  label: string;
}) => (
  <span
    aria-label={label}
    className={`inline-flex shrink-0 items-center gap-1.5 rounded-full border border-white/10 px-2.5 py-1 text-xs font-medium ${className}`}
  >
    {children}
  </span>
);

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
  if (target.isContentEditable) return true;
  return Boolean(
    target.closest(
      "[contenteditable='true'], [role='combobox'], [role='listbox']"
    )
  );
}

const CALL_SHORTCUTS: ReadonlyArray<{ keys: string; description: string }> = [
  { keys: "m", description: "Toggle microphone mute / unmute" },
  { keys: "c", description: "Toggle live captions panel" },
  { keys: "?", description: "Open keyboard shortcuts help" },
];

export const CallActive = ({
  onLeave,
  meetingName,
  agentId,
  agentName,
}: Props) => {
  const router = useRouter();
  const call = useCall();
  const {
    useParticipants,
    useCallSession,
    useIsCallRecordingInProgress,
    useIsCallTranscribingInProgress,
  } = useCallStateHooks();

  const participants = useParticipants();
  const session = useCallSession();
  const isRecording = useIsCallRecordingInProgress();
  const isTranscribing = useIsCallTranscribingInProgress();
  const [elapsedSeconds, setElapsedSeconds] = useState(0);
  const [chatOpen, setChatOpen] = useState(false);
  const [captionsOpen, setCaptionsOpen] = useState(false);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [shortcutAnnouncement, setShortcutAnnouncement] = useState("");
  const [captions, setCaptions] = useState<LiveCaption[]>([]);
  const lastFocusedRef = useRef<HTMLElement | null>(null);
  const seenCaptionKeys = useRef(new Set<string>());
  const mountedAt = useRef(Date.now());

  useEffect(() => {
    seenCaptionKeys.current.clear();
    setCaptions([]);
    if (!call) return;

    let subscribed = true;
    const unsubscribe = call.on("call.closed_caption", (event) => {
      if (!subscribed) return;

      const { closed_caption: caption } = event;
      const speakerId =
        typeof caption.speaker_id === "string" ? caption.speaker_id : "";
      const startTime =
        typeof caption.start_time === "string" ? caption.start_time : "";
      const endTime =
        typeof caption.end_time === "string" ? caption.end_time : "";
      const text = typeof caption.text === "string" ? caption.text : "";
      const liveCaption: LiveCaption = {
        speakerId,
        speakerName:
          caption.user?.name?.trim() ||
          (speakerId.trim()
            ? `Speaker ${speakerId}`
            : "Unknown speaker"),
        startTime,
        endTime,
        text,
      };

      if (!isNewLiveCaption(seenCaptionKeys.current, liveCaption)) return;
      setCaptions((current) => [...current, liveCaption]);
    });

    return () => {
      subscribed = false;
      unsubscribe();
    };
  }, [call]);

  useEffect(() => {
    const sessionStartedAt = session?.started_at
      ? new Date(String(session.started_at)).getTime()
      : Number.NaN;
    const startedAt = Number.isFinite(sessionStartedAt)
      ? sessionStartedAt
      : mountedAt.current;

    const updateDuration = () => {
      setElapsedSeconds(
        Math.max(0, Math.floor((Date.now() - startedAt) / 1000))
      );
    };

    updateDuration();
    const intervalId = window.setInterval(updateDuration, 1000);

    return () => window.clearInterval(intervalId);
  }, [session?.started_at]);

  useEffect(() => {
    const handleBeforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = "";
    };

    window.addEventListener("beforeunload", handleBeforeUnload);

    return () => {
      window.removeEventListener("beforeunload", handleBeforeUnload);
    };
  }, []);

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      if (event.repeat) return;
      if (isEditableTarget(event.target)) return;

      if (event.key === "?") {
        event.preventDefault();
        setShortcutsOpen((open) => {
          if (!open && document.activeElement instanceof HTMLElement) {
            lastFocusedRef.current = document.activeElement;
          }
          return !open;
        });
        return;
      }

      if (shortcutsOpen) return;

      if (event.key.toLowerCase() === "c") {
        event.preventDefault();
        setChatOpen(false);
        setCaptionsOpen((open) => {
          const next = !open;
          setShortcutAnnouncement(next ? "Live captions shown." : "Live captions hidden.");
          return next;
        });
        return;
      }

      if (event.key.toLowerCase() === "m" && call) {
        event.preventDefault();
        void call.microphone
          .toggle()
          .then(() => {
            const isEnabled = call.microphone.state.status === "enabled";
            setShortcutAnnouncement(
              isEnabled ? "Microphone unmuted." : "Microphone muted."
            );
          })
          .catch(() => {
            setShortcutAnnouncement("Unable to toggle microphone mute.");
          });
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [call, shortcutsOpen]);

  const agentParticipant = participants.find(
    (participant) => participant.userId === agentId
  );
  const agentStatus = !agentParticipant
    ? "Connecting…"
    : agentParticipant.isSpeaking
      ? "Speaking"
      : "Listening";

  const handleNavigation = async () => {
    if (!window.confirm("Are you sure you want to leave this meeting?")) {
      return;
    }

    try {
      await onLeave();
      router.push("/");
    } catch (error) {
      console.error("Failed to leave meeting:", error);
    }
  };

  return (
    <div className="flex h-full min-h-0 flex-col gap-3 p-3 text-white sm:gap-4 sm:p-4">
      <div className="flex min-w-0 flex-wrap items-center gap-3 rounded-2xl bg-[#101213] p-3 sm:gap-4 sm:rounded-full sm:p-4">
        <button
          type="button"
          onClick={handleNavigation}
          aria-label="Leave meeting and return home"
          className="flex size-9 shrink-0 items-center justify-center rounded-full bg-white/10 p-1 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/70 focus-visible:ring-offset-2 focus-visible:ring-offset-[#101213]"
        >
          <Image src="/logo.svg" width={22} height={22} alt="Logo" />
        </button>

        <h4
          title={meetingName}
          className="min-w-0 flex-1 basis-32 truncate text-sm sm:max-w-md sm:text-base"
        >
          {meetingName}
        </h4>

        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <StatusBadge
            label={`Call duration ${formatCallDuration(elapsedSeconds)}`}
            className="border-white/10 bg-white/5 font-mono tabular-nums text-white/90"
          >
            <span
              aria-hidden="true"
              className="size-1.5 rounded-full bg-emerald-400"
            />
            <span>{formatCallDuration(elapsedSeconds)}</span>
          </StatusBadge>

          {isRecording && (
            <StatusBadge
              label="Call recording is active"
              className="border-red-400/20 bg-red-500/10 text-red-200"
            >
              <span
                aria-hidden="true"
                className="size-1.5 animate-pulse rounded-full bg-red-400"
              />
              REC
            </StatusBadge>
          )}

          {isTranscribing && (
            <StatusBadge
              label="Live transcription is active"
              className="border-sky-400/20 bg-sky-500/10 text-sky-200"
            >
              CC
            </StatusBadge>
          )}

          <StatusBadge
            label={`${agentName}: ${agentStatus}`}
            className="max-w-full border-violet-300/20 bg-violet-400/10 text-violet-100"
          >
            <span
              aria-hidden="true"
              className="size-1.5 shrink-0 rounded-full bg-violet-300"
            />
            <span className="max-w-28 truncate sm:max-w-40">
              {agentName}: {agentStatus}
            </span>
          </StatusBadge>
          <button
            type="button"
            aria-expanded={captionsOpen}
            aria-controls={captionsOpen ? "live-captions-panel" : undefined}
            aria-pressed={captionsOpen}
            onClick={() => { setCaptionsOpen((open) => !open); setChatOpen(false); }}
            className={`rounded-full border px-3 py-1.5 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/70 ${
              captionsOpen
                ? "border-sky-300/40 bg-sky-400/20 text-sky-100"
                : "border-white/10 bg-white/5 text-white/90 hover:bg-white/10"
            }`}
          >
            Captions
          </button>
          <button
            type="button"
            aria-expanded={chatOpen}
            aria-controls={chatOpen ? "live-call-chat" : undefined}
            aria-pressed={chatOpen}
            onClick={() => { setChatOpen((open) => !open); setCaptionsOpen(false); }}
            className="rounded-full border border-white/10 bg-white/5 px-3 py-1.5 text-xs font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/70"
          >
            {chatOpen ? "Close chat" : "Chat"}
          </button>
          <button
            type="button"
            aria-label="Show keyboard shortcuts"
            title="Keyboard shortcuts (?)"
            onClick={() => {
              if (document.activeElement instanceof HTMLElement) {
                lastFocusedRef.current = document.activeElement;
              }
              setShortcutsOpen(true);
            }}
            className="inline-flex items-center justify-center rounded-full border border-white/10 bg-white/5 p-1.5 text-white/90 transition-colors hover:bg-white/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/70"
          >
            <KeyboardIcon className="size-3.5" aria-hidden="true" />
          </button>
          <span
            className="sr-only"
            role="status"
            aria-live="polite"
            aria-atomic="true"
          >
            {agentName} is {agentStatus}
          </span>
          <span
            className="sr-only"
            role="status"
            aria-live="polite"
            aria-atomic="true"
          >
            {shortcutAnnouncement}
          </span>
        </div>
      </div>

      <div className="flex min-h-0 flex-1 flex-col gap-3 sm:flex-row">
        <div className="min-h-0 min-w-0 flex-1">
          <SpeakerLayout />
        </div>
        {chatOpen && call && <LiveCallChat meetingId={call.id} />}
        {captionsOpen && (
          <LiveCaptionsPanel
            captions={captions}
            onClear={() => setCaptions([])}
          />
        )}
      </div>

      <div className="shrink-0 rounded-full bg-[#101213] px-4">
        <CallControls onLeave={onLeave} />
      </div>

      <Dialog open={shortcutsOpen} onOpenChange={setShortcutsOpen}>
        <DialogContent
          className="sm:max-w-md"
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            lastFocusedRef.current?.focus();
          }}
        >
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <KeyboardIcon className="size-4" aria-hidden="true" />
              Call keyboard shortcuts
            </DialogTitle>
            <DialogDescription>
              Shortcuts are disabled while typing in text inputs.
            </DialogDescription>
          </DialogHeader>
          <dl className="divide-y text-sm">
            {CALL_SHORTCUTS.map((item) => (
              <div
                key={item.keys}
                className="flex items-center justify-between gap-4 py-2"
              >
                <dt className="text-muted-foreground">{item.description}</dt>
                <dd>
                  <kbd className="rounded border bg-muted px-2 py-0.5 font-mono text-xs font-medium">
                    {item.keys}
                  </kbd>
                </dd>
              </div>
            ))}
          </dl>
        </DialogContent>
      </Dialog>
    </div>
  );
};
