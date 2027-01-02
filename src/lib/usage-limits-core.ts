export const DAILY_WINDOW_MS = 24 * 60 * 60 * 1000;

export const DEFAULT_DAILY_MEETINGS_LIMIT = 10;
export const DEFAULT_DAILY_TASK_SUGGESTIONS_LIMIT = 20;
export const DEFAULT_MAX_SUMMARY_RETRIES_PER_MEETING = 3;

export type UsageLimitAction =
  | "meetings.create"
  | "tasks.suggestFromSummary"
  | "meetings.retrySummaryProcessing";

export interface UsageLimitConfig {
  dailyMeetingsLimit: number;
  dailyTaskSuggestionsLimit: number;
  maxSummaryRetriesPerMeeting: number;
}

export function parsePositiveIntEnv(
  raw: string | undefined,
  fallback: number
): number {
  if (!raw) return fallback;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return fallback;
  const parsed = Number.parseInt(trimmed, 10);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback;
}

export function getUsageLimitConfig(
  env: Record<string, string | undefined> = process.env
): UsageLimitConfig {
  return {
    dailyMeetingsLimit: parsePositiveIntEnv(
      env.DAILY_MEETINGS_LIMIT,
      DEFAULT_DAILY_MEETINGS_LIMIT
    ),
    dailyTaskSuggestionsLimit: parsePositiveIntEnv(
      env.DAILY_TASK_SUGGESTIONS_LIMIT,
      DEFAULT_DAILY_TASK_SUGGESTIONS_LIMIT
    ),
    maxSummaryRetriesPerMeeting: parsePositiveIntEnv(
      env.MAX_SUMMARY_RETRIES_PER_MEETING,
      DEFAULT_MAX_SUMMARY_RETRIES_PER_MEETING
    ),
  };
}

export interface UsageLimitConsumeParams {
  scopeKey: string;
  action: UsageLimitAction;
  limit: number;
  /** Window duration in ms. Pass `null` for a non-expiring (lifetime) cap. */
  windowMs: number | null;
  now?: Date;
}

export interface UsageLimitConsumeResult {
  allowed: boolean;
  count: number;
  remaining: number;
  limit: number;
  resetAt: Date | null;
}

export interface UsageLimitStore {
  /**
   * Atomically consumes 1 unit if within `limit` (resetting the window if
   * `windowMs !== null` and the previous window has elapsed). Returns the
   * updated row when allowed, or `null` when the limit has been reached.
   */
  tryConsume(params: {
    scopeKey: string;
    action: UsageLimitAction;
    limit: number;
    windowMs: number | null;
    now: Date;
  }): Promise<{ count: number; windowStart: Date } | null>;

  /** Reads the current row (used to compute `resetAt` when blocked). */
  getCurrent?(
    scopeKey: string,
    action: UsageLimitAction
  ): Promise<{ count: number; windowStart: Date } | null>;
}

export async function consumeUsageLimit(
  store: UsageLimitStore,
  params: UsageLimitConsumeParams
): Promise<UsageLimitConsumeResult> {
  const now = params.now ?? new Date();
  const consumed = await store.tryConsume({
    scopeKey: params.scopeKey,
    action: params.action,
    limit: params.limit,
    windowMs: params.windowMs,
    now,
  });

  if (consumed) {
    return {
      allowed: true,
      count: consumed.count,
      remaining: Math.max(0, params.limit - consumed.count),
      limit: params.limit,
      resetAt:
        params.windowMs === null
          ? null
          : new Date(consumed.windowStart.getTime() + params.windowMs),
    };
  }

  const current = store.getCurrent
    ? await store.getCurrent(params.scopeKey, params.action)
    : null;

  return {
    allowed: false,
    count: current?.count ?? params.limit,
    remaining: 0,
    limit: params.limit,
    resetAt:
      params.windowMs === null || !current
        ? null
        : new Date(current.windowStart.getTime() + params.windowMs),
  };
}

/**
 * In-memory store matching the Postgres atomic upsert semantics, for unit tests.
 */
export function createInMemoryUsageLimitStore(): UsageLimitStore {
  const table = new Map<string, { count: number; windowStart: Date }>();
  const makeKey = (scopeKey: string, action: UsageLimitAction) =>
    `${scopeKey}::${action}`;

  return {
    async tryConsume({ scopeKey, action, limit, windowMs, now }) {
      const key = makeKey(scopeKey, action);
      const existing = table.get(key);
      const expired =
        existing !== undefined &&
        windowMs !== null &&
        now.getTime() - existing.windowStart.getTime() >= windowMs;

      if (!existing || expired) {
        const next = { count: 1, windowStart: now };
        table.set(key, next);
        return { ...next };
      }

      if (existing.count >= limit) {
        return null;
      }

      existing.count += 1;
      return { ...existing };
    },

    async getCurrent(scopeKey, action) {
      const existing = table.get(makeKey(scopeKey, action));
      return existing ? { ...existing } : null;
    },
  };
}
