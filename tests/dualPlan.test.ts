import assert from "node:assert/strict";
import {
  computeDualPlan,
  clearDualPlanCache,
  formatAdrLabel,
  stripDuplicateRFromTag,
  UnifiedForecastResult,
  UnifiedPermissionState
} from "../src/lib/unifiedForecastEngine";
import { buildPropContext, CandleLike } from "../server/propContextEngine";
import { buildSeniorPropTraderSystemInstruction, formatPropContextForPrompt } from "../server/seniorPropTraderPrompt";
import { formatPropOverlayAdrBadge } from "../src/components/PropDeskOverlay";
import { getSessionSchedule } from "../src/lib/marketSessions";
import { registerSuite } from "./helpers/vitestCompat";

function makeSetup(overrides: {
  symbol?: string;
  timeframe: string;
  direction: "LONG" | "SHORT" | "NONE";
  state?: UnifiedPermissionState;
  stage?: "ST0" | "ST1" | "TP1" | "TP2" | "TRAIL" | "EXPIRED" | "STOP";
  entryMid: number;
  entryZone?: [number, number];
  sl: number;
  managedSl?: number;
  atr?: number;
  tp1Price: number;
  tp1Tag?: string;
  tp2Price?: number | null;
  tp3Price?: number | null;
  l4DivergenceActive?: boolean;
  isScalpMode?: boolean;
  adr?: { available: boolean; adr14: number | null; todayRange: number; usedPct: number | null } | null;
  timestamp?: number;
}): UnifiedForecastResult {
  const atr = overrides.atr ?? 10;
  const riskR = Math.max(0.1, Math.abs(overrides.entryMid - overrides.sl));
  const state = overrides.state ?? "TRADEABLE";
  const stage = overrides.stage ?? (state === "IN_POSITION" ? "ST1" : "ST0");
  const isLong = overrides.direction === "LONG";
  const entryZone: [number, number] = overrides.entryZone ?? [
    Number((overrides.entryMid - 2).toFixed(2)),
    Number((overrides.entryMid + 2).toFixed(2))
  ];

  const l4Layer = {
    id: "L4" as const,
    name: "Order Flow / CVD",
    weight: 0.14,
    active: Boolean(overrides.l4DivergenceActive),
    bias: (overrides.l4DivergenceActive && overrides.direction !== "NONE" ? overrides.direction : "NEUTRAL") as "LONG" | "SHORT" | "NEUTRAL",
    zone: entryZone,
    tag: "[L4 OrderFlow]",
    rationale: overrides.l4DivergenceActive ? "Дивергенция дельты и поглощение на пуле" : "Нет дивергенции дельты"
  };

  return {
    symbol: overrides.symbol ?? "XAUUSD",
    timeframe: overrides.timeframe,
    timestamp: overrides.timestamp ?? 1_750_000_000,
    direction: overrides.direction,
    entryZone,
    entryMid: overrides.entryMid,
    sl: overrides.sl,
    managedSl: overrides.managedSl ?? overrides.sl,
    riskR,
    riskAtrRatio: Number((riskR / atr).toFixed(2)),
    atr,
    tp1: {
      price: overrides.tp1Price,
      tag: overrides.tp1Tag ?? `[Magnet] +${(Math.abs(overrides.tp1Price - overrides.entryMid) / riskR).toFixed(1)}R`,
      r: Number((Math.abs(overrides.tp1Price - overrides.entryMid) / riskR).toFixed(2))
    },
    tp2:
      overrides.tp2Price != null
        ? {
            price: overrides.tp2Price,
            tag: "[CW]",
            r: Number((Math.abs(overrides.tp2Price - overrides.entryMid) / riskR).toFixed(2))
          }
        : null,
    tp3:
      overrides.tp3Price != null
        ? {
            price: overrides.tp3Price,
            tag: "[TP3]",
            r: Number((Math.abs(overrides.tp3Price - overrides.entryMid) / riskR).toFixed(2))
          }
        : null,
    planB: {
      type: "B-FLIP",
      entry: overrides.sl,
      sl: isLong ? overrides.sl + riskR : overrides.sl - riskR,
      tp1: isLong ? overrides.sl - riskR * 1.5 : overrides.sl + riskR * 1.5,
      tp2: isLong ? overrides.sl - riskR * 2.5 : overrides.sl + riskR * 2.5,
      condition: "Plan B reversal",
      isActive: false
    },
    permission: {
      state,
      reasons: [],
      primaryReason: state === "TRADEABLE" ? "HTF Confluence Ready" : state,
      unblockTrigger: "",
      score: 0.85,
      activeLayers: overrides.l4DivergenceActive ? [l4Layer] : [],
      allLayers: [l4Layer],
      arbiterNote: "OK"
    },
    stateProgression: {
      stage,
      barsSinceEntry: 1
    },
    isScalpMode: Boolean(overrides.isScalpMode),
    cllSetup: null,
    legacyWave: null,
    poolsChips: [
      { id: "p1", type: "PDH", price: 3060, volume: 1000, distancePts: 20, label: "PDH 3060" },
      { id: "p2", type: "PDL", price: 2980, volume: 1200, distancePts: 20, label: "PDL 2980" },
      { id: "p3", type: "POC", price: 3020, volume: 1500, distancePts: 15, label: "POC 3020" },
      { id: "p4", type: "VAH", price: 3045, volume: 900, distancePts: 12, label: "VAH 3045" },
      { id: "p5", type: "VAL", price: 2990, volume: 800, distancePts: 10, label: "VAL 2990" }
    ],
    adr: overrides.adr ?? null,
    invariantValid: true
  };
}

