export interface ChapterNavigationItem {
  id: string;
  title: string;
  summary: string;
  startMs: number;
  endMs: number;
  orderIndex: number;
}

/**
 * Resolves the active chapter for a playback position in milliseconds.
 *
 * Boundary & gap policy:
 * - A chapter is active when `startMs <= currentTimeMs < endMs` (or
 *   `currentTimeMs === endMs` for the final chapter or zero-length point markers).
 * - If `currentTimeMs` falls inside a gap between chapters, returns `null` so
 *   no chapter is falsely highlighted.
 */
export function findActiveChapterId(
  chapters: ReadonlyArray<
    Pick<ChapterNavigationItem, "id" | "startMs" | "endMs">
  >,
  currentTimeMs: number | null | undefined
): string | null {
  if (
    chapters.length === 0 ||
    typeof currentTimeMs !== "number" ||
    !Number.isFinite(currentTimeMs) ||
    currentTimeMs < 0
  ) {
    return null;
  }

  for (let i = 0; i < chapters.length; i++) {
    const chapter = chapters[i];
    const isLast = i === chapters.length - 1;
    const isPointMarker = chapter.startMs === chapter.endMs;

    if (
      currentTimeMs >= chapter.startMs &&
      (currentTimeMs < chapter.endMs ||
        ((isLast || isPointMarker) && currentTimeMs <= chapter.endMs))
    ) {
      return chapter.id;
    }
  }

  return null;
}

/**
 * Computes normalized marker left-offset and width percentages within `[0, 100]`
 * for a chapter relative to the total recording duration in milliseconds.
 */
export function getChapterMarkerBounds(
  chapter: Pick<ChapterNavigationItem, "startMs" | "endMs">,
  totalDurationMs: number | null | undefined
): { leftPercent: number; widthPercent: number } | null {
  if (
    typeof totalDurationMs !== "number" ||
    !Number.isFinite(totalDurationMs) ||
    totalDurationMs <= 0
  ) {
    return null;
  }

  const clampedStart = Math.max(0, Math.min(chapter.startMs, totalDurationMs));
  const clampedEnd = Math.max(
    clampedStart,
    Math.min(chapter.endMs, totalDurationMs)
  );
  const leftPercent = (clampedStart / totalDurationMs) * 100;
  const rawWidthPercent = ((clampedEnd - clampedStart) / totalDurationMs) * 100;
  const widthPercent = Math.min(100 - leftPercent, Math.max(rawWidthPercent, 0.75));

  return {
    leftPercent,
    widthPercent,
  };
}
