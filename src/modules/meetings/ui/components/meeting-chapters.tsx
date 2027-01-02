"use client";

import { useRef, type KeyboardEvent } from "react";
import {
  AlertCircleIcon,
  BookmarkIcon,
  ListTreeIcon,
  PlayIcon,
  RefreshCwIcon,
} from "lucide-react";

import { cn } from "@/lib/utils";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";

import {
  getChapterMarkerBounds,
  type ChapterNavigationItem,
} from "../../utils/chapter-navigation";
import { formatTranscriptTimestamp } from "./format-transcript-timestamp";

interface ChapterMarkerBarProps {
  chapters: ReadonlyArray<ChapterNavigationItem>;
  totalDurationMs: number | null | undefined;
  activeChapterId: string | null;
  onSelectChapter: (startMs: number) => void;
}

export const ChapterMarkerBar = ({
  chapters,
  totalDurationMs,
  activeChapterId,
  onSelectChapter,
}: ChapterMarkerBarProps) => {
  const markerRefs = useRef<Array<HTMLButtonElement | null>>([]);

  if (
    chapters.length === 0 ||
    typeof totalDurationMs !== "number" ||
    !Number.isFinite(totalDurationMs) ||
    totalDurationMs <= 0
  ) {
    return null;
  }

  const handleMarkerKeyDown = (
    event: KeyboardEvent<HTMLButtonElement>,
    index: number
  ) => {
    let targetIndex: number | null = null;
    if (event.key === "ArrowRight" || event.key === "ArrowDown") {
      targetIndex = Math.min(chapters.length - 1, index + 1);
    } else if (event.key === "ArrowLeft" || event.key === "ArrowUp") {
      targetIndex = Math.max(0, index - 1);
    } else if (event.key === "Home") {
      targetIndex = 0;
    } else if (event.key === "End") {
      targetIndex = chapters.length - 1;
    }

    if (targetIndex !== null) {
      event.preventDefault();
      markerRefs.current[targetIndex]?.focus();
    }
  };

  const activeChapter = chapters.find((c) => c.id === activeChapterId) ?? null;

  return (
    <div
      className="space-y-1.5 rounded-md border bg-card p-2.5 text-card-foreground"
      data-testid="chapter-marker-bar"
    >
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
        <span className="font-medium text-foreground">Topic timeline</span>
        {activeChapter ? (
          <span className="truncate font-medium text-foreground">
            {activeChapter.orderIndex + 1}. {activeChapter.title}
          </span>
        ) : (
          <span>Select a marker to jump to that topic</span>
        )}
      </div>

      <div
        role="group"
        aria-label="Chapter markers"
        className="relative h-6 w-full rounded-md border bg-muted/60 px-1 flex items-center"
      >
        <div className="relative h-3 w-full">
          {chapters.map((chapter, index) => {
            const bounds = getChapterMarkerBounds(chapter, totalDurationMs);
            if (!bounds) return null;

            const isActive = chapter.id === activeChapterId;
            const startLabel = formatTranscriptTimestamp(chapter.startMs) ?? "00:00";
            const endLabel = formatTranscriptTimestamp(chapter.endMs) ?? startLabel;

            return (
              <button
                key={chapter.id}
                ref={(el) => {
                  markerRefs.current[index] = el;
                }}
                type="button"
                onClick={() => onSelectChapter(chapter.startMs)}
                onKeyDown={(e) => handleMarkerKeyDown(e, index)}
                aria-label={`Chapter ${chapter.orderIndex + 1}: ${chapter.title} (${startLabel} to ${endLabel})`}
                aria-current={isActive ? "true" : undefined}
                title={`${chapter.orderIndex + 1}. ${chapter.title} (${startLabel} – ${endLabel})`}
                style={{
                  left: `${bounds.leftPercent}%`,
                  width: `${bounds.widthPercent}%`,
                }}
                className={cn(
                  "absolute top-1/2 -translate-y-1/2 rounded-sm border transition-all cursor-pointer",
                  "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1 focus-visible:z-20",
                  isActive
                    ? "h-3.5 bg-primary border-primary-foreground/40 ring-2 ring-primary/30 z-10"
                    : "h-2 bg-foreground/25 border-background/80 hover:h-3 hover:bg-primary/70"
                )}
              />
            );
          })}
        </div>
      </div>
    </div>
  );
};

interface MeetingChaptersListProps {
  chapters: ReadonlyArray<ChapterNavigationItem>;
  activeChapterId: string | null;
  isLoading: boolean;
  isError: boolean;
  isPolicyRestricted?: boolean;
  isRevoked?: boolean;
  isRetrying?: boolean;
  errorMessage?: string;
  onRetry?: () => void;
  onSelectChapter: (startMs: number) => void;
}

