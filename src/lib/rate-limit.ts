import { createHash } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";

export interface RateLimitResult {
  success: boolean;
  remaining: number;
}

export interface MemoryLimiter {
  hit(key: string, limit: number, windowMs: number): RateLimitResult;
}

const MAX_MEMORY_BUCKETS = 10_000;
const MEMORY_SWEEP_INTERVAL_MS = 1_000;

/**
 * Pure in-memory fixed-window limiter. Per process only: on serverless hosting each warm instance
 * has its own counts, so it is the fallback, not the real limit. `now` is injectable for tests.
 */
export function createMemoryLimiter(now: () => number = Date.now): MemoryLimiter {
  const map = new Map<string, { count: number; resetAt: number }>();
  let nextSweep = 0;

  return {
    hit(key, limit, windowMs) {
      const t = now();
      if (map.size >= MAX_MEMORY_BUCKETS && t >= nextSweep) {
        for (const [k, v] of map) if (t >= v.resetAt) map.delete(k);
        nextSweep = t + MEMORY_SWEEP_INTERVAL_MS;
      }

      const entry = map.get(key);
      if (!entry || t >= entry.resetAt) {
        if (!entry && map.size >= MAX_MEMORY_BUCKETS) return { success: false, remaining: 0 };
        map.set(key, { count: 1, resetAt: t + windowMs });
        return { success: true, remaining: Math.max(limit - 1, 0) };
      }
      if (entry.count >= limit) {
        return { success: false, remaining: 0 };
      }
      entry.count++;
      return { success: true, remaining: limit - entry.count };
    },
  };
}

const memory = createMemoryLimiter();
let warnedMissingRpc = false;

/**
 * Hash the application bucket name before sending it. Since migration 007,
 * Postgres separately scopes the bucket using the authenticated account ID.
 */
export function hashRateLimitKey(key: string): string {
  const salt = process.env.INVITE_PREVIEW_SALT ?? process.env.RATE_LIMIT_SALT ?? "autoplayed-rate-limit";
  return createHash("sha256").update(`${salt}:${key}`).digest("hex");
}

/**
 * Durable rate limit shared by every server instance: `rate_limit_hit` (migration 005) bumps a
 * fixed-window counter in Postgres. Call with the request's own Supabase client.
 *
 * Fails open to the in-memory limiter when the function is missing (PGRST202, before 005 is
 * applied) or the call errors, so a database hiccup never takes the API down. Errors are logged.
 */
export async function rateLimit(
  supabase: SupabaseClient,
  key: string,
  limit: number,
  windowMs: number
): Promise<{ success: boolean }> {
  // IP and other anonymous buckets must never reach Postgres: the RPC is exposed through
  // PostgREST and an anonymous caller could otherwise mint unlimited database rows. Durable
  // buckets are reserved for authenticated, user-scoped keys; all other limits use memory.
  if (!/^[a-z][a-z-]*:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(key)) {
    return { success: memory.hit(key, limit, windowMs).success };
  }

  const windowSeconds = Math.max(1, Math.round(windowMs / 1000));
  try {
    const { data, error } = await supabase.rpc("rate_limit_hit", {
      p_key: hashRateLimitKey(key),
      p_limit: limit,
      p_window_seconds: windowSeconds,
    });
    if (!error && typeof data === "boolean") return { success: data };

    if (error?.code === "PGRST202") {
      if (!warnedMissingRpc) {
        warnedMissingRpc = true;
        console.warn("[rate-limit] rate_limit_hit not found (apply migration 005); using in-memory limits");
      }
    } else {
      console.error("[rate-limit] rate_limit_hit failed; using in-memory limits", error ?? { data });
    }
  } catch (err) {
    console.error("[rate-limit] rate_limit_hit threw; using in-memory limits", err);
  }
  return { success: memory.hit(key, limit, windowMs).success };
}
