/**
 * Детерминированный генератор свечей (случайное блуждание с зерном)
 * для тестов отсутствия системного уклона и бэктеста.
 */

export interface SyntheticCandle {
  time: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

export interface GenerateSyntheticCandlesOptions {
  seed: number;
  count: number;
  startPrice?: number;
  startTimeMs?: number;
  intervalMs?: number;
  /** Средний дрейф за бар в долях (например, 0 для случайного блуждания без дрейфа) */
  drift?: number;
  /** Волатильность доходности за бар в долях (например, 0.0025 = 0.25%) */
  volatility?: number;
  /** Базовый объём свечи */
  baseVolume?: number;
}

export function createSeededRng(seed: number): () => number {
  let s = (seed >>> 0) || 1;
  return () => {
    // Mulberry32 PRNG
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function sampleNormal(rng: () => number): number {
  const u1 = Math.max(1e-12, rng());
  const u2 = rng();
  return Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
}

export function generateSyntheticCandles(opts: GenerateSyntheticCandlesOptions): SyntheticCandle[] {
  const {
    seed,
    count,
    startPrice = 4000,
    startTimeMs = Date.UTC(2026, 0, 5, 0, 0, 0),
    intervalMs = 15 * 60_000,
    drift = 0,
    volatility = 0.0025,
    baseVolume = 1000
  } = opts;

  const rng = createSeededRng(seed);
  const candles: SyntheticCandle[] = [];
  let price = startPrice;

  for (let i = 0; i < count; i++) {
    const z = sampleNormal(rng);
    const ret = drift - 0.5 * volatility * volatility + volatility * z;
    const open = price;
    const close = Math.max(0.01, open * Math.exp(ret));
    const wickUp = Math.abs(sampleNormal(rng)) * volatility * 0.65 * open;
    const wickDn = Math.abs(sampleNormal(rng)) * volatility * 0.65 * open;
    const high = Math.max(open, close) + wickUp;
    const low = Math.max(0.001, Math.min(open, close) - wickDn);
    const volNoise = Math.exp(sampleNormal(rng) * 0.45);
    const volume = Math.max(1, Math.round(baseVolume * volNoise));

    candles.push({
      time: startTimeMs + i * intervalMs,
      open: Number(open.toFixed(4)),
      high: Number(high.toFixed(4)),
      low: Number(low.toFixed(4)),
      close: Number(close.toFixed(4)),
      volume
    });

    price = close;
  }

  return candles;
}