export const MeetingChaptersList = ({
  chapters,
  activeChapterId,
  isLoading,
  isError,
  isPolicyRestricted = false,
  isRevoked = false,
  isRetrying = false,
  errorMessage,
  onRetry,
  onSelectChapter,
}: MeetingChaptersListProps) => {
  return (
    <Card>
      <CardHeader className="pb-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <CardTitle className="flex items-center gap-2 text-base">
              <ListTreeIcon
                className="size-4 text-muted-foreground"
                aria-hidden="true"
              />
              Chapters
            </CardTitle>
            <CardDescription>
              AI-generated topic timeline grounded in transcript timestamps
            </CardDescription>
          </div>
          {!isLoading && !isError && !isPolicyRestricted && chapters.length > 0 && (
            <Badge variant="outline" className="tabular-nums">
              {chapters.length} {chapters.length === 1 ? "chapter" : "chapters"}
            </Badge>
          )}
        </div>
      </CardHeader>

      <CardContent>
        {isPolicyRestricted ? (
          <p className="text-sm text-muted-foreground" role="status">
            {isRevoked
              ? "Meeting chapters are hidden because media access has been revoked for this meeting."
              : "Meeting chapters are hidden because transcript access is disabled by this meeting's access policy."}
          </p>
        ) : isLoading ? (
          <div
            className="space-y-2.5"
            role="status"
            aria-label="Loading meeting chapters"
          >
            {Array.from({ length: 3 }).map((_, idx) => (
              <div key={idx} className="rounded-lg border p-3 space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <Skeleton className="h-4 w-44" />
                  <Skeleton className="h-5 w-16" />
                </div>
                <Skeleton className="h-3.5 w-full" />
              </div>
            ))}
          </div>
        ) : isError ? (
          <Alert variant="destructive" role="alert">
            <AlertCircleIcon className="size-4" aria-hidden="true" />
            <AlertTitle>Unable to load chapters</AlertTitle>
            <AlertDescription className="flex flex-wrap items-center justify-between gap-2 pt-1">
              <span>
                {errorMessage ||
                  "Chapters could not be retrieved. Recording playback remains available."}
              </span>
              {onRetry && (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={onRetry}
                  disabled={isRetrying}
                >
                  <RefreshCwIcon
                    className={cn("mr-1.5 size-3.5", isRetrying && "animate-spin")}
                    aria-hidden="true"
                  />
                  Retry
                </Button>
              )}
            </AlertDescription>
          </Alert>
        ) : chapters.length === 0 ? (
          <div className="flex flex-col items-center justify-center gap-1.5 rounded-lg border border-dashed py-8 text-center">
            <BookmarkIcon
              className="size-6 text-muted-foreground"
              aria-hidden="true"
            />
            <p className="text-sm font-medium">No chapters available</p>
            <p className="max-w-sm text-xs text-muted-foreground">
              Topic chapters are generated automatically after meetings with
              valid transcript timestamps complete.
            </p>
          </div>
        ) : (
          <ul className="space-y-2" aria-label="Meeting chapters">
            {chapters.map((chapter) => {
              const isActive = chapter.id === activeChapterId;
              const startLabel =
                formatTranscriptTimestamp(chapter.startMs) ?? "00:00";
              const endLabel =
                formatTranscriptTimestamp(chapter.endMs) ?? startLabel;

              return (
                <li key={chapter.id}>
                  <button
                    type="button"
                    onClick={() => onSelectChapter(chapter.startMs)}
                    aria-current={isActive ? "true" : undefined}
                    className={cn(
                      "w-full rounded-lg border p-3 text-left transition-colors cursor-pointer",
                      "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1",
                      isActive
                        ? "border-primary bg-primary/5 ring-1 ring-primary/25"
                        : "bg-card hover:bg-muted/50"
                    )}
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex min-w-0 items-center gap-2">
                        <span
                          className={cn(
                            "flex size-5 shrink-0 items-center justify-center rounded-full text-[11px] font-semibold tabular-nums",
                            isActive
                              ? "bg-primary text-primary-foreground"
                              : "bg-muted text-muted-foreground"
                          )}
                        >
                          {chapter.orderIndex + 1}
                        </span>
                        <span className="truncate text-sm font-medium">
                          {chapter.title}
                        </span>
                      </div>

                      <div className="flex shrink-0 items-center gap-2">
                        {isActive && (
                          <Badge variant="default" className="text-[10px]">
                            <PlayIcon className="mr-1 size-2.5" aria-hidden="true" />
                            Playing
                          </Badge>
                        )}
                        <Badge
                          variant="secondary"
                          className="font-mono text-[11px] tabular-nums"
                        >
                          {startLabel} – {endLabel}
                        </Badge>
                      </div>
                    </div>

                    <p className="mt-1.5 text-xs leading-relaxed text-muted-foreground">
                      {chapter.summary}
                    </p>
                  </button>
                </li>
              );
            })}
          </ul>
        )}
      </CardContent>
    </Card>
  );
};
