import { atrWilderSeries, normCdf } from "./indicators";
import type { GexQuality } from "./unifiedForecastEngine";

/**
 * Конфигурация модели времени касания уровней и конуса волатильности на графике.
 */
export const ZIGZAG_TIMING_CONFIG = {
  /** Фолбэк-делитель ATR -> σ одного бара (используется только если история < 21 свечи) */
  atrToSigmaDivisor: 1.25,
  /** Минимальное число баров до узла схемы сценария */
  minBars: 2,
  /** Максимальное число баров на горизонте схемы сценария */
  maxBars: 48,
  /** Горизонт конуса ожидаемого движения и вероятности касания (в барах) */
  coneHorizonBars: 20,
  /** Множители σ для границ конуса */
  coneSigmas: [1, 2] as const,
  /** Минимальный объём выборки для показа исторической частоты */
  minCalibrationSample: 30
} as const;

export const EMPIRICAL_TOUCH_DISTANCES_ATR = [0.5, 1.0, 1.5, 2.0, 2.5, 3.0, 3.5, 4.0] as const;

export interface TouchCandleLike {
  close: number;
  high: number;
  low: number;
}

export interface EmpiricalTouchBucket {
  distanceAtr: number;
  upFrequency: number | null;
  upHits: number;
  downFrequency: number | null;
  downHits: number;
  sampleSize: number;
}

export interface EmpiricalTouchTable {
  horizonBars: number;
  lookbackBars: number;
  atrToSigma: number;
  buckets: EmpiricalTouchBucket[];
  computedAt: number;
}

export interface VolatilityConePoint {
  step: number;
  logical: number;
  time: number;
  upper1: number;
  lower1: number;
  upper2: number;
  lower2: number;
}

export interface VolatilityConeData {
  startLogical: number;
  startTime: number;
  startPrice: number;
  sigmaBar: number;
  horizonBars: number;
  source: "IV" | "ATR";
  points: VolatilityConePoint[];
}

export interface ScenarioCalibrationBucketLike {
  bucket: string;
  minScore: number;
  maxScore: number;
  sampleSize: number;
  winsTp1: number;
  historicalFrequencyPct: number | null;
}

export interface SigmaBarParams {
  atr: number;
  spot: number;
  tfSec: number;
  impliedVolPct?: number | null;
  gexQuality?: GexQuality | string | null;
  /** Эмпирическое отношение ATR / σ_close-to-close по данным (8.6 г) */
  atrToSigma?: number | null;
}

/**
 * 8.6 (г) + D3: Эмпирическая оценка отношения ATR / σ по стандартному отклонению приращений close-to-close.
 * Причина расхождения на реальном XAUUSD 15m (≈1.05 в конце ряда vs ≈1.29 по скользящим 500-барным окнам):
 *   ранее в числителе брался мгновенный ATR(14) только последнего бара (в конце CSV ATR14=9.05, поэтому 9.05/8.59=1.054),
 *   а в знаменателе — σ приращений за все lookbackBars (500 баров), что смешивало два разных горизонта волатильности.
 *   Кроме того, в окнах 500 баров хвосты после сессионных пауз занижают σ относительно локальных 14-барных всплесков (медиана ≈1.33).
 * Исправление: если явный `options.atr` не передан, берём средний валидный ATR(14) на том же окне `slice`,
 * что даёт согласованную по горизонту оценку (на XAUUSD 15m без межсессионных гэпов ≈ 1.251, в полном соответствии с теоретическим ~1.25).
 * При недостатке баров (< 21) возвращает фолбэк ZIGZAG_TIMING_CONFIG.atrToSigmaDivisor (1.25).
 */
