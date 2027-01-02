"use client";

import {
  ActivityIcon,
  AlertCircleIcon,
  AlertTriangleIcon,
  HelpCircleIcon,
  MinusCircleIcon,
  PlayIcon,
  RefreshCwIcon,
  SmileIcon,
} from "lucide-react";
import {
  Bar,
  BarChart,
  CartesianGrid,
  Cell,
  XAxis,
  YAxis,
} from "recharts";

import type { MeetingEngagementSentimentValue } from "@/db/schema";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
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
import { Skeleton } from "@/components/ui/skeleton";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";

import { formatTranscriptTimestamp } from "./format-transcript-timestamp";

export interface EngagementSegmentItem {
  id: string;
  segmentIndex: number;
  startMs: number;
  endMs: number;
  sentiment: MeetingEngagementSentimentValue;
  engagementScore: number;
  topicLabel: string;
}

export const SENTIMENT_META: Readonly<
  Record<
    MeetingEngagementSentimentValue,
    {
      label: string;
      color: string;
      badgeVariant: "default" | "secondary" | "destructive" | "outline";
      icon: typeof SmileIcon;
    }
  >
> = {
  positive: {
    label: "Positive",
    color: "var(--chart-2)",
    badgeVariant: "secondary",
    icon: SmileIcon,
  },
  neutral: {
    label: "Neutral",
    color: "var(--chart-3)",
    badgeVariant: "outline",
    icon: MinusCircleIcon,
  },
  tense: {
    label: "Tense",
    color: "var(--chart-5)",
    badgeVariant: "destructive",
    icon: AlertTriangleIcon,
  },
  question_heavy: {
    label: "Question-heavy",
    color: "var(--chart-4)",
    badgeVariant: "secondary",
    icon: HelpCircleIcon,
  },
};

const engagementChartConfig = {
  engagementPercent: {
    label: "Estimated engagement",
    color: "var(--chart-2)",
  },
} satisfies ChartConfig;

interface EngagementTimelineProps {
  segments: ReadonlyArray<EngagementSegmentItem>;
  isLoading: boolean;
  isError: boolean;
  isPolicyRestricted?: boolean;
  isRevoked?: boolean;
  isRetrying?: boolean;
  errorMessage?: string;
  canSeekRecording?: boolean;
  onRetry?: () => void;
  onSelectSegment: (startMs: number) => void;
}

export function toEngagementChartData(
  segments: ReadonlyArray<EngagementSegmentItem>
) {
  return segments.map((segment) => {
    const startLabel = formatTranscriptTimestamp(segment.startMs) ?? "00:00";
    const endLabel = formatTranscriptTimestamp(segment.endMs) ?? startLabel;
    return {
      ...segment,
      engagementPercent: Math.round(segment.engagementScore * 100),
      timeRangeLabel: `${startLabel} – ${endLabel}`,
      startLabel,
      sentimentLabel: SENTIMENT_META[segment.sentiment].label,
    };
  });
}

