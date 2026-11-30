/**
 * Offline walk-forward бэктестер QUANTEX UFE.
 * Запуск:
 *   npx tsx scripts/backtest.ts data/sample.csv --symbol XAUUSD --tf 15m [--spread 0.3] [--commission 0.0]
 *
 * Строгие инварианты:
 * - Zero network calls (работает только с локальным CSV).
 * - На закрытом баре i видит только свечи [0..i] (zero look-ahead).
 * - Проходит вперёд по хронологии; внутри одного бара SL проверяется строже/раньше TP.
 * - Учитывает спред и комиссию; сохраняет отчёт в reports/backtest_<symbol>_<tf>.json.
 */

import fs from "node:fs";
import path from "node:path";
import { computeUnifiedForecast, clearUfeAntiFlickerCache } from "../src/lib/unifiedForecastEngine";
import { computeAdr } from "../server/propContextEngine";
import { getSessionSchedule } from "../src/lib/marketSessions";
import { resolveBarOutcome } from "../src/lib/marketStructure";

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

export interface BacktestTradeRecord {
  barIndex: number;
  time: number;
  direction: "LONG" | "SHORT";
  score: number;
  scoreNet: number;
  entryMid: number;
  sl: number;
  tp1: number;
  tp2: number | null;
  tp3: number | null;
  riskR: number;
  outcome: "WIN_TP1" | "WIN_TP2" | "WIN_TP3" | "LOSS_SL" | "BE" | "EXPIRED" | "NO_ENTRY";
  hitTp1: boolean;
  hitTp2: boolean;
  hitTp3: boolean;
  pnlR: number;
  barsHeld: number;
}

export interface StrategySummaryStats {
  name: string;
  setups: number;
  executedTrades: number;
  tp1HitRatePct: number;
  tp2HitRatePct: number;
  tp3HitRatePct: number;
  slRatePct: number;
  beRatePct: number;
  expectancyR: number;
  profitFactor: number;
  maxDrawdownR: number;
  totalR: number;
}

export interface ScoreCalibrationRow {
  bucket: string;
  minScoreNet: number;
  maxScoreNet: number;
  observations: number;
  tp1Hits: number;
  tp1FrequencyPct: number | null;
}

function parseArgs(argv: string[]) {
  const args = argv.slice(2);
  let csvPath = "data/sample.csv";
  let symbol = "XAUUSD";
  let timeframe = "15m";
  let spread = 0.3;
  let commission = 0.0;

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
    }
  }
  return { csvPath, symbol, timeframe, spread, commission };
}

