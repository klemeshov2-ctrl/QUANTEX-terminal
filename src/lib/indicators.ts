/**
 * indicators.ts
 * Единые верифицированные технические индикаторы и лимиты риска для всех движков QUANTEX.
 */

export interface IndicatorCandle {
  open?: number;
  high: number;
  low: number;
  close: number;
}

export const RISK_LIMITS = {
  minAtr: 0.6,
  maxAtr: 1.6,
  htfMaxAtr: 2.0,
  getMaxAtr(timeframe?: string): number {
    const tf = String(timeframe || "").toLowerCase();
    return tf === "1d" || tf === "4h" ? 2.0 : 1.6;
  }
} as const;

/**
 * Серия ATR по методу Уайлдера (Wilder RMA, α = 1 / period).
 * Затравка на индексе `period`: простая средняя (SMA) первых `period` значений True Range (индексы 1..period).
 * Для индексов < period и при нехватке свечей (< period + 1) возвращает NaN.
 */
export function atrWilderSeries(
  candles: IndicatorCandle[],
  period: number = 14
): number[] {
  if (!Array.isArray(candles) || candles.length === 0) return [];
  const n = candles.length;
  const p = Math.floor(period);
  const out = new Array<number>(n).fill(NaN);

  if (!Number.isFinite(p) || p < 1 || n < p + 1) {
    return out;
  }

  let seedSum = 0;
  for (let i = 1; i <= p; i++) {
    const cur = candles[i];
    const prev = candles[i - 1];
    if (
      !cur ||
      !prev ||
      !Number.isFinite(cur.high) ||
      !Number.isFinite(cur.low) ||
      !Number.isFinite(prev.close)
    ) {
      return out;
    }
    const tr = Math.max(
      cur.high - cur.low,
      Math.abs(cur.high - prev.close),
      Math.abs(cur.low - prev.close)
    );
    if (!Number.isFinite(tr) || tr < 0) return out;
    seedSum += tr;
  }

  let rma = seedSum / p;
  out[p] = rma;

  for (let i = p + 1; i < n; i++) {
    const cur = candles[i];
    const prev = candles[i - 1];
    if (
      !cur ||
      !prev ||
      !Number.isFinite(cur.high) ||
      !Number.isFinite(cur.low) ||
      !Number.isFinite(prev.close)
    ) {
      out[i] = NaN;
      continue;
    }
    const tr = Math.max(
      cur.high - cur.low,
      Math.abs(cur.high - prev.close),
      Math.abs(cur.low - prev.close)
    );
    if (!Number.isFinite(tr) || tr < 0) {
      out[i] = NaN;
      continue;
    }
    if (!Number.isFinite(rma)) {
      out[i] = NaN;
      continue;
    }
    rma = (rma * (p - 1) + tr) / p;
    out[i] = rma;
  }

  return out;
}

/**
 * Текущее значение ATR по Уайлдеру (последний элемент серии).
 * При длине выборки < period + 1 возвращает NaN (без выдуманных констант).
 */
export function atrWilder(
  candles: IndicatorCandle[],
  period: number = 14
): number {
  const series = atrWilderSeries(candles, period);
  if (series.length === 0) return NaN;
  return series[series.length - 1];
}

// ============================================================================
// ОПЦИОННАЯ МАТЕМАТИКА (Black-Scholes q=0 и Black-76 для фьючерсов)
// ============================================================================

export function normPdf(x: number): number {
  return Math.exp(-0.5 * x * x) / Math.sqrt(2 * Math.PI);
}

export function normCdf(x: number): number {
  const a1 = 0.254829592;
  const a2 = -0.284496736;
  const a3 = 1.421413741;
  const a4 = -1.453152027;
  const a5 = 1.061405429;
  const p = 0.3275911;

  const sign = x < 0 ? -1 : 1;
  const absX = Math.abs(x) / Math.sqrt(2.0);
  const t = 1.0 / (1.0 + p * absX);
  const y = 1.0 - (((((a5 * t + a4) * t + a3) * t + a2) * t + a1) * t) * Math.exp(-absX * absX);
  return 0.5 * (1.0 + sign * y);
}

export interface OptionGreeksUnifiedOptions {
  /** true = модель Black-76 (фьючерсные опционы CME/MOEX/Deribit); false = Black-Scholes (спот/ETF с q=0) */
  isFutures?: boolean;
}

/**
 * Единая реализация Charm (изменение дельты за 1 календарный день при убывании времени до экспирации).
 *
 * Конвенция знака:
 * charm = Δ(S, K, σ, T - 1/365, r) - Δ(S, K, σ, T, r) ≈ -(∂Δ/∂T) / 365.
 * - Для OTM-колла (r=0, S < K, d2 < 0) при приближении экспирации дельта стремится к 0 сверху -> charm < 0.
 * - Для ITM-колла (r=0, S > K, d2 > 0) дельта стремится к 1 снизу -> charm > 0.
 */
