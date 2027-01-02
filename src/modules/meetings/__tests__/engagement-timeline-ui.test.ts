import assert from "node:assert/strict";
import { describe, it } from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

import {
  EngagementTimeline,
  toEngagementChartData,
  type EngagementSegmentItem,
} from "../ui/components/engagement-timeline";

(globalThis as { React?: typeof React }).React = React;

const SAMPLE_SEGMENTS: EngagementSegmentItem[] = [
  {
    id: "seg_1",
    segmentIndex: 0,
    startMs: 0,
    endMs: 120_000,
    sentiment: "positive",
    engagementScore: 0.82,
    topicLabel: "Q1 Roadmap Alignment",
  },
  {
    id: "seg_2",
    segmentIndex: 1,
    startMs: 120_000,
    endMs: 240_000,
    sentiment: "question_heavy",
    engagementScore: 0.64,
    topicLabel: "API Migration Questions",
  },
  {
    id: "seg_3",
    segmentIndex: 2,
    startMs: 240_000,
    endMs: 360_000,
    sentiment: "tense",
    engagementScore: 0.91,
    topicLabel: "Release Deadline Risk",
  },
];

describe("EngagementTimeline UI & chart helpers (#363)", () => {
  it("converts engagement scores and timestamps cleanly", () => {
    const data = toEngagementChartData(SAMPLE_SEGMENTS);
    assert.strictEqual(data[0].engagementPercent, 82);
    assert.strictEqual(data[0].timeRangeLabel, "00:00 – 02:00");
    assert.strictEqual(data[1].sentimentLabel, "Question-heavy");
    assert.strictEqual(data[2].engagementPercent, 91);
  });

  it("renders loading, empty, error, policy-restricted, and populated timeline states", () => {
    const loadingHtml = renderToStaticMarkup(
      React.createElement(EngagementTimeline, {
        segments: [],
        isLoading: true,
        isError: false,
        onSelectSegment: () => {},
      })
    );
    assert.match(loadingHtml, /Loading engagement timeline/);

    const emptyHtml = renderToStaticMarkup(
      React.createElement(EngagementTimeline, {
        segments: [],
        isLoading: false,
        isError: false,
        onSelectSegment: () => {},
      })
    );
    assert.match(emptyHtml, /No engagement timeline segments are available/);

    const errorHtml = renderToStaticMarkup(
      React.createElement(EngagementTimeline, {
        segments: [],
        isLoading: false,
        isError: true,
        errorMessage: "Service unavailable",
        onRetry: () => {},
        onSelectSegment: () => {},
      })
    );
    assert.match(errorHtml, /Service unavailable/);
    assert.match(errorHtml, /Retry/);

    const restrictedHtml = renderToStaticMarkup(
      React.createElement(EngagementTimeline, {
        segments: [],
        isLoading: false,
        isError: false,
        isPolicyRestricted: true,
        isRevoked: true,
        onSelectSegment: () => {},
      })
    );
    assert.match(restrictedHtml, /media access has been revoked/);

    const populatedHtml = renderToStaticMarkup(
      React.createElement(EngagementTimeline, {
        segments: SAMPLE_SEGMENTS,
        isLoading: false,
        isError: false,
        onSelectSegment: () => {},
      })
    );
    assert.match(populatedHtml, /3 segments/);
    assert.match(populatedHtml, /Q1 Roadmap Alignment/);
    assert.match(populatedHtml, /Question-heavy/);
    assert.match(populatedHtml, /82%/);
    assert.match(populatedHtml, /Jump to Q1 Roadmap Alignment at 00:00/);
  });
});
