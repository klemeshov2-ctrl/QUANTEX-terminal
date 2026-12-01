import { Router, Request, Response } from "express";
import { stateManager } from "../state/StateManager";
import { getAdminPassword, isForbiddenDefaultPassword } from "../services/secretsService";
import {
  hashPassword,
  comparePassword,
  signJwtToken,
  revokeJwtToken,
  revokeUserTokens,
  SESSION_TTL_SECONDS,
  requireRole
} from "../middlewares/auth";
import { authApiLimiter, recordAuthFailure, resetAuthFailures } from "../middlewares/rateLimiter";
import { validateBody, authVerifySchema, changePasswordSchema } from "../models/schemas";

const router = Router();

function sanitizeLoginLabel(value: unknown): string {
  if (typeof value !== "string") return "__unknown__";
  return value.replace(/[\r\n\t\x00-\x1f]/g, "").trim().slice(0, 64) || "__unknown__";
}

/**
 * POST /api/auth/verify
 * Validates credentials using bcrypt and issues JWT token
 */
router.post(
  "/verify",
  ...authApiLimiter,
  validateBody(authVerifySchema),
  async (req: Request, res: Response) => {
    try {
      const { password, username } = req.body;
      const masterPassHash = await hashPassword(getAdminPassword());

      const users = stateManager.getStationUsers();

      if (username) {
        const user = users.find(
          u => u.username.toLowerCase() === String(username).trim().toLowerCase()
        );
        if (!user) {
          recordAuthFailure(req);
          stateManager.addLog("WARN", `Неудачный вход: пользователь «${sanitizeLoginLabel(username)}» не найден (IP: ${req.ip || "unknown"})`);
          return res.status(401).json({ success: false, error: "Пользователь не найден" });
        }

        const isMaster = user.role === "admin" && (await comparePassword(password, masterPassHash));
        const userPassValid = user.password ? await comparePassword(password, user.password) : false;

        if (!userPassValid && !isMaster) {
          recordAuthFailure(req);
          stateManager.addLog("WARN", `Неудачный вход: неверный пароль для «${sanitizeLoginLabel(user.username)}» (IP: ${req.ip || "unknown"})`);
          return res.status(401).json({ success: false, error: "Неверный пароль пользователя" });
        }

        resetAuthFailures(req);
        const allowedTabs = user.role === "admin" && !user.allowedTabs.includes("settings")
          ? [...user.allowedTabs, "settings"]
          : user.allowedTabs;

        const authPayload = {
          id: user.id,
          username: user.username,
          role: user.role,
          allowedTabs
        };

        const token = signJwtToken(authPayload);
        stateManager.addLog("INFO", `Пользователь ${user.username} успешно авторизован по JWT`);
        res.setHeader("Set-Cookie", `quantex_auth_token=${token}; Path=/; SameSite=Lax; HttpOnly; Max-Age=${SESSION_TTL_SECONDS}`);

        return res.json({
          success: true,
          authenticated: true,
          token,
          user: authPayload
        });
      }

      // Master password login
      const isMasterValid = await comparePassword(password, masterPassHash);
      if (isMasterValid) {
        resetAuthFailures(req);
        const adminUser = users.find(u => u.role === "admin") || {
          id: "usr-admin",
          username: "admin",
          role: "admin" as const,
          allowedTabs: ["chart", "gex", "calendar", "editor", "journal", "settings", "ai_learning"],
          createdAt: "2026-10-21"
        };

        const authPayload = {
          id: adminUser.id,
          username: adminUser.username,
          role: "admin" as const,
          allowedTabs: adminUser.allowedTabs
        };

        const token = signJwtToken(authPayload);
        stateManager.addLog("INFO", "Администратор успешно авторизован по мастер-паролю (выдан JWT токен)");
        res.setHeader("Set-Cookie", `quantex_auth_token=${token}; Path=/; SameSite=Lax; HttpOnly; Max-Age=${SESSION_TTL_SECONDS}`);

        return res.json({
          success: true,
          authenticated: true,
          token,
          user: authPayload
        });
      }

      recordAuthFailure(req);
      stateManager.addLog("WARN", `Неудачный вход по мастер-паролю (IP: ${req.ip || "unknown"})`);
      return res.status(401).json({ success: false, error: "Неверный пароль доступа к серверу" });
    } catch (err: any) {
      return res.status(500).json({ success: false, error: err.message });
    }
  }
);

/**
 * GET /api/auth/status
 */
router.get("/status", (req: Request, res: Response) => {
  const exposeUsers = process.env.EXPOSE_USER_LIST === "true" || Boolean(req.user);
  const users = exposeUsers ? stateManager.getStationUsers() : [];
  const publicUsers = users.map(u => ({
    id: u.id,
    username: u.username,
    role: u.role,
    allowedTabs: u.allowedTabs,
    createdAt: u.createdAt
  }));

  res.json({
    requirePasswordAuth: true,
    users: publicUsers
  });
});

/**
 * POST /api/auth/change-password
 * Admin-only: changes master password with bcrypt hashing
 */
router.post(
  "/change-password",
  requireRole(["admin"]),
  validateBody(changePasswordSchema),
  async (req: Request, res: Response) => {
    try {
      const { currentPassword, newPassword } = req.body;
      if (isForbiddenDefaultPassword(newPassword)) {
        return res.status(400).json({ success: false, error: "Выбран слишком простой или запрещённый пароль" });
      }
      const masterPassHash = await hashPassword(getAdminPassword());

      const isCurrentValid = await comparePassword(currentPassword, masterPassHash);
      if (!isCurrentValid) {
        return res.status(401).json({ success: false, error: "Текущий пароль указан неверно" });
      }

      const hashedNew = await hashPassword(newPassword);
      process.env.ADMIN_PASSWORD = newPassword;

      const users = stateManager.getStationUsers();
      if (users.length > 0) {
        users[0].password = hashedNew;
        await stateManager.setStationUsers(users);
        revokeUserTokens(users[0].username);
      } else {
        revokeUserTokens("admin");
      }

      stateManager.addLog("INFO", "Мастер-пароль администратора успешно изменен и хеширован bcrypt (прежние сессии отозваны)");
      return res.json({ success: true, message: "Пароль успешно обновлен" });
    } catch (err: any) {
      return res.status(500).json({ success: false, error: err.message });
    }
  }
);

/**
 * POST /api/auth/logout
 */
router.post("/logout", (req: Request, res: Response) => {
  const authHeader = req.headers.authorization;
  let token: string | null = null;
  if (authHeader && authHeader.startsWith("Bearer ")) {
    token = authHeader.substring(7).trim();
  } else if (typeof req.headers["x-auth-token"] === "string") {
    token = req.headers["x-auth-token"].trim();
  } else if (req.headers.cookie) {
    const match = req.headers.cookie.match(/quantex_auth_token=([^;]+)/);
    if (match) token = decodeURIComponent(match[1].trim());
  }
  if (token) revokeJwtToken(token);
  res.setHeader("Set-Cookie", "quantex_auth_token=; Path=/; SameSite=Lax; HttpOnly; Max-Age=0");
  return res.json({ success: true });
});

export const authRoutes = router;
