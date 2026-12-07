/**
 * Offline walk-forward бэктестер QUANTEX UFE.
 * Запуск:
 *   npx tsx scripts/backtest.ts data/sample.csv --symbol XAUUSD --tf 15m [--spread 0.3] [--commission 0.0] [--step 1] [--oos 0.3] [--window 300] [--min-atr 0.6] [--grid-min-atr]
 *
 * Строгие инварианты:
 * - Zero network calls (работает только с локальным CSV).
 * - На закрытом баре i видит только скользящее окно [max(0, i+1-window) .. i] (zero look-ahead).
 * - Внутри одного бара SL проверяется строже/раньше TP (resolveBarOutcome).
 * - Учитывает спред, комиссию и фактическую цену входа внутри зоны; хранит параллельно «исправленный» и «оптимистичный» расчёт для оценки смещения.
 */

import fs from "node:fs";
import path from "node:path";
import {
  computeUnifiedForecast,
  clearUfeAntiFlickerCache,
  SignalTier,
  TierProfile
} from "../src/lib/unifiedForecastEngine";
import { CONFLUENCE_THRESHOLDS, clearCllSetupStore } from "../src/lib/confluenceEngine";
import { clearSetupRecordStore } from "../src/lib/setupRecordManager";
import {
  computeDailyPlan,
  clearDailyPlanStore,
  DailyScenarioSlug
} from "../src/lib/dailyPlanEngine";
import { computeAdr } from "../server/propContextEngine";
import { getSessionSchedule, getTradingDayKey } from "../src/lib/marketSessions";
import { resolveBarOutcome } from "../src/lib/marketStructure";
import { atrWilderSeries, RISK_LIMITS } from "../src/lib/indicators";

function computeEmaSeries(candles: Array<{ close: number }>, period: number): number[] {
  const out = new Array<number>(candles.length).fill(NaN);
  if (candles.length < period) return out;
  let sum = 0;
  for (let i = 0; i < period; i++) sum += candles[i].close;
  let ema = sum / period;
  out[period - 1] = ema;
  const k = 2 / (period + 1);
  for (let i = period; i < candles.length; i++) {
    ema = candles[i].close * k + ema * (1 - k);
    out[i] = ema;
  }
  return out;
}

export interface BacktestCandle {
  time: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

export interface SimulateSetupParams {
  candles: BacktestCandle[];
  signalIdx: number;
  direction: "LONG" | "SHORT";
  entryMin: number;
  entryMax: number;
  entryMid: number;
  sl: number;
  tp1: number;
  tp2: number | null;
  tp3: number | null;
  riskR: number;
  spread: number;
  commission: number;
  maxEntryWaitBars?: number;
  maxHoldBars?: number;
  /** "realistic" (8.7b) или "optimistic" (старое поведение для контроля смещения) */
  mode?: "realistic" | "optimistic";
}

export interface SimulateSetupResult {
  outcome: "WIN_TP1" | "WIN_TP2" | "WIN_TP3" | "LOSS_SL" | "BE" | "EXPIRED" | "NO_ENTRY";
  hitTp1: boolean;
  hitTp2: boolean;
  hitTp3: boolean;
  pnlR: number;
  barsHeld: number;
  exitBarIdx: number;
  fillPrice: number | null;
  actualRiskR: number;
}

export interface BacktestTradeRecord {
  barIndex: number;
  time: number;
  direction: "LONG" | "SHORT";
  score: number;
  scoreNet: number;
  entryMid: number;
  fillPrice: number | null;
  sl: number;
  tp1: number;
  tp2: number | null;
  tp3: number | null;
  riskR: number;
  actualRiskR: number;
  entryDistAtr: number;
  pastTp1AtCreation: boolean;
  outcome: "WIN_TP1" | "WIN_TP2" | "WIN_TP3" | "LOSS_SL" | "BE" | "EXPIRED" | "NO_ENTRY";
  hitTp1: boolean;
  hitTp2: boolean;
  hitTp3: boolean;
  pnlR: number;
  barsHeld: number;
  optimisticOutcome?: SimulateSetupResult["outcome"];
  optimisticPnlR?: number;
  optimisticHitTp1?: boolean;
  optimisticHitTp2?: boolean;
  optimisticHitTp3?: boolean;
}

export interface ExpectancyCi95 {
  meanR: number;
  stdR: number;
  ci95LowR: number;
  ci95HighR: number;
  statisticallySignificant: boolean;
  warning: string | null;
}

export interface StrategySummaryStats {
  name: string;
  setups: number;
  executedTrades: number;
  longCount: number;
  shortCount: number;
  longPct: number;
  tp1HitRatePct: number;
  tp2HitRatePct: number;
  tp3HitRatePct: number;
  slRatePct: number;
  beRatePct: number;
  expectancyR: number;
  ci95: ExpectancyCi95;
  profitFactor: number;
  maxDrawdownR: number;
  totalR: number;
  optimistic?: {
    executedTrades: number;
    slRatePct: number;
    tp1HitRatePct: number;
    expectancyR: number;
    ci95: ExpectancyCi95;
    biasDeltaR: number;
  };
}

export interface LagMetrics {
  signalsTotal: number;
  pastTp1AtCreationCount: number;
  pastTp1AtCreationPct: number;
  medianEntryDistAtr: number;
  p90EntryDistAtr: number;
}

export interface ScoreCalibrationRow {
  bucket: string;
  minScoreNet: number;
  maxScoreNet: number;
  observations: number;
  tp1Hits: number;
  tp1FrequencyPct: number | null;
}

export interface SplitStatsReport {
  label: string;
  barsEvaluated: number;
  l3ActiveBars: number;
  l3ActivePct: number;
  lag: LagMetrics;
  summary: StrategySummaryStats;
  baselines: {
    randomDirection: StrategySummaryStats;
    ema50Trend: StrategySummaryStats;
  };
  calibrationByScoreNet: ScoreCalibrationRow[];
}

export interface MinAtrGridRow {
  minAtr: number;
  train: {
    setups: number;
    executed: number;
    slRatePct: number;
    expectancyR: number;
    ci95LowR: number;
    ci95HighR: number;
    statisticallySignificant: boolean;
  };
  oos: {
    setups: number;
    executed: number;
    slRatePct: number;
    expectancyR: number;
    ci95LowR: number;
    ci95HighR: number;
    statisticallySignificant: boolean;
  };
}

export interface CoverageMetrics {
  totalTradingDays: number;
  daysWithSetup: number;
  daysWithSetupPct: number;
  avgSetupsPerActiveDay: number;
  daysWithoutPlanPct: number;
  geometryChangesWhileAlive: number;
}

export interface BenchmarkRowStats {
  key: string;
  label: string;
  tradesCount: number;
  executedTrades: number;
  wins: number;
  losses: number;
  be: number;
  winRatePct: number;
  wilsonCi: { lowerPct: number; upperPct: number };
  expectancyR: number;
  ci95LowR: number;
  ci95HighR: number;
  ciEdgeConfirmed: boolean;
  edgeNote: string;
  profitFactor: number;
  maxDrawdownR: number;
  coverage: CoverageMetrics;
}

export interface TierOrScenarioSplitReport {
  key: string;
  label: string;
  full: BenchmarkRowStats;
  train: BenchmarkRowStats;
  oos: BenchmarkRowStats;
}

export function parseCliArgs(argv: string[]) {
  const args = argv.slice(2);
  let csvPath = "data/sample.csv";
  let symbol = "XAUUSD";
  let timeframe = "15m";
  let spread = 0.3;
  let commission = 0.0;
  let step = 1;
  let oos = 0.3;
  let window = 300;
  let minAtr: number | undefined;
  let gridMinAtr = false;
  let symGex = false;
  let tiers: SignalTier[] | undefined;
  let scenarios: DailyScenarioSlug[] | undefined;

  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (!a.startsWith("--") && i === 0) {
      csvPath = a;
    } else if (a === "--symbol" && args[i + 1]) {
      symbol = args[++i].toUpperCase();
    } else if (a === "--tf" && args[i + 1]) {
      timeframe = args[++i].toLowerCase();
    } else if (a === "--spread" && args[i + 1]) {
      spread = Math.max(0, Number(args[++i]) || 0);
    } else if (a === "--commission" && args[i + 1]) {
      commission = Math.max(0, Number(args[++i]) || 0);
    } else if (a === "--step" && args[i + 1]) {
      step = Math.max(1, Math.floor(Number(args[++i]) || 1));
    } else if (a === "--oos" && args[i + 1]) {
      const rawOos = Number(args[++i]);
      oos = Number.isFinite(rawOos) ? Math.min(0.6, Math.max(0.05, rawOos)) : 0.3;
    } else if (a === "--window" && args[i + 1]) {
      window = Math.max(80, Math.floor(Number(args[++i]) || 300));
    } else if (a === "--min-atr" && args[i + 1]) {
      const v = Number(args[++i]);
      if (Number.isFinite(v) && v > 0) minAtr = v;
    } else if (a === "--grid-min-atr") {
      gridMinAtr = true;
    } else if (a === "--sym-gex") {
      symGex = true;
    } else if (a === "--tiers") {
      const rawList = args[i + 1] && !args[i + 1].startsWith("--") ? args[++i] : "A,B,CT";
      const parsed = rawList
        .split(",")
        .map((s) => s.trim().toUpperCase())
        .filter((s): s is SignalTier => s === "A" || s === "B" || s === "CT");
      tiers = parsed.length > 0 ? Array.from(new Set(parsed)) : ["A", "B", "CT"];
    } else if (a === "--scenarios") {
      const rawList = args[i + 1] && !args[i + 1].startsWith("--") ? args[++i] : "sweep,breakout,poc";
      const parsed = rawList
        .split(",")
        .map((s) => s.trim().toLowerCase())
        .filter((s): s is DailyScenarioSlug => s === "sweep" || s === "breakout" || s === "poc");
      scenarios = parsed.length > 0 ? Array.from(new Set(parsed)) : ["sweep", "breakout", "poc"];
    }
  }
  return { csvPath, symbol, timeframe, spread, commission, step, oos, window, minAtr, gridMinAtr, symGex, tiers, scenarios };
}