export function computeEmpiricalAtrToSigma(
  candles: TouchCandleLike[],
  options?: { atr?: number; atrPeriod?: number; lookbackBars?: number }
): number {
  const atrPeriod = options?.atrPeriod ?? 14;
  const lookbackBars = options?.lookbackBars ?? 500;
  if (!Array.isArray(candles) || candles.length < Math.max(21, atrPeriod + 2)) {
    return ZIGZAG_TIMING_CONFIG.atrToSigmaDivisor;
  }

  const slice = candles.length > lookbackBars ? candles.slice(-lookbackBars) : candles;
  const deltas: number[] = [];
  for (let i = 1; i < slice.length; i++) {
    const prev = slice[i - 1];
    const cur = slice[i];
    if (prev && cur && Number.isFinite(prev.close) && Number.isFinite(cur.close)) {
      deltas.push(cur.close - prev.close);
    }
  }
  if (deltas.length < 20) return ZIGZAG_TIMING_CONFIG.atrToSigmaDivisor;

  const mean = deltas.reduce((s, d) => s + d, 0) / deltas.length;
  const variance = deltas.reduce((s, d) => s + (d - mean) ** 2, 0) / (deltas.length - 1);
  const sigmaClose = Math.sqrt(Math.max(0, variance));
  if (!(sigmaClose > 0) || !Number.isFinite(sigmaClose)) {
    return ZIGZAG_TIMING_CONFIG.atrToSigmaDivisor;
  }

  let atrVal = options?.atr;
  if (!(typeof atrVal === "number" && Number.isFinite(atrVal) && atrVal > 0)) {
    const atrSeries = atrWilderSeries(slice, atrPeriod);
    const validAtrs: number[] = [];
    for (let i = atrPeriod; i < atrSeries.length; i++) {
      if (Number.isFinite(atrSeries[i]) && atrSeries[i] > 0) {
        validAtrs.push(atrSeries[i]);
      }
    }
    atrVal = validAtrs.length > 0
      ? validAtrs.reduce((s, v) => s + v, 0) / validAtrs.length
      : atrSeries[atrSeries.length - 1];
  }
  if (!Number.isFinite(atrVal) || !(atrVal! > 0)) {
    return ZIGZAG_TIMING_CONFIG.atrToSigmaDivisor;
  }

  const ratio = atrVal! / sigmaClose;
  if (!Number.isFinite(ratio) || ratio <= 0) return ZIGZAG_TIMING_CONFIG.atrToSigmaDivisor;
  return Number(Math.max(0.5, Math.min(3.5, ratio)).toFixed(4));
}

/**
 * 8.6 (а): Эмпирическая таблица частот касания уровней на расстоянии d ∈ {0.5..4.0} ATR
 * за горизонт N баров отдельно вверх (high >= close + d·ATR) и вниз (low <= close - d·ATR).
 */
export function computeEmpiricalTouchTable(
  candles: TouchCandleLike[],
  options?: {
    horizonBars?: number;
    lookbackBars?: number;
    distancesAtr?: readonly number[];
    atrPeriod?: number;
    atrToSigma?: number;
  }
): EmpiricalTouchTable | null {
  const horizonBars = Math.max(1, Math.round(options?.horizonBars ?? ZIGZAG_TIMING_CONFIG.coneHorizonBars));
  const lookbackBars = Math.max(50, Math.round(options?.lookbackBars ?? 600));
  const atrPeriod = options?.atrPeriod ?? 14;
  const distances = options?.distancesAtr ?? EMPIRICAL_TOUCH_DISTANCES_ATR;

  if (!Array.isArray(candles) || candles.length < atrPeriod + horizonBars + 2) {
    return null;
  }

  const relevant = candles.length > lookbackBars + atrPeriod + horizonBars
    ? candles.slice(-(lookbackBars + atrPeriod + horizonBars))
    : candles;

  const atrSeries = atrWilderSeries(relevant, atrPeriod);
  const endOrigin = relevant.length - 1 - horizonBars;
  const startOrigin = Math.max(atrPeriod, endOrigin - lookbackBars + 1);
  if (endOrigin < startOrigin) return null;

  const upHits = new Array<number>(distances.length).fill(0);
  const downHits = new Array<number>(distances.length).fill(0);
  let sampleSize = 0;

  for (let i = startOrigin; i <= endOrigin; i++) {
    const atrVal = atrSeries[i];
    const originClose = relevant[i]?.close;
    if (!Number.isFinite(atrVal) || !(atrVal > 0) || !Number.isFinite(originClose)) continue;

    let maxHigh = -Infinity;
    let minLow = Infinity;
    for (let j = i + 1; j <= i + horizonBars; j++) {
      const b = relevant[j];
      if (!b) continue;
      if (Number.isFinite(b.high) && b.high > maxHigh) maxHigh = b.high;
      if (Number.isFinite(b.low) && b.low < minLow) minLow = b.low;
    }
    if (!Number.isFinite(maxHigh) || !Number.isFinite(minLow)) continue;

    sampleSize += 1;
    const upDist = maxHigh - originClose;
    const downDist = originClose - minLow;
    for (let b = 0; b < distances.length; b++) {
      const thresh = distances[b] * atrVal;
      if (upDist >= thresh) upHits[b] += 1;
      if (downDist >= thresh) downHits[b] += 1;
    }
  }

  if (sampleSize === 0) return null;

  const buckets: EmpiricalTouchBucket[] = distances.map((d, b) => ({
    distanceAtr: d,
    upFrequency: Number((upHits[b] / sampleSize).toFixed(4)),
    upHits: upHits[b],
    downFrequency: Number((downHits[b] / sampleSize).toFixed(4)),
    downHits: downHits[b],
    sampleSize
  }));

  const atrToSigma =
    typeof options?.atrToSigma === "number" && Number.isFinite(options.atrToSigma) && options.atrToSigma > 0
      ? options.atrToSigma
      : computeEmpiricalAtrToSigma(relevant, { atrPeriod, lookbackBars });

  return {
    horizonBars,
    lookbackBars: relevant.length,
    atrToSigma,
    buckets,
    computedAt: Date.now()
  };
}