function parseCsvCandles(filePath: string): BacktestCandle[] {
  const absPath = path.resolve(process.cwd(), filePath);
  if (!fs.existsSync(absPath)) {
    throw new Error(`CSV файл не найден: ${absPath}`);
  }
  const raw = fs.readFileSync(absPath, "utf8").trim();
  const lines = raw.split(/\r?\n/).filter(l => l.trim().length > 0);
  if (lines.length < 2) {
    throw new Error("CSV файл не содержит данных свечей");
  }

  const header = lines[0].toLowerCase().split(",").map(s => s.trim());
  const idxTime = header.indexOf("time");
  const idxOpen = header.indexOf("open");
  const idxHigh = header.indexOf("high");
  const idxLow = header.indexOf("low");
  const idxClose = header.indexOf("close");
  const idxVol = header.indexOf("volume");

  if (idxTime < 0 || idxOpen < 0 || idxHigh < 0 || idxLow < 0 || idxClose < 0) {
    throw new Error("CSV должен содержать колонки: time,open,high,low,close[,volume]");
  }

  const candles: BacktestCandle[] = [];
  for (let i = 1; i < lines.length; i++) {
    const cols = lines[i].split(",").map(s => s.trim());
    if (cols.length < 5) continue;
    const rawTime = cols[idxTime];
    let tMs = Number(rawTime);
    if (!Number.isFinite(tMs)) {
      tMs = Date.parse(rawTime);
    } else if (tMs < 1e12) {
      tMs *= 1000;
    }
    const open = Number(cols[idxOpen]);
    const high = Number(cols[idxHigh]);
    const low = Number(cols[idxLow]);
    const close = Number(cols[idxClose]);
    const volume = idxVol >= 0 ? Number(cols[idxVol]) || 100 : 100;
    if (
      Number.isFinite(tMs) &&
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
 * Внутри одного бара SL проверяется раньше TP (консервативное правило).
 */
function simulateSetupForward(params: {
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
}): {
  outcome: BacktestTradeRecord["outcome"];
  hitTp1: boolean;
  hitTp2: boolean;
  hitTp3: boolean;
  pnlR: number;
  barsHeld: number;
  exitBarIdx: number;
} {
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
    maxHoldBars = 48
  } = params;

  const isLong = direction === "LONG";
  const frictionR = riskR > 0 ? (spread + commission) / riskR : 0;

  let triggered = false;
  let triggerIdx = -1;

  const waitEnd = Math.min(candles.length - 1, signalIdx + maxEntryWaitBars);
  for (let j = signalIdx + 1; j <= waitEnd; j++) {
    const bar = candles[j];
    // Если цена до входа пробила SL — сетап отменяется
    if (isLong ? bar.low <= sl : bar.high >= sl) {
      return {
        outcome: "NO_ENTRY",
        hitTp1: false,
        hitTp2: false,
        hitTp3: false,
        pnlR: 0,
        barsHeld: j - signalIdx,
        exitBarIdx: j
      };
    }
    // Если цена до входа коснулась зоны входа
    const touched = bar.high >= Math.min(entryMin, entryMax) && bar.low <= Math.max(entryMin, entryMax);
    if (touched) {
      triggered = true;
      triggerIdx = j;
      // Проверка консервативного исхода прямо на свече входа (SL раньше TP)
      const firstHit = resolveBarOutcome(
        { high: bar.high, low: bar.low },
        direction,
        sl,
        tp1
      );
      if (firstHit.hitSl) {
        return {
          outcome: "LOSS_SL",
          hitTp1: false,
          hitTp2: false,
          hitTp3: false,
          pnlR: Number((-1 - frictionR).toFixed(4)),
          barsHeld: 1,
          exitBarIdx: j
        };
      }
      break;
    }
  }

  if (!triggered) {
    return {
      outcome: "NO_ENTRY",
      hitTp1: false,
      hitTp2: false,
      hitTp3: false,
      pnlR: 0,
      barsHeld: maxEntryWaitBars,
      exitBarIdx: waitEnd
    };
  }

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

    const hit = resolveBarOutcome(
      { high: bar.high, low: bar.low },
      direction,
      activeSl,
      currentTarget
    );

    if (hit.hitSl) {
      if (!hitTp1) {
        return {
          outcome: "LOSS_SL",
          hitTp1: false,
          hitTp2: false,
          hitTp3: false,
          pnlR: Number((-1 - frictionR).toFixed(4)),
          barsHeld: j - triggerIdx,
          exitBarIdx: j
        };
      }
      // После TP1 стоп был в безубытке -> половина позиции закрылась на TP1, вторая на BE
      const tp1R = Math.abs(tp1 - entryMid) / Math.max(1e-6, riskR);
      const realized = 0.5 * tp1R - frictionR;
      return {
        outcome: Math.abs(realized) < 0.1 ? "BE" : "WIN_TP1",
        hitTp1: true,
        hitTp2: false,
        hitTp3: false,
        pnlR: Number(realized.toFixed(4)),
        barsHeld: j - triggerIdx,
        exitBarIdx: j
      };
    }

    if (hit.hitTp1) {
      if (!hitTp1) {
        hitTp1 = true;
        if (tp2 === null) {
          const tp1R = Math.abs(tp1 - entryMid) / Math.max(1e-6, riskR);
          const realized = tp1R - frictionR;
          return {
            outcome: Math.abs(realized) < 0.1 ? "BE" : "WIN_TP1",
            hitTp1: true,
            hitTp2: false,
            hitTp3: false,
            pnlR: Number(realized.toFixed(4)),
            barsHeld: j - triggerIdx,
            exitBarIdx: j
          };
        }
        // Перенос SL в безубыток после TP1
        activeSl = entryMid;
        continue;
      }
      if (!hitTp2 && tp2 !== null) {
        hitTp2 = true;
        if (tp3 === null) {
          const tp1R = Math.abs(tp1 - entryMid) / Math.max(1e-6, riskR);
          const tp2R = Math.abs(tp2 - entryMid) / Math.max(1e-6, riskR);
          const realized = 0.5 * tp1R + 0.5 * tp2R - frictionR;
          return {
            outcome: Math.abs(realized) < 0.1 ? "BE" : "WIN_TP2",
            hitTp1: true,
            hitTp2: true,
            hitTp3: false,
            pnlR: Number(realized.toFixed(4)),
            barsHeld: j - triggerIdx,
            exitBarIdx: j
          };
        }
        activeSl = tp1;
        continue;
      }
      if (!hitTp3 && tp3 !== null) {
        hitTp3 = true;
        const tp1R = Math.abs(tp1 - entryMid) / Math.max(1e-6, riskR);
        const tp2R = tp2 !== null ? Math.abs(tp2 - entryMid) / Math.max(1e-6, riskR) : tp1R;
        const tp3R = Math.abs(tp3 - entryMid) / Math.max(1e-6, riskR);
        const realized = 0.4 * tp1R + 0.4 * tp2R + 0.2 * tp3R - frictionR;
        return {
          outcome: "WIN_TP3",
          hitTp1: true,
          hitTp2: true,
          hitTp3: true,
          pnlR: Number(realized.toFixed(4)),
          barsHeld: j - triggerIdx,
          exitBarIdx: j
        };
      }
    }
  }

  // Закрытие по тайм-ауту на последнем баре горизонта
  const endBar = candles[holdEnd];
  const rawMove = isLong ? endBar.close - entryMid : entryMid - endBar.close;
  const openR = rawMove / Math.max(1e-6, riskR);
  const realized = hitTp1
    ? 0.5 * (Math.abs(tp1 - entryMid) / Math.max(1e-6, riskR)) + 0.5 * openR - frictionR
    : openR - frictionR;

  return {
    outcome: Math.abs(realized) < 0.1 ? "BE" : "EXPIRED",
    hitTp1,
    hitTp2,
    hitTp3,
    pnlR: Number(realized.toFixed(4)),
    barsHeld: holdEnd - triggerIdx,
    exitBarIdx: holdEnd
  };
}

function summarizeTrades(name: string, trades: BacktestTradeRecord[]): StrategySummaryStats {
  const executed = trades.filter(t => t.outcome !== "NO_ENTRY");
  const n = executed.length;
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

  return {
    name,
    setups: trades.length,
    executedTrades: n,
    tp1HitRatePct: n > 0 ? Number(((tp1Hits / n) * 100).toFixed(2)) : 0,
    tp2HitRatePct: n > 0 ? Number(((tp2Hits / n) * 100).toFixed(2)) : 0,
    tp3HitRatePct: n > 0 ? Number(((tp3Hits / n) * 100).toFixed(2)) : 0,
    slRatePct: n > 0 ? Number(((slHits / n) * 100).toFixed(2)) : 0,
    beRatePct: n > 0 ? Number(((beHits / n) * 100).toFixed(2)) : 0,
    expectancyR: n > 0 ? Number((cumR / n).toFixed(3)) : 0,
    profitFactor: Number(pf.toFixed(2)),
    maxDrawdownR: Number(maxDd.toFixed(2)),
    totalR: Number(cumR.toFixed(2))
  };
}

function buildCalibrationTable(trades: BacktestTradeRecord[]): ScoreCalibrationRow[] {
  const executed = trades.filter(t => t.outcome !== "NO_ENTRY");
  const rows: ScoreCalibrationRow[] = [];
  for (let b = 0; b < 10; b++) {
    const minS = Number((b * 0.1).toFixed(1));
    const maxS = Number(((b + 1) * 0.1).toFixed(1));
    const isLast = b === 9;
    const inBucket = executed.filter(t =>
      t.scoreNet >= minS && (isLast ? t.scoreNet <= maxS + 1e-9 : t.scoreNet < maxS)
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

export function runOfflineBacktest(opts: {
  csvPath: string;
  symbol: string;
  timeframe: string;
  spread: number;
  commission: number;
}) {
  const { csvPath, symbol, timeframe, spread, commission } = opts;
  const candles = parseCsvCandles(csvPath);
  const ema50 = computeEmaSeries(candles, 50);

  const ufeTrades: BacktestTradeRecord[] = [];
  const randomTrades: BacktestTradeRecord[] = [];
  const emaTrades: BacktestTradeRecord[] = [];

  const prng = createPrng(20261130);
  const warmup = 80;
  let nextAllowedIdx = warmup;

  for (let i = warmup; i < candles.length - 5; i++) {
    if (i < nextAllowedIdx) continue;
    const history = candles.slice(0, i + 1);
    const bar = history[history.length - 1];
    const nowMs = bar.time;
    const schedule = getSessionSchedule(new Date(Date.UTC(2026, 0, 7, 14, 0, 0)));
    const adr = computeAdr(history, symbol);

    clearUfeAntiFlickerCache();
    const fc = computeUnifiedForecast({
      candles: history,
      symbol,
      timeframe,
      currentPrice: bar.close,
      gexReport: null,
      schedule,
      adr,
      now: nowMs,
      economicEvents: [],
      skipStateTracking: true,
      lastBarClosed: true,
      cacheScope: `bt_${symbol}_${timeframe}_${i}`
    });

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
      commission
    });

    const scoreNet = fc.scoreNet ?? fc.permission?.scoreNet ?? fc.permission?.score ?? 0;
    const score = fc.permission?.score ?? 0;

    ufeTrades.push({
      barIndex: i,
      time: nowMs,
      direction: fc.direction,
      score,
      scoreNet,
      entryMid: fc.entryMid,
      sl: fc.sl,
      tp1: fc.tp1.price,
      tp2: fc.tp2 ? fc.tp2.price : null,
      tp3: fc.tp3 ? fc.tp3.price : null,
      riskR: fc.riskR,
      outcome: sim.outcome,
      hitTp1: sim.hitTp1,
      hitTp2: sim.hitTp2,
      hitTp3: sim.hitTp3,
      pnlR: sim.pnlR,
      barsHeld: sim.barsHeld
    });

    // Базовая стратегия 1: случайное направление с теми же расстояниями SL/TP (от close бара i)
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
      commission
    });
    randomTrades.push({
      barIndex: i,
      time: nowMs,
      direction: randDir,
      score,
      scoreNet,
      entryMid: randLv.entryMid,
      sl: randLv.sl,
      tp1: randLv.tp1,
      tp2: randLv.tp2,
      tp3: randLv.tp3,
      riskR: fc.riskR,
      outcome: randSim.outcome,
      hitTp1: randSim.hitTp1,
      hitTp2: randSim.hitTp2,
      hitTp3: randSim.hitTp3,
      pnlR: randSim.pnlR,
      barsHeld: randSim.barsHeld
    });

    // Базовая стратегия 2: «всегда по тренду EMA(50)» с теми же SL/TP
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
      commission
    });
    emaTrades.push({
      barIndex: i,
      time: nowMs,
      direction: emaDir,
      score,
      scoreNet,
      entryMid: emaLv.entryMid,
      sl: emaLv.sl,
      tp1: emaLv.tp1,
      tp2: emaLv.tp2,
      tp3: emaLv.tp3,
      riskR: fc.riskR,
      outcome: emaSim.outcome,
      hitTp1: emaSim.hitTp1,
      hitTp2: emaSim.hitTp2,
      hitTp3: emaSim.hitTp3,
      pnlR: emaSim.pnlR,
      barsHeld: emaSim.barsHeld
    });

    // Шаг без перекрытия открытой сделки
    nextAllowedIdx = Math.max(i + 3, sim.exitBarIdx + 1);
  }

  const ufeSummary = summarizeTrades("QUANTEX UFE (Walk-Forward)", ufeTrades);
  const randomSummary = summarizeTrades("Baseline: Случайное направление", randomTrades);
  const emaSummary = summarizeTrades("Baseline: Всегда по тренду EMA(50)", emaTrades);
  const calibrationTable = buildCalibrationTable(ufeTrades);

  const report = {
    generatedAt: new Date().toISOString(),
    symbol,
    timeframe,
    csvPath,
    barsTotal: candles.length,
    params: { spread, commission },
    summary: ufeSummary,
    baselines: {
      randomDirection: randomSummary,
      ema50Trend: emaSummary
    },
    calibrationByScoreNet: calibrationTable,
    tradesCount: ufeTrades.length
  };

  const reportsDir = path.resolve(process.cwd(), "reports");
  if (!fs.existsSync(reportsDir)) {
    fs.mkdirSync(reportsDir, { recursive: true });
  }
  const outPath = path.join(reportsDir, `backtest_${symbol}_${timeframe}.json`);
  fs.writeFileSync(outPath, JSON.stringify(report, null, 2), "utf8");

  return { report, outPath };
}

