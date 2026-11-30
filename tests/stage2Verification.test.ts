/**
 * stage2Verification.test.ts
 * Критерии приёмки Этапа 2 (GEX, ATR, ADR, граница дня, календарный гейт).
 */
process.env.QUANTEX_UNIT_TEST = "1";

import assert from "node:assert/strict";
import { atrWilder, atrWilderSeries, RISK_LIMITS } from "../src/lib/indicators";
import { getTradingDayKey, getSessionSchedule } from "../src/lib/marketSessions";
import { resolveGexQuality, computeConfluenceSetup, CandleLike } from "../src/lib/confluenceEngine";
import { computeUnifiedForecast, clearUfeAntiFlickerCache } from "../src/lib/unifiedForecastEngine";
import { computeAdr } from "../server/propContextEngine";
import { calculateSyntheticGoldGex } from "../server/gexEngine";
import { getStabilizedGexReport, resetStabilizedGexCache } from "../server/gexStateManager";
import { registerSuite } from "./helpers/vitestCompat";

function referenceWilderAtr(candles: CandleLike[], period = 14): number[] {
  const out = new Array<number>(candles.length).fill(NaN);
  if (candles.length < period + 1) return out;
  let sum = 0;
  for (let i = 1; i <= period; i++) {
    const tr = Math.max(
      candles[i].high - candles[i].low,
      Math.abs(candles[i].high - candles[i - 1].close),
      Math.abs(candles[i].low - candles[i - 1].close)
    );
    sum += tr;
  }
  let prev = sum / period;
  out[period] = prev;
  for (let i = period + 1; i < candles.length; i++) {
    const tr = Math.max(
      candles[i].high - candles[i].low,
      Math.abs(candles[i].high - candles[i - 1].close),
      Math.abs(candles[i].low - candles[i - 1].close)
    );
    prev = (prev * (period - 1) + tr) / period;
    out[i] = prev;
  }
  return out;
}

