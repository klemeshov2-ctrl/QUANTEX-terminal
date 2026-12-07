/**
 * src/lib/dailyPlanEngine.ts
 * Этап 9 (Часть C): Замороженный дневной внутридневной план и 3 сценария (1: Sweep, 2: Breakout+Retest, 3: POC/VA).
 *
 * Инварианты:
 * - Изоморфный модуль (zero node:fs / zero network calls).
 * - Ключевые уровни и кандидаты плана замораживаются 2 раза в торговый день (перед открытием Лондона и Нью-Йорка)
 *   и НЕ пересчитываются внутри фазы на каждом баре (кроме явных причин перестройки A3).
 * - Все 3 сценария срабатывают ТОЛЬКО по факту ЗАКРЫТОЙ свечи (zero look-ahead).
 * - После триггера геометрия сценария (вход / SL / TP1 / TP2 / срок) замораживается до конца исхода.
 * - До срабатывания выводится план ожидания: "План дня: ждём ...".
 * - Честность статистики: при n < 30 или пересечении 95% ДИ с нулём явно выводится "преимущество не подтверждено".
 */

import { atrWilder, RISK_LIMITS } from "./indicators";
import { computeVolumeProfile, resolveBarOutcome } from "./marketStructure";
import { getSessionSchedule, getTimeInTradingZone, SessionSchedule, toMs } from "./marketSessions";
import type { CandleLike } from "./confluenceEngine";
import type { TierStatSummary } from "./unifiedForecastEngine";

export type DailyScenarioId = "SCENARIO_1" | "SCENARIO_2" | "SCENARIO_3";
export type DailyScenarioSlug = "sweep" | "breakout" | "poc";
export type DailyFreezePhase = "LONDON" | "NY";
export type DailyPlanStatus =
  | "WAITING"
  | "TRIGGERED"
  | "IN_POSITION"
  | "TP1_HIT"
  | "TP2_HIT"
  | "STOPPED_OUT"
  | "EXPIRED"
  | "UNAVAILABLE";

export type DailyPlanRebuildReason =
  | "INITIAL"
  | "SESSION_ROLLOVER"
  | "SL_OR_STRUCTURE_BREAK"
  | "TARGET_REACHED"
  | "ATR_REGIME_SHIFT"
  | "MANUAL_RESET";

export interface DailyPlanKeyLevels {
  tradingDayKey: string;
  prevTradingDayKey: string | null;
  pdh: number | null;
  pdl: number | null;
  pdc: number | null;
  asiaHigh: number | null;
  asiaLow: number | null;
  asiaMid: number | null;
  prevDayPoc: number | null;
  prevDayVah: number | null;
  prevDayVal: number | null;
  weekOpen: number | null;
  dayOpen: number | null;
  londonOpen: number | null;
  nyOpen: number | null;
}

export interface DailyScenarioCandidateWatch {
  scenarioId: DailyScenarioId;
  slug: DailyScenarioSlug;
  title: string;
  watchText: string;
  triggerLevels: number[];
  nearestDistanceAtr: number | null;
  ciEdgeConfirmed: boolean;
  edgeNote: string;
}

export interface DailyActiveScenarioSetup {
  scenarioId: DailyScenarioId;
  slug: DailyScenarioSlug;
  title: string;
  direction: "LONG" | "SHORT";
  entryZone: [number, number];
  entryMid: number;
  sl: number;
  managedSl: number;
  tp1: { price: number; tag: string; r: number };
  tp2: { price: number; tag: string; r: number } | null;
  riskR: number;
  riskAtrRatio: number;
  triggerPriceLevel: number;
  triggerDescription: string;
  invalidationText: string;
  triggeredBarTime: number;
  expiresAtBarTime: number;
  barsHeld: number;
  entered: boolean;
  hitTp1: boolean;
  hitTp2: boolean;
  ciEdgeConfirmed: boolean;
  edgeNote: string;
}

export interface DailyPlanResult {
  planId: string;
  symbol: string;
  timeframe: string;
  tradingDayKey: string;
  freezePhase: DailyFreezePhase;
  status: DailyPlanStatus;
  frozenAtBarTime: number;
  anchorBarTime: number;
  atrAtFreeze: number;
  rebuildReason: DailyPlanRebuildReason;
  headline: string;
  summaryLine: string;
  ciEdgeConfirmed: boolean;
  edgeNotice: string;
  keyLevels: DailyPlanKeyLevels;
  candidates: DailyScenarioCandidateWatch[];
  activeScenario: DailyActiveScenarioSetup | null;
  notes: string[];
}

export interface DailyPlanConfig {
  minRiskAtr: number;
  maxRiskAtr: number;
  minTp1RatioR: number;
  sweepMinExceedAtr: number;
  sweepReclaimAtr: number;
  breakoutMinExceedAtr: number;
  retestTouchToleranceAtr: number;
  pocZoneToleranceAtr: number;
  maxEntryWaitBars: number;
  maxHoldBars: number;
  atrShiftRebuildPct: number;
  allowWeekends: boolean;
}

export const DAILY_PLAN_CONFIG: DailyPlanConfig = {
  minRiskAtr: RISK_LIMITS.minAtr,
  maxRiskAtr: RISK_LIMITS.maxAtr,
  minTp1RatioR: 1.2,
  sweepMinExceedAtr: 0.05,
  sweepReclaimAtr: 0.02,
  breakoutMinExceedAtr: 0.05,
  retestTouchToleranceAtr: 0.32,
  pocZoneToleranceAtr: 0.28,
  maxEntryWaitBars: 8,
  maxHoldBars: 32,
  atrShiftRebuildPct: 0.40,
  allowWeekends: true
};

export interface ComputeDailyPlanOptions {
  candles: CandleLike[];
  symbol?: string;
  timeframe?: string;
  schedule?: SessionSchedule | null;
  currentPrice?: number;
  now?: number;
  lastBarClosed?: boolean;
  cacheScope?: string;
  enabledScenarios?: DailyScenarioSlug[];
  tierStats?: Record<string, TierStatSummary> | null;
  skipPersistence?: boolean;
  skipStateTracking?: boolean;
  manualReset?: boolean;
  configOverrides?: Partial<DailyPlanConfig>;
}

const dailyPlanStore = new Map<string, DailyPlanResult>();
const dailyPlanResetFlagSet = new Set<string>();
let dailyPlanPersistCallback: ((map: Record<string, DailyPlanResult>) => void) | null = null;
let dailyPlanPersistEnabled = false;

export function getDailyPlanStoreKey(symbol: string, timeframe: string, cacheScope = "default"): string {
  return `${(cacheScope || "default").trim()}::${(symbol || "XAUUSD").toUpperCase()}_${(timeframe || "15m").toLowerCase()}`;
}

export function clearDailyPlanStore(cacheScope?: string): void {
  if (!cacheScope) {
    dailyPlanStore.clear();
    dailyPlanResetFlagSet.clear();
    return;
  }
  const prefix = `${cacheScope.trim()}::`;
  for (const key of Array.from(dailyPlanStore.keys())) {
    if (key.startsWith(prefix)) dailyPlanStore.delete(key);
  }
  for (const key of Array.from(dailyPlanResetFlagSet.values())) {
    if (key.startsWith(prefix)) dailyPlanResetFlagSet.delete(key);
  }
}

export function markManualDailyPlanReset(symbol: string, timeframe: string, cacheScope = "api_unified"): void {
  const key = getDailyPlanStoreKey(symbol, timeframe, cacheScope);
  dailyPlanResetFlagSet.add(key);
  dailyPlanStore.delete(key);
  emitDailyPlanPersist(cacheScope);
}

