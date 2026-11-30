import { normCdf } from "./indicators";
import type { GexQuality } from "./unifiedForecastEngine";

/**
 * Конфигурация модели времени касания уровней и конуса волатильности на графике.
 */
export const ZIGZAG_TIMING_CONFIG = {
  /** Делитель ATR -> приближённая σ одного бара (ATR / 1.25) */
  atrToSigmaDivisor: 1.25,
  /** Минимальное число баров до узла схемы сценария */
  minBars: 2,
  /** Максимальное число баров на горизонте схемы сценария */
  maxBars: 48,
  /** Горизонт конуса ожидаемого движения и вероятности касания (в барах) */
  coneHorizonBars: 20,
  /** Множители σ для границ конуса */
  coneSigmas: [1, 2] as const,
  /** Минимальный объём выборки для показа исторической калиброванной частоты */
  minCalibrationSample: 30
} as const;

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
}

/**
 * Оценка стандартного отклонения цены за 1 бар:
 * - если GEX живой ("live") и доступна годовая IV в % -> spot * (IV/100) * sqrt(tfSec / секунд_в_году);
 * - иначе грубая оценка через ATR / 1.25.
 */
export function computeSigmaPerBar(params: SigmaBarParams): {
  sigmaBar: number;
  source: "IV" | "ATR";
} {
  const { atr, spot, tfSec, impliedVolPct, gexQuality } = params;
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
  return {
    sigmaBar: Math.max(1e-6, safeAtr / ZIGZAG_TIMING_CONFIG.atrToSigmaDivisor),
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
 * Оценка вероятности касания уровня на расстоянии d за горизонт N баров
 * по принципу отражения винеровского процесса:
 * P ≈ 2 · (1 − Φ(d / (σ_bar · √N))).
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
 * Подпись вероятности касания уровня:
 * всегда «модельная вероятность: X%» и, при наличии калибровки n>=30, «ист. частота: Y%».
 */
export function formatLevelProbabilityTag(
  modelProb: number,
  calibrated?: { frequencyPct: number; sampleSize: number } | null
): string {
  const pct = Math.max(0, Math.min(100, Math.round(modelProb * 100)));
  if (calibrated && Number.isFinite(calibrated.frequencyPct)) {
    return `модельная вероятность: ${pct}%, ист. частота: ${calibrated.frequencyPct.toFixed(0)}% (n=${calibrated.sampleSize})`;
  }
  return `модельная вероятность: ${pct}%`;
}