/**
 * Разбор CSV со свечами: поддерживает time | timestamp | datetime (секунды, миллисекунды или ISO),
 * без учёта регистра имён колонок.
 */
export function parseCsvCandlesContent(rawContent: string): BacktestCandle[] {
  const raw = rawContent.trim();
  const lines = raw.split(/\r?\n/).filter(l => l.trim().length > 0);
  if (lines.length < 2) {
    throw new Error("CSV файл не содержит данных свечей");
  }

  const header = lines[0].toLowerCase().split(",").map(s => s.trim().replace(/^["']|["']$/g, ""));
  const idxTime = header.findIndex(col => col === "time" || col === "timestamp" || col === "datetime");
  const idxOpen = header.indexOf("open");
  const idxHigh = header.indexOf("high");
  const idxLow = header.indexOf("low");
  const idxClose = header.indexOf("close");
  const idxVol = header.findIndex(col => col === "volume" || col === "vol" || col === "tick_volume");

  if (idxTime < 0 || idxOpen < 0 || idxHigh < 0 || idxLow < 0 || idxClose < 0) {
    throw new Error("CSV должен содержать колонки: time|timestamp|datetime, open, high, low, close[, volume]");
  }

  const candles: BacktestCandle[] = [];
  for (let i = 1; i < lines.length; i++) {
    const cols = lines[i].split(",").map(s => s.trim().replace(/^["']|["']$/g, ""));
    if (cols.length < 5) continue;
    const rawTime = cols[idxTime];
    let tMs = Number(rawTime);
    if (!Number.isFinite(tMs) || rawTime === "") {
      tMs = Date.parse(rawTime);
    } else if (tMs > 0 && tMs < 1e12) {
      tMs *= 1000;
    }
    const open = Number(cols[idxOpen]);
    const high = Number(cols[idxHigh]);
    const low = Number(cols[idxLow]);
    const close = Number(cols[idxClose]);
    const volume = idxVol >= 0 ? Number(cols[idxVol]) || 100 : 100;
    if (
      Number.isFinite(tMs) &&
      tMs > 0 &&
      Number.isFinite(open) &&
      Number.isFinite(high) &&
      Number.isFinite(low) &&
      Number.isFinite(close)
    ) {
      candles.push({ time: tMs, open, high, low, close, volume });
    }
  }
  return candles.sort((a, b) => a.time - b.time);
}

export function parseCsvCandles(filePath: string): BacktestCandle[] {
  const absPath = path.resolve(process.cwd(), filePath);
  if (!fs.existsSync(absPath)) {
    throw new Error(`CSV файл не найден: ${absPath}`);
  }
  return parseCsvCandlesContent(fs.readFileSync(absPath, "utf8"));
}

function createPrng(seed: number): () => number {
  let s = seed >>> 0 || 1;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Хронологическая симуляция сделки вперёд от бара signalIdx+1.
 * В режиме "realistic" (8.7б):
 *  (а) если на баре ожидания цена коснулась зоны входа И пробила SL -> LOSS_SL (−1R - издержки), а не NO_ENTRY;
 *      NO_ENTRY только если SL пробит без касания [entryMin, entryMax];
 *  (б) цена входа: если достигнута entryMid -> entryMid, иначе достигнутый край зоны, риск/R пересчитываются от fillPrice.
 * В режиме "optimistic" (старый расчёт): SL до проверки зоны входа отменяет сетап (NO_ENTRY), вход всегда по entryMid.
 */
export function simulateSetupForward(params: SimulateSetupParams): SimulateSetupResult {
  const {
    candles,
    signalIdx,
    direction,
    entryMin,
    entryMax,
    entryMid,
    sl,
    tp1,
    tp2,
    tp3,
    riskR,
    spread,
    commission,
    maxEntryWaitBars = 12,
    maxHoldBars = 48,
    mode = "realistic"
  } = params;

  const isLong = direction === "LONG";
  const zMin = Math.min(entryMin, entryMax);
  const zMax = Math.max(entryMin, entryMax);

  let triggered = false;
  let triggerIdx = -1;
  let fillPrice = entryMid;
  let effectiveRiskR = Math.max(1e-6, riskR);

  const waitEnd = Math.min(candles.length - 1, signalIdx + maxEntryWaitBars);
  for (let j = signalIdx + 1; j <= waitEnd; j++) {
    const bar = candles[j];
    const touched = bar.high >= zMin && bar.low <= zMax;
    const hitSlOnWaitBar = isLong ? bar.low <= sl : bar.high >= sl;

    if (mode === "optimistic") {
      if (hitSlOnWaitBar) {
        return {
          outcome: "NO_ENTRY",
          hitTp1: false,
          hitTp2: false,
          hitTp3: false,
          pnlR: 0,
          barsHeld: j - signalIdx,
          exitBarIdx: j,
          fillPrice: null,
          actualRiskR: riskR
        };
      }
      if (touched) {
        triggered = true;
        triggerIdx = j;
        fillPrice = entryMid;
        effectiveRiskR = Math.max(1e-6, riskR);
        const firstHit = resolveBarOutcome({ high: bar.high, low: bar.low }, direction, sl, tp1);
        if (firstHit.hitSl) {
          const fr = (spread + commission) / effectiveRiskR;
          return {
            outcome: "LOSS_SL",
            hitTp1: false,
            hitTp2: false,
            hitTp3: false,
            pnlR: Number((-1 - fr).toFixed(4)),
            barsHeld: 1,
            exitBarIdx: j,
            fillPrice,
            actualRiskR: effectiveRiskR
          };
        }
        break;
      }
      continue;
    }

    // Режим "realistic" (8.7б):
    // 1) Сначала проверяем касание зоны входа
    if (touched) {
      triggered = true;
      triggerIdx = j;

      if (bar.low <= entryMid && bar.high >= entryMid) {
        fillPrice = entryMid;
      } else if (bar.low > entryMid) {
        fillPrice = bar.high >= zMax ? zMax : Math.min(zMax, Math.max(zMin, bar.open));
      } else {
        fillPrice = bar.low <= zMin ? zMin : Math.min(zMax, Math.max(zMin, bar.open));
      }

      effectiveRiskR = isLong ? fillPrice - sl : sl - fillPrice;
      if (!(effectiveRiskR > 1e-6)) {
        const denom = Math.max(1e-6, riskR);
        const fr = (spread + commission) / denom;
        return {
          outcome: "LOSS_SL",
          hitTp1: false,
          hitTp2: false,
          hitTp3: false,
          pnlR: Number((-1 - fr).toFixed(4)),
          barsHeld: 1,
          exitBarIdx: j,
          fillPrice,
          actualRiskR: denom
        };
      }

      const firstHit = resolveBarOutcome({ high: bar.high, low: bar.low }, direction, sl, tp1);
      if (hitSlOnWaitBar || firstHit.hitSl) {
        const fr = (spread + commission) / effectiveRiskR;
        return {
          outcome: "LOSS_SL",
          hitTp1: false,
          hitTp2: false,
          hitTp3: false,
          pnlR: Number((-1 - fr).toFixed(4)),
          barsHeld: 1,
          exitBarIdx: j,
          fillPrice,
          actualRiskR: effectiveRiskR
        };
      }
      break;
    }

    // 2) Только если зона входа не достигнута, пробой SL отменяет лимитный сетап
    if (hitSlOnWaitBar) {
      return {
        outcome: "NO_ENTRY",
        hitTp1: false,
        hitTp2: false,
        hitTp3: false,
        pnlR: 0,
        barsHeld: j - signalIdx,
        exitBarIdx: j,
        fillPrice: null,
        actualRiskR: riskR
      };
    }
  }

  if (!triggered) {
    return {
      outcome: "NO_ENTRY",
      hitTp1: false,
      hitTp2: false,
      hitTp3: false,
      pnlR: 0,
      barsHeld: Math.max(0, waitEnd - signalIdx),
      exitBarIdx: waitEnd,
      fillPrice: null,
      actualRiskR: riskR
    };
  }

  const frictionR = (spread + commission) / Math.max(1e-6, effectiveRiskR);
  let activeSl = sl;
  let hitTp1 = false;
  let hitTp2 = false;
  let hitTp3 = false;
  const holdEnd = Math.min(candles.length - 1, triggerIdx + maxHoldBars);

  for (let j = triggerIdx + 1; j <= holdEnd; j++) {
    const bar = candles[j];
    const currentTarget = !hitTp1
      ? tp1
      : !hitTp2 && tp2 !== null
      ? tp2
      : !hitTp3 && tp3 !== null
      ? tp3
      : tp2 ?? tp1;

    const hit = resolveBarOutcome({ high: bar.high, low: bar.low }, direction, activeSl, currentTarget);

    if (hit.hitSl) {
      if (!hitTp1) {
        return {
          outcome: "LOSS_SL",
          hitTp1: false,
          hitTp2: false,
          hitTp3: false,
          pnlR: Number((-1 - frictionR).toFixed(4)),
          barsHeld: j - triggerIdx,
          exitBarIdx: j,
          fillPrice,
          actualRiskR: effectiveRiskR
        };
      }
      const tp1R = (isLong ? tp1 - fillPrice : fillPrice - tp1) / Math.max(1e-6, effectiveRiskR);
      const realized = 0.5 * tp1R - frictionR;
      return {
        outcome: Math.abs(realized) < 0.1 ? "BE" : "WIN_TP1",
        hitTp1: true,
        hitTp2: false,
        hitTp3: false,
        pnlR: Number(realized.toFixed(4)),
        barsHeld: j - triggerIdx,
        exitBarIdx: j,
        fillPrice,
        actualRiskR: effectiveRiskR
      };
    }

    if (hit.hitTp1) {
      if (!hitTp1) {
        hitTp1 = true;
        if (tp2 === null) {
          const tp1R = (isLong ? tp1 - fillPrice : fillPrice - tp1) / Math.max(1e-6, effectiveRiskR);
          const realized = tp1R - frictionR;
          return {
            outcome: Math.abs(realized) < 0.1 ? "BE" : "WIN_TP1",
            hitTp1: true,
            hitTp2: false,
            hitTp3: false,
            pnlR: Number(realized.toFixed(4)),
            barsHeld: j - triggerIdx,
            exitBarIdx: j,
            fillPrice,
            actualRiskR: effectiveRiskR
          };
        }
        activeSl = fillPrice;
        continue;
      }
      if (!hitTp2 && tp2 !== null) {
        hitTp2 = true;
        if (tp3 === null) {
          const tp1R = (isLong ? tp1 - fillPrice : fillPrice - tp1) / Math.max(1e-6, effectiveRiskR);
          const tp2R = (isLong ? tp2 - fillPrice : fillPrice - tp2) / Math.max(1e-6, effectiveRiskR);
          const realized = 0.5 * tp1R + 0.5 * tp2R - frictionR;
          return {
            outcome: Math.abs(realized) < 0.1 ? "BE" : "WIN_TP2",
            hitTp1: true,
            hitTp2: true,
            hitTp3: false,
            pnlR: Number(realized.toFixed(4)),
            barsHeld: j - triggerIdx,
            exitBarIdx: j,
            fillPrice,
            actualRiskR: effectiveRiskR
          };
        }
        activeSl = tp1;
        continue;
      }
      if (!hitTp3 && tp3 !== null) {
        hitTp3 = true;
        const tp1R = (isLong ? tp1 - fillPrice : fillPrice - tp1) / Math.max(1e-6, effectiveRiskR);
        const tp2R = tp2 !== null ? (isLong ? tp2 - fillPrice : fillPrice - tp2) / Math.max(1e-6, effectiveRiskR) : tp1R;
        const tp3R = (isLong ? tp3 - fillPrice : fillPrice - tp3) / Math.max(1e-6, effectiveRiskR);
        const realized = 0.4 * tp1R + 0.4 * tp2R + 0.2 * tp3R - frictionR;
        return {
          outcome: "WIN_TP3",
          hitTp1: true,
          hitTp2: true,
          hitTp3: true,
          pnlR: Number(realized.toFixed(4)),
          barsHeld: j - triggerIdx,
          exitBarIdx: j,
          fillPrice,
          actualRiskR: effectiveRiskR
        };
      }
    }
  }

  const endBar = candles[holdEnd];
  const rawMove = isLong ? endBar.close - fillPrice : fillPrice - endBar.close;
  const openR = rawMove / Math.max(1e-6, effectiveRiskR);
  const tp1R = (isLong ? tp1 - fillPrice : fillPrice - tp1) / Math.max(1e-6, effectiveRiskR);
  const realized = hitTp1 ? 0.5 * tp1R + 0.5 * openR - frictionR : openR - frictionR;

  return {
    outcome: Math.abs(realized) < 0.1 ? "BE" : "EXPIRED",
    hitTp1,
    hitTp2,
    hitTp3,
    pnlR: Number(realized.toFixed(4)),
    barsHeld: Math.max(0, holdEnd - triggerIdx),
    exitBarIdx: holdEnd,
    fillPrice,
    actualRiskR: effectiveRiskR
  };
}

export function computeExpectancyCi95(values: number[]): ExpectancyCi95 {
  const n = values.length;
  if (n === 0) {
    return {
      meanR: 0,
      stdR: 0,
      ci95LowR: 0,
      ci95HighR: 0,
      statisticallySignificant: false,
      warning: "статистически не значимо (n = 0 < 100)"
    };
  }
  const mean = values.reduce((s, v) => s + v, 0) / n;
  const variance = n > 1 ? values.reduce((s, v) => s + (v - mean) ** 2, 0) / (n - 1) : 0;
  const std = Math.sqrt(Math.max(0, variance));
  const margin = n > 1 ? (1.96 * std) / Math.sqrt(n) : 0;
  const sig = n >= 100;
  return {
    meanR: Number(mean.toFixed(3)),
    stdR: Number(std.toFixed(3)),
    ci95LowR: Number((mean - margin).toFixed(3)),
    ci95HighR: Number((mean + margin).toFixed(3)),
    statisticallySignificant: sig,
    warning: sig ? null : `статистически не значимо (n = ${n} < 100)`
  };
}

function quantile(sorted: number[], q: number): number {
  if (sorted.length === 0) return 0;
  const pos = (sorted.length - 1) * q;
  const base = Math.floor(pos);
  const rest = pos - base;
  if (sorted[base + 1] !== undefined) {
    return sorted[base] + rest * (sorted[base + 1] - sorted[base]);
  }
  return sorted[base];
}

function summarizeTrades(name: string, trades: BacktestTradeRecord[]): StrategySummaryStats {
  const executed = trades.filter(t => t.outcome !== "NO_ENTRY");
  const n = executed.length;
  const longCount = trades.filter(t => t.direction === "LONG").length;
  const shortCount = trades.filter(t => t.direction === "SHORT").length;
  const totalDir = longCount + shortCount;

  const tp1Hits = executed.filter(t => t.hitTp1).length;
  const tp2Hits = executed.filter(t => t.hitTp2).length;
  const tp3Hits = executed.filter(t => t.hitTp3).length;
  const slHits = executed.filter(t => t.outcome === "LOSS_SL").length;
  const beHits = executed.filter(t => t.outcome === "BE" || Math.abs(t.pnlR) < 0.1).length;

  let grossPos = 0;
  let grossNeg = 0;
  let cumR = 0;
  let peakR = 0;
  let maxDd = 0;

  for (const t of executed) {
    if (t.pnlR > 0) grossPos += t.pnlR;
    else if (t.pnlR < 0) grossNeg += Math.abs(t.pnlR);
    cumR += t.pnlR;
    if (cumR > peakR) peakR = cumR;
    const dd = peakR - cumR;
    if (dd > maxDd) maxDd = dd;
  }

  const pf = grossNeg > 0 ? grossPos / grossNeg : grossPos > 0 ? 99.99 : 0;
  const ci95 = computeExpectancyCi95(executed.map(t => t.pnlR));

  const optHasData = trades.some(t => t.optimisticOutcome !== undefined);
  let optimistic: StrategySummaryStats["optimistic"] | undefined;
  if (optHasData) {
    const optExecuted = trades.filter(t => t.optimisticOutcome && t.optimisticOutcome !== "NO_ENTRY");
    const optCi = computeExpectancyCi95(optExecuted.map(t => t.optimisticPnlR ?? 0));
    const optSl = optExecuted.filter(t => t.optimisticOutcome === "LOSS_SL").length;
    const optTp1 = optExecuted.filter(t => t.optimisticHitTp1).length;
    optimistic = {
      executedTrades: optExecuted.length,
      slRatePct: optExecuted.length > 0 ? Number(((optSl / optExecuted.length) * 100).toFixed(2)) : 0,
      tp1HitRatePct: optExecuted.length > 0 ? Number(((optTp1 / optExecuted.length) * 100).toFixed(2)) : 0,
      expectancyR: optCi.meanR,
      ci95: optCi,
      biasDeltaR: Number((optCi.meanR - ci95.meanR).toFixed(3))
    };
  }

  return {
    name,
    setups: trades.length,
    executedTrades: n,
    longCount,
    shortCount,
    longPct: totalDir > 0 ? Number(((longCount / totalDir) * 100).toFixed(2)) : 0,
    tp1HitRatePct: n > 0 ? Number(((tp1Hits / n) * 100).toFixed(2)) : 0,
    tp2HitRatePct: n > 0 ? Number(((tp2Hits / n) * 100).toFixed(2)) : 0,
    tp3HitRatePct: n > 0 ? Number(((tp3Hits / n) * 100).toFixed(2)) : 0,
    slRatePct: n > 0 ? Number(((slHits / n) * 100).toFixed(2)) : 0,
    beRatePct: n > 0 ? Number(((beHits / n) * 100).toFixed(2)) : 0,
    expectancyR: ci95.meanR,
    ci95,
    profitFactor: Number(pf.toFixed(2)),
    maxDrawdownR: Number(maxDd.toFixed(2)),
    totalR: Number(cumR.toFixed(2)),
    ...(optimistic ? { optimistic } : {})
  };
}

function buildLagMetrics(trades: BacktestTradeRecord[]): LagMetrics {
  const pastCount = trades.filter(t => t.pastTp1AtCreation).length;
  const dists = trades.map(t => t.entryDistAtr).filter(Number.isFinite).sort((a, b) => a - b);
  return {
    signalsTotal: trades.length,
    pastTp1AtCreationCount: pastCount,
    pastTp1AtCreationPct: trades.length > 0 ? Number(((pastCount / trades.length) * 100).toFixed(2)) : 0,
    medianEntryDistAtr: Number(quantile(dists, 0.5).toFixed(3)),
    p90EntryDistAtr: Number(quantile(dists, 0.9).toFixed(3))
  };
}

function buildCalibrationTable(trades: BacktestTradeRecord[]): ScoreCalibrationRow[] {
  const executed = trades.filter(t => t.outcome !== "NO_ENTRY");
  const rows: ScoreCalibrationRow[] = [];
  for (let b = 0; b < 10; b++) {
    const minS = Number((b * 0.1).toFixed(1));
    const maxS = Number(((b + 1) * 0.1).toFixed(1));
    const isLast = b === 9;
    const inBucket = executed.filter(
      t => t.scoreNet >= minS && (isLast ? t.scoreNet <= maxS + 1e-9 : t.scoreNet < maxS)
    );
    const tp1Hits = inBucket.filter(t => t.hitTp1).length;
    rows.push({
      bucket: `${minS.toFixed(1)}-${maxS.toFixed(1)}`,
      minScoreNet: minS,
      maxScoreNet: maxS,
      observations: inBucket.length,
      tp1Hits,
      tp1FrequencyPct: inBucket.length > 0 ? Number(((tp1Hits / inBucket.length) * 100).toFixed(2)) : null
    });
  }
  return rows;
}

function buildSymEquilibriumGex(history: BacktestCandle[], price: number, atr: number) {
  const last25 = history.slice(-25);
  const hi25 = Math.max(...last25.map(x => x.high));
  const lo25 = Math.min(...last25.map(x => x.low));
  const mid25 = (hi25 + lo25) / 2;
  const halfSpan = (hi25 - lo25) / 2;
  const offset = Math.max(0.8 * atr, 0.65 * halfSpan);
  return {
    spotPrice: price,
    putWall: Number((mid25 - offset).toFixed(2)),
    callWall: Number((mid25 + offset).toFixed(2)),
    gammaFlip: mid25,
    totalNetGex: 1000,
    regime: "+GAMMA",
    gexQuality: "live" as const
  };
}

function computeWilsonCiPct(wins: number, n: number, z = 1.96): { lowerPct: number; upperPct: number } {
  if (!Number.isFinite(n) || n <= 0) return { lowerPct: 0, upperPct: 0 };
  const p = Math.max(0, Math.min(n, wins)) / n;
  const z2 = z * z;
  const denom = 1 + z2 / n;
  const center = (p + z2 / (2 * n)) / denom;
  const margin = (z * Math.sqrt((p * (1 - p) + z2 / (4 * n)) / n)) / denom;
  return {
    lowerPct: Number((Math.max(0, center - margin) * 100).toFixed(1)),
    upperPct: Number((Math.min(1, center + margin) * 100).toFixed(1))
  };
}

function aggregateM15ToH1(candles: BacktestCandle[]): BacktestCandle[] {
  const out: BacktestCandle[] = [];
  for (const c of candles) {
    const bucketTime = Math.floor(c.time / 3600_000) * 3600_000;
    const prev = out[out.length - 1];
    if (prev && prev.time === bucketTime) {
      prev.high = Math.max(prev.high, c.high);
      prev.low = Math.min(prev.low, c.low);
      prev.close = c.close;
      prev.volume += c.volume;
    } else {
      out.push({
        time: bucketTime,
        open: c.open,
        high: c.high,
        low: c.low,
        close: c.close,
        volume: c.volume
      });
    }
  }
  return out;
}

function summarizeBenchmarkTrades(
  key: string,
  label: string,
  trades: BacktestTradeRecord[],
  allBarsInSlice: BacktestCandle[],
  symbol: string,
  geometryChangesWhileAlive: number
): BenchmarkRowStats {
  const summary = summarizeTrades(label, trades);
  const executed = trades.filter((t) => t.outcome !== "NO_ENTRY");
  const wins = executed.filter((t) => t.hitTp1 || t.pnlR > 0.1).length;
  const losses = executed.filter((t) => t.outcome === "LOSS_SL" || t.pnlR < -0.1).length;
  const be = Math.max(0, executed.length - wins - losses);
  const winLossN = wins + losses;
  const winRatePct = winLossN > 0 ? Number(((wins / winLossN) * 100).toFixed(1)) : 0;
  const wilsonCi = computeWilsonCiPct(wins, winLossN);

  const daySet = new Set(allBarsInSlice.map((b) => getTradingDayKey(b.time, symbol)));
  const activeDaySet = new Set(trades.map((t) => getTradingDayKey(t.time, symbol)));
  const totalTradingDays = daySet.size;
  const daysWithSetup = activeDaySet.size;
  const daysWithSetupPct = totalTradingDays > 0 ? Number(((daysWithSetup / totalTradingDays) * 100).toFixed(1)) : 0;
  const avgSetupsPerActiveDay = daysWithSetup > 0 ? Number((trades.length / daysWithSetup).toFixed(2)) : 0;

  const ciLow = summary.ci95.ci95LowR;
  const ciHigh = summary.ci95.ci95HighR;
  const ciEdgeConfirmed = executed.length >= 30 && ciLow > 0;
  const edgeNote =
    executed.length < 30
      ? "мало данных (<30) — преимущество не подтверждено"
      : ciLow > 0
      ? "преимущество подтверждено (ДИ > 0)"
      : "преимущество не подтверждено (ДИ включает 0)";

  return {
    key,
    label,
    tradesCount: trades.length,
    executedTrades: executed.length,
    wins,
    losses,
    be,
    winRatePct,
    wilsonCi,
    expectancyR: summary.expectancyR,
    ci95LowR: ciLow,
    ci95HighR: ciHigh,
    ciEdgeConfirmed,
    edgeNote,
    profitFactor: summary.profitFactor,
    maxDrawdownR: summary.maxDrawdownR,
    coverage: {
      totalTradingDays,
      daysWithSetup,
      daysWithSetupPct,
      avgSetupsPerActiveDay,
      daysWithoutPlanPct: Number((100 - daysWithSetupPct).toFixed(1)),
      geometryChangesWhileAlive
    }
  };
}

export interface RunBacktestOptions {
  csvPath?: string;
  candles?: BacktestCandle[];
  symbol: string;
  timeframe: string;
  spread: number;
  commission: number;
  step?: number;
  oos?: number;
  window?: number;
  minAtr?: number;
  symGex?: boolean;
  thresholds?: { minLayers?: number; minNet?: number; minScore?: number };
  tiers?: SignalTier[];
  scenarios?: DailyScenarioSlug[];
  writeReport?: boolean;
}

export function runOfflineBacktest(opts: RunBacktestOptions) {
  const {
    csvPath = "data/sample.csv",
    symbol,
    timeframe,
    spread,
    commission,
    step = 1,
    oos = 0.3,
    window = 300,
    minAtr,
    symGex = false,
    thresholds,
    tiers,
    scenarios,
    writeReport = true
  } = opts;

  const candles = opts.candles ?? parseCsvCandles(csvPath);
  const ema50 = computeEmaSeries(candles, 50);
  const atrSeries = atrWilderSeries(candles, 14);

  const splitIdx = Math.max(
    90,
    Math.min(candles.length - 10, Math.floor(candles.length * (1 - oos)))
  );

  const ufeTrades: BacktestTradeRecord[] = [];
  const randomTrades: BacktestTradeRecord[] = [];
  const emaTrades: BacktestTradeRecord[] = [];

  let evalBarsTrain = 0;
  let evalBarsOos = 0;
  let l3ActiveTrain = 0;
  let l3ActiveOos = 0;

  const prng = createPrng(20261130);
  const warmup = 80;
  let nextAllowedIdx = warmup;

  for (let i = warmup; i < candles.length - 5; i += step) {
    if (i < nextAllowedIdx) continue;
    const winStart = Math.max(0, i + 1 - window);
    const history = candles.slice(winStart, i + 1);
    const bar = history[history.length - 1];
    const nowMs = bar.time;
    const schedule = getSessionSchedule(new Date(bar.time));
    const adr = computeAdr(history, symbol);
    const preAtr = Number.isFinite(atrSeries[i]) && atrSeries[i] > 0 ? atrSeries[i] : undefined;

    clearUfeAntiFlickerCache();
    const fc = computeUnifiedForecast({
      candles: history,
      symbol,
      timeframe,
      currentPrice: bar.close,
      gexReport: symGex && preAtr ? buildSymEquilibriumGex(history, bar.close, preAtr) : null,
      schedule,
      adr,
      now: nowMs,
      economicEvents: [],
      skipStateTracking: true,
      lastBarClosed: true,
      cacheScope: `bt_${symbol}_${timeframe}_${i}`,
      precomputedAtr: preAtr,
      ...(typeof minAtr === "number" ? { minRiskAtr: minAtr } : {}),
      ...(thresholds ? { thresholds } : {})
    });

    const isOos = i >= splitIdx;
    const l3Layer = fc.permission?.allLayers?.find(l => l.id === "L3");
    const isL3Active = Boolean(l3Layer && l3Layer.active && l3Layer.bias !== "NEUTRAL");
    if (isOos) {
      evalBarsOos += 1;
      if (isL3Active) l3ActiveOos += 1;
    } else {
      evalBarsTrain += 1;
      if (isL3Active) l3ActiveTrain += 1;
    }

    if (fc.direction !== "LONG" && fc.direction !== "SHORT") continue;
    if (!fc.tp1 || fc.riskR <= 0) continue;

    const sim = simulateSetupForward({
      candles,
      signalIdx: i,
      direction: fc.direction,
      entryMin: fc.entryZone[0],
      entryMax: fc.entryZone[1],
      entryMid: fc.entryMid,
      sl: fc.sl,
      tp1: fc.tp1.price,
      tp2: fc.tp2 ? fc.tp2.price : null,
      tp3: fc.tp3 ? fc.tp3.price : null,
      riskR: fc.riskR,
      spread,
      commission,
      mode: "realistic"
    });

    const simOpt = simulateSetupForward({
      candles,
      signalIdx: i,
      direction: fc.direction,
      entryMin: fc.entryZone[0],
      entryMax: fc.entryZone[1],
      entryMid: fc.entryMid,
      sl: fc.sl,
      tp1: fc.tp1.price,
      tp2: fc.tp2 ? fc.tp2.price : null,
      tp3: fc.tp3 ? fc.tp3.price : null,
      riskR: fc.riskR,
      spread,
      commission,
      mode: "optimistic"
    });

    const atrVal = fc.atr > 0 ? fc.atr : preAtr || 1;
    const entryDistAtr = Math.abs(bar.close - fc.entryMid) / atrVal;
    const pastTp1AtCreation =
      fc.direction === "LONG" ? bar.close >= fc.tp1.price : bar.close <= fc.tp1.price;

    const scoreNet = fc.scoreNet ?? fc.permission?.scoreNet ?? fc.permission?.score ?? 0;
    const score = fc.permission?.score ?? 0;

    ufeTrades.push({
      barIndex: i,
      time: nowMs,
      direction: fc.direction,
      score,
      scoreNet,
      entryMid: fc.entryMid,
      fillPrice: sim.fillPrice,
      sl: fc.sl,
      tp1: fc.tp1.price,
      tp2: fc.tp2 ? fc.tp2.price : null,
      tp3: fc.tp3 ? fc.tp3.price : null,
      riskR: fc.riskR,
      actualRiskR: sim.actualRiskR,
      entryDistAtr,
      pastTp1AtCreation,
      outcome: sim.outcome,
      hitTp1: sim.hitTp1,
      hitTp2: sim.hitTp2,
      hitTp3: sim.hitTp3,
      pnlR: sim.pnlR,
      barsHeld: sim.barsHeld,
      optimisticOutcome: simOpt.outcome,
      optimisticPnlR: simOpt.pnlR,
      optimisticHitTp1: simOpt.hitTp1,
      optimisticHitTp2: simOpt.hitTp2,
      optimisticHitTp3: simOpt.hitTp3
    });

    const randDir: "LONG" | "SHORT" = prng() < 0.5 ? "LONG" : "SHORT";
    const tp1Dist = Math.abs(fc.tp1.price - fc.entryMid);
    const tp2Dist = fc.tp2 ? Math.abs(fc.tp2.price - fc.entryMid) : null;
    const tp3Dist = fc.tp3 ? Math.abs(fc.tp3.price - fc.entryMid) : null;

    const makeBaselineLevels = (dir: "LONG" | "SHORT") => {
      const sign = dir === "LONG" ? 1 : -1;
      const entry = bar.close;
      const halfBand = Math.max(0.05, Math.abs(fc.entryZone[1] - fc.entryZone[0]) * 0.5);
      return {
        entryMin: entry - halfBand,
        entryMax: entry + halfBand,
        entryMid: entry,
        sl: entry - sign * fc.riskR,
        tp1: entry + sign * tp1Dist,
        tp2: tp2Dist !== null ? entry + sign * tp2Dist : null,
        tp3: tp3Dist !== null ? entry + sign * tp3Dist : null
      };
    };

    const randLv = makeBaselineLevels(randDir);
    const randSim = simulateSetupForward({
      candles,
      signalIdx: i,
      direction: randDir,
      ...randLv,
      riskR: fc.riskR,
      spread,
      commission,
      mode: "realistic"
    });
    randomTrades.push({
      barIndex: i,
      time: nowMs,
      direction: randDir,
      score,
      scoreNet,
      entryMid: randLv.entryMid,
      fillPrice: randSim.fillPrice,
      sl: randLv.sl,
      tp1: randLv.tp1,
      tp2: randLv.tp2,
      tp3: randLv.tp3,
      riskR: fc.riskR,
      actualRiskR: randSim.actualRiskR,
      entryDistAtr: 0,
      pastTp1AtCreation: false,
      outcome: randSim.outcome,
      hitTp1: randSim.hitTp1,
      hitTp2: randSim.hitTp2,
      hitTp3: randSim.hitTp3,
      pnlR: randSim.pnlR,
      barsHeld: randSim.barsHeld
    });

    const emaVal = ema50[i] ?? bar.close;
    const emaDir: "LONG" | "SHORT" = bar.close >= emaVal ? "LONG" : "SHORT";
    const emaLv = makeBaselineLevels(emaDir);
    const emaSim = simulateSetupForward({
      candles,
      signalIdx: i,
      direction: emaDir,
      ...emaLv,
      riskR: fc.riskR,
      spread,
      commission,
      mode: "realistic"
    });
    emaTrades.push({
      barIndex: i,
      time: nowMs,
      direction: emaDir,
      score,
      scoreNet,
      entryMid: emaLv.entryMid,
      fillPrice: emaSim.fillPrice,
      sl: emaLv.sl,
      tp1: emaLv.tp1,
      tp2: emaLv.tp2,
      tp3: emaLv.tp3,
      riskR: fc.riskR,
      actualRiskR: emaSim.actualRiskR,
      entryDistAtr: 0,
      pastTp1AtCreation: false,
      outcome: emaSim.outcome,
      hitTp1: emaSim.hitTp1,
      hitTp2: emaSim.hitTp2,
      hitTp3: emaSim.hitTp3,
      pnlR: emaSim.pnlR,
      barsHeld: emaSim.barsHeld
    });

    nextAllowedIdx = Math.max(i + Math.max(3, step), sim.exitBarIdx + 1);
  }

  const makeSplitReport = (
    label: string,
    uList: BacktestTradeRecord[],
    rList: BacktestTradeRecord[],
    eList: BacktestTradeRecord[],
    barsEvaluated: number,
    l3ActiveBars: number
  ): SplitStatsReport => ({
    label,
    barsEvaluated,
    l3ActiveBars,
    l3ActivePct: barsEvaluated > 0 ? Number(((l3ActiveBars / barsEvaluated) * 100).toFixed(2)) : 0,
    lag: buildLagMetrics(uList),
    summary: summarizeTrades(`QUANTEX UFE (${label})`, uList),
    baselines: {
      randomDirection: summarizeTrades("Baseline: Случайное направление", rList),
      ema50Trend: summarizeTrades("Baseline: Всегда по тренду EMA(50)", eList)
    },
    calibrationByScoreNet: buildCalibrationTable(uList)
  });

  const trainUfe = ufeTrades.filter(t => t.barIndex < splitIdx);
  const oosUfe = ufeTrades.filter(t => t.barIndex >= splitIdx);
  const trainRand = randomTrades.filter(t => t.barIndex < splitIdx);
  const oosRand = randomTrades.filter(t => t.barIndex >= splitIdx);
  const trainEma = emaTrades.filter(t => t.barIndex < splitIdx);
  const oosEma = emaTrades.filter(t => t.barIndex >= splitIdx);

  const fullSplit = makeSplitReport(
    "Весь период",
    ufeTrades,
    randomTrades,
    emaTrades,
    evalBarsTrain + evalBarsOos,
    l3ActiveTrain + l3ActiveOos
  );
  const trainSplit = makeSplitReport(
    `Train (${Math.round((1 - oos) * 100)}%)`,
    trainUfe,
    trainRand,
    trainEma,
    evalBarsTrain,
    l3ActiveTrain
  );
  const oosSplit = makeSplitReport(
    `OOS Test (${Math.round(oos * 100)}%)`,
    oosUfe,
    oosRand,
    oosEma,
    evalBarsOos,
    l3ActiveOos
  );

  // D1: Независимый прогон по уровням сигналов (A, B, CT) и сценариям (sweep, breakout, poc)
  const warmupBarsSlice = candles.slice(warmup, candles.length - 5);
  const trainBarsSlice = candles.slice(warmup, splitIdx);
  const oosBarsSlice = candles.slice(splitIdx, candles.length - 5);

  const tierReports: Record<string, TierOrScenarioSplitReport> = {};
  if (tiers && tiers.length > 0) {
    for (const targetTier of tiers) {
      const profile: TierProfile = targetTier === "A" ? "strict" : targetTier === "B" ? "balanced" : "wide";
      const scope = `bt_tier_${targetTier}_${symbol}_${timeframe}`;
      clearSetupRecordStore(scope);
      clearCllSetupStore(scope);
      clearUfeAntiFlickerCache();

      const trades: BacktestTradeRecord[] = [];
      let nextAllowed = warmup;
      let prevAliveId: string | undefined;
      let prevGeom: { entryMid: number; sl: number; tp1: number } | null = null;
      let geometryChangesWhileAlive = 0;

      for (let i = warmup; i < candles.length - 5; i += step) {
        const winStart = Math.max(0, i + 1 - window);
        const history = candles.slice(winStart, i + 1);
        const bar = history[history.length - 1];
        const preAtr = Number.isFinite(atrSeries[i]) && atrSeries[i] > 0 ? atrSeries[i] : undefined;
        const htfHistory = targetTier === "CT" ? aggregateM15ToH1(candles.slice(Math.max(0, i + 1 - 600), i + 1)) : undefined;

        const fc = computeUnifiedForecast({
          candles: history,
          htfCandles: htfHistory,
          symbol,
          timeframe,
          currentPrice: bar.close,
          gexReport: symGex && preAtr ? buildSymEquilibriumGex(history, bar.close, preAtr) : null,
          schedule: getSessionSchedule(new Date(bar.time)),
          adr: computeAdr(history, symbol),
          now: bar.time,
          economicEvents: [],
          skipStateTracking: false,
          lastBarClosed: true,
          cacheScope: scope,
          precomputedAtr: preAtr,
          tierProfile: profile,
          ...(typeof minAtr === "number" ? { minRiskAtr: minAtr } : {}),
          ...(thresholds && targetTier === "A" ? { thresholds } : {})
        });

        const hasActiveRec = (fc.direction === "LONG" || fc.direction === "SHORT") && Boolean(fc.setupId);
        if (hasActiveRec && fc.setupId && prevAliveId === fc.setupId && prevGeom) {
          if (
            Math.abs(prevGeom.entryMid - fc.entryMid) > 1e-6 ||
            Math.abs(prevGeom.sl - fc.sl) > 1e-6 ||
            Math.abs(prevGeom.tp1 - (fc.tp1?.price ?? 0)) > 1e-6
          ) {
            geometryChangesWhileAlive++;
          }
        }
        prevAliveId = hasActiveRec ? fc.setupId : undefined;
        prevGeom = hasActiveRec ? { entryMid: fc.entryMid, sl: fc.sl, tp1: fc.tp1.price } : null;

        if (i < nextAllowed) continue;
        if (fc.direction !== "LONG" && fc.direction !== "SHORT") continue;
        if ((fc.tier || "A") !== targetTier) continue;
        if (!fc.tp1 || fc.riskR <= 0) continue;

        const sim = simulateSetupForward({
          candles,
          signalIdx: i,
          direction: fc.direction,
          entryMin: fc.entryZone[0],
          entryMax: fc.entryZone[1],
          entryMid: fc.entryMid,
          sl: fc.sl,
          tp1: fc.tp1.price,
          tp2: fc.tp2 ? fc.tp2.price : null,
          tp3: fc.tp3 ? fc.tp3.price : null,
          riskR: fc.riskR,
          spread,
          commission,
          mode: "realistic"
        });

        const atrVal = fc.atr > 0 ? fc.atr : preAtr || 1;
        trades.push({
          barIndex: i,
          time: bar.time,
          direction: fc.direction,
          score: fc.permission?.score ?? 0,
          scoreNet: fc.scoreNet ?? fc.permission?.scoreNet ?? 0,
          entryMid: fc.entryMid,
          fillPrice: sim.fillPrice,
          sl: fc.sl,
          tp1: fc.tp1.price,
          tp2: fc.tp2 ? fc.tp2.price : null,
          tp3: fc.tp3 ? fc.tp3.price : null,
          riskR: fc.riskR,
          actualRiskR: sim.actualRiskR,
          entryDistAtr: Math.abs(bar.close - fc.entryMid) / atrVal,
          pastTp1AtCreation: fc.direction === "LONG" ? bar.close >= fc.tp1.price : bar.close <= fc.tp1.price,
          outcome: sim.outcome,
          hitTp1: sim.hitTp1,
          hitTp2: sim.hitTp2,
          hitTp3: sim.hitTp3,
          pnlR: sim.pnlR,
          barsHeld: sim.barsHeld
        });
        nextAllowed = Math.max(i + Math.max(3, step), sim.exitBarIdx + 1);
      }

      const tierLabel = targetTier === "A" ? "Tier A (строгий)" : targetTier === "B" ? "Tier B (наблюдение)" : "Tier CT (контртренд)";
      const trainT = trades.filter((t) => t.barIndex < splitIdx);
      const oosT = trades.filter((t) => t.barIndex >= splitIdx);
      tierReports[targetTier] = {
        key: targetTier,
        label: tierLabel,
        full: summarizeBenchmarkTrades(targetTier, tierLabel, trades, warmupBarsSlice, symbol, geometryChangesWhileAlive),
        train: summarizeBenchmarkTrades(targetTier, `${tierLabel} [Train]`, trainT, trainBarsSlice, symbol, geometryChangesWhileAlive),
        oos: summarizeBenchmarkTrades(targetTier, `${tierLabel} [OOS]`, oosT, oosBarsSlice, symbol, geometryChangesWhileAlive)
      };
    }
  }

  const scenarioReports: Record<string, TierOrScenarioSplitReport> = {};
  if (scenarios && scenarios.length > 0) {
    for (const slug of scenarios) {
      const scope = `bt_sc_${slug}_${symbol}_${timeframe}`;
      clearDailyPlanStore(scope);
      const trades: BacktestTradeRecord[] = [];
      let lastTriggeredBarTime = -1;
      let prevKey = "";
      let prevGeom: { entryMid: number; sl: number; tp1: number } | null = null;
      let geometryChangesWhileAlive = 0;

      for (let i = warmup; i < candles.length - 5; i += step) {
        const winStart = Math.max(0, i + 1 - Math.max(window, 350));
        const history = candles.slice(winStart, i + 1);
        const bar = history[history.length - 1];

        const plan = computeDailyPlan({
          candles: history,
          symbol,
          timeframe,
          schedule: getSessionSchedule(new Date(bar.time)),
          currentPrice: bar.close,
          now: bar.time,
          lastBarClosed: true,
          cacheScope: scope,
          enabledScenarios: [slug],
          skipPersistence: true
        });

        const sc = plan.activeScenario;
        const curKey = sc ? `${plan.planId}::${sc.triggeredBarTime}` : "";
        if (sc && curKey === prevKey && prevGeom) {
          if (
            Math.abs(prevGeom.entryMid - sc.entryMid) > 1e-6 ||
            Math.abs(prevGeom.sl - sc.sl) > 1e-6 ||
            Math.abs(prevGeom.tp1 - sc.tp1.price) > 1e-6
          ) {
            geometryChangesWhileAlive++;
          }
        }
        prevKey = curKey;
        prevGeom = sc ? { entryMid: sc.entryMid, sl: sc.sl, tp1: sc.tp1.price } : null;

        if (!sc || sc.triggeredBarTime <= lastTriggeredBarTime) continue;
        lastTriggeredBarTime = sc.triggeredBarTime;

        const sim = simulateSetupForward({
          candles,
          signalIdx: i,
          direction: sc.direction,
          entryMin: sc.entryZone[0],
          entryMax: sc.entryZone[1],
          entryMid: sc.entryMid,
          sl: sc.sl,
          tp1: sc.tp1.price,
          tp2: sc.tp2 ? sc.tp2.price : null,
          tp3: null,
          riskR: sc.riskR,
          spread,
          commission,
          mode: "realistic"
        });

        const preAtr = Number.isFinite(atrSeries[i]) && atrSeries[i] > 0 ? atrSeries[i] : 1;
        trades.push({
          barIndex: i,
          time: bar.time,
          direction: sc.direction,
          score: 0.65,
          scoreNet: 0.45,
          entryMid: sc.entryMid,
          fillPrice: sim.fillPrice,
          sl: sc.sl,
          tp1: sc.tp1.price,
          tp2: sc.tp2 ? sc.tp2.price : null,
          tp3: null,
          riskR: sc.riskR,
          actualRiskR: sim.actualRiskR,
          entryDistAtr: Math.abs(bar.close - sc.entryMid) / preAtr,
          pastTp1AtCreation: sc.direction === "LONG" ? bar.close >= sc.tp1.price : bar.close <= sc.tp1.price,
          outcome: sim.outcome,
          hitTp1: sim.hitTp1,
          hitTp2: sim.hitTp2,
          hitTp3: sim.hitTp3,
          pnlR: sim.pnlR,
          barsHeld: sim.barsHeld
        });
      }

      const scLabel =
        slug === "sweep"
          ? "Сценарий 1 (Sweep)"
          : slug === "breakout"
          ? "Сценарий 2 (Breakout)"
          : "Сценарий 3 (POC/VA)";
      const trainT = trades.filter((t) => t.barIndex < splitIdx);
      const oosT = trades.filter((t) => t.barIndex >= splitIdx);
      scenarioReports[slug] = {
        key: slug,
        label: scLabel,
        full: summarizeBenchmarkTrades(slug, scLabel, trades, warmupBarsSlice, symbol, geometryChangesWhileAlive),
        train: summarizeBenchmarkTrades(slug, `${scLabel} [Train]`, trainT, trainBarsSlice, symbol, geometryChangesWhileAlive),
        oos: summarizeBenchmarkTrades(slug, `${scLabel} [OOS]`, oosT, oosBarsSlice, symbol, geometryChangesWhileAlive)
      };
    }
  }

  // Объединённое покрытие дней (все активные уровни/сценарии vs общий UFE)
  const combinedActiveDays = new Set<string>(ufeTrades.map((t) => getTradingDayKey(t.time, symbol)));
  const totalTradingDaysAll = new Set(warmupBarsSlice.map((b) => getTradingDayKey(b.time, symbol))).size;
  const coverageSummary = {
    totalTradingDays: totalTradingDaysAll,
    baseUfeDaysWithSetup: combinedActiveDays.size,
    baseUfeDaysPct: totalTradingDaysAll > 0 ? Number(((combinedActiveDays.size / totalTradingDaysAll) * 100).toFixed(1)) : 0,
    tiersActive: Object.keys(tierReports),
    scenariosActive: Object.keys(scenarioReports)
  };

  const report = {
    generatedAt: new Date().toISOString(),
    symbol,
    timeframe,
    csvPath,
    barsTotal: candles.length,
    splitBarIndex: splitIdx,
    params: {
      spread,
      commission,
      step,
      oos,
      window,
      minAtr: minAtr ?? RISK_LIMITS.minAtr,
      thresholds: thresholds ?? CONFLUENCE_THRESHOLDS,
      symGex,
      tiers: tiers ?? null,
      scenarios: scenarios ?? null
    },
    summary: fullSplit.summary,
    baselines: fullSplit.baselines,
    calibrationByScoreNet: fullSplit.calibrationByScoreNet,
    splits: {
      full: fullSplit,
      train: trainSplit,
      oos: oosSplit
    },
    ...(Object.keys(tierReports).length > 0 ? { tierReports } : {}),
    ...(Object.keys(scenarioReports).length > 0 ? { scenarioReports } : {}),
    coverageSummary,
    tradesCount: ufeTrades.length
  };

  let outPath = "";
  if (writeReport) {
    const reportsDir = path.resolve(process.cwd(), "reports");
    if (!fs.existsSync(reportsDir)) {
      fs.mkdirSync(reportsDir, { recursive: true });
    }
    outPath = path.join(reportsDir, `backtest_${symbol}_${timeframe}.json`);
    fs.writeFileSync(outPath, JSON.stringify(report, null, 2), "utf8");
  }

  return { report, outPath, trades: ufeTrades };
}

export function runMinAtrGrid(opts: Omit<RunBacktestOptions, "minAtr" | "writeReport">): {
  rows: MinAtrGridRow[];
  bestByTrain: number;
  bestByOos: number;
} {
  const values = [0.6, 0.8, 1.0, 1.2];
  const rows: MinAtrGridRow[] = [];

  for (const minAtr of values) {
    const { report } = runOfflineBacktest({ ...opts, minAtr, writeReport: false });
    const tr = report.splits.train.summary;
    const oos = report.splits.oos.summary;
    rows.push({
      minAtr,
      train: {
        setups: tr.setups,
        executed: tr.executedTrades,
        slRatePct: tr.slRatePct,
        expectancyR: tr.expectancyR,
        ci95LowR: tr.ci95.ci95LowR,
        ci95HighR: tr.ci95.ci95HighR,
        statisticallySignificant: tr.ci95.statisticallySignificant
      },
      oos: {
        setups: oos.setups,
        executed: oos.executedTrades,
        slRatePct: oos.slRatePct,
        expectancyR: oos.expectancyR,
        ci95LowR: oos.ci95.ci95LowR,
        ci95HighR: oos.ci95.ci95HighR,
        statisticallySignificant: oos.ci95.statisticallySignificant
      }
    });
  }

  const bestByTrain = [...rows].sort((a, b) => b.train.expectancyR - a.train.expectancyR)[0]?.minAtr ?? 0.6;
  const bestByOos = [...rows].sort((a, b) => b.oos.expectancyR - a.oos.expectancyR)[0]?.minAtr ?? 0.6;
  return { rows, bestByTrain, bestByOos };
}

function formatSplitBlock(split: SplitStatsReport) {
  const s = split.summary;
  const ci = `[${s.ci95.ci95LowR.toFixed(3)}, ${s.ci95.ci95HighR.toFixed(3)}]`;
  const sigNote = s.ci95.statisticallySignificant ? "" : ` | ⚠️ ${s.ci95.warning}`;
  console.log(`\n📌 РАЗДЕЛ: ${split.label} (оценено баров=${split.barsEvaluated}, L3 активен=${split.l3ActivePct.toFixed(2)}%)`);
  console.log(
    `   Запаздывание при создании: за TP1=${split.lag.pastTp1AtCreationPct.toFixed(2)}% (${split.lag.pastTp1AtCreationCount}/${split.lag.signalsTotal}), медиана |close-entryMid|=${split.lag.medianEntryDistAtr.toFixed(3)} ATR (p90=${split.lag.p90EntryDistAtr.toFixed(3)} ATR)`
  );
  console.log(
    `   Направление: LONG=${s.longCount}, SHORT=${s.shortCount} (LONG=${s.longPct.toFixed(2)}%)`
  );
  console.log(
    `   • Исправленный (8.7б): сетапы=${s.setups} (входов=${s.executedTrades}) | SL=${s.slRatePct.toFixed(1)}% | TP1=${s.tp1HitRatePct.toFixed(1)}% | E=${s.expectancyR.toFixed(3)}R | 95% ДИ=${ci} | PF=${s.profitFactor.toFixed(2)} | MaxDD=${s.maxDrawdownR.toFixed(2)}R${sigNote}`
  );
  if (s.optimistic) {
    const opt = s.optimistic;
    const oci = `[${opt.ci95.ci95LowR.toFixed(3)}, ${opt.ci95.ci95HighR.toFixed(3)}]`;
    console.log(
      `   • Оптимистичный (legacy):                  входов=${opt.executedTrades}  | SL=${opt.slRatePct.toFixed(1)}% | TP1=${opt.tp1HitRatePct.toFixed(1)}% | E=${opt.expectancyR.toFixed(3)}R | 95% ДИ=${oci} | Смещение=${opt.biasDeltaR >= 0 ? "+" : ""}${opt.biasDeltaR.toFixed(3)}R`
    );
  }
  for (const b of [split.baselines.randomDirection, split.baselines.ema50Trend]) {
    console.log(
      `   • ${b.name.padEnd(36)} | входов=${b.executedTrades} | SL=${b.slRatePct.toFixed(1)}% | TP1=${b.tp1HitRatePct.toFixed(1)}% | E=${b.expectancyR.toFixed(3)}R | PF=${b.profitFactor.toFixed(2)}`
    );
  }
}

const isCliEntry = process.argv[1]?.endsWith("backtest.ts");
if (isCliEntry) {
  const args = parseCliArgs(process.argv);

  if (args.gridMinAtr) {
    const grid = runMinAtrGrid(args);
    console.log(`\n═══════════════════════════════════════════════════════════════════════════`);
    console.log(`🔬 СЕТКА minAtr НА ${args.csvPath} (${args.symbol} [${args.timeframe}], OOS=${Math.round(args.oos * 100)}%, step=${args.step})`);
    console.log(`   minAtr | Train n (SL%) | Train E [95% ДИ]          | OOS n (SL%) | OOS E [95% ДИ]`);
    for (const r of grid.rows) {
      const trStr = `${r.train.expectancyR.toFixed(3)}R [${r.train.ci95LowR.toFixed(3)}, ${r.train.ci95HighR.toFixed(3)}]`;
      const oosStr = `${r.oos.expectancyR.toFixed(3)}R [${r.oos.ci95LowR.toFixed(3)}, ${r.oos.ci95HighR.toFixed(3)}]`;
      console.log(
        `   ${r.minAtr.toFixed(1).padEnd(6)} | ${String(r.train.executed).padStart(4)} (${r.train.slRatePct.toFixed(1).padStart(5)}%) | ${trStr.padEnd(25)} | ${String(r.oos.executed).padStart(4)} (${r.oos.slRatePct.toFixed(1).padStart(5)}%) | ${oosStr}`
      );
    }
    console.log(`   Лучший на Train: ${grid.bestByTrain.toFixed(1)}, лучший на OOS: ${grid.bestByOos.toFixed(1)}`);
    console.log(`═══════════════════════════════════════════════════════════════════════════\n`);
  }

  const { report, outPath } = runOfflineBacktest(args);

  console.log(`\n═══════════════════════════════════════════════════════════════════════════`);
  console.log(`📊 QUANTEX WALK-FORWARD BACKTEST: ${report.symbol} [${report.timeframe}] (${report.barsTotal} баров)`);
  console.log(
    `   Параметры: spread=${report.params.spread}, commission=${report.params.commission}, step=${report.params.step}, window=${report.params.window}, oos=${report.params.oos}, minAtr=${report.params.minAtr}`
  );
  console.log(`───────────────────────────────────────────────────────────────────────────`);
  formatSplitBlock(report.splits.full);
  formatSplitBlock(report.splits.train);
  formatSplitBlock(report.splits.oos);
  console.log(`───────────────────────────────────────────────────────────────────────────`);
  console.log(`📈 ТАБЛИЦА КАЛИБРОВКИ ПО scoreNet (шаг 0.1, весь период):`);
  console.log(`   Корзина   | Наблюдений | TP1 попаданий | Реальная частота TP1`);
  for (const row of report.calibrationByScoreNet) {
    const freqStr = row.tp1FrequencyPct !== null ? `${row.tp1FrequencyPct.toFixed(1)}%` : "н/д";
    console.log(
      `   ${row.bucket.padEnd(9)} | ${String(row.observations).padStart(10)} | ${String(row.tp1Hits).padStart(13)} | ${freqStr}`
    );
  }
  const printBenchRows = (title: string, rowsObj?: Record<string, TierOrScenarioSplitReport>) => {
    if (!rowsObj || Object.keys(rowsObj).length === 0) return;
    console.log(`───────────────────────────────────────────────────────────────────────────`);
    console.log(`🎯 ${title}`);
    for (const r of Object.values(rowsObj)) {
      for (const part of [r.train, r.oos]) {
        const w = `[${part.wilsonCi.lowerPct.toFixed(1)}–${part.wilsonCi.upperPct.toFixed(1)}%]`;
        const ci = `[${part.ci95LowR.toFixed(3)}, ${part.ci95HighR.toFixed(3)}]`;
        console.log(
          `   ${part.label.padEnd(32)} | n=${String(part.executedTrades).padStart(4)} | WR=${part.winRatePct.toFixed(1)}% ${w} | E=${part.expectancyR.toFixed(3)}R ${ci} | Дней=${part.coverage.daysWithSetup}/${part.coverage.totalTradingDays} (${part.coverage.daysWithSetupPct.toFixed(1)}%) | Дрейф=${part.coverage.geometryChangesWhileAlive} | ${part.edgeNote}`
        );
      }
    }
  };
  printBenchRows("УРОВНИ СИГНАЛОВ (--tiers A,B,CT)", report.tierReports);
  printBenchRows("ВНУТРИДНЕВНЫЕ СЦЕНАРИИ (--scenarios sweep,breakout,poc)", report.scenarioReports);
  console.log(`───────────────────────────────────────────────────────────────────────────`);
  console.log(`💾 Отчёт сохранён: ${outPath}`);
  console.log(`═══════════════════════════════════════════════════════════════════════════\n`);
}
