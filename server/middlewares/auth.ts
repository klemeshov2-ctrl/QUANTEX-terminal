import { Request, Response, NextFunction } from "express";
import crypto from "node:crypto";
import jwt from "jsonwebtoken";
import bcrypt from "bcryptjs";
import { getJwtSecret } from "../services/secretsService";

export const SESSION_TTL_SECONDS = 12 * 60 * 60; // 43200s = 12h

export interface AuthenticatedUserPayload {
  id: string;
  username: string;
  role: "admin" | "user";
  allowedTabs: string[];
  tokenType?: "session" | "stream";
  jti?: string;
  issuedAtMs?: number;
}

declare global {
  namespace Express {
    interface Request {
      user?: AuthenticatedUserPayload;
    }
  }
}

const revokedJtiMap = new Map<string, number>(); // jti -> expiresAtMs
const revokedBeforeByUser = new Map<string, number>(); // lower(username) -> epochMs

function pruneRevokedJtis(now = Date.now()) {
  if (revokedJtiMap.size <= 500) return;
  for (const [jti, expMs] of revokedJtiMap.entries()) {
    if (expMs <= now) {
      revokedJtiMap.delete(jti);
    }
  }
}

export function clearAuthRevocationsForTest(): void {
  revokedJtiMap.clear();
  revokedBeforeByUser.clear();
}

export function safeSecretEquals(provided?: string | null, expected?: string | null): boolean {
  if (typeof provided !== "string" || typeof expected !== "string") return false;
  if (!provided || !expected) return false;
  const a = crypto.createHash("sha256").update(provided, "utf8").digest();
  const b = crypto.createHash("sha256").update(expected, "utf8").digest();
  return crypto.timingSafeEqual(a, b);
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
  return safeSecretEquals(plainText, legacyStored);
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
 * Issues a signed session JWT token valid for 12 hours with unique jti
 */
export function signJwtToken(user: AuthenticatedUserPayload): string {
  const secret = getJwtSecret();
  const jti = crypto.randomUUID();
  const issuedAtMs = Date.now();
  return jwt.sign(
    {
      id: user.id,
      username: user.username,
      role: user.role,
      allowedTabs: user.allowedTabs,
      tokenType: "session",
      jti,
      issuedAtMs
    },
    secret,
    { expiresIn: SESSION_TTL_SECONDS }
  );
}

/**
 * Revokes an explicit JWT by its jti (used on logout)
 */
export function revokeJwtToken(token?: string | null): boolean {
  if (!token || typeof token !== "string") return false;
  try {
    const secret = getJwtSecret();
    const decoded = jwt.verify(token, secret) as AuthenticatedUserPayload & { exp?: number };
    const jti = typeof decoded.jti === "string" && decoded.jti ? decoded.jti : null;
    const expMs = typeof decoded.exp === "number" ? decoded.exp * 1000 : Date.now() + SESSION_TTL_SECONDS * 1000;
    if (jti) {
      pruneRevokedJtis();
      revokedJtiMap.set(jti, expMs);
      return true;
    }
    // Fallback for legacy token without jti: hash token string
    const fallbackKey = `tok:${crypto.createHash("sha256").update(token, "utf8").digest("hex")}`;
    pruneRevokedJtis();
    revokedJtiMap.set(fallbackKey, expMs);
    return true;
  } catch {
    return false;
  }
}

/**
 * Revokes all session tokens issued before now for the specified user (e.g. password change)
 */
export function revokeUserTokens(username?: string | null): void {
  if (!username || typeof username !== "string") return;
  const clean = username.trim().toLowerCase();
  if (!clean) return;
  revokedBeforeByUser.set(clean, Date.now());
}

function isTokenRevoked(
  token: string,
  decoded: AuthenticatedUserPayload & { exp?: number; iat?: number }
): boolean {
  const now = Date.now();
  if (decoded.jti) {
    const expMs = revokedJtiMap.get(decoded.jti);
    if (expMs !== undefined && expMs > now) return true;
  }
  const tokHashKey = `tok:${crypto.createHash("sha256").update(token, "utf8").digest("hex")}`;
  const tokExp = revokedJtiMap.get(tokHashKey);
  if (tokExp !== undefined && tokExp > now) return true;

  const userKey = String(decoded.username || "").trim().toLowerCase();
  const revokedBefore = revokedBeforeByUser.get(userKey);
  if (revokedBefore !== undefined) {
    const tokenIssuedMs =
      typeof decoded.issuedAtMs === "number" && Number.isFinite(decoded.issuedAtMs)
        ? decoded.issuedAtMs
        : (decoded.iat || 0) * 1000;
    if (tokenIssuedMs <= revokedBefore) return true;
  }
  return false;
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
      tokenType: "stream",
      jti: crypto.randomUUID(),
      issuedAtMs: Date.now()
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

  // External TradingView webhook uses WEBHOOK_SECRET (if configured in env, constant-time compare) or JWT
  if (fullPath === "/api/webhook/tradingview" && req.method === "POST") {
    const expectedSecret = (process.env.WEBHOOK_SECRET || "").trim();
    const providedWebhookToken =
      (req.headers["x-webhook-token"] as string) ||
      (req.query.token as string) ||
      (req.body && typeof req.body === "object" ? req.body.token : undefined);
    if (expectedSecret && expectedSecret.length >= 8 && safeSecretEquals(providedWebhookToken, expectedSecret)) {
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

      if (isTokenRevoked(token, decoded)) {
        if (isPublicGet || isLoginPost) {
          return next();
        }
        return res.status(401).json({
          success: false,
          error: "Сессия завершена или отозвана. Войдите снова.",
          code: "AUTH_TOKEN_REVOKED"
        });
      }

      req.user = {
        id: decoded.id,
        username: decoded.username,
        role: decoded.role,
        allowedTabs: Array.isArray(decoded.allowedTabs) ? decoded.allowedTabs : [],
        tokenType: decoded.tokenType,
        jti: decoded.jti,
        issuedAtMs: decoded.issuedAtMs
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