/**
 * Линейная интерполяция эмпирической вероятности касания из таблицы по расстоянию в ATR и направлению (UP / DOWN).
 * Возвращает null, если выборка < minCalibrationSample (30) или расстояние > max bucket + 0.25 ATR.
 */
export function lookupEmpiricalTouchProbability(
  table: EmpiricalTouchTable | null | undefined,
  distanceAtr: number,
  direction: "UP" | "DOWN"
): { frequencyPct: number; probability: number; sampleSize: number } | null {
  if (
    !table ||
    !Array.isArray(table.buckets) ||
    table.buckets.length === 0 ||
    !Number.isFinite(distanceAtr) ||
    distanceAtr < 0
  ) {
    return null;
  }

  const valid = table.buckets
    .filter(
      b =>
        b &&
        b.sampleSize >= ZIGZAG_TIMING_CONFIG.minCalibrationSample &&
        (direction === "UP" ? b.upFrequency !== null : b.downFrequency !== null)
    )
    .sort((a, b) => a.distanceAtr - b.distanceAtr);

  if (valid.length === 0) return null;

  const getFreq = (b: EmpiricalTouchBucket) =>
    direction === "UP" ? (b.upFrequency as number) : (b.downFrequency as number);

  if (distanceAtr > valid[valid.length - 1].distanceAtr + 0.25) {
    return null;
  }

  let prob: number;
  let sampleSize = valid[0].sampleSize;

  if (distanceAtr <= valid[0].distanceAtr) {
    const ratio = valid[0].distanceAtr > 0 ? distanceAtr / valid[0].distanceAtr : 0;
    prob = 1.0 + ratio * (getFreq(valid[0]) - 1.0);
    sampleSize = valid[0].sampleSize;
  } else if (distanceAtr >= valid[valid.length - 1].distanceAtr) {
    prob = getFreq(valid[valid.length - 1]);
    sampleSize = valid[valid.length - 1].sampleSize;
  } else {
    prob = getFreq(valid[0]);
    for (let i = 0; i < valid.length - 1; i++) {
      const b0 = valid[i];
      const b1 = valid[i + 1];
      if (distanceAtr >= b0.distanceAtr && distanceAtr <= b1.distanceAtr) {
        const span = b1.distanceAtr - b0.distanceAtr;
        const t = span > 0 ? (distanceAtr - b0.distanceAtr) / span : 0;
        prob = getFreq(b0) + t * (getFreq(b1) - getFreq(b0));
        sampleSize = Math.min(b0.sampleSize, b1.sampleSize);
        break;
      }
    }
  }

  const clamped = Math.max(0, Math.min(1, prob));
  return {
    probability: clamped,
    frequencyPct: Number((clamped * 100).toFixed(1)),
    sampleSize
  };
}

/**
 * Оценка стандартного отклонения цены за 1 бар:
 * - если GEX живой ("live") и доступна годовая IV в % -> spot * (IV/100) * sqrt(tfSec / секунд_в_году);
 * - иначе оценка через ATR / empirical(ATR/σ) (фолбэк 1.25).
 */
