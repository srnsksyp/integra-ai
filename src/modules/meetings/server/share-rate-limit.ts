import { createHash } from "node:crypto";
import { isIP } from "node:net";
import { and, eq, gt, like, lte, or, sql } from "drizzle-orm";

import type { db } from "@/db";
import { rateLimit } from "@/db/schema";

export const SHARE_VIEW_WINDOW_MS = 60_000; // 1 minute
export const SHARE_VIEW_MAX_REQUESTS = 60;

export const SHARE_PASSCODE_WINDOW_MS = 15 * 60_000; // 15 minutes
export const SHARE_PASSCODE_MAX_ATTEMPTS = 5;

/**
 * Derives a rate-limit client bucket key.
 * Only reads proxy IP headers when `TRUST_PROXY_HEADERS === "true"` so
 * arbitrary client-supplied `x-forwarded-for` headers cannot bypass limits.
 */
export function resolveShareRateLimitBucket(headers: Headers): string {
  if (process.env.TRUST_PROXY_HEADERS !== "true") return "shared";

  // The trusted ingress must overwrite these headers with a single client IP.
  const ip = (headers.get("x-real-ip") ?? headers.get("x-forwarded-for"))?.trim();
  if (!ip || !isIP(ip)) return "shared";
  return createHash("sha256").update(ip).digest("hex").slice(0, 16);
}

// Misses share a bounded set of process-local counters across rotated tokens.
// Never persist an anonymous token or let a client grow the map arbitrarily.
const misses = new Map<string, { start: number; count: number }>();

export function allowUnknownShareToken(
  kind: "view" | "passcode",
  bucket: string,
  nowMs: number
) {
  const shard = createHash("sha256").update(bucket).digest("hex").slice(0, 3);
  const key = `${kind}:${shard}`;
  const windowMs =
    kind === "view" ? SHARE_VIEW_WINDOW_MS : SHARE_PASSCODE_WINDOW_MS;
  const maxRequests =
    kind === "view" ? SHARE_VIEW_MAX_REQUESTS : SHARE_PASSCODE_MAX_ATTEMPTS;
  const current = misses.get(key);
  if (!current || current.start + windowMs <= nowMs) {
    misses.set(key, { start: nowMs, count: 1 });
    return true;
  }
  if (current.count >= maxRequests) return false;
  current.count++;
  return true;
}

export async function consumePostgresRateLimit(
  database: Pick<typeof db, "insert">,
  params: {
    key: string;
    windowMs: number;
    maxRequests: number;
    nowMs?: number;
  }
) {
  const nowMs = params.nowMs ?? Date.now();
  const windowStartCutoff = nowMs - params.windowMs;
  const id = createHash("sha256").update(params.key).digest("hex");

  const [row] = await database
    .insert(rateLimit)
    .values({
      id,
      key: params.key,
      count: 1,
      lastRequest: nowMs,
    })
    .onConflictDoUpdate({
      target: rateLimit.key,
      set: {
        count: sql`case when ${rateLimit.lastRequest} <= ${windowStartCutoff} then 1 else ${rateLimit.count} + 1 end`,
        lastRequest: sql`case when ${rateLimit.lastRequest} <= ${windowStartCutoff} then ${nowMs} else ${rateLimit.lastRequest} end`,
      },
    })
    .returning({ count: rateLimit.count, windowStart: rateLimit.lastRequest });

  if (!row || row.count > params.maxRequests) {
    return { allowed: false } as const;
  }
  return { allowed: true, key: params.key, windowStart: row.windowStart } as const;
}

// A successful verification releases only its own reservation. A slow check
// must never decrement the next window or recreate a counter after cleanup.
export async function releasePasscodeReservation(
  database: Pick<typeof db, "update">,
  reservation: { key: string; windowStart: number }
) {
  await database
    .update(rateLimit)
    .set({ count: sql`${rateLimit.count} - 1` })
    .where(
      and(
        eq(rateLimit.key, reservation.key),
        eq(rateLimit.lastRequest, reservation.windowStart),
        gt(rateLimit.count, 0)
      )
    );
}

export async function deleteExpiredShareRateLimits(
  database: Pick<typeof db, "delete">,
  nowMs = Date.now()
) {
  // Better Auth uses this table too. Only remove expired share counters.
  await database.delete(rateLimit).where(
    or(
      and(
        like(rateLimit.key, "share:view:%"),
        lte(rateLimit.lastRequest, nowMs - SHARE_VIEW_WINDOW_MS)
      ),
      and(
        like(rateLimit.key, "share:passcode:%"),
        lte(rateLimit.lastRequest, nowMs - SHARE_PASSCODE_WINDOW_MS)
      )
    )
  );
}
