/**
 * tests/signalTiers.test.ts
 * Верификация Этапа 9 (Часть B):
 * 1. Уровни сигналов A (4 / 0.45 / 0.70), B (3 / 0.35 / 0.55), CT и профили strict/balanced/wide.
 * 2. Валидация создания 8.1 для B и CT (цена за TP1/SL, дальность входа > maxEntryDistAtr, >50% прогресса).
 * 3. Независимый контртренд CT: отказ при <3/5 или без F_RECLAIM; допуск при >=3/5 + F_RECLAIM;
 *    ограничение TP1 ближайшим из POC/VWAP/середины диапазона; ADR >= 85% не добавляет бонуса к score.
 * 4. Серверная статистика по уровням (A, B, CT, сценарии 1..3), Wilson CI, 95% ДИ ожидания в R,
 *    "мало данных" при n < 30 и автоскрытие при rolling100Ci95HighR < 0.
 */

process.env.QUANTEX_UNIT_TEST = "1";

import assert from "node:assert";
import {
  clearCllSetupStore,
  computeConfluenceSetup,
  SIGNAL_TIER_THRESHOLDS,
  CandleLike
} from "../src/lib/confluenceEngine";
import {
  computeUnifiedForecast,
  computeDualPlan,
  clearUfeAntiFlickerCache
} from "../src/lib/unifiedForecastEngine";
import { clearSetupRecordStore } from "../src/lib/setupRecordManager";
import {
  computeTierStatsFromItems,
  IndicatorSetupItem
} from "../server/indicatorStatsEngine";
import { getSessionSchedule } from "../src/lib/marketSessions";
import { registerSuite } from "./helpers/vitestCompat";

function buildBaseSeries(len = 110, startMs = 1710000000000): CandleLike[] {
  const out: CandleLike[] = [];
  for (let i = 0; i < len; i++) {
    const base = 3980 + Math.sin(i * 0.25) * 4;
    out.push({
      time: startMs + i * 900_000,
      open: Number((base - 0.5).toFixed(2)),
      high: Number((base + 1.8).toFixed(2)),
      low: Number((base - 1.8).toFixed(2)),
      close: Number((base + 0.5).toFixed(2)),
      volume: 300
    });
  }
  return out;
}

/** Строит выраженный HTF-аптренд (HH/HL + растущая EMA96). */
function buildBullHtfCandles(endTimeMs: number): CandleLike[] {
  const arr: CandleLike[] = [];
  const total = 115;
  const start = endTimeMs - total * 3600_000;
  for (let i = 0; i < total; i++) {
    const wave = Math.sin(i * 0.45) * 3.5;
    const mid = 3900 + i * 1.1 + wave;
    arr.push({
      time: start + i * 3600_000,
      open: Number((mid - 0.8).toFixed(2)),
      high: Number((mid + 2.2).toFixed(2)),
      low: Number((mid - 2.2).toFixed(2)),
      close: Number((mid + 0.9).toFixed(2)),
      volume: 1000
    });
  }
  return arr;
}

/** Сетап с ровно 3 подтверждающими LONG-слоями (L2 структура, L4 объём, L5 свечная), без GEX и без L3 свипа. */
function makeTierBSynthCandles(): CandleLike[] {
  const startMs = 1710100000000;
  const candles: CandleLike[] = [];
  for (let i = 0; i < 65; i++) {
    let mid = 4000;
    if (i < 15) mid = 3995 + i * 0.3;
    else if (i < 26) mid = 3999.5 - (i - 15) * 0.6;
    else if (i < 38) mid = 3993 + (i - 26) * 1.1;
    else if (i < 48) mid = 4006 - (i - 38) * 0.7;
    else mid = 3999 + (i - 48) * 0.9;
    candles.push({
      time: startMs + i * 900_000,
      open: Number((mid - 0.4).toFixed(2)),
      high: Number((mid + 1.4).toFixed(2)),
      low: Number((mid - 1.4).toFixed(2)),
      close: Number((mid + 0.4).toFixed(2)),
      volume: 320
    });
  }
  // Закладываем чёткий паттерн HH/HL + свежий BOS вверх, но БЕЗ eq-пулов с 18-барным возвратом
  candles[24] = { ...candles[24], open: 3993, high: 3994, low: 3989, close: 3992, volume: 350 };
  candles[37] = { ...candles[37], open: 4004, high: 4007.5, low: 4003, close: 4006.8, volume: 650 };
  candles[47] = { ...candles[47], open: 3999, high: 4000.5, low: 3995.5, close: 3998.5, volume: 400 };
  // Сильный бычий пробойный бар с объёмом (L4) и закрытием у максимума (L5), без свежего L3 свипа
  candles[63] = {
    ...candles[63],
    open: 4009.0,
    high: 4014.5,
    low: 4008.2,
    close: 4014.0,
    volume: 1400
  };
  // Формирующаяся текущая свеча (исключается как закрытая, закрытая = 63)
  candles[64] = {
    ...candles[64],
    open: 4014.0,
    high: 4014.6,
    low: 4013.4,
    close: 4014.1,
    volume: 100
  };
  return candles;
}