export function computeSigmaPerBar(params: SigmaBarParams): {
  sigmaBar: number;
  source: "IV" | "ATR";
} {
  const { atr, spot, tfSec, impliedVolPct, gexQuality, atrToSigma } = params;
  const safeTfSec = Number.isFinite(tfSec) && tfSec > 0 ? tfSec : 900;

  if (
    gexQuality === "live" &&
    typeof impliedVolPct === "number" &&
    Number.isFinite(impliedVolPct) &&
    impliedVolPct > 0 &&
    Number.isFinite(spot) &&
    spot > 0
  ) {
    const ivDec = impliedVolPct / 100;
    const sigmaIv = spot * ivDec * Math.sqrt(safeTfSec / (365 * 86400));
    if (Number.isFinite(sigmaIv) && sigmaIv > 0) {
      return { sigmaBar: sigmaIv, source: "IV" };
    }
  }

  const safeAtr =
    Number.isFinite(atr) && atr > 0
      ? atr
      : Number.isFinite(spot) && spot > 0
      ? spot * 0.002
      : 1;
  const divisor =
    typeof atrToSigma === "number" && Number.isFinite(atrToSigma) && atrToSigma > 0
      ? atrToSigma
      : ZIGZAG_TIMING_CONFIG.atrToSigmaDivisor;
  return {
    sigmaBar: Math.max(1e-6, safeAtr / divisor),
    source: "ATR"
  };
}

/**
 * Ожидаемое число баров до касания расстояния d при волатильности бара σ_bar:
 * bars ≈ clamp(round((d / σ_bar)^2), minBars, maxBars).
 */
export function computeExpectedTouchBars(
  distance: number,
  sigmaBar: number,
  cfg: { atrToSigmaDivisor: number; minBars: number; maxBars: number } = ZIGZAG_TIMING_CONFIG
): number {
  if (!Number.isFinite(distance) || !Number.isFinite(sigmaBar) || sigmaBar <= 0) {
    return cfg.minBars;
  }
  const raw = Math.round((Math.abs(distance) / sigmaBar) ** 2);
  if (!Number.isFinite(raw)) return cfg.minBars;
  return Math.max(cfg.minBars, Math.min(cfg.maxBars, raw));
}

/**
 * Построение конуса ожидаемого движения ±1σ и ±2σ от последней закрытой свечи.
 */
export function computeVolatilityCone(params: {
  startLogical: number;
  startTime: number;
  startPrice: number;
  sigmaBar: number;
  tfSec: number;
  source: "IV" | "ATR";
  horizonBars?: number;
}): VolatilityConeData | null {
  const {
    startLogical,
    startTime,
    startPrice,
    sigmaBar,
    tfSec,
    source,
    horizonBars = ZIGZAG_TIMING_CONFIG.coneHorizonBars
  } = params;

  if (
    !Number.isFinite(startPrice) ||
    startPrice <= 0 ||
    !Number.isFinite(sigmaBar) ||
    sigmaBar <= 0 ||
    !Number.isFinite(horizonBars) ||
    horizonBars < 1
  ) {
    return null;
  }

  const steps = Math.round(horizonBars);
  const points: VolatilityConePoint[] = [];
  for (let t = 0; t <= steps; t++) {
    const spread1 = sigmaBar * Math.sqrt(t);
    const spread2 = 2 * spread1;
    points.push({
      step: t,
      logical: startLogical + t,
      time: startTime + t * tfSec,
      upper1: startPrice + spread1,
      lower1: startPrice - spread1,
      upper2: startPrice + spread2,
      lower2: startPrice - spread2
    });
  }

  return {
    startLogical,
    startTime,
    startPrice,
    sigmaBar,
    horizonBars: steps,
    source,
    points
  };
}

/**
 * Модельная верхняя оценка вероятности касания уровня на расстоянии d за горизонт N баров:
 * P ≈ 2 · (1 − Φ(d / (σ_bar · √N))). Используется только при отсутствии эмпирической таблицы.
 */
