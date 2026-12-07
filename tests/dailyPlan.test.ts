/**
 * tests/dailyPlan.test.ts
 * Верификация Этапа 9 (Часть C):
 * 1. Расчёт ключевых уровней дня (PDH, PDL, PDC, Asia H/L, вчерашние POC/VAH/VAL, Day/Week/London/NY Open).
 * 2. Заморозка плана 2 раза в день (LONDON / NY), состояние ожидания "План дня: ждём ...", отсутствие дрейфа при смене тика.
 * 3. Сценарий 1 (Sweep + Reclaim), Сценарий 2 (Breakout + Retest), Сценарий 3 (Reaction at Prev Day POC/VAH/VAL) строго по закрытому бару.
 * 4. После триггера геометрия сценария не меняется при смене тика и на следующих барах до исхода (SL/TP).
 * 5. Честность статистики: "преимущество не подтверждено" при n < 30 или ДИ 95% пересекающем 0.
 * 6. Атомарная персистентность data/daily-plans.json.
 */

process.env.QUANTEX_UNIT_TEST = "1";

import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  clearDailyPlanStore,
  computeDailyPlan,
  computeDailyKeyLevels,
  evaluateScenariosOnClosedBars,
  determineFreezePhase
} from "../src/lib/dailyPlanEngine";
import {
  saveDailyPlansAtomic,
  loadDailyPlansFromDisk,
  initDailyPlanPersistence
} from "../server/dailyPlanPersistence";
import { computeTierStatsFromItems, IndicatorSetupItem } from "../server/indicatorStatsEngine";
import { getSessionSchedule } from "../src/lib/marketSessions";
import type { CandleLike } from "../src/lib/confluenceEngine";
import { registerSuite } from "./helpers/vitestCompat";

function buildTwoDayM15Series(): CandleLike[] {
  // День 1 (2026-11-09 00:00Z .. 21:45Z — до 17:00 NY = 22:00 UTC зимой)
  // День 2 (2026-11-09 22:00Z .. 2026-11-10 14:45Z)
  const bars: CandleLike[] = [];
  const step = 900_000;
  const startDay1 = Date.UTC(2026, 10, 9, 0, 0, 0); // 2026-11-09 00:00Z
  // День 1: 88 баров (до 21:45Z) в диапазоне ~3990..4015, макс объем около 4002
  for (let i = 0; i < 88; i++) {
    const t = startDay1 + i * step;
    const mid = 4002 + Math.sin(i * 0.22) * 8;
    bars.push({
      time: t,
      open: Number((mid - 0.8).toFixed(2)),
      high: Number((mid + 3.2).toFixed(2)),
      low: Number((mid - 3.2).toFixed(2)),
      close: Number((mid + 0.8).toFixed(2)),
      volume: Math.abs(mid - 4002) < 3 ? 2500 : 400
    });
  }
  // Явно фиксируем PDH = 4020.0 и PDL = 3985.0 в Дне 1
  bars[30] = { ...bars[30], high: 4020.0, close: 4012.0 };
  bars[50] = { ...bars[50], low: 3985.0, close: 3992.0 };
  bars[87] = { ...bars[87], close: 4004.5 };

  // День 2 начинается с 22:00Z 2026-11-09 (= 01:00 МСК 2026-11-10, 17:00 EST)
  const startDay2 = Date.UTC(2026, 10, 9, 22, 0, 0);
  // 40 баров Дня 2 до 07:45Z = 10:45 МСК (включая Азию 00:00–11:00 МСК) -> спокойный флэт 4000..4010
  for (let i = 0; i < 40; i++) {
    const t = startDay2 + i * step;
    const mid = 4005 + Math.sin(i * 0.35) * 3.5;
    bars.push({
      time: t,
      open: Number((mid - 0.5).toFixed(2)),
      high: Number((mid + 1.4).toFixed(2)),
      low: Number((mid - 1.4).toFixed(2)),
      close: Number((mid + 0.5).toFixed(2)),
      volume: 500
    });
  }
  return bars;
}