export const EngagementTimeline = ({
  segments,
  isLoading,
  isError,
  isPolicyRestricted = false,
  isRevoked = false,
  isRetrying = false,
  errorMessage,
  canSeekRecording = true,
  onRetry,
  onSelectSegment,
}: EngagementTimelineProps) => {
  const chartData = toEngagementChartData(segments);

  return (
    <Card className="mt-4">
      <CardHeader>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <CardTitle className="flex items-center gap-2 text-base">
              <ActivityIcon
                className="size-4 text-muted-foreground"
                aria-hidden="true"
              />
              Sentiment &amp; engagement timeline
            </CardTitle>
            <CardDescription>
              Estimated conversation-level tone and activity derived from
              transcript windows
            </CardDescription>
          </div>
          {!isLoading && !isError && !isPolicyRestricted && segments.length > 0 && (
            <Badge variant="outline" className="tabular-nums">
              {segments.length} {segments.length === 1 ? "segment" : "segments"}
            </Badge>
          )}
        </div>
      </CardHeader>

      <CardContent>
        {isPolicyRestricted ? (
          <p className="text-sm text-muted-foreground" role="status">
            {isRevoked
              ? "Engagement timeline analytics are hidden because media access has been revoked for this meeting."
              : "Engagement timeline analytics are hidden because transcript access is disabled by this meeting's access policy."}
          </p>
        ) : isLoading ? (
          <div
            className="space-y-3"
            role="status"
            aria-label="Loading engagement timeline"
          >
            <Skeleton className="h-[220px] w-full" />
            <Skeleton className="h-24 w-full" />
          </div>
        ) : isError ? (
          <div
            className="flex flex-wrap items-center justify-between gap-3 rounded-md border border-destructive/40 bg-destructive/5 p-3 text-sm"
            role="alert"
          >
            <div className="flex items-center gap-2 text-destructive">
              <AlertCircleIcon className="size-4 shrink-0" aria-hidden="true" />
              <span>
                {errorMessage ||
                  "Unable to load engagement timeline analytics right now."}
              </span>
            </div>
            {onRetry && (
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={onRetry}
                disabled={isRetrying}
              >
                <RefreshCwIcon
                  className={`mr-1.5 size-3.5 ${isRetrying ? "animate-spin" : ""}`}
                  aria-hidden="true"
                />
                Retry
              </Button>
            )}
          </div>
        ) : segments.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            No engagement timeline segments are available for this meeting.
          </p>
        ) : (
          <div className="space-y-5">
            <div
              className="flex flex-wrap items-center gap-3 text-xs"
              aria-label="Sentiment legend"
            >
              {(
                Object.entries(SENTIMENT_META) as Array<
                  [
                    MeetingEngagementSentimentValue,
                    (typeof SENTIMENT_META)[MeetingEngagementSentimentValue],
                  ]
                >
              ).map(([key, meta]) => {
                const Icon = meta.icon;
                return (
                  <span key={key} className="inline-flex items-center gap-1.5">
                    <span
                      className="size-2.5 rounded-full"
                      style={{ backgroundColor: meta.color }}
                      aria-hidden="true"
                    />
                    <Icon className="size-3.5 text-muted-foreground" aria-hidden="true" />
                    <span>{meta.label}</span>
                  </span>
                );
              })}
            </div>

            <ChartContainer
              config={engagementChartConfig}
              className="h-[240px] w-full aspect-auto"
              aria-label="Bar chart of estimated conversation engagement percentage across meeting timestamps"
            >
              <BarChart
                data={chartData}
                margin={{ left: 4, right: 12, top: 8, bottom: 4 }}
              >
                <CartesianGrid vertical={false} strokeDasharray="3 3" />
                <XAxis
                  dataKey="startMs"
                  type="number"
                  domain={["dataMin", "dataMax"]}
                  tickLine={false}
                  axisLine={false}
                  tickMargin={8}
                  tickFormatter={(value: number) =>
                    formatTranscriptTimestamp(value) ?? "00:00"
                  }
                />
                <YAxis
                  domain={[0, 100]}
                  tickLine={false}
                  axisLine={false}
                  width={44}
                  tickFormatter={(value: number) => `${value}%`}
                />
                <ChartTooltip
                  cursor={{ fill: "var(--muted)", opacity: 0.4 }}
                  content={({ active, payload }) => {
                    if (!active || !payload?.length) return null;
                    const entry = payload[0]
                      .payload as (typeof chartData)[number];
                    return (
                      <div className="rounded-lg border bg-background px-3 py-2 text-xs shadow-md space-y-1">
                        <p className="font-medium">{entry.topicLabel}</p>
                        <p className="text-muted-foreground tabular-nums">
                          Window: {entry.timeRangeLabel}
                        </p>
                        <p className="text-muted-foreground">
                          Tone:{" "}
                          <span className="font-medium text-foreground">
                            {entry.sentimentLabel}
                          </span>
                        </p>
                        <p className="text-muted-foreground tabular-nums">
                          Est. engagement:{" "}
                          <span className="font-medium text-foreground">
                            {entry.engagementPercent}%
                          </span>
                        </p>
                      </div>
                    );
                  }}
                />
                <Bar
                  dataKey="engagementPercent"
                  radius={[4, 4, 0, 0]}
                  maxBarSize={36}
                  isAnimationActive={false}
                  className="cursor-pointer"
                  onClick={(barData) => {
                    const startMs = (barData as { startMs?: unknown })?.startMs;
                    if (typeof startMs === "number") {
                      onSelectSegment(startMs);
                    }
                  }}
                >
                  {chartData.map((entry) => (
                    <Cell
                      key={entry.id}
                      fill={SENTIMENT_META[entry.sentiment].color}
                    />
                  ))}
                </Bar>
              </BarChart>
            </ChartContainer>

            <p className="text-xs text-muted-foreground">
              Scores reflect transcript-based estimates of conversation activity
              per window and do not measure individual emotions or attention.
            </p>

            <Table aria-label="Engagement timeline segments">
              <TableHeader>
                <TableRow>
                  <TableHead>Time</TableHead>
                  <TableHead>Topic</TableHead>
                  <TableHead>Tone</TableHead>
                  <TableHead className="text-right">Est. engagement</TableHead>
                  <TableHead className="text-right">Jump</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {chartData.map((segment) => {
                  const meta = SENTIMENT_META[segment.sentiment];
                  const Icon = meta.icon;
                  return (
                    <TableRow key={segment.id}>
                      <TableCell className="whitespace-nowrap font-mono text-xs tabular-nums">
                        {segment.timeRangeLabel}
                      </TableCell>
                      <TableCell className="font-medium">
                        {segment.topicLabel}
                      </TableCell>
                      <TableCell>
                        <Badge
                          variant={meta.badgeVariant}
                          className="inline-flex items-center gap-1"
                        >
                          <Icon className="size-3" aria-hidden="true" />
                          {meta.label}
                        </Badge>
                      </TableCell>
                      <TableCell className="text-right tabular-nums">
                        {segment.engagementPercent}%
                      </TableCell>
                      <TableCell className="text-right">
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          onClick={() => onSelectSegment(segment.startMs)}
                          aria-label={
                            canSeekRecording
                              ? `Jump to ${segment.topicLabel} at ${segment.startLabel}`
                              : `View ${segment.topicLabel} at ${segment.startLabel}`
                          }
                        >
                          <PlayIcon className="mr-1 size-3.5" aria-hidden="true" />
                          {segment.startLabel}
                        </Button>
                      </TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          </div>
        )}
      </CardContent>
    </Card>
  );
};
