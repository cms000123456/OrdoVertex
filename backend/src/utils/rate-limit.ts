import { Request, Response, NextFunction } from 'express';

interface RateLimitStore {
  [key: string]: {
    count: number;
    resetTime: number;
  };
}

const store: RateLimitStore = {};
const MAX_STORE_KEYS = 10_000;

// Periodic cleanup of expired entries to prevent unbounded memory growth
setInterval(() => {
  const now = Date.now();
  for (const key of Object.keys(store)) {
    if (store[key].resetTime < now) {
      delete store[key];
    }
  }
}, 5 * 60 * 1000).unref();

interface RateLimitOptions {
  windowMs?: number;
  max?: number;
  message?: string;
}

export function rateLimit(options: RateLimitOptions = {}) {
  const windowMs = options.windowMs || 15 * 60 * 1000; // 15 minutes
  const max = options.max || 100; // 100 requests per window
  const message = options.message || 'Too many requests, please try again later.';

  return (req: Request, res: Response, next: NextFunction) => {
    const key = req.ip || 'unknown';
    const now = Date.now();

    // Clean up expired entries
    if (store[key] && store[key].resetTime < now) {
      delete store[key];
    }

    // Initialize or update rate limit data
    if (!store[key]) {
      // Prevent unbounded memory growth from spoofed IPs
      if (Object.keys(store).length >= MAX_STORE_KEYS) {
        return res.status(429).json({
          success: false,
          error: {
            message: 'Rate limit store capacity exceeded. Please try again later.',
            retryAfter: Math.ceil(windowMs / 1000)
          }
        });
      }
      store[key] = {
        count: 1,
        resetTime: now + windowMs
      };
    } else {
      store[key].count++;
    }

    // Set rate limit headers
    res.setHeader('X-RateLimit-Limit', max);
    res.setHeader('X-RateLimit-Remaining', Math.max(0, max - store[key].count));
    res.setHeader('X-RateLimit-Reset', store[key].resetTime);

    // Check if limit exceeded
    if (store[key].count > max) {
      return res.status(429).json({
        success: false,
        error: {
          message,
          retryAfter: Math.ceil((store[key].resetTime - now) / 1000)
        }
      });
    }

    next();
  };
}

// Parse a positive integer from an env var, falling back to a default when the
// value is missing or unparseable. Never returns NaN — a NaN limit would make
// `count > max` always false and silently disable the limiter (fail-open).
function parsePositiveIntEnv(value: string | undefined, fallback: number): number {
  if (value === undefined || value === '') return fallback;
  const parsed = parseInt(value, 10);
  if (Number.isNaN(parsed) || parsed <= 0) return fallback;
  return parsed;
}

// Stricter rate limiting for auth endpoints
// Configurable via environment variables for development
export function authRateLimit(options: RateLimitOptions = {}) {
  // Development: 100 attempts per minute
  // Production: 5 attempts per 15 minutes
  const isDev = process.env.NODE_ENV !== 'production';
  const defaultMax = isDev ? 100 : 5;
  const defaultWindowMs = isDev ? 60 * 1000 : 15 * 60 * 1000; // 1 min in dev, 15 min in prod
  
  // Allow override via env vars (fall back to defaults if unparseable)
  const max = parsePositiveIntEnv(process.env.AUTH_RATE_LIMIT_MAX, defaultMax);
  const windowMs = parsePositiveIntEnv(process.env.AUTH_RATE_LIMIT_WINDOW_MS, defaultWindowMs);
  
  return rateLimit({
    windowMs,
    max,
    message: 'Too many authentication attempts, please try again later.',
    ...options
  });
}

// API key rate limiting (more permissive)
export function apiRateLimit(options: RateLimitOptions = {}) {
  const max = parsePositiveIntEnv(process.env.API_RATE_LIMIT_MAX, 60);
  const windowMs = parsePositiveIntEnv(process.env.API_RATE_LIMIT_WINDOW_MS, 60000);
  
  return rateLimit({
    windowMs,
    max,
    message: 'API rate limit exceeded.',
    ...options
  });
}
