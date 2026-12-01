process.env.NODE_ENV = "test";
process.env.QUANTEX_UNIT_TEST = "1";

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import jwt from "jsonwebtoken";
import { app } from "../server";
import {
  signJwtToken,
  revokeUserTokens,
  clearAuthRevocationsForTest,
  safeSecretEquals,
  SESSION_TTL_SECONDS
} from "../server/middlewares/auth";
import { getJwtSecret } from "../server/services/secretsService";
import { registerSuite } from "./helpers/vitestCompat";

async function runSecurityHardeningTests() {
  console.log("═══════════════════════════════════════════════════════════════════");
  console.log("🔒 ЭТАП 8.9: ВЕРИФИКАЦИЯ БЕЗОПАСНОСТИ И РАЗГРАНИЧЕНИЯ ПРАВ");
  console.log("═══════════════════════════════════════════════════════════════════\n");

  const tradesPath = path.join(process.cwd(), "data", "trades.json");
  const hadTradesFile = fs.existsSync(tradesPath);
  const originalTradesRaw = hadTradesFile ? fs.readFileSync(tradesPath, "utf-8") : null;
  const origWebhookSecret = process.env.WEBHOOK_SECRET;

  clearAuthRevocationsForTest();

  const srv = http.createServer(app);
  await new Promise<void>(resolve => srv.listen(0, "127.0.0.1", resolve));
  const addr = srv.address() as any;
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    // 1. Все защищённые маршруты без токена возвращают 401
    const unauthChecks: Array<[string, string, any?]> = [
      ["GET", "/api/journal/trades"],
      ["POST", "/api/journal/trades", { asset: "XAUUSD", type: "BUY", entryPrice: 4000, pnl: 50 }],
      ["POST", "/api/indicator/setups", { key: "XAUUSD_15m" }],
      ["POST", "/api/indicator/evaluate-now", {}],
      ["POST", "/api/ai-learning/forecasts/record", {}],
      ["POST", "/api/ai-learning/forecasts/evaluate", {}],
      ["GET", "/api/ai-analyst/history"],
      ["POST", "/api/ai-analyst/clear-history", {}],
      ["GET", "/api/settings/user-preferences"],
      ["POST", "/api/settings/user-preferences", { preferences: { theme: "dark" } }]
    ];

    for (const [method, urlPath, body] of unauthChecks) {
      const res = await fetch(`${baseUrl}${urlPath}`, {
        method,
        headers: { "Content-Type": "application/json" },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {})
      });
      assert.equal(res.status, 401, `${method} ${urlPath} без токена должен возвращать 401, получено ${res.status}`);
    }
    console.log(`✅ [PASS] 1. Все ${unauthChecks.length} защищённых маршрутов возвращают 401 без JWT`);

    // 2. JWT имеет jti и TTL ровно 12 часов (43200s)
    const aliceToken = signJwtToken({
      id: "usr-alice",
      username: "alice",
      role: "user",
      allowedTabs: ["chart", "journal"]
    });
    const bobToken = signJwtToken({
      id: "usr-bob",
      username: "bob",
      role: "user",
      allowedTabs: ["chart", "journal"]
    });
    const adminToken = signJwtToken({
      id: "usr-admin",
      username: "admin",
      role: "admin",
      allowedTabs: ["chart", "gex", "calendar", "editor", "journal", "settings"]
    });

    const decodedAlice = jwt.verify(aliceToken, getJwtSecret()) as any;
    assert.ok(typeof decodedAlice.jti === "string" && decodedAlice.jti.length >= 16, "JWT обязан содержать jti");
    assert.equal(decodedAlice.exp - decodedAlice.iat, SESSION_TTL_SECONDS, "TTL сессионного JWT обязан быть 12ч (43200s)");
    console.log(`✅ [PASS] 2. JWT содержит jti=${decodedAlice.jti.slice(0, 8)}… и TTL=${SESSION_TTL_SECONDS}s (12ч)`);

    // 3. Роль user получает 403 на админские и чужие персональные маршруты
    const forbiddenUserChecks: Array<[string, string, any?]> = [
      ["POST", "/api/indicator/setups", { key: "XAUUSD_15m" }],
      ["POST", "/api/indicator/evaluate-now", {}],
      ["POST", "/api/ai-learning/forecasts/record", {}],
      ["POST", "/api/ai-learning/forecasts/evaluate", {}],
      ["GET", "/api/ai-analyst/history?username=bob"],
      ["POST", "/api/ai-analyst/clear-history", { username: "bob" }],
      ["GET", "/api/settings/user-preferences?username=bob"],
      ["POST", "/api/settings/user-preferences", { username: "bob", preferences: { theme: "dark" } }]
    ];

    for (const [method, urlPath, body] of forbiddenUserChecks) {
      const res = await fetch(`${baseUrl}${urlPath}`, {
        method,
        headers: {
          "Content-Type": "application/json",
          "Authorization": `Bearer ${aliceToken}`
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {})
      });
      assert.equal(res.status, 403, `${method} ${urlPath} с ролью user должен возвращать 403, получено ${res.status}`);
    }
    console.log(`✅ [PASS] 3. Роль user получает 403 на ${forbiddenUserChecks.length} админских/чужих маршрутах`);

    // 4. Изоляция журнала сделок по пользователю и валидация полей
    const badTradeRes = await fetch(`${baseUrl}/api/journal/trades`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": `Bearer ${aliceToken}`
      },
      body: JSON.stringify({ asset: "XAUUSD", type: "BUY", entryPrice: 4000, size: -5, pnl: 100 })
    });
    assert.equal(badTradeRes.status, 400, "Отрицательный размер сделки должен отклоняться (400)");

    const alicePostRes = await fetch(`${baseUrl}/api/journal/trades`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": `Bearer ${aliceToken}`
      },
      body: JSON.stringify({
        asset: "XAUUSD",
        type: "BUY",
        entryPrice: 4010,
        exitPrice: 4030,
        size: 1.5,
        pnl: 300,
        notes: "alice-only-note"
      })
    });
    assert.equal(alicePostRes.status, 200);
    const alicePostJson: any = await alicePostRes.json();
    assert.equal(alicePostJson.trade.owner, "alice");

    const aliceGetRes = await fetch(`${baseUrl}/api/journal/trades`, {
      headers: { "Authorization": `Bearer ${aliceToken}` }
    });
    assert.equal(aliceGetRes.status, 200);
    const aliceGetJson: any = await aliceGetRes.json();
    assert.ok(aliceGetJson.trades.some((t: any) => t.id === alicePostJson.trade.id), "Alice должна видеть свою сделку");

    const bobGetRes = await fetch(`${baseUrl}/api/journal/trades`, {
      headers: { "Authorization": `Bearer ${bobToken}` }
    });
    assert.equal(bobGetRes.status, 200);
    const bobGetJson: any = await bobGetRes.json();
    assert.ok(!bobGetJson.trades.some((t: any) => t.id === alicePostJson.trade.id), "Bob НЕ должен видеть сделку Alice");
    console.log("✅ [PASS] 4. Журнал сделок изолирован по owner (alice vs bob), невалидные суммы отклоняются (400)");

    // 5. Logout отзывает токен на сервере (повторное использование -> 401 AUTH_TOKEN_REVOKED)
    const logoutRes = await fetch(`${baseUrl}/api/auth/logout`, {
      method: "POST",
      headers: { "Authorization": `Bearer ${bobToken}` }
    });
    assert.equal(logoutRes.status, 200);
    const setCookieHeader = logoutRes.headers.get("set-cookie") || "";
    assert.ok(setCookieHeader.includes("Max-Age=0"), "Logout обязан обнулять cookie");

    const reusedBobRes = await fetch(`${baseUrl}/api/journal/trades`, {
      headers: { "Authorization": `Bearer ${bobToken}` }
    });
    assert.equal(reusedBobRes.status, 401, "Отозванный при logout токен не должен приниматься");
    const reusedBobJson: any = await reusedBobRes.json();
    assert.equal(reusedBobJson.code, "AUTH_TOKEN_REVOKED");
    console.log("✅ [PASS] 5. POST /api/auth/logout отзывает JWT по jti (повторный запрос -> 401 AUTH_TOKEN_REVOKED)");

    // 6. Смена пароля / revokeUserTokens инвалидирует ранее выданные токены пользователя
    await new Promise(r => setTimeout(r, 15));
    revokeUserTokens("alice");
    await new Promise(r => setTimeout(r, 15));

    const revokedAliceRes = await fetch(`${baseUrl}/api/journal/trades`, {
      headers: { "Authorization": `Bearer ${aliceToken}` }
    });
    assert.equal(revokedAliceRes.status, 401, "Токен, выпущенный до смены пароля/отзыва, должен отклоняться");

    const freshAliceToken = signJwtToken({
      id: "usr-alice",
      username: "alice",
      role: "user",
      allowedTabs: ["chart", "journal"]
    });
    const freshAliceRes = await fetch(`${baseUrl}/api/journal/trades`, {
      headers: { "Authorization": `Bearer ${freshAliceToken}` }
    });
    assert.equal(freshAliceRes.status, 200, "Новый токен, выпущенный после отзыва, должен работать");
    console.log("✅ [PASS] 6. Отзыв токенов пользователя по времени (revokeUserTokens) блокирует старый JWT и пропускает новый");

    // 7. WEBHOOK_SECRET проверяется в постоянном времени и блокирует подделку
    assert.equal(safeSecretEquals("quantex-hook-99", "quantex-hook-99"), true);
    assert.equal(safeSecretEquals("quantex-hook-98", "quantex-hook-99"), false);
    assert.equal(safeSecretEquals("", "quantex-hook-99"), false);

    process.env.WEBHOOK_SECRET = "TestWebhookSecret123!";
    const badHookRes = await fetch(`${baseUrl}/api/webhook/tradingview`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-webhook-token": "WrongSecret123!"
      },
      body: JSON.stringify({ ticker: "XAUUSD", action: "BUY", price: 4000 })
    });
    assert.equal(badHookRes.status, 401, "Неверный WEBHOOK_SECRET должен отклоняться с 401");

    const okHookRes = await fetch(`${baseUrl}/api/webhook/tradingview`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-webhook-token": "TestWebhookSecret123!"
      },
      body: JSON.stringify({ ticker: "XAUUSD", action: "BUY", price: 4000 })
    });
    assert.equal(okHookRes.status, 200, "Валидный WEBHOOK_SECRET должен проходить");

    // Админская сессия также сохраняет доступ к защищённым эндпоинтам
    const adminEvalRes = await fetch(`${baseUrl}/api/indicator/evaluate-now`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": `Bearer ${adminToken}`
      },
      body: JSON.stringify({})
    });
    assert.equal(adminEvalRes.status, 200, "Админ должен иметь доступ к POST /api/indicator/evaluate-now");
    console.log("✅ [PASS] 7. WEBHOOK_SECRET constant-time проверка и админ-доступ работают корректно");
  } finally {
    await new Promise<void>(resolve => srv.close(() => resolve()));
    clearAuthRevocationsForTest();
    if (origWebhookSecret === undefined) delete process.env.WEBHOOK_SECRET;
    else process.env.WEBHOOK_SECRET = origWebhookSecret;

    if (hadTradesFile && originalTradesRaw !== null) {
      fs.writeFileSync(tradesPath, originalTradesRaw, "utf-8");
    } else if (!hadTradesFile && fs.existsSync(tradesPath)) {
      fs.unlinkSync(tradesPath);
    }
  }
}

registerSuite("Этап 8.9: Безопасность маршрутов, изоляция и отзыв JWT", runSecurityHardeningTests);
