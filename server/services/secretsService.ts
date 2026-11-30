// Secure environment secrets provider & mask helpers
// Guarantees API keys and auth secrets are read strictly from process.env and never hardcoded

import crypto from "node:crypto";

const FORBIDDEN_DEFAULT_PASSWORDS = new Set([
  "admin123",
  "AdminQuantex2026!SecureKey",
  "your_secure_admin_password_here",
  "admin",
  "12345",
  "password",
  "qwerty"
]);

const FORBIDDEN_DEFAULT_JWT_SECRETS = new Set([
  "your_super_secret_jwt_key_here",
  "secret",
  "changeme"
]);

let ephemeralDevAdminPassword: string | null = null;
let ephemeralDevJwtSecret: string | null = null;
let warnedMissingAdminPass = false;
let warnedMissingJwtSecret = false;

export function isForbiddenDefaultPassword(pass?: string | null): boolean {
  if (!pass) return true;
  const trimmed = pass.trim();
  if (!trimmed) return true;
  return FORBIDDEN_DEFAULT_PASSWORDS.has(trimmed);
}

export function validateProductionSecrets(): void {
  if (process.env.NODE_ENV !== "production") return;

  const rawPass = (process.env.ADMIN_PASSWORD || "").trim();
  if (!rawPass || isForbiddenDefaultPassword(rawPass)) {
    console.error(
      "[CRITICAL SECURITY ERROR] В production переменная ADMIN_PASSWORD не задана или использует запрещённое значение по умолчанию (например, admin123 / AdminQuantex2026!SecureKey). Сервер остановлен."
    );
    process.exit(1);
  }

  const rawJwt = (process.env.JWT_SECRET || "").trim();
  if (!rawJwt || FORBIDDEN_DEFAULT_JWT_SECRETS.has(rawJwt) || rawJwt.length < 16 || rawJwt === rawPass) {
    console.error(
      "[CRITICAL SECURITY ERROR] В production переменная JWT_SECRET не задана, короче 16 символов, использует шаблонное значение или совпадает с паролем. Сервер остановлен."
    );
    process.exit(1);
  }
}

export function getAdminPassword(): string {
  const pass = (process.env.ADMIN_PASSWORD || "").trim();
  if (process.env.NODE_ENV === "production") {
    validateProductionSecrets();
    return pass;
  }

  if (!pass || isForbiddenDefaultPassword(pass)) {
    if (!ephemeralDevAdminPassword) {
      ephemeralDevAdminPassword = crypto.randomBytes(18).toString("base64url");
    }
    if (!warnedMissingAdminPass) {
      warnedMissingAdminPass = true;
      console.warn(
        "[SECURITY WARN] ADMIN_PASSWORD не задан или использует запрещённое значение по умолчанию (admin123 / AdminQuantex2026!SecureKey). В dev сгенерирован временный случайный пароль на процесс."
      );
    }
    return ephemeralDevAdminPassword;
  }
  return pass;
}

export function getJwtSecret(): string {
  const jwtEnv = (process.env.JWT_SECRET || "").trim();
  if (process.env.NODE_ENV === "production") {
    validateProductionSecrets();
    return jwtEnv;
  }

  if (!jwtEnv || FORBIDDEN_DEFAULT_JWT_SECRETS.has(jwtEnv)) {
    if (!ephemeralDevJwtSecret) {
      ephemeralDevJwtSecret = crypto.randomBytes(32).toString("hex");
    }
    if (!warnedMissingJwtSecret) {
      warnedMissingJwtSecret = true;
      console.warn(
        "[SECURITY WARN] JWT_SECRET не задан. В dev сгенерирован независимый случайный 256-битный ключ подписи на текущий процесс."
      );
    }
    return ephemeralDevJwtSecret;
  }

  return jwtEnv;
}

export function getDeepSeekApiKey(): string {
  return process.env.DEEPSEEK_API_KEY || "";
}

export function getTelegramBotToken(): string {
  return process.env.TELEGRAM_BOT_TOKEN || "";
}

export function getTelegramChatId(): string {
  return process.env.TELEGRAM_CHAT_ID || "";
}

export function getGeminiApiKey(): string {
  return process.env.GEMINI_API_KEY || "";
}

export function escapeHtml(value: unknown): string {
  if (value === null || value === undefined) return "";
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/**
 * Masks a secret string (e.g. sk-1234567890abcdef -> sk-••••••cdef)
 * Prevents leaks via UI responses or logs
 */
export function maskSecret(secret?: string | null): string {
  if (!secret || typeof secret !== "string") return "";
  const trimmed = secret.trim();
  if (!trimmed) return "";
  if (trimmed.length <= 6) return "••••••";
  const start = trimmed.slice(0, 3);
  const end = trimmed.slice(-4);
  return `${start}••••••••${end}`;
}

/**
 * Sanitizes configuration objects before writing to disk or exporting
 * Strips any sensitive credentials so they are never persisted/exported in plain JSON
 */
export function sanitizeForDisk<T extends Record<string, any>>(obj: T): T {
  const clone = { ...obj };
  const sensitiveKeys = [
    "deepSeekApiKey",
    "telegramBotToken",
    "botToken",
    "apiKey",
    "password",
    "secret",
    "token",
    "adminPassword",
    "qwenApiKey",
    "geminiApiKey"
  ];
  for (const key of sensitiveKeys) {
    if (key in clone) {
      delete (clone as any)[key];
    }
  }
  return clone;
}
