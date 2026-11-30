/**
 * propContextEngine.ts
 * Серверный движок институционального контекста (Prop Desk Context).
 * Чистые математические функции поверх реальных свечей:
 * 1. Профиль объёма (Volume Profile, POC, VAH, VAL)
 * 2. Уровни сессий (Asia, London, New York, PDH, PDL) с учётом текущего сезона
 * 3. Пулы ликвидности (EQH, EQL, PDH, PDL, ASIA_H, ASIA_L, флаг swept)
 * 4. Поток ордеров (Order Flow: дельты, CVD, дивергенции, поглощение/absorption)
 * 5. ADR (Average Daily Range 14, использованный диапазон, usedPct)
 * 6. Свинг-структура (HH/HL/LH/LL, BOS, тренд)
 */

import {
  getSessionSchedule,
  SessionSchedule,
  toMs,
  getTradingDayKey,
  getTradingDayStartUtcMs,
  getTimeInTradingZone,
  getTradingDayConfigForSymbol
} from "../src/lib/marketSessions";
import {
  computeVolumeProfile as sharedComputeVolumeProfile,
  detectLiquidityPools as sharedDetectLiquidityPools,
  computeStructureSwings as sharedComputeStructureSwings,
  MARKET_STRUCTURE_CONFIG
} from "../src/lib/marketStructure";
export { toMs };

