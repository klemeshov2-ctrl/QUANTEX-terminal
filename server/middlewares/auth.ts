import { Request, Response, NextFunction } from "express";
import crypto from "node:crypto";
import jwt from "jsonwebtoken";
import bcrypt from "bcryptjs";
import { getJwtSecret } from "../services/secretsService";

export interface AuthenticatedUserPayload {
  id: string;
  username: string;
  role: "admin" | "user";
  allowedTabs: string[];
  tokenType?: "session" | "stream";
}

declare global {
  namespace Express {
    interface Request {
      user?: AuthenticatedUserPayload;
    }
  }
}

export function isBcryptHash(value?: string | null): boolean {
  if (!value || typeof value !== "string") return false;
  return value.startsWith("$2a$") || value.startsWith("$2b$") || value.startsWith("$2y$");
}

/**
 * Synchronous bcrypt hash helper for startup seeding
 */
export function hashPasswordSync(plainText: string): string {
  const salt = bcrypt.genSaltSync(10);
  return bcrypt.hashSync(plainText, salt);
}

/**
 * Timing-safe equality helper ONLY for migrating legacy non-bcrypt passwords stored on disk
 */
export function safeLegacyPasswordMatch(plainText: string, legacyStored: string): boolean {
  if (!plainText || !legacyStored || isBcryptHash(legacyStored)) return false;
  const a = crypto.createHash("sha256").update(plainText, "utf8").digest();
  const b = crypto.createHash("sha256").update(legacyStored, "utf8").digest();
  return crypto.timingSafeEqual(a, b);
}

/**
 * Hashes a plaintext password using bcrypt
 */
export async function hashPassword(plainText: string): Promise<string> {
  const salt = await bcrypt.genSalt(10);
  return bcrypt.hash(plainText, salt);
}

/**
 * Compares plaintext password strictly against a bcrypt hash (zero plaintext fallback)
 */
export async function comparePassword(plainText: string, bcryptHash: string): Promise<boolean> {
  if (!plainText || !bcryptHash || !isBcryptHash(bcryptHash)) {
    return false;
  }
  return bcrypt.compare(plainText, bcryptHash);
}

/**
 * Issues a signed session JWT token valid for 7 days
 */
export function signJwtToken(user: AuthenticatedUserPayload): string {
  const secret = getJwtSecret();
  return jwt.sign(
    {
      id: user.id,
      username: user.username,
      role: user.role,
      allowedTabs: user.allowedTabs,
      tokenType: "session"
    },
    secret,
    { expiresIn: "7d" }
  );
}

/**
 * Issues a short-lived (<= 60s) JWT token exclusively for SSE / WebSocket handshakes via query param
 */
export function signStreamJwtToken(user: AuthenticatedUserPayload): string {
  const secret = getJwtSecret();
  return jwt.sign(
    {
      id: user.id,
      username: user.username,
      role: user.role,
      allowedTabs: user.allowedTabs,
      tokenType: "stream"
    },
    secret,
    { expiresIn: "60s" }
  );
}

function isStreamHandshakeRequest(req: Request, fullPath: string): boolean {
  const acceptHeader = String(req.headers.accept || "").toLowerCase();
  const upgradeHeader = String(req.headers.upgrade || "").toLowerCase();
  return (
    acceptHeader.includes("text/event-stream") ||
    upgradeHeader === "websocket" ||
    fullPath.endsWith("/stream") ||
    fullPath.endsWith("/ws")
  );
}

function isPublicReadOnlyRoute(req: Request, fullPath: string): boolean {
  if (req.method !== "GET") return false;

  // Never treat reset routes as safe GET
  if (fullPath === "/api/gex/reset" || fullPath === "/api/gex/reset-cache") {
    return false;
  }

  return (
    fullPath === "/api/health" ||
    fullPath === "/api/server/version" ||
    fullPath === "/api/auth/status" ||
    fullPath === "/api/users/list" ||
    fullPath.startsWith("/api/market/") ||
    fullPath === "/api/gex/report" ||
    fullPath === "/api/gex/source-status" ||
    fullPath === "/api/gex/migration-log" ||
    fullPath.startsWith("/api/forecast/") ||
    fullPath.startsWith("/api/economic/") ||
    fullPath === "/api/macro-calendar" ||
    fullPath === "/api/download-manual-pdf" ||
    fullPath === "/api/indicator/code" ||
    fullPath === "/api/indicator/st-premium-code" ||
    fullPath === "/api/indicator/setups" ||
    fullPath === "/api/indicator/stats" ||
    fullPath === "/api/indicator/history" ||
    fullPath === "/api/gold/reports" ||
    fullPath === "/api/gold/news" ||
    fullPath === "/api/gold/news/pending-followups" ||
    fullPath === "/api/gold/dual-market" ||
    fullPath === "/api/gold/locked-setup" ||
    fullPath === "/api/gold/standalone-chart-svg" ||
    fullPath === "/api/journal/trades" ||
    fullPath === "/api/ai/forecast/journal" ||
    fullPath === "/api/ai/forecast/stats" ||
    fullPath === "/api/ai-learning/stats" ||
    fullPath === "/api/ai-learning/forecasts" ||
    fullPath === "/api/ai-learning/rules"
  );
}