const baseGexPos = {
  symbol: "XAUUSD",
  spotPrice: 2982,
  netGexRegime: "POSITIVE_GAMMA",
  netGexTotal: 1_500_000,
  putWall: 2980,
  callWall: 3080,
  maxPain: 3035,
  gammaFlip: 3025
};

const basePropContext = {
  symbol: "XAUUSD",
  timeframe: "15m",
  candleCount: 120,
  degraded: false,
  adr: {
    available: true,
    adr14: 45,
    todayRange: 22.5,
    usedPct: 50
  },
  volumeProfile: {
    poc: 3025,
    vah: 3045,
    val: 2983
  },
  sessionLevels: {
    pdh: 3055,
    pdl: 2979,
    asia: { high: 3010, low: 2985 },
    london: { high: 3020, low: 2981 },
    ny: { high: 3025, low: 2982 },
    currentDayHigh: 3025,
    currentDayLow: 2978
  },
  liquidityPools: [
    { type: "EQL", price: 2979, strength: 1000, swept: false },
    { type: "EQH", price: 3058, strength: 1000, swept: false }
  ],
  orderFlow: {
    deltaDivergence: "BULLISH" as const,
    absorption: { side: "BUY" as const, level: 2980, strength: 88 }
  }
};

const activeSchedule = {
  ...getSessionSchedule(new Date("2026-06-15T14:00:00Z")),
  isWeekend: false
};