export function getDailyPlanRecord(key: string): DailyPlanResult | undefined {
  return dailyPlanStore.get(key);
}

export function setDailyPlanRecord(key: string, plan: DailyPlanResult): void {
  dailyPlanStore.set(key, plan);
}

export function registerDailyPlanPersistCallback(cb: ((map: Record<string, DailyPlanResult>) => void) | null): void {
  dailyPlanPersistCallback = cb;
}

export function setDailyPlanPersistHookEnabled(enabled: boolean): void {
  dailyPlanPersistEnabled = enabled;
}

export function exportDailyPlansByCanonicalKey(cacheScope = "api_unified"): Record<string, DailyPlanResult> {
  const prefix = `${cacheScope}::`;
  const out: Record<string, DailyPlanResult> = {};
  for (const [key, val] of dailyPlanStore.entries()) {
    if (key.startsWith(prefix)) {
      out[key.slice(prefix.length)] = val;
    }
  }
  return out;
}

export function hydrateDailyPlans(records: Record<string, DailyPlanResult>, cacheScope = "api_unified"): number {
  let count = 0;
  for (const [canonKey, plan] of Object.entries(records || {})) {
    if (!plan || !plan.planId || !plan.symbol || !plan.timeframe) continue;
    const storeKey = getDailyPlanStoreKey(plan.symbol, plan.timeframe, cacheScope);
    dailyPlanStore.set(storeKey, plan);
    void canonKey;
    count++;
  }
  return count;
}

function emitDailyPlanPersist(cacheScope: string): void {
  if (!dailyPlanPersistEnabled || !dailyPlanPersistCallback) return;
  try {
    dailyPlanPersistCallback(exportDailyPlansByCanonicalKey(cacheScope));
  } catch {}
}

function roundPrice(v: number, digits = 2): number {
  return Number(v.toFixed(digits));
}

function timeframeMs(tf: string): number {
  const m = /^(\d+)([mhd])$/i.exec((tf || "15m").trim());
  if (!m) return 15 * 60_000;
  const val = Number(m[1]);
  const unit = m[2].toLowerCase();
  if (unit === "m") return val * 60_000;
  if (unit === "h") return val * 3600_000;
  return val * 86400_000;
}

function parseHhMmMins(hhMm: string, fallback: number): number {
  const m = /^(\d{1,2}):(\d{2})/.exec(hhMm || "");
  if (!m) return fallback;
  return Number(m[1]) * 60 + Number(m[2]);
}

function getIsoWeekKey(timeMs: number): string {
  const d = new Date(timeMs);
  const utc = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  const dayNum = utc.getUTCDay() || 7;
  utc.setUTCDate(utc.getUTCDate() + 4 - dayNum);
  const yearStart = new Date(Date.UTC(utc.getUTCFullYear(), 0, 1));
  const weekNo = Math.ceil(((utc.getTime() - yearStart.getTime()) / 86400_000 + 1) / 7);
  return `${utc.getUTCFullYear()}-W${String(weekNo).padStart(2, "0")}`;
}

export function determineFreezePhase(
  barTimeMs: number,
  schedule: SessionSchedule,
  symbol: string
): DailyFreezePhase {
  const { mskMins } = getTimeInTradingZone(barTimeMs, symbol);
  const nyStart = schedule.usOpenMins || parseHhMmMins(schedule.usOpenMsk, 17 * 60 + 30);
  const nyClose = schedule.usCloseMins || 24 * 60;
  // Перед NY или вне вечерней NY-сессии — фаза LONDON; от открытия NY до закрытия/роловера — фаза NY
  if (nyClose > nyStart) {
    return mskMins >= nyStart && mskMins < nyClose ? "NY" : "LONDON";
  }
  return mskMins >= nyStart ? "NY" : "LONDON";
}

export function computeDailyKeyLevels(
  closedCandles: CandleLike[],
  schedule: SessionSchedule,
  symbol = "XAUUSD"
): DailyPlanKeyLevels {
  if (!closedCandles.length) {
    return {
      tradingDayKey: "1970-01-01",
      prevTradingDayKey: null,
      pdh: null,
      pdl: null,
      pdc: null,
      asiaHigh: null,
      asiaLow: null,
      asiaMid: null,
      prevDayPoc: null,
      prevDayVah: null,
      prevDayVal: null,
      weekOpen: null,
      dayOpen: null,
      londonOpen: null,
      nyOpen: null
    };
  }

  const daysMap = new Map<string, { candles: CandleLike[]; high: number; low: number }>();
  const lastMs = toMs(closedCandles[closedCandles.length - 1].time);
  const currentWeekKey = getIsoWeekKey(lastMs);
  let weekOpen: number | null = null;

  for (const c of closedCandles) {
    const tMs = toMs(c.time);
    const { dayKey } = getTimeInTradingZone(tMs, symbol);
    let bucket = daysMap.get(dayKey);
    if (!bucket) {
      bucket = { candles: [], high: -Infinity, low: Infinity };
      daysMap.set(dayKey, bucket);
    }
    bucket.candles.push(c);
    if (c.high > bucket.high) bucket.high = c.high;
    if (c.low < bucket.low) bucket.low = c.low;

    if (weekOpen === null && getIsoWeekKey(tMs) === currentWeekKey) {
      weekOpen = roundPrice(c.open);
    }
  }

  const sortedDays = Array.from(daysMap.keys()).sort();
  const curDayKey = sortedDays[sortedDays.length - 1] || "1970-01-01";
  const prevDayKey = sortedDays.length >= 2 ? sortedDays[sortedDays.length - 2] : null;
  const curBucket = daysMap.get(curDayKey);
  const prevBucket = prevDayKey ? daysMap.get(prevDayKey) : null;

  const pdh = prevBucket ? roundPrice(prevBucket.high) : null;
  const pdl = prevBucket ? roundPrice(prevBucket.low) : null;
  const pdc = prevBucket && prevBucket.candles.length > 0
    ? roundPrice(prevBucket.candles[prevBucket.candles.length - 1].close)
    : null;

  let prevDayPoc: number | null = null;
  let prevDayVah: number | null = null;
  let prevDayVal: number | null = null;
  if (prevBucket && prevBucket.candles.length >= 6) {
    const vp = computeVolumeProfile(prevBucket.candles, prevBucket.candles.length, 32);
    if (vp) {
      prevDayPoc = roundPrice(vp.poc);
      prevDayVah = roundPrice(vp.vah);
      prevDayVal = roundPrice(vp.val);
    }
  }

  const londonStartMins = schedule.londonOpenMins || parseHhMmMins(schedule.londonOpenMsk, 11 * 60);
  const nyStartMins = schedule.usOpenMins || parseHhMmMins(schedule.usOpenMsk, 17 * 60 + 30);

  let dayOpen: number | null = null;
  let asiaHigh: number | null = null;
  let asiaLow: number | null = null;
  let londonOpen: number | null = null;
  let nyOpen: number | null = null;

  if (curBucket && curBucket.candles.length > 0) {
    dayOpen = roundPrice(curBucket.candles[0].open);
    for (const c of curBucket.candles) {
      const { mskMins } = getTimeInTradingZone(c.time, symbol);
      // Азиатский диапазон (до открытия Лондона, классически 00:00..londonStartMins МСК)
      if (mskMins < londonStartMins) {
        if (asiaHigh === null || c.high > asiaHigh) asiaHigh = roundPrice(c.high);
        if (asiaLow === null || c.low < asiaLow) asiaLow = roundPrice(c.low);
      }
      if (londonOpen === null && mskMins >= londonStartMins) {
        londonOpen = roundPrice(c.open);
      }
      if (nyOpen === null && mskMins >= nyStartMins) {
        nyOpen = roundPrice(c.open);
      }
    }
  }

  const asiaMid = asiaHigh !== null && asiaLow !== null ? roundPrice((asiaHigh + asiaLow) / 2) : null;

  return {
    tradingDayKey: curDayKey,
    prevTradingDayKey: prevDayKey,
    pdh,
    pdl,
    pdc,
    asiaHigh,
    asiaLow,
    asiaMid,
    prevDayPoc,
    prevDayVah,
    prevDayVal,
    weekOpen,
    dayOpen,
    londonOpen,
    nyOpen
  };
}

