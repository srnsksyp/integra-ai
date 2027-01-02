import { createHash } from "node:crypto";
import { and, eq, isNull } from "drizzle-orm";
import { db } from "@/db";
import {
  aiUsageEvents,
  meetings,
  type AiUsagePipelineValue,
  type AiUsageStatusValue,
} from "@/db/schema";
import { estimateAiCostMicros } from "@/lib/ai-pricing";

export const AI_USAGE_PIPELINES = [
  "summary",
  "tasks",
  "risks",
  "ask_ai",
  "chapters",
] as const satisfies readonly AiUsagePipelineValue[];

export const AI_USAGE_STATUSES = [
  "succeeded",
  "failed",
] as const satisfies readonly AiUsageStatusValue[];

export interface NormalizedProviderUsage {
  promptTokens: number;
  cachedTokens?: number;
  completionTokens: number;
  totalTokens: number;
}

export interface RecordAiUsageInput {
  userId: string;
  meetingId: string | null | undefined;
  pipeline: AiUsagePipelineValue;
  model: string;
  usage: NormalizedProviderUsage | null | undefined;
  latencyMs: number;
  /** Additional transport attempts represented by this event. */
  retryCount?: number;
  /** Inngest execution identity, captured inside the step that called the provider. */
  workflowAttempt?: {
    runId: string;
    stepId: string;
    attempt: number;
  };
  status: AiUsageStatusValue;
}

export function getAiProcessingElapsedMs(
  requestedAtMs: number | undefined,
  completedAtMs: number
): number | null {
  if (
    requestedAtMs === undefined ||
    !Number.isSafeInteger(requestedAtMs) ||
    requestedAtMs < 0 ||
    !Number.isSafeInteger(completedAtMs) ||
    completedAtMs < requestedAtMs
  ) {
    return null;
  }
  return completedAtMs - requestedAtMs;
}

export type AiUsageEventInsert = typeof aiUsageEvents.$inferInsert;

function parseNonNegativeSafeInt(value: unknown): number | null {
  if (
    typeof value !== "number" ||
    !Number.isFinite(value) ||
    !Number.isSafeInteger(value) ||
    value < 0
  ) {
    return null;
  }
  return value;
}

/**
 * Normalizes OpenAI ChatCompletion `usage` objects.
 * Returns `null` when required token fields are absent or invalid rather
 * than fabricating zero or string-length estimates.
 */
export function extractOpenAiUsage(
  rawUsage: unknown
): NormalizedProviderUsage | null {
  if (!rawUsage || typeof rawUsage !== "object") {
    return null;
  }

  const record = rawUsage as Record<string, unknown>;
  const promptTokens = parseNonNegativeSafeInt(
    record.prompt_tokens ?? record.promptTokens
  );
  const completionTokens = parseNonNegativeSafeInt(
    record.completion_tokens ?? record.completionTokens
  );

  if (promptTokens === null || completionTokens === null) {
    return null;
  }

  const details = record.prompt_tokens_details ?? record.promptTokensDetails ?? undefined;
  if (details !== undefined && (typeof details !== "object" || Array.isArray(details))) {
    return null;
  }
  const fields = details as Record<string, unknown> | undefined;
  const rawCached = fields && "cached_tokens" in fields
    ? fields.cached_tokens
    : fields?.cachedTokens ?? record.cachedTokens;
  const cachedTokens = rawCached === undefined ? 0 : parseNonNegativeSafeInt(rawCached);
  if (cachedTokens === null || cachedTokens > promptTokens) return null;

  const rawTotal = parseNonNegativeSafeInt(
    record.total_tokens ?? record.totalTokens
  );
  const computedTotal = promptTokens + completionTokens;
  const totalTokens =
    rawTotal !== null
      ? rawTotal
      : Number.isSafeInteger(computedTotal)
        ? computedTotal
        : null;

  if (totalTokens === null) {
    return null;
  }

  return {
    promptTokens,
    cachedTokens,
    completionTokens,
    totalTokens,
  };
}

/**
 * Extracts actual model identifier and OpenAI usage metadata from an
 * `@inngest/agent-kit` `AgentResult.raw` JSON string or parsed object.
 */
export function extractAgentKitUsage(
  agentResult: { raw?: unknown } | null | undefined,
  fallbackModel: string
): { model: string; usage: NormalizedProviderUsage | null } {
  const safeFallback = fallbackModel.trim() || "unknown";
  const rawValue = agentResult?.raw;

  if (!rawValue) {
    return { model: safeFallback, usage: null };
  }

  let parsed: unknown = rawValue;
  if (typeof rawValue === "string") {
    const trimmed = rawValue.trim();
    if (!trimmed) {
      return { model: safeFallback, usage: null };
    }
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return { model: safeFallback, usage: null };
    }
  }

  if (!parsed || typeof parsed !== "object") {
    return { model: safeFallback, usage: null };
  }

  const obj = parsed as Record<string, unknown>;
  const model =
    typeof obj.model === "string" && obj.model.trim().length > 0
      ? obj.model.trim()
      : safeFallback;

  return {
    model,
    usage: extractOpenAiUsage(obj.usage),
  };
}