registerSuite("Stage 9 Part C — Frozen Daily Plan & Scenarios 1–3", () => {
  clearDailyPlanStore();

  // 1. Ключевые уровни + фаза LONDON -> пре-триггер "План дня: ждём ..." + защита от тикового дрейфа
  const baseBars = buildTwoDayM15Series();
  const londonAnchorMs = baseBars[baseBars.length - 1].time; // 10:45 МСК (до NY open)
  const schedLondon = getSessionSchedule(new Date(londonAnchorMs));
  assert.strictEqual(determineFreezePhase(londonAnchorMs, schedLondon, "XAUUSD"), "LONDON");

  const levels = computeDailyKeyLevels(baseBars, schedLondon, "XAUUSD");
  assert.strictEqual(levels.pdh, 4020.0);
  assert.strictEqual(levels.pdl, 3985.0);
  assert.strictEqual(levels.pdc, 4004.5);
  assert.ok(levels.asiaHigh !== null && levels.asiaLow !== null && levels.asiaHigh > levels.asiaLow);
  assert.ok(levels.prevDayPoc !== null && levels.prevDayVah !== null && levels.prevDayVal !== null);
  assert.ok(levels.weekOpen !== null && levels.dayOpen !== null);

  clearDailyPlanStore("dp_t1");
  const planWait1 = computeDailyPlan({
    candles: baseBars,
    symbol: "XAUUSD",
    timeframe: "15m",
    schedule: schedLondon,
    currentPrice: 4005.0,
    now: londonAnchorMs,
    lastBarClosed: true,
    cacheScope: "dp_t1",
    skipPersistence: true
  });
  assert.strictEqual(planWait1.freezePhase, "LONDON");
  assert.strictEqual(planWait1.status, "WAITING");
  assert.ok(planWait1.headline.startsWith("План дня: ждём"), `Заголовок ожидания неверный: ${planWait1.headline}`);
  assert.strictEqual(planWait1.ciEdgeConfirmed, false);
  assert.ok(planWait1.edgeNotice.includes("преимущество не подтверждено"));

  // Тик меняется (-5 / +5), закрытая свеча та же -> planId и уровни НЕ меняются
  const planWaitTickMoved = computeDailyPlan({
    candles: baseBars,
    symbol: "XAUUSD",
    timeframe: "15m",
    schedule: schedLondon,
    currentPrice: 4012.0,
    now: londonAnchorMs + 60_000,
    lastBarClosed: true,
    cacheScope: "dp_t1",
    skipPersistence: true
  });
  assert.strictEqual(planWaitTickMoved.planId, planWait1.planId);
  assert.deepStrictEqual(planWaitTickMoved.keyLevels, planWait1.keyLevels);

  // Формирующаяся свеча (lastBarClosed=false) НЕ триггерит сценарий даже с выносом PDH
  const formingSweep = [
    ...baseBars,
    {
      time: londonAnchorMs + 900_000,
      open: 4018,
      high: 4025.0,
      low: 4015,
      close: 4017.0,
      volume: 2000
    }
  ];
  const planFormingIgnored = computeDailyPlan({
    candles: formingSweep,
    symbol: "XAUUSD",
    timeframe: "15m",
    schedule: schedLondon,
    currentPrice: 4017.0,
    lastBarClosed: false,
    cacheScope: "dp_t1",
    skipPersistence: true
  });
  assert.strictEqual(planFormingIgnored.status, "WAITING", "Незакрытый бар не имеет права триггерить сценарий");

  // Переход к NY-сессии (17:30 МСК = 14:30 UTC) обновляет фазу заморозки LONDON -> NY
  const nyBarTime = Date.UTC(2026, 10, 10, 14, 30, 0); // 17:30 МСК
  const nyBars = [
    ...baseBars,
    {
      time: nyBarTime,
      open: 4005.0,
      high: 4006.0,
      low: 4004.0,
      close: 4005.2,
      volume: 600
    }
  ];
  const planNy = computeDailyPlan({
    candles: nyBars,
    symbol: "XAUUSD",
    timeframe: "15m",
    schedule: getSessionSchedule(new Date(nyBarTime)),
    currentPrice: 4005.2,
    now: nyBarTime,
    lastBarClosed: true,
    cacheScope: "dp_t1",
    skipPersistence: true
  });
  assert.strictEqual(planNy.freezePhase, "NY");
  assert.strictEqual(planNy.rebuildReason, "SESSION_ROLLOVER");

  // 2. Сценарий 1 (Sweep PDH + закрытие ниже PDH) — срабатывает по закрытию и замораживает геометрию
  clearDailyPlanStore("dp_s1");
  const preTriggerBars = buildTwoDayM15Series();
  computeDailyPlan({
    candles: preTriggerBars,
    symbol: "XAUUSD",
    timeframe: "15m",
    schedule: schedLondon,
    currentPrice: 4005.0,
    lastBarClosed: true,
    cacheScope: "dp_s1",
    enabledScenarios: ["sweep"],
    skipPersistence: true
  });
  const sweepClosedBars: CandleLike[] = [
    ...preTriggerBars,
    {
      time: preTriggerBars[preTriggerBars.length - 1].time + 900_000,
      open: 4019.6,
      high: 4021.2, // выносит PDH = 4020.0 (стоп ~1.0 ATR)
      low: 4018.5,
      close: 4018.8, // закрывается обратно ниже PDH (медвежий возврат)
      volume: 1800
    }
  ];
  const triggeredS1 = computeDailyPlan({
    candles: sweepClosedBars,
    symbol: "XAUUSD",
    timeframe: "15m",
    schedule: schedLondon,
    currentPrice: 4016.8,
    lastBarClosed: true,
    cacheScope: "dp_s1",
    enabledScenarios: ["sweep"],
    skipPersistence: true
  });
  assert.strictEqual(triggeredS1.status, "TRIGGERED");
  assert.ok(triggeredS1.activeScenario);
  assert.strictEqual(triggeredS1.activeScenario.scenarioId, "SCENARIO_1");
  assert.strictEqual(triggeredS1.activeScenario.direction, "SHORT");
  assert.ok(triggeredS1.activeScenario.sl > 4020.0);

  // Следующий бар меняет цену: вход/SL/TP1 не перерисовываются (заморожены по A1)
  const holdBar: CandleLike = {
    time: sweepClosedBars[sweepClosedBars.length - 1].time + 900_000,
    open: triggeredS1.activeScenario.entryMid,
    high: triggeredS1.activeScenario.entryMid + 1.0,
    low: triggeredS1.activeScenario.entryMid - 0.5,
    close: triggeredS1.activeScenario.entryMid - 0.3,
    volume: 600
  };
  const heldS1 = computeDailyPlan({
    candles: [...sweepClosedBars, holdBar],
    symbol: "XAUUSD",
    timeframe: "15m",
    schedule: schedLondon,
    currentPrice: holdBar.close,
    lastBarClosed: true,
    cacheScope: "dp_s1",
    enabledScenarios: ["sweep"],
    skipPersistence: true
  });
  assert.strictEqual(heldS1.activeScenario?.entryMid, triggeredS1.activeScenario.entryMid);
  assert.strictEqual(heldS1.activeScenario?.sl, triggeredS1.activeScenario.sl);
  assert.strictEqual(heldS1.activeScenario?.tp1.price, triggeredS1.activeScenario.tp1.price);

  // 3. Сценарий 2 (Breakout + Retest верхней границы Asia)
  const s2Levels = computeDailyKeyLevels(preTriggerBars, schedLondon, "XAUUSD");
  const aHi = s2Levels.asiaHigh!;
  const lastT2 = preTriggerBars[preTriggerBars.length - 1].time;
  const s2Bars: CandleLike[] = [
    ...preTriggerBars,
    { time: lastT2 + 900_000, open: aHi - 0.5, high: aHi + 4.0, low: aHi - 0.6, close: aHi + 3.5, volume: 1500 }, // пробой вверх
    { time: lastT2 + 1800_000, open: aHi + 2.5, high: aHi + 3.2, low: aHi + 0.1, close: aHi + 2.8, volume: 900 } // ретест границы сверху и закрытие бычьей свечой
  ];
  const s2Match = evaluateScenariosOnClosedBars(s2Bars, s2Levels, 4.5, ["breakout"]);
  assert.ok(s2Match && s2Match.scenarioId === "SCENARIO_2" && s2Match.direction === "LONG");

  // 4. Сценарий 3 (Отбой от вчерашней границы VAL вверх)
  const s3Levels = computeDailyKeyLevels(preTriggerBars, schedLondon, "XAUUSD");
  const val = s3Levels.prevDayVal!;
  const lastT3 = preTriggerBars[preTriggerBars.length - 1].time;
  const s3Bars: CandleLike[] = [
    ...preTriggerBars,
    { time: lastT3 + 900_000, open: val - 0.2, high: val + 3.0, low: val - 0.9, close: val + 2.5, volume: 1200 }
  ];
  const s3Match = evaluateScenariosOnClosedBars(s3Bars, s3Levels, 4.5, ["poc"]);
  assert.ok(s3Match && s3Match.scenarioId === "SCENARIO_3");

  // 5. Честность статистики: при положительном ДИ 95% > 0 -> подтверждено, при ДИ через 0 -> "преимущество не подтверждено"
  const mkItem = (idx: number, tier: IndicatorSetupItem["tier"], win: boolean): IndicatorSetupItem => ({
    id: `dp_${tier}_${idx}`,
    key: "XAUUSD_15m",
    ticker: "XAUUSD",
    timeframe: "15m",
    setupName: tier || "A",
    direction: "LONG",
    status: win ? "WIN_TP1" : "LOSS_SL",
    tier,
    entryPrice: 4000,
    tp1: 4020,
    tp2: null,
    tp3: null,
    initialSl: 3990,
    activeTrailingSl: 3990,
    trailingStageStr: "ST0",
    pnlR: win ? 2.0 : -1.0,
    probability: 65,
    createdAt: new Date(1710000000000 + idx * 60_000).toISOString(),
    createdTimestamp: 1710000000000 + idx * 60_000,
    exitTimestamp: 1710000000000 + (idx + 1) * 60_000,
    timeMsk: "12:00",
    dateMsk: "2026-01-01"
  });
  const statsItems: IndicatorSetupItem[] = [];
  for (let i = 0; i < 50; i++) statsItems.push(mkItem(i, "SCENARIO_1", i % 2 === 0)); // 0.5R среднее > 0 (ДИ > 0)
  for (let i = 0; i < 40; i++) statsItems.push(mkItem(100 + i, "SCENARIO_2", i % 3 === 0)); // убыток/ДИ <= 0
  const byTier = computeTierStatsFromItems(statsItems);

  clearDailyPlanStore("dp_ci");
  const confirmedPlan = computeDailyPlan({
    candles: sweepClosedBars,
    symbol: "XAUUSD",
    timeframe: "15m",
    schedule: schedLondon,
    currentPrice: 4018.8,
    lastBarClosed: true,
    cacheScope: "dp_ci",
    enabledScenarios: ["sweep"],
    tierStats: byTier,
    skipPersistence: true
  });
  assert.strictEqual(confirmedPlan.ciEdgeConfirmed, true);

  clearDailyPlanStore("dp_no_ci");
  const unconfirmedPlan = computeDailyPlan({
    candles: s2Bars,
    symbol: "XAUUSD",
    timeframe: "15m",
    schedule: schedLondon,
    currentPrice: aHi + 2.8,
    lastBarClosed: true,
    cacheScope: "dp_no_ci",
    enabledScenarios: ["breakout"],
    tierStats: byTier,
    skipPersistence: true
  });
  assert.strictEqual(unconfirmedPlan.ciEdgeConfirmed, false);
  assert.ok(unconfirmedPlan.edgeNotice.includes("преимущество не подтверждено"));

  // 6. Атомарная персистентность data/daily-plans.json переживает рестарт
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "quantex-dp-"));
  const tmpFile = path.join(tmpDir, "daily-plans.json");
  try {
    const nowShift = Date.now() - preTriggerBars[preTriggerBars.length - 1].time - 3600_000;
    const recentBars = preTriggerBars.map((b) => ({ ...b, time: b.time + nowShift }));
    const recentAnchor = recentBars[recentBars.length - 1].time;
    const recentSched = getSessionSchedule(new Date(recentAnchor));

    clearDailyPlanStore("api_unified");
    initDailyPlanPersistence(tmpFile, "api_unified", { enableInUnitTest: true });
    const persisted = computeDailyPlan({
      candles: recentBars,
      symbol: "XAUUSD",
      timeframe: "15m",
      schedule: recentSched,
      currentPrice: 4005.0,
      lastBarClosed: true,
      cacheScope: "api_unified"
    });
    assert.ok(fs.existsSync(tmpFile), "daily-plans.json должен создаться атомарно");
    const disk = loadDailyPlansFromDisk(tmpFile, recentAnchor);
    assert.strictEqual(disk["XAUUSD_15m"]?.planId, persisted.planId);

    saveDailyPlansAtomic({ XAUUSD_15m: persisted }, tmpFile, recentAnchor);
    clearDailyPlanStore("api_unified");
    const hydrated = initDailyPlanPersistence(tmpFile, "api_unified", { enableInUnitTest: true });
    assert.strictEqual(hydrated.loadedCount, 1);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    initDailyPlanPersistence(tmpFile, "api_unified");
    clearDailyPlanStore("api_unified");
  }
});