function evaluateEdgeTrust(
  scenarioId: DailyScenarioId,
  tierStats?: Record<string, TierStatSummary> | null
): { ciEdgeConfirmed: boolean; edgeNote: string } {
  const s = tierStats?.[scenarioId];
  if (!s || s.n < 30) {
    const nLabel = s ? `n=${s.n} < 30` : "статистика не собрана";
    return {
      ciEdgeConfirmed: false,
      edgeNote: `мало данных (${nLabel}) — преимущество не подтверждено`
    };
  }
  const low = s.ci95LowR ?? -1;
  const high = s.ci95HighR ?? 0;
  if (low <= 0 || high <= 0) {
    return {
      ciEdgeConfirmed: false,
      edgeNote: `n=${s.n}, ДИ 95% E[R] [${low.toFixed(2)}; ${high.toFixed(2)}] — преимущество не подтверждено`
    };
  }
  return {
    ciEdgeConfirmed: true,
    edgeNote: `n=${s.n}, ДИ 95% E[R] [+${low.toFixed(2)}; +${high.toFixed(2)}] (подтверждено)`
  };
}

interface RawScenarioMatch {
  scenarioId: DailyScenarioId;
  slug: DailyScenarioSlug;
  title: string;
  direction: "LONG" | "SHORT";
  entryZone: [number, number];
  entryMid: number;
  sl: number;
  tp1: { price: number; tag: string; r: number };
  tp2: { price: number; tag: string; r: number } | null;
  riskR: number;
  riskAtrRatio: number;
  triggerPriceLevel: number;
  triggerDescription: string;
  invalidationText: string;
}

function pickDirectionalTarget(
  direction: "LONG" | "SHORT",
  entryMid: number,
  riskR: number,
  atr: number,
  candidates: Array<{ price: number | null; tag: string }>
): { tp1: { price: number; tag: string; r: number }; tp2: { price: number; tag: string; r: number } | null } | null {
  const valid = candidates
    .filter((c): c is { price: number; tag: string } => typeof c.price === "number" && Number.isFinite(c.price))
    .map((c) => {
      const dist = direction === "LONG" ? c.price - entryMid : entryMid - c.price;
      return { price: roundPrice(c.price), tag: c.tag, r: dist / riskR, distAtr: dist / atr };
    })
    .filter((c) => c.r >= 1.15 && c.distAtr <= 4.5)
    .sort((a, b) => a.r - b.r);

  if (valid.length > 0) {
    const first = valid[0];
    const tp1 = { price: first.price, tag: first.tag, r: Number(first.r.toFixed(2)) };
    const second = valid.find((c) => c.r >= Math.max(2.0, first.r + 0.5));
    const tp2 = second ? { price: second.price, tag: second.tag, r: Number(second.r.toFixed(2)) } : null;
    return { tp1, tp2 };
  }

  return null;
}

function clampRiskSl(
  direction: "LONG" | "SHORT",
  entryMid: number,
  rawSl: number,
  atr: number,
  cfg: DailyPlanConfig
): { sl: number; riskR: number; riskAtrRatio: number } | null {
  const dist = direction === "LONG" ? entryMid - rawSl : rawSl - entryMid;
  const distAtr = dist / Math.max(0.01, atr);
  if (!Number.isFinite(distAtr) || distAtr <= 0) return null;
  if (distAtr > cfg.maxRiskAtr * 1.25) return null; // слишком широкий стоп (не выходя за структуру)
  const clampedAtr = Math.max(cfg.minRiskAtr, Math.min(cfg.maxRiskAtr, distAtr));
  const riskR = roundPrice(clampedAtr * atr);
  const sl = roundPrice(direction === "LONG" ? entryMid - riskR : entryMid + riskR);
  return { sl, riskR, riskAtrRatio: Number(clampedAtr.toFixed(2)) };
}

/**
 * Проверяет три сценария строго на ЗАКРЫТЫХ свечах `closedCandles`.
 */