export interface CandleLike {
  time: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

export interface VolumeProfileResult {
  poc: number;
  vah: number;
  val: number;
  pocVolumePct: number;
  totalVolume: number;
  bins: Array<{ price: number; volume: number }>;
}

export interface SessionStats {
  open: number;
  high: number;
  low: number;
  close: number;
  active: boolean;
}

export interface SessionLevelsResult {
  asia: SessionStats | null;
  london: SessionStats | null;
  ny: SessionStats | null;
  pdh: number | null;
  pdl: number | null;
  currentDayHigh: number | null;
  currentDayLow: number | null;
}

export interface LiquidityPool {
  id: string;
  type: "EQH" | "EQL" | "PDH" | "PDL" | "ASIA_H" | "ASIA_L";
  price: number;
  swept: boolean;
  formedTime: number;
  sweptTime?: number;
  label: string;
}

export interface AbsorptionEvent {
  side: "BUY" | "SELL";
  price: number;
  barsAgo: number;
  delta: number;
  volume: number;
}

export interface OrderFlowResult {
  cvd: number;
  recentDelta: number;
  deltaDivergence: "BULLISH" | "BEARISH" | "NONE";
  divergenceDetails?: string;
  absorption: AbsorptionEvent | null;
}

export interface AdrResult {
  available: boolean;
  adr14: number | null;
  todayRange: number;
  usedPct: number | null;
}

export interface StructureSwing {
  time: number;
  price: number;
  type: "HH" | "HL" | "LH" | "LL";
  isHigh: boolean;
}

export interface StructureResult {
  swings: StructureSwing[];
  trend: "BULLISH" | "BEARISH" | "SIDEWAYS";
  lastBos: string | null;
}

export interface PropDeskContext {
  available: boolean;
  reason?: string;
  timestamp: number;
  symbol?: string;
  timeframe?: string;
  schedule: SessionSchedule;
  volumeProfile: VolumeProfileResult | null;
  sessionLevels: SessionLevelsResult | null;
  liquidityPools: LiquidityPool[];
  orderFlow: OrderFlowResult | null;
  adr: AdrResult | null;
  structure: StructureResult | null;
  gex?: any;
}

/**
 * 1. Volume Profile (POC, VAH, VAL 70%) — единая реализация из src/lib/marketStructure.ts
 */
export function computeVolumeProfile(
  candles: CandleLike[],
  lookback: number = MARKET_STRUCTURE_CONFIG.vpDefaultLookback,
  binsCount: number = MARKET_STRUCTURE_CONFIG.vpBinsPropContext
): VolumeProfileResult | null {
  return sharedComputeVolumeProfile(candles, lookback, binsCount);
}

/**
 * 2. Session Levels (Asia 00:00-08:00, London, NY, PDH, PDL)
 */
export function computeSessionLevels(
  candles: CandleLike[],
  schedule: SessionSchedule,
  symbol: string = "XAUUSD"
): SessionLevelsResult {
  if (!candles || candles.length === 0) {
    return {
      asia: null,
      london: null,
      ny: null,
      pdh: null,
      pdl: null,
      currentDayHigh: null,
      currentDayLow: null
    };
  }

  // Преобразуем строковые времена сессий в минуты МСК
  const parseMskMins = (hhMm: string) => {
    const [h, m] = hhMm.split(":").map(Number);
    return h * 60 + m;
  };

  const asiaStart = 0;
  const asiaEnd = 8 * 60; // 08:00 МСК
  const londonStart = parseMskMins(schedule.londonOpenMsk);
  const londonEnd = parseMskMins(schedule.londonCloseMsk);
  const nyStart = parseMskMins(schedule.usOpenMsk);
  const nyEnd = parseMskMins(schedule.usCloseMsk); // 00:00 = 1440 mins or 23:00 = 1380 mins

  // Группируем по торговому дню инструмента для вычисления PDH / PDL
  const daysMap = new Map<string, { high: number; low: number; candles: CandleLike[] }>();
  for (const c of candles) {
    const { dayKey } = getTimeInTradingZone(c.time, symbol);
    let d = daysMap.get(dayKey);
    if (!d) {
      d = { high: -Infinity, low: Infinity, candles: [] };
      daysMap.set(dayKey, d);
    }
    if (c.high > d.high) d.high = c.high;
    if (c.low < d.low) d.low = c.low;
    d.candles.push(c);
  }

  const sortedDays = Array.from(daysMap.keys()).sort();
  const currentDayKey = sortedDays[sortedDays.length - 1];
  const currentDayData = daysMap.get(currentDayKey);
  const prevDayKey = sortedDays.length >= 2 ? sortedDays[sortedDays.length - 2] : null;
  const prevDayData = prevDayKey ? daysMap.get(prevDayKey) : null;

  const pdh = prevDayData ? Number(prevDayData.high.toFixed(2)) : null;
  const pdl = prevDayData ? Number(prevDayData.low.toFixed(2)) : null;
  const currentDayHigh = currentDayData ? Number(currentDayData.high.toFixed(2)) : null;
  const currentDayLow = currentDayData ? Number(currentDayData.low.toFixed(2)) : null;

  // Ищем бары сессий текущего или последнего дня
  const getSessionStatsForDay = (startMin: number, endMin: number): SessionStats | null => {
    // Берём последние 150 свечей
    const sub = candles.slice(-150);
    const sessionCandles: CandleLike[] = [];

    for (const c of sub) {
      const { mskMins } = getTimeInTradingZone(c.time, symbol);
      let inSession = false;
      if (endMin > startMin) {
        inSession = mskMins >= startMin && mskMins < endMin;
      } else {
        // Пересекает полночь (например 17:30 - 00:00 или 17:30 - 01:00)
        inSession = mskMins >= startMin || mskMins < endMin;
      }
      if (inSession) {
        sessionCandles.push(c);
      }
    }

    if (sessionCandles.length === 0) return null;

    // Берём последнюю непрерывную группу свечей этой сессии
    let high = -Infinity;
    let low = Infinity;
    const open = sessionCandles[0].open;
    const close = sessionCandles[sessionCandles.length - 1].close;

    for (const sc of sessionCandles) {
      if (sc.high > high) high = sc.high;
      if (sc.low < low) low = sc.low;
    }

    const lastCandle = [...candles].reverse().find(c => toMs(c.time) > 0) || candles[candles.length - 1];
    const { mskMins: nowMins } = getTimeInTradingZone(lastCandle.time, symbol);
    let active = false;
    if (endMin > startMin) {
      active = nowMins >= startMin && nowMins < endMin;
    } else {
      active = nowMins >= startMin || nowMins < endMin;
    }

    return {
      open: Number(open.toFixed(2)),
      high: Number(high.toFixed(2)),
      low: Number(low.toFixed(2)),
      close: Number(close.toFixed(2)),
      active
    };
  };

  const asia = getSessionStatsForDay(asiaStart, asiaEnd);
  const london = getSessionStatsForDay(londonStart, londonEnd);
  const ny = getSessionStatsForDay(nyStart, nyEnd);

  return {
    asia,
    london,
    ny,
    pdh,
    pdl,
    currentDayHigh,
    currentDayLow
  };
}

/**
 * 3. Liquidity Pools (EQH, EQL, PDH, PDL, ASIA_H, ASIA_L, swept) — единая реализация из src/lib/marketStructure.ts
 */
export function detectLiquidityPools(
  candles: CandleLike[],
  tolPct: number = MARKET_STRUCTURE_CONFIG.poolDefaultTolerance,
  sessionLevels?: SessionLevelsResult | null,
  symbol: string = "XAUUSD"
): LiquidityPool[] {
  const raw = sharedDetectLiquidityPools(candles, {
    tolerance: tolPct,
    fractalWidth: MARKET_STRUCTURE_CONFIG.fractalPropContextWidth,
    symbol,
    sessionLevels: sessionLevels || null,
    maxAgeBars: MARKET_STRUCTURE_CONFIG.maxAgeBars,
    sweepFreshBars: MARKET_STRUCTURE_CONFIG.sweepFreshBars,
    maxPoolsOutput: MARKET_STRUCTURE_CONFIG.maxPoolsOutput
  });
  return raw.filter(
    (p): p is LiquidityPool =>
      p.type === "EQH" ||
      p.type === "EQL" ||
      p.type === "PDH" ||
      p.type === "PDL" ||
      p.type === "ASIA_H" ||
      p.type === "ASIA_L"
  );
}

/**
 * 4. Order Flow (дельты, CVD, дивергенция, поглощение)
 */
export function computeOrderFlow(candles: CandleLike[]): OrderFlowResult | null {
  if (!candles || candles.length < 20) return null;

  const n = candles.length;
  const barDeltas: number[] = [];
  let cvd = 0;

  for (let i = 0; i < n; i++) {
    const c = candles[i];
    const range = Math.max(0.0001, c.high - c.low);
    // Прокси-дельта свечи по положению закрытия (при отсутствии тиковых данных по сделкам)
    const delta = (c.volume > 0 ? c.volume : 0) * (((c.close - c.low) - (c.high - c.close)) / range);
    barDeltas.push(delta);
    cvd += delta;
  }

  // Расчёт дивергенции: последние 10 баров против предыдущих 10 баров
  const last10 = candles.slice(-10);
  const prev10 = candles.slice(-20, -10);
  const last10Deltas = barDeltas.slice(-10);
  const prev10Deltas = barDeltas.slice(-20, -10);

  const maxPriceLast10 = Math.max(...last10.map(c => c.high));
  const maxPricePrev10 = Math.max(...prev10.map(c => c.high));
  const minPriceLast10 = Math.min(...last10.map(c => c.low));
  const minPricePrev10 = Math.min(...prev10.map(c => c.low));

  const maxDeltaLast10 = Math.max(...last10Deltas);
  const maxDeltaPrev10 = Math.max(...prev10Deltas);
  const minDeltaLast10 = Math.min(...last10Deltas);
  const minDeltaPrev10 = Math.min(...prev10Deltas);

  let deltaDivergence: "BULLISH" | "BEARISH" | "NONE" = "NONE";
  let divergenceDetails: string | undefined;

  // Медвежья дивергенция: цена сделала Higher High (HH), а прокси-дельта сделала Lower High (LH)
  if (maxPriceLast10 > maxPricePrev10 && maxDeltaLast10 < maxDeltaPrev10) {
    deltaDivergence = "BEARISH";
    divergenceDetails = `Медвежья дивергенция (прокси-дельта): цена обновила хай (${maxPriceLast10.toFixed(2)} > ${maxPricePrev10.toFixed(2)}), но пик прокси-дельты затухает (${Math.round(maxDeltaLast10)} < ${Math.round(maxDeltaPrev10)}).`;
  }
  // Бычья дивергенция: цена сделала Lower Low (LL), а прокси-дельта сделала Higher Low (HL)
  else if (minPriceLast10 < minPricePrev10 && minDeltaLast10 > minDeltaPrev10) {
    deltaDivergence = "BULLISH";
    divergenceDetails = `Бычья дивергенция (прокси-дельта): цена обновила лоу (${minPriceLast10.toFixed(2)} < ${minPricePrev10.toFixed(2)}), но прокси-дельта показала растущее дно (${Math.round(minDeltaLast10)} > ${Math.round(minDeltaPrev10)}).`;
  }

  // Детекция поглощения (Absorption):
  // Бар с |delta| > 2 * SMA20(|delta|) и телом < 0.35 * range
  let absorption: AbsorptionEvent | null = null;
  const last20Deltas = barDeltas.slice(-20);
  const avgAbsDelta = last20Deltas.reduce((acc, d) => acc + Math.abs(d), 0) / Math.max(1, last20Deltas.length);

  for (let i = n - 1; i >= Math.max(0, n - 15); i--) {
    const c = candles[i];
    const delta = barDeltas[i];
    const range = c.high - c.low;
    const body = Math.abs(c.close - c.open);

    if (Math.abs(delta) > 2 * avgAbsDelta && range > 0 && body < 0.35 * range) {
      absorption = {
        side: delta > 0 ? "BUY" : "SELL",
        price: Number(c.close.toFixed(2)),
        barsAgo: n - 1 - i,
        delta: Math.round(delta),
        volume: Math.round(c.volume || 1)
      };
      break;
    }
  }

  return {
    cvd: Math.round(cvd),
    recentDelta: Math.round(barDeltas[n - 1] || 0),
    deltaDivergence,
    divergenceDetails,
    absorption
  };
}

/**
 * 5. ADR (Average Daily Range 14 дней, used today, usedPct)
 */
export function computeAdr(candles: CandleLike[], symbol: string = "XAUUSD"): AdrResult | null {
  if (!candles || candles.length < 20) return null;

  // Группируем по торговому дню с учётом символа и DST
  const daysMap = new Map<string, { high: number; low: number; firstBarMs: number }>();
  const timesMs: number[] = [];
  for (const c of candles) {
    const tMs = toMs(c.time);
    if (tMs <= 0) continue;
    timesMs.push(tMs);
    const dayKey = getTradingDayKey(tMs, symbol);
    let d = daysMap.get(dayKey);
    if (!d) {
      d = { high: -Infinity, low: Infinity, firstBarMs: tMs };
      daysMap.set(dayKey, d);
    }
    if (tMs < d.firstBarMs) d.firstBarMs = tMs;
    if (c.high > d.high) d.high = c.high;
    if (c.low < d.low) d.low = c.low;
  }

  const sortedDays = Array.from(daysMap.keys()).sort();
  if (sortedDays.length === 0) return null;

  // Оценка шага баров (отличаем внутридневные окна от дневных свечей 1d)
  const sortedTimes = timesMs.slice().sort((a, b) => a - b);
  const deltas: number[] = [];
  for (let i = 1; i < sortedTimes.length; i++) {
    const dt = sortedTimes[i] - sortedTimes[i - 1];
    if (dt > 0) deltas.push(dt);
  }
  deltas.sort((a, b) => a - b);
  const medianStepMs = deltas.length > 0 ? deltas[Math.floor(deltas.length / 2)] : 0;

  const currentDayKey = sortedDays[sortedDays.length - 1];
  const currentDay = daysMap.get(currentDayKey)!;
  const todayRange = Number(Math.max(0, currentDay.high - currentDay.low).toFixed(2));

  // Предыдущие завершённые дни (без текущего незаконченного дня)
  let prevDays = sortedDays.slice(0, sortedDays.length - 1);

  // Для внутридневного окна исключаем первый неполный день, если его первая свеча началась заметно позже начала торгового дня
  if (prevDays.length > 0 && medianStepMs > 0 && medianStepMs < 12 * 3600_000) {
    const firstDayKey = prevDays[0];
    const firstDayData = daysMap.get(firstDayKey);
    const dayStartMs = getTradingDayStartUtcMs(firstDayKey, symbol);
    const rule = getTradingDayConfigForSymbol(symbol);
    // На MOEX основная торговля открывается с 07:00 МСК (+7 ч от 00:00 МСК)
    const sessionOpenOffsetMs = rule.assetClass === "MOEX" ? 7 * 3600_000 : 0;
    const toleranceMs = Math.max(medianStepMs * 1.5, 90 * 60_000);
    if (firstDayData && dayStartMs > 0 && firstDayData.firstBarMs > dayStartMs + sessionOpenOffsetMs + toleranceMs) {
      prevDays = prevDays.slice(1);
    }
  }

  // Требуется строго >= 10 полных дневных корзин; иначе adr.available = false, usedPct = null
  if (prevDays.length < 10) {
    return {
      available: false,
      adr14: null,
      todayRange,
      usedPct: null
    };
  }

  // Расчёт среднего за последние 14 завершённых дней (без fallback на todayRange!)
  const adrDays = prevDays.slice(Math.max(0, prevDays.length - 14));
  let sumRanges = 0;
  for (const k of adrDays) {
    const d = daysMap.get(k)!;
    sumRanges += (d.high - d.low);
  }

  const adr14 = Number((sumRanges / adrDays.length).toFixed(2));
  const usedPct = adr14 > 0 ? Number(((todayRange / adr14) * 100).toFixed(1)) : null;

  if (!isFinite(adr14) || adr14 <= 0 || usedPct === null || !isFinite(usedPct)) {
    return {
      available: false,
      adr14: null,
      todayRange,
      usedPct: null
    };
  }

  return {
    available: true,
    adr14,
    todayRange,
    usedPct
  };
}

/**
 * 6. Свинг-структура (HH/HL/LH/LL, BOS, тренд) — единая реализация из src/lib/marketStructure.ts
 */
export function computeStructureSwings(candles: CandleLike[], len: number = 5): StructureResult | null {
  return sharedComputeStructureSwings(candles, len);
}

/**
 * 7. Главный агрегатор: buildPropContext
 * Если candles.length < 50 -> все поля null и reason "Недостаточно данных".
 * Без фабрикаций и подмен.
 */
export function buildPropContext(
  candlesOrParams:
    | CandleLike[]
    | {
        candles: CandleLike[];
        symbol?: string;
        timeframe?: string;
        gexReport?: any;
        schedule?: SessionSchedule;
      },
  _tfSec?: number,
  date: Date = new Date(),
  symbol?: string,
  timeframe?: string
): PropDeskContext {
  let candles: CandleLike[];
  let gexReport: any = null;
  let scheduleOverride: SessionSchedule | null = null;

  if (candlesOrParams && !Array.isArray(candlesOrParams) && typeof candlesOrParams === "object" && "candles" in candlesOrParams) {
    const opts = candlesOrParams as {
      candles: CandleLike[];
      symbol?: string;
      timeframe?: string;
      gexReport?: any;
      schedule?: SessionSchedule;
    };
    candles = opts.candles;
    symbol = opts.symbol || symbol;
    timeframe = opts.timeframe || timeframe;
    gexReport = opts.gexReport || null;
    scheduleOverride = opts.schedule || null;
  } else {
    candles = candlesOrParams as CandleLike[];
  }

  const schedule = scheduleOverride || getSessionSchedule(date);

  const usableGexReport =
    gexReport &&
    !gexReport.isSynthetic &&
    !gexReport.isDataStale &&
    !gexReport.lowConfidence &&
    !gexReport.unavailable &&
    Number(gexReport.spotPrice) > 0
      ? gexReport
      : null;

  if (!candles || candles.length < 50) {
    return {
      available: false,
      reason: "Недостаточно данных для prop-контекста (требуется >= 50 свечей)",
      timestamp: date.getTime(),
      symbol,
      timeframe,
      schedule,
      volumeProfile: null,
      sessionLevels: null,
      liquidityPools: [],
      orderFlow: null,
      adr: null,
      structure: null,
      gex: usableGexReport
    };
  }

  const effSymbol = symbol || "XAUUSD";
  const volumeProfile = computeVolumeProfile(candles);
  const sessionLevels = computeSessionLevels(candles, schedule, effSymbol);
  const liquidityPools = detectLiquidityPools(candles, MARKET_STRUCTURE_CONFIG.poolDefaultTolerance, sessionLevels, effSymbol);
  const orderFlow = computeOrderFlow(candles);
  const adr = computeAdr(candles, effSymbol);
  const structure = computeStructureSwings(candles, 5);

  return {
    available: true,
    timestamp: date.getTime(),
    symbol,
    timeframe,
    schedule,
    volumeProfile,
    sessionLevels,
    liquidityPools,
    orderFlow,
    adr,
    structure,
    gex: usableGexReport
  };
}
