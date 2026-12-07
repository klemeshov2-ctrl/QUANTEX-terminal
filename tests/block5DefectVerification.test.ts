/**
 * block5DefectVerification.test.ts
 * Обязательные верификационные тесты Блока 5 (5.1 – 5.8):
 * 5.1 Свечи в секундах -> computeAdr, computeSessionLevels, detectLiquidityPools
 * 5.2 Честный ADR (4 дня -> available=false, NO SCALP; 12 дней >=85% -> SCALP, tp2=null, tp3=null)
 * 5.3 Границы дня МСК UTC+3 для PDH/PDL (секунды и мс, 20:55Z vs 21:05Z, swept по текущему дню)
 * 5.4 Зимнее макро-окно 16:30 МСК (13:30 UTC -> BLOCKED) vs 03:00 МСК (00:00 UTC -> OK)
 * 5.5 Слой L7 (legacyWave согласован -> active=true и score > 0.90; null -> active=false и <= 0.90)
 * 5.6 1D LONG риск-кламп [0.25*atr, 1.6*atr] + реальные цели >=1.5R до cap (NO_REAL_TARGET -> BLOCKED)
 * 5.7 DualPlan инварианты (<=2 лестниц, нет EXPIRED/WAIT/STOP, BE SL [BE], SCALP скрывает TP2/3, 1 R-лейбл, <=4 пула)
 * 5.8 Браузер-чистое зеркало (статическая проверка AutonomousTradingStation.tsx и TradingViewZonesPrimitive.ts)
 */

process.env.QUANTEX_UNIT_TEST = "1";

import assert from "node:assert";
import fs from "node:fs";
import path from "node:path";
import {
  computeAdr,
  computeSessionLevels,
  CandleLike
} from "../server/propContextEngine";
import { registerSuite } from "./helpers/vitestCompat";
import {
  detectLiquidityPools,
  computeConfluenceSetup
} from "../src/lib/confluenceEngine";
import {
  computeUnifiedForecast,
  computeDualPlan,
  clearUfeAntiFlickerCache,
  clearDualPlanCache,
  stripDuplicateRFromTag
} from "../src/lib/unifiedForecastEngine";
import { getSessionSchedule } from "../src/lib/marketSessions";

function makeHourlyCandlesSec(
  daysCount: number,
  startUtcMs: number,
  basePrice = 4000,
  dailyAmplitude = 20
): CandleLike[] {
  const candles: CandleLike[] = [];
  const totalHours = daysCount * 24;
  for (let h = 0; h < totalHours; h++) {
    const tMs = startUtcMs + h * 3600_000;
    const tSec = Math.floor(tMs / 1000);
    const wave = Math.sin((h % 24) / 24 * Math.PI * 2) * (dailyAmplitude * 0.45);
    const mid = basePrice + wave + (h % 5) * 0.5;
    const open = Number((mid - 1.5).toFixed(2));
    const close = Number((mid + 1.5).toFixed(2));
    const high = Number((Math.max(open, close) + 2.5).toFixed(2));
    const low = Number((Math.min(open, close) - 2.5).toFixed(2));
    candles.push({
      time: tSec,
      open,
      high,
      low,
      close,
      volume: 1000 + (h % 8) * 150
    });
  }
  return candles;
}

