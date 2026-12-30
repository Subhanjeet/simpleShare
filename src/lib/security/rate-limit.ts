export interface RateLimitConfig {
  limit: number;
  windowMs: number;
}

export interface RateLimitResult {
  isAllowed: boolean;
  remaining: number;
  resetAt: number;
  retryAfterSeconds: number;
}

interface RateLimitBucket {
  count: number;
  resetAt: number;
}

const MAX_BUCKETS = 5000;
const buckets = new Map<string, RateLimitBucket>();

export const ROOM_CREATE_RATE_LIMIT: RateLimitConfig = {
  limit: 10,
  windowMs: 10 * 60 * 1000,
};

export const ROOM_CONFIRM_RATE_LIMIT: RateLimitConfig = {
  limit: 20,
  windowMs: 10 * 60 * 1000,
};

export const ROOM_ABORT_RATE_LIMIT: RateLimitConfig = {
  limit: 20,
  windowMs: 10 * 60 * 1000,
};

export const CHECK_CODE_RATE_LIMIT: RateLimitConfig = {
  limit: 60,
  windowMs: 60 * 1000,
};

export const DOWNLOAD_RATE_LIMIT: RateLimitConfig = {
  limit: 120,
  windowMs: 60 * 1000,
};

export function getClientIp(headers: Headers): string {
  const forwarded = headers.get("x-forwarded-for");
  if (forwarded) {
    const firstIp = forwarded.split(",")[0]?.trim();
    if (firstIp) return firstIp;
  }

  const realIp = headers.get("x-real-ip")?.trim();
  if (realIp) return realIp;

  return "unknown";
}

function pruneExpiredBuckets(now: number): void {
  for (const [key, bucket] of Array.from(buckets.entries())) {
    if (bucket.resetAt <= now) {
      buckets.delete(key);
    }
  }

  if (buckets.size >= MAX_BUCKETS) {
    const toRemove = buckets.size - MAX_BUCKETS + 1;
    let removed = 0;
    for (const key of Array.from(buckets.keys())) {
      buckets.delete(key);
      removed++;
      if (removed >= toRemove) break;
    }
  }
}

export function checkRateLimit(
  key: string,
  config: RateLimitConfig,
  now: number = Date.now()
): RateLimitResult {
  if (buckets.size >= MAX_BUCKETS) {
    pruneExpiredBuckets(now);
  }

  const existing = buckets.get(key);
  if (!existing || existing.resetAt <= now) {
    const resetAt = now + config.windowMs;
    buckets.set(key, { count: 1, resetAt });
    return {
      isAllowed: true,
      remaining: Math.max(0, config.limit - 1),
      resetAt,
      retryAfterSeconds: Math.ceil(config.windowMs / 1000),
    };
  }

  existing.count += 1;
  const isAllowed = existing.count <= config.limit;
  const remaining = Math.max(0, config.limit - existing.count);
  const retryAfterSeconds = Math.max(1, Math.ceil((existing.resetAt - now) / 1000));

  return {
    isAllowed,
    remaining,
    resetAt: existing.resetAt,
    retryAfterSeconds,
  };
}

export function buildRateLimitHeaders(result: RateLimitResult): Record<string, string> {
  return {
    "Retry-After": String(result.retryAfterSeconds),
    "X-RateLimit-Remaining": String(result.remaining),
    "X-RateLimit-Reset": String(Math.ceil(result.resetAt / 1000)),
  };
}

export function resetRateLimitBuckets(): void {
  buckets.clear();
}