export function evaluateScenariosOnClosedBars(
  closedCandles: CandleLike[],
  levels: DailyPlanKeyLevels,
  atr: number,
  enabledSlugs: DailyScenarioSlug[],
  cfg: DailyPlanConfig = DAILY_PLAN_CONFIG
): RawScenarioMatch | null {
  if (closedCandles.length < 15 || !Number.isFinite(atr) || atr <= 0) return null;
  const b = closedCandles[closedCandles.length - 1];
  const prev = closedCandles[closedCandles.length - 2];

  // --- СЦЕНАРИЙ 1: Вынос уровня (PDH / PDL / Asia H / Asia L) + возврат закрытием в диапазон ---
  if (enabledSlugs.includes("sweep")) {
    const resLevels = [
      levels.pdh !== null ? { price: levels.pdh, label: "PDH" } : null,
      levels.asiaHigh !== null ? { price: levels.asiaHigh, label: "Asia High" } : null
    ].filter((x): x is { price: number; label: string } => x !== null);

    for (const lv of resLevels) {
      const sweepHigh = Math.max(b.high, prev.high);
      const exceeded = sweepHigh >= lv.price + cfg.sweepMinExceedAtr * atr;
      const reclaimed = b.close <= lv.price - cfg.sweepReclaimAtr * atr;
      const barRange = Math.max(0.01, b.high - b.low);
      const upperWickRatio = (b.high - Math.max(b.open, b.close)) / barRange;
      const bearishConfirmation = b.close < b.open || upperWickRatio >= 0.35;

      if (exceeded && reclaimed && bearishConfirmation) {
        const entryMid = roundPrice(b.close);
        const entryZone: [number, number] = [roundPrice(entryMid - 0.1 * atr), roundPrice(Math.min(lv.price, entryMid + 0.15 * atr))];
        const slCalc = clampRiskSl("SHORT", entryMid, sweepHigh + 0.2 * atr, atr, cfg);
        if (slCalc) {
          const targets = pickDirectionalTarget("SHORT", entryMid, slCalc.riskR, atr, [
            { price: levels.prevDayPoc, tag: "[Prev POC]" },
            { price: levels.asiaMid, tag: "[Asia Mid]" },
            { price: levels.asiaLow, tag: "[Asia Low]" },
            { price: levels.pdl, tag: "[PDL]" },
            { price: roundPrice(entryMid - 1.5 * slCalc.riskR), tag: "[1.5R]" }
          ]);
          if (targets && targets.tp1.r >= cfg.minTp1RatioR) {
            return {
              scenarioId: "SCENARIO_1",
              slug: "sweep",
              title: "Сценарий 1: Вынос и возврат (Sweep)",
              direction: "SHORT",
              entryZone: entryZone[0] <= entryZone[1] ? entryZone : [entryMid, entryMid],
              entryMid,
              sl: slCalc.sl,
              tp1: targets.tp1,
              tp2: targets.tp2,
              riskR: slCalc.riskR,
              riskAtrRatio: slCalc.riskAtrRatio,
              triggerPriceLevel: lv.price,
              triggerDescription: `Вынос ${lv.label} (${lv.price.toFixed(2)}) до ${sweepHigh.toFixed(2)} и возврат закрытием ${b.close.toFixed(2)}`,
              invalidationText: `SL выше ${slCalc.sl.toFixed(2)} (за пиком свипа)`
            };
          }
        }
      }
    }

    const supLevels = [
      levels.pdl !== null ? { price: levels.pdl, label: "PDL" } : null,
      levels.asiaLow !== null ? { price: levels.asiaLow, label: "Asia Low" } : null
    ].filter((x): x is { price: number; label: string } => x !== null);

    for (const lv of supLevels) {
      const sweepLow = Math.min(b.low, prev.low);
      const exceeded = sweepLow <= lv.price - cfg.sweepMinExceedAtr * atr;
      const reclaimed = b.close >= lv.price + cfg.sweepReclaimAtr * atr;
      const barRange = Math.max(0.01, b.high - b.low);
      const lowerWickRatio = (Math.min(b.open, b.close) - b.low) / barRange;
      const bullishConfirmation = b.close > b.open || lowerWickRatio >= 0.35;

      if (exceeded && reclaimed && bullishConfirmation) {
        const entryMid = roundPrice(b.close);
        const entryZone: [number, number] = [roundPrice(Math.max(lv.price, entryMid - 0.15 * atr)), roundPrice(entryMid + 0.1 * atr)];
        const slCalc = clampRiskSl("LONG", entryMid, sweepLow - 0.2 * atr, atr, cfg);
        if (slCalc) {
          const targets = pickDirectionalTarget("LONG", entryMid, slCalc.riskR, atr, [
            { price: levels.prevDayPoc, tag: "[Prev POC]" },
            { price: levels.asiaMid, tag: "[Asia Mid]" },
            { price: levels.asiaHigh, tag: "[Asia High]" },
            { price: levels.pdh, tag: "[PDH]" },
            { price: roundPrice(entryMid + 1.5 * slCalc.riskR), tag: "[1.5R]" }
          ]);
          if (targets && targets.tp1.r >= cfg.minTp1RatioR) {
            return {
              scenarioId: "SCENARIO_1",
              slug: "sweep",
              title: "Сценарий 1: Вынос и возврат (Sweep)",
              direction: "LONG",
              entryZone: entryZone[0] <= entryZone[1] ? entryZone : [entryMid, entryMid],
              entryMid,
              sl: slCalc.sl,
              tp1: targets.tp1,
              tp2: targets.tp2,
              riskR: slCalc.riskR,
              riskAtrRatio: slCalc.riskAtrRatio,
              triggerPriceLevel: lv.price,
              triggerDescription: `Вынос ${lv.label} (${lv.price.toFixed(2)}) до ${sweepLow.toFixed(2)} и возврат закрытием ${b.close.toFixed(2)}`,
              invalidationText: `SL ниже ${slCalc.sl.toFixed(2)} (за минимумом свипа)`
            };
          }
        }
      }
    }
  }

  // --- СЦЕНАРИЙ 2: Пробой границы диапазона + ретест (Breakout + Retest) ---
  if (enabledSlugs.includes("breakout")) {
    const rangeHigh = levels.asiaHigh ?? levels.pdh;
    const rangeLow = levels.asiaLow ?? levels.pdl;
    if (rangeHigh !== null && rangeLow !== null && rangeHigh - rangeLow >= 0.5 * atr) {
      const lookback = closedCandles.slice(-7, -1);
      const brokeUpBefore = lookback.some((c) => c.close >= rangeHigh + cfg.breakoutMinExceedAtr * atr);
      const retestUp =
        b.low <= rangeHigh + cfg.retestTouchToleranceAtr * atr &&
        b.low >= rangeHigh - 0.45 * atr &&
        b.close >= rangeHigh + 0.02 * atr &&
        b.close >= b.open;

      if (brokeUpBefore && retestUp) {
        const entryMid = roundPrice(b.close);
        const entryZone: [number, number] = [roundPrice(rangeHigh), roundPrice(Math.max(rangeHigh + 0.05 * atr, entryMid))];
        const slCalc = clampRiskSl("LONG", entryMid, Math.min(b.low, rangeHigh - 0.35 * atr) - 0.25 * atr, atr, cfg);
        if (slCalc) {
          const targets = pickDirectionalTarget("LONG", entryMid, slCalc.riskR, atr, [
            { price: levels.pdh, tag: "[PDH]" },
            { price: levels.prevDayVah, tag: "[Prev VAH]" },
            { price: roundPrice(entryMid + 1.6 * slCalc.riskR), tag: "[1.6R]" },
            { price: roundPrice(entryMid + 2.4 * slCalc.riskR), tag: "[2.4R]" }
          ]);
          if (targets && targets.tp1.r >= cfg.minTp1RatioR) {
            return {
              scenarioId: "SCENARIO_2",
              slug: "breakout",
              title: "Сценарий 2: Пробой и ретест (Breakout)",
              direction: "LONG",
              entryZone: entryZone[0] <= entryZone[1] ? entryZone : [entryMid, entryMid],
              entryMid,
              sl: slCalc.sl,
              tp1: targets.tp1,
              tp2: targets.tp2,
              riskR: slCalc.riskR,
              riskAtrRatio: slCalc.riskAtrRatio,
              triggerPriceLevel: rangeHigh,
              triggerDescription: `Пробой верхней границы (${rangeHigh.toFixed(2)}) и успешный ретест закрытием ${b.close.toFixed(2)}`,
              invalidationText: `SL ниже ${slCalc.sl.toFixed(2)} (возврат внутрь диапазона)`
            };
          }
        }
      }

      const brokeDnBefore = lookback.some((c) => c.close <= rangeLow - cfg.breakoutMinExceedAtr * atr);
      const retestDn =
        b.high >= rangeLow - cfg.retestTouchToleranceAtr * atr &&
        b.high <= rangeLow + 0.45 * atr &&
        b.close <= rangeLow - 0.02 * atr &&
        b.close <= b.open;

      if (brokeDnBefore && retestDn) {
        const entryMid = roundPrice(b.close);
        const entryZone: [number, number] = [roundPrice(Math.min(rangeLow - 0.05 * atr, entryMid)), roundPrice(rangeLow)];
        const slCalc = clampRiskSl("SHORT", entryMid, Math.max(b.high, rangeLow + 0.35 * atr) + 0.25 * atr, atr, cfg);
        if (slCalc) {
          const targets = pickDirectionalTarget("SHORT", entryMid, slCalc.riskR, atr, [
            { price: levels.pdl, tag: "[PDL]" },
            { price: levels.prevDayVal, tag: "[Prev VAL]" },
            { price: roundPrice(entryMid - 1.6 * slCalc.riskR), tag: "[1.6R]" },
            { price: roundPrice(entryMid - 2.4 * slCalc.riskR), tag: "[2.4R]" }
          ]);
          if (targets && targets.tp1.r >= cfg.minTp1RatioR) {
            return {
              scenarioId: "SCENARIO_2",
              slug: "breakout",
              title: "Сценарий 2: Пробой и ретест (Breakout)",
              direction: "SHORT",
              entryZone: entryZone[0] <= entryZone[1] ? entryZone : [entryMid, entryMid],
              entryMid,
              sl: slCalc.sl,
              tp1: targets.tp1,
              tp2: targets.tp2,
              riskR: slCalc.riskR,
              riskAtrRatio: slCalc.riskAtrRatio,
              triggerPriceLevel: rangeLow,
              triggerDescription: `Пробой нижней границы (${rangeLow.toFixed(2)}) и ретест сверху закрытием ${b.close.toFixed(2)}`,
              invalidationText: `SL выше ${slCalc.sl.toFixed(2)} (возврат внутрь диапазона)`
            };
          }
        }
      }
    }
  }

  // --- СЦЕНАРИЙ 3: Отбой / принятие у POC, VAH, VAL предыдущего дня ---
  if (enabledSlugs.includes("poc") && levels.prevDayPoc !== null) {
    const poc = levels.prevDayPoc;
    const vah = levels.prevDayVah;
    const val = levels.prevDayVal;

    // Отбой от VAL вверх -> к POC / VAH
    if (
      val !== null &&
      b.low <= val + cfg.pocZoneToleranceAtr * atr &&
      b.low >= val - 0.65 * atr &&
      b.close > val + 0.03 * atr &&
      b.close > b.open
    ) {
      const entryMid = roundPrice(b.close);
      const slCalc = clampRiskSl("LONG", entryMid, Math.min(b.low, val) - 0.25 * atr, atr, cfg);
      if (slCalc) {
        const targets = pickDirectionalTarget("LONG", entryMid, slCalc.riskR, atr, [
          { price: poc, tag: "[Prev POC]" },
          { price: vah, tag: "[Prev VAH]" },
          { price: roundPrice(entryMid + 1.5 * slCalc.riskR), tag: "[1.5R]" }
        ]);
        if (targets && targets.tp1.r >= cfg.minTp1RatioR) {
          return {
            scenarioId: "SCENARIO_3",
            slug: "poc",
            title: "Сценарий 3: Реакция у POC/VAH/VAL",
            direction: "LONG",
            entryZone: [roundPrice(Math.min(entryMid, val + 0.1 * atr)), entryMid],
            entryMid,
            sl: slCalc.sl,
            tp1: targets.tp1,
            tp2: targets.tp2,
            riskR: slCalc.riskR,
            riskAtrRatio: slCalc.riskAtrRatio,
            triggerPriceLevel: val,
            triggerDescription: `Отбой вверх от вчерашней границы VAL (${val.toFixed(2)}) закрытием ${b.close.toFixed(2)}`,
            invalidationText: `SL ниже ${slCalc.sl.toFixed(2)} (уход ниже VAL)`
          };
        }
      }
    }

    // Отбой от VAH вниз -> к POC / VAL
    if (
      vah !== null &&
      b.high >= vah - cfg.pocZoneToleranceAtr * atr &&
      b.high <= vah + 0.65 * atr &&
      b.close < vah - 0.03 * atr &&
      b.close < b.open
    ) {
      const entryMid = roundPrice(b.close);
      const slCalc = clampRiskSl("SHORT", entryMid, Math.max(b.high, vah) + 0.25 * atr, atr, cfg);
      if (slCalc) {
        const targets = pickDirectionalTarget("SHORT", entryMid, slCalc.riskR, atr, [
          { price: poc, tag: "[Prev POC]" },
          { price: val, tag: "[Prev VAL]" },
          { price: roundPrice(entryMid - 1.5 * slCalc.riskR), tag: "[1.5R]" }
        ]);
        if (targets && targets.tp1.r >= cfg.minTp1RatioR) {
          return {
            scenarioId: "SCENARIO_3",
            slug: "poc",
            title: "Сценарий 3: Реакция у POC/VAH/VAL",
            direction: "SHORT",
            entryZone: [entryMid, roundPrice(Math.max(entryMid, vah - 0.1 * atr))],
            entryMid,
            sl: slCalc.sl,
            tp1: targets.tp1,
            tp2: targets.tp2,
            riskR: slCalc.riskR,
            riskAtrRatio: slCalc.riskAtrRatio,
            triggerPriceLevel: vah,
            triggerDescription: `Отбой вниз от вчерашней границы VAH (${vah.toFixed(2)}) закрытием ${b.close.toFixed(2)}`,
            invalidationText: `SL выше ${slCalc.sl.toFixed(2)} (уход выше VAH)`
          };
        }
      }
    }

    // Реакция на POC (принятие / отскок в сторону VAH или VAL)
    if (
      b.low <= poc + cfg.pocZoneToleranceAtr * atr &&
      b.high >= poc - cfg.pocZoneToleranceAtr * atr &&
      Math.abs(b.close - poc) >= 0.08 * atr
    ) {
      const isLong = b.close > poc && b.close > b.open;
      const isShort = b.close < poc && b.close < b.open;
      if (isLong || isShort) {
        const direction: "LONG" | "SHORT" = isLong ? "LONG" : "SHORT";
        const entryMid = roundPrice(b.close);
        const rawSl = isLong ? Math.min(b.low, poc) - 0.25 * atr : Math.max(b.high, poc) + 0.25 * atr;
        const slCalc = clampRiskSl(direction, entryMid, rawSl, atr, cfg);
        if (slCalc) {
          const targets = pickDirectionalTarget(
            direction,
            entryMid,
            slCalc.riskR,
            atr,
            isLong
              ? [
                  { price: vah, tag: "[Prev VAH]" },
                  { price: levels.pdh, tag: "[PDH]" },
                  { price: roundPrice(entryMid + 1.5 * slCalc.riskR), tag: "[1.5R]" }
                ]
              : [
                  { price: val, tag: "[Prev VAL]" },
                  { price: levels.pdl, tag: "[PDL]" },
                  { price: roundPrice(entryMid - 1.5 * slCalc.riskR), tag: "[1.5R]" }
                ]
          );
          if (targets && targets.tp1.r >= cfg.minTp1RatioR) {
            return {
              scenarioId: "SCENARIO_3",
              slug: "poc",
              title: "Сценарий 3: Реакция у POC/VAH/VAL",
              direction,
              entryZone: isLong ? [roundPrice(poc), entryMid] : [entryMid, roundPrice(poc)],
              entryMid,
              sl: slCalc.sl,
              tp1: targets.tp1,
              tp2: targets.tp2,
              riskR: slCalc.riskR,
              riskAtrRatio: slCalc.riskAtrRatio,
              triggerPriceLevel: poc,
              triggerDescription: `Реакция от вчерашнего POC (${poc.toFixed(2)}) ${isLong ? "вверх" : "вниз"} закрытием ${b.close.toFixed(2)}`,
              invalidationText: `SL ${isLong ? "ниже" : "выше"} ${slCalc.sl.toFixed(2)}`
            };
          }
        }
      }
    }
  }

  return null;
}