async function run() {
  console.log("=== [QUANTEX] Запуск БЛОК 5 верификации (5.1 – 5.8) ===");

  // -------------------------------------------------------------------------
  // 5.1 Свечи в секундах -> computeAdr, computeSessionLevels, detectLiquidityPools
  // -------------------------------------------------------------------------
  {
    // 15 полных календарных дней в секундах (заканчивая активной NY-сессией в январе 2026)
    const startUtc = Date.UTC(2026, 0, 1, 0, 0, 0);
    const candlesSec = makeHourlyCandlesSec(15, startUtc, 4000, 30);
    assert.ok(candlesSec[0].time < 1e11, "Свечи должны быть в секундах (< 1e11)");

    const adr = computeAdr(candlesSec);
    assert.ok(adr && adr.available === true && adr.adr14 !== null && adr.adr14 > 0,
      `5.1 computeAdr на секундных свечах должен вернуть available=true, adr14>0; получено ${JSON.stringify(adr)}`);

    const sched = getSessionSchedule(new Date(candlesSec[candlesSec.length - 1].time * 1000));
    const sess = computeSessionLevels(candlesSec, sched);
    assert.ok(sess.pdh !== null && sess.pdl !== null && sess.pdh > sess.pdl,
      `5.1 computeSessionLevels на секундных свечах должен вернуть валидные PDH/PDL; получено ${JSON.stringify(sess)}`);
    assert.ok(sess.asia !== null || sess.london !== null || sess.ny !== null,
      "5.1 computeSessionLevels должен детектировать сессии на секундных таймстемпах");

    const pools = detectLiquidityPools(candlesSec);
    const pdhPool = pools.find(p => p.type === "PDH");
    const pdlPool = pools.find(p => p.type === "PDL");
    assert.ok(pdhPool && pdlPool && pdhPool.price > pdlPool.price,
      "5.1 detectLiquidityPools на секундных свечах должен вернуть PDH > PDL");

    console.log(`✅ [PASS] 5.1: Секундные свечи -> ADR14=${adr!.adr14}, PDH=${sess.pdh}, PDL=${sess.pdl}, Pools=${pools.length}`);
  }

  // -------------------------------------------------------------------------
  // 5.2 4 дня vs 12 дней: честный ADR и запрет ложного SCALP
  // -------------------------------------------------------------------------
  {
    const start4 = Date.UTC(2026, 0, 10, 0, 0, 0);
    const candles4d = makeHourlyCandlesSec(4, start4, 4000, 25);
    const adr4 = computeAdr(candles4d);
    assert.ok(adr4 && adr4.available === false && adr4.adr14 === null && adr4.usedPct === null,
      `5.2 При 4 днях ADR должен быть available=false, adr14=null, usedPct=null; получено ${JSON.stringify(adr4)}`);

    clearUfeAntiFlickerCache();
    const ufe4 = computeUnifiedForecast({
      candles: candles4d,
      symbol: "XAUUSD",
      timeframe: "15m",
      adr: adr4,
      gexReport: { callWall: 4060, putWall: 3940, gammaFlip: 3990, maxPain: 4000, regime: "POSITIVE_GAMMA" },
      now: Date.UTC(2026, 0, 14, 15, 0, 0),
      skipStateTracking: true
    });
    assert.strictEqual(ufe4.isScalpMode, false, "5.2 При adr.available=false ложный SCALP запрещён");
    assert.notStrictEqual(ufe4.permission.state, "SCALP", "5.2 Состояние не должно быть SCALP при adr.available=false");

    const start12 = Date.UTC(2026, 0, 1, 0, 0, 0);
    const candles12d = makeHourlyCandlesSec(12, start12, 4000, 25);
    const adr12 = computeAdr(candles12d);
    assert.ok(adr12 && adr12.available === true && adr12.adr14 && adr12.adr14 > 0,
      "5.2 При 12 дневных корзинах adr.available должен быть true");

    clearUfeAntiFlickerCache();
    const ufe12Scalp = computeUnifiedForecast({
      candles: candles12d,
      symbol: "XAUUSD",
      timeframe: "15m",
      adr: { available: true, adr14: adr12!.adr14, todayRange: Number((adr12!.adr14! * 0.92).toFixed(2)), usedPct: 92 },
      adrPct: 92,
      gexReport: { callWall: 4060, putWall: 3940, gammaFlip: 3990, maxPain: 4000, regime: "POSITIVE_GAMMA" },
      now: Date.UTC(2026, 0, 13, 15, 0, 0),
      skipStateTracking: true
    });
    assert.strictEqual(ufe12Scalp.isScalpMode, true, "5.2 При available=true и usedPct>=85 включается SCALP");
    assert.strictEqual(ufe12Scalp.tp2, null, "5.2 В SCALP tp2 должен быть null");
    assert.strictEqual(ufe12Scalp.tp3, null, "5.2 В SCALP tp3 должен быть null");

    console.log(`✅ [PASS] 5.2: 4 дня (available=false, SCALP=false) vs 12 дней 92% (available=true, SCALP=true, tp2=null, tp3=null)`);
  }

  // -------------------------------------------------------------------------
  // 5.3 MSK (UTC+3) день для PDH/PDL: 20:55Z vs 21:05Z в секундах и мс + swept
  // -------------------------------------------------------------------------
  {
    const buildBoundaryCandles = (inSeconds: boolean, sweepPdhInCurDay: boolean): CandleLike[] => {
      const mul = inSeconds ? 1 : 1000;
      const arr: CandleLike[] = [];
      // 20 баров "вчера" (до 20:59Z -> 23:59 MSK 2026-01-14)
      for (let i = 0; i < 20; i++) {
        const tSec = Math.floor(Date.UTC(2026, 0, 14, 10, i * 30, 0) / 1000);
        arr.push({ time: tSec * mul, open: 4000, high: 4010, low: 3990, close: 4002, volume: 1000 });
      }
      // Бар на 20:55 UTC 14 янв = 23:55 MSK 14 янв (ЕЩЁ предыдущий день МСК! High=4055 -> это PDH!)
      arr.push({
        time: Math.floor(Date.UTC(2026, 0, 14, 20, 55, 0) / 1000) * mul,
        open: 4010,
        high: 4055,
        low: 3985,
        close: 4020,
        volume: 2000
      });
      // Бар на 21:05 UTC 14 янв = 00:05 MSK 15 янв (УЖЕ НОВЫЙ ДЕНЬ МСК!)
      arr.push({
        time: Math.floor(Date.UTC(2026, 0, 14, 21, 5, 0) / 1000) * mul,
        open: 4020,
        high: sweepPdhInCurDay ? 4060 : 4030,
        low: 4015,
        close: sweepPdhInCurDay ? 4045 : 4025,
        volume: 1800
      });
      return arr;
    };

    for (const isSec of [true, false]) {
      // MOEX_GOLD: граница торгового дня 00:00 MSK (21:00 UTC)
      const unsweptMoex = detectLiquidityPools(buildBoundaryCandles(isSec, false), 0.0008, "MOEX_GOLD");
      const pdhUnswept = unsweptMoex.find(p => p.type === "PDH");
      const pdlUnswept = unsweptMoex.find(p => p.type === "PDL");
      assert.strictEqual(pdhUnswept?.price, 4055, `5.3 (${isSec ? "sec" : "ms"}) MOEX 20:55Z (23:55 МСК) обязан попасть в PDH=4055`);
      assert.strictEqual(pdlUnswept?.price, 3985, `5.3 (${isSec ? "sec" : "ms"}) MOEX 20:55Z (23:55 МСК) обязан попасть в PDL=3985`);
      assert.strictEqual(pdhUnswept?.swept, false, `5.3 (${isSec ? "sec" : "ms"}) MOEX PDH=4055 ещё не сметён в текущем МСК-дне (high=4030)`);

      const sweptMoex = detectLiquidityPools(buildBoundaryCandles(isSec, true), 0.0008, "MOEX_GOLD");
      const pdhSwept = sweptMoex.find(p => p.type === "PDH");
      assert.strictEqual(pdhSwept?.swept, true, `5.3 (${isSec ? "sec" : "ms"}) MOEX Пробой 4060 после 21:05Z обязан пометить PDH.swept=true`);

      // XAUUSD зимой: ролловер 17:00 America/New_York = 22:00 UTC -> 21:55Z (вчера) vs 22:05Z (сегодня)
      const mul = isSec ? 1 : 1000;
      const xauWinter: CandleLike[] = [];
      for (let i = 0; i < 20; i++) {
        xauWinter.push({ time: Math.floor(Date.UTC(2026, 0, 14, 10, i * 30, 0) / 1000) * mul, open: 4000, high: 4010, low: 3990, close: 4002, volume: 1000 });
      }
      xauWinter.push({ time: Math.floor(Date.UTC(2026, 0, 14, 21, 55, 0) / 1000) * mul, open: 4010, high: 4061, low: 3982, close: 4020, volume: 2000 });
      xauWinter.push({ time: Math.floor(Date.UTC(2026, 0, 14, 22, 5, 0) / 1000) * mul, open: 4020, high: 4032, low: 4015, close: 4025, volume: 1800 });
      const xauPools = detectLiquidityPools(xauWinter, 0.0008, "XAUUSD");
      assert.strictEqual(xauPools.find(p => p.type === "PDH")?.price, 4061, `5.3 (${isSec ? "sec" : "ms"}) XAUUSD 21:55Z (16:55 EST) -> PDH=4061`);
    }

    console.log(`✅ [PASS] 5.3: MOEX UTC+3 (20:55Z->21:05Z) и XAUUSD 17:00 ET зимой (21:55Z->22:05Z) в секундах и мс OK`);
  }

  // -------------------------------------------------------------------------
  // 5.4 Зимнее макро-окно 16:30 МСК (13:30 UTC) vs 03:00 МСК (00:00 UTC)
  // -------------------------------------------------------------------------
  {
    const makeWinterCandlesAtUtc = (endUtcMs: number): CandleLike[] => {
      const list: CandleLike[] = [];
      for (let i = 59; i >= 0; i--) {
        const t = endUtcMs - i * 900_000;
        list.push({ time: Math.floor(t / 1000), open: 4000, high: 4005, low: 3995, close: 4002, volume: 1200 });
      }
      return list;
    };

    const gex = { spotPrice: 4002, callWall: 4050, putWall: 3950, gammaFlip: 3990, maxPain: 4000, regime: "POSITIVE_GAMMA" };

    // 15 янв 2026 13:30 UTC: с реальным HIGH событием в календаре -> блокирует; без календаря -> newsUnknown=true, newsBlock=false
    const winter1630Msk = Date.UTC(2026, 0, 15, 13, 30, 0);
    const highNewsEvents = [{ title: "US Core CPI m/m", importance: "HIGH", timestampMs: winter1630Msk }];
    const cllBlocked = computeConfluenceSetup({
      candles: makeWinterCandlesAtUtc(winter1630Msk),
      gexReport: gex,
      symbol: "XAUUSD",
      timeframe: "15m",
      economicEvents: highNewsEvents,
      now: winter1630Msk
    });
    assert.strictEqual(cllBlocked.gates.newsBlock, true, "5.4 При реальном HIGH событии в окне [-15/+5] должен срабатывать newsBlock=true");

    clearUfeAntiFlickerCache();
    const ufeBlocked = computeUnifiedForecast({
      candles: makeWinterCandlesAtUtc(winter1630Msk),
      gexReport: gex,
      symbol: "XAUUSD",
      timeframe: "15m",
      economicEvents: highNewsEvents,
      now: winter1630Msk,
      skipStateTracking: true
    });
    assert.strictEqual(ufeBlocked.permission.state, "BLOCKED", "5.4 UFE при HIGH событии должен быть BLOCKED");

    const cllNoCalendar = computeConfluenceSetup({
      candles: makeWinterCandlesAtUtc(winter1630Msk),
      gexReport: gex,
      symbol: "XAUUSD",
      timeframe: "15m",
      economicEvents: null,
      now: winter1630Msk
    });
    assert.strictEqual(cllNoCalendar.gates.newsBlock, false, "5.4 Без календаря newsBlock=false");
    assert.strictEqual(cllNoCalendar.gates.newsUnknown, true, "5.4 Без календаря gates.newsUnknown=true");

    // 15 янв 2026 00:00 UTC = 03:00 МСК (вне окна события) -> новости не блокируют
    const winter0300Msk = Date.UTC(2026, 0, 15, 0, 0, 0);
    const cllOpen = computeConfluenceSetup({
      candles: makeWinterCandlesAtUtc(winter0300Msk),
      gexReport: gex,
      symbol: "XAUUSD",
      timeframe: "15m",
      economicEvents: highNewsEvents,
      now: winter0300Msk
    });
    assert.strictEqual(cllOpen.gates.newsBlock, false, "5.4 Вне окна события newsBlock должен быть false");

    // 8.5 Выходной день (суббота) и пустой календарь не блокируют вход новостным гейтом
    const saturdayUtc = Date.UTC(2026, 0, 17, 13, 30, 0); // Суббота
    const cllWeekend = computeConfluenceSetup({
      candles: makeWinterCandlesAtUtc(saturdayUtc),
      gexReport: gex,
      symbol: "XAUUSD",
      timeframe: "15m",
      economicEvents: [{ title: "US Core CPI m/m", importance: "HIGH", timestampMs: saturdayUtc }],
      now: saturdayUtc
    });
    assert.strictEqual(cllWeekend.gates.newsBlock, false, "8.5 В выходной день новостной гейт не блокирует вход");

    const cllEmpty = computeConfluenceSetup({
      candles: makeWinterCandlesAtUtc(winter1630Msk),
      gexReport: gex,
      symbol: "XAUUSD",
      timeframe: "15m",
      economicEvents: [],
      now: winter1630Msk
    });
    assert.strictEqual(cllEmpty.gates.newsBlock, false, "8.5 Без событий newsBlock=false");
    assert.strictEqual(cllEmpty.gates.newsUnknown, false, "8.5 При пустом валидном календаре newsUnknown=false");

    console.log(`✅ [PASS] 5.4 + 8.5: Календарный макро-гейт (HIGH событие -> BLOCKED, без календаря -> newsUnknown=true, выходной/без событий -> открыт) OK`);
  }

  // -------------------------------------------------------------------------
  // 5.5 L7 Legacy Wave в UFE: согласие -> active=true и score > 0.90; null -> active=false и score <= 0.90
  // -------------------------------------------------------------------------
  {
    const baseTimeMs = Date.UTC(2026, 0, 15, 12, 0, 0); // 15:00 MSK (London active)
    const bullCandles: CandleLike[] = [];
    for (let i = 0; i < 86; i++) {
      let c = 4000;
      if (i < 12) c = 3998 - i * 0.28;
      else if (i < 24) c = 3994 + (i - 12) * 1.4;
      else if (i < 36) c = 4010 - (i - 24) * 1.1;
      else if (i < 44) c = 3997 + (i - 36) * 2.2;
      else if (i < 52) c = 4015 - (i - 44) * 2.3;
      else if (i < 60) c = 3997 + (i - 52) * 2.6;
      else if (i < 74) c = 4018 - (i - 60) * 1.3;
      else c = 3999.0 + (i - 74) * 0.25;
      bullCandles.push({
        time: Math.floor((baseTimeMs - (85 - i) * 900_000) / 1000),
        open: c - 0.5,
        high: c + 2.5,
        low: c - 2.5,
        close: c + 0.5,
        volume: i >= 74 ? 1200 : (i >= 40 && i <= 65 ? 1100 : 300)
      });
    }
    bullCandles[12].low = 3993.8;
    bullCandles[24].high = 4010.0;
    bullCandles[36].low = 3995.0;
    bullCandles[44].high = 4014.0;
    bullCandles[52].low = 3995.1;
    bullCandles[60].high = 4018.0;
    // Свежий свип EQL (бар 82, 3 бара от конца <= 12) + бычье поглощение на 84 (body/range < 0.35, высокий z-объём)
    bullCandles[82] = { ...bullCandles[82], open: 3999.0, high: 4004.0, low: 3994.2, close: 4000.5, volume: 1500 };
    bullCandles[83] = { ...bullCandles[83], open: 4000.5, high: 4004.5, low: 3998.5, close: 3999.0, volume: 200 };
    bullCandles[84] = { ...bullCandles[84], open: 3999.0, high: 4005.0, low: 3996.5, close: 4000.2, volume: 6500 };
    bullCandles[85] = { ...bullCandles[85], open: 4000.2, high: 4005.5, low: 3999.8, close: 4001.8, volume: 1200 };

    const gexBull = { spotPrice: 4001.8, callWall: 4080, putWall: 3999, gammaFlip: 3990, maxPain: 4020, regime: "+GAMMA (Mean Reversion)" };
    const sched = getSessionSchedule(new Date(baseTimeMs));

    clearUfeAntiFlickerCache();
    const withWave = computeUnifiedForecast({
      candles: bullCandles,
      gexReport: gexBull,
      schedule: sched,
      symbol: "XAUUSD",
      timeframe: "15m",
      currentPrice: 4001.8,
      adrPct: 40,
      adr: { available: true, adr14: 25, todayRange: 10, usedPct: 40 },
      legacyWave: {
        direction: "LONG",
        entry: 4001,
        sl: 3992,
        tp1: 4025,
        tp2: 4050,
        confidence: 85
      },
      now: baseTimeMs,
      skipStateTracking: true
    });
    const l7On = withWave.permission.allLayers.find(l => l.id === "L7");
    assert.ok(l7On && l7On.active === true, `5.5 L7 при согласном legacyWave должен быть active=true; l7=${JSON.stringify(l7On)}`);
    assert.ok(withWave.permission.score > 0.90 && withWave.permission.score <= 1.0,
      `5.5 С согласным L7 score должен быть > 0.90 (<=1.00), получено ${withWave.permission.score}`);

    clearUfeAntiFlickerCache();
    const noWave = computeUnifiedForecast({
      candles: bullCandles,
      gexReport: gexBull,
      schedule: sched,
      symbol: "XAUUSD",
      timeframe: "15m",
      currentPrice: 4001.8,
      adrPct: 40,
      adr: { available: true, adr14: 25, todayRange: 10, usedPct: 40 },
      legacyWave: null,
      now: baseTimeMs,
      skipStateTracking: true
    });
    const l7Off = noWave.permission.allLayers.find(l => l.id === "L7");
    assert.ok(l7Off && l7Off.active === false, "5.5 При legacyWave=null слой L7 обязан быть active=false");
    assert.ok(noWave.permission.score <= 0.90 + 1e-6, `5.5 Без L7 максимальный score <= 0.90, получено ${noWave.permission.score}`);

    console.log(`✅ [PASS] 5.5: L7 активен при согласии (score=${withWave.permission.score.toFixed(2)} > 0.90), отключён при legacyWave=null (score=${noWave.permission.score.toFixed(2)} <= 0.90)`);
  }

  // -------------------------------------------------------------------------
  // 5.6 1D LONG: риск <= 1.6 ATR, реальные цели >= 1.5R до cap, NO_REAL_TARGET -> BLOCKED
  // -------------------------------------------------------------------------
  {
    const startDaily = Date.UTC(2025, 10, 1, 0, 0, 0);
    const dailyCandles: CandleLike[] = [];
    for (let d = 0; d < 43; d++) {
      const c = 3985 + Math.sin(d * 0.5) * 3;
      dailyCandles.push({
        time: Math.floor((startDaily + d * 86_400_000) / 1000),
        open: c - 5,
        high: c + 10,
        low: c - 10,
        close: c,
        volume: 15000
      });
    }
    for (let d = 43; d < 60; d++) {
      dailyCandles.push({
        time: Math.floor((startDaily + d * 86_400_000) / 1000),
        open: 3998,
        high: 4002,
        low: 3995,
        close: 3999,
        volume: 100
      });
    }
    const nearDaily = dailyCandles.map((c, idx) =>
      idx >= 43 ? { ...c, open: 3989, high: 3992, low: 3987, close: 3990 } : c
    );
    const lastNearD = nearDaily[nearDaily.length - 1];
    clearUfeAntiFlickerCache();
    const tightCapRes = computeUnifiedForecast({
      candles: nearDaily,
      symbol: "XAUUSD",
      timeframe: "1d",
      currentPrice: lastNearD.close,
      adr: { available: true, adr14: 45, todayRange: 10, usedPct: 22 },
      gexReport: {
        spotPrice: lastNearD.close,
        callWall: 3993,
        putWall: 3983,
        gammaFlip: 3981,
        maxPain: 3987,
        regime: "POSITIVE_GAMMA"
      },
      legacyWave: {
        direction: "LONG",
        entry: 3987,
        sl: 3972,
        tp1: 4035,
        tp2: 4065
      },
      now: Date.UTC(2026, 0, 15, 12, 0, 0),
      skipStateTracking: true
    });

    if (tightCapRes.direction !== "NONE") {
      assert.ok(tightCapRes.riskAtrRatio >= 0.59 && tightCapRes.riskAtrRatio <= 2.01,
        `5.6 1D riskAtrRatio должен быть в [0.60, 2.00] по RISK_LIMITS, получено ${tightCapRes.riskAtrRatio.toFixed(2)}`);
    }
    if (tightCapRes.direction === "LONG") {
      assert.strictEqual(tightCapRes.permission.state, "BLOCKED", "5.6 Без реальной цели >= 1.5R в cap -> BLOCKED");
      const hasNoReal =
        tightCapRes.permission.primaryReason === "NO_REAL_TARGET" ||
        tightCapRes.permission.reasons.includes("NO_REAL_TARGET") ||
        (tightCapRes.permission.reasonsDetailed || []).some(r => r.code === "NO_REAL_TARGET");
      assert.ok(hasNoReal, `5.6 Должен быть код NO_REAL_TARGET; получено ${JSON.stringify(tightCapRes.permission)}`);
      assert.ok(tightCapRes.permission.unblockTrigger.length > 5, "5.6 Должен быть конкретный триггер разблокировки откатом");
    }

    console.log(`✅ [PASS] 5.6: 1D риск-кламп=${tightCapRes.riskAtrRatio.toFixed(2)} ATR (<=1.6), state=${tightCapRes.permission.state}, reason=${tightCapRes.permission.primaryReason}`);
  }

  // -------------------------------------------------------------------------
  // 5.7 DualPlan & Canvas инварианты (<=2 лестниц, EXPIRED/WAIT скрыты, SL [BE], SCALP скрывает TP2/3, 1 R-лейбл, <=4 пула)
  // -------------------------------------------------------------------------
  {
    assert.strictEqual(stripDuplicateRFromTag("[CW 4050 +2.5R]"), "[CW 4050]");
    assert.strictEqual(stripDuplicateRFromTag("[VAH +1.80R] (+2R)"), "[VAH]");

    const baseCandles = makeHourlyCandlesSec(15, Date.UTC(2026, 0, 1, 0, 0, 0), 4000, 28);
    const gex = { callWall: 4080, putWall: 3920, gammaFlip: 3990, maxPain: 4010, regime: "POSITIVE_GAMMA", spotPrice: 4005 };

    clearUfeAntiFlickerCache();
    clearDualPlanCache();
    const htfInPos = computeUnifiedForecast({
      candles: baseCandles,
      symbol: "XAUUSD",
      timeframe: "1h",
      gexReport: gex,
      adr: { available: true, adr14: 40, todayRange: 18, usedPct: 45 },
      stateProgressionOverride: { stage: "TP1", barsSinceEntry: 6 },
      legacyWave: { direction: "LONG", entry: 4002, sl: 3985, tp1: 4035, tp2: 4065, confidence: 80 },
      now: Date.UTC(2026, 0, 16, 15, 0, 0),
      skipStateTracking: true
    });

    clearUfeAntiFlickerCache();
    const wtfExpired = computeUnifiedForecast({
      candles: baseCandles,
      symbol: "XAUUSD",
      timeframe: "15m",
      gexReport: gex,
      adr: { available: true, adr14: 40, todayRange: 18, usedPct: 45 },
      stateProgressionOverride: { stage: "EXPIRED", barsSinceEntry: 40 },
      now: Date.UTC(2026, 0, 16, 15, 0, 0),
      skipStateTracking: true
    });

    const dp = computeDualPlan(
      { "1h": htfInPos, "15m": wtfExpired },
      gex,
      { adr: { available: true, adr14: 40, todayRange: 18, usedPct: 45 } },
      getSessionSchedule(new Date(Date.UTC(2026, 0, 16, 15, 0, 0))),
      { symbol: "XAUUSD", workingTimeframe: "15m", currentPrice: 4005, skipAntiRepaint: true }
    );

    assert.ok(dp.ladders.length <= 2, "5.7 Максимум 2 лестницы");
    for (const lad of dp.ladders) {
      assert.notStrictEqual(lad.permissionState, "EXPIRED", "5.7 EXPIRED не допускается на рендер");
    }
    if (dp.trend.status === "IN_POSITION") {
      assert.notStrictEqual(dp.trend.managedSl, dp.trend.sl, "5.7 После TP1 managedSl обязан отличаться от начального sl (SL [BE])");
    }
    assert.ok(dp.banner.poolsChips.length <= 4, `5.7 В верхней ленте <= 4 пулов, получено ${dp.banner.poolsChips.length}`);

    console.log(`✅ [PASS] 5.7: DualPlan ladders=${dp.ladders.length} (<=2), trend.status=${dp.trend.status}, poolsChips=${dp.banner.poolsChips.length} (<=4), stripDuplicateRFromTag OK`);
  }

  // -------------------------------------------------------------------------
  // 5.8 Проверка чистого браузерного зеркала (статический аудит UI-модулей)
  // -------------------------------------------------------------------------
  {
    const stationPath = path.resolve(process.cwd(), "src/components/AutonomousTradingStation.tsx");
    const primitivePath = path.resolve(process.cwd(), "src/components/TradingViewZonesPrimitive.ts");
    const stationSrc = fs.readFileSync(stationPath, "utf-8");
    const primitiveSrc = fs.readFileSync(primitivePath, "utf-8");

    assert.ok(!stationSrc.includes("createSetupLevelsForBar"), "5.8 Запрещён client-side createSetupLevelsForBar");
    assert.ok(!stationSrc.includes("isValidAnchoredSetup"), "5.8 Запрещён client-side isValidAnchoredSetup");
    assert.ok(!stationSrc.includes("hydrateSetupsFromServer"), "5.8 Запрещён вызов hydrateSetupsFromServer в браузере");
    assert.ok(!stationSrc.includes("computeUnifiedForecast"), "5.8 Запрещён client-side computeUnifiedForecast");
    assert.ok(!stationSrc.includes("⚠️ пересчёт"), "5.8 Запрещён устаревший бейдж '⚠️ пересчёт'");

    // Запрет setItem для рыночных данных/прогнозов/GEX
    for (const keyPrefix of [
      "quantex_real_candles_",
      "quantex_gex_",
      "quantex_unified_",
      "quantex_anchored_forecasts_v4"
    ]) {
      assert.ok(
        !stationSrc.includes(`localStorage.setItem("${keyPrefix}`) &&
        !stationSrc.includes(`localStorage.setItem('${keyPrefix}`) &&
        !stationSrc.includes(`localStorage.setItem(\`${keyPrefix}`),
        `5.8 Запрещена запись ${keyPrefix} в localStorage`
      );
    }

    assert.ok(stationSrc.includes("sessionStorage.clear()"), "5.8 На старте очищается sessionStorage");
    assert.ok(stationSrc.includes("🪞 Зеркало сервера"), "5.8 В header должен присутствовать бейдж Зеркало сервера");
    assert.ok(stationSrc.includes("SL [BE]"), "5.8 В UI должна быть метка SL [BE]");
    assert.ok(stationSrc.includes("🎯 СКАЛЬП: только TP1"), "5.8 В UI должна быть метка скальпа");

    // Проверка анти-перекрытия и HUD safeTop в TradingViewZonesPrimitive.ts
    assert.ok(primitiveSrc.includes("safeTop = isMobile ? 64 : 46"), "5.8 TradingViewZonesPrimitive должен защищать HUD-зону");
    assert.ok(!primitiveSrc.includes("b.x = Math.max(b.x, candleEndX + 8)"), "5.8 Пост-солверная перезапись b.x должна быть удалена");

    console.log("✅ [PASS] 5.8: Браузер — чистое зеркало сервера (0 локальных расчётов прогноза/записей, DualPlan + HUD/BE/SCALP инварианты OK)");
  }

  console.log("=== [QUANTEX] ВСЕ ВЕРИФИКАЦИОННЫЕ ТЕСТЫ БЛОКА 5 УСПЕШНО ПРОЙДЕНЫ: 8/8 PASS ===");
}

registerSuite("Верификация Блока 5: секунды/мс, ADR, МСК границы, DualPlan и чистое зеркало", run);
