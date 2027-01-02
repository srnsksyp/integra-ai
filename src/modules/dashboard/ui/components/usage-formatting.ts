import type { AiUsagePipelineValue } from "@/db/schema";

export const PIPELINE_LABELS: Readonly<Record<AiUsagePipelineValue, string>> = {
  summary: "Summary",
  tasks: "Tasks",
  risks: "Risks",
  ask_ai: "Ask AI",
  chapters: "Chapters",
};

export function formatPipelineLabel(pipeline: AiUsagePipelineValue): string {
  return PIPELINE_LABELS[pipeline] ?? pipeline;
}

export function formatLatencyMs(latencyMs: number): string {
  if (!Number.isFinite(latencyMs) || latencyMs < 0) return "—";
  if (latencyMs < 1_000) return `${Math.round(latencyMs)} ms`;
  return `${(latencyMs / 1_000).toFixed(2)} s`;
}

export function formatSuccessRate(succeeded: number, total: number): string {
  if (total <= 0) return "—";
  const pct = Math.round((succeeded / total) * 100);
  return `${pct}% success rate`;
}

export function formatRetryCount({
  retryCount,
  eventCount,
  missingRetryEventsCount,
}: {
  retryCount: number;
  eventCount: number;
  missingRetryEventsCount: number;
}): string {
  if (eventCount > 0 && missingRetryEventsCount === eventCount) {
    return "Retries unavailable";
  }
  const label = `${retryCount} ${retryCount === 1 ? "retry" : "retries"}`;
  return missingRetryEventsCount > 0
    ? `${label} measured · ${missingRetryEventsCount} unmeasured`
    : label;
}

export function formatTokenCount(tokens: number | null | undefined): string {
  if (tokens === null || tokens === undefined || !Number.isFinite(tokens)) {
    return "—";
  }
  return tokens.toLocaleString("en-US");
}

export function triggerCsvDownload(content: string, filename: string): void {
  const blob = new Blob([content], { type: "text/csv;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  URL.revokeObjectURL(url);
}
