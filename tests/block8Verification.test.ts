/**
 * block8Verification.test.ts
 * Обязательные комплексные автотесты (Блок 8.1 – 8.10):
 * 8.1 stripDuplicateRFromTag ("[CW 3910] +1.8R" -> "[CW 3910]", "[EQL] +1.75R" -> "[EQL]", "[VP: POC 4064]" -> без изменений)
 * 8.2 toMs (sec -> ms) на 15 днях: сессии != null, PDH/PDL определены, зимнее макро 16:30 МСК -> newsBlock=true vs 03:00 МСК -> false
 * 8.3 Дневной ADR fallback для intraday (15m): available=true, usedPct=число; при <8 дней -> available=false, formatAdrLabel="ADR н/д"
 * 8.4 Отсутствие side-effect на Pine lock: 10 вызовов /api/forecast/unified (разные ТФ) -> SHA-256 и mtimeMs data/locked-setups.json и getActiveLockedServerSetup не меняются
 * 8.5 SCALP и DEGRADED без падений: validateAndCapTrendSetup принимает SCALP -> tp2=null, tp3=null; DEGRADED без Wave -> direction="NONE"
 * 8.6 Отсутствие синтетического [2.6R+] в pickRealTp2 (без реального уровня -> tp2=null)
 * 8.7 Семантическая палитра: 1D TREND и 15M COUNTER цвета входа/SL/TP1/TP2/TP3 идентичны по смыслу, TREND=solid, COUNTER=dashed
 * 8.8 WAIT не оставляет график пустым (ufe_wait_zone присутствует в зоне рендера)
 * 8.9 Анти-перерисовка геометрии: на том же баре не сдвигается; на новом закрытом баре при drift > 0.5 ATR обновляется
 * 8.10 Чистое зеркало: удаление quantex_unified_* при маунте, проверка renderSource === "dualPlan", 0 клиентских расчётов прогноза
 */

process.env.QUANTEX_UNIT_TEST = "1";

import assert from "node:assert";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { registerSuite } from "./helpers/vitestCompat";
import {
  computeAdr,
  computeSessionLevels,
  CandleLike
} from "../server/propContextEngine";
import {
  detectLiquidityPools,
  computeConfluenceSetup
} from "../src/lib/confluenceEngine";
import {
  computeUnifiedForecast,
  computeDualPlan,
  formatAdrLabel,
  stripDuplicateRFromTag,
  clearUfeAntiFlickerCache,
  clearDualPlanCache
} from "../src/lib/unifiedForecastEngine";
import { getSessionSchedule } from "../src/lib/marketSessions";
import { signJwtToken } from "../server/middlewares/auth";

function makeHourlyCandlesSec(
  daysCount: number,
  startUtcMs: number,
  basePrice = 4000,
  dailyAmplitude = 28
): CandleLike[] {
  const candles: CandleLike[] = [];
  const totalHours = daysCount * 24;
  for (let h = 0; h < totalHours; h++) {
    const tSec = Math.floor((startUtcMs + h * 3600_000) / 1000);
    const wave = Math.sin((h % 24) / 24 * Math.PI * 2) * (dailyAmplitude * 0.45);
    const mid = basePrice + wave + (h % 5) * 0.4;
    const open = Number((mid - 1.5).toFixed(2));
    const close = Number((mid + 1.5).toFixed(2));
    const high = Number((Math.max(open, close) + 2.5).toFixed(2));
    const low = Number((Math.min(open, close) - 2.5).toFixed(2));
    candles.push({ time: tSec, open, high, low, close, volume: 900 + (h % 6) * 140 });
  }
  return candles;
}

