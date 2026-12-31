
import { useEffect, useMemo, useRef, useState } from "react";
import {
  DownloadIcon,
  Loader2,
  RefreshCw,
  SearchIcon,
  XCircleIcon,
} from "lucide-react";
import Highlighter from "react-highlight-words";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";

import { useTRPC } from "@/trpc/client";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Avatar, AvatarImage } from "@/components/ui/avatar";
import { generateAvatarUri } from "@/lib/avatar";
import { formatTranscriptTimestamp } from "./format-transcript-timestamp";
import { triggerSignedDownload } from "./media-access-panel";
import { TRANSLATION_LANGUAGES, getTranslationLanguage, isStaleTranslation, isTranslationLanguageCode, type TranslationLanguageCode } from "../../translation";

const ALL_SPEAKERS = "all";
const UNKNOWN_SPEAKER = "unknown";

const getSpeakerFilterValue = (speakerId: string | null | undefined) =>
  speakerId ? `speaker:${speakerId}` : UNKNOWN_SPEAKER;

interface Props {
  meetingId: string;
  currentTimeMs?: number | null;
  onTimestampClick?: (timestampMs: number) => void;
  hasTranscript?: boolean;
  pendingSearchFocus?: boolean;
  onSearchFocused?: () => void;
  shortcutsDisabled?: boolean;
}

