/**
 * Верификационный набор тестов Этапа 3 (Ядро прогнозных линий: пп. 1–13)
 */
process.env.QUANTEX_UNIT_TEST = "1";

import assert from "node:assert/strict";
import {
  computeConfluenceSetup,
  clearCllSetupStore,
  sixLayers
} from "../src/lib/confluenceEngine";
import {
  computeUnifiedForecast,
  computeDualPlan,
  clearUfeAntiFlickerCache,
  clearDualPlanCache,
  normalizeUfeWeights
} from "../src/lib/unifiedForecastEngine";
import {
  computeVolumeProfile,
  detectLiquidityPools,
  computeStructureSwings,
  computeIndependentTrendFilter,
  resolveBarOutcome,
  MARKET_STRUCTURE_CONFIG
} from "../src/lib/marketStructure";
import { registerSuite } from "./helpers/vitestCompat";
import { getSessionSchedule } from "../src/lib/marketSessions";
import { generateSyntheticCandles } from "./helpers/synthetic";

function run() {
  console.log("=== RUNNING STAGE 3 VERIFICATION TESTS ===");
  const baseTime = Date.UTC(2026, 5, 15, 13, 30, 0); // пн 13:30 UTC (Лондон+NY overlap)
  const schedule = getSessionSchedule(new Date(baseTime));

  // -------------------------------------------------------------------------
  // П.1 + П.2: Нет системного уклона в LONG; L6 только NEUTRAL; scoreLong/Short/Net
  // -------------------------------------------------------------------------
  {
    const flatCandles = Array.from({ length: 70 }, (_, i) => ({
      time: baseTime - (70 - i) * 900_000,
      open: 4000,
      high: 4002,
      low: 3998,
      close: 4000,
      volume: 100
    }));

    const layers = sixLayers(flatCandles, null, schedule, 40, null, undefined, "XAUUSD");
    const l6 = layers.find(l => l.id === "L6");
    assert.ok(l6, "Слой L6 присутствует");
    assert.equal(l6!.bias, "NEUTRAL", "L6 всегда имеет bias === NEUTRAL и не голосует за направление");

    const neutralUfe = computeUnifiedForecast({
      candles: flatCandles,
      schedule,
      symbol: "XAUUSD",
      timeframe: "15m",
      currentPrice: 4000,
      gexReport: null,
      adr: { available: true, adr14: 20, todayRange: 5, usedPct: 25 },
      now: baseTime,
      skipStateTracking: true,
      cacheScope: "s3_neutral"
    });
    assert.equal(neutralUfe.direction, "NONE", "На нейтральном рынке без перевеса направление должно быть NONE");
    assert.equal(neutralUfe.permission.state, "CONDITIONAL", "Без направления UFE переходит в CONDITIONAL");
    assert.equal(typeof neutralUfe.scoreLong, "number", "UFE экспортирует scoreLong");
    assert.equal(typeof neutralUfe.scoreShort, "number", "UFE экспортирует scoreShort");
    assert.equal(typeof neutralUfe.scoreNet, "number", "UFE экспортирует scoreNet");
    assert.ok(
      Math.abs((neutralUfe.scoreNet ?? 0) - Math.abs((neutralUfe.scoreLong ?? 0) - (neutralUfe.scoreShort ?? 0))) < 1e-4,
      "scoreNet == |scoreLong - scoreShort|"
    );
    console.log("✅ [PASS] Этап 3.1-3.2a: L6 NEUTRAL, нейтральный рынок -> direction=NONE, scoreLong/Short/Net корректны");
  }

  // -------------------------------------------------------------------------
  // П.1 Критерий случайного блуждания без дрейфа (>= 500 построенных сетапов, LONG 45-55%)
  // -------------------------------------------------------------------------
  {
    let longCount = 0;
    let shortCount = 0;
    const windowSize = 200;
    const step = 1;

    for (let seed = 1; seed <= 50; seed++) {
      const stream = generateSyntheticCandles({
        seed,
        count: 1400,
        startPrice: 4000,
        startTimeMs: baseTime,
        intervalMs: 900_000,
        drift: 0,
        volatility: 0.0028,
        baseVolume: 1200
      });

      for (let end = windowSize; end <= stream.length; end += step) {
        const win = stream.slice(end - windowSize, end);
        const nowMs = win[win.length - 1].time;
        const winSched = getSessionSchedule(new Date(nowMs));
        const last25 = win.slice(-25);
        const hi25 = Math.max(...last25.map(x => x.high));
        const lo25 = Math.min(...last25.map(x => x.low));
        const mid25 = (hi25 + lo25) / 2;
        const halfSpan = (hi25 - lo25) / 2;
        const offset = Math.max(4, 0.65 * halfSpan);
        const symGex = {
          spotPrice: win[win.length - 1].close,
          putWall: Number((mid25 - offset).toFixed(2)),
          callWall: Number((mid25 + offset).toFixed(2)),
          gammaFlip: mid25,
          regime: "+GAMMA"
        };
        const res = computeUnifiedForecast({
          candles: win,
          schedule: winSched,
          symbol: "XAUUSD",
          timeframe: "15m",
          currentPrice: win[win.length - 1].close,
          gexReport: symGex,
          adr: { available: true, adr14: 60, todayRange: 20, usedPct: 33.3 },
          now: nowMs,
          economicEvents: [],
          skipStateTracking: true,
          lastBarClosed: true,
          cacheScope: `s3_rw_${seed}_${end}`
        });
        if (res.direction === "LONG" && (res.permission.state === "TRADEABLE" || res.permission.state === "CONDITIONAL")) {
          longCount++;
        } else if (res.direction === "SHORT" && (res.permission.state === "TRADEABLE" || res.permission.state === "CONDITIONAL")) {
          shortCount++;
        }
      }
    }

    const totalDirectional = longCount + shortCount;
    assert.ok(totalDirectional >= 500, `На случайном блуждании должно построиться >= 500 направленных сетапов (получено ${totalDirectional})`);
    const longShare = (longCount / totalDirectional) * 100;
    assert.ok(
      longShare >= 45 && longShare <= 55,
      `Доля LONG на случайном блуждании без дрейфа должна быть в [45%, 55%] (получено ${longShare.toFixed(2)}%, LONG=${longCount}, SHORT=${shortCount})`
    );
    console.log(`✅ [PASS] Этап 3.1b: Случайное блуждание без дрейфа: ${totalDirectional} сетапов, LONG=${longShare.toFixed(2)}%`);
  }

  // -------------------------------------------------------------------------
  // П.3 + П.4: Пулы ликвидности (свежесть свипа, unbroken EQH, лимит 12, единый модуль)
  // -------------------------------------------------------------------------
  {
    const candles = generateSyntheticCandles({
      seed: 7,
      count: 220,
      startPrice: 4000,
      startTimeMs: baseTime - 220 * 900_000,
      intervalMs: 900_000,
      volatility: 0.001
    });

    // Создадим старый EQH (bars 10 & 25 -> age > 150) — должен отфильтроваться maxAgeBars
    candles[10].high = 4080;
    candles[25].high = 4080.1;

    // Создадим сломанный между свингами EQH (bars 120 & 140 на 4030, но бар 130 пробил до 4045)
    candles[120].high = 4030;
    candles[130].high = 4045;
    candles[140].high = 4030.1;

    // Создадим свежий несломанный EQL (bars 190 & 205 на 3970) и свип 5 баров назад (бар 214)
    for (let k = 185; k <= 218; k++) {
      candles[k].low = Math.max(candles[k].low, 3975);
    }
    candles[190].low = 3970.0;
    candles[190].high = 3978;
    candles[205].low = 3970.1;
    candles[205].high = 3978;
    candles[214].low = 3967.0;
    candles[214].close = 3976.0;

    const pools = detectLiquidityPools(candles, 0.0008, "XAUUSD");
    assert.ok(pools.length <= MARKET_STRUCTURE_CONFIG.maxPoolsOutput, `Число пулов <= ${MARKET_STRUCTURE_CONFIG.maxPoolsOutput} (получено ${pools.length})`);
    assert.ok(!pools.some(p => p.id === "EQH_10_25"), "Устаревший EQH (> 150 баров) отфильтрован");
    assert.ok(!pools.some(p => p.id === "EQH_120_140"), "Сломанный между свингами EQH отфильтрован");
    const freshEql = pools.find(p => p.type === "EQL" && p.swept && p.sweepFresh);
    assert.ok(freshEql, "Свежий несломанный EQL свип корректно обнаружен");
    console.log(`✅ [PASS] Этап 3.3-3.4: Пулы (age<=150, unbroken EQH, sweepFresh<=20, cap=${MARKET_STRUCTURE_CONFIG.maxPoolsOutput})`);
  }

  // -------------------------------------------------------------------------
  // П.5 + П.6 + П.7: VP без volume=0 и треугольное распределение; L4 z-score; L5 computeStructureSwings
  // -------------------------------------------------------------------------
  {
    const zeroVol = Array.from({ length: 60 }, (_, i) => ({
      time: baseTime + i * 900_000,
      open: 4000,
      high: 4005,
      low: 3995,
      close: 4002,
      volume: 0
    }));
    const vpZero = computeVolumeProfile(zeroVol);
    assert.equal(vpZero, null, "При всех барах с volume=0 профиль равен null (1 не подставляется)");

    const mixedVol = zeroVol.map((c, idx) => ({ ...c, volume: idx % 2 === 0 ? 0 : 100 }));
    const vpMixed = computeVolumeProfile(mixedVol);
    assert.ok(vpMixed !== null && vpMixed.totalVolume === 3000, `Нулевые бары пропущены без подстановки 1 (totalVolume=${vpMixed?.totalVolume})`);
    assert.ok(vpMixed?.timeCoverage?.barsCount === 60, "VP документирует покрытие по барам и времени");

    // Плоский рынок -> L4 (stdVol=0 -> NEUTRAL) и L5 (SIDEWAYS -> INACTIVE)
    const flatLayers = sixLayers(zeroVol, null, schedule, 40, null, undefined, "XAUUSD");
    const l4Zero = flatLayers.find(l => l.id === "L4")!;
    const l5Flat = flatLayers.find(l => l.id === "L5")!;
    assert.equal(l4Zero.active, false, "L4 неактивен при нулевой дисперсии объёма");
    assert.equal(l5Flat.active, false, "L5 неактивен при отсутствии свингов (флэт)");

    // Восходящая структура с колебаниями -> computeStructureSwings дает BULLISH -> L5 активен
    const upCandles = Array.from({ length: 80 }, (_, i) => {
      const base = 3900 + i * 1.8 + Math.sin(i * 0.65) * 14;
      return {
        time: baseTime + i * 900_000,
        open: Number((base - 1.5).toFixed(2)),
        high: Number((base + 4.0).toFixed(2)),
        low: Number((base - 4.0).toFixed(2)),
        close: Number((base + 1.5).toFixed(2)),
        volume: 1000
      };
    });
    const swings = computeStructureSwings(upCandles, 4);
    assert.ok(swings !== null && swings.trend === "BULLISH", `computeStructureSwings определяет BULLISH на восходящей структуре (получено ${swings?.trend})`);
    console.log(`✅ [PASS] Этап 3.5-3.7: VP пропускает volume=0, L4 z-score при std=0 нейтрален, L5 на computeStructureSwings (trend=${swings?.trend})`);
  }

  // -------------------------------------------------------------------------
  // П.8: Нет заглядывания в будущее, lastBarClosed=false, conservative SL-first, immutability SL в CLL
  // -------------------------------------------------------------------------
  {
    const outcome = resolveBarOutcome({ high: 4050, low: 3980 }, "LONG", 3985, 4020, 4040, 4048);
    assert.equal(outcome.outcome, "LOSS_SL", "При касании SL и TP1 в одном баре консервативно выигрывает LOSS_SL");
    assert.equal(outcome.exitPrice, 3985, "Цена выхода при совпадении SL и TP равна SL");

    // Проверим lastBarClosed: добавление формирующейся живой свечи с аномальным шипом не меняет результат
    const closedBase = generateSyntheticCandles({ seed: 21, count: 65, startPrice: 4000, startTimeMs: baseTime, volatility: 0.002 });
    const liveSpike = {
      time: closedBase[closedBase.length - 1].time + 900_000,
      open: 4000,
      high: 4300,
      low: 3700,
      close: 4005,
      volume: 50000
    };
    const rClosed = computeUnifiedForecast({
      candles: closedBase,
      schedule,
      symbol: "XAUUSD",
      timeframe: "15m",
      currentPrice: closedBase[closedBase.length - 1].close,
      now: baseTime,
      lastBarClosed: true,
      skipStateTracking: true,
      cacheScope: "s3_closed_a"
    });
    const rWithForming = computeUnifiedForecast({
      candles: [...closedBase, liveSpike],
      schedule,
      symbol: "XAUUSD",
      timeframe: "15m",
      currentPrice: closedBase[closedBase.length - 1].close,
      now: baseTime,
      lastBarClosed: false,
      skipStateTracking: true,
      cacheScope: "s3_closed_b"
    });
    assert.equal(rClosed.atr, rWithForming.atr, "ATR не искажается незакрытым формирующимся баром при lastBarClosed=false");
    assert.equal(rClosed.entryMid, rWithForming.entryMid, "Уровни входа не меняются от незакрытого бара");

    // Детерминизм повторного запуска одного и того же окна (с фиксированным now)
    clearUfeAntiFlickerCache();
    const r1 = computeUnifiedForecast({
      candles: closedBase,
      schedule,
      symbol: "XAUUSD",
      timeframe: "15m",
      currentPrice: closedBase[closedBase.length - 1].close,
      now: baseTime,
      lastBarClosed: true,
      cacheScope: "s3_det"
    });
    clearUfeAntiFlickerCache();
    const r2 = computeUnifiedForecast({
      candles: closedBase,
      schedule,
      symbol: "XAUUSD",
      timeframe: "15m",
      currentPrice: closedBase[closedBase.length - 1].close,
      now: baseTime,
      lastBarClosed: true,
      cacheScope: "s3_det"
    });
    assert.deepEqual(r1.entryZone, r2.entryZone, "Детерминизм повторного запуска UFE (entryZone)");
    assert.equal(r1.sl, r2.sl, "Детерминизм повторного запуска UFE (sl)");
    assert.equal(r1.permission.score, r2.permission.score, "Детерминизм повторного запуска UFE (score)");

    // Неизменность уровней CLL при добавлении новых баров после setupBarTime (кроме прогрессии статуса)
    clearCllSetupStore("s3_persist");
    const seqCandles = generateSyntheticCandles({ seed: 44, count: 60, startPrice: 4000, startTimeMs: baseTime, volatility: 0.0015 });
    seqCandles[20].low = 3990;
    seqCandles[35].low = 3990.1;
    seqCandles[54].low = 3986;
    seqCandles[54].close = 3998;
    const gex = { spotPrice: 4000, putWall: 3996, callWall: 4060, gammaFlip: 3991, regime: "+GAMMA" };
    const sInit = computeConfluenceSetup({
      candles: seqCandles.slice(0, 56),
      gexReport: gex,
      schedule,
      currentPrice: 4000,
      cacheScope: "s3_persist"
    });
    if (sInit.status !== "NO_TRADE") {
      // На 57-м баре цена касается входа и доходит до TP1: sl в CLL НЕ должен мутировать!
      seqCandles[56].low = Math.min(sInit.entryZone[0], seqCandles[56].low);
      seqCandles[56].high = Math.max(sInit.tp1?.price || 4060, seqCandles[56].high);
      const sNext = computeConfluenceSetup({
        candles: seqCandles.slice(0, 57),
        gexReport: gex,
        schedule,
        currentPrice: seqCandles[56].close,
        cacheScope: "s3_persist"
      });
      assert.equal(sNext.entryMid, sInit.entryMid, "CLL сохраняет неизменный entryMid на новом баре");
      assert.equal(sNext.sl, sInit.sl, "CLL не мутирует исходный sl (managedSl живёт отдельно)");
      assert.equal(sNext.tp1?.price, sInit.tp1?.price, "CLL сохраняет неизменный tp1 после фиксации сетапа");
    }
    console.log("✅ [PASS] Этап 3.8: Conservative SL-before-TP, lastBarClosed, детерминизм и неизменность уровней сетапа");
  }

  // -------------------------------------------------------------------------
  // П.9: Если зажатие стопа к 1.6 ATR загоняет его внутрь защищаемого пула -> NO_TRADE
  // -------------------------------------------------------------------------
  {
    clearCllSetupStore("s3_clamp");
    // Узкий ATR (~4), неснятый пул EQL на 3992.5 (1.6*ATR ≈ 6.4 -> предел SL ≈ 3993.6 > 3992.5)
    const narrowCandles = Array.from({ length: 65 }, (_, i) => ({
      time: baseTime - (65 - i) * 900_000,
      open: 4000,
      high: 4002,
      low: 3998,
      close: 4000.5,
      volume: 500
    }));
    // EQL под ценой на 3992.5 (не снят, расстояние 7.5 > 1.6*ATR)
    narrowCandles[15].low = 3992.5;
    narrowCandles[30].low = 3992.6;
    // Absorption бар рядом с PutWall без снятия EQL
    narrowCandles[63].open = 3999;
    narrowCandles[63].high = 4002;
    narrowCandles[63].low = 3993.5;
    narrowCandles[63].close = 4001;
    narrowCandles[63].volume = 5000;
    const gex = { spotPrice: 4001, putWall: 3998, callWall: 4040, gammaFlip: 3990, regime: "+GAMMA" };
    const clampRes = computeConfluenceSetup({
      candles: narrowCandles,
      gexReport: gex,
      schedule,
      currentPrice: 4001,
      cacheScope: "s3_clamp"
    });
    if (clampRes.status === "NO_TRADE" && clampRes.expireReason?.includes("структурный стоп")) {
      assert.ok(clampRes.expireReason.includes("структурный стоп слишком далеко"), "П.9: отказ по причине структурного стопа внутри пула");
    } else {
      assert.ok(clampRes.status === "NO_TRADE" || clampRes.sl < 3992.5, `П.9: SL не зажат внутрь защищаемого EQL-пула (status=${clampRes.status}, sl=${clampRes.sl})`);
    }
    console.log("✅ [PASS] Этап 3.9: Защита от зажатия структурного стопа внутрь пула ликвидности");
  }

  // -------------------------------------------------------------------------
  // П.10 + П.11 + П.13: CONDITIONAL < 0.70 -> наблюдение; htfTrendFilter; normalizeUfeWeights
  // -------------------------------------------------------------------------
  {
    const w = normalizeUfeWeights({ L1: 0.40 });
    const sumW = Object.values(w).reduce((a, b) => a + b, 0);
    assert.ok(Math.abs(sumW - 1.0) < 1e-4, `Частичные dynamicWeights нормированы до 1.0 (sum=${sumW})`);

    const obsCandles = generateSyntheticCandles({ seed: 3, count: 80, startPrice: 4000, startTimeMs: baseTime, volatility: 0.002 });
    const htfUpCandles = generateSyntheticCandles({ seed: 9, count: 80, startPrice: 3800, startTimeMs: baseTime - 80 * 3600_000, intervalMs: 3600_000, drift: 0.004, volatility: 0.001 });
    const htfFilter = computeIndependentTrendFilter(htfUpCandles);
    assert.equal(htfFilter.direction, "LONG", "computeIndependentTrendFilter на растущем старшем ТФ определяет LONG");

    const lowCondSetup = computeUnifiedForecast({
      candles: obsCandles,
      schedule,
      symbol: "XAUUSD",
      timeframe: "15m",
      currentPrice: obsCandles[obsCandles.length - 1].close,
      gexReport: null,
      adr: { available: true, adr14: 30, todayRange: 10, usedPct: 33 },
      now: baseTime,
      skipStateTracking: true,
      cacheScope: "s3_obs"
    });
    // Принудительно проверим поведение computeDualPlan с CONDITIONAL score=0.60
    const condMock: any = {
      ...lowCondSetup,
      direction: "SHORT",
      entryMid: 4010,
      entryZone: [4008, 4012],
      sl: 4022,
      managedSl: 4022,
      riskR: 12,
      atr: 10,
      tp1: { price: 3985, tag: "[VAL]", r: 2.08 },
      tp2: null,
      tp3: null,
      permission: { ...lowCondSetup.permission, state: "CONDITIONAL", score: 0.60 }
    };
    clearDualPlanCache();
    const dpObs = computeDualPlan(
      { "15m": condMock },
      null,
      { adr: { available: true, adr14: 30, todayRange: 10, usedPct: 33 } },
      schedule,
      {
        symbol: "XAUUSD",
        workingTimeframe: "15m",
        currentPrice: 4000,
        htfTrendFilter: "SIDEWAYS",
        now: baseTime,
        skipAntiRepaint: true,
        cacheScope: "s3_obs"
      }
    );
    assert.equal(dpObs.trend.status, "WAIT", "CONDITIONAL при score < 0.70 не допускается в ТРЕНД-лестницу");
    assert.equal(dpObs.ladders.length, 0, "Лестницы не рисуются при CONDITIONAL score < 0.70");
    assert.ok(dpObs.observation && dpObs.observation.score === 0.60, "Создаётся объект observation для режима наблюдения");
    assert.ok(dpObs.counterBlockReason?.includes("WAIT") || dpObs.counter === null, "На флэтовом/WAIT рынке контртренд не открывается");

    console.log("✅ [PASS] Этап 3.10-3.13: CONDITIONAL < 0.70 -> observation, htfTrendFilter, normalizeUfeWeights OK");
  }

  console.log("🎉 ALL STAGE 3 VERIFICATION TESTS PASSED SUCCESSFULLY!");
}

registerSuite("Регрессия Этап 3: Ядро прогнозных линий, анти-уклон и без look-ahead", run);