function buildWatchCandidates(
  levels: DailyPlanKeyLevels,
  spot: number,
  atr: number,
  enabledSlugs: DailyScenarioSlug[],
  tierStats?: Record<string, TierStatSummary> | null
): DailyScenarioCandidateWatch[] {
  const safeAtr = Math.max(0.01, atr);
  const nearestDist = (vals: Array<number | null>): number | null => {
    const clean = vals.filter((v): v is number => typeof v === "number" && Number.isFinite(v));
    if (!clean.length || !Number.isFinite(spot) || spot <= 0) return null;
    const min = Math.min(...clean.map((v) => Math.abs(v - spot)));
    return Number((min / safeAtr).toFixed(2));
  };

  const out: DailyScenarioCandidateWatch[] = [];
  if (enabledSlugs.includes("sweep")) {
    const lvls = [levels.pdh, levels.pdl, levels.asiaHigh, levels.asiaLow].filter(
      (v): v is number => typeof v === "number"
    );
    const trust = evaluateEdgeTrust("SCENARIO_1", tierStats);
    const descParts: string[] = [];
    if (levels.asiaHigh !== null && levels.asiaLow !== null) {
      descParts.push(`Asia H/L ${levels.asiaHigh.toFixed(1)}/${levels.asiaLow.toFixed(1)}`);
    }
    if (levels.pdh !== null && levels.pdl !== null) {
      descParts.push(`PDH/PDL ${levels.pdh.toFixed(1)}/${levels.pdl.toFixed(1)}`);
    }
    out.push({
      scenarioId: "SCENARIO_1",
      slug: "sweep",
      title: "Сценарий 1: Вынос + возврат",
      watchText: `ждём ложный вынос ${descParts.join(" или ") || "экстремумов"} и закрытие обратно в диапазон`,
      triggerLevels: lvls,
      nearestDistanceAtr: nearestDist(lvls),
      ciEdgeConfirmed: trust.ciEdgeConfirmed,
      edgeNote: trust.edgeNote
    });
  }

  if (enabledSlugs.includes("breakout")) {
    const hi = levels.asiaHigh ?? levels.pdh;
    const lo = levels.asiaLow ?? levels.pdl;
    const lvls = [hi, lo].filter((v): v is number => typeof v === "number");
    const trust = evaluateEdgeTrust("SCENARIO_2", tierStats);
    out.push({
      scenarioId: "SCENARIO_2",
      slug: "breakout",
      title: "Сценарий 2: Пробой + ретест",
      watchText:
        hi !== null && lo !== null
          ? `ждём закрепления за ${hi.toFixed(1)} / ${lo.toFixed(1)} с обратным ретестом границы`
          : "ждём формирования границ азиатского диапазона для пробоя с ретестом",
      triggerLevels: lvls,
      nearestDistanceAtr: nearestDist(lvls),
      ciEdgeConfirmed: trust.ciEdgeConfirmed,
      edgeNote: trust.edgeNote
    });
  }

  if (enabledSlugs.includes("poc")) {
    const lvls = [levels.prevDayPoc, levels.prevDayVah, levels.prevDayVal].filter(
      (v): v is number => typeof v === "number"
    );
    const trust = evaluateEdgeTrust("SCENARIO_3", tierStats);
    out.push({
      scenarioId: "SCENARIO_3",
      slug: "poc",
      title: "Сценарий 3: POC / VAH / VAL",
      watchText:
        levels.prevDayPoc !== null
          ? `ждём реакции закрытием от вчерашних POC ${levels.prevDayPoc.toFixed(1)}${levels.prevDayVah !== null && levels.prevDayVal !== null ? ` / VA ${levels.prevDayVal.toFixed(1)}–${levels.prevDayVah.toFixed(1)}` : ""}`
          : "недостаточно свечей прошлого дня для вчерашнего POC/VA",
      triggerLevels: lvls,
      nearestDistanceAtr: nearestDist(lvls),
      ciEdgeConfirmed: trust.ciEdgeConfirmed,
      edgeNote: trust.edgeNote
    });
  }

  return out;
}