function isEditableElement(target: EventTarget | null): boolean {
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

export const Transcript = ({
  meetingId,
  currentTimeMs = null,
  onTimestampClick,
  hasTranscript,
  pendingSearchFocus = false,
  onSearchFocused,
  shortcutsDisabled = false,
}: Props) => {
  const trpc = useTRPC();
  const queryClient = useQueryClient();

  const { data, error, isPending, isError, refetch, isRefetching } =
    useQuery(
      trpc.meetings.getTranscript.queryOptions({ id: meetingId })
    );
  const downloadTranscript = useMutation(
    trpc.meetings.requestMediaAccess.mutationOptions({
      onSuccess: (result) => {
        triggerSignedDownload(result.url);
        void queryClient.invalidateQueries(
          trpc.meetings.getMediaAccessLogs.queryOptions({ meetingId })
        );
      },
      onError: (err) => {
        toast.error(err.message);
        void queryClient.invalidateQueries(
          trpc.meetings.getMediaAccessLogs.queryOptions({ meetingId })
        );
      },
    })
  );
  // Asking again cannot help for size or policy errors, so hide Retry.
  const isTooLarge = error?.data?.code === "PAYLOAD_TOO_LARGE";
  const isPolicyDenied = error?.data?.code === "FORBIDDEN";

  const [searchQuery, setSearchQuery] = useState("");

  const [targetLanguage, setTargetLanguage] = useState<TranslationLanguageCode>("es");
  const [translationView, setTranslationView] = useState<"original" | "translated" | "bilingual">("original");
  const translationQuery = useQuery(trpc.meetings.getTranslation.queryOptions({ id: meetingId, targetLanguage }, { enabled: !!data?.length }));
  const requestTranslation = useMutation(trpc.meetings.requestTranslation.mutationOptions({ onSuccess: (result) => { toast.success(result.status === "completed" ? "Translation is ready." : "Translation started."); void translationQuery.refetch(); }, onError: (error) => toast.error(error.message) }));
  const translationActive = translationQuery.data?.status === "pending" || translationQuery.data?.status === "processing";
  const translationStale = translationActive && !!translationQuery.data?.updatedAt && isStaleTranslation({ status: translationQuery.data.status, updatedAt: translationQuery.data.updatedAt });
  const translationBusy = translationActive && !translationStale;
  useEffect(() => { if (!translationBusy) return; const timer = setInterval(() => void translationQuery.refetch(), 3000); return () => clearInterval(timer); }, [translationBusy, translationQuery.refetch]);
  const translationLanguage = getTranslationLanguage(targetLanguage);
  const translationReady = translationQuery.data?.status === "completed" && translationQuery.data.segments.length === data?.length;
  const effectiveTranslationView = translationReady ? translationView : "original";
  const translatedSegments = translationReady ? translationQuery.data?.segments : undefined;
  const [selectedSpeakerId, setSelectedSpeakerId] = useState(ALL_SPEAKERS);
  const [autoScrollEnabled, setAutoScrollEnabled] = useState(true);
  const [focusedSegmentPos, setFocusedSegmentPos] = useState<number>(-1);
  const [segmentAnnouncement, setSegmentAnnouncement] = useState("");
  const activeSegmentRef = useRef<HTMLDivElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const segmentRefs = useRef<Map<number, HTMLDivElement>>(new Map());
  const normalizedSearchQuery = searchQuery.trim().toLowerCase();

  const speakerOptions = useMemo(() => {
    const speakers = new Map<string, string>();

    (data ?? []).forEach((item) => {
      const speakerId =
        typeof item.speaker_id === "string" && item.speaker_id.length > 0
          ? item.speaker_id
          : null;
      const filterValue = getSpeakerFilterValue(speakerId);
      const speakerName =
        typeof item.user?.name === "string" && item.user.name.trim()
          ? item.user.name
          : "Unknown speaker";

      if (!speakers.has(filterValue)) {
        speakers.set(filterValue, speakerName);
      }
    });

    const options = Array.from(speakers, ([value, label]) => ({
      value,
      label,
    }));
    const nameCounts = new Map<string, number>();

    options.forEach(({ label }) => {
      nameCounts.set(label, (nameCounts.get(label) ?? 0) + 1);
    });

    return options.map((option) => ({
      ...option,
      label:
        nameCounts.get(option.label)! > 1 && option.value.startsWith("speaker:")
          ? `${option.label} (${option.value.slice(-6)})`
          : option.label,
    }));
  }, [data]);

  const filteredData = useMemo(
    () =>
      (data ?? [])
        .map((item, index) => ({ item, index }))
        .filter(({ item, index }) => {
          const speakerId =
            typeof item.speaker_id === "string" && item.speaker_id.length > 0
              ? item.speaker_id
              : null;
          const matchesSpeaker =
            selectedSpeakerId === ALL_SPEAKERS ||
            getSpeakerFilterValue(speakerId) === selectedSpeakerId;
          const matchesSearch =
            item.text.toLowerCase().includes(normalizedSearchQuery) ||
            (translatedSegments?.[index]?.text
              .toLowerCase()
              .includes(normalizedSearchQuery) ??
              false);

          return matchesSpeaker && matchesSearch;
        }),
    [data, normalizedSearchQuery, selectedSpeakerId, translatedSegments]
  );

  const activeSegmentIndex = useMemo(() => {
    if (typeof currentTimeMs !== "number" || !Number.isFinite(currentTimeMs)) {
      return -1;
    }

    return (
      data?.findIndex(
        (item) =>
          currentTimeMs >= item.start_ts && currentTimeMs < item.stop_ts
      ) ?? -1
    );
  }, [currentTimeMs, data]);

  const activeSegment = activeSegmentIndex >= 0
    ? data?.[activeSegmentIndex]
    : undefined;
  const hasActiveFilters =
    searchQuery.trim().length > 0 || selectedSpeakerId !== ALL_SPEAKERS;
  const clearFilters = () => {
    setSearchQuery("");
    setSelectedSpeakerId(ALL_SPEAKERS);
  };
  const activeSegmentMatchesFilters =
    Boolean(activeSegment) &&
    (!normalizedSearchQuery ||
      Boolean(activeSegment?.text.toLowerCase().includes(normalizedSearchQuery)) ||
      Boolean(
        translatedSegments?.[activeSegmentIndex]?.text
          .toLowerCase()
          .includes(normalizedSearchQuery)
      )) &&
    (selectedSpeakerId === ALL_SPEAKERS ||
      getSpeakerFilterValue(
        activeSegment?.speaker_id &&
          typeof activeSegment.speaker_id === "string"
          ? activeSegment.speaker_id
          : null
      ) === selectedSpeakerId);

  useEffect(() => {
    if (
      !autoScrollEnabled ||
      activeSegmentIndex < 0 ||
      !activeSegmentMatchesFilters
    ) {
      return;
    }

    // Only scroll when the active segment changes, not on every video timeupdate.
    activeSegmentRef.current?.scrollIntoView({
      behavior: "smooth",
      block: "nearest",
    });
  }, [activeSegmentIndex, activeSegmentMatchesFilters, autoScrollEnabled]);

  useEffect(() => {
    if (!pendingSearchFocus) return;
    if (isPending) return;

    if (isError || !data || data.length === 0) {
      onSearchFocused?.();
      return;
    }

    if (searchInputRef.current) {
      searchInputRef.current.focus();
      onSearchFocused?.();
    }
  }, [data, isError, isPending, onSearchFocused, pendingSearchFocus]);

  useEffect(() => {
    setFocusedSegmentPos(-1);
  }, [normalizedSearchQuery, selectedSpeakerId]);

  useEffect(() => {
    if (shortcutsDisabled || isPending || isError || filteredData.length === 0) {
      return;
    }

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      if (isEditableElement(event.target)) return;

      if (event.key !== "[" && event.key !== "]") return;

      event.preventDefault();
      const delta = event.key === "]" ? 1 : -1;
      setFocusedSegmentPos((prev) => {
        const nextPos =
          prev < 0
            ? delta > 0
              ? 0
              : filteredData.length - 1
            : Math.min(filteredData.length - 1, Math.max(0, prev + delta));
        const target = filteredData[nextPos];
        if (target) {
          const el = segmentRefs.current.get(target.index);
          el?.scrollIntoView({ behavior: "smooth", block: "nearest" });
          el?.focus();
          const ts = formatTranscriptTimestamp(target.item.start_ts);
          setSegmentAnnouncement(
            `Segment ${nextPos + 1} of ${filteredData.length}, ${target.item.user.name}${ts ? ` at ${ts}` : ""}`
          );
        }
        return nextPos;
      });
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [filteredData, isError, isPending, shortcutsDisabled]);

  return (
    <div className="bg-white rounded-lg border px-4 py-5 flex flex-col gap-y-4 w-full">
      <p className="text-sm font-medium">Transcript</p>
      <span className="sr-only" aria-live="polite" aria-atomic="true">
        {segmentAnnouncement}
      </span>

      {!isPending && !isError && data?.length !== 0 && (
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-3">
            <div className="relative">
              <Input
                ref={searchInputRef}
                placeholder="Search Transcript (/)"
                aria-label="Search transcript"
                className="pl-7 h-9 w-[240px]"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
              />
              <SearchIcon className="size-4 absolute left-2 top-1/2 -translate-y-1/2 text-muted-foreground" aria-hidden="true" />
            </div>

            <Select
              value={selectedSpeakerId}
              onValueChange={setSelectedSpeakerId}
            >
              <SelectTrigger
                aria-label="Filter transcript by speaker"
                className="h-9 w-[200px]"
              >
                <SelectValue placeholder="All speakers" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={ALL_SPEAKERS}>All speakers</SelectItem>
                {speakerOptions.map((speaker) => (
                  <SelectItem key={speaker.value} value={speaker.value}>
                    {speaker.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>

            <span
              className="text-sm text-muted-foreground"
              aria-live="polite"
              aria-atomic="true"
            >
              {hasActiveFilters
                ? `Showing ${filteredData.length} of ${data.length} segments`
                : `${data.length} segments`}
            </span>

            {hasActiveFilters && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={clearFilters}
                aria-label="Clear transcript filters"
              >
                <XCircleIcon className="size-4" aria-hidden="true" />
                Clear filters
              </Button>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {(hasTranscript || (data && data.length > 0)) && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={downloadTranscript.isPending}
                onClick={() =>
                  downloadTranscript.mutate({
                    meetingId,
                    asset: "transcript",
                    download: true,
                  })
                }
              >
                <DownloadIcon className="size-4" aria-hidden="true" />
                Download Transcript
              </Button>
            )}
            <Button
              type="button"
              variant="outline"
              size="sm"
              aria-pressed={autoScrollEnabled}
              aria-label="Toggle auto-scroll with playback"
              onClick={() => setAutoScrollEnabled((enabled) => !enabled)}
            >
              Auto-scroll with playback: {autoScrollEnabled ? "On" : "Off"}
            </Button>
          </div>
        </div>
      )}

  {!isPending && !isError && !!data?.length ? <>
  <div className="flex flex-wrap items-center gap-2 px-4 py-3">
    <Select value={targetLanguage} onValueChange={(value) => { if (isTranslationLanguageCode(value)) setTargetLanguage(value); }}>
      <SelectTrigger aria-label="Translation language" className="w-36"><SelectValue /></SelectTrigger>
      <SelectContent>{TRANSLATION_LANGUAGES.map((language) => <SelectItem key={language.code} value={language.code}>{language.label}</SelectItem>)}</SelectContent>
    </Select>
    <Select value={translationView} onValueChange={(value) => setTranslationView(value as typeof translationView)}>
      <SelectTrigger aria-label="Transcript language view" className="w-36"><SelectValue /></SelectTrigger>
      <SelectContent><SelectItem value="original">Original</SelectItem><SelectItem value="translated">Translated</SelectItem><SelectItem value="bilingual">Bilingual</SelectItem></SelectContent>
    </Select>
    <Button type="button" disabled={requestTranslation.isPending || translationBusy} onClick={() => requestTranslation.mutate({ id: meetingId, targetLanguage })}>{translationBusy ? "Translating" : translationReady ? "Translation ready" : translationStale || translationQuery.data?.status === "failed" || translationQuery.data?.status === "stale" ? "Retry translation" : "Translate"}</Button>
    <p aria-live="polite" className="text-sm text-muted-foreground">{translationQuery.isError ? "Translation status could not be loaded." : translationBusy ? "Translation is in progress." : translationStale ? "Translation timed out. You can retry." : translationQuery.data?.error ?? (translationReady ? "Translation is ready." : "")}</p>
  </div>
  {translationReady && translationQuery.data?.summary ? <section className="mx-4 mb-3 rounded-md border p-4" dir={translationLanguage.rtl ? "rtl" : "ltr"} lang={translationLanguage.code}><h3 className="mb-2 text-sm font-medium">{translationLanguage.label} summary</h3><p className="whitespace-pre-wrap text-sm text-neutral-700">{translationQuery.data.summary}</p></section> : null}
  </> : null}

      <ScrollArea className="h-[min(70vh,600px)] w-full">
        <div className="flex flex-col gap-y-4">
          {isPending && (
            <div
              role="status"
              aria-label="Loading transcript"
              className="space-y-4"
            >
              <Loader2
                className="size-5 animate-spin text-muted-foreground"
                aria-hidden="true"
              />
              <Skeleton className="h-20 w-full" />
              <Skeleton className="h-20 w-full" />
            </div>
          )}

          {isError && (
            <div
              role="alert"
              className="flex flex-col items-start gap-3 rounded-md border p-4"
            >
              <p className="text-sm text-muted-foreground">
                {isTooLarge || isPolicyDenied
                  ? error?.message
                  : "We couldn’t load this transcript. Please try again."}
              </p>

              {!isTooLarge && !isPolicyDenied && (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => refetch()}
                  disabled={isRefetching}
                >
                  <RefreshCw
                    className="mr-2 size-4"
                    aria-hidden="true"
                  />
                  {isRefetching ? "Retrying…" : "Retry"}
                </Button>
              )}
            </div>
          )}

          {!isPending && !isError && data?.length === 0 && (
            <p className="text-sm text-muted-foreground" role="status">
              No transcript is available for this meeting.
            </p>
          )}

          {!isPending &&
            !isError &&
            data?.length !== 0 &&
            filteredData.length === 0 && (
              <div className="flex flex-col items-start gap-3">
                <p className="text-sm text-muted-foreground" role="status">
                  No transcript segments match the selected filters. Try another speaker or clear your search.
                </p>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={clearFilters}
                  aria-label="Clear transcript filters"
                >
                  <XCircleIcon className="size-4" aria-hidden="true" />
                  Clear filters
                </Button>
              </div>
            )}

          {filteredData.map(({ item, index }, pos) => {
            const timestamp = formatTranscriptTimestamp(item.start_ts);
            const isActiveSegment = index === activeSegmentIndex;
            const isKeyboardFocused = pos === focusedSegmentPos;

            return (
              <div
                key={`${item.start_ts}-${index}`}
                ref={(node) => {
                  if (node) {
                    segmentRefs.current.set(index, node);
                  } else {
                    segmentRefs.current.delete(index);
                  }
                  if (isActiveSegment) {
                    activeSegmentRef.current = node;
                  }
                }}
                tabIndex={-1}
                aria-current={isActiveSegment ? "true" : undefined}
                onFocus={() => setFocusedSegmentPos(pos)}
                className={`flex flex-col gap-y-2 hover:bg-muted p-4 rounded-md border transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 focus-visible:ring-offset-1 ${
                  isActiveSegment
                    ? "border-blue-500 bg-blue-50 ring-1 ring-blue-200"
                    : isKeyboardFocused
                      ? "border-blue-300"
                      : ""
                }`}
              >
                <div className="flex gap-x-2 items-center">
                  <Avatar className="size-6">
                    <AvatarImage
                      src={
                        item.user.image ??
                        generateAvatarUri({
                          seed: item.user.name,
                          variant: "initials",
                        })
                      }
                      alt={item.user.name}
                    />
                  </Avatar>

                  <p className="text-sm font-medium">
                    {item.user.name}
                  </p>

                  {timestamp && (
                    <button
                      type="button"
                      onClick={() => onTimestampClick?.(item.start_ts)}
                      disabled={!onTimestampClick}
                      aria-label={`Jump to recording at ${timestamp}`}
                      title="Jump to this moment in the recording"
                      className="text-xs text-blue-600 font-medium underline underline-offset-2 hover:text-blue-800 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 focus-visible:ring-offset-2 rounded disabled:cursor-default disabled:no-underline"
                    >
                      {timestamp}
                    </button>
                  )}
                </div>

                
  {effectiveTranslationView !== "translated" ? <Highlighter className="text-sm text-neutral-700" highlightClassName="bg-yellow-200" searchWords={normalizedSearchQuery ? [normalizedSearchQuery] : []} autoEscape={true} textToHighlight={item.text} /> : null}
  {effectiveTranslationView !== "original" && translationReady ? <div dir={translationLanguage.rtl ? "rtl" : "ltr"} lang={translationLanguage.code}>{effectiveTranslationView === "bilingual" ? <p className="text-xs font-medium text-muted-foreground">{translationLanguage.label}</p> : null}<Highlighter className="text-sm text-neutral-700" highlightClassName="bg-yellow-200" searchWords={normalizedSearchQuery ? [normalizedSearchQuery] : []} autoEscape={true} textToHighlight={translationQuery.data?.segments[index]?.text ?? ""} /></div> : null}

              </div>
            );
          })}
        </div>
      </ScrollArea>
    </div>
  );
};
