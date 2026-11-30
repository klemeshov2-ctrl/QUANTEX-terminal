import rateLimit from "express-rate-limit";
import type { Request, Response, NextFunction, RequestHandler } from "express";

/**
 * General API rate limiter (protects against DDoS / query floods)
 */
export const generalApiLimiter = rateLimit({
  windowMs: 60 * 1000, // 1 minute
  max: 300,
  standardHeaders: true,
  legacyHeaders: false,
  validate: false,
  message: {
    success: false,
    error: "Слишком много запросов. Пожалуйста, подождите минуту перед повторной попыткой.",
    code: "RATE_LIMIT_EXCEEDED"
  }
});

/**
 * Strict IP-level rate limiter for authentication endpoints
 */
export const authIpLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 15,
  standardHeaders: true,
  legacyHeaders: false,
  validate: false,
  message: {
    success: false,
    error: "Слишком много попыток входа с вашего IP. Подождите 1 минуту.",
    code: "AUTH_IP_RATE_LIMIT_EXCEEDED"
  }
});

/**
 * Strict per-username rate limiter for authentication endpoints
 */
export const authUserLimiter = rateLimit({
  windowMs: 5 * 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  validate: false,
  keyGenerator: (req: Request) => {
    const rawUser = req.body && typeof req.body.username === "string"
      ? req.body.username.trim().toLowerCase()
      : "__master__";
    return `user:${rawUser || "__master__"}`;
  },
  message: {
    success: false,
    error: "Слишком много попыток входа для этой учетной записи. Подождите несколько минут.",
    code: "AUTH_USER_RATE_LIMIT_EXCEEDED"
  }
});

interface FailureRecord {
  failures: number;
  blockedUntilMs: number;
  lastAttemptMs: number;
}

const authBackoffMap = new Map<string, FailureRecord>();

function getAuthAttemptKeys(req: Request): string[] {
  const ip = req.ip || "unknown";
  const username = req.body && typeof req.body.username === "string"
    ? req.body.username.trim().toLowerCase()
    : "__master__";
  return [`ip:${ip}`, `user:${username || "__master__"}`];
}

export function authProgressiveDelayMiddleware(req: Request, res: Response, next: NextFunction) {
  const now = Date.now();
  // Cleanup stale entries older than 30 min
  if (authBackoffMap.size > 500) {
    for (const [k, rec] of authBackoffMap.entries()) {
      if (now - rec.lastAttemptMs > 30 * 60 * 1000) {
        authBackoffMap.delete(k);
      }
    }
  }

  const keys = getAuthAttemptKeys(req);
  let maxBlockedUntil = 0;
  for (const key of keys) {
    const rec = authBackoffMap.get(key);
    if (rec && rec.blockedUntilMs > now) {
      maxBlockedUntil = Math.max(maxBlockedUntil, rec.blockedUntilMs);
    }
  }

  if (maxBlockedUntil > now) {
    const retryAfterSec = Math.max(1, Math.ceil((maxBlockedUntil - now) / 1000));
    res.setHeader("Retry-After", String(retryAfterSec));
    return res.status(429).json({
      success: false,
      error: `Превышено число неудачных попыток входа. Повторите через ${retryAfterSec} сек.`,
      code: "AUTH_PROGRESSIVE_BACKOFF",
      retryAfterSeconds: retryAfterSec
    });
  }

  return next();
}

export function recordAuthFailure(req: Request): number {
  const now = Date.now();
  const keys = getAuthAttemptKeys(req);
  let maxDelayMs = 0;

  for (const key of keys) {
    const existing = authBackoffMap.get(key);
    const failures = (existing && now - existing.lastAttemptMs < 15 * 60 * 1000 ? existing.failures : 0) + 1;
    // Progressive delay after 3 failed tries: 1s, 2s, 4s, 8s, 16s, 32s, capped at 60s
    const delayMs = failures >= 3 ? Math.min(60_000, 1000 * Math.pow(2, failures - 3)) : 0;
    authBackoffMap.set(key, {
      failures,
      blockedUntilMs: now + delayMs,
      lastAttemptMs: now
    });
    maxDelayMs = Math.max(maxDelayMs, delayMs);
  }
  return maxDelayMs;
}

export function resetAuthFailures(req: Request): void {
  for (const key of getAuthAttemptKeys(req)) {
    authBackoffMap.delete(key);
  }
}

export const authApiLimiter: RequestHandler[] = [
  authIpLimiter,
  authUserLimiter,
  authProgressiveDelayMiddleware
];
