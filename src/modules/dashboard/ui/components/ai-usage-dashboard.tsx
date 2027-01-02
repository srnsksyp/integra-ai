"use client";

import { useState } from "react";
import Link from "next/link";
import { useMutation, useQuery } from "@tanstack/react-query";
import {
  endOfDay,
  format,
  parseISO,
  startOfDay,
  subDays,
} from "date-fns";
import type { DateRange } from "react-day-picker";
import {
  AlertCircleIcon,
  BarChart3Icon,
  CalendarDaysIcon,
  CheckCircle2Icon,
  CoinsIcon,
  CpuIcon,
  DownloadIcon,
  GaugeIcon,
  InfoIcon,
  Loader2Icon,
  RefreshCwIcon,
  XCircleIcon,
} from "lucide-react";
import {
  Bar,
  BarChart,
  CartesianGrid,
  Cell,
  XAxis,
  YAxis,
} from "recharts";
import { toast } from "sonner";

import { useTRPC } from "@/trpc/client";
import { useIsMobile } from "@/hooks/use-mobile";
import { formatUsdMicros } from "@/lib/ai-pricing";
import { isReversedDateRange, REVERSED_DATE_RANGE_MESSAGE } from "@/lib/filters";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Calendar } from "@/components/ui/calendar";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import {
  ChartContainer,
  ChartLegend,
  ChartLegendContent,
  ChartTooltip,
  type ChartConfig,
} from "@/components/ui/chart";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import { Skeleton } from "@/components/ui/skeleton";
import { Switch } from "@/components/ui/switch";
import { Label } from "@/components/ui/label";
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
  formatSuccessRate,
  formatTokenCount,
  triggerCsvDownload,
} from "./usage-formatting";

const pipelineChartConfig = {
  promptTokens: { label: "Input tokens", color: "var(--chart-1)" },
  completionTokens: { label: "Output tokens", color: "var(--chart-2)" },
} satisfies ChartConfig;

const modelChartConfig = {
  estimatedCostUsdMicros: { label: "Estimated cost", color: "var(--chart-3)" },
} satisfies ChartConfig;

const MODEL_CHART_COLORS = [
  "var(--chart-1)",
  "var(--chart-2)",
  "var(--chart-3)",
  "var(--chart-4)",
  "var(--chart-5)",
] as const;

type DateRangeState = {
  from: string;
  to: string;
};

