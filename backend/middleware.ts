import type { Request, Response, NextFunction } from "express";
import { randomUUID } from "node:crypto";

export interface RateLimiterOptions {
  windowMs?: number;
  maxRequests?: number;
  now?: () => number;
}

export interface RateLimitStoreRecord {
  timestamps: number[];
}

export function createRateLimiterMiddleware(options: RateLimiterOptions = {}) {
  const windowMs = Math.max(1000, options.windowMs ?? 60_000);
  const maxRequests = Math.max(1, options.maxRequests ?? 30);
  const now = options.now ?? (() => Date.now());
  const hits = new Map<string, number[]>();

  // Periodic cleanup of stale IP records to prevent memory leak
  const cleanupInterval = setInterval(() => {
    const currentWindowStart = now() - windowMs;
    for (const [ip, timestamps] of hits.entries()) {
      const valid = timestamps.filter((t) => t > currentWindowStart);
      if (valid.length === 0) {
        hits.delete(ip);
      } else {
        hits.set(ip, valid);
      }
    }
  }, Math.max(windowMs, 30_000));
  cleanupInterval.unref?.();

  return function rateLimiter(req: Request, res: Response, next: NextFunction) {
    const requestId = (typeof req.headers["x-request-id"] === "string" && req.headers["x-request-id"].trim())
      ? req.headers["x-request-id"].trim()
      : randomUUID();

    res.setHeader("X-Request-Id", requestId);
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Methods", "GET,POST,OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type, X-Request-Id");

    if (req.method === "OPTIONS") {
      return res.status(204).end();
    }

    const currentTime = now();
    const currentWindowStart = currentTime - windowMs;
    const ip = (req.ip || req.socket.remoteAddress || "127.0.0.1").trim();

    let timestamps = hits.get(ip) ?? [];
    timestamps = timestamps.filter((t) => t > currentWindowStart);

    if (timestamps.length >= maxRequests) {
      hits.set(ip, timestamps);
      res.setHeader("Retry-After", Math.ceil(windowMs / 1000).toString());
      return res.status(429).json({
        error: "Too many requests. Please try again later.",
        requestId,
      });
    }

    timestamps.push(currentTime);
    hits.set(ip, timestamps);
    return next();
  };
}