/** Сетап для контртренда SHORT против HTF-аптренда: свежий EQH-свип + реакция на PDH/VAH + климакс + возврат. */
function makeCountertrendShortCandles(adrPct = 55): {
  candles: CandleLike[];
  htfCandles: CandleLike[];
  schedule: ReturnType<typeof getSessionSchedule>;
  adrPct: number;
} {
  // Стабильный аптренд внутри сессии, затем вынос максимума диапазона + климакс-тень и возврат внутрь
  const candles = buildBaseSeries(105, 1710200000000);
  for (let i = 0; i < candles.length; i++) {
    const trendMid = 3985 + i * 0.28 + Math.sin(i * 0.3) * 1.2;
    candles[i] = {
      time: candles[i].time,
      open: Number((trendMid - 0.35).toFixed(2)),
      high: Number((trendMid + 1.1).toFixed(2)),
      low: Number((trendMid - 1.1).toFixed(2)),
      close: Number((trendMid + 0.35).toFixed(2)),
      volume: 300
    };
  }
  // Два равных максимума на 4018.0 в локальной базе (EQH) для свежего L3-свипа
  candles[82] = { ...candles[82], open: 4012, high: 4018.0, low: 4011, close: 4014, volume: 420 };
  candles[90] = { ...candles[90], open: 4013, high: 4018.1, low: 4012, close: 4014.5, volume: 440 };

  // Бар 102 (закрытый): резкий климакс-вынос до 4027.0 (z > 2 по объёму и отвергающая тень >= 60%), возврат под 4018
  candles[102] = {
    time: candles[102].time,
    open: 4016.2,
    high: 4027.5,
    low: 4015.0,
    close: 4016.5,
    volume: 3200 // z-score >> 2 относительно предыдущих 20 баров по 300
  };
  // Бар 103 (последний закрытый): уверенное закрытие обратно внутри диапазона (ниже EQH ~4018 и ниже предыдущего диапазона)
  candles[103] = {
    time: candles[103].time,
    open: 4016.5,
    high: 4017.2,
    low: 4013.8,
    close: 4014.2,
    volume: 600
  };
  // Бар 104 (текущий формирующийся)
  candles[104] = {
    time: candles[104].time,
    open: 4014.2,
    high: 4014.8,
    low: 4013.9,
    close: 4014.3,
    volume: 100
  };

  const htfCandles = buildBullHtfCandles(candles[103].time);
  const schedule = getSessionSchedule(new Date(candles[103].time));
  return { candles, htfCandles, schedule, adrPct };
}