function buildWaitingHeadline(candidates: DailyScenarioCandidateWatch[]): string {
  const parts = candidates
    .filter((c) => c.triggerLevels.length > 0)
    .map((c) => c.watchText.replace(/^ждём\s+/i, ""));
  if (parts.length === 0) {
    return "План дня: ждём накопления свечей для ключевых уровней";
  }
  return `План дня: ждём ${parts.slice(0, 2).join(" либо ")}`;
}

function advanceActiveScenario(
  plan: DailyPlanResult,
  closedCandles: CandleLike[],
  lastClosedBar: CandleLike,
  spot: number,
  atr: number,
  cfg: DailyPlanConfig
): { status: DailyPlanStatus; scenario: DailyActiveScenarioSetup; rebuildRequired: boolean; rebuildReason?: DailyPlanRebuildReason } {
  const sc = { ...plan.activeScenario! };
  const barTime = toMs(lastClosedBar.time);
  const priceToCheck = Number.isFinite(spot) && spot > 0 ? spot : lastClosedBar.close;

  // Проверяем новые закрытые бары после последнего evaluated bar
  if (barTime > plan.anchorBarTime) {
    const unseen = closedCandles.filter((c) => toMs(c.time) > plan.anchorBarTime);
    for (const bar of unseen) {
      const t = toMs(bar.time);
      if (!sc.entered) {
        const touchedEntry = bar.low <= sc.entryZone[1] && bar.high >= sc.entryZone[0];
        const res = resolveBarOutcome(
          bar,
          sc.direction,
          sc.sl,
          sc.tp1.price,
          sc.tp2?.price ?? null,
          null
        );
        if (res.hitSl) {
          return { status: "STOPPED_OUT", scenario: sc, rebuildRequired: true, rebuildReason: "SL_OR_STRUCTURE_BREAK" };
        }
        if (touchedEntry) {
          sc.entered = true;
          sc.barsHeld = 1;
          if (res.hitTp2) {
            sc.hitTp1 = true;
            sc.hitTp2 = true;
            return { status: "TP2_HIT", scenario: sc, rebuildRequired: true, rebuildReason: "TARGET_REACHED" };
          }
          if (res.hitTp1) {
            sc.hitTp1 = true;
            sc.managedSl = sc.direction === "LONG" ? roundPrice(sc.entryMid + 0.1 * sc.riskR) : roundPrice(sc.entryMid - 0.1 * sc.riskR);
            if (!sc.tp2) {
              return { status: "TP1_HIT", scenario: sc, rebuildRequired: true, rebuildReason: "TARGET_REACHED" };
            }
          }
        } else if (t >= sc.expiresAtBarTime) {
          return { status: "EXPIRED", scenario: sc, rebuildRequired: false };
        }
      } else {
        sc.barsHeld += 1;
        const activeSl = sc.hitTp1 ? sc.managedSl : sc.sl;
        const outcome = resolveBarOutcome(
          bar,
          sc.direction,
          activeSl,
          sc.tp1.price,
          sc.tp2?.price ?? null,
          null
        );
        if (outcome.hitSl) {
          return { status: "STOPPED_OUT", scenario: sc, rebuildRequired: true, rebuildReason: "SL_OR_STRUCTURE_BREAK" };
        }
        if (outcome.hitTp2) {
          sc.hitTp1 = true;
          sc.hitTp2 = true;
          return { status: "TP2_HIT", scenario: sc, rebuildRequired: true, rebuildReason: "TARGET_REACHED" };
        }
        if (outcome.hitTp1 && !sc.hitTp1) {
          sc.hitTp1 = true;
          sc.managedSl = sc.direction === "LONG" ? roundPrice(sc.entryMid + 0.1 * sc.riskR) : roundPrice(sc.entryMid - 0.1 * sc.riskR);
          if (!sc.tp2) {
            return { status: "TP1_HIT", scenario: sc, rebuildRequired: true, rebuildReason: "TARGET_REACHED" };
          }
        }
        if (sc.barsHeld >= cfg.maxHoldBars) {
          return { status: "EXPIRED", scenario: sc, rebuildRequired: false };
        }
      }
    }
  } else {
    // Внутри одного бара проверяем живой тик на SL без изменения замороженных линий
    const liveSl = sc.hitTp1 ? sc.managedSl : sc.sl;
    const hitLiveSl = sc.direction === "LONG" ? priceToCheck <= liveSl : priceToCheck >= liveSl;
    if (hitLiveSl && sc.entered) {
      return { status: "STOPPED_OUT", scenario: sc, rebuildRequired: false };
    }
  }

  // Сдвиг ATR > 40% (если ещё не вошли в позицию)
  if (!sc.entered && plan.atrAtFreeze > 0 && Math.abs(atr - plan.atrAtFreeze) / plan.atrAtFreeze > cfg.atrShiftRebuildPct) {
    return { status: "EXPIRED", scenario: sc, rebuildRequired: true, rebuildReason: "ATR_REGIME_SHIFT" };
  }

  const nextStatus: DailyPlanStatus = sc.hitTp2
    ? "TP2_HIT"
    : sc.hitTp1
    ? "TP1_HIT"
    : sc.entered
    ? "IN_POSITION"
    : "TRIGGERED";

  return { status: nextStatus, scenario: sc, rebuildRequired: false };
}

