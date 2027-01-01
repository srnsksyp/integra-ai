
"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import Markdown from "react-markdown";
import { toast } from "sonner";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Bar,
  BarChart,
  CartesianGrid,
  Cell,
  XAxis,
  YAxis,
} from "recharts";
import {
  BookOpenTextIcon,
  FileTextIcon,
  FileVideoIcon,
  ClockFadingIcon,
  SparklesIcon,
  CopyIcon,
  ListChecksIcon,
  ShieldCheckIcon,
  ShieldAlertIcon,
  DownloadIcon,
  KeyboardIcon,
  RefreshCwIcon,
  UsersIcon,
} from "lucide-react";

import { SUMMARY_TEMPLATES, getSummaryTemplate, type SummaryStyle } from "@/inngest/summary-templates";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent,
  AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import { useTRPC } from "@/trpc/client";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Avatar, AvatarImage } from "@/components/ui/avatar";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import {
  ChartContainer,
  ChartTooltip,
  type ChartConfig,
} from "@/components/ui/chart";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { GeneratedAvatar } from "@/components/generated-avatar";
import { ScrollArea, ScrollBar } from "@/components/ui/scroll-area";
import { Skeleton } from "@/components/ui/skeleton";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";

import { MeetingGetOne } from "../../types";
import { format } from "date-fns";
import { formatDuration } from "@/lib/utils";
import { formatTalkDuration } from "../../utils/speaker-analytics";
import { SummaryHeading } from "./summary-heading";
import { Transcript } from "./transcript";
import { ChatProvider } from "./chat-provider";
import { DecisionRegister } from "./decision-register";
import {
  MediaAccessPanel,
  triggerSignedDownload,
} from "./media-access-panel";
import { RiskPanel } from "./risk-panel";

interface Props {
  data: MeetingGetOne;
}

const SPEAKER_CHART_COLORS = [
  "var(--chart-1)",
  "var(--chart-2)",
  "var(--chart-3)",
  "var(--chart-4)",
  "var(--chart-5)",
] as const;

const speakerChartConfig = {
  percentage: {
    label: "Share of talk time",
    color: "var(--chart-1)",
  },
} satisfies ChartConfig;

const VALID_TABS = new Set([
  "summary",
  "transcript",
  "recording",
  "chat",
  "decisions",
  "risks",
  "access",
]);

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

const SHORTCUT_ITEMS: ReadonlyArray<{ keys: string; description: string }> = [
  { keys: "/", description: "Focus transcript search" },
  { keys: "[", description: "Previous transcript segment" },
  { keys: "]", description: "Next transcript segment" },
  { keys: "1–7", description: "Switch meeting tabs" },
  { keys: "?", description: "Open keyboard shortcuts help" },
];

const TAB_TRIGGER_CLASS =
  "text-muted-foreground rounded-none bg-background data-[state=active]:shadow-none border-b-2 border-transparent data-[state=active]:border-b-primary data-[state=active]:text-accent-foreground h-full hover:text-accent-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset";