function isPublicAuthLoginRoute(req: Request, fullPath: string): boolean {
  if (req.method !== "POST") return false;
  return (
    fullPath === "/api/auth/verify" ||
    fullPath === "/api/auth/token" ||
    fullPath === "/api/users/login"
  );
}

/**
 * JWT Authentication Middleware
 * - All POST/PUT/PATCH/DELETE under /api/* (except login routes & webhook verified by env secret) require valid Bearer/Cookie JWT.
 * - Query param ?token=... accepted ONLY for SSE/WebSocket handshakes with short-lived stream JWT (<= 60s).
 * - Public endpoints restricted strictly to safe read-only GET routes.
 */
export function authenticateJwt(req: Request, res: Response, next: NextFunction) {
  const fullPath = (req.originalUrl || req.path || "").split("?")[0];

  if (!fullPath.startsWith("/api/")) {
    return next();
  }

  // External TradingView webhook uses WEBHOOK_SECRET (if configured in env) or JWT
  if (fullPath === "/api/webhook/tradingview" && req.method === "POST") {
    const expectedSecret = (process.env.WEBHOOK_SECRET || "").trim();
    const providedWebhookToken =
      (req.headers["x-webhook-token"] as string) ||
      (req.query.token as string) ||
      (req.body && typeof req.body === "object" ? req.body.token : undefined);
    if (expectedSecret && expectedSecret.length >= 8 && providedWebhookToken === expectedSecret) {
      req.user = {
        id: "webhook-relay",
        username: "tradingview-webhook",
        role: "user",
        allowedTabs: []
      };
      return next();
    }
  }

  const isPublicGet = isPublicReadOnlyRoute(req, fullPath);
  const isLoginPost = isPublicAuthLoginRoute(req, fullPath);

  const authHeader = req.headers.authorization;
  let token: string | null = null;
  let fromQuery = false;

  if (authHeader && authHeader.startsWith("Bearer ")) {
    token = authHeader.substring(7).trim();
  } else if (req.headers["x-auth-token"] && typeof req.headers["x-auth-token"] === "string") {
    token = req.headers["x-auth-token"].trim();
  } else if (req.headers.cookie) {
    const match = req.headers.cookie.match(/quantex_auth_token=([^;]+)/);
    if (match) {
      token = decodeURIComponent(match[1].trim());
    }
  } else if (req.query.token && typeof req.query.token === "string") {
    // Allow query ?token ONLY for SSE / WebSocket handshakes
    if (!isStreamHandshakeRequest(req, fullPath)) {
      return res.status(401).json({
        success: false,
        error: "Передача токена в URL запрещена (используйте Authorization: Bearer <JWT>)",
        code: "QUERY_TOKEN_FORBIDDEN"
      });
    }
    token = req.query.token.trim();
    fromQuery = true;
  }

  if (token) {
    try {
      const secret = getJwtSecret();
      const decoded = jwt.verify(token, secret) as AuthenticatedUserPayload & { exp?: number; iat?: number };

      if (fromQuery) {
        const ttl = (decoded.exp || 0) - (decoded.iat || 0);
        if (decoded.tokenType !== "stream" || ttl <= 0 || ttl > 60) {
          return res.status(401).json({
            success: false,
            error: "Для потокового подключения требуется короткоживущий stream-токен (до 60 с)",
            code: "STREAM_TOKEN_REQUIRED"
          });
        }
      } else if (decoded.tokenType === "stream") {
        return res.status(401).json({
          success: false,
          error: "Stream-токен нельзя использовать для обычных API-запросов",
          code: "INVALID_TOKEN_PURPOSE"
        });
      }

      req.user = {
        id: decoded.id,
        username: decoded.username,
        role: decoded.role,
        allowedTabs: Array.isArray(decoded.allowedTabs) ? decoded.allowedTabs : [],
        tokenType: decoded.tokenType
      };
      return next();
    } catch {
      if (isPublicGet || isLoginPost) {
        return next();
      }
      return res.status(401).json({
        success: false,
        error: "Сессия истекла или недействительна. Войдите снова.",
        code: "AUTH_TOKEN_INVALID"
      });
    }
  }

  if (isPublicGet || isLoginPost) {
    return next();
  }

  return res.status(401).json({
    success: false,
    error: "Доступ запрещен. Необходима авторизация (отсутствует JWT токен)",
    code: "AUTH_TOKEN_MISSING"
  });
}

/**
 * Role-Based Access Control Middleware
 */
export function requireRole(allowedRoles: ("admin" | "user")[]) {
  return (req: Request, res: Response, next: NextFunction) => {
    if (!req.user) {
      return res.status(401).json({ success: false, error: "Необходима авторизация" });
    }

    if (!allowedRoles.includes(req.user.role)) {
      return res.status(403).json({
        success: false,
        error: "Доступ запрещен: действие доступно только администратору",
        code: "INSUFFICIENT_PERMISSIONS"
      });
    }

    return next();
  };
}