/**
 * Основной вход Этапа 9 (Часть C): вычисление и заморозка дневного внутридневного плана.
 */
export function computeDailyPlan(opts: ComputeDailyPlanOptions): DailyPlanResult {
  const symbol = (opts.symbol || "XAUUSD").toUpperCase();
  const timeframe = (opts.timeframe || "15m").toLowerCase();
  const cacheScope = opts.cacheScope || "api_unified";
  const cfg: DailyPlanConfig = { ...DAILY_PLAN_CONFIG, ...(opts.configOverrides || {}) };
  const enabledSlugs: DailyScenarioSlug[] =
    opts.enabledScenarios && opts.enabledScenarios.length > 0
      ? opts.enabledScenarios
      : ["sweep", "breakout", "poc"];

  const rawCandles = opts.candles || [];
  const lastBarClosed = opts.lastBarClosed !== undefined ? opts.lastBarClosed : true;
  const closedCandles =
    !lastBarClosed && rawCandles.length > 1 ? rawCandles.slice(0, -1) : rawCandles.slice();

  const lastClosed = closedCandles[closedCandles.length - 1];
  const anchorBarTime = lastClosed ? toMs(lastClosed.time) : (opts.now ?? Date.now());
  const schedule = opts.schedule || getSessionSchedule(new Date(anchorBarTime));
  const spot = Number.isFinite(opts.currentPrice) && (opts.currentPrice ?? 0) > 0
    ? Number(opts.currentPrice)
    : (lastClosed ? lastClosed.close : 0);

  const storeKey = getDailyPlanStoreKey(symbol, timeframe, cacheScope);
  if (opts.manualReset) {
    dailyPlanStore.delete(storeKey);
    dailyPlanResetFlagSet.delete(storeKey);
  }

  const manualFlag = dailyPlanResetFlagSet.has(storeKey);
  if (manualFlag) {
    dailyPlanResetFlagSet.delete(storeKey);
  }

  const existing = dailyPlanStore.get(storeKey);

  if (closedCandles.length < 30) {
    const fallbackLevels = computeDailyKeyLevels(closedCandles, schedule, symbol);
    const unavailable: DailyPlanResult = {
      planId: `DP_${symbol}_${timeframe}_${anchorBarTime}_UNAVAIL`,
      symbol,
      timeframe,
      tradingDayKey: fallbackLevels.tradingDayKey,
      freezePhase: determineFreezePhase(anchorBarTime, schedule, symbol),
      status: "UNAVAILABLE",
      frozenAtBarTime: anchorBarTime,
      anchorBarTime,
      atrAtFreeze: 0,
      rebuildReason: "INITIAL",
      headline: "План дня: недостаточно закрытых свечей (< 30)",
      summaryLine: "Ожидание накопления истории для ключевых уровней и POC/VAH/VAL",
      ciEdgeConfirmed: false,
      edgeNotice: "мало данных — преимущество не подтверждено",
      keyLevels: fallbackLevels,
      candidates: [],
      activeScenario: null,
      notes: ["Требуется минимум 30 закрытых баров"]
    };
    return unavailable;
  }

  const atr = atrWilder(closedCandles, 14) || 1;
  const curDayKey = getTimeInTradingZone(anchorBarTime, symbol).dayKey;
  const curPhase = determineFreezePhase(anchorBarTime, schedule, symbol);

  let rebuildReason: DailyPlanRebuildReason = manualFlag || opts.manualReset ? "MANUAL_RESET" : "INITIAL";
  let frozenPlan: DailyPlanResult | null = null;

  if (existing && !manualFlag && !opts.manualReset) {
    const sameDay = existing.tradingDayKey === curDayKey;
    const samePhase = existing.freezePhase === curPhase;
    const hasInPosition = Boolean(existing.activeScenario && existing.status === "IN_POSITION");
    const atrShiftTooLarge =
      existing.atrAtFreeze > 0 &&
      Math.abs(atr - existing.atrAtFreeze) / existing.atrAtFreeze > cfg.atrShiftRebuildPct;

    if (!sameDay || (!samePhase && !hasInPosition)) {
      rebuildReason = "SESSION_ROLLOVER";
    } else if (atrShiftTooLarge && !hasInPosition && existing.status === "WAITING") {
      rebuildReason = "ATR_REGIME_SHIFT";
    } else if (existing.status === "STOPPED_OUT" || existing.status === "TP1_HIT" || existing.status === "TP2_HIT") {
      // Перестраиваем на следующем баре после завершения исхода
      if (anchorBarTime > existing.anchorBarTime) {
        rebuildReason = existing.status === "STOPPED_OUT" ? "SL_OR_STRUCTURE_BREAK" : "TARGET_REACHED";
      } else {
        frozenPlan = existing;
      }
    } else if (existing.status === "EXPIRED") {
      if (anchorBarTime > existing.anchorBarTime) {
        rebuildReason = "SESSION_ROLLOVER";
      } else {
        frozenPlan = existing;
      }
    } else {
      frozenPlan = existing;
    }
  }

  // Если план заморожен и валиден в текущей фазе:
  if (frozenPlan) {
    // 1) Если сценарий уже сработал — сопровождаем его БЕЗ перерисовки линий
    if (frozenPlan.activeScenario) {
      const adv = advanceActiveScenario(frozenPlan, closedCandles, lastClosed, spot, atr, cfg);
      const trust = evaluateEdgeTrust(adv.scenario.scenarioId, opts.tierStats);
      const updated: DailyPlanResult = {
        ...frozenPlan,
        anchorBarTime,
        status: adv.status,
        activeScenario: {
          ...adv.scenario,
          ciEdgeConfirmed: trust.ciEdgeConfirmed,
          edgeNote: trust.edgeNote
        },
        ciEdgeConfirmed: trust.ciEdgeConfirmed,
        edgeNotice: trust.edgeNote,
        headline: `${adv.scenario.title}: ${adv.scenario.direction} @ ${adv.scenario.entryMid.toFixed(2)}${!trust.ciEdgeConfirmed ? " • преимущество не подтверждено" : ""}`,
        summaryLine: `${adv.scenario.triggerDescription} | SL ${adv.scenario.sl.toFixed(2)} | TP1 ${adv.scenario.tp1.price.toFixed(2)} (+${adv.scenario.tp1.r}R)`
      };
      if (!opts.skipStateTracking) {
        dailyPlanStore.set(storeKey, updated);
        if (!opts.skipPersistence && anchorBarTime > frozenPlan.anchorBarTime) emitDailyPlanPersist(cacheScope);
      }
      return updated;
    }

    // 2) План в WAITING: уровни `keyLevels` остаются ЗАМОРОЖЕННЫМИ внутри фазы; проверяем триггер только на НОВОМ закрытом баре
    const candidates = buildWatchCandidates(frozenPlan.keyLevels, spot, frozenPlan.atrAtFreeze, enabledSlugs, opts.tierStats);
    const anyConfirmed = candidates.some((c) => c.ciEdgeConfirmed);
    const waitHeadline = buildWaitingHeadline(candidates);
    const waitEdgeNotice = anyConfirmed
      ? "история подтверждена 95% ДИ"
      : "преимущество не подтверждено";

    if (anchorBarTime > frozenPlan.anchorBarTime) {
      const matched = evaluateScenariosOnClosedBars(
        closedCandles,
        frozenPlan.keyLevels,
        atr,
        enabledSlugs,
        cfg
      );
      if (matched) {
        const trust = evaluateEdgeTrust(matched.scenarioId, opts.tierStats);
        const tfDuration = timeframeMs(timeframe);
        const activeScenario: DailyActiveScenarioSetup = {
          scenarioId: matched.scenarioId,
          slug: matched.slug,
          title: matched.title,
          direction: matched.direction,
          entryZone: matched.entryZone,
          entryMid: matched.entryMid,
          sl: matched.sl,
          managedSl: matched.sl,
          tp1: matched.tp1,
          tp2: matched.tp2,
          riskR: matched.riskR,
          riskAtrRatio: matched.riskAtrRatio,
          triggerPriceLevel: matched.triggerPriceLevel,
          triggerDescription: matched.triggerDescription,
          invalidationText: matched.invalidationText,
          triggeredBarTime: anchorBarTime,
          expiresAtBarTime: anchorBarTime + cfg.maxEntryWaitBars * tfDuration,
          barsHeld: 0,
          entered: false,
          hitTp1: false,
          hitTp2: false,
          ciEdgeConfirmed: trust.ciEdgeConfirmed,
          edgeNote: trust.edgeNote
        };
        const triggeredPlan: DailyPlanResult = {
          ...frozenPlan,
          anchorBarTime,
          status: "TRIGGERED",
          candidates,
          activeScenario,
          ciEdgeConfirmed: trust.ciEdgeConfirmed,
          edgeNotice: trust.edgeNote,
          headline: `${matched.title}: ${matched.direction} @ ${matched.entryMid.toFixed(2)}${!trust.ciEdgeConfirmed ? " • преимущество не подтверждено" : ""}`,
          summaryLine: `${matched.triggerDescription} | SL ${matched.sl.toFixed(2)} | TP1 ${matched.tp1.price.toFixed(2)} (+${matched.tp1.r}R)`
        };
        if (!opts.skipStateTracking) {
          dailyPlanStore.set(storeKey, triggeredPlan);
          if (!opts.skipPersistence) emitDailyPlanPersist(cacheScope);
        }
        return triggeredPlan;
      }
    }

    const updatedWait: DailyPlanResult = {
      ...frozenPlan,
      anchorBarTime,
      candidates,
      headline: waitHeadline,
      ciEdgeConfirmed: anyConfirmed,
      edgeNotice: waitEdgeNotice
    };
    if (!opts.skipStateTracking && anchorBarTime > frozenPlan.anchorBarTime) {
      dailyPlanStore.set(storeKey, updatedWait);
    }
    return updatedWait;
  }

  // --- Сборка и заморозка НОВОГО дневного плана (в момент открытия фазы LONDON или NY / после A3-перестройки) ---
  const keyLevels = computeDailyKeyLevels(closedCandles, schedule, symbol);
  const candidates = buildWatchCandidates(keyLevels, spot, atr, enabledSlugs, opts.tierStats);
  const matched = evaluateScenariosOnClosedBars(closedCandles, keyLevels, atr, enabledSlugs, cfg);

  let activeScenario: DailyActiveScenarioSetup | null = null;
  let status: DailyPlanStatus = "WAITING";
  let headline = buildWaitingHeadline(candidates);
  let summaryLine = candidates.map((c) => `${c.title}: ${c.watchText}`).slice(0, 2).join(" • ");
  let ciEdgeConfirmed = candidates.some((c) => c.ciEdgeConfirmed);
  let edgeNotice = ciEdgeConfirmed ? "история подтверждена 95% ДИ" : "преимущество не подтверждено";

  if (matched) {
    const trust = evaluateEdgeTrust(matched.scenarioId, opts.tierStats);
    const tfDuration = timeframeMs(timeframe);
    status = "TRIGGERED";
    activeScenario = {
      scenarioId: matched.scenarioId,
      slug: matched.slug,
      title: matched.title,
      direction: matched.direction,
      entryZone: matched.entryZone,
      entryMid: matched.entryMid,
      sl: matched.sl,
      managedSl: matched.sl,
      tp1: matched.tp1,
      tp2: matched.tp2,
      riskR: matched.riskR,
      riskAtrRatio: matched.riskAtrRatio,
      triggerPriceLevel: matched.triggerPriceLevel,
      triggerDescription: matched.triggerDescription,
      invalidationText: matched.invalidationText,
      triggeredBarTime: anchorBarTime,
      expiresAtBarTime: anchorBarTime + cfg.maxEntryWaitBars * tfDuration,
      barsHeld: 0,
      entered: false,
      hitTp1: false,
      hitTp2: false,
      ciEdgeConfirmed: trust.ciEdgeConfirmed,
      edgeNote: trust.edgeNote
    };
    ciEdgeConfirmed = trust.ciEdgeConfirmed;
    edgeNotice = trust.edgeNote;
    headline = `${matched.title}: ${matched.direction} @ ${matched.entryMid.toFixed(2)}${!trust.ciEdgeConfirmed ? " • преимущество не подтверждено" : ""}`;
    summaryLine = `${matched.triggerDescription} | SL ${matched.sl.toFixed(2)} | TP1 ${matched.tp1.price.toFixed(2)} (+${matched.tp1.r}R)`;
  }

  const newPlan: DailyPlanResult = {
    planId: `DP_${symbol}_${timeframe}_${curDayKey}_${curPhase}_${anchorBarTime}`,
    symbol,
    timeframe,
    tradingDayKey: curDayKey,
    freezePhase: curPhase,
    status,
    frozenAtBarTime: anchorBarTime,
    anchorBarTime,
    atrAtFreeze: Number(atr.toFixed(4)),
    rebuildReason,
    headline,
    summaryLine,
    ciEdgeConfirmed,
    edgeNotice,
    keyLevels,
    candidates,
    activeScenario,
    notes: [
      `Фаза плана: ${curPhase === "LONDON" ? "Лондон (заморожен до NY)" : "Нью-Йорк"}`,
      `Причина сборки: ${rebuildReason}`
    ]
  };

  if (!opts.skipStateTracking) {
    dailyPlanStore.set(storeKey, newPlan);
    if (!opts.skipPersistence) emitDailyPlanPersist(cacheScope);
  }
  return newPlan;
}