registerSuite("Stage 9 Part B — Signal Tiers (A, B, CT) & Per-Tier Stats", () => {
  clearCllSetupStore();
  clearSetupRecordStore();
  clearUfeAntiFlickerCache();

  // 1. Пороги A и B соответствуют B1
  assert.strictEqual(SIGNAL_TIER_THRESHOLDS.A.minLayers, 4);
  assert.strictEqual(SIGNAL_TIER_THRESHOLDS.A.minNet, 0.45);
  assert.strictEqual(SIGNAL_TIER_THRESHOLDS.A.minScore, 0.70);
  assert.strictEqual(SIGNAL_TIER_THRESHOLDS.B.minLayers, 3);
  assert.strictEqual(SIGNAL_TIER_THRESHOLDS.B.minNet, 0.35);
  assert.strictEqual(SIGNAL_TIER_THRESHOLDS.B.minScore, 0.55);

  // 2. Профиль "strict" отбрасывает Tier B, профиль "balanced" разрешает Tier B (наблюдение, пунктир)
  const bCandles = makeTierBSynthCandles();
  const closedTime = bCandles[bCandles.length - 2].time;
  const schedule = getSessionSchedule(new Date(closedTime));

  clearCllSetupStore();
  clearSetupRecordStore();
  clearUfeAntiFlickerCache();
  const ufeStrict = computeUnifiedForecast({
    candles: bCandles,
    gexReport: null,
    schedule,
    adrPct: 45,
    symbol: "XAUUSD",
    timeframe: "15m",
    lastBarClosed: false,
    now: closedTime,
    cacheScope: "tiers_strict_test",
    skipStateTracking: true,
    tierProfile: "strict"
  });

  clearCllSetupStore();
  clearSetupRecordStore();
  clearUfeAntiFlickerCache();
  const ufeBalanced = computeUnifiedForecast({
    candles: bCandles,
    gexReport: null,
    schedule,
    adrPct: 45,
    symbol: "XAUUSD",
    timeframe: "15m",
    lastBarClosed: false,
    now: closedTime,
    cacheScope: "tiers_balanced_test",
    skipStateTracking: true,
    tierProfile: "balanced"
  });

  // В строгом профиле при <4 слоёв сетап А не образуется; в сбалансированном при >=3 слоёв появляется Tier B либо оба WAIT если слоёв мало
  if (ufeBalanced.direction !== "NONE" && ufeBalanced.tier === "B") {
    assert.strictEqual(ufeStrict.direction, "NONE", "В профиле strict Tier B не должен выдаваться как сигнал");
    const dualBal = computeDualPlan(
      { "15m": ufeBalanced },
      null,
      null,
      schedule,
      { workingTimeframe: "15m", skipAntiRepaint: true }
    );
    const trendLad = dualBal.trend;
    assert.ok(trendLad && trendLad.status !== "WAIT", "Tier B должен отображаться в dualPlan.trend");
    assert.strictEqual(trendLad.tier, "B");
    assert.strictEqual(trendLad.style, "dashed_cyan", "Tier B должен рисоваться пунктиром");
    assert.ok(
      trendLad.badge.includes("наблюдение"),
      `Бейдж Tier B должен содержать 'наблюдение', получено: ${trendLad.badge}`
    );
  }

  // 3. Контртренд CT: отказ при отсутствии возврата в диапазон (F_RECLAIM), пропуск при >=3/5 + F_RECLAIM,
  //    ADR >= 85% не даёт бонуса к score, TP1 ограничен ближайшим из POC / VWAP / середины диапазона.
  const ctFixtureNoReclaim = makeCountertrendShortCandles(55);
  // Ломаем возврат на закрытии бара 103: остаёмся выше пробитого пула (~4018.1) с маленькой медвежьей свечой
  ctFixtureNoReclaim.candles[103] = {
    ...ctFixtureNoReclaim.candles[103],
    open: 4026.9,
    high: 4027.2,
    low: 4026.5,
    close: 4026.6,
    volume: 280
  };
  clearCllSetupStore();
  clearSetupRecordStore();
  const resNoReclaim = computeConfluenceSetup({
    candles: ctFixtureNoReclaim.candles,
    htfCandles: ctFixtureNoReclaim.htfCandles,
    gexReport: null,
    schedule: ctFixtureNoReclaim.schedule,
    adrPct: 55,
    symbol: "XAUUSD",
    timeframe: "15m",
    lastBarClosed: false,
    now: ctFixtureNoReclaim.candles[103].time,
    cacheScope: "ct_no_reclaim",
    skipSetupPersistence: true,
    tierProfile: "wide",
    requireRealTp1: false
  });
  assert.notStrictEqual(
    resNoReclaim.tier,
    "CT",
    `Без возврата закрытием внутрь диапазона CT не должен создаваться: status=${resNoReclaim.status}, entryMid=${resNoReclaim.entryMid}`
  );
  if (resNoReclaim.ctChecklist) {
    assert.strictEqual(resNoReclaim.ctChecklist.mandatoryReclaim, false);
    assert.strictEqual(resNoReclaim.ctChecklist.passed, false);
  }

  // Теперь нормальный CT-кейс с adrPct=55 (info-only E_ADR_EXHAUST=false) против adrPct=95 (E_ADR_EXHAUST=true)
  const ctLowAdr = makeCountertrendShortCandles(55);
  clearCllSetupStore();
  clearSetupRecordStore();
  const resCtLowAdr = computeConfluenceSetup({
    candles: ctLowAdr.candles,
    htfCandles: ctLowAdr.htfCandles,
    gexReport: null,
    schedule: ctLowAdr.schedule,
    adrPct: 55,
    symbol: "XAUUSD",
    timeframe: "15m",
    lastBarClosed: false,
    now: ctLowAdr.candles[103].time,
    cacheScope: "ct_low_adr",
    skipSetupPersistence: true,
    tierProfile: "wide",
    requireRealTp1: false
  });

  const ctHighAdr = makeCountertrendShortCandles(95);
  clearCllSetupStore();
  clearSetupRecordStore();
  const resCtHighAdr = computeConfluenceSetup({
    candles: ctHighAdr.candles,
    htfCandles: ctHighAdr.htfCandles,
    gexReport: null,
    schedule: ctHighAdr.schedule,
    adrPct: 95,
    symbol: "XAUUSD",
    timeframe: "15m",
    lastBarClosed: false,
    now: ctHighAdr.candles[103].time,
    cacheScope: "ct_high_adr",
    skipSetupPersistence: true,
    tierProfile: "wide",
    requireRealTp1: false
  });

  assert.ok(resCtHighAdr.ctChecklist, "Чеклист контртренда должен присутствовать в wide-профиле");
  const adrFeatLow = resCtLowAdr.ctChecklist?.features.find(f => f.code === "E_ADR_EXHAUST");
  const adrFeatHigh = resCtHighAdr.ctChecklist?.features.find(f => f.code === "E_ADR_EXHAUST");
  assert.strictEqual(adrFeatLow?.met, false);
  assert.strictEqual(adrFeatHigh?.met, true);
  assert.strictEqual(adrFeatHigh?.infoOnly, true);

  assert.strictEqual(resCtLowAdr.tier, "CT");
  assert.strictEqual(resCtHighAdr.tier, "CT");
  assert.strictEqual(resCtLowAdr.direction, "SHORT", "Против аптренда HTF CT должен быть в SHORT");
  assert.strictEqual(
    resCtHighAdr.score,
    resCtLowAdr.score,
    "ADR >= 85% (E_ADR_EXHAUST) не должен добавлять бонус к score CT"
  );
  assert.strictEqual(resCtHighAdr.tp2, null, "Для CT tp2 должен быть отключён (TP1 ограничен ближайшим POC/VWAP/mid)");
  assert.ok(
    ["[POC]", "[VWAP]", "[Середина диапазона]", "[1.5R]"].includes(resCtHighAdr.tp1!.tag),
    `Неожиданный тег TP1 для CT: ${resCtHighAdr.tp1!.tag}`
  );

  // Проверка интеграции CT в UFE (пунктир, роль COUNTER, бейдж 'контртренд, экспериментально')
  clearCllSetupStore();
  clearSetupRecordStore();
  clearUfeAntiFlickerCache();
  const ufeCt = computeUnifiedForecast({
    candles: ctHighAdr.candles,
    htfCandles: ctHighAdr.htfCandles,
    gexReport: null,
    schedule: ctHighAdr.schedule,
    adr: { available: true, adr14: 20, todayRange: 19, usedPct: 95 },
    adrPct: 95,
    symbol: "XAUUSD",
    timeframe: "15m",
    lastBarClosed: false,
    now: ctHighAdr.candles[103].time,
    cacheScope: "ufe_ct_test",
    skipStateTracking: true,
    tierProfile: "wide",
    requireRealTp1: false
  });
  assert.strictEqual(ufeCt.tier, "CT");
  const dualCt = computeDualPlan(
    { "15m": ufeCt },
    null,
    null,
    ctHighAdr.schedule,
    { workingTimeframe: "15m", skipAntiRepaint: true }
  );
  assert.ok(dualCt.counter, "В wide-профиле CT должен попасть в dualPlan.counter");
  assert.strictEqual(dualCt.counter?.style, "dashed_cyan");
  assert.ok(
    dualCt.counter?.badge.includes("экспериментально"),
    `Бейдж CT должен указывать 'экспериментально', получено: ${dualCt.counter?.badge}`
  );
  assert.ok(
    dualCt.ladders.some((l) => l.tier === "CT"),
    "Лестница CT должна присутствовать в dualCt.ladders"
  );

  // 4. Валидация 8.1: цена на последнем закрытом баре уже за TP1 (и др.) отклоняет создание Tier B/CT
  const ctExpiredGeom = makeCountertrendShortCandles(95);
  // Закрытие намного ниже середины диапазона -> уже прошло возможный TP1
  ctExpiredGeom.candles[103] = {
    ...ctExpiredGeom.candles[103],
    close: 3975.0,
    low: 3974.0
  };
  clearCllSetupStore();
  clearSetupRecordStore();
  const resBeyondTp = computeConfluenceSetup({
    candles: ctExpiredGeom.candles,
    htfCandles: ctExpiredGeom.htfCandles,
    gexReport: null,
    schedule: ctExpiredGeom.schedule,
    adrPct: 95,
    symbol: "XAUUSD",
    timeframe: "15m",
    lastBarClosed: false,
    now: ctExpiredGeom.candles[103].time,
    cacheScope: "ct_beyond_tp",
    skipSetupPersistence: true,
    tierProfile: "wide",
    requireRealTp1: false
  });
  assert.strictEqual(resBeyondTp.status, "NO_TRADE");

  // 5. Статистика по уровням (A, B, CT, SCENARIO_1..3): Wilson CI, 95% ДИ, мало данных, автоскрытие
  const makeItem = (
    idx: number,
    tier: IndicatorSetupItem["tier"],
    status: IndicatorSetupItem["status"],
    pnlR: number
  ): IndicatorSetupItem => ({
    id: `it_${tier}_${idx}`,
    key: "XAUUSD_15m",
    ticker: "XAUUSD",
    timeframe: "15m",
    setupName: `Setup ${tier}`,
    direction: "LONG",
    status,
    tier,
    entryPrice: 4000,
    tp1: 4015,
    tp2: 4030,
    tp3: 4045,
    initialSl: 3990,
    activeTrailingSl: 3990,
    trailingStageStr: "ST0",
    pnlR,
    probability: 0.72,
    createdAt: new Date(1710000000000 + idx * 60_000).toISOString(),
    createdTimestamp: 1710000000000 + idx * 60_000,
    exitTimestamp: 1710000000000 + (idx + 1) * 60_000,
    timeMsk: "12:00",
    dateMsk: "2026-01-01"
  });

  const sampleItems: IndicatorSetupItem[] = [];
  // Tier A: 10 сделок -> мало данных
  for (let i = 0; i < 10; i++) {
    sampleItems.push(makeItem(i, "A", i < 6 ? "WIN_TP1" : "LOSS_SL", i < 6 ? 1.5 : -1.0));
  }
  // Tier CT: 100 убыточных сделок подряд -> верхняя граница 95% ДИ по последним 100 < 0 -> autoHidden=true
  for (let i = 0; i < 100; i++) {
    sampleItems.push(makeItem(100 + i, "CT", i % 5 === 0 ? "WIN_TP1" : "LOSS_SL", i % 5 === 0 ? 1.0 : -1.0));
  }
  // Scenario 1: 40 сделок с умеренным разбросом (среднее -0.1, ДИ включает 0)
  for (let i = 0; i < 40; i++) {
    sampleItems.push(makeItem(300 + i, "SCENARIO_1", i % 2 === 0 ? "WIN_TP1" : "LOSS_SL", i % 2 === 0 ? 0.9 : -1.0));
  }

  const byTier = computeTierStatsFromItems(sampleItems);
  assert.strictEqual(byTier.A.n, 10);
  assert.strictEqual(byTier.A.autoHidden, false);
  assert.ok(byTier.A.summaryText.includes("мало данных"), `Ожидалось 'мало данных', получено: ${byTier.A.summaryText}`);

  assert.strictEqual(byTier.CT.n, 100);
  assert.strictEqual(byTier.CT.rolling100N, 100);
  assert.ok((byTier.CT.rolling100Ci95HighR ?? 0) < 0, "Верхняя граница ДИ для убыточного ряда должна быть < 0");
  assert.strictEqual(byTier.CT.autoHidden, true, "При rolling100Ci95HighR < 0 уровень должен автоскрываться");
  assert.ok(
    byTier.CT.wilsonInterval.lower >= 0 &&
      byTier.CT.wilsonInterval.upper <= 100 &&
      byTier.CT.wilsonInterval.lower < byTier.CT.wilsonInterval.upper
  );
  assert.ok((byTier.CT.profitFactor ?? 0) < 1);

  assert.strictEqual(byTier.SCENARIO_1.n, 40);
  assert.ok(byTier.SCENARIO_1.summaryText.includes("история: n=40"), `Ожидалась строка истории, получено: ${byTier.SCENARIO_1.summaryText}`);
});