export function normalizeLatencyMs(latencyMs: number): number {
  if (!Number.isFinite(latencyMs) || latencyMs <= 0) {
    return 0;
  }
  const rounded = Math.round(latencyMs);
  return Math.min(rounded, 2_147_483_647);
}

/**
 * Builds a validated `ai_usage_events` row containing operational metadata only.
 */
export function buildAiUsageEventRecord(
  input: RecordAiUsageInput
): AiUsageEventInsert {
  const userId = input.userId.trim();
  if (!userId) {
    throw new Error("userId is required for AI usage telemetry");
  }

  const meetingId =
    typeof input.meetingId === "string" && input.meetingId.trim().length > 0
      ? input.meetingId.trim()
      : null;

  const model = input.model.trim() || "unknown";
  const usage = input.usage ?? null;
  const estimatedCostUsdMicros = estimateAiCostMicros(model, usage);
  const workflow = input.workflowAttempt;
  const attempt = parseNonNegativeSafeInt(workflow?.attempt);
  let id: string | undefined;
  let retryCount = workflow ? null : parseNonNegativeSafeInt(input.retryCount);
  if (workflow?.runId && workflow.stepId && attempt !== null) {
    // The same Inngest step attempt may execute again if its result was lost.
    // Use an opaque row ID so retries of the write cannot inflate usage.
    const key = JSON.stringify([userId, workflow.runId, workflow.stepId, attempt]);
    id = `inngest-${createHash("sha256").update(key).digest("hex")}`;
    // One row per attempt: every attempt after the initial call adds one.
    retryCount = attempt > 0 ? 1 : 0;
  }

  return {
    ...(id ? { id } : {}),
    userId,
    meetingId,
    pipeline: input.pipeline,
    model,
    promptTokens: usage ? usage.promptTokens : null,
    completionTokens: usage ? usage.completionTokens : null,
    totalTokens: usage ? usage.totalTokens : null,
    latencyMs: normalizeLatencyMs(input.latencyMs),
    retryCount,
    estimatedCostUsdMicros,
    status: input.status,
  };
}

export interface TelemetryPersistenceDeps {
  timeoutMs?: number;
  insertEvent: (row: AiUsageEventInsert) => Promise<void>;
  onError?: (context: {
    pipeline: AiUsagePipelineValue;
    status: AiUsageStatusValue;
    reason: string;
  }) => void;
}

const defaultPersistenceDeps: TelemetryPersistenceDeps = {
  insertEvent: async (row) => {
    await db.insert(aiUsageEvents).values(row).onConflictDoNothing({
      target: aiUsageEvents.id,
    });
  },
  onError: (context) => {
    console.warn("[ai-usage] Telemetry recording skipped due to error", context);
  },
};

async function waitForTelemetryWrite(write: Promise<unknown>, timeoutMs = 2_000) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    // Promise.race observes late rejections even after a timeout wins.
    await Promise.race([
      write,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new DOMException("Telemetry write timed out", "TimeoutError"));
        }, timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export async function recordAiProcessingElapsedSafe(
  meetingId: string,
  ownerId: string,
  elapsedMs: number
) {
  try {
    await waitForTelemetryWrite(
      db.update(meetings)
        .set({ aiProcessingElapsedMs: elapsedMs })
        .where(and(
          eq(meetings.id, meetingId),
          eq(meetings.userId, ownerId),
          eq(meetings.status, "completed"),
          isNull(meetings.aiProcessingElapsedMs)
        ))
        .execute()
    );
  } catch {
    console.warn("[ai-usage] Meeting processing duration was not recorded");
  }
}

/**
 * Records an AI usage event with strict error isolation.
 * Never throws, never rejects, and never logs prompts, transcripts, responses,
 * raw payloads, or credentials.
 */
export async function recordAiUsageEventSafe(
  input: RecordAiUsageInput,
  deps: TelemetryPersistenceDeps = defaultPersistenceDeps
): Promise<boolean> {
  try {
    const record = buildAiUsageEventRecord(input);
    await waitForTelemetryWrite(deps.insertEvent(record), deps.timeoutMs);
    return true;
  } catch (error) {
    try {
      const reason =
        error instanceof Error ? error.name || "Error" : "UnknownError";
      deps.onError?.({
        pipeline: input.pipeline,
        status: input.status,
        reason,
      });
    } catch {
      // Suppress secondary logging errors so telemetry remains isolated.
    }
    return false;
  }
}