export const CompletedState = ({ data }: Props) => {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const [activeTab, setActiveTab] = useState("summary");
  const [summaryStyle, setSummaryStyle] = useState<SummaryStyle>(data.summaryStyle);
  const [regenerationOpen, setRegenerationOpen] = useState(false);
  const regenerateSummary = useMutation(trpc.meetings.regenerateSummary.mutationOptions({
    onSuccess: async () => {
      toast.success("Summary regeneration started");
      await Promise.all([
        queryClient.invalidateQueries(trpc.meetings.getOne.queryOptions({ id: data.id })),
        queryClient.invalidateQueries(trpc.meetings.getMany.pathFilter()),
      ]);
    },
    onError: async (error) => {
      toast.error(error.message);
      await queryClient.invalidateQueries(trpc.meetings.getOne.queryOptions({ id: data.id }));
    },
  }));

  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [pendingSearchFocus, setPendingSearchFocus] = useState(false);
  const [currentTimeMs, setCurrentTimeMs] = useState<number | null>(null);
  const lastShortcutsOpenerRef = useRef<HTMLElement | null>(null);
  const [signedRecordingUrl, setSignedRecordingUrl] = useState<string | null>(
    null
  );
  const [recordingError, setRecordingError] = useState<string | null>(null);

  useEffect(() => {
    const requestedTab = new URLSearchParams(window.location.search).get("tab");
    if (requestedTab && VALID_TABS.has(requestedTab)) {
      if (requestedTab === "chat" && !data.agent) return;
      setActiveTab(requestedTab);
    }
  }, [data.agent]);

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      if (event.repeat) return;
      if (isEditableTarget(event.target)) return;

      if (event.key === "?") {
        event.preventDefault();
        setShortcutsOpen((open) => {
          if (!open && document.activeElement instanceof HTMLElement) {
            lastShortcutsOpenerRef.current = document.activeElement;
          }
          return !open;
        });
        return;
      }

      if (shortcutsOpen) return;

      if (event.key === "/" && !data.transcriptPurgedAt) {
        event.preventDefault();
        setActiveTab("transcript");
        setPendingSearchFocus(true);
        return;
      }

      const tabByKey: Record<string, string> = {
        "1": "summary",
        "2": "transcript",
        "3": "recording",
        "4": "chat",
        "5": "decisions",
        "6": "risks",
        "7": "access",
      };
      const targetTab = tabByKey[event.key];
      if (targetTab) {
        if (targetTab === "chat" && !data.agent) return;
        event.preventDefault();
        setActiveTab(targetTab);
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [data.agent, data.transcriptPurgedAt, shortcutsOpen]);

  const handleSearchFocused = useCallback(() => {
    setPendingSearchFocus(false);
  }, []);

  const openRisksQuery = useQuery(
    trpc.meetings.getRisks.queryOptions({
      meetingId: data.id,
      status: "open",
    })
  );
  const alertsQuery = useQuery(
    trpc.meetings.getRiskAlerts.queryOptions({
      meetingId: data.id,
    })
  );
  const acknowledgeAlert = useMutation(
    trpc.meetings.acknowledgeRiskAlert.mutationOptions({
      onSuccess: async () => {
        await Promise.all([
          queryClient.invalidateQueries(
            trpc.meetings.getRiskAlerts.queryOptions({ meetingId: data.id })
          ),
          queryClient.invalidateQueries(
            trpc.meetings.getRiskAlerts.queryOptions({})
          ),
        ]);
      },
      onError: (error) => toast.error(error.message),
    })
  );

  const openRiskCount = openRisksQuery.data?.length ?? 0;
  const activeAlert = alertsQuery.data?.[0];

  const videoRef = useRef<HTMLVideoElement>(null);
  const pendingSeekRef = useRef<number | null>(null);

  const isRecordingPolicyBlocked =
    Boolean(data.mediaPolicy?.revokedAt) ||
    data.mediaPolicy?.allowRecording === false;

  const isTranscriptPolicyBlocked =
    Boolean(data.mediaPolicy?.revokedAt) ||
    data.mediaPolicy?.allowTranscript === false;

  const canViewSpeakerAnalytics =
    Boolean(data.hasTranscript) &&
    !data.transcriptPurgedAt &&
    !isTranscriptPolicyBlocked;

  const speakerAnalyticsQuery = useQuery({
    ...trpc.meetings.getSpeakerAnalytics.queryOptions({ id: data.id }),
    enabled: canViewSpeakerAnalytics,
  });

  const isSpeakerAnalyticsForbidden =
    isTranscriptPolicyBlocked ||
    speakerAnalyticsQuery.error?.data?.code === "FORBIDDEN";

  const {
    mutate: mutateRecordingAccess,
    isPending: isLoadingRecordingAccess,
  } = useMutation(
    trpc.meetings.requestMediaAccess.mutationOptions({
      onSuccess: (result) => {
        setSignedRecordingUrl(result.url);
        setRecordingError(null);
        void queryClient.invalidateQueries(
          trpc.meetings.getMediaAccessLogs.queryOptions({ meetingId: data.id })
        );
      },
      onError: (error) => {
        setSignedRecordingUrl(null);
        setRecordingError(error.message);
        void queryClient.invalidateQueries(
          trpc.meetings.getMediaAccessLogs.queryOptions({ meetingId: data.id })
        );
      },
    })
  );

  const downloadRecording = useMutation(
    trpc.meetings.requestMediaAccess.mutationOptions({
      onSuccess: (result) => {
        triggerSignedDownload(result.url);
        void queryClient.invalidateQueries(
          trpc.meetings.getMediaAccessLogs.queryOptions({ meetingId: data.id })
        );
      },
      onError: (error) => {
        toast.error(error.message);
        void queryClient.invalidateQueries(
          trpc.meetings.getMediaAccessLogs.queryOptions({ meetingId: data.id })
        );
      },
    })
  );

  const clearSignedRecording = useCallback(() => {
    setSignedRecordingUrl(null);
    setRecordingError(null);
    void queryClient.invalidateQueries(
      trpc.meetings.getSpeakerAnalytics.queryOptions({ id: data.id })
    );
  }, [data.id, queryClient, trpc.meetings.getSpeakerAnalytics]);

  useEffect(() => {
    setSignedRecordingUrl(null);
    setRecordingError(null);
  }, [
    data.id,
    data.mediaPolicy?.policyVersion,
    data.mediaPolicy?.revokedAt,
    data.mediaPolicy?.allowRecording,
  ]);

  const requestRecordingLink = useCallback(() => {
    if (!data.hasRecording || isRecordingPolicyBlocked) {
      return;
    }
    setRecordingError(null);
    mutateRecordingAccess({
      meetingId: data.id,
      asset: "recording",
    });
  }, [
    data.hasRecording,
    data.id,
    isRecordingPolicyBlocked,
    mutateRecordingAccess,
  ]);

  useEffect(() => {
    if (
      activeTab === "recording" &&
      data.hasRecording &&
      !isRecordingPolicyBlocked &&
      !signedRecordingUrl &&
      !isLoadingRecordingAccess &&
      !recordingError
    ) {
      requestRecordingLink();
    }
  }, [
    activeTab,
    data.hasRecording,
    isRecordingPolicyBlocked,
    signedRecordingUrl,
    isLoadingRecordingAccess,
    recordingError,
    requestRecordingLink,
  ]);

  const seekPendingTimestamp = useCallback((video: HTMLVideoElement) => {
    const targetSeconds = pendingSeekRef.current;

    if (targetSeconds === null || video.readyState < 1) {
      return;
    }

    try {
      const duration = video.duration;
      const seekTime = Number.isFinite(duration)
        ? Math.min(targetSeconds, Math.max(0, duration))
        : targetSeconds;

      video.currentTime = seekTime;
      setCurrentTimeMs(seekTime * 1000);
      pendingSeekRef.current = null;
    } catch {
      pendingSeekRef.current = null;
      toast.error("Unable to seek to this recording timestamp.");
    }
  }, []);

  const handleTimestampClick = (timestampMs: number) => {
    if (!data.hasRecording) {
      toast.error("Recording is not available for this meeting.");
      return;
    }

    if (isRecordingPolicyBlocked) {
      toast.error(
        data.mediaPolicy?.revokedAt
          ? "Media access has been revoked for this meeting."
          : "Recording access is disabled by meeting policy."
      );
      return;
    }

    if (!Number.isFinite(timestampMs) || timestampMs < 0) {
      toast.error("Invalid transcript timestamp.");
      return;
    }

    // Transcript timestamps are in milliseconds.
    pendingSeekRef.current = timestampMs / 1000;
    setCurrentTimeMs(timestampMs);

    // Open the recording tab.
    setActiveTab("recording");

    // Seek immediately if video metadata is already available.
    const video = videoRef.current;

    if (video && video.readyState >= 1) {
      seekPendingTimestamp(video);
    }
  };

  // Handle cases where the video becomes ready after switching tabs.
  useEffect(() => {
    if (activeTab !== "recording") {
      return;
    }

    const video = videoRef.current;

    if (video && video.readyState >= 1) {
      seekPendingTimestamp(video);
    }
  }, [activeTab, seekPendingTimestamp, signedRecordingUrl]);

  const handleCopySummary = useCallback(async () => {
    const summary = data.summary;

    if (typeof summary !== "string" || summary.trim().length === 0) {
      toast.error("There is no meeting summary to copy.");
      return;
    }

    if (
      typeof navigator === "undefined" ||
      typeof navigator.clipboard?.writeText !== "function"
    ) {
      toast.error("Clipboard access is unavailable in this browser.");
      return;
    }

    try {
      // Copy the original Markdown source, not the rendered React Markdown.
      await navigator.clipboard.writeText(summary);
      toast.success("Meeting summary copied to clipboard.");
    } catch {
      toast.error(
        "Could not copy the meeting summary. Check clipboard permissions and try again."
      );
    }
  }, [data.summary]);

  const handleVideoError = () => {
    pendingSeekRef.current = null;
    setSignedRecordingUrl(null);
    setRecordingError(
      "Unable to load the meeting recording. The link may have expired or access was revoked."
    );
    toast.error("Unable to load the meeting recording.");
  };

  return (
    <div className="flex flex-col gap-y-4">
      <div className="sr-only" aria-live="polite" aria-atomic="true">
        {openRiskCount > 0
          ? `${openRiskCount} open ${openRiskCount === 1 ? "risk" : "risks"} detected for this meeting.`
          : ""}
      </div>
      <div className="sr-only" role="alert" aria-live="assertive" aria-atomic="true">
        {recordingError ?? ""}
      </div>

      {activeAlert && (
        <Alert className="bg-amber-50/70 border-amber-300">
          <ShieldAlertIcon className="size-4 text-amber-700" aria-hidden="true" />
          <AlertTitle className="flex flex-wrap items-center justify-between gap-2">
            <span>Post-meeting risk alert</span>
            <Badge variant="destructive" className="text-[10px] uppercase">
              {activeAlert.highestSeverity}
            </Badge>
          </AlertTitle>
          <AlertDescription className="flex flex-wrap items-center justify-between gap-3 pt-1">
            <span>{activeAlert.summary}</span>
            <div className="flex items-center gap-2">
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => setActiveTab("risks")}
              >
                Review risks
              </Button>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                disabled={acknowledgeAlert.isPending}
                onClick={() => acknowledgeAlert.mutate({ id: activeAlert.id })}
              >
                Dismiss alert
              </Button>
            </div>
          </AlertDescription>
        </Alert>
      )}
      <Tabs value={activeTab} onValueChange={setActiveTab}>
        <div className="bg-white rounded-lg border px-3 flex items-center gap-2">
          <ScrollArea className="flex-1 min-w-0">
            <TabsList className="p-0 bg-background justify-start rounded-none h-12">
              <TabsTrigger value="summary" className={TAB_TRIGGER_CLASS}>
                <BookOpenTextIcon aria-hidden="true" />
                Summary
              </TabsTrigger>

              <TabsTrigger value="transcript" className={TAB_TRIGGER_CLASS}>
                <FileTextIcon aria-hidden="true" />
                Transcript
              </TabsTrigger>

              <TabsTrigger value="recording" className={TAB_TRIGGER_CLASS}>
                <FileVideoIcon aria-hidden="true" />
                Recording
              </TabsTrigger>

              <TabsTrigger
                value="chat"
                disabled={!data.agent}
                className={TAB_TRIGGER_CLASS}
              >
                <SparklesIcon aria-hidden="true" />
                Ask AI
              </TabsTrigger>

              <TabsTrigger value="decisions" className={TAB_TRIGGER_CLASS}>
                <ListChecksIcon aria-hidden="true" />
                Decisions
              </TabsTrigger>

              <TabsTrigger value="risks" className={TAB_TRIGGER_CLASS}>
                <ShieldAlertIcon aria-hidden="true" />
                Risks
                {openRiskCount > 0 && (
                  <Badge
                    variant="secondary"
                    className="ml-1 px-1.5 py-0 text-[10px]"
                    aria-label={`${openRiskCount} open risks`}
                  >
                    {openRiskCount}
                  </Badge>
                )}
              </TabsTrigger>

              <TabsTrigger value="access" className={TAB_TRIGGER_CLASS}>
                <ShieldCheckIcon aria-hidden="true" />
                Access &amp; Audit
              </TabsTrigger>
            </TabsList>

            <ScrollBar orientation="horizontal" />
          </ScrollArea>

          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="shrink-0 size-8"
            onClick={() => {
              if (document.activeElement instanceof HTMLElement) {
                lastShortcutsOpenerRef.current = document.activeElement;
              }
              setShortcutsOpen(true);
            }}
            aria-label="Show keyboard shortcuts"
            title="Keyboard shortcuts (?)"
          >
            <KeyboardIcon className="size-4" aria-hidden="true" />
          </Button>
        </div>

        <TabsContent value="chat">
          {data.agent && <ChatProvider meetingId={data.id} meetingName={data.name} />}
        </TabsContent>

        <TabsContent value="decisions">
          <DecisionRegister meetingId={data.id} />
        </TabsContent>

        <TabsContent value="risks">
          <RiskPanel
            meetingId={data.id}
            onTimestampClick={handleTimestampClick}
          />
        </TabsContent>

        <TabsContent value="access">
          <MediaAccessPanel
            meetingId={data.id}
            onPolicyUpdated={clearSignedRecording}
          />
        </TabsContent>

        <TabsContent value="transcript">
          {data.transcriptPurgedAt ? (
            <div className="bg-white rounded-lg border px-4 py-5">
              <p className="text-sm text-muted-foreground">
                Transcript was purged on{" "}
                {format(new Date(data.transcriptPurgedAt), "PPP p")} per
                retention/deletion policy.
              </p>
            </div>
          ) : (
            <Transcript
              meetingId={data.id}
              currentTimeMs={currentTimeMs}
              onTimestampClick={handleTimestampClick}
              hasTranscript={data.hasTranscript}
              pendingSearchFocus={pendingSearchFocus}
              onSearchFocused={handleSearchFocused}
              shortcutsDisabled={shortcutsOpen}
            />
          )}
        </TabsContent>

        <TabsContent value="recording" forceMount>
          <div className="bg-white rounded-lg border px-4 py-5 flex flex-col gap-y-4">
            {data.recordingPurgedAt ? (
              <p className="text-sm text-muted-foreground">
                Recording was deleted on{" "}
                {format(new Date(data.recordingPurgedAt), "PPP p")} per
                retention/deletion policy.
              </p>
            ) : !data.hasRecording ? (
              <p className="text-sm text-muted-foreground">
                Recording is not available for this meeting.
              </p>
            ) : isRecordingPolicyBlocked ? (
              <div className="flex flex-col items-start gap-2 rounded-md border p-4" role="alert">
                <p className="text-sm font-medium">Recording access restricted</p>
                <p className="text-sm text-muted-foreground">
                  {data.mediaPolicy?.revokedAt
                    ? "Media access has been revoked for this meeting. Restore access in the Access & Audit tab to play or download the recording."
                    : "Recording access is currently disabled by this meeting's access policy."}
                </p>
              </div>
            ) : recordingError ? (
              <div className="flex flex-col items-start gap-3 rounded-md border p-4" role="alert">
                <p className="text-sm text-muted-foreground">{recordingError}</p>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={requestRecordingLink}
                  disabled={isLoadingRecordingAccess}
                >
                  <RefreshCwIcon className="size-4" aria-hidden="true" />
                  Reload Recording
                </Button>
              </div>
            ) : signedRecordingUrl ? (
              <>
                <div className="flex flex-wrap items-center justify-end gap-2">
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={requestRecordingLink}
                    disabled={isLoadingRecordingAccess}
                  >
                    <RefreshCwIcon className="size-4" aria-hidden="true" />
                    Refresh Link
                  </Button>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={downloadRecording.isPending}
                    onClick={() =>
                      downloadRecording.mutate({
                        meetingId: data.id,
                        asset: "recording",
                        download: true,
                      })
                    }
                  >
                    <DownloadIcon className="size-4" aria-hidden="true" />
                    Download Recording
                  </Button>
                </div>
                <video
                  ref={videoRef}
                  src={signedRecordingUrl}
                  className="w-full rounded-lg"
                  controls
                  preload="metadata"
                  onLoadedMetadata={(event) =>
                    seekPendingTimestamp(event.currentTarget)
                  }
                  onTimeUpdate={(event) =>
                    setCurrentTimeMs(event.currentTarget.currentTime * 1000)
                  }
                  onSeeked={(event) =>
                    setCurrentTimeMs(event.currentTarget.currentTime * 1000)
                  }
                  onError={handleVideoError}
                />
              </>
            ) : (
              <p className="text-sm text-muted-foreground" role="status">
                Preparing authorized recording stream…
              </p>
            )}
          </div>
        </TabsContent>

        <TabsContent value="summary">
          <div className="bg-white rounded-lg border">
            <div className="px-4 py-5 gap-y-5 flex flex-col col-span-5">
              <h2 className="text-2xl font-medium capitalize">
                {data.name}
              </h2>

              <div className="flex gap-x-2 items-center">
                {data.agent ? (
                  <Link
                    href={`/agents/${data.agent.id}`}
                    className="flex items-center gap-x-2 underline underline-offset-4 capitalize"
                  >
                    <GeneratedAvatar
                      variant="botttsNeutral"
                      seed={data.agent.name}
                      className="size-5"
                    />
                    {data.agent.name}
                  </Link>
                ) : (
                  <span className="text-sm text-muted-foreground">Agent deleted</span>
                )}
                <p>{data.startedAt ? format(data.startedAt, "PPP") : ""}</p>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="flex gap-x-2 items-center">
                  <SparklesIcon className="size-4" />
                  <p>{getSummaryTemplate(data.summaryStyle).label} summary</p>
                </div>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => void handleCopySummary()}
                  aria-label="Copy meeting summary as Markdown"
                >
                  <CopyIcon aria-hidden="true" />
                  Copy summary
                </Button>
              </div>

              {data.hasTranscript && !data.transcriptPurgedAt && !data.redactedAt && (
                <AlertDialog open={regenerationOpen} onOpenChange={setRegenerationOpen}>
                  <AlertDialogTrigger asChild>
                    <Button type="button" variant="outline" disabled={regenerateSummary.isPending}>
                      <RefreshCwIcon className={regenerateSummary.isPending ? "animate-spin" : undefined} aria-hidden="true" />
                      {regenerateSummary.isPending ? "Starting regeneration…" : "Regenerate summary"}
                    </Button>
                  </AlertDialogTrigger>
                  <AlertDialogContent>
                    <AlertDialogHeader>
                      <AlertDialogTitle>Regenerate meeting summary?</AlertDialogTitle>
                      <AlertDialogDescription>
                        The existing transcript will be used again. This replaces the current summary;
                        if generation fails, you can retry it.
                      </AlertDialogDescription>
                    </AlertDialogHeader>
                    <div className="space-y-2">
                      <label htmlFor="regenerate-summary-style" className="text-sm font-medium">Summary template</label>
                      <Select value={summaryStyle} onValueChange={(value) => setSummaryStyle(getSummaryTemplate(value).id)}>
                        <SelectTrigger id="regenerate-summary-style"><SelectValue /></SelectTrigger>
                        <SelectContent>
                          {SUMMARY_TEMPLATES.map((template) => (
                            <SelectItem key={template.id} value={template.id}>{template.label}</SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                      <p className="text-sm text-muted-foreground">{getSummaryTemplate(summaryStyle).description}</p>
                    </div>
                    <AlertDialogFooter>
                      <AlertDialogCancel>Cancel</AlertDialogCancel>
                      <AlertDialogAction disabled={regenerateSummary.isPending}
                        onClick={() => regenerateSummary.mutate({ id: data.id, summaryStyle })}>
                        Regenerate
                      </AlertDialogAction>
                    </AlertDialogFooter>
                  </AlertDialogContent>
                </AlertDialog>
              )}

              <Badge
                variant="outline"
                className="flex items-center gap-x-2 [&>svg]:size-4"
              >
                <ClockFadingIcon className="text-blue-700" />
                {data.duration ? formatDuration(data.duration) : "No duration"}
              </Badge>

              <div>
                {data.redactedAt ? (
                  <p className="text-sm text-muted-foreground">
                    Meeting summary and assets were redacted on{" "}
                    {format(new Date(data.redactedAt), "PPP p")}.
                  </p>
                ) : (
                  <Markdown
                  components={{
                    h1: (props) => (
                      <h1 className="text-2xl font-medium mb-6" {...props} />
                    ),
                    h2: (props) => (
                      <h2 className="text-xl font-medium mb-6" {...props} />
                    ),
                    h3: SummaryHeading,
                    h4: (props) => (
                      <h4 className="text-base font-medium mb-6" {...props} />
                    ),
                    p: (props) => (
                      <p className="mb-6 leading-relaxed" {...props} />
                    ),
                    ul: (props) => (
                      <ul className="list-disc list-inside mb-6" {...props} />
                    ),
                    ol: (props) => (
                      <ol
                        className="list-decimal list-inside mb-6"
                        {...props}
                      />
                    ),
                    li: (props) => <li className="mb-1" {...props} />,
                    strong: (props) => (
                      <strong className="font-semibold" {...props} />
                    ),
                    code: (props) => (
                      <code
                        className="bg-gray-100 px-1 py-0.5 rounded"
                        {...props}
                      />
                    ),
                    blockquote: (props) => (
                      <blockquote
                        className="border-l-4 pl-4 italic my-4"
                        {...props}
                      />
                    ),
                  }}
                >
                  {data.summary}
                </Markdown>
                )}
              </div>
            </div>
          </div>

          {!data.transcriptPurgedAt && data.hasTranscript && (
            <Card className="mt-4">
              <CardHeader>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <CardTitle className="flex items-center gap-2 text-base">
                      <UsersIcon className="size-4 text-muted-foreground" aria-hidden="true" />
                      Speaker participation
                    </CardTitle>
                    <CardDescription>
                      Talk-time breakdown, speaking turns, and longest monologue
                    </CardDescription>
                  </div>
                  {!isSpeakerAnalyticsForbidden &&
                    speakerAnalyticsQuery.data &&
                    speakerAnalyticsQuery.data.speakers.length > 0 && (
                      <div className="flex flex-wrap items-center gap-2 text-xs">
                        <Badge variant="outline">
                          {speakerAnalyticsQuery.data.speakers.length}{" "}
                          {speakerAnalyticsQuery.data.speakers.length === 1
                            ? "speaker"
                            : "speakers"}
                        </Badge>
                        <Badge variant="outline">
                          {formatTalkDuration(
                            speakerAnalyticsQuery.data.totalTalkTimeMs
                          )}{" "}
                          spoken
                        </Badge>
                        <Badge variant="outline">
                          {speakerAnalyticsQuery.data.totalTurns}{" "}
                          {speakerAnalyticsQuery.data.totalTurns === 1
                            ? "turn"
                            : "turns"}
                        </Badge>
                      </div>
                    )}
                </div>
              </CardHeader>
              <CardContent>
                {isSpeakerAnalyticsForbidden ? (
                  <p
                    className="text-sm text-muted-foreground"
                    role="status"
                  >
                    {data.mediaPolicy?.revokedAt
                      ? "Speaker participation analytics are hidden because media access has been revoked for this meeting."
                      : "Speaker participation analytics are hidden because transcript access is disabled by this meeting's access policy."}
                  </p>
                ) : speakerAnalyticsQuery.isPending ? (
                  <div className="space-y-3">
                    <Skeleton className="h-[180px] w-full" />
                    <Skeleton className="h-10 w-full" />
                  </div>
                ) : speakerAnalyticsQuery.isError ? (
                  <p className="text-sm text-muted-foreground" role="alert">
                    Unable to load speaker participation analytics right now.
                  </p>
                ) : speakerAnalyticsQuery.data.speakers.length === 0 ? (
                  <p className="text-sm text-muted-foreground">
                    No speaker timing data is available for this meeting.
                  </p>
                ) : (
                  <div className="flex flex-col gap-5">
                    <ChartContainer
                      config={speakerChartConfig}
                      className="w-full aspect-auto"
                      style={{
                        height: `${Math.max(
                          180,
                          speakerAnalyticsQuery.data.speakers.length * 44
                        )}px`,
                      }}
                    >
                      <BarChart
                        data={speakerAnalyticsQuery.data.speakers}
                        layout="vertical"
                        margin={{ left: 8, right: 24, top: 4, bottom: 4 }}
                      >
                        <CartesianGrid horizontal={false} strokeDasharray="3 3" />
                        <XAxis
                          type="number"
                          domain={[0, 100]}
                          tickLine={false}
                          axisLine={false}
                          tickFormatter={(value: number) => `${value}%`}
                        />
                        <YAxis
                          type="category"
                          dataKey="name"
                          width={120}
                          tickLine={false}
                          axisLine={false}
                        />
                        <ChartTooltip
                          cursor={{ fill: "var(--muted)", opacity: 0.4 }}
                          content={({ active, payload }) => {
                            if (!active || !payload?.length) return null;
                            const entry = payload[0]
                              .payload as (typeof speakerAnalyticsQuery.data.speakers)[number];
                            return (
                              <div className="rounded-lg border bg-background px-3 py-2 text-xs shadow-md">
                                <p className="font-medium mb-1">{entry.name}</p>
                                <p className="text-muted-foreground">
                                  Talk time:{" "}
                                  <span className="font-medium text-foreground">
                                    {formatTalkDuration(entry.totalDurationMs)} (
                                    {entry.percentage}%)
                                  </span>
                                </p>
                                <p className="text-muted-foreground">
                                  Turns:{" "}
                                  <span className="font-medium text-foreground">
                                    {entry.turnCount}
                                  </span>
                                </p>
                                <p className="text-muted-foreground">
                                  Longest monologue:{" "}
                                  <span className="font-medium text-foreground">
                                    {formatTalkDuration(entry.longestMonologueMs)}
                                  </span>
                                </p>
                              </div>
                            );
                          }}
                        />
                        <Bar dataKey="percentage" radius={[0, 4, 4, 0]} maxBarSize={28}>
                          {speakerAnalyticsQuery.data.speakers.map(
                            (speaker, index) => (
                              <Cell
                                key={speaker.speakerId}
                                fill={
                                  SPEAKER_CHART_COLORS[
                                    index % SPEAKER_CHART_COLORS.length
                                  ]
                                }
                              />
                            )
                          )}
                        </Bar>
                      </BarChart>
                    </ChartContainer>

                    <div className="divide-y rounded-md border">
                      {speakerAnalyticsQuery.data.speakers.map(
                        (speaker, index) => (
                          <div
                            key={speaker.speakerId}
                            className="flex flex-wrap items-center justify-between gap-3 px-3 py-2.5 text-sm"
                          >
                            <div className="flex items-center gap-2.5 min-w-0">
                              <span
                                className="size-2.5 shrink-0 rounded-full"
                                style={{
                                  backgroundColor:
                                    SPEAKER_CHART_COLORS[
                                      index % SPEAKER_CHART_COLORS.length
                                    ],
                                }}
                                aria-hidden="true"
                              />
                              <Avatar className="size-6">
                                <AvatarImage
                                  src={speaker.image}
                                  alt={speaker.name}
                                />
                              </Avatar>
                              <span className="truncate font-medium">
                                {speaker.name}
                              </span>
                            </div>
                            <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted-foreground">
                              <span>
                                <strong className="font-medium text-foreground">
                                  {formatTalkDuration(speaker.totalDurationMs)}
                                </strong>{" "}
                                ({speaker.percentage}%)
                              </span>
                              <span>
                                {speaker.turnCount}{" "}
                                {speaker.turnCount === 1 ? "turn" : "turns"}
                              </span>
                              <span>
                                Longest:{" "}
                                {formatTalkDuration(speaker.longestMonologueMs)}
                              </span>
                            </div>
                          </div>
                        )
                      )}
                    </div>
                  </div>
                )}
              </CardContent>
            </Card>
          )}
        </TabsContent>
      </Tabs>

      <Dialog open={shortcutsOpen} onOpenChange={setShortcutsOpen}>
        <DialogContent
          className="sm:max-w-md"
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            lastShortcutsOpenerRef.current?.focus();
          }}
        >
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <KeyboardIcon className="size-4" aria-hidden="true" />
              Keyboard shortcuts
            </DialogTitle>
            <DialogDescription>
              Navigate completed meeting tabs and transcript segments quickly.
              Shortcuts are disabled while typing in inputs.
            </DialogDescription>
          </DialogHeader>
          <dl className="divide-y text-sm">
            {SHORTCUT_ITEMS.map((item) => (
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