const isCliEntry = process.argv[1]?.endsWith("backtest.ts");
if (isCliEntry) {
  const args = parseArgs(process.argv);
  const { report, outPath } = runOfflineBacktest(args);

  console.log(`\n═══════════════════════════════════════════════════════════════════════════`);
  console.log(`📊 QUANTEX WALK-FORWARD BACKTEST: ${report.symbol} [${report.timeframe}] (${report.barsTotal} баров)`);
  console.log(`   Параметры издержек: спред=${report.params.spread}, комиссия=${report.params.commission}`);
  console.log(`───────────────────────────────────────────────────────────────────────────`);
  for (const s of [
    report.summary,
    report.baselines.randomDirection,
    report.baselines.ema50Trend
  ]) {
    console.log(
      `• ${s.name.padEnd(36)} | сетапы=${String(s.setups).padStart(3)} (входов=${String(s.executedTrades).padStart(3)}) | TP1=${s.tp1HitRatePct.toFixed(1)}% | TP2=${s.tp2HitRatePct.toFixed(1)}% | TP3=${s.tp3HitRatePct.toFixed(1)}% | SL=${s.slRatePct.toFixed(1)}% | BE=${s.beRatePct.toFixed(1)}% | E=${s.expectancyR.toFixed(3)}R | PF=${s.profitFactor.toFixed(2)} | MaxDD=${s.maxDrawdownR.toFixed(2)}R`
    );
  }
  console.log(`───────────────────────────────────────────────────────────────────────────`);
  console.log(`📈 ТАБЛИЦА КАЛИБРОВКИ ПО scoreNet (шаг 0.1):`);
  console.log(`   Корзина   | Наблюдений | TP1 попаданий | Реальная частота TP1`);
  for (const row of report.calibrationByScoreNet) {
    const freqStr = row.tp1FrequencyPct !== null ? `${row.tp1FrequencyPct.toFixed(1)}%` : "н/д";
    console.log(
      `   ${row.bucket.padEnd(9)} | ${String(row.observations).padStart(10)} | ${String(row.tp1Hits).padStart(13)} | ${freqStr}`
    );
  }
  console.log(`───────────────────────────────────────────────────────────────────────────`);
  console.log(`💾 Отчёт сохранён: ${outPath}`);
  console.log(`═══════════════════════════════════════════════════════════════════════════\n`);
}
