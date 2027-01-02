import assert from "node:assert/strict";
import { describe, it } from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

(globalThis as { React?: typeof React }).React = React;

import {
  findActiveChapterId,
  getChapterMarkerBounds,
  type ChapterNavigationItem,
} from "../utils/chapter-navigation";
import {
  ChapterMarkerBar,
  MeetingChaptersList,
} from "../ui/components/meeting-chapters";

const SAMPLE_CHAPTERS: ChapterNavigationItem[] = [
  {
    id: "ch_1",
    title: "Introduction",
    summary: "Team introductions and agenda overview.",
    startMs: 0,
    endMs: 60_000,
    orderIndex: 0,
  },
  {
    id: "ch_2",
    title: "Budget Review",
    summary: "Reviewed Q2 cloud infrastructure budget.",
    startMs: 60_000,
    endMs: 150_000,
    orderIndex: 1,
  },
  {
    id: "ch_3",
    title: "Next Steps",
    summary: "Assigned action items and target dates.",
    startMs: 180_000,
    endMs: 240_000,
    orderIndex: 2,
  },
];

describe("chapter playback navigation helpers (#361)", () => {
  it("resolves active chapter across playback, boundaries, gaps, and final endMs", () => {
    assert.strictEqual(findActiveChapterId(SAMPLE_CHAPTERS, 0), "ch_1");
    assert.strictEqual(findActiveChapterId(SAMPLE_CHAPTERS, 59_999), "ch_1");
    assert.strictEqual(findActiveChapterId(SAMPLE_CHAPTERS, 60_000), "ch_2");
    assert.strictEqual(findActiveChapterId(SAMPLE_CHAPTERS, 149_999), "ch_2");
    // Gap between ch_2 (150_000) and ch_3 (180_000)
    assert.strictEqual(findActiveChapterId(SAMPLE_CHAPTERS, 160_000), null);
    assert.strictEqual(findActiveChapterId(SAMPLE_CHAPTERS, 180_000), "ch_3");
    // Final chapter includes its endMs
    assert.strictEqual(findActiveChapterId(SAMPLE_CHAPTERS, 240_000), "ch_3");
    assert.strictEqual(findActiveChapterId(SAMPLE_CHAPTERS, 240_001), null);
    assert.strictEqual(findActiveChapterId(SAMPLE_CHAPTERS, null), null);
    assert.strictEqual(findActiveChapterId(SAMPLE_CHAPTERS, -100), null);
    assert.strictEqual(findActiveChapterId([], 1000), null);
  });

  it("computes proportional marker bounds and clamps to [0, 100]", () => {
    assert.deepStrictEqual(
      getChapterMarkerBounds(SAMPLE_CHAPTERS[0], 240_000),
      { leftPercent: 0, widthPercent: 25 }
    );
    assert.deepStrictEqual(
      getChapterMarkerBounds(SAMPLE_CHAPTERS[1], 240_000),
      { leftPercent: 25, widthPercent: 37.5 }
    );
    // Point marker receives minimum clickable width
    assert.deepStrictEqual(
      getChapterMarkerBounds({ startMs: 120_000, endMs: 120_000 }, 240_000),
      { leftPercent: 50, widthPercent: 0.75 }
    );
    assert.strictEqual(getChapterMarkerBounds(SAMPLE_CHAPTERS[0], 0), null);
    assert.strictEqual(getChapterMarkerBounds(SAMPLE_CHAPTERS[0], null), null);
  });
});

describe("chapter UI components SSR states (#361)", () => {
  it("renders loading, empty, error, policy-restricted, and active chapter states cleanly", () => {
    const loadingHtml = renderToStaticMarkup(
      React.createElement(MeetingChaptersList, {
        chapters: [],
        activeChapterId: null,
        isLoading: true,
        isError: false,
        onSelectChapter: () => {},
      })
    );
    assert.match(loadingHtml, /Loading meeting chapters/);

    const emptyHtml = renderToStaticMarkup(
      React.createElement(MeetingChaptersList, {
        chapters: [],
        activeChapterId: null,
        isLoading: false,
        isError: false,
        onSelectChapter: () => {},
      })
    );
    assert.match(emptyHtml, /No chapters available/);

    const errorHtml = renderToStaticMarkup(
      React.createElement(MeetingChaptersList, {
        chapters: [],
        activeChapterId: null,
        isLoading: false,
        isError: true,
        errorMessage: "Network timeout",
        onRetry: () => {},
        onSelectChapter: () => {},
      })
    );
    assert.match(errorHtml, /Unable to load chapters/);
    assert.match(errorHtml, /Network timeout/);
    assert.match(errorHtml, /Retry/);

    const restrictedHtml = renderToStaticMarkup(
      React.createElement(MeetingChaptersList, {
        chapters: [],
        activeChapterId: null,
        isLoading: false,
        isError: false,
        isPolicyRestricted: true,
        isRevoked: true,
        onSelectChapter: () => {},
      })
    );
    assert.match(restrictedHtml, /media access has been revoked/);

    const populatedHtml = renderToStaticMarkup(
      React.createElement(MeetingChaptersList, {
        chapters: SAMPLE_CHAPTERS,
        activeChapterId: "ch_2",
        isLoading: false,
        isError: false,
        onSelectChapter: () => {},
      })
    );
    assert.match(populatedHtml, /3 chapters/);
    assert.match(populatedHtml, /Budget Review/);
    assert.match(populatedHtml, /01:00 – 02:30/);
    assert.match(populatedHtml, /Playing/);
    assert.match(populatedHtml, /aria-current="true"/);

    const markerBarHtml = renderToStaticMarkup(
      React.createElement(ChapterMarkerBar, {
        chapters: SAMPLE_CHAPTERS,
        totalDurationMs: 240_000,
        activeChapterId: "ch_2",
        onSelectChapter: () => {},
      })
    );
    assert.match(markerBarHtml, /aria-label="Chapter markers"/);
    assert.match(markerBarHtml, /Chapter 2: Budget Review \(01:00 to 02:30\)/);
  });
});
