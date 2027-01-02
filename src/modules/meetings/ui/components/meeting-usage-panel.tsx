"use client";

import { format } from "date-fns";
import { useQuery } from "@tanstack/react-query";
import {
  AlertCircleIcon,
  CheckCircle2Icon,
  CoinsIcon,
  CpuIcon,
  GaugeIcon,
  RefreshCwIcon,
} from "lucide-react";

import { useTRPC } from "@/trpc/client";
import { formatUsdMicros } from "@/lib/ai-pricing";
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
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import {
  formatLatencyMs,
  formatPipelineLabel,
  formatRetryCount,
  formatTokenCount,
} from "@/modules/dashboard/ui/components/usage-formatting";

interface MeetingUsagePanelProps {
  meetingId: string;
}

export const MeetingUsagePanel = ({ meetingId }: MeetingUsagePanelProps) => {
  const trpc = useTRPC();
  const usageQuery = useQuery(
    trpc.dashboard.getUsageByMeeting.queryOptions({ meetingId })
  );

  if (usageQuery.isPending) {
    return (
      <div
        className="space-y-4"
        role="status"
        aria-label="Loading meeting AI usage telemetry"
      >
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          {Array.from({ length: 4 }).map((_, idx) => (
            <Card key={idx}>
              <CardHeader className="pb-2">
                <Skeleton className="h-4 w-24" />
              </CardHeader>
              <CardContent>
                <Skeleton className="h-7 w-20" />
              </CardContent>
            </Card>
          ))}
        </div>
        <Skeleton className="h-48 w-full rounded-xl" />
      </div>
    );
  }

  if (usageQuery.isError) {
    return (
      <Alert variant="destructive" role="alert">
        <AlertCircleIcon className="size-4" aria-hidden="true" />
        <AlertTitle>Unable to load meeting AI usage</AlertTitle>
        <AlertDescription className="flex flex-wrap items-center justify-between gap-2 pt-1">
          <span>
            {usageQuery.error.message ||
              "Could not retrieve telemetry for this meeting."}
          </span>
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={() => void usageQuery.refetch()}
          >
            <RefreshCwIcon className="mr-1.5 size-3.5" aria-hidden="true" />
            Retry
          </Button>
        </AlertDescription>
      </Alert>
    );
  }

  const { meeting, totals, byPipeline, events } = usageQuery.data;
  const elapsed = meeting.aiProcessingElapsedMs;
  const processingTime = elapsed == null ? "Unavailable" : formatLatencyMs(elapsed);

  if (totals.eventCount === 0) {
    return (
      <Card>
        <CardContent className="flex flex-col items-center justify-center gap-2 py-10 text-center">
          <CpuIcon
            className="size-8 text-muted-foreground"
            aria-hidden="true"
          />
          <p className="font-medium">No AI usage recorded for this meeting</p>
          <p className="max-w-md text-sm text-muted-foreground">
            Elapsed automatic processing: {processingTime}
          </p>
        </CardContent>
      </Card>
    );
  }

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between gap-2">
        <p className="text-xs text-muted-foreground">
          Estimated costs use standard OpenAI list pricing for known models.
        </p>
        <Button
          type="button"
          size="sm"
          variant="outline"
          onClick={() => void usageQuery.refetch()}
          disabled={usageQuery.isFetching}
        >
          <RefreshCwIcon
            className={`mr-1.5 size-3.5 ${
              usageQuery.isFetching ? "animate-spin" : ""
            }`}
            aria-hidden="true"
          />
          Refresh
        </Button>
      </div>

      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <Card>
          <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
            <CardDescription>Total tokens</CardDescription>
            <CpuIcon className="size-4 text-muted-foreground" aria-hidden="true" />
          </CardHeader>
          <CardContent>
            <div className="text-xl font-semibold tabular-nums">
              {formatTokenCount(totals.totalTokens)}
            </div>
            <p className="mt-1 text-xs text-muted-foreground tabular-nums">
              {formatTokenCount(totals.promptTokens)} in ·{" "}
              {formatTokenCount(totals.completionTokens)} out
            </p>
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
            <CardDescription>Estimated cost</CardDescription>
            <CoinsIcon className="size-4 text-muted-foreground" aria-hidden="true" />
          </CardHeader>
          <CardContent>
            <div className="text-xl font-semibold tabular-nums">
              {totals.pricedEventsCount
                ? formatUsdMicros(totals.estimatedCostUsdMicros)
                : "Unavailable"}
            </div>
            <p className="mt-1 text-xs text-muted-foreground">
              {totals.pricedEventsCount === totals.eventCount
                ? "Estimated spend"
                : totals.pricedEventsCount > 0
                  ? "Partial estimate"
                  : "No priced operations"}
            </p>
            {totals.missingUsageEventsCount > 0 && (
              <p className="text-xs text-muted-foreground">
                Missing token usage for {totals.missingUsageEventsCount}{" "}
                {totals.missingUsageEventsCount === 1 ? "attempt" : "attempts"}.
              </p>
            )}
            {totals.unknownPricingEventsCount > 0 && (
              <p className="text-xs text-muted-foreground">
                Unknown pricing for {totals.unknownPricingEventsCount}{" "}
                {totals.unknownPricingEventsCount === 1 ? "attempt" : "attempts"}.
              </p>
            )}
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
            <CardDescription>Attempt duration</CardDescription>
            <GaugeIcon className="size-4 text-muted-foreground" aria-hidden="true" />
          </CardHeader>
          <CardContent>
            <div className="text-xl font-semibold tabular-nums">
              {formatLatencyMs(totals.totalAttemptDurationMs)} summed
            </div>
            <p className="mt-1 text-xs text-muted-foreground">
              {formatLatencyMs(totals.avgLatencyMs)} average · overlapping attempts count separately
            </p>
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
            <CardDescription>Recorded outcomes</CardDescription>
            <CheckCircle2Icon
              className="size-4 text-muted-foreground"
              aria-hidden="true"
            />
          </CardHeader>
          <CardContent>
            <div className="text-xl font-semibold tabular-nums">
              {totals.succeededCount} completed
            </div>
            <p className="mt-1 text-xs text-muted-foreground">
              {totals.eventCount} {totals.eventCount === 1 ? "attempt" : "attempts"} ·{" "}
              {formatRetryCount(totals)}
            </p>
          </CardContent>
        </Card>
      </div>

      <Card>
        <CardHeader className="pb-2">
          <CardTitle className="text-base">Elapsed automatic processing</CardTitle>
          <CardDescription>
            From the processing request through the workflow’s AI steps. Separately requested tasks and Ask AI have their own timings.
          </CardDescription>
        </CardHeader>
        <CardContent className="text-lg font-semibold tabular-nums">
          {processingTime}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="text-base">Pipeline breakdown</CardTitle>
          {!byPipeline.some((row) => row.pipeline === "ask_ai") && (
            <CardDescription>No Ask AI attempts recorded.</CardDescription>
          )}
        </CardHeader>
        <CardContent className="grid gap-2 sm:grid-cols-2 lg:grid-cols-4">
          {byPipeline.map((row) => (
            <div key={row.pipeline} className="rounded-lg border p-3 text-xs space-y-1">
              <div className="flex items-center justify-between font-medium">
                <span>{formatPipelineLabel(row.pipeline)}</span>
                <Badge variant="secondary">{row.succeededCount} completed</Badge>
              </div>
              <p className="text-muted-foreground tabular-nums">
                {row.eventCount} {row.eventCount === 1 ? "attempt" : "attempts"} · {formatRetryCount(row)}
              </p>
              <p className="text-muted-foreground tabular-nums">
                {formatTokenCount(row.totalTokens)} tokens ·{" "}
                {formatLatencyMs(row.totalAttemptDurationMs)} summed
              </p>
              <p className="font-medium tabular-nums">
                {row.pricedEventsCount
                  ? formatUsdMicros(row.estimatedCostUsdMicros)
                  : "Cost unavailable"}
                {row.pricedEventsCount > 0 && row.pricedEventsCount < row.eventCount
                  ? " measured"
                  : ""}
              </p>
            </div>
          ))}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="text-base">AI operation log</CardTitle>
          <CardDescription>
            Individual attempts and their measured costs
          </CardDescription>
        </CardHeader>
        <CardContent>
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Timestamp</TableHead>
                <TableHead>Pipeline</TableHead>
                <TableHead>Model</TableHead>
                <TableHead className="text-right">Input</TableHead>
                <TableHead className="text-right">Output</TableHead>
                <TableHead className="text-right">Latency</TableHead>
                <TableHead className="text-right">Est. cost</TableHead>
                <TableHead className="text-right">Retries</TableHead>
                <TableHead className="text-right">Status</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {events.map((event) => (
                <TableRow key={event.id}>
                  <TableCell className="whitespace-nowrap text-xs text-muted-foreground">
                    {format(new Date(event.createdAt), "MMM d, HH:mm:ss")}
                  </TableCell>
                  <TableCell className="font-medium">
                    {formatPipelineLabel(event.pipeline)}
                  </TableCell>
                  <TableCell className="font-mono text-xs">
                    {event.model}
                  </TableCell>
                  <TableCell className="text-right tabular-nums">
                    {formatTokenCount(event.promptTokens)}
                  </TableCell>
                  <TableCell className="text-right tabular-nums">
                    {formatTokenCount(event.completionTokens)}
                  </TableCell>
                  <TableCell className="text-right tabular-nums">
                    {formatLatencyMs(event.latencyMs)}
                  </TableCell>
                  <TableCell className="text-right tabular-nums">
                    {formatUsdMicros(event.estimatedCostUsdMicros)}
                  </TableCell>
                  <TableCell className="text-right tabular-nums">
                    {event.retryCount ?? "Unavailable"}
                  </TableCell>
                  <TableCell className="text-right">
                    <Badge
                      variant={
                        event.status === "succeeded" ? "secondary" : "destructive"
                      }
                      className="capitalize"
                    >
                      {event.status}
                    </Badge>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </CardContent>
      </Card>
    </div>
  );
};