export const AiUsageDashboard = () => {
  const trpc = useTRPC();
  const isMobile = useIsMobile();

  const [dateRange, setDateRange] = useState<DateRangeState>({
    from: "",
    to: "",
  });
  const [activePreset, setActivePreset] = useState<"all" | "7d" | "30d" | "custom">("all");
  const [liveUpdatesEnabled, setLiveUpdatesEnabled] = useState(true);

  const isRangeReversed = isReversedDateRange(dateRange.from, dateRange.to);
  const hasDateFilter = Boolean(dateRange.from || dateRange.to);

  const queryInput = {
    from: dateRange.from || null,
    to: dateRange.to || null,
  };

  const usageQuery = useQuery({
    ...trpc.dashboard.getUsageSummary.queryOptions(queryInput),
    enabled: !isRangeReversed,
    refetchInterval: liveUpdatesEnabled && !isRangeReversed ? 30_000 : false,
    refetchIntervalInBackground: false,
  });

  const exportCsv = useMutation(
    trpc.dashboard.exportUsageCsv.mutationOptions({
      onSuccess: (result) => {
        triggerCsvDownload(result.csv, result.filename);
        if (result.truncated) {
          toast.info(
            `Exported the latest ${result.rowCount.toLocaleString("en-US")} telemetry events.`
          );
        } else {
          toast.success(
            `Exported ${result.rowCount.toLocaleString("en-US")} telemetry ${
              result.rowCount === 1 ? "event" : "events"
            }.`
          );
        }
      },
      onError: (error) => {
        toast.error(error.message || "Unable to export AI usage CSV.");
      },
    })
  );

  const selectedRange: DateRange | undefined =
    dateRange.from || dateRange.to
      ? {
          from: dateRange.from ? parseISO(dateRange.from) : undefined,
          to: dateRange.to ? parseISO(dateRange.to) : undefined,
        }
      : undefined;

  const onCalendarSelect = (range: DateRange | undefined) => {
    setActivePreset(range?.from || range?.to ? "custom" : "all");
    setDateRange({
      from: range?.from ? startOfDay(range.from).toISOString() : "",
      to: range?.to ? endOfDay(range.to).toISOString() : "",
    });
  };

  const applyPresetDays = (days: number | null) => {
    if (days === null) {
      setActivePreset("all");
      setDateRange({ from: "", to: "" });
      return;
    }
    setActivePreset(days === 7 ? "7d" : "30d");
    const now = new Date();
    setDateRange({
      from: startOfDay(subDays(now, days - 1)).toISOString(),
      to: endOfDay(now).toISOString(),
    });
  };

  const dateLabel =
    selectedRange?.from && selectedRange?.to
      ? `${format(selectedRange.from, "LLL dd, y")} - ${format(
          selectedRange.to,
          "LLL dd, y"
        )}`
      : selectedRange?.from
        ? `From ${format(selectedRange.from, "LLL dd, y")}`
        : selectedRange?.to
          ? `Until ${format(selectedRange.to, "LLL dd, y")}`
          : "All dates";

  const handleExport = () => {
    if (isRangeReversed) return;
    exportCsv.mutate({
      ...queryInput,
      localFrom: selectedRange?.from ? format(selectedRange.from, "yyyy-MM-dd") : undefined,
      localTo: selectedRange?.to ? format(selectedRange.to, "yyyy-MM-dd") : undefined,
    });
  };

  const data = usageQuery.data;
  const totals = data?.totals;

  const pipelineChartData =
    data?.byPipeline.map((row) => ({
      ...row,
      label: formatPipelineLabel(row.pipeline),
    })) ?? [];

  const modelChartData =
    data?.byModel.map((row) => ({
      ...row,
      costUsd: row.estimatedCostUsdMicros / 1_000_000,
    })) ?? [];

  return (
    <section
      aria-labelledby="usage-dashboard-heading"
      className="min-w-0 space-y-6"
    >
      <div className="flex flex-col justify-between gap-4 lg:flex-row lg:items-center">
        <div className="space-y-1">
          <h2
            id="usage-dashboard-heading"
            className="text-xl font-semibold tracking-tight"
          >
            Usage &amp; Cost
          </h2>
          <p className="text-sm text-muted-foreground">
            Owner-scoped AI token consumption, processing latency, and estimated
            OpenAI costs across your meetings.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="flex items-center gap-1 rounded-md border bg-background p-1">
            <Button
              type="button"
              variant={activePreset === "all" ? "secondary" : "ghost"}
              size="sm"
              className="h-7 px-2.5 text-xs"
              onClick={() => applyPresetDays(null)}
            >
              All
            </Button>
            <Button
              type="button"
              variant={activePreset === "7d" ? "secondary" : "ghost"}
              size="sm"
              className="h-7 px-2.5 text-xs"
              onClick={() => applyPresetDays(7)}
            >
              7d
            </Button>
            <Button
              type="button"
              variant={activePreset === "30d" ? "secondary" : "ghost"}
              size="sm"
              className="h-7 px-2.5 text-xs"
              onClick={() => applyPresetDays(30)}
            >
              30d
            </Button>
          </div>

          <Popover>
            <PopoverTrigger asChild>
              <Button
                type="button"
                variant="outline"
                size="sm"
                aria-label="Filter AI usage by date range"
                className={isRangeReversed ? "border-destructive" : undefined}
              >
                <CalendarDaysIcon className="mr-1.5 size-4" aria-hidden="true" />
                <span>{dateLabel}</span>
              </Button>
            </PopoverTrigger>
            <PopoverContent className="w-auto p-0" align="end">
              <Calendar
                mode="range"
                selected={selectedRange}
                onSelect={onCalendarSelect}
                numberOfMonths={isMobile ? 1 : 2}
                autoFocus
              />
              {isRangeReversed && (
                <p
                  className="border-t p-2 text-sm text-destructive"
                  role="alert"
                >
                  {REVERSED_DATE_RANGE_MESSAGE}
                </p>
              )}
              {hasDateFilter && (
                <div className="border-t p-2">
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="w-full"
                    onClick={() => applyPresetDays(null)}
                  >
                    Clear date range
                  </Button>
                </div>
              )}
            </PopoverContent>
          </Popover>

          <div className="flex items-center gap-2 rounded-md border px-2.5 py-1.5">
            <Switch
              id="usage-live-updates"
              checked={liveUpdatesEnabled}
              onCheckedChange={setLiveUpdatesEnabled}
              aria-label="Toggle automatic telemetry refresh every 30 seconds"
            />
            <Label
              htmlFor="usage-live-updates"
              className="cursor-pointer text-xs font-medium"
            >
              Auto-refresh
            </Label>
          </div>

          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => void usageQuery.refetch()}
            disabled={usageQuery.isFetching || isRangeReversed}
            aria-label="Refresh AI usage telemetry"
          >
            <RefreshCwIcon
              className={`mr-1.5 size-4 ${
                usageQuery.isFetching ? "animate-spin" : ""
              }`}
              aria-hidden="true"
            />
            Refresh
          </Button>

          <Button
            type="button"
            size="sm"
            onClick={handleExport}
            disabled={exportCsv.isPending || isRangeReversed}
            aria-label="Export AI usage telemetry as CSV"
          >
            {exportCsv.isPending ? (
              <Loader2Icon
                className="mr-1.5 size-4 animate-spin"
                aria-hidden="true"
              />
            ) : (
              <DownloadIcon className="mr-1.5 size-4" aria-hidden="true" />
            )}
            {exportCsv.isPending ? "Exporting…" : "Export CSV"}
          </Button>
        </div>
      </div>

      {isRangeReversed && (
        <Alert variant="destructive" role="alert">
          <AlertCircleIcon className="size-4" aria-hidden="true" />
          <AlertTitle>Invalid date range</AlertTitle>
          <AlertDescription className="flex flex-wrap items-center justify-between gap-2">
            <span>{REVERSED_DATE_RANGE_MESSAGE}</span>
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => applyPresetDays(null)}
            >
              Reset dates
            </Button>
          </AlertDescription>
        </Alert>
      )}

      {exportCsv.isError && (
        <Alert variant="destructive" role="alert">
          <AlertCircleIcon className="size-4" aria-hidden="true" />
          <AlertTitle>CSV export failed</AlertTitle>
          <AlertDescription className="flex flex-wrap items-center justify-between gap-2">
            <span>
              {exportCsv.error.message ||
                "Could not generate the usage telemetry CSV export."}
            </span>
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={handleExport}
              disabled={exportCsv.isPending}
            >
              Retry export
            </Button>
          </AlertDescription>
        </Alert>
      )}

      {usageQuery.isPending && !isRangeReversed ? (
        <div
          className="space-y-4"
          role="status"
          aria-label="Loading AI usage telemetry"
        >
          <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
            {Array.from({ length: 4 }).map((_, idx) => (
              <Card key={idx}>
                <CardHeader className="pb-2">
                  <Skeleton className="h-4 w-28" />
                </CardHeader>
                <CardContent className="space-y-2">
                  <Skeleton className="h-8 w-24" />
                  <Skeleton className="h-3 w-36" />
                </CardContent>
              </Card>
            ))}
          </div>
          <div className="grid gap-4 xl:grid-cols-2">
            <Skeleton className="h-[300px] w-full rounded-xl" />
            <Skeleton className="h-[300px] w-full rounded-xl" />
          </div>
        </div>
      ) : usageQuery.isError ? (
        <Alert variant="destructive" role="alert">
          <AlertCircleIcon className="size-4" aria-hidden="true" />
          <AlertTitle>Unable to load AI usage telemetry</AlertTitle>
          <AlertDescription className="flex flex-wrap items-center justify-between gap-3 pt-1">
            <span>
              {usageQuery.error.message ||
                "An unexpected error occurred while loading telemetry."}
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
      ) : !data || !totals ? null : !data.hasAnyHistory ? (
        <Card>
          <CardContent className="flex flex-col items-center justify-center gap-3 py-12 text-center">
            <BarChart3Icon
              className="size-10 text-muted-foreground"
              aria-hidden="true"
            />
            <div className="space-y-1">
              <h3 className="text-base font-medium">No AI usage recorded yet</h3>
              <p className="max-w-md text-sm text-muted-foreground">
                Run a meeting summary, extract tasks or risks, or ask the AI
                assistant a question to start tracking token usage, estimated
                costs, and latency.
              </p>
            </div>
            <Button asChild size="sm" variant="outline">
              <Link href="/meetings">Go to meetings</Link>
            </Button>
          </CardContent>
        </Card>
      ) : totals.eventCount === 0 ? (
        <Card>
          <CardContent className="flex flex-col items-center justify-center gap-3 py-12 text-center">
            <CalendarDaysIcon
              className="size-10 text-muted-foreground"
              aria-hidden="true"
            />
            <div className="space-y-1">
              <h3 className="text-base font-medium">
                No AI usage in the selected date range
              </h3>
              <p className="max-w-md text-sm text-muted-foreground">
                Try expanding or clearing the date filter to view earlier AI
                pipeline activity.
              </p>
            </div>
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => applyPresetDays(null)}
            >
              <XCircleIcon className="mr-1.5 size-4" aria-hidden="true" />
              Clear date range
            </Button>
          </CardContent>
        </Card>
      ) : (
        <>
          {(totals.unknownPricingEventsCount > 0 ||
            totals.missingUsageEventsCount > 0) && (
            <Alert role="status">
              <InfoIcon className="size-4" aria-hidden="true" />
              <AlertTitle>Cost &amp; token telemetry notes</AlertTitle>
              <AlertDescription className="space-y-1 text-xs">
                {totals.unknownPricingEventsCount > 0 && (
                  <p>
                    {totals.unknownPricingEventsCount}{" "}
                    {totals.unknownPricingEventsCount === 1
                      ? "attempt used"
                      : "attempts used"}{" "}
                    a model without configured pricing. These attempts are
                    excluded from the cost estimate.
                  </p>
                )}
                {totals.missingUsageEventsCount > 0 && (
                  <p>
                    {totals.missingUsageEventsCount}{" "}
                    {totals.missingUsageEventsCount === 1
                      ? "attempt did"
                      : "attempts did"}{" "}
                    not include provider token counts and are excluded from
                    token and cost totals.
                  </p>
                )}
              </AlertDescription>
            </Alert>
          )}

          <div className="grid min-w-0 gap-3 sm:grid-cols-2 xl:grid-cols-4">
            <Card className="min-w-0">
              <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
                <CardDescription>Total AI tokens</CardDescription>
                <CpuIcon
                  className="size-4 text-muted-foreground"
                  aria-hidden="true"
                />
              </CardHeader>
              <CardContent>
                <div className="text-2xl font-semibold tabular-nums">
                  {formatTokenCount(totals.totalTokens)}
                </div>
                <p className="mt-1 text-xs text-muted-foreground tabular-nums">
                  {formatTokenCount(totals.promptTokens)} in ·{" "}
                  {formatTokenCount(totals.completionTokens)} out
                </p>
              </CardContent>
            </Card>

            <Card className="min-w-0">
              <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
                <CardDescription>Estimated AI cost</CardDescription>
                <CoinsIcon
                  className="size-4 text-muted-foreground"
                  aria-hidden="true"
                />
              </CardHeader>
              <CardContent>
                <div className="text-2xl font-semibold tabular-nums">
                  {totals.pricedEventsCount
                    ? formatUsdMicros(totals.estimatedCostUsdMicros)
                    : "Unavailable"}
                </div>
                <p className="mt-1 text-xs text-muted-foreground">
                  Estimate based on standard OpenAI rates
                </p>
              </CardContent>
            </Card>

            <Card className="min-w-0">
              <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
                <CardDescription>Average attempt latency</CardDescription>
                <GaugeIcon
                  className="size-4 text-muted-foreground"
                  aria-hidden="true"
                />
              </CardHeader>
              <CardContent>
                <div className="text-2xl font-semibold tabular-nums">
                  {formatLatencyMs(totals.avgLatencyMs)}
                </div>
                <p className="mt-1 text-xs text-muted-foreground">
                  Mean recorded duration per attempt
                </p>
              </CardContent>
            </Card>

            <Card className="min-w-0">
              <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
                <CardDescription>AI attempts</CardDescription>
                <CheckCircle2Icon
                  className="size-4 text-muted-foreground"
                  aria-hidden="true"
                />
              </CardHeader>
              <CardContent>
                <div className="text-2xl font-semibold tabular-nums">
                  {totals.eventCount.toLocaleString("en-US")}
                </div>
                <p className="mt-1 text-xs text-muted-foreground tabular-nums">
                  {totals.succeededCount} succeeded · {totals.failedCount}{" "}
                  failed ({formatSuccessRate(totals.succeededCount, totals.eventCount)}) ·{" "}
                  {formatRetryCount(totals)}
                </p>
              </CardContent>
            </Card>
          </div>

          <div className="grid min-w-0 gap-4 xl:grid-cols-2">
            <Card className="min-w-0 overflow-hidden">
              <CardHeader>
                <CardTitle className="text-base">
                  Token usage by pipeline
                </CardTitle>
                <CardDescription>
                  Input and output tokens grouped by AI pipeline
                </CardDescription>
              </CardHeader>
              <CardContent className="min-w-0 space-y-4">
                <ChartContainer
                  config={pipelineChartConfig}
                  className="h-[250px] w-full aspect-auto"
                  aria-label="Bar chart showing input and output token usage by AI pipeline"
                >
                  <BarChart
                    data={pipelineChartData}
                    margin={{ left: 4, right: 12, top: 8, bottom: 4 }}
                  >
                    <CartesianGrid vertical={false} strokeDasharray="3 3" />
                    <XAxis
                      dataKey="label"
                      tickLine={false}
                      axisLine={false}
                      tickMargin={8}
                    />
                    <YAxis
                      tickLine={false}
                      axisLine={false}
                      width={56}
                      tickFormatter={(val: number) =>
                        val >= 1_000
                          ? `${(val / 1_000).toFixed(val >= 10_000 ? 0 : 1)}k`
                          : String(val)
                      }
                    />
                    <ChartTooltip
                      cursor={{ fill: "var(--muted)", opacity: 0.4 }}
                      content={({ active, payload }) => {
                        if (!active || !payload?.length) return null;
                        const item = payload[0]
                          .payload as (typeof pipelineChartData)[number];
                        return (
                          <div className="rounded-lg border bg-background px-3 py-2 text-xs shadow-md space-y-1">
                            <p className="font-medium">{item.label}</p>
                            <p className="text-muted-foreground">
                              Input:{" "}
                              <span className="font-medium text-foreground tabular-nums">
                                {formatTokenCount(item.promptTokens)}
                              </span>
                            </p>
                            <p className="text-muted-foreground">
                              Output:{" "}
                              <span className="font-medium text-foreground tabular-nums">
                                {formatTokenCount(item.completionTokens)}
                              </span>
                            </p>
                            <p className="text-muted-foreground">
                              Est. cost:{" "}
                              <span className="font-medium text-foreground tabular-nums">
                                {formatUsdMicros(item.estimatedCostUsdMicros)}
                              </span>
                            </p>
                            <p className="text-muted-foreground">
                              Avg latency:{" "}
                              <span className="font-medium text-foreground tabular-nums">
                                {formatLatencyMs(item.avgLatencyMs)}
                              </span>
                            </p>
                          </div>
                        );
                      }}
                    />
                    <ChartLegend content={<ChartLegendContent />} />
                    <Bar
                      dataKey="promptTokens"
                      stackId="tokens"
                      fill="var(--color-promptTokens)"
                      radius={[0, 0, 0, 0]}
                      isAnimationActive={false}
                    />
                    <Bar
                      dataKey="completionTokens"
                      stackId="tokens"
                      fill="var(--color-completionTokens)"
                      radius={[4, 4, 0, 0]}
                      isAnimationActive={false}
                    />
                  </BarChart>
                </ChartContainer>

                <div className="divide-y rounded-md border">
                  {pipelineChartData.map((row) => (
                    <div
                      key={row.pipeline}
                      className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-xs"
                    >
                      <div className="flex items-center gap-2 font-medium">
                        <span>{row.label}</span>
                        <Badge variant="secondary" className="text-[11px]">
                          {row.eventCount} attempts
                        </Badge>
                      </div>
                      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-muted-foreground tabular-nums">
                        <span>{formatTokenCount(row.totalTokens)} tokens</span>
                        <span>{formatLatencyMs(row.avgLatencyMs)}</span>
                        <span>{formatRetryCount(row)}</span>
                        <span className="font-medium text-foreground">
                          {formatUsdMicros(row.estimatedCostUsdMicros)}
                        </span>
                      </div>
                    </div>
                  ))}
                </div>
              </CardContent>
            </Card>

            <Card className="min-w-0 overflow-hidden">
              <CardHeader>
                <CardTitle className="text-base">
                  Estimated cost by model
                </CardTitle>
                <CardDescription>
                  Estimated spend and token volume per OpenAI model
                </CardDescription>
              </CardHeader>
              <CardContent className="min-w-0 space-y-4">
                <ChartContainer
                  config={modelChartConfig}
                  className="h-[250px] w-full aspect-auto"
                  aria-label="Bar chart showing estimated AI cost in USD by model"
                >
                  <BarChart
                    data={modelChartData}
                    layout="vertical"
                    margin={{ left: 8, right: 20, top: 8, bottom: 4 }}
                  >
                    <CartesianGrid horizontal={false} strokeDasharray="3 3" />
                    <XAxis
                      type="number"
                      tickLine={false}
                      axisLine={false}
                      tickFormatter={(val: number) =>
                        val === 0 ? "$0" : `$${val.toFixed(4)}`
                      }
                    />
                    <YAxis
                      type="category"
                      dataKey="model"
                      width={120}
                      tickLine={false}
                      axisLine={false}
                    />
                    <ChartTooltip
                      cursor={{ fill: "var(--muted)", opacity: 0.4 }}
                      content={({ active, payload }) => {
                        if (!active || !payload?.length) return null;
                        const item = payload[0]
                          .payload as (typeof modelChartData)[number];
                        return (
                          <div className="rounded-lg border bg-background px-3 py-2 text-xs shadow-md space-y-1">
                            <p className="font-medium">{item.model}</p>
                            <p className="text-muted-foreground">
                              Est. cost:{" "}
                              <span className="font-medium text-foreground tabular-nums">
                                {formatUsdMicros(item.estimatedCostUsdMicros)}
                              </span>
                            </p>
                            <p className="text-muted-foreground">
                              Tokens:{" "}
                              <span className="font-medium text-foreground tabular-nums">
                                {formatTokenCount(item.totalTokens)}
                              </span>
                            </p>
                            <p className="text-muted-foreground">
                              Attempts:{" "}
                              <span className="font-medium text-foreground tabular-nums">
                                {item.eventCount}
                              </span>
                            </p>
                            {!item.hasKnownPricing && (
                              <p className="text-amber-600 dark:text-amber-400">
                                Pricing unknown
                              </p>
                            )}
                          </div>
                        );
                      }}
                    />
                    <Bar
                      dataKey="costUsd"
                      radius={[0, 4, 4, 0]}
                      maxBarSize={32}
                      isAnimationActive={false}
                    >
                      {modelChartData.map((entry, index) => (
                        <Cell
                          key={entry.model}
                          fill={
                            MODEL_CHART_COLORS[
                              index % MODEL_CHART_COLORS.length
                            ]
                          }
                        />
                      ))}
                    </Bar>
                  </BarChart>
                </ChartContainer>

                <div className="divide-y rounded-md border">
                  {modelChartData.map((row, index) => (
                    <div
                      key={row.model}
                      className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-xs"
                    >
                      <div className="flex items-center gap-2 min-w-0">
                        <span
                          className="size-2.5 shrink-0 rounded-full"
                          style={{
                            backgroundColor:
                              MODEL_CHART_COLORS[
                                index % MODEL_CHART_COLORS.length
                              ],
                          }}
                          aria-hidden="true"
                        />
                        <span className="truncate font-mono font-medium">
                          {row.model}
                        </span>
                        {!row.hasKnownPricing && (
                          <Badge variant="outline" className="text-[10px]">
                            Unknown pricing
                          </Badge>
                        )}
                      </div>
                      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-muted-foreground tabular-nums">
                        <span>{formatTokenCount(row.totalTokens)} tokens</span>
                        <span>{row.eventCount} attempts</span>
                        <span>{formatRetryCount(row)}</span>
                        <span className="font-medium text-foreground">
                          {formatUsdMicros(row.estimatedCostUsdMicros)}
                        </span>
                      </div>
                    </div>
                  ))}
                </div>
              </CardContent>
            </Card>
          </div>

          <Card className="min-w-0">
            <CardHeader>
              <CardTitle className="text-base">
                Per-meeting usage breakdown
              </CardTitle>
              <CardDescription>
                Token consumption, estimated cost, latency, and operation status
                for your meetings
                {data.meetingsTruncated && (
                  <span className="mt-1 block" role="status">
                    Showing the {data.meetings.length} most recently active entries.
                    Totals include all meetings in the selected range.
                  </span>
                )}
              </CardDescription>
            </CardHeader>
            <CardContent>
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Meeting</TableHead>
                    <TableHead className="text-right">Input</TableHead>
                    <TableHead className="text-right">Output</TableHead>
                    <TableHead className="text-right">Total</TableHead>
                    <TableHead className="text-right">Est. cost</TableHead>
                    <TableHead className="text-right">Avg latency</TableHead>
                    <TableHead className="text-right">Retries</TableHead>
                    <TableHead className="text-right">Status</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {data.meetings.map((row, index) => (
                    <TableRow key={row.meetingId ?? `deleted-${index}`}>
                      <TableCell className="max-w-[220px] font-medium">
                        {row.meetingId && row.meetingName ? (
                          <Link
                            href={`/meetings/${row.meetingId}?tab=usage`}
                            className="block truncate underline-offset-4 hover:underline"
                          >
                            {row.meetingName}
                          </Link>
                        ) : (
                          <span className="text-muted-foreground">
                            Deleted meeting
                          </span>
                        )}
                      </TableCell>
                      <TableCell className="text-right tabular-nums">
                        {formatTokenCount(row.promptTokens)}
                      </TableCell>
                      <TableCell className="text-right tabular-nums">
                        {formatTokenCount(row.completionTokens)}
                      </TableCell>
                      <TableCell className="text-right tabular-nums font-medium">
                        {formatTokenCount(row.totalTokens)}
                      </TableCell>
                      <TableCell className="text-right tabular-nums">
                        {formatUsdMicros(row.estimatedCostUsdMicros)}
                      </TableCell>
                      <TableCell className="text-right tabular-nums">
                        {formatLatencyMs(row.avgLatencyMs)}
                      </TableCell>
                      <TableCell className="text-right tabular-nums">
                        {formatRetryCount(row)}
                      </TableCell>
                      <TableCell className="text-right">
                        <Badge
                          variant={
                            row.failedCount > 0 && row.succeededCount === 0
                              ? "destructive"
                              : row.failedCount > 0
                                ? "outline"
                                : "secondary"
                          }
                          className="tabular-nums"
                        >
                          {row.succeededCount}/{row.eventCount} completed
                        </Badge>
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </CardContent>
          </Card>
        </>
      )}
    </section>
  );
};