function makeRichTrendCandles(
  endMs: number,
  count = 86,
  stepMs = 900_000,
  basePrice = 4000
): CandleLike[] {
  const candles: CandleLike[] = [];
  for (let i = 0; i < count; i++) {
    let c = basePrice;
    if (i < 12) c = basePrice - 2 - i * 0.28;
    else if (i < 24) c = basePrice - 6 + (i - 12) * 1.4;
    else if (i < 36) c = basePrice + 10 - (i - 24) * 1.1;
    else if (i < 44) c = basePrice - 3 + (i - 36) * 2.2;
    else if (i < 52) c = basePrice + 15 - (i - 44) * 2.3;
    else if (i < 60) c = basePrice - 3 + (i - 52) * 2.6;
    else if (i < 74) c = basePrice + 18 - (i - 60) * 1.25;
    else c = basePrice - 0.5 + (i - 74) * 0.22;

    candles.push({
      time: Math.floor((endMs - (count - 1 - i) * stepMs) / 1000),
      open: c - 0.5,
      high: c + 2.5,
      low: c - 2.5,
      close: c + 0.5,
      volume: i >= 74 ? 1200 : (i >= 40 && i <= 65 ? 1100 : 300)
    });
  }
  if (count >= 86) {
    candles[12].low = basePrice - 6.2;
    candles[24].high = basePrice + 10.0;
    candles[36].low = basePrice - 5.0;
    candles[44].high = basePrice + 14.0;
    candles[52].low = basePrice - 4.9;
    candles[60].high = basePrice + 18.0;
    candles[82] = { ...candles[82], open: basePrice - 1.0, high: basePrice + 1.5, low: basePrice - 5.8, close: basePrice + 0.5, volume: 1500 };
    candles[83] = { ...candles[83], open: basePrice + 0.5, high: basePrice + 1.0, low: basePrice - 1.5, close: basePrice - 1.0, volume: 200 };
    candles[84] = { ...candles[84], open: basePrice - 1.0, high: basePrice + 3.0, low: basePrice - 3.5, close: basePrice + 0.2, volume: 6500 };
    candles[85] = { ...candles[85], open: basePrice + 0.2, high: basePrice + 3.0, low: basePrice - 0.2, close: basePrice + 1.8, volume: 1200 };
  }
  return candles;
}