registerSuite("Dual-Plan Protocol: TREND + COUNTER", () => {
// ---------------------------------------------------------------------------
// 1. Counter-LONG у PW + L4 дивергенция в +GEX -> разрешён, TP2=cap, size=0.5
// ---------------------------------------------------------------------------
clearDualPlanCache();
{
  const htfShort = makeSetup({
    timeframe: "4h",
    direction: "SHORT",
    state: "TRADEABLE",
    entryMid: 3050,
    entryZone: [3046, 3054],
    sl: 3065,
    atr: 12,
    tp1Price: 3020,
    tp2Price: 2990,
    tp3Price: 2960
  });
  const ltfLong = makeSetup({
    timeframe: "15m",
    direction: "LONG",
    state: "CONDITIONAL",
    entryMid: 2982,
    entryZone: [2980, 2984],
    sl: 2972, // riskR = 10
    atr: 8,
    tp1Price: 3005, // >= 1.5R (15 pts = 2997)
    tp2Price: 3025,
    l4DivergenceActive: true
  });

  const res = computeDualPlan(
    { "4h": htfShort, "15m": ltfLong },
    baseGexPos,
    basePropContext,
    activeSchedule,
    { symbol: "XAUUSD", workingTimeframe: "15m", currentPrice: 2982, anchorBarTime: 1_750_000_000, now: Date.parse("2026-06-15T14:00:00Z") }
  );

  assert.equal(res.trend.role, "TREND");
  assert.equal(res.trend.status, "TRADEABLE");
  assert.equal(res.trend.style, "solid_amber");
  assert.ok(res.counter, "Counter-LONG near PW + L4 + +GEX must be permitted");
  assert.equal(res.counter!.size, 0.5);
  assert.equal(res.counter!.style, "dashed_cyan");
  assert.ok(res.counter!.badge.includes("КОНТРТРЕНД ½"));
  assert.ok(res.counter!.tp1.r >= 1.5, `Counter TP1 must be >= 1.5R, got ${res.counter!.tp1.r}`);
  assert.ok(res.counter!.tp2, "Counter in +GEX must set TP2 to first master obstacle cap");
  assert.equal(res.counter!.tp2!.price, 3025);
  assert.equal(res.counter!.cap, 3025);
  assert.ok(res.banner.counterRow?.includes("ИНТРАДЕЙ-контр"));
  assert.equal(res.banner.counterBlockedBadge, null);
  assert.ok(res.banner.poolsChips.length <= 4, "Banner must render <= 4 pool chips");
  console.log("✅ 1. Counter-LONG у PW + sweep/L4 в +GEX: разрешён, TP2=cap, size=0.5");
}

// ---------------------------------------------------------------------------
// 2. Контртренд «в воздухе» (нет пула мастера рядом) -> counter = null
// ---------------------------------------------------------------------------
clearDualPlanCache();
{
  const htfShort = makeSetup({
    timeframe: "4h",
    direction: "SHORT",
    entryMid: 3080,
    entryZone: [3076, 3084],
    sl: 3095,
    atr: 12,
    tp1Price: 3035
  });
  const ltfLongMidAir = makeSetup({
    timeframe: "15m",
    direction: "LONG",
    entryMid: 3015,
    entryZone: [3013, 3017],
    sl: 3005,
    atr: 5,
    tp1Price: 3035,
    l4DivergenceActive: true
  });
  const farPoolsProp = {
    ...basePropContext,
    volumeProfile: { poc: 3020, vah: 3070, val: 2920 },
    sessionLevels: { pdh: 3090, pdl: 2910 },
    liquidityPools: []
  };
  const farGex = { ...baseGexPos, spotPrice: 3015, putWall: 2900, callWall: 3120 };

  const res = computeDualPlan(
    { "4h": htfShort, "15m": ltfLongMidAir },
    farGex,
    farPoolsProp,
    activeSchedule,
    { symbol: "XAUUSD", workingTimeframe: "15m", currentPrice: 3015, anchorBarTime: 1_750_000_900, now: Date.parse("2026-06-15T14:00:00Z") }
  );

  assert.equal(res.counter, null);
  assert.ok(res.counterBlockReason?.includes("нет пула мастера"));
  assert.ok(res.banner.counterBlockedBadge?.includes("контртренд запрещён"));
  console.log("✅ 2. Контртренд «в воздухе» без пула мастера: заблокирован");
}

// ---------------------------------------------------------------------------
// 3. -GEX без L4 -> counter = null; -GEX с активным L4 -> counter SCALP
// ---------------------------------------------------------------------------
clearDualPlanCache();
{
  const htfShort = makeSetup({
    timeframe: "4h",
    direction: "SHORT",
    entryMid: 3055,
    entryZone: [3050, 3060],
    sl: 3070,
    atr: 12,
    tp1Price: 3020
  });
  const ltfLongNoL4 = makeSetup({
    timeframe: "15m",
    direction: "LONG",
    entryMid: 2982,
    sl: 2972,
    atr: 8,
    tp1Price: 3005,
    l4DivergenceActive: false
  });
  const gexNeg = { ...baseGexPos, netGexRegime: "NEGATIVE_GAMMA", netGexTotal: -900_000 };
  const propNoL4 = { ...basePropContext, orderFlow: { deltaDivergence: "NONE" as const, absorption: null } };

  const resNoL4 = computeDualPlan(
    { "4h": htfShort, "15m": ltfLongNoL4 },
    gexNeg,
    propNoL4,
    activeSchedule,
    { symbol: "XAUUSD", workingTimeframe: "15m", currentPrice: 2982, skipAntiRepaint: true, now: Date.parse("2026-06-15T14:00:00Z") }
  );
  assert.equal(resNoL4.counter, null);
  assert.ok(resNoL4.counterBlockReason?.includes("L4"));

  const ltfLongWithL4 = makeSetup({
    timeframe: "15m",
    direction: "LONG",
    entryMid: 2982,
    sl: 2972,
    atr: 8,
    tp1Price: 3005,
    l4DivergenceActive: true
  });
  const resWithL4 = computeDualPlan(
    { "4h": htfShort, "15m": ltfLongWithL4 },
    gexNeg,
    basePropContext,
    activeSchedule,
    { symbol: "XAUUSD", workingTimeframe: "15m", currentPrice: 2982, skipAntiRepaint: true, now: Date.parse("2026-06-15T14:00:00Z") }
  );
  assert.ok(resWithL4.counter, "-GEX with L4 divergence must permit SCALP counter");
  assert.equal(resWithL4.counter!.status, "SCALP");
  assert.equal(resWithL4.counter!.isScalpMode, true);
  assert.equal(resWithL4.counter!.size, 0.5);
  assert.equal(resWithL4.counter!.tp2, null, "SCALP counter omits TP2");
  console.log("✅ 3. -GEX без L4 -> запрещён; -GEX с L4 -> разрешён SCALP ½");
}

// ---------------------------------------------------------------------------
// 4. Kill-switch: вход ТРЕНД сработал (IN_POSITION), BOS мастера, или цена в зоне ТРЕНД -> counter = null
// ---------------------------------------------------------------------------
clearDualPlanCache();
{
  const htfInPos = makeSetup({
    timeframe: "4h",
    direction: "SHORT",
    state: "IN_POSITION",
    stage: "ST1",
    entryMid: 3050,
    entryZone: [3046, 3054],
    sl: 3065,
    atr: 12,
    tp1Price: 3020
  });
  const ltfLong = makeSetup({
    timeframe: "15m",
    direction: "LONG",
    entryMid: 2982,
    sl: 2972,
    atr: 8,
    tp1Price: 3005,
    l4DivergenceActive: true
  });

  const resInPos = computeDualPlan(
    { "4h": htfInPos, "15m": ltfLong },
    baseGexPos,
    basePropContext,
    activeSchedule,
    { symbol: "XAUUSD", workingTimeframe: "15m", currentPrice: 2982, skipAntiRepaint: true, now: Date.parse("2026-06-15T14:00:00Z") }
  );
  assert.equal(resInPos.counter, null);
  assert.ok(resInPos.counterBlockReason?.startsWith("kill-switch"));

  const htfTradeable = makeSetup({
    timeframe: "4h",
    direction: "SHORT",
    state: "TRADEABLE",
    entryMid: 3050,
    entryZone: [3046, 3054],
    sl: 3065,
    atr: 12,
    tp1Price: 3020
  });
  const resBos = computeDualPlan(
    { "4h": htfTradeable, "15m": ltfLong },
    baseGexPos,
    basePropContext,
    activeSchedule,
    { symbol: "XAUUSD", workingTimeframe: "15m", currentPrice: 2982, masterBosDirection: "SHORT", skipAntiRepaint: true, now: Date.parse("2026-06-15T14:00:00Z") }
  );
  assert.equal(resBos.counter, null);
  assert.ok(resBos.counterBlockReason?.includes("kill-switch: BOS мастера"));

  const resInZone = computeDualPlan(
    { "4h": htfTradeable, "15m": ltfLong },
    baseGexPos,
    basePropContext,
    activeSchedule,
    { symbol: "XAUUSD", workingTimeframe: "15m", currentPrice: 3050, skipAntiRepaint: true, now: Date.parse("2026-06-15T14:00:00Z") }
  );
  assert.equal(resInZone.counter, null);
  assert.ok(resInZone.counterBlockReason?.includes("kill-switch: цена в зоне входа ТРЕНД"));
  console.log("✅ 4. Kill-switch (IN_POSITION / BOS / вход в зону ТРЕНД): мгновенно убивает контртренд");
}

// ---------------------------------------------------------------------------
// 5. До препятствия мастера cap < 1.5R -> counter = null
// ---------------------------------------------------------------------------
clearDualPlanCache();
{
  const htfShort = makeSetup({
    timeframe: "4h",
    direction: "SHORT",
    entryMid: 3050,
    entryZone: [3046, 3054],
    sl: 3065,
    atr: 12,
    tp1Price: 3020
  });
  const ltfLongTightCap = makeSetup({
    timeframe: "15m",
    direction: "LONG",
    entryMid: 2982,
    sl: 2962, // riskR = 20 -> 1.5R = +30 (3012)
    atr: 8,
    tp1Price: 3015,
    l4DivergenceActive: true
  });
  // Ближайшее препятствие Flip = 3000 -> расстояние (3000 - 2982) / 20 = 0.90R < 1.5R
  const gexTightCap = { ...baseGexPos, gammaFlip: 3000, maxPain: 3002 };

  const res = computeDualPlan(
    { "4h": htfShort, "15m": ltfLongTightCap },
    gexTightCap,
    basePropContext,
    activeSchedule,
    { symbol: "XAUUSD", workingTimeframe: "15m", currentPrice: 2982, skipAntiRepaint: true, now: Date.parse("2026-06-15T14:00:00Z") }
  );
  assert.equal(res.counter, null);
  assert.ok(res.counterBlockReason?.includes("< 1.5R"));
  console.log("✅ 5. До препятствия мастера cap < 1.5R -> counter = null");
}

// ---------------------------------------------------------------------------
// 6 & 7. Макс 2 лестницы, bright vs ghost, EXPIRED и STOP никогда не рисуются
// ---------------------------------------------------------------------------
clearDualPlanCache();
{
  const htfExpired = makeSetup({
    timeframe: "1d",
    direction: "LONG",
    state: "EXPIRED",
    stage: "EXPIRED",
    entryMid: 2950,
    sl: 2930,
    tp1Price: 3000
  });
  const htfStopped = makeSetup({
    timeframe: "4h",
    direction: "SHORT",
    state: "TRADEABLE",
    stage: "STOP",
    entryMid: 3050,
    sl: 3065,
    tp1Price: 3010
  });
  const htfValid = makeSetup({
    timeframe: "1h",
    direction: "SHORT",
    state: "TRADEABLE",
    entryMid: 3050,
    entryZone: [3046, 3054],
    sl: 3065,
    atr: 10,
    tp1Price: 3020
  });
  const ltfLong = makeSetup({
    timeframe: "15m",
    direction: "LONG",
    state: "CONDITIONAL",
    entryMid: 2982,
    entryZone: [2980, 2984],
    sl: 2972,
    atr: 8,
    tp1Price: 3005,
    l4DivergenceActive: true
  });

  const res = computeDualPlan(
    { "1d": htfExpired, "4h": htfStopped, "1h": htfValid, "15m": ltfLong },
    baseGexPos,
    basePropContext,
    activeSchedule,
    { symbol: "XAUUSD", workingTimeframe: "15m", currentPrice: 2983, skipAntiRepaint: true, now: Date.parse("2026-06-15T14:00:00Z") }
  );

  assert.equal(res.trend.timeframe, "1h", "EXPIRED 1D & STOP 4H must be skipped");
  assert.ok(res.ladders.length <= 2 && res.ladders.length === 2);
  assert.ok(res.ladders.every(l => l.permissionState !== "EXPIRED"));
  // Spot = 2983: ближе к COUNTER entry (2982, ~0.12 ATR) чем к TREND entry (3050, ~6.7 ATR)
  const counterLad = res.ladders.find(l => l.role === "COUNTER")!;
  const trendLad = res.ladders.find(l => l.role === "TREND")!;
  assert.equal(counterLad.visibility, "bright");
  assert.equal(trendLad.visibility, "ghost");

  // Если оба WAIT/EXPIRED -> ladders = []
  const resOnlyExpired = computeDualPlan(
    { "1d": htfExpired, "4h": htfStopped },
    baseGexPos,
    basePropContext,
    activeSchedule,
    { symbol: "XAUUSD", workingTimeframe: "15m", currentPrice: 2983, skipAntiRepaint: true, now: Date.parse("2026-06-15T14:00:00Z") }
  );
  assert.equal(resOnlyExpired.trend.status, "WAIT");
  assert.equal(resOnlyExpired.ladders.length, 0);
  console.log("✅ 6 & 7. Макс 2 лестницы (bright/ghost), EXPIRED и STOP исключены");
}

// ---------------------------------------------------------------------------
// 8. Anti-repaint: тики внутри одного бара не двигают геометрию; срабатывание SL / новой свечи обновляет
// ---------------------------------------------------------------------------
clearDualPlanCache();
{
  const bar1Time = 1_750_000_000;
  const htf1 = makeSetup({
    timeframe: "4h",
    direction: "SHORT",
    entryMid: 3050,
    entryZone: [3046, 3054],
    sl: 3065,
    atr: 12,
    tp1Price: 3020
  });
  const ltf1 = makeSetup({
    timeframe: "15m",
    direction: "LONG",
    entryMid: 2982,
    sl: 2972,
    atr: 8,
    tp1Price: 3005,
    l4DivergenceActive: true
  });

  const snap1 = computeDualPlan(
    { "4h": htf1, "15m": ltf1 },
    baseGexPos,
    basePropContext,
    activeSchedule,
    { symbol: "XAUUSD", workingTimeframe: "15m", currentPrice: 2982, anchorBarTime: bar1Time, now: Date.parse("2026-06-15T14:00:00Z") }
  );

  // Внутри этого же бара приходят новые числа уровней, но бар ещё не закрылся
  const htfIntrabarDrift = makeSetup({
    timeframe: "4h",
    direction: "SHORT",
    entryMid: 3042,
    entryZone: [3038, 3045],
    sl: 3060,
    atr: 12,
    tp1Price: 3010
  });
  const snap2 = computeDualPlan(
    { "4h": htfIntrabarDrift, "15m": ltf1 },
    baseGexPos,
    basePropContext,
    activeSchedule,
    { symbol: "XAUUSD", workingTimeframe: "15m", currentPrice: 2986, anchorBarTime: bar1Time, now: Date.parse("2026-06-15T14:00:10Z") }
  );

  assert.equal(snap2.trend.status, "TRADEABLE");
  assert.equal((snap2.trend as any).entryMid, (snap1.trend as any).entryMid, "Intrabar tick must NOT repaint trend entryMid");
  assert.equal((snap2.trend as any).tp1.price, (snap1.trend as any).tp1.price, "Intrabar tick must NOT repaint trend TP1");

  // Закрытие нового бара с изменением направления снимает замок
  const htfBarClosedNewDir = makeSetup({
    timeframe: "4h",
    direction: "LONG",
    entryMid: 2990,
    sl: 2960,
    atr: 12,
    tp1Price: 3030
  });
  const snap3 = computeDualPlan(
    { "4h": htfBarClosedNewDir, "15m": ltf1 },
    baseGexPos,
    basePropContext,
    activeSchedule,
    { symbol: "XAUUSD", workingTimeframe: "15m", currentPrice: 2995, anchorBarTime: bar1Time + 900, now: Date.parse("2026-06-15T14:15:00Z") }
  );
  assert.equal(snap3.trend.direction, "LONG", "Closed new bar + structural change must revise plan");

  // При пробое SL внутри того же бара замок пересматривается сразу
  const htfRevisedAfterSl = makeSetup({
    timeframe: "4h",
    direction: "SHORT",
    entryMid: 3060,
    sl: 3080,
    atr: 12,
    tp1Price: 3015
  });
  const snapSlBreak = computeDualPlan(
    { "4h": htfRevisedAfterSl, "15m": ltf1 },
    baseGexPos,
    basePropContext,
    activeSchedule,
    { symbol: "XAUUSD", workingTimeframe: "15m", currentPrice: 2955, anchorBarTime: bar1Time + 900, now: Date.parse("2026-06-15T14:16:00Z") }
  );
  assert.equal(snapSlBreak.trend.direction, "SHORT", "SL hit (<2960) must unlock geometry even on same anchorBarTime");
  console.log("✅ 8. Anti-repaint: геометрия заморожена внутри бара, обновляется только при закрытии бара/SL/kill-switch");
}

// ---------------------------------------------------------------------------
// 9. Честный ADR (<10 дней -> "ADR н/д", нет "null%") + 1 R-лейбл в тегах
// ---------------------------------------------------------------------------
{
  const fewCandles: CandleLike[] = [];
  const start = 1_750_000_000;
  for (let i = 0; i < 65; i++) {
    // 65 часовых свечей = < 3 полных дней МСК
    const c = 3000 + Math.sin(i / 4) * 5;
    fewCandles.push({
      time: start + i * 3600,
      open: c - 1,
      high: c + 3,
      low: c - 3,
      close: c,
      volume: 500
    });
  }
  const propFew = buildPropContext(fewCandles, 3600, new Date(start * 1000), "XAUUSD", "1h");
  assert.ok(propFew.adr, "propContext.adr must be populated");
  assert.equal(propFew.adr!.available, false);
  assert.equal(propFew.adr!.adr14, null);
  assert.equal(propFew.adr!.usedPct, null);
  assert.equal(formatAdrLabel(propFew.adr), "ADR н/д");

  const badge = formatPropOverlayAdrBadge(propFew.adr);
  assert.ok(!badge.txt.includes("null%"), "Overlay badge must NEVER contain 'null%'");
  assert.equal(badge.txt, "ADR н/д");

  const promptText = formatPropContextForPrompt(propFew);
  assert.ok(!promptText.includes("null%"), "PropContext prompt must NEVER contain 'null%'");
  assert.ok(promptText.includes("ADR н/д"));

  const sysPrompt = buildSeniorPropTraderSystemInstruction({
    ticker: "XAUUSD",
    schedule: activeSchedule,
    propContext: propFew,
    isShortMode: true
  });
  assert.ok(!sysPrompt.includes("null%"), "System instruction must NEVER contain 'null%'");
  assert.ok(sysPrompt.includes("ADR н/д"));

  // Проверка дедупликации R-лейбла
  assert.equal(stripDuplicateRFromTag("[Magnet] +2.1R"), "[Magnet]");
  assert.equal(stripDuplicateRFromTag("[CW +3.5R]"), "[CW]");

  console.log("✅ 9. Честный ADR ('ADR н/д', 0 упоминаний 'null%') и единственный R-лейбл подтверждены");
}

console.log("\n🎉 ALL 9 DUAL-PLAN VERIFICATION SCENARIOS PASSED");
});
