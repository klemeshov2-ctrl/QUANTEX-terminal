import helmet from "helmet";
import cors from "cors";
import { RequestHandler } from "express";

const isProduction = process.env.NODE_ENV === "production";

/**
 * Helmet configuration tailored for Vite dev (CSP off) & production (strict CSP)
 */
export const helmetMiddleware: RequestHandler = helmet({
  contentSecurityPolicy: isProduction
    ? {
        useDefaults: true,
        directives: {
          defaultSrc: ["'self'"],
          scriptSrc: ["'self'"],
          styleSrc: ["'self'", "'unsafe-inline'", "https://fonts.googleapis.com"],
          fontSrc: ["'self'", "data:", "https://fonts.gstatic.com"],
          imgSrc: ["'self'", "data:", "blob:", "https:"],
          connectSrc: ["'self'", "https:", "wss:", "ws:"],
          frameAncestors: ["'self'"],
          objectSrc: ["'none'"],
          baseUri: ["'self'"]
        }
      }
    : false,
  crossOriginEmbedderPolicy: false
});

/**
 * CORS configuration:
 * - Never allows wildcard "*" with credentials: true
 * - In production without CORS_ALLOWED_ORIGINS, cross-origin browser requests are forbidden
 */
const configuredOrigins = (process.env.CORS_ALLOWED_ORIGINS || "")
  .split(",")
  .map(o => o.trim())
  .filter(o => o.length > 0 && o !== "*");

export const corsMiddleware: RequestHandler = cors({
  origin: (origin, callback) => {
    if (!origin) {
      // Non-browser requests or same-origin without Origin header
      return callback(null, true);
    }

    if (configuredOrigins.includes(origin)) {
      return callback(null, true);
    }

    if (isProduction) {
      // Deny all cross-origin requests in production unless explicitly allowlisted
      return callback(null, false);
    }

    // In development allow local Vite/localhost origins only (never wildcard with credentials)
    if (
      origin.startsWith("http://localhost:") ||
      origin.startsWith("http://127.0.0.1:") ||
      origin === "http://localhost" ||
      origin === "http://127.0.0.1"
    ) {
      return callback(null, true);
    }

    return callback(null, false);
  },
  credentials: true,
  methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
  allowedHeaders: ["Content-Type", "Authorization", "x-auth-token", "x-webhook-token", "X-Requested-With"]
});