export function computeOptionCharmPerDay(
  spot: number,
  strike: number,
  tYears: number,
  vol: number,
  isCall: boolean = true,
  rate: number = 0.04,
  options?: OptionGreeksUnifiedOptions
): number {
  if (
    !Number.isFinite(spot) || spot <= 0 ||
    !Number.isFinite(strike) || strike <= 0 ||
    !Number.isFinite(tYears) || tYears <= 0 ||
    !Number.isFinite(vol) || vol <= 0
  ) {
    return 0;
  }

  const safeSpot = Math.max(0.0001, spot);
  const safeStrike = Math.max(0.0001, strike);
  const safeT = Math.max(1 / (365 * 24), tYears);
  const safeVol = Math.max(0.01, Math.min(5.0, vol));
  const safeRate = Number.isFinite(rate) ? rate : 0.04;
  const sqrtT = Math.sqrt(safeT);
  const isFutures = Boolean(options?.isFutures);

  if (isFutures) {
    // Black-76: F = safeSpot, q_eff = r, Δ_call = e^{-rT}·Φ(d1), Δ_put = e^{-rT}·(Φ(d1) - 1)
    const d1 = (Math.log(safeSpot / safeStrike) + 0.5 * safeVol * safeVol * safeT) / (safeVol * sqrtT);
    const d2 = d1 - safeVol * sqrtT;
    const disc = Math.exp(-safeRate * safeT);
    const phi = normPdf(d1);
    const cdfTerm = isCall ? normCdf(d1) : normCdf(d1) - 1;
    // -∂Δ/∂T = e^{-rT} · (r·cdfTerm + φ(d1)·d2 / (2T))
    const raw = (disc * (safeRate * cdfTerm + (phi * d2) / (2 * safeT))) / 365;
    return Number.isFinite(raw) ? raw : 0;
  }

  // Black-Scholes (q = 0): ∂Δ/∂T = φ(d1)·(2rT - d2·σ·√T)/(2T·σ·√T) -> -(∂Δ/∂T)/365
  const d1 = (Math.log(safeSpot / safeStrike) + (safeRate + 0.5 * safeVol * safeVol) * safeT) / (safeVol * sqrtT);
  const d2 = d1 - safeVol * sqrtT;
  const raw = (-normPdf(d1) * (2 * safeRate * safeT - d2 * safeVol * sqrtT)) / (2 * safeT * safeVol * sqrtT * 365);
  return Number.isFinite(raw) ? raw : 0;
}

/**
 * Единый расчёт греков опциона (Black-Scholes при q=0 или Black-76 для фьючерсных контрактов).
 */
export function calculateOptionGreeksUnified(
  spot: number,
  strike: number,
  tYears: number,
  vol: number,
  isCall: boolean,
  rate: number = 0.04,
  options?: OptionGreeksUnifiedOptions
): {
  gamma: number;
  delta: number;
  vanna: number;
  charm: number;
  model: "black76" | "black-scholes";
} {
  const safeSpot = Math.max(0.0001, !Number.isFinite(spot) || spot <= 0 ? 1 : spot);
  const safeStrike = Math.max(0.0001, !Number.isFinite(strike) || strike <= 0 ? 1 : strike);
  const safeT = Math.max(1 / (365 * 24), !Number.isFinite(tYears) || tYears <= 0 ? 1 / 365 : tYears);
  const safeVol = Math.max(0.01, Math.min(5.0, !Number.isFinite(vol) || vol <= 0 ? 0.20 : vol));
  const safeRate = Number.isFinite(rate) ? rate : 0.04;
  const sqrtT = Math.sqrt(safeT);
  const isFutures = Boolean(options?.isFutures);

  if (isFutures) {
    const d1 = (Math.log(safeSpot / safeStrike) + 0.5 * safeVol * safeVol * safeT) / (safeVol * sqrtT);
    const d2 = d1 - safeVol * sqrtT;
    const disc = Math.exp(-safeRate * safeT);
    const rawGamma = (disc * normPdf(d1)) / (safeSpot * safeVol * sqrtT);
    const gamma = Number.isFinite(rawGamma) && rawGamma >= 0 ? rawGamma : 0;
    const delta = isCall ? disc * normCdf(d1) : disc * (normCdf(d1) - 1);
    const vanna = Number.isFinite(d2) ? (-disc * normPdf(d1) * d2) / safeVol : 0;
    const charm = computeOptionCharmPerDay(safeSpot, safeStrike, safeT, safeVol, isCall, safeRate, { isFutures: true });
    return { gamma, delta, vanna, charm, model: "black76" };
  }

  const d1 = (Math.log(safeSpot / safeStrike) + (safeRate + 0.5 * safeVol * safeVol) * safeT) / (safeVol * sqrtT);
  const d2 = d1 - safeVol * sqrtT;
  const rawGamma = normPdf(d1) / (safeSpot * safeVol * sqrtT);
  const gamma = Number.isFinite(rawGamma) && rawGamma >= 0 ? rawGamma : 0;
  const delta = isCall ? normCdf(d1) : normCdf(d1) - 1;
  const vanna = Number.isFinite(d2) ? (-normPdf(d1) * d2) / safeVol : 0;
  const charm = computeOptionCharmPerDay(safeSpot, safeStrike, safeT, safeVol, isCall, safeRate, { isFutures: false });

  return { gamma, delta, vanna, charm, model: "black-scholes" };
}