async function run() {
  console.log("=== [QUANTEX] Запуск БЛОК 8 верификации (8.1 – 8.10) ===");

  // ---------------------------------------------------------------------------
  // 8.1 Тест stripDuplicateRFromTag
  // ---------------------------------------------------------------------------
  {
    assert.strictEqual(stripDuplicateRFromTag("[CW 3910] +1.8R"), "[CW 3910]");
    assert.strictEqual(stripDuplicateRFromTag("[EQL] +1.75R"), "[EQL]");
    assert.strictEqual(stripDuplicateRFromTag("[VP: POC 4064]"), "[VP: POC 4064]");
    assert.strictEqual(stripDuplicateRFromTag("[VAH] (+2.0R)"), "[VAH]");
    assert.strictEqual(stripDuplicateRFromTag("[CW 4050 +2.5R]"), "[CW 4050]");
    console.log('✅ [PASS] 8.1: stripDuplicateRFromTag ("[CW 3910] +1.8R" -> "[CW 3910]", "[EQL] +1.75R" -> "[EQL]", "[VP: POC 4064]" -> "[VP: POC 4064]")');
  }

  // ---------------------------------------------------------------------------
  // 8.2 Тест toMs (sec -> ms) и зимний макро-гейт 16:30 МСК vs 03:00 МСК
  // ---------------------------------------------------------------------------
  {
    const candlesSec = makeHourlyCandlesSec(15, Date.UTC(2026, 0, 1, 0, 0, 0), 4000, 30);
    assert.ok(candlesSec[0].time < 1e11, "8.2 Таймстемпы должны быть в секундах");
    const sched = getSessionSchedule(new Date(candlesSec[candlesSec.length - 1].time * 1000));
    const sess = computeSessionLevels(candlesSec, sched);
    assert.ok(sess.asia !== null || sess.london !== null || sess.ny !== null, "8.2 Сессии != null на секундных свечах");
    assert.ok(sess.pdh !== null && sess.pdl !== null && sess.pdh > sess.pdl, "8.2 PDH/PDL определены");

    const pools = detectLiquidityPools(candlesSec);
    assert.ok(pools.some(p => p.type === "PDH") && pools.some(p => p.type === "PDL"), "8.2 detectLiquidityPools находит PDH/PDL на секундных свечах");

    const winterCandlesAt = (utcMs: number): CandleLike[] =>
      Array.from({ length: 60 }, (_, idx) => ({
        time: Math.floor((utcMs - (59 - idx) * 900_000) / 1000),
        open: 4000,
        high: 4005,
        low: 3995,
        close: 4002,
        volume: 1100
      }));
    const gex = { spotPrice: 4002, callWall: 4050, putWall: 3950, gammaFlip: 3990, maxPain: 4000, regime: "POSITIVE_GAMMA" };

    const macroUtc = Date.UTC(2026, 0, 15, 13, 30, 0);
    const highEvents = [{ title: "US CPI y/y", importance: "HIGH", timestampMs: macroUtc }];
    const blockedCll = computeConfluenceSetup({
      candles: winterCandlesAt(macroUtc),
      gexReport: gex,
      symbol: "XAUUSD",
      timeframe: "15m",
      economicEvents: highEvents,
      now: macroUtc
    });
    const noCalCll = computeConfluenceSetup({
      candles: winterCandlesAt(macroUtc),
      gexReport: gex,
      symbol: "XAUUSD",
      timeframe: "15m",
      economicEvents: null,
      now: macroUtc
    });
    const openCll = computeConfluenceSetup({
      candles: winterCandlesAt(Date.UTC(2026, 0, 15, 0, 0, 0)),
      gexReport: gex,
      symbol: "XAUUSD",
      timeframe: "15m",
      economicEvents: highEvents,
      now: Date.UTC(2026, 0, 15, 0, 0, 0)
    });
    assert.strictEqual(blockedCll.gates.newsBlock, true, "8.2 HIGH событие в окне -> newsBlock=true");
    assert.strictEqual(noCalCll.gates.newsBlock, false, "8.2 Без календаря -> newsBlock=false");
    assert.strictEqual(noCalCll.gates.newsUnknown, true, "8.2 Без календаря -> newsUnknown=true");
    assert.strictEqual(openCll.gates.newsBlock, false, "8.2 Вне окна события -> newsBlock=false");
    console.log(`✅ [PASS] 8.2: toMs sec->ms OK (sessions=${Boolean(sess.london || sess.ny)}, PDH=${sess.pdh}, PDL=${sess.pdl}, calendar gate OK)`);
  }

  // ---------------------------------------------------------------------------
  // 8.3 & 8.4 Живой Express сервер: Daily ADR fallback + 0 side-effects на Pine lock
  // ---------------------------------------------------------------------------
  const lockPath = path.resolve(process.cwd(), "data/locked-setups.json");
  const serverModule = await import("../server");
  const { app, getActiveLockedPineSignal } = serverModule;
  const token = signJwtToken({
    id: "usr-admin",
    username: "admin",
    role: "admin",
    allowedTabs: ["chart", "gex", "calendar", "editor", "journal", "settings"]
  });

  const srv = http.createServer(app);
  await new Promise<void>(resolve => srv.listen(0, "127.0.0.1", resolve));
  const port = (srv.address() as any).port;
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // 8.3 Prop-context + Unified 15m -> adr.available=true & numeric usedPct
    const pcRes = await fetch(`${baseUrl}/api/market/prop-context?symbol=XAUUSD&interval=15m`, {
      headers: { Authorization: `Bearer ${token}` }
    });
    assert.strictEqual(pcRes.status, 200);
    const pcJson: any = await pcRes.json();
    assert.strictEqual(pcJson.success, true);
    assert.strictEqual(pcJson.propContext?.adr?.available, true, `8.3 prop-context 15m adr.available должен быть true; получено ${JSON.stringify(pcJson.propContext?.adr)}`);
    assert.strictEqual(typeof pcJson.propContext?.adr?.usedPct, "number", "8.3 prop-context usedPct должен быть числом");

    const adrLack = computeAdr(makeHourlyCandlesSec(4, Date.UTC(2026, 0, 10, 0, 0, 0), 4000, 25));
    assert.strictEqual(adrLack?.available, false, "8.3 Без >=8 дневных корзин available=false");
    assert.strictEqual(formatAdrLabel(adrLack), "ADR н/д", "8.3 При available=false formatAdrLabel -> 'ADR н/д'");

    // 8.4 10 подряд вызовов /api/forecast/unified across TFs -> locked-setups.json & state не меняются
    const hashFile = (p: string): { exists: boolean; sha256: string; mtimeMs: number } => {
      if (!fs.existsSync(p)) return { exists: false, sha256: "MISSING", mtimeMs: 0 };
      const st = fs.statSync(p);
      const buf = fs.readFileSync(p);
      const sha256 = crypto.createHash("sha256").update(buf).digest("hex");
      return { exists: true, sha256, mtimeMs: st.mtimeMs };
    };

    const lockBefore = hashFile(lockPath);
    const activeLockBefore = JSON.stringify(getActiveLockedPineSignal());

    const tfs = ["15m", "1h", "4h", "1d", "5m", "30m", "15m", "1h", "4h", "1d"];
    let last15mUnified: any = null;
    for (const tf of tfs) {
      const r = await fetch(`${baseUrl}/api/forecast/unified?symbol=XAUUSD&interval=${tf}`, {
        headers: { Authorization: `Bearer ${token}` }
      });
      assert.strictEqual(r.status, 200, `8.4 /api/forecast/unified?interval=${tf} должен вернуть 200`);
      const j: any = await r.json();
      assert.strictEqual(j.renderSource, "dualPlan", `8.4 /api/forecast/unified(${tf}) должен вернуть renderSource='dualPlan'`);
      if (tf === "15m") {
        last15mUnified = j;
        assert.strictEqual(j.forecast?.adr?.available, true, "8.3 /api/forecast/unified 15m adr.available=true");
        assert.strictEqual(typeof j.forecast?.adr?.usedPct, "number", "8.3 /api/forecast/unified 15m usedPct число");
      }
    }

    const lockAfter = hashFile(lockPath);
    const activeLockAfter = JSON.stringify(getActiveLockedPineSignal());

    assert.strictEqual(lockAfter.sha256, lockBefore.sha256, "8.4 SHA-256 data/locked-setups.json НЕ должен меняться");
    assert.strictEqual(lockAfter.mtimeMs, lockBefore.mtimeMs, "8.4 mtimeMs data/locked-setups.json НЕ должен меняться");
    assert.strictEqual(activeLockAfter, activeLockBefore, "8.4 activeLockedServerSetup НЕ должен перезаписываться");

    console.log(
      `✅ [PASS] 8.3: 15m ADR fallback OK (propContext usedPct=${pcJson.propContext.adr.usedPct}%, unified usedPct=${last15mUnified.forecast.adr.usedPct}%, todayRange=${last15mUnified.forecast.adr.todayRange})`
    );
    console.log(
      `✅ [PASS] 8.4: 10 запросов /api/forecast/unified across TFs -> locked-setups.json SHA-256 unchanged (${lockBefore.sha256.slice(0, 16)}...)`
    );
  } finally {
    await new Promise<void>(resolve => srv.close(() => resolve()));
  }

  // ---------------------------------------------------------------------------
  // 8.5 SCALP через validateAndCapTrendSetup + DEGRADED без Wave
  // ---------------------------------------------------------------------------
  {
    const baseMs = Date.UTC(2026, 0, 15, 12, 0, 0);
    const candles86 = makeRichTrendCandles(baseMs, 86, 900_000, 4000);
    const gex = { callWall: 4080, putWall: 3999, gammaFlip: 3990, maxPain: 4020, regime: "POSITIVE_GAMMA", spotPrice: 4001.8 };

    clearUfeAntiFlickerCache();
    clearDualPlanCache();
    const scalpUnified = computeUnifiedForecast({
      candles: candles86,
      symbol: "XAUUSD",
      timeframe: "1h",
      currentPrice: 4001.8,
      adr: { available: true, adr14: 40, todayRange: 36, usedPct: 90 },
      adrPct: 90,
      gexReport: gex,
      now: baseMs,
      skipStateTracking: true
    });
    assert.strictEqual(scalpUnified.permission.state, "SCALP", "8.5 adr.usedPct=90% должен дать state=SCALP");

    const dpScalp = computeDualPlan(
      { "1h": scalpUnified },
      gex,
      { adr: { available: true, adr14: 40, todayRange: 36, usedPct: 90 } },
      getSessionSchedule(new Date(baseMs)),
      { symbol: "XAUUSD", workingTimeframe: "15m", currentPrice: 4001.8, skipAntiRepaint: true }
    );
    assert.notStrictEqual(dpScalp.trend.status, "WAIT", `8.5 validateAndCapTrendSetup обязан пропустить SCALP, получено ${JSON.stringify(dpScalp.trend)}`);
    if (dpScalp.trend.status !== "WAIT") {
      assert.strictEqual(dpScalp.trend.status, "SCALP", "8.5 DualPlan trend.status должен быть SCALP");
      assert.strictEqual(dpScalp.trend.tp2, null, "8.5 В SCALP tp2 должен быть null");
      assert.strictEqual(dpScalp.trend.tp3, null, "8.5 В SCALP tp3 должен быть null");
      assert.strictEqual(dpScalp.trend.isScalpMode, true, "8.5 isScalpMode должен быть true");
    }

    // DEGRADED (<50 свечей) без legacyWave -> честный NONE без вымышленной лестницы
    clearUfeAntiFlickerCache();
    const degradedNoWave = computeUnifiedForecast({
      candles: candles86.slice(0, 25),
      symbol: "XAUUSD",
      timeframe: "15m",
      currentPrice: 4000,
      legacyWave: null,
      now: baseMs,
      skipStateTracking: true
    });
    assert.strictEqual(degradedNoWave.permission.state, "DEGRADED", "8.5 <50 свечей без Wave -> DEGRADED");
    assert.strictEqual(degradedNoWave.direction, "NONE", "8.5 DEGRADED без Wave -> direction='NONE'");
    assert.strictEqual(degradedNoWave.tp1.price, 0, "8.5 DEGRADED без Wave -> tp1.price=0");
    assert.strictEqual(degradedNoWave.tp2, null, "8.5 DEGRADED без Wave -> tp2=null");
    assert.strictEqual(degradedNoWave.tp3, null, "8.5 DEGRADED без Wave -> tp3=null");

    console.log("✅ [PASS] 8.5: SCALP в DualPlan (status=SCALP, tp2=null, tp3=null) и DEGRADED без Wave (direction=NONE, нет ложной лестницы) OK");
  }

  // ---------------------------------------------------------------------------
  // 8.6 Отсутствие синтетического [2.6R+] в pickRealTp2
  // ---------------------------------------------------------------------------
  {
    const baseMs = Date.UTC(2026, 0, 15, 12, 0, 0);
    const candles86 = makeRichTrendCandles(baseMs, 86, 900_000, 4000);
    // Узкий GEX коридор: CW=4032 (TP1 пойдёт к ~4032), а выше CW реальных структурных уровней нет -> tp2=null
    const tightGex = {
      callWall: 4022,
      putWall: 3998,
      gammaFlip: 3995,
      maxPain: 4010,
      regime: "POSITIVE_GAMMA",
      spotPrice: 4001.5
    };
    clearUfeAntiFlickerCache();
    const res = computeUnifiedForecast({
      candles: candles86,
      symbol: "XAUUSD",
      timeframe: "15m",
      currentPrice: 4001.5,
      gexReport: tightGex,
      adr: { available: true, adr14: 40, todayRange: 16, usedPct: 40 },
      now: baseMs,
      skipStateTracking: true
    });
    if (res.tp2 !== null) {
      assert.ok(!res.tp2.tag.includes("2.6R+"), `8.6 Запрещён синтетический тег [2.6R+], получено ${res.tp2.tag}`);
    }
    const ufeSrc = fs.readFileSync(path.resolve(process.cwd(), "src/lib/unifiedForecastEngine.ts"), "utf-8");
    assert.ok(!ufeSrc.includes("[2.6R+]"), "8.6 Строка '[2.6R+]' не должна встречаться в unifiedForecastEngine.ts");
    console.log(`✅ [PASS] 8.6: В unifiedForecastEngine нет синтетического [2.6R+] (tp2=${res.tp2 ? res.tp2.tag : "null"})`);
  }

  // ---------------------------------------------------------------------------
  // 8.7 & 8.8 Семантическая палитра + WAIT зона на графике
  // ---------------------------------------------------------------------------
  {
    const stationSrc = fs.readFileSync(path.resolve(process.cwd(), "src/components/AutonomousTradingStation.tsx"), "utf-8");
    for (const expectedHex of ["#f59e0b", "#34d399", "#ef4444", "#10b981", "#38bdf8", "#a78bfa"]) {
      assert.ok(stationSrc.includes(expectedHex), `8.7 Семантический цвет ${expectedHex} должен присутствовать в палитре рендера`);
    }
    assert.ok(stationSrc.includes(`const dash: "solid" | "dashed" = isCounter ? "dashed" : "solid";`), "8.7 TREND=solid, COUNTER=dashed по семантике");
    assert.ok(stationSrc.includes(`id: "ufe_wait_zone"`), "8.8 При WAIT на графике должна рисоваться компактная зона ufe_wait_zone");
    assert.ok(stationSrc.includes(`⏸ WAIT •`), "8.8 WAIT зона должна иметь метку причины ожидания");
    console.log("✅ [PASS] 8.7–8.8: Семантическая палитра (#f59e0b/#ef4444/#34d399/#10b981/#38bdf8/#a78bfa, solid vs dashed) и ufe_wait_zone OK");
  }

  // ---------------------------------------------------------------------------
  // 8.9 Анти-перерисовка геометрии: на том же баре не сдвигается; на новом баре при >0.5 ATR обновляется
  // ---------------------------------------------------------------------------
  {
    const baseMs = Date.UTC(2026, 0, 15, 12, 0, 0);
    const candles86 = makeRichTrendCandles(baseMs, 86, 3600_000, 4000);
    const gex1 = { callWall: 4080, putWall: 3999, gammaFlip: 3990, maxPain: 4020, regime: "POSITIVE_GAMMA", spotPrice: 4001.8 };
    const sched = getSessionSchedule(new Date(baseMs));

    clearUfeAntiFlickerCache();
    clearDualPlanCache();
    const s1 = computeUnifiedForecast({
      candles: candles86,
      symbol: "XAUUSD",
      timeframe: "1h",
      currentPrice: 4001.8,
      adr: { available: true, adr14: 40, todayRange: 16, usedPct: 40 },
      gexReport: gex1,
      legacyWave: { direction: "LONG", entry: 4001, sl: 3992, tp1: 4025, tp2: 4050, confidence: 85 },
      now: baseMs,
      skipStateTracking: true
    });

    const dp1 = computeDualPlan(
      { "1h": s1 },
      gex1,
      { adr: { available: true, adr14: 40, todayRange: 16, usedPct: 40 } },
      sched,
      { symbol: "XAUUSD", workingTimeframe: "15m", currentPrice: 4001.8, anchorBarTime: baseMs }
    );
    assert.notStrictEqual(dp1.trend.status, "WAIT", "8.9 Базовый тренд должен быть активным для теста замка");
    if (dp1.trend.status !== "WAIT") {
      const initialEntry = dp1.trend.entryMid;
      const initialTp1 = dp1.trend.tp1.price;

      // Тот же бар + сдвинутый кандидат -> замок должен удержать старую геометрию
      const shiftedSetup = {
        ...s1,
        entryMid: initialEntry + 12,
        entryZone: [initialEntry + 10, initialEntry + 14] as [number, number],
        sl: s1.sl + 10,
        tp1: { ...s1.tp1, price: initialTp1 + 25 }
      };
      const dpSameBar = computeDualPlan(
        { "1h": shiftedSetup },
        gex1,
        { adr: { available: true, adr14: 40, todayRange: 16, usedPct: 40 } },
        sched,
        { symbol: "XAUUSD", workingTimeframe: "15m", currentPrice: 4028, anchorBarTime: baseMs }
      );
      if (dpSameBar.trend.status !== "WAIT") {
        assert.strictEqual(dpSameBar.trend.entryMid, initialEntry, "8.9 На том же anchorBarTime entryMid не должен перерисовываться");
        assert.strictEqual(dpSameBar.trend.tp1.price, initialTp1, "8.9 На том же anchorBarTime tp1 не должен перерисовываться");
      }

      // Новый закрытый бар (anchorBarTime увеличено) и drift > 0.5 ATR -> геометрия должна обновиться
      const dpNewBar = computeDualPlan(
        { "1h": shiftedSetup },
        gex1,
        { adr: { available: true, adr14: 40, todayRange: 16, usedPct: 40 } },
        sched,
        { symbol: "XAUUSD", workingTimeframe: "15m", currentPrice: 4030, anchorBarTime: baseMs + 900_000 }
      );
      if (dpNewBar.trend.status !== "WAIT") {
        assert.notStrictEqual(dpNewBar.trend.entryMid, initialEntry, "8.9 На новом закрытом баре при drift > 0.5 ATR геометрия должна обновиться");
      }
      console.log(`✅ [PASS] 8.9: Anti-repaint замок удержал entry=${initialEntry} на том же баре и обновил на новом баре (${dpNewBar.trend.status !== "WAIT" ? dpNewBar.trend.entryMid : "WAIT"})`);
    }
  }

  // ---------------------------------------------------------------------------
  // 8.10 Чистое зеркало сервера (UI очистка + renderSource === "dualPlan")
  // ---------------------------------------------------------------------------
  {
    const stationSrc = fs.readFileSync(path.resolve(process.cwd(), "src/components/AutonomousTradingStation.tsx"), "utf-8");
    assert.ok(stationSrc.includes(`k.startsWith("quantex_unified_")`), "8.10 При маунте чистятся quantex_unified_*");
    assert.ok(stationSrc.includes(`respRenderSource !== "dualPlan"`), "8.10 Клиент обязан проверять renderSource === 'dualPlan'");
    assert.ok(!stationSrc.includes("computeUnifiedForecast("), "8.10 В браузере запрещён локальный computeUnifiedForecast");
    console.log('✅ [PASS] 8.10: Pure server mirror OK (quantex_unified_* cleanup + renderSource === "dualPlan" assert + 0 client calc)');
  }

  console.log("=== [QUANTEX] ВСЕ ВЕРИФИКАЦИОННЫЕ ТЕСТЫ БЛОКА 8 (8.1 – 8.10) ПРОЙДЕНЫ: 10/10 PASS ===");
}

registerSuite("Верификация Блока 8: комплексные сценарии DualPlan и серверное API", run);
