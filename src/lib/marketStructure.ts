/**
 * marketStructure.ts
 * Изоморфный модуль рыночной микроструктуры и ценового действия для клиента и сервера:
 * 1. Volume Profile (POC, VAH, VAL) с треугольно-телесным распределением объёма
 * 2. Детектор пулов ликвидности (EQH/EQL с проверкой несломленности между свингами, PDH/PDL, сессии)
 * 3. Свинг-структура HH/HL/LH/LL и BOS + независимый тренд-фильтр EMA(50)
 * 4. Консервативный резолвер исхода на одном баре resolveBarOutcome (SL проверяется раньше TP)
 */

import { getTradingDayKey, toMs } from "./marketSessions";

export { toMs };

export interface MarketCandleLike {
  time: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

export interface MarketVolumeProfileResult {
  poc: number;
  vah: number;
  val: number;
  pocVolumePct: number;
  totalVolume: number;
  bins: Array<{ price: number; volume: number }>;
  timeCoverage?: {
    barsCount: number;
    startMs: number;
    endMs: number;
  };
}

export interface MarketLiquidityPoolItem {
  id: string;
  type: "EQH" | "EQL" | "PDH" | "PDL" | "ASIA_H" | "ASIA_L" | "LONDON_H" | "LONDON_L";
  price: number;
  swept: boolean;
  formedTime: number;
  sweptTime?: number;
  barsSinceFormed?: number;
  barsSinceSweep?: number;
  sweepFresh?: boolean;
  label: string;
}

export interface MarketStructureSwing {
  time: number;
  price: number;
  type: "HH" | "HL" | "LH" | "LL";
  isHigh: boolean;
}

export interface MarketStructureResult {
  swings: MarketStructureSwing[];
  trend: "BULLISH" | "BEARISH" | "SIDEWAYS";
  lastBos: string | null;
}

export interface SessionLevelsInput {
  asia?: { high: number; low: number } | null;
  london?: { high: number; low: number } | null;
  ny?: { high: number; low: number } | null;
  pdh?: number | null;
  pdl?: number | null;
}

export interface VolumeProfileConfig {
  lookback?: number;
  binsCount?: number;
  excludeFormingBar?: boolean;
}

export interface LiquidityPoolConfig {
  tolerance?: number;
  symbol?: string;
  fractalWidth?: number;
  maxAgeBars?: number;
  sweepFreshBars?: number;
  maxPairSpanBars?: number;
  maxPoolsOutput?: number;
  excludeFormingBar?: boolean;
  sessionLevels?: SessionLevelsInput | null;
}

export const MARKET_STRUCTURE_CONFIG: {
  vpBinsConfluence: number;
  vpBinsPropContext: number;
  vpDefaultLookback: number;
  fractalConfluenceWidth: number;
  fractalPropContextWidth: number;
  poolDefaultTolerance: number;
  maxAgeBars: number;
  sweepFreshBars: number;
  maxPairSpanBars: number;
  maxPoolsOutput: number;
} = {
  vpBinsConfluence: 50,
  vpBinsPropContext: 48,
  vpDefaultLookback: 200,
  fractalConfluenceWidth: 2,
  fractalPropContextWidth: 5,
  poolDefaultTolerance: 0.0008,
  maxAgeBars: 150,
  sweepFreshBars: 12,
  maxPairSpanBars: 90,
  maxPoolsOutput: 12
};

/**
 * 1. Единая реализация Volume Profile (POC, VAH, VAL 70%).
 * Окно задаётся в барах (`lookback`), фактическое покрытие по времени записывается в `timeCoverage`
 * (например, на 15m 200 баров ≈ 50 торговых часов ≈ 2 суток; на 4h 60 баров = 10 суток).
 * Бары с нулевым или отсутствующим объёмом пропускаются (не подменяются единицей).
 * Объём распределяется по бинам треугольно-телесным весом вокруг середины тела `(open + close)/2`.
 */
export function computeVolumeProfile(
  candles: MarketCandleLike[],
  lookbackOrOpts: number | VolumeProfileConfig = MARKET_STRUCTURE_CONFIG.vpDefaultLookback,
  binsCountArg: number = MARKET_STRUCTURE_CONFIG.vpBinsConfluence
): MarketVolumeProfileResult | null {
  const opts: VolumeProfileConfig =
    typeof lookbackOrOpts === "number"
      ? { lookback: lookbackOrOpts, binsCount: binsCountArg }
      : lookbackOrOpts;

  const lookback = opts.lookback ?? MARKET_STRUCTURE_CONFIG.vpDefaultLookback;
  const binsCount = opts.binsCount ?? binsCountArg;
  const sourceCandles = opts.excludeFormingBar && candles.length > 1 ? candles.slice(0, -1) : candles;

  if (!sourceCandles || sourceCandles.length < 10 || binsCount < 2) return null;

  const slice = sourceCandles.slice(-lookback);
  let minLow = Infinity;
  let maxHigh = -Infinity;
  let totalVolume = 0;
  let validVolBars = 0;

  for (const c of slice) {
    if (!c || !(c.volume > 0) || !Number.isFinite(c.high) || !Number.isFinite(c.low)) {
      continue;
    }
    if (c.low < minLow) minLow = c.low;
    if (c.high > maxHigh) maxHigh = c.high;
    totalVolume += c.volume;
    validVolBars++;
  }

  if (validVolBars === 0 || !Number.isFinite(minLow) || !Number.isFinite(maxHigh) || maxHigh <= minLow || totalVolume <= 0) {
    return null;
  }

  const binStep = (maxHigh - minLow) / binsCount;
  const binVols = new Float64Array(binsCount);

  for (const c of slice) {
    if (!c || !(c.volume > 0) || !Number.isFinite(c.high) || !Number.isFinite(c.low)) {
      continue;
    }
    const vol = c.volume;
    const startIdx = Math.max(0, Math.min(binsCount - 1, Math.floor((c.low - minLow) / binStep)));
    const endIdx = Math.max(0, Math.min(binsCount - 1, Math.floor((c.high - minLow) / binStep)));

    const bodyLo = Math.min(c.open, c.close);
    const bodyHi = Math.max(c.open, c.close);
    const bodyMid = (bodyLo + bodyHi) / 2;
    const halfSpan = Math.max((c.high - c.low) / 2, binStep * 0.5);

    // Треугольное ядро вокруг середины тела + повышенный вес на перекрытие тела свечи
    const rawWeights: number[] = [];
    let weightSum = 0;
    for (let b = startIdx; b <= endIdx; b++) {
      const binLo = minLow + b * binStep;
      const binHi = binLo + binStep;
      const binCenter = (binLo + binHi) * 0.5;

      const distNorm = Math.min(1, Math.abs(binCenter - bodyMid) / (halfSpan + binStep * 0.25));
      const triWeight = Math.max(0.15, 1.0 - 0.75 * distNorm);

      // Доля перекрытия телом свечи усиливает вес
      const bodyOverlap = Math.max(0, Math.min(binHi, bodyHi) - Math.max(binLo, bodyLo));
      const bodyBoost = bodyOverlap > 0 ? 1.0 + (bodyOverlap / binStep) * 0.5 : 1.0;

      const w = triWeight * bodyBoost;
      rawWeights.push(w);
      weightSum += w;
    }

    if (weightSum <= 0) continue;
    for (let k = 0; k < rawWeights.length; k++) {
      binVols[startIdx + k] += (vol * rawWeights[k]) / weightSum;
    }
  }

  let pocIdx = 0;
  let maxBinVol = -1;
  for (let i = 0; i < binsCount; i++) {
    if (binVols[i] > maxBinVol) {
      maxBinVol = binVols[i];
      pocIdx = i;
    }
  }

  const poc = Number((minLow + (pocIdx + 0.5) * binStep).toFixed(2));
  const pocVolumePct = totalVolume > 0 ? Math.round((maxBinVol / totalVolume) * 100) : 0;

  // 70% Value Area outward from POC
  const targetVaVol = totalVolume * 0.7;
  let currentVaVol = binVols[pocIdx];
  let upIdx = pocIdx;
  let downIdx = pocIdx;

  while (currentVaVol < targetVaVol && (upIdx < binsCount - 1 || downIdx > 0)) {
    const nextUpVol = upIdx < binsCount - 1 ? binVols[upIdx + 1] : -1;
    const nextDownVol = downIdx > 0 ? binVols[downIdx - 1] : -1;

    if (nextUpVol >= nextDownVol && nextUpVol >= 0) {
      upIdx++;
      currentVaVol += nextUpVol;
    } else if (nextDownVol >= 0) {
      downIdx--;
      currentVaVol += nextDownVol;
    } else {
      break;
    }
  }

  const val = Number((minLow + downIdx * binStep).toFixed(2));
  const vah = Number((minLow + (upIdx + 1) * binStep).toFixed(2));

  const bins: Array<{ price: number; volume: number }> = [];
  for (let i = 0; i < binsCount; i++) {
    bins.push({
      price: Number((minLow + (i + 0.5) * binStep).toFixed(2)),
      volume: Number(binVols[i].toFixed(1))
    });
  }

  const startMs = toMs(slice[0].time);
  const endMs = toMs(slice[slice.length - 1].time);

  return {
    poc,
    vah,
    val,
    pocVolumePct,
    totalVolume: Math.round(totalVolume),
    bins,
    timeCoverage: {
      barsCount: slice.length,
      startMs,
      endMs
    }
  };
}

/**
 * 2. Единый детектор пулов ликвидности:
 * - Конфигурируемая ширина фрактала (2/2 или 5/5)
 * - Проверка отсутствия промежуточного пробоя между свингами пары EQH/EQL
 * - Ограничение максимальной дистанции между свингами (maxPairSpanBars)
 * - Отсев пулов старше maxAgeBars (150) и трекинг свежести свипа sweepFreshBars (20)
 * - Лимит вывода (12 ближайших к текущей цене)
 */
export function detectLiquidityPools(
  candles: MarketCandleLike[],
  toleranceOrOpts: number | LiquidityPoolConfig = MARKET_STRUCTURE_CONFIG.poolDefaultTolerance,
  symbolOrSession: string | SessionLevelsInput | null = "XAUUSD",
  extraConfig?: LiquidityPoolConfig
): MarketLiquidityPoolItem[] {
  const baseCfg: LiquidityPoolConfig =
    typeof toleranceOrOpts === "number" ? { tolerance: toleranceOrOpts } : { ...toleranceOrOpts };

  const cfg: LiquidityPoolConfig = {
    ...baseCfg,
    ...(extraConfig || {})
  };

  if (typeof symbolOrSession === "string") {
    cfg.symbol = cfg.symbol ?? symbolOrSession;
  } else if (symbolOrSession && typeof symbolOrSession === "object") {
    cfg.sessionLevels = cfg.sessionLevels ?? symbolOrSession;
  }

  const tolerance = cfg.tolerance ?? MARKET_STRUCTURE_CONFIG.poolDefaultTolerance;
  const symbol = cfg.symbol ?? "XAUUSD";
  const fractalWidth = Math.max(1, Math.min(8, cfg.fractalWidth ?? MARKET_STRUCTURE_CONFIG.fractalConfluenceWidth));
  const maxAgeBars = cfg.maxAgeBars ?? MARKET_STRUCTURE_CONFIG.maxAgeBars;
  const sweepFreshBars = cfg.sweepFreshBars ?? MARKET_STRUCTURE_CONFIG.sweepFreshBars;
  const maxPairSpanBars = cfg.maxPairSpanBars ?? MARKET_STRUCTURE_CONFIG.maxPairSpanBars;
  const maxPoolsOutput = cfg.maxPoolsOutput ?? MARKET_STRUCTURE_CONFIG.maxPoolsOutput;

  const sourceCandles = cfg.excludeFormingBar && candles.length > 1 ? candles.slice(0, -1) : candles;
  if (!sourceCandles || sourceCandles.length < Math.max(20, fractalWidth * 2 + 5)) return [];

  const lastBarIdx = sourceCandles.length - 1;
  const curPrice = sourceCandles[lastBarIdx].close;
  const rawPools: MarketLiquidityPoolItem[] = [];

  interface Swing {
    type: "HIGH" | "LOW";
    price: number;
    index: number;
    time: number;
  }
  const swings: Swing[] = [];

  for (let i = fractalWidth; i < sourceCandles.length - fractalWidth; i++) {
    const c = sourceCandles[i];
    let isHigh = true;
    let isLow = true;

    for (let k = 1; k <= fractalWidth; k++) {
      if (sourceCandles[i - k].high >= c.high || sourceCandles[i + k].high >= c.high) isHigh = false;
      if (sourceCandles[i - k].low <= c.low || sourceCandles[i + k].low <= c.low) isLow = false;
    }

    if (isHigh) swings.push({ type: "HIGH", price: c.high, index: i, time: c.time });
    if (isLow) swings.push({ type: "LOW", price: c.low, index: i, time: c.time });
  }

  // EQH (с проверкой несломленности между свингами и maxPairSpanBars)
  const highSwings = swings.filter(s => s.type === "HIGH");
  for (let i = 0; i < highSwings.length; i++) {
    for (let j = i + 1; j < highSwings.length; j++) {
      const s1 = highSwings[i];
      const s2 = highSwings[j];
      const span = s2.index - s1.index;
      if (span < 3 || span > maxPairSpanBars) continue;

      const barsSinceFormed = lastBarIdx - s2.index;
      if (barsSinceFormed > maxAgeBars) continue;

      const diff = Math.abs(s1.price - s2.price);
      const avg = (s1.price + s2.price) / 2;
      if (avg <= 0 || diff / avg > tolerance) continue;

      // Между свингами s1 и s2 не должно быть более высокого максимума
      const ceiling = Math.max(s1.price, s2.price);
      let brokenBetween = false;
      for (let b = s1.index + 1; b < s2.index; b++) {
        if (sourceCandles[b].high > ceiling) {
          brokenBetween = true;
          break;
        }
      }
      if (brokenBetween) continue;

      const poolPrice = Number(avg.toFixed(2));
      let swept = false;
      let sweptTime: number | undefined;
      let barsSinceSweep: number | undefined;
      for (let b = s2.index + 1; b <= lastBarIdx; b++) {
        if (sourceCandles[b].high > poolPrice) {
          swept = true;
          sweptTime = sourceCandles[b].time;
          barsSinceSweep = lastBarIdx - b;
          break;
        }
      }
      const sweepFresh = swept && barsSinceSweep !== undefined && barsSinceSweep <= sweepFreshBars;

      rawPools.push({
        id: `EQH_${s1.index}_${s2.index}`,
        type: "EQH",
        price: poolPrice,
        swept,
        formedTime: s2.time,
        sweptTime,
        barsSinceFormed,
        barsSinceSweep,
        sweepFresh,
        label: swept ? `EQH (${poolPrice.toFixed(2)}) СНЯТ` : `EQH (${poolPrice.toFixed(2)}) ЖИВОЙ`
      });
    }
  }

  // EQL (с проверкой несломленности между свингами и maxPairSpanBars)
  const lowSwings = swings.filter(s => s.type === "LOW");
  for (let i = 0; i < lowSwings.length; i++) {
    for (let j = i + 1; j < lowSwings.length; j++) {
      const s1 = lowSwings[i];
      const s2 = lowSwings[j];
      const span = s2.index - s1.index;
      if (span < 3 || span > maxPairSpanBars) continue;

      const barsSinceFormed = lastBarIdx - s2.index;
      if (barsSinceFormed > maxAgeBars) continue;

      const diff = Math.abs(s1.price - s2.price);
      const avg = (s1.price + s2.price) / 2;
      if (avg <= 0 || diff / avg > tolerance) continue;

      // Между свингами s1 и s2 не должно быть более низкого минимума
      const floor = Math.min(s1.price, s2.price);
      let brokenBetween = false;
      for (let b = s1.index + 1; b < s2.index; b++) {
        if (sourceCandles[b].low < floor) {
          brokenBetween = true;
          break;
        }
      }
      if (brokenBetween) continue;

      const poolPrice = Number(avg.toFixed(2));
      let swept = false;
      let sweptTime: number | undefined;
      let barsSinceSweep: number | undefined;
      for (let b = s2.index + 1; b <= lastBarIdx; b++) {
        if (sourceCandles[b].low < poolPrice) {
          swept = true;
          sweptTime = sourceCandles[b].time;
          barsSinceSweep = lastBarIdx - b;
          break;
        }
      }
      const sweepFresh = swept && barsSinceSweep !== undefined && barsSinceSweep <= sweepFreshBars;

      rawPools.push({
        id: `EQL_${s1.index}_${s2.index}`,
        type: "EQL",
        price: poolPrice,
        swept,
        formedTime: s2.time,
        sweptTime,
        barsSinceFormed,
        barsSinceSweep,
        sweepFresh,
        label: swept ? `EQL (${poolPrice.toFixed(2)}) СНЯТ` : `EQL (${poolPrice.toFixed(2)}) ЖИВОЙ`
      });
    }
  }

  // PDH / PDL по торговой границе дня инструмента (с учётом DST)
  const daysMap = new Map<string, MarketCandleLike[]>();
  for (let i = 0; i < sourceCandles.length; i++) {
    const c = sourceCandles[i];
    if (toMs(c.time) <= 0) continue;
    const dk = getTradingDayKey(c.time, symbol);
    const arr = daysMap.get(dk);
    if (arr) arr.push(c);
    else daysMap.set(dk, [c]);
  }

  let hasPdh = false;
  let hasPdl = false;
  const sortedDays = Array.from(daysMap.keys()).sort();
  if (sortedDays.length >= 2) {
    const curDayCandles = daysMap.get(sortedDays[sortedDays.length - 1])!;
    const prevDayCandles = daysMap.get(sortedDays[sortedDays.length - 2])!;

    if (prevDayCandles.length >= 1) {
      let pdh = -Infinity;
      let pdl = Infinity;
      let pdhTime = 0;
      let pdlTime = 0;
      for (const c of prevDayCandles) {
        if (c.high > pdh) { pdh = c.high; pdhTime = c.time; }
        if (c.low < pdl) { pdl = c.low; pdlTime = c.time; }
      }

      let pdhSwept = false;
      let pdhSweptIdx = -1;
      let pdlSwept = false;
      let pdlSweptIdx = -1;

      const curDayStartIdx = sourceCandles.length - curDayCandles.length;
      for (let k = 0; k < curDayCandles.length; k++) {
        const c = curDayCandles[k];
        if (!pdhSwept && c.high > pdh) {
          pdhSwept = true;
          pdhSweptIdx = curDayStartIdx + k;
        }
        if (!pdlSwept && c.low < pdl) {
          pdlSwept = true;
          pdlSweptIdx = curDayStartIdx + k;
        }
      }

      if (Number.isFinite(pdh) && Number.isFinite(pdl)) {
        const pdhBarsSinceSweep = pdhSwept && pdhSweptIdx >= 0 ? lastBarIdx - pdhSweptIdx : undefined;
        const pdlBarsSinceSweep = pdlSwept && pdlSweptIdx >= 0 ? lastBarIdx - pdlSweptIdx : undefined;
        hasPdh = true;
        hasPdl = true;

        rawPools.push({
          id: "PDH_POOL",
          type: "PDH",
          price: pdh,
          swept: pdhSwept,
          formedTime: pdhTime,
          barsSinceFormed: Math.min(maxAgeBars, curDayCandles.length),
          barsSinceSweep: pdhBarsSinceSweep,
          sweepFresh: pdhSwept && (pdhBarsSinceSweep ?? 0) <= sweepFreshBars,
          label: pdhSwept ? `PDH (${pdh.toFixed(2)}) СНЯТ` : `PDH (${pdh.toFixed(2)})`
        });

        rawPools.push({
          id: "PDL_POOL",
          type: "PDL",
          price: pdl,
          swept: pdlSwept,
          formedTime: pdlTime,
          barsSinceFormed: Math.min(maxAgeBars, curDayCandles.length),
          barsSinceSweep: pdlBarsSinceSweep,
          sweepFresh: pdlSwept && (pdlBarsSinceSweep ?? 0) <= sweepFreshBars,
          label: pdlSwept ? `PDL (${pdl.toFixed(2)}) СНЯТ` : `PDL (${pdl.toFixed(2)})`
        });
      }
    }
  }

  // Сессионные пулы из Prop Context (если переданы)
  const sess = cfg.sessionLevels;
  if (sess) {
    const recentSlice = sourceCandles.slice(-40);
    if (!hasPdh && sess.pdh != null && Number.isFinite(sess.pdh)) {
      const p = sess.pdh;
      const idxHit = recentSlice.findIndex(c => c.high > p);
      const swept = idxHit >= 0;
      const bSince = swept ? recentSlice.length - 1 - idxHit : undefined;
      rawPools.push({
        id: `pdh-${p}`,
        type: "PDH",
        price: p,
        swept,
        formedTime: sourceCandles[0].time,
        barsSinceFormed: Math.min(maxAgeBars, 40),
        barsSinceSweep: bSince,
        sweepFresh: swept && (bSince ?? 0) <= sweepFreshBars,
        label: `⚡PDH ${p}`
      });
    }
    if (!hasPdl && sess.pdl != null && Number.isFinite(sess.pdl)) {
      const p = sess.pdl;
      const idxHit = recentSlice.findIndex(c => c.low < p);
      const swept = idxHit >= 0;
      const bSince = swept ? recentSlice.length - 1 - idxHit : undefined;
      rawPools.push({
        id: `pdl-${p}`,
        type: "PDL",
        price: p,
        swept,
        formedTime: sourceCandles[0].time,
        barsSinceFormed: Math.min(maxAgeBars, 40),
        barsSinceSweep: bSince,
        sweepFresh: swept && (bSince ?? 0) <= sweepFreshBars,
        label: `⚡PDL ${p}`
      });
    }
    if (sess.asia?.high && Number.isFinite(sess.asia.high)) {
      const p = sess.asia.high;
      const idxHit = recentSlice.findIndex(c => c.high > p);
      const swept = idxHit >= 0;
      const bSince = swept ? recentSlice.length - 1 - idxHit : undefined;
      rawPools.push({
        id: `asia-h-${p}`,
        type: "ASIA_H",
        price: p,
        swept,
        formedTime: sourceCandles[0].time,
        barsSinceFormed: Math.min(maxAgeBars, 40),
        barsSinceSweep: bSince,
        sweepFresh: swept && (bSince ?? 0) <= sweepFreshBars,
        label: `⚡ASIA_H ${p}`
      });
    }
    if (sess.asia?.low && Number.isFinite(sess.asia.low)) {
      const p = sess.asia.low;
      const idxHit = recentSlice.findIndex(c => c.low < p);
      const swept = idxHit >= 0;
      const bSince = swept ? recentSlice.length - 1 - idxHit : undefined;
      rawPools.push({
        id: `asia-l-${p}`,
        type: "ASIA_L",
        price: p,
        swept,
        formedTime: sourceCandles[0].time,
        barsSinceFormed: Math.min(maxAgeBars, 40),
        barsSinceSweep: bSince,
        sweepFresh: swept && (bSince ?? 0) <= sweepFreshBars,
        label: `⚡ASIA_L ${p}`
      });
    }
  }

  // Сортируем по близости к текущей цене и ограничиваем итоговое число пулов
  const pdPools = rawPools.filter(p => p.type === "PDH" || p.type === "PDL");
  const otherPools = rawPools
    .filter(p => p.type !== "PDH" && p.type !== "PDL")
    .sort((a, b) => Math.abs(a.price - curPrice) - Math.abs(b.price - curPrice));

  const combined = [...pdPools, ...otherPools];
  const deduped: MarketLiquidityPoolItem[] = [];
  const seenIds = new Set<string>();
  for (const p of combined) {
    if (seenIds.has(p.id)) continue;
    seenIds.add(p.id);
    deduped.push(p);
    if (deduped.length >= maxPoolsOutput) break;
  }

  return deduped.sort((a, b) => Math.abs(a.price - curPrice) - Math.abs(b.price - curPrice));
}

/**
 * 3. Свинг-структура (HH/HL/LH/LL, BOS, тренд) — единая изоморфная реализация.
 */
export function computeStructureSwings(candles: MarketCandleLike[], len = 5): MarketStructureResult | null {
  if (!candles || candles.length < len * 2 + 5) return null;

  const n = candles.length;
  const rawSwings: Array<{ time: number; price: number; isHigh: boolean }> = [];

  for (let i = len; i < n - len; i++) {
    const cur = candles[i];
    let isHigh = true;
    let isLow = true;

    for (let k = 1; k <= len; k++) {
      if (candles[i - k].high >= cur.high || candles[i + k].high >= cur.high) isHigh = false;
      if (candles[i - k].low <= cur.low || candles[i + k].low <= cur.low) isLow = false;
    }

    if (isHigh) rawSwings.push({ time: cur.time, price: cur.high, isHigh: true });
    else if (isLow) rawSwings.push({ time: cur.time, price: cur.low, isHigh: false });
  }

  if (rawSwings.length < 2) return null;

  const last6 = rawSwings.slice(-6);
  const swings: MarketStructureSwing[] = [];

  const highCount = last6.filter(s => s.isHigh).length;
  const lowCount = last6.filter(s => !s.isHigh).length;

  for (let i = 0; i < last6.length; i++) {
    const cur = last6[i];
    let prevSame: { price: number } | null = null;
    for (let j = i - 1; j >= 0; j--) {
      if (last6[j].isHigh === cur.isHigh) {
        prevSame = last6[j];
        break;
      }
    }

    let type: "HH" | "HL" | "LH" | "LL";
    if (cur.isHigh) {
      type = prevSame && cur.price > prevSame.price ? "HH" : "LH";
    } else {
      type = prevSame && cur.price < prevSame.price ? "LL" : "HL";
    }

    swings.push({
      time: cur.time,
      price: Number(cur.price.toFixed(2)),
      type,
      isHigh: cur.isHigh
    });
  }

  const highs = swings.filter(s => s.isHigh);
  const lows = swings.filter(s => !s.isHigh);
  let trend: "BULLISH" | "BEARISH" | "SIDEWAYS" = "SIDEWAYS";

  const lastHigh = highs[highs.length - 1];
  const lastLow = lows[lows.length - 1];

  if (highCount >= 2 && lowCount >= 2 && lastHigh && lastLow) {
    const prevHigh = highs[highs.length - 2];
    const prevLow = lows[lows.length - 2];
    const hh = lastHigh.price > prevHigh.price;
    const hl = lastLow.price > prevLow.price;
    const lh = lastHigh.price < prevHigh.price;
    const ll = lastLow.price < prevLow.price;

    if (hh && hl) {
      trend = "BULLISH";
    } else if (lh && ll) {
      trend = "BEARISH";
    }
  }

  const lastBos =
    trend === "BULLISH"
      ? `BOS ВВЕРХ (выше ${lastHigh?.price || ""})`
      : trend === "BEARISH"
      ? `BOS ВНИЗ (ниже ${lastLow?.price || ""})`
      : null;

  return {
    swings,
    trend,
    lastBos
  };
}

/**
 * Независимое определение тренда старшего ТФ через структуру свингов + наклон EMA(50) за N баров.
 */
export function computeIndependentTrendFilter(
  candles: MarketCandleLike[],
  emaPeriod = 50,
  slopeBars = 5
): {
  direction: "LONG" | "SHORT" | "SIDEWAYS";
  structureTrend: "BULLISH" | "BEARISH" | "SIDEWAYS";
  emaSlopePct: number;
} {
  if (!candles || candles.length < Math.max(20, emaPeriod + slopeBars)) {
    const structOnly = candles && candles.length >= 15 ? computeStructureSwings(candles, 3) : null;
    const dir =
      structOnly?.trend === "BULLISH"
        ? "LONG"
        : structOnly?.trend === "BEARISH"
        ? "SHORT"
        : "SIDEWAYS";
    return {
      direction: dir,
      structureTrend: structOnly?.trend || "SIDEWAYS",
      emaSlopePct: 0
    };
  }

  const struct = computeStructureSwings(candles, 4) || computeStructureSwings(candles, 2);
  const structureTrend = struct?.trend || "SIDEWAYS";

  const k = 2 / (emaPeriod + 1);
  let ema = 0;
  for (let i = 0; i < emaPeriod; i++) {
    ema += candles[i].close;
  }
  ema /= emaPeriod;

  const emaSeries = new Array<number>(candles.length).fill(ema);
  for (let i = emaPeriod; i < candles.length; i++) {
    ema = candles[i].close * k + ema * (1 - k);
    emaSeries[i] = ema;
  }

  const emaNow = emaSeries[candles.length - 1];
  const emaPrev = emaSeries[Math.max(emaPeriod - 1, candles.length - 1 - slopeBars)];
  const emaSlopePct = emaPrev > 0 ? ((emaNow - emaPrev) / emaPrev) * 100 : 0;
  const lastClose = candles[candles.length - 1].close;

  // Требуем согласование либо структуры, либо устойчивого наклона EMA(50) относительно цены
  let direction: "LONG" | "SHORT" | "SIDEWAYS" = "SIDEWAYS";
  if (structureTrend === "BULLISH" && emaSlopePct >= -0.02) {
    direction = "LONG";
  } else if (structureTrend === "BEARISH" && emaSlopePct <= 0.02) {
    direction = "SHORT";
  } else if (structureTrend === "SIDEWAYS") {
    if (emaSlopePct > 0.05 && lastClose > emaNow) direction = "LONG";
    else if (emaSlopePct < -0.05 && lastClose < emaNow) direction = "SHORT";
  }

  return {
    direction,
    structureTrend,
    emaSlopePct: Number(emaSlopePct.toFixed(4))
  };
}

export interface BarOutcomeResolution {
  hitSl: boolean;
  hitTp1: boolean;
  hitTp2: boolean;
  hitTp3: boolean;
  outcome: "LOSS_SL" | "WIN_TP3" | "WIN_TP2" | "WIN_TP1" | "NONE";
  exitPrice: number | null;
}

/**
 * Общая консервативная функция оценки исхода на одном баре (Этап 3 и Этап 5):
 * Если SL и TP достигнуты на одном и том же баре, первым засчитывается SL (LOSS_SL).
 */
export function resolveBarOutcome(
  bar: { high: number; low: number },
  direction: "LONG" | "SHORT",
  sl: number,
  tp1: number,
  tp2?: number | null,
  tp3?: number | null
): BarOutcomeResolution {
  const isLong = direction === "LONG";

  const hitSl = isLong ? bar.low <= sl : bar.high >= sl;
  if (hitSl) {
    return {
      hitSl: true,
      hitTp1: false,
      hitTp2: false,
      hitTp3: false,
      outcome: "LOSS_SL",
      exitPrice: sl
    };
  }

  const hitTp1 = Number.isFinite(tp1) && tp1 > 0 ? (isLong ? bar.high >= tp1 : bar.low <= tp1) : false;
  const hitTp2 = tp2 != null && Number.isFinite(tp2) && tp2 > 0 ? (isLong ? bar.high >= tp2 : bar.low <= tp2) : false;
  const hitTp3 = tp3 != null && Number.isFinite(tp3) && tp3 > 0 ? (isLong ? bar.high >= tp3 : bar.low <= tp3) : false;

  if (hitTp3) {
    return { hitSl: false, hitTp1: true, hitTp2: true, hitTp3: true, outcome: "WIN_TP3", exitPrice: tp3! };
  }
  if (hitTp2) {
    return { hitSl: false, hitTp1: true, hitTp2: true, hitTp3: false, outcome: "WIN_TP2", exitPrice: tp2! };
  }
  if (hitTp1) {
    return { hitSl: false, hitTp1: true, hitTp2: false, hitTp3: false, outcome: "WIN_TP1", exitPrice: tp1 };
  }

  return {
    hitSl: false,
    hitTp1: false,
    hitTp2: false,
    hitTp3: false,
    outcome: "NONE",
    exitPrice: null
  };
}