async function runStage2Tests() {
  console.log("=== [STAGE 2] Проверка критериев приёмки Этапа 2 ===");

  // 1. atrWilder vs независимый эталон Wilder RMA + NaN/DEGRADED при нехватке свечей
  {
    const candles: CandleLike[] = [];
    for (let i = 0; i < 40; i++) {
      const base = 4000 + Math.sin(i * 0.4) * 12;
      candles.push({
        time: 1_750_000_000 + i * 900,
        open: base - 2,
        high: base + 6 + (i % 3) * 2,
        low: base - 5 - (i % 4),
        close: base + 1.5,
        volume: 500 + i * 10
      });
    }
    const refSeries = referenceWilderAtr(candles, 14);
    const actualSeries = atrWilderSeries(candles, 14);
    assert.strictEqual(actualSeries.length, refSeries.length);
    for (let i = 0; i < refSeries.length; i++) {
      if (Number.isNaN(refSeries[i])) {
        assert.ok(Number.isNaN(actualSeries[i]), `Index ${i} must be NaN`);
      } else {
        assert.ok(Math.abs(actualSeries[i] - refSeries[i]) < 1e-10, `ATR mismatch at ${i}: ${actualSeries[i]} vs ${refSeries[i]}`);
      }
    }
    assert.ok(Math.abs(atrWilder(candles, 14) - refSeries[refSeries.length - 1]) < 1e-10);
    assert.ok(Number.isNaN(atrWilder(candles.slice(0, 14), 14)), "< 15 candles must yield NaN ATR");

    clearUfeAntiFlickerCache();
    const degraded = computeUnifiedForecast({
      candles: candles.slice(0, 12),
      symbol: "XAUUSD",
      timeframe: "15m",
      now: Date.UTC(2026, 0, 15, 12, 0, 0),
      skipStateTracking: true
    });
    assert.strictEqual(degraded.permission.state, "DEGRADED");
    assert.strictEqual(degraded.direction, "NONE");
    assert.ok(Number.isNaN(degraded.atr));
    assert.strictEqual(RISK_LIMITS.minAtr, 0.6);
    assert.strictEqual(RISK_LIMITS.getMaxAtr("1d"), 2.0);
    assert.strictEqual(RISK_LIMITS.getMaxAtr("15m"), 1.6);
    console.log("✅ [PASS] 2.2 Единый atrWilder совпал с эталоном до 1e-10; < 15 баров -> NaN и DEGRADED");
  }

  // 2. Синтетический / устаревший GEX -> L1 неактивен и gexQuality
  {
    const synth = calculateSyntheticGoldGex("DAY", 4020, 4015, 4030, 4005, "TestSpot", new Date(Date.UTC(2026, 0, 15, 12, 0, 0)));
    assert.strictEqual(synth.isSynthetic, true);
    assert.strictEqual(synth.dealerGreeks.charm, null);
    assert.strictEqual(synth.dealerGreeks.vanna, null);
    assert.strictEqual(synth.dealerGreeks.isEstimated, true);
    assert.strictEqual(resolveGexQuality(synth), "synthetic");
    const unavailableSynth = calculateSyntheticGoldGex("DAY", 0, 0, 0, 0, "TestSpot", new Date(Date.UTC(2026, 0, 15, 12, 0, 0)));
    assert.strictEqual(unavailableSynth.unavailable, true);
    assert.strictEqual(resolveGexQuality(unavailableSynth), "unavailable");

    const nowMs = Date.UTC(2026, 0, 15, 12, 0, 0);
    const candles: CandleLike[] = Array.from({ length: 65 }, (_, i) => ({
      time: Math.floor((nowMs - (64 - i) * 900_000) / 1000),
      open: 4018,
      high: 4025,
      low: 4012,
      close: 4020,
      volume: 1000
    }));
    const cllSynth = computeConfluenceSetup({
      candles,
      gexReport: synth,
      symbol: "XAUUSD",
      timeframe: "15m",
      schedule: getSessionSchedule(new Date(nowMs)),
      now: nowMs
    });
    const l1 = cllSynth.allLayers.find(l => l.id === "L1");
    assert.strictEqual(l1?.active, false, "При синтетическом GEX слой L1 обязан быть неактивен");

    clearUfeAntiFlickerCache();
    const ufeSynth = computeUnifiedForecast({
      candles,
      gexReport: synth,
      symbol: "XAUUSD",
      timeframe: "15m",
      now: nowMs,
      skipStateTracking: true
    });
    assert.strictEqual(ufeSynth.gexQuality, "synthetic");
    assert.strictEqual(ufeSynth.permission.allLayers.find(l => l.id === "L1")?.active, false);

    resetStabilizedGexCache("XAUUSD_UNAVAILABLE");
    const unavailableRep = await getStabilizedGexReport("XAUUSD_UNAVAILABLE", "DAY", 0, unavailableSynth);
    assert.strictEqual(unavailableRep.unavailable, true);
    assert.strictEqual(resolveGexQuality(unavailableRep), "unavailable");
    console.log("✅ [PASS] 2.1 Синтетический/недоступный GEX отсечён (gexQuality='synthetic'/'unavailable', L1.active=false)");
  }

  // 3. ADR: исключение первого неполного дня интрадей-окна
  {
    // Строим 10 дней интрадея, где день 1 стартует в 16:00 UTC (после открытия дня в 22:00Z пред.суток, т.е. неполный!)
    const bars10WithPartialFirst: CandleLike[] = [];
    // День 1: 2026-01-05 (XAUUSD trading day starts 2026-01-04 22:00Z), первые свечи с 16:00Z -> неполный
    for (let h = 16; h < 22; h++) {
      bars10WithPartialFirst.push({ time: Date.UTC(2026, 0, 5, h, 0, 0), open: 4000, high: 4002, low: 3999, close: 4001, volume: 100 });
    }
    // Дни 2..10 (9 полных дней): стартуют сразу в 22:00Z - 23:00Z
    for (let d = 5; d < 14; d++) {
      for (let h = 0; h < 24; h++) {
        bars10WithPartialFirst.push({
          time: Date.UTC(2026, 0, d, 22, 0, 0) + h * 3600_000,
          open: 4000,
          high: 4020,
          low: 3980,
          close: 4005,
          volume: 200
        });
      }
    }
    const adr9Full = computeAdr(bars10WithPartialFirst, "XAUUSD");
    assert.strictEqual(adr9Full?.available, false, "10 дней с первым неполным днём дают лишь 9 полных дней -> available=false");

    // Добавим ещё 11-й полный день -> 10 полных закрытых дней
    const bars11WithPartialFirst = [...bars10WithPartialFirst];
    for (let h = 0; h < 24; h++) {
      bars11WithPartialFirst.push({
        time: Date.UTC(2026, 0, 14, 22, 0, 0) + h * 3600_000,
        open: 4000,
        high: 4020,
        low: 3980,
        close: 4005,
        volume: 200
      });
    }
    // Плюс свеча текущего дня (после 2026-01-15 22:00Z), чтобы 10-й полный день закрылся в prevDays
    bars11WithPartialFirst.push({
      time: Date.UTC(2026, 0, 15, 22, 15, 0),
      open: 4005,
      high: 4015,
      low: 4000,
      close: 4010,
      volume: 100
    });
    const adr10Full = computeAdr(bars11WithPartialFirst, "XAUUSD");
    assert.strictEqual(adr10Full?.available, true, "10 полных закрытых дней -> available=true");
    assert.ok(adr10Full?.adr14 !== null && Math.abs(adr10Full.adr14 - 40) < 1e-6, `Первый сжатый день (range=3) не должен занижать ADR=40, got ${adr10Full?.adr14}`);
    console.log(`✅ [PASS] 2.3 ADR исключает первый неполный день (9 полных=false; 10 полных=true, adr14=${adr10Full?.adr14})`);
  }

  // 4. getTradingDayKey в зимний и летний периоды для XAUUSD (17:00 ET), MOEX и BTC
  {
    // Зима (январь): 17:00 EST = 22:00 UTC
    assert.strictEqual(getTradingDayKey(Date.UTC(2026, 0, 14, 21, 59, 0), "XAUUSD"), "2026-01-14");
    assert.strictEqual(getTradingDayKey(Date.UTC(2026, 0, 14, 22, 1, 0), "XAUUSD"), "2026-01-15");

    // Лето (июль): 17:00 EDT = 21:00 UTC
    assert.strictEqual(getTradingDayKey(Date.UTC(2026, 6, 14, 20, 59, 0), "XAUUSD"), "2026-07-14");
    assert.strictEqual(getTradingDayKey(Date.UTC(2026, 6, 14, 21, 1, 0), "XAUUSD"), "2026-07-15");

    // MOEX: 00:00 Europe/Moscow = 21:00 UTC круглый год
    assert.strictEqual(getTradingDayKey(Date.UTC(2026, 0, 14, 20, 59, 0), "MOEX_GOLD"), "2026-01-14");
    assert.strictEqual(getTradingDayKey(Date.UTC(2026, 0, 14, 21, 1, 0), "MOEX_GOLD"), "2026-01-15");

    // Crypto: 00:00 UTC
    assert.strictEqual(getTradingDayKey(Date.UTC(2026, 0, 14, 23, 59, 0), "BTCUSDT"), "2026-01-14");
    assert.strictEqual(getTradingDayKey(Date.UTC(2026, 0, 15, 0, 1, 0), "BTCUSDT"), "2026-01-15");
    console.log("✅ [PASS] 2.3 Границы торгового дня DST (XAUUSD EST/EDT, MOEX, CRYPTO) точны");
  }

  // 5. Календарный новостной гейт (Stage 2.4)
  {
    const baseMs = Date.UTC(2026, 0, 15, 14, 30, 0); // четверг 09:30 EST
    const candles: CandleLike[] = Array.from({ length: 65 }, (_, i) => ({
      time: Math.floor((baseMs - (64 - i) * 900_000) / 1000),
      open: 4000,
      high: 4005,
      low: 3995,
      close: 4002,
      volume: 1000
    }));
    const sched = getSessionSchedule(new Date(baseMs));

    const usOpenEvent = [{ title: "Открытие США 09:30 ET", importance: "HIGH", timestampMs: baseMs, isSessionEvent: true }];
    const cllSession = computeConfluenceSetup({ candles, symbol: "XAUUSD", timeframe: "15m", schedule: sched, economicEvents: usOpenEvent, now: baseMs });
    assert.strictEqual(cllSession.gates.newsBlock, false, "09:30 ET открытие США не должно блокировать торговлю");

    const satMs = Date.UTC(2026, 0, 17, 13, 30, 0); // суббота
    const weekendNews = [{ title: "US NFP", importance: "HIGH", timestampMs: satMs }];
    const cllWeekend = computeConfluenceSetup({ candles, symbol: "XAUUSD", timeframe: "15m", economicEvents: weekendNews, now: satMs });
    assert.strictEqual(cllWeekend.gates.newsBlock, false, "На выходных новостной гейт не срабатывает");

    const noCal = computeConfluenceSetup({ candles, symbol: "XAUUSD", timeframe: "15m", schedule: sched, economicEvents: null, now: baseMs });
    assert.strictEqual(noCal.gates.newsBlock, false);
    assert.strictEqual(noCal.gates.newsUnknown, true);
    console.log("✅ [PASS] 2.4 Новостной гейт: только реальный календарь, 09:30 ET и выходные не блокируют, без календаря newsUnknown=true");
  }

  console.log("=== [STAGE 2] ВСЕ ТЕСТЫ ЭТАПА 2 УСПЕШНО ПРОЙДЕНЫ ===");
}

registerSuite("Регрессия Этап 2: GEX, ATR, ADR, граница дня, календарь", runStage2Tests);