export function computeReflectionTouchProbability(
  distance: number,
  sigmaBar: number,
  horizonBars: number = ZIGZAG_TIMING_CONFIG.coneHorizonBars
): number {
  if (!Number.isFinite(distance) || Math.abs(distance) <= 1e-9) return 1;
  if (!Number.isFinite(sigmaBar) || sigmaBar <= 0 || !Number.isFinite(horizonBars) || horizonBars <= 0) {
    return 0;
  }
  const sigmaHorizon = sigmaBar * Math.sqrt(horizonBars);
  const z = Math.abs(distance) / sigmaHorizon;
  const p = 2 * (1 - normCdf(z));
  return Math.max(0, Math.min(1, p));
}

/**
 * Форматирование метки скоринга строго вместе с числом активных слоёв и качеством GEX.
 */
export function formatScoreBadge(
  score: number,
  activeLayersCount: number,
  gexQuality?: GexQuality | string | null
): string {
  const safeScore = Number.isFinite(score) ? score : 0;
  const safeLayers = Math.max(0, Math.round(activeLayersCount || 0));
  const qRaw = gexQuality || "unavailable";
  const qRu =
    qRaw === "live"
      ? "живой"
      : qRaw === "degraded"
      ? "усечённый"
      : qRaw === "stale"
      ? "устарел"
      : "нет";
  return `[S=${safeScore.toFixed(2)} • ${safeLayers} сл. • GEX:${qRu}]`;
}

/**
 * Поиск откалиброванной исторической частоты TP1 для текущего scoreNet.
 * Возвращает null при n < 30 или отсутствии данных (никогда не выдумывает цифры).
 */
export function matchCalibrationBucketFrequency(
  score: number,
  buckets?: ScenarioCalibrationBucketLike[] | null
): { frequencyPct: number; sampleSize: number } | null {
  if (!Array.isArray(buckets) || buckets.length === 0 || !Number.isFinite(score)) {
    return null;
  }
  const matched = buckets.find((b, idx) => {
    const isLast = idx === buckets.length - 1;
    return score >= b.minScore && (isLast ? score <= b.maxScore + 1e-9 : score < b.maxScore);
  });
  if (
    !matched ||
    matched.sampleSize < ZIGZAG_TIMING_CONFIG.minCalibrationSample ||
    matched.historicalFrequencyPct === null ||
    !Number.isFinite(matched.historicalFrequencyPct)
  ) {
    return null;
  }
  return {
    frequencyPct: matched.historicalFrequencyPct,
    sampleSize: matched.sampleSize
  };
}

/**
 * 8.6 (б, в): Подпись вероятности касания уровня на графике:
 * - При наличии эмпирических данных (n >= 30): «историческая частота X% (n=…)»
 * - Если эмпирики нет: теоретическое значение с пометкой «модельная верхняя оценка: X%».
 */
export function formatLevelProbabilityTag(
  modelProb: number,
  empiricalTouch?: { frequencyPct: number; sampleSize: number } | null,
  calibratedOutcome?: { frequencyPct: number; sampleSize: number } | null
): string {
  if (
    empiricalTouch &&
    Number.isFinite(empiricalTouch.frequencyPct) &&
    empiricalTouch.sampleSize >= ZIGZAG_TIMING_CONFIG.minCalibrationSample
  ) {
    const empStr = `историческая частота ${Math.round(empiricalTouch.frequencyPct)}% (n=${empiricalTouch.sampleSize})`;
    if (
      calibratedOutcome &&
      Number.isFinite(calibratedOutcome.frequencyPct) &&
      calibratedOutcome.sampleSize >= ZIGZAG_TIMING_CONFIG.minCalibrationSample
    ) {
      return `${empStr}, ист. TP1: ${calibratedOutcome.frequencyPct.toFixed(0)}% (n=${calibratedOutcome.sampleSize})`;
    }
    return empStr;
  }
  const pct = Math.max(0, Math.min(100, Math.round(modelProb * 100)));
  if (
    calibratedOutcome &&
    Number.isFinite(calibratedOutcome.frequencyPct) &&
    calibratedOutcome.sampleSize >= ZIGZAG_TIMING_CONFIG.minCalibrationSample
  ) {
    return `модельная верхняя оценка: ${pct}%, ист. частота: ${calibratedOutcome.frequencyPct.toFixed(0)}% (n=${calibratedOutcome.sampleSize})`;
  }
  return `модельная верхняя оценка: ${pct}%`;
}
