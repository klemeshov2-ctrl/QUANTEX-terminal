/**
 * confluenceEngine.ts
 * "Confluence Liquidity Ladder v1" (CLL)
 * Математический движок институционального консенсуса и ступенчатых прогнозных линий:
 * 1. Volume Profile (POC, VAH, VAL на 200 барах, 70% Value Area)
 * 2. Детектор пулов ликвидности (EQH, EQL, Session High/Low, PDH, PDL)
 * 3. 6 слоёв консенсуса (GEX, Volume Profile, Liquidity Pools [только свежие свипы], Order Flow, SMC, Session Timing)
 * 4. Правила валидации: CONFLUENCE_THRESHOLDS {minLayers=4, minNet=0.45, minScore=0.70}, участие L1 или L2
 * 5. Валидация цены при создании ST0_PENDING: close не за TP1/SL, |close-entryMid| <= MAX_ENTRY_DIST_ATR (1.0 ATR), ход <= 50% до TP1 без касания входа
 * 6. Расчет зоны входа (пересечение), SL за инвалидацией/пулом + буфер, R: [RISK_LIMITS.minAtr .. maxAtr], TP1 >= 1.5R, TP2 >= 2.6R и >= TP1 + 0.8 ATR, TP3 runner
 * 7. Гейты (реальный экономический календарь, ADR >= 85% скальп, режим гаммы) и сценарии Плана Б: B-MISS, B-SWEEP, B-FLIP
 */

import { getSessionSchedule, SessionSchedule, toMs } from "./marketSessions";
import { atrWilder, RISK_LIMITS } from "./indicators";
import {
  computeVolumeProfile as sharedComputeVolumeProfile,
  detectLiquidityPools as sharedDetectLiquidityPools,
  computeStructureSwings,
  resolveBarOutcome,
  MARKET_STRUCTURE_CONFIG,
  MarketLiquidityPoolItem,
  MarketVolumeProfileResult
} from "./marketStructure";

export { toMs, resolveBarOutcome };

export const CONFLUENCE_THRESHOLDS = {
  minLayers: 4,
  minNet: 0.45,
  minScore: 0.70
} as const;

export const MAX_ENTRY_DIST_ATR = 1.0;

export type GexQuality = "live" | "stale" | "synthetic" | "unavailable";

export function resolveGexQuality(gexReport?: any): GexQuality {
  if (!gexReport || typeof gexReport !== "object") return "unavailable";
  if (gexReport.unavailable || !(Number(gexReport.spotPrice) > 0)) return "unavailable";
  if (gexReport.isSynthetic) return "synthetic";
  if (gexReport.isDataStale || gexReport.lowConfidence) return "stale";
  if (
    gexReport.gexQuality === "live" ||
    gexReport.gexQuality === "stale" ||
    gexReport.gexQuality === "synthetic" ||
    gexReport.gexQuality === "unavailable"
  ) {
    return gexReport.gexQuality;
  }
  return "live";
}

export interface EconomicCalendarEvent {
  id?: string;
  title: string;
  importance?: "LOW" | "MEDIUM" | "HIGH" | "CRITICAL" | string;
  currency?: string;
  timestampMs?: number;
  time?: number;
  date?: string;
  timeMsk?: string;
  isSessionEvent?: boolean;
}

export interface CandleLike {
  time: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

export interface VolumeProfileResult extends MarketVolumeProfileResult {}

export interface LiquidityPoolItem extends MarketLiquidityPoolItem {}

export type LayerId = "L1" | "L2" | "L3" | "L4" | "L5" | "L6";
export type LayerBias = "LONG" | "SHORT" | "NEUTRAL";

export interface ConfluenceLayer {
  id: LayerId;
  name: string;
  bias: LayerBias;
  zone: [number, number]; // [lo, hi]
  weight: number;
  tag: string;
  active: boolean;
  rationale: string;
}

export interface ConfluenceTarget {
  price: number;
  tag: string;
  r: number;
  isHit?: boolean;
}

export interface ConfluencePlanB {
  type: "B-SWEEP" | "B-MISS" | "B-FLIP" | "B-BREAK";
  entry: number;
  sl: number;
  tp1: number;
  tp2?: number;
  condition: string;
  isActive: boolean;
  isTriggered?: boolean;
}

export interface ConfluenceGates {
  newsBlock: boolean;
  newsUnknown?: boolean;
  newsDetails?: string;
  adrCap: boolean; // true if adrPct >= 85% -> scalp only (TP1)
  regimeAllow: boolean;
  regimeDetails?: string;
}

export type ConfluenceStatus =
  | "NO_TRADE"
  | "ST0_PENDING"
  | "ST1_ACTIVE"
  | "TP1_HIT"
  | "TP2_HIT"
  | "TRAIL"
  | "EXPIRED"
  | "STOPPED_OUT";

export interface ConfluenceSetupResult {
  symbol?: string;
  timeframe?: string;
  timestamp: number;
  setupBarTime?: number;
  status: ConfluenceStatus;
  direction: "LONG" | "SHORT" | "NONE";
  score: number; // 0.0 - 1.0
  scoreLong?: number;
  scoreShort?: number;
  scoreNet?: number;
  activeLayers: ConfluenceLayer[];
  allLayers: ConfluenceLayer[];
  entryZone: [number, number]; // [lo, hi]
  entryMid: number;
  sl: number;
  riskR: number; // in price points
  riskAtrRatio: number; // riskR / atr
  atr: number;
  tp1: ConfluenceTarget | null;
  tp2: ConfluenceTarget | null;
  tp3: ConfluenceTarget | null;
  planB: ConfluencePlanB | null;
  gates: ConfluenceGates;
  expireReason?: string;
  isScalpMode: boolean; // adrCap active
  stateProgression: {
    stage: "ST0" | "ST1" | "TP1" | "TP2" | "TRAIL" | "EXPIRED" | "STOP";
    barsSinceEntry: number;
    sweptReclaimDetected?: boolean;
    missedRetestDetected?: boolean;
    flipAdjusted?: boolean;
  };
}

// -------------------------------------------------------------
// 1 & 2. Единые изоморфные реализации VP и пулов из marketStructure.ts
// -------------------------------------------------------------
export function computeVolumeProfile(
  candles: CandleLike[],
  lookback = MARKET_STRUCTURE_CONFIG.vpDefaultLookback,
  binsCount = MARKET_STRUCTURE_CONFIG.vpBinsConfluence
): VolumeProfileResult | null {
  return sharedComputeVolumeProfile(candles, { lookback, binsCount });
}

export function detectLiquidityPools(
  candles: CandleLike[],
  tolerance = MARKET_STRUCTURE_CONFIG.poolDefaultTolerance,
  symbol = "XAUUSD"
): LiquidityPoolItem[] {
  return sharedDetectLiquidityPools(candles, {
    tolerance,
    symbol,
    fractalWidth: MARKET_STRUCTURE_CONFIG.fractalConfluenceWidth,
    maxAgeBars: MARKET_STRUCTURE_CONFIG.maxAgeBars,
    sweepFreshBars: MARKET_STRUCTURE_CONFIG.sweepFreshBars,
    maxPairSpanBars: MARKET_STRUCTURE_CONFIG.maxPairSpanBars,
    maxPoolsOutput: MARKET_STRUCTURE_CONFIG.maxPoolsOutput
  });
}

// -------------------------------------------------------------
// ATR helper (единый Wilder RMA из src/lib/indicators.ts)
// -------------------------------------------------------------
export function computeAtr(candles: CandleLike[], period = 14): number {
  return atrWilder(candles, period);
}

// -------------------------------------------------------------
// 3. sixLayers(candles, gexReport, schedule, adrPct)
// -------------------------------------------------------------
export function sixLayers(
  candles: CandleLike[],
  gexReport?: any,
  schedule?: SessionSchedule,
  adrPct = 50,
  volumeProfile?: VolumeProfileResult | null,
  liquidityPools?: LiquidityPoolItem[],
  symbol = "XAUUSD",
  precomputedAtr?: number
): ConfluenceLayer[] {
  const rawAtr =
    typeof precomputedAtr === "number" && Number.isFinite(precomputedAtr) && precomputedAtr > 0
      ? precomputedAtr
      : computeAtr(candles, 14);
  const hasValidAtr = Number.isFinite(rawAtr) && rawAtr > 0;
  const atr = hasValidAtr ? rawAtr : 0;
  const lastBar = candles && candles.length > 0 ? candles[candles.length - 1] : null;
  const curPrice = lastBar ? lastBar.close : NaN;

  const vp = volumeProfile ?? computeVolumeProfile(candles, 200);
  const pools = liquidityPools ?? detectLiquidityPools(candles, 0.0008, symbol);
  const sched = schedule ?? getSessionSchedule(new Date());

  const gexQuality = resolveGexQuality(gexReport);
  const usableGex = gexQuality === "live" ? gexReport : null;

  const layers: ConfluenceLayer[] = [];

  // -----------------------------------------------------------
  // L1: GEX Wall & Gamma Flip (Weight 0.20)
  // -----------------------------------------------------------
  {
    const cw = usableGex?.callWall ? Number(usableGex.callWall) : null;
    const pw = usableGex?.putWall ? Number(usableGex.putWall) : null;
    const flip = usableGex?.gammaFlip ? Number(usableGex.gammaFlip) : null;
    const regime = String(usableGex?.regime || usableGex?.netGexRegime || "+GAMMA");
    const isPosGamma = regime.includes("+GAMMA") || regime.includes("POSITIVE");

    let bias: LayerBias = "NEUTRAL";
    let zone: [number, number] = hasValidAtr && Number.isFinite(curPrice)
      ? [curPrice - atr * 0.2, curPrice + atr * 0.2]
      : [0, 0];
    let tag = "[GEX: Нейтрально]";
    let active = false;
    let rationale = gexQuality === "synthetic"
      ? "Синтетический GEX отключен для слоя L1"
      : gexQuality === "stale"
      ? "Устаревший/разреженный GEX отключен для слоя L1"
      : "GEX уровни не определены";

    const slice = candles && candles.length > 0 ? candles.slice(-25) : [];
    const minC = slice.length > 0 ? Math.min(...slice.map(c => c.low)) : curPrice;
    const maxC = slice.length > 0 ? Math.max(...slice.map(c => c.high)) : curPrice;

    const pwValid = pw !== null && Number.isFinite(pw) && pw > 0 && ((minC <= pw + 1.2 * atr && maxC >= pw - 1.2 * atr) || Math.abs(curPrice - pw) <= 1.8 * atr) && curPrice >= pw - 0.5 * atr;
    const cwValid = cw !== null && Number.isFinite(cw) && cw > 0 && ((minC <= cw + 1.2 * atr && maxC >= cw - 1.2 * atr) || Math.abs(curPrice - cw) <= 1.8 * atr) && curPrice <= cw + 0.5 * atr;
    const distPw = pwValid && pw !== null ? Math.abs(curPrice - pw) : Infinity;
    const distCw = cwValid && cw !== null ? Math.abs(curPrice - cw) : Infinity;

    if (pwValid && pw !== null && distPw < distCw - 1e-6) {
      bias = "LONG";
      zone = [pw - 0.2 * atr, pw + 0.3 * atr];
      tag = `[CW/PW: PW ${pw.toFixed(0)}]`;
      active = true;
      rationale = `Тест Put Wall (${pw.toFixed(1)}) как институциональной поддержки`;
    } else if (cwValid && cw !== null && distCw < distPw - 1e-6) {
      bias = "SHORT";
      zone = [cw - 0.3 * atr, cw + 0.2 * atr];
      tag = `[CW/PW: CW ${cw.toFixed(0)}]`;
      active = true;
      rationale = `Тест Call Wall (${cw.toFixed(1)}) как институционального потолка`;
    } else if (flip && isPosGamma && curPrice > flip && curPrice <= flip + 1.0 * atr) {
      bias = "LONG";
      zone = [flip - 0.15 * atr, flip + 0.3 * atr];
      tag = `[Flip: ${flip.toFixed(0)}]`;
      active = true;
      rationale = `Отскок от Gamma Flip в режиме Positive Gamma`;
    } else if (flip && !isPosGamma && curPrice < flip && curPrice >= flip - 1.0 * atr) {
      bias = "SHORT";
      zone = [flip - 0.3 * atr, flip + 0.15 * atr];
      tag = `[Flip: ${flip.toFixed(0)}]`;
      active = true;
      rationale = `Ускорение под Gamma Flip в режиме Negative Gamma`;
    }

    layers.push({
      id: "L1",
      name: "GEX Wall / Flip",
      bias,
      zone,
      weight: 0.20,
      tag,
      active,
      rationale
    });
  }

  // -----------------------------------------------------------
  // L2: Volume Profile (Weight 0.20)
  // -----------------------------------------------------------
  {
    let bias: LayerBias = "NEUTRAL";
    let zone: [number, number] = [curPrice - atr * 0.2, curPrice + atr * 0.2];
    let tag = "[VP: POC]";
    let active = false;
    let rationale = "Профиль объема не сформирован";

    if (vp) {
      const distVal = Math.abs(curPrice - vp.val);
      const distVah = Math.abs(curPrice - vp.vah);
      const distPoc = Math.abs(curPrice - vp.poc);
      const slice = candles && candles.length > 0 ? candles.slice(-25) : [];
      const minC = slice.length > 0 ? Math.min(...slice.map(c => c.low)) : curPrice;
      const maxC = slice.length > 0 ? Math.max(...slice.map(c => c.high)) : curPrice;
      const pocTested = (minC <= vp.poc + 1.2 * atr && maxC >= vp.poc - 1.2 * atr) || distPoc <= 1.5 * atr;

      if (distVal <= 1.2 * atr && distVal < distVah && distVal < distPoc && curPrice >= vp.val - 0.5 * atr) {
        bias = "LONG";
        zone = [vp.val - 0.25 * atr, vp.val + 0.25 * atr];
        tag = `[VP: VAL ${vp.val.toFixed(0)}]`;
        active = true;
        rationale = `Тест границы аукциона 70% Value Area Low (VAL)`;
      } else if (distVah <= 1.2 * atr && distVah < distVal && distVah < distPoc && curPrice <= vp.vah + 0.5 * atr) {
        bias = "SHORT";
        zone = [vp.vah - 0.25 * atr, vp.vah + 0.25 * atr];
        tag = `[VP: VAH ${vp.vah.toFixed(0)}]`;
        active = true;
        rationale = `Тест границы аукциона 70% Value Area High (VAH)`;
      } else if (pocTested && curPrice > vp.poc + 0.1 * atr) {
        bias = "LONG";
        zone = [vp.poc - 0.25 * atr, vp.poc + 0.3 * atr];
        tag = `[VP: POC ${vp.poc.toFixed(0)}]`;
        active = true;
        rationale = `Удержание выше Point of Control (POC ${vp.poc.toFixed(1)}) как поддержки`;
      } else if (pocTested && curPrice < vp.poc - 0.1 * atr) {
        bias = "SHORT";
        zone = [vp.poc - 0.3 * atr, vp.poc + 0.25 * atr];
        tag = `[VP: POC ${vp.poc.toFixed(0)}]`;
        active = true;
        rationale = `Тест Point of Control (POC ${vp.poc.toFixed(1)}) снизу как сопротивления`;
      }
    }

    layers.push({
      id: "L2",
      name: "Volume Profile 70% VA",
      bias,
      zone,
      weight: 0.20,
      tag,
      active,
      rationale
    });
  }

  // -----------------------------------------------------------
  // L3: Liquidity Pools & Sweeps (Weight 0.18)
  // Свежесть свипа (barsSinceSweep <= sweepFreshBars) и возврат за уровень пула
  // -----------------------------------------------------------
  {
    let bias: LayerBias = "NEUTRAL";
    let zone: [number, number] = [curPrice - atr * 0.2, curPrice + atr * 0.2];
    let tag = "[LIQ: Pools]";
    let active = false;
    let rationale = "Пулы ликвидности в норме";

    const validPools = pools.filter(
      p => (p.barsSinceFormed ?? 0) <= MARKET_STRUCTURE_CONFIG.maxAgeBars
    );

    const sweptLow = validPools
      .filter(p => (p.type === "EQL" || p.type === "PDL") && p.swept && (p.sweepFresh !== false) && (p.barsSinceSweep ?? 0) <= MARKET_STRUCTURE_CONFIG.sweepFreshBars)
      .sort((a, b) => Math.abs(a.price - curPrice) - Math.abs(b.price - curPrice))[0];

    const sweptHigh = validPools
      .filter(p => (p.type === "EQH" || p.type === "PDH") && p.swept && (p.sweepFresh !== false) && (p.barsSinceSweep ?? 0) <= MARKET_STRUCTURE_CONFIG.sweepFreshBars)
      .sort((a, b) => Math.abs(a.price - curPrice) - Math.abs(b.price - curPrice))[0];

    const unsweptHigh = validPools
      .filter(p => (p.type === "EQH" || p.type === "PDH") && !p.swept && curPrice < p.price && Math.abs(p.price - curPrice) <= 5.0 * Math.max(atr, 0.1))
      .sort((a, b) => Math.abs(a.price - curPrice) - Math.abs(b.price - curPrice))[0];

    const unsweptLow = validPools
      .filter(p => (p.type === "EQL" || p.type === "PDL") && !p.swept && curPrice > p.price && Math.abs(p.price - curPrice) <= 5.0 * Math.max(atr, 0.1))
      .sort((a, b) => Math.abs(a.price - curPrice) - Math.abs(b.price - curPrice))[0];

    const sweptLowOk = Boolean(sweptLow && curPrice >= sweptLow.price);
    const sweptHighOk = Boolean(sweptHigh && curPrice <= sweptHigh.price);
    const distSweptLow = sweptLowOk && sweptLow ? Math.abs(sweptLow.price - curPrice) : Infinity;
    const distSweptHigh = sweptHighOk && sweptHigh ? Math.abs(sweptHigh.price - curPrice) : Infinity;

    const distUnsweptHigh = unsweptHigh ? Math.abs(unsweptHigh.price - curPrice) : Infinity;
    const distUnsweptLow = unsweptLow ? Math.abs(unsweptLow.price - curPrice) : Infinity;

    if (sweptLowOk && sweptLow && distSweptLow < distSweptHigh - 1e-6) {
      bias = "LONG";
      zone = [sweptLow.price - 0.1 * atr, Math.min(curPrice + 0.3 * atr, sweptLow.price + 0.8 * atr)];
      tag = `[LIQ: ${sweptLow.type} Свип]`;
      active = true;
      rationale = `Свип стопов под ${sweptLow.type} (${sweptLow.price.toFixed(1)}) и возврат (bars=${sweptLow.barsSinceSweep ?? 0})`;
    } else if (sweptHighOk && sweptHigh && distSweptHigh < distSweptLow - 1e-6) {
      bias = "SHORT";
      zone = [Math.max(curPrice - 0.3 * atr, sweptHigh.price - 0.8 * atr), sweptHigh.price + 0.1 * atr];
      tag = `[LIQ: ${sweptHigh.type} Свип]`;
      active = true;
      rationale = `Свип стопов над ${sweptHigh.type} (${sweptHigh.price.toFixed(1)}) и возврат (bars=${sweptHigh.barsSinceSweep ?? 0})`;
    } else if (unsweptHigh && distUnsweptHigh < distUnsweptLow - 1e-6) {
      // Неснятые пулы не голосуют за направление (используются только как цели TP и модификатор уверенности)
      tag = `[LIQ: Цель ${unsweptHigh.type}]`;
      rationale = `Ближайшая цель TP: неснятый пул ${unsweptHigh.type} (${unsweptHigh.price.toFixed(1)}), ожидание свежего свипа`;
    } else if (unsweptLow && distUnsweptLow < distUnsweptHigh - 1e-6) {
      // Неснятые пулы не голосуют за направление (используются только как цели TP и модификатор уверенности)
      tag = `[LIQ: Цель ${unsweptLow.type}]`;
      rationale = `Ближайшая цель TP: неснятый пул ${unsweptLow.type} (${unsweptLow.price.toFixed(1)}), ожидание свежего свипа`;
    }

    layers.push({
      id: "L3",
      name: "Liquidity Pools & Sweeps",
      bias,
      zone,
      weight: 0.18,
      tag,
      active,
      rationale
    });
  }

  // -----------------------------------------------------------
  // L4: Order Flow & Прокси-дельта (z-score по 50 барам, без абсолютных порогов) (Weight 0.15)
  // -----------------------------------------------------------
  {
    let bias: LayerBias = "NEUTRAL";
    let zone: [number, number] = [curPrice - atr * 0.2, curPrice + atr * 0.2];
    let tag = "[OF: Прокси-дельта]";
    let active = false;
    let rationale = "Поток ордеров стабилен";

    if (candles && candles.length >= 10) {
      const volWin = candles.slice(-50);
      const validVols = volWin.map(c => c.volume).filter(v => Number.isFinite(v) && v > 0);
      const meanVol =
        validVols.length > 0 ? validVols.reduce((s, v) => s + v, 0) / validVols.length : 0;
      const varianceVol =
        validVols.length > 1
          ? validVols.reduce((s, v) => s + (v - meanVol) ** 2, 0) / validVols.length
          : 0;
      const stdVol = Math.sqrt(varianceVol);

      const last10 = candles.slice(-10);
      let cumProxyDelta = 0;
      let totalVolLast10 = 0;
      let absorptionDetected = false;
      let absorptionDir: LayerBias = "NEUTRAL";
      let absPrice = curPrice;

      for (let i = 0; i < last10.length; i++) {
        const c = last10[i];
        if (!(c.volume > 0)) continue;
        totalVolLast10 += c.volume;
        const range = c.high - c.low;
        const body = Math.abs(c.close - c.open);
        const dirSign = c.close > c.open ? 1 : c.close < c.open ? -1 : 0;
        const barProxyDelta = dirSign * c.volume;
        cumProxyDelta += barProxyDelta;

        // Поглощение по относительному z-score объёма за 50 баров (>= 1.5 sigma)
        const volZ = stdVol > 0 ? (c.volume - meanVol) / stdVol : 0;
        if (stdVol > 0 && volZ >= 1.5 && range > 0 && body / range < 0.35 && dirSign !== 0) {
          absorptionDetected = true;
          absPrice = c.close;
          absorptionDir = dirSign > 0 ? "LONG" : "SHORT";
        }
      }

      const normScale = meanVol > 0 ? meanVol * Math.sqrt(last10.length) : 0;
      const cumDeltaZ = normScale > 0 ? cumProxyDelta / normScale : 0;
      const imbalanceRatio = totalVolLast10 > 0 ? cumProxyDelta / totalVolLast10 : 0;

      if (absorptionDetected && absorptionDir !== "NEUTRAL") {
        bias = absorptionDir;
        zone = [absPrice - 0.25 * atr, absPrice + 0.25 * atr];
        tag = `[OF: Поглощение ${absorptionDir}]`;
        active = true;
        rationale = `Институциональное поглощение (z-объёма >= 1.5σ, прокси-дельта) на ${absPrice.toFixed(1)}`;
      } else if (stdVol > 0 && imbalanceRatio >= 0.25 && cumDeltaZ >= 0.8) {
        bias = "LONG";
        zone = [curPrice - 0.2 * atr, curPrice + 0.2 * atr];
        tag = "[OF: Прокси-дельта +]";
        active = true;
        rationale = `Кумулятивная прокси-дельта +${cumDeltaZ.toFixed(1)}σ (дисбаланс +${Math.round(imbalanceRatio * 100)}%)`;
      } else if (stdVol > 0 && imbalanceRatio <= -0.25 && cumDeltaZ <= -0.8) {
        bias = "SHORT";
        zone = [curPrice - 0.2 * atr, curPrice + 0.2 * atr];
        tag = "[OF: Прокси-дельта -]";
        active = true;
        rationale = `Кумулятивная прокси-дельта ${cumDeltaZ.toFixed(1)}σ (дисбаланс ${Math.round(imbalanceRatio * 100)}%)`;
      }
    }

    layers.push({
      id: "L4",
      name: "Order Flow / Прокси-дельта",
      bias,
      zone,
      weight: 0.15,
      tag,
      active,
      rationale
    });
  }

  // -----------------------------------------------------------
  // L5: Smart Money Structure (HH/HL/LH/LL, BOS, OB) (Weight 0.15)
  // Использует computeStructureSwings; если структура не определена — слой неактивен
  // -----------------------------------------------------------
  {
    let bias: LayerBias = "NEUTRAL";
    let zone: [number, number] = [curPrice - atr * 0.2, curPrice + atr * 0.2];
    let tag = "[SMC: Structure]";
    let active = false;
    let rationale = "Структура свингов (HH/HL/LH/LL) не определена";

    if (candles && candles.length >= 15) {
      const swingWidth = candles.length >= 30 ? 4 : 2;
      const struct = computeStructureSwings(candles, swingWidth);

      if (struct && (struct.trend === "BULLISH" || struct.trend === "BEARISH")) {
        const isUpTrend = struct.trend === "BULLISH";
        const last15 = candles.slice(-15);
        let obFound = false;

        for (let i = last15.length - 3; i >= 1; i--) {
          const c = last15[i];
          const nextC = last15[i + 1];
          if (isUpTrend && c.close < c.open && nextC.close > c.high) {
            obFound = true;
            bias = "LONG";
            zone = [c.low, c.high + 0.2 * atr];
            tag = `[SMC: +OB ${c.low.toFixed(0)}]`;
            active = true;
            rationale = `Бычий Order Block (${c.low.toFixed(1)}–${c.high.toFixed(1)}) по структуре HH/HL`;
            break;
          } else if (!isUpTrend && c.close > c.open && nextC.close < c.low) {
            obFound = true;
            bias = "SHORT";
            zone = [c.low - 0.2 * atr, c.high];
            tag = `[SMC: -OB ${c.high.toFixed(0)}]`;
            active = true;
            rationale = `Медвежий Order Block (${c.low.toFixed(1)}–${c.high.toFixed(1)}) по структуре LH/LL`;
            break;
          }
        }

        if (!obFound) {
          bias = isUpTrend ? "LONG" : "SHORT";
          zone = [curPrice - 0.25 * atr, curPrice + 0.25 * atr];
          tag = isUpTrend ? "[SMC: HH/HL BOS]" : "[SMC: LH/LL BOS]";
          active = true;
          rationale = struct.lastBos || `Свинг-структура сохраняет ${isUpTrend ? "восходящий (HH/HL)" : "нисходящий (LH/LL)"} тренд`;
        }
      }
    }

    layers.push({
      id: "L5",
      name: "SMC Structure & OB",
      bias,
      zone,
      weight: 0.15,
      tag,
      active,
      rationale
    });
  }

  // -----------------------------------------------------------
  // L6: Session Timing & Killzones (Weight 0.12) — ТОЛЬКО модулятор уверенности, без направления
  // -----------------------------------------------------------
  {
    const date = new Date(lastBar && toMs(lastBar.time) > 0 ? toMs(lastBar.time) : Date.now());
    const mskHours = (date.getUTCHours() + 3) % 24;
    const mskMins = date.getUTCMinutes();
    const curMins = mskHours * 60 + mskMins;

    const isLondon = curMins >= sched.londonOpenMins && curMins <= sched.londonCloseMins;
    const isNy = curMins >= sched.usOpenMins && curMins <= (sched.usCloseMins || 1440);

    const bias: LayerBias = "NEUTRAL";
    const zone: [number, number] = [curPrice - atr * 0.2, curPrice + atr * 0.2];
    let tag = `[SES: ${sched.labelRu.includes("Зима") ? "EST" : "EDT"}]`;
    let active = true;
    let rationale = `Сессионный тайминг: ${sched.labelRu}`;

    if (isNy) {
      tag = "[SES: NY Killzone]";
      rationale = `Американская сессия (US Open ${sched.usOpenMsk} МСК) — повышенная ликвидность (модулятор без направления)`;
    } else if (isLondon) {
      tag = "[SES: London]";
      rationale = `Лондонская сессия (${sched.londonOpenMsk}–${sched.londonCloseMsk} МСК) — модулятор уверенности без направления`;
    } else {
      tag = "[SES: Asia Range]";
      active = false;
      rationale = "Азиатский ночной диапазон — пониженная активность";
    }

    layers.push({
      id: "L6",
      name: "Session Killzones",
      bias,
      zone,
      weight: 0.12,
      tag,
      active,
      rationale
    });
  }

  return layers;
}

// -------------------------------------------------------------
// 4. Персистентное хранилище жизненного цикла сетапов (без реплея задним числом)
// -------------------------------------------------------------
interface StoredCllSetupRecord {
  symbol: string;
  timeframe: string;
  setupBarTime: number;
  direction: "LONG" | "SHORT";
  score: number;
  scoreLong: number;
  scoreShort: number;
  scoreNet: number;
  activeLayers: ConfluenceLayer[];
  allLayers: ConfluenceLayer[];
  entryZone: [number, number];
  entryMid: number;
  sl: number;
  riskR: number;
  riskAtrRatio: number;
  atr: number;
  tp1: ConfluenceTarget;
  tp2: ConfluenceTarget | null;
  tp3: ConfluenceTarget | null;
  planB: ConfluencePlanB;
  isScalpMode: boolean;
  gates: ConfluenceGates;
  terminalAtBarTime?: number;
  updatedAt: number;
}

const cllSetupStore = new Map<string, StoredCllSetupRecord>();
const CLL_STORE_TTL_MS = 24 * 3600_000;
const CLL_STORE_MAX_ENTRIES = 500;

export function clearCllSetupStore(scope?: string): void {
  if (!scope) {
    cllSetupStore.clear();
    return;
  }
  const prefix = `${scope}::`;
  for (const k of cllSetupStore.keys()) {
    if (k.startsWith(prefix)) cllSetupStore.delete(k);
  }
}

function pruneCllSetupStore(now: number): void {
  for (const [k, v] of cllSetupStore.entries()) {
    if (now - v.updatedAt > CLL_STORE_TTL_MS) {
      cllSetupStore.delete(k);
    }
  }
  if (cllSetupStore.size > CLL_STORE_MAX_ENTRIES) {
    const excess = cllSetupStore.size - CLL_STORE_MAX_ENTRIES;
    let i = 0;
    for (const k of cllSetupStore.keys()) {
      cllSetupStore.delete(k);
      if (++i >= excess) break;
    }
  }
}

export interface ComputeConfluenceSetupParams {
  candles: CandleLike[];
  gexReport?: any;
  schedule?: SessionSchedule;
  adrPct?: number;
  symbol?: string;
  timeframe?: string;
  currentPrice?: number;
  tickSize?: number;
  economicEvents?: EconomicCalendarEvent[] | null;
  now?: number;
  /** true если последняя свеча в массиве закрыта (по умолчанию true); false — исключить формирующуюся свечу */
  lastBarClosed?: boolean;
  /** Отключить запись/чтение персистентного состояния (для walk-forward бэктестов и изоляции) */
  skipSetupPersistence?: boolean;
  /** Изоляция ключей хранилища между сессиями/тестами */
  cacheScope?: string;
  /** Переопределение порогов консенсуса (для walk-forward исследований) */
  thresholds?: {
    minLayers?: number;
    minNet?: number;
    minScore?: number;
  };
  /** Максимальное допустимое расстояние от close до entryMid в долях ATR (по умолчанию MAX_ENTRY_DIST_ATR) */
  maxEntryDistAtr?: number;
  /** Минимальный риск в долях ATR (по умолчанию RISK_LIMITS.minAtr) */
  minRiskAtr?: number;
  /** Предвычисленные ATR, VP и пулы ликвидности (ускорение UFE/бэктеста без изменения результата) */
  precomputedAtr?: number;
  precomputedVp?: VolumeProfileResult | null;
  precomputedPools?: LiquidityPoolItem[];
}

function parseCalendarEventTimeMs(ev: EconomicCalendarEvent): number | null {
  if (typeof ev.timestampMs === "number" && Number.isFinite(ev.timestampMs) && ev.timestampMs > 0) {
    return toMs(ev.timestampMs);
  }
  if (typeof ev.time === "number" && Number.isFinite(ev.time) && ev.time > 0) {
    return toMs(ev.time);
  }
  if (ev.date && ev.timeMsk) {
    const hm = ev.timeMsk.match(/(\d{1,2}):(\d{2})/);
    const ymd = ev.date.match(/(\d{4})-(\d{2})-(\d{2})/);
    if (hm && ymd) {
      const y = Number(ymd[1]);
      const m = Number(ymd[2]);
      const d = Number(ymd[3]);
      const h = Number(hm[1]);
      const min = Number(hm[2]);
      return Date.UTC(y, m - 1, d, h - 3, min, 0, 0);
    }
  }
  return null;
}

function isUsOpenSessionEvent(ev: EconomicCalendarEvent): boolean {
  if (ev.isSessionEvent) return true;
  const title = (ev.title || "").toLowerCase();
  return (
    title.includes("открытие сша") ||
    title.includes("us open") ||
    title.includes("us cash open") ||
    title.includes("09:30 et")
  );
}

export function computeConfluenceSetup(
  params: ComputeConfluenceSetupParams
): ConfluenceSetupResult {
  const rawCandles = params.candles || [];
  // Исключаем формирующуюся свечу, если lastBarClosed === false
  const candles =
    params.lastBarClosed === false && rawCandles.length > 1
      ? rawCandles.slice(0, -1)
      : rawCandles;
  const lastBar = candles.length > 0 ? candles[candles.length - 1] : null;
  const lastRawBar = rawCandles.length > 0 ? rawCandles[rawCandles.length - 1] : null;
  const lastBarTimeMs = lastBar && toMs(lastBar.time) > 0 ? toMs(lastBar.time) : 0;

  const {
    gexReport,
    schedule = getSessionSchedule(lastBarTimeMs > 0 ? new Date(lastBarTimeMs) : new Date(params.now ?? 0)),
    adrPct = 45,
    symbol = "XAUUSD",
    timeframe = "15m",
    tickSize = 0.01,
    economicEvents,
    now,
    skipSetupPersistence = false,
    cacheScope = "default",
    thresholds: thresholdOverrides,
    maxEntryDistAtr = MAX_ENTRY_DIST_ATR,
    minRiskAtr = RISK_LIMITS.minAtr,
    precomputedAtr,
    precomputedVp,
    precomputedPools
  } = params;

  const resolvedThresholds = {
    minLayers: thresholdOverrides?.minLayers ?? CONFLUENCE_THRESHOLDS.minLayers,
    minNet: thresholdOverrides?.minNet ?? CONFLUENCE_THRESHOLDS.minNet,
    minScore: thresholdOverrides?.minScore ?? CONFLUENCE_THRESHOLDS.minScore
  };

  // Детерминированная метка времени: если now не передан, привязываемся к времени последнего закрытого бара
  const timestamp = typeof now === "number" ? now : (lastBarTimeMs > 0 ? lastBarTimeMs : Date.now());
  const atr =
    typeof precomputedAtr === "number" && Number.isFinite(precomputedAtr) && precomputedAtr > 0
      ? precomputedAtr
      : computeAtr(candles, 14);
  const hasValidAtr = Number.isFinite(atr) && atr > 0;
  const curPrice = params.currentPrice ?? (lastRawBar ? lastRawBar.close : (lastBar ? lastBar.close : 0));
  const gexQuality = resolveGexQuality(gexReport);
  const usableGex = gexQuality === "live" ? gexReport : null;

  const makeNoTrade = (
    reason: string,
    gates?: Partial<ConfluenceGates>,
    allL: ConfluenceLayer[] = [],
    extras?: { scoreLong?: number; scoreShort?: number; scoreNet?: number }
  ): ConfluenceSetupResult => ({
    symbol,
    timeframe,
    timestamp,
    setupBarTime: lastBarTimeMs > 0 ? lastBarTimeMs : undefined,
    status: "NO_TRADE",
    direction: "NONE",
    score: 0,
    scoreLong: extras?.scoreLong ?? 0,
    scoreShort: extras?.scoreShort ?? 0,
    scoreNet: extras?.scoreNet ?? 0,
    activeLayers: [],
    allLayers: allL,
    entryZone: [curPrice, curPrice],
    entryMid: curPrice,
    sl: curPrice,
    riskR: 0,
    riskAtrRatio: 0,
    atr,
    tp1: null,
    tp2: null,
    tp3: null,
    planB: null,
    gates: {
      newsBlock: false,
      newsUnknown: false,
      adrCap: adrPct >= 85,
      regimeAllow: true,
      ...gates
    },
    expireReason: reason,
    isScalpMode: adrPct >= 85,
    stateProgression: {
      stage: "ST0",
      barsSinceEntry: 0
    }
  });

  if (!candles || candles.length < 20 || !hasValidAtr) {
    return makeNoTrade(
      !hasValidAtr
        ? "Недостаточно свечей для расчёта ATR(14) по Уайлдеру (требуется >= 15)"
        : "Недостаточно свечей для расчета Confluence (требуется >= 20)"
    );
  }

  // Gates evaluation: реальный экономический календарь вместо зашитых ежедневных окон
  const barTimeMs = lastBarTimeMs > 0 ? lastBarTimeMs : timestamp;
  const barUtcDay = new Date(barTimeMs).getUTCDay();
  const isWeekend = barUtcDay === 0 || barUtcDay === 6;

  let newsBlock = false;
  let newsUnknown = false;
  let newsDetails: string | undefined;

  if (!isWeekend) {
    if (!Array.isArray(economicEvents)) {
      newsUnknown = true;
    } else {
      for (const ev of economicEvents) {
        if (!ev || isUsOpenSessionEvent(ev)) continue;
        const imp = String(ev.importance || "MEDIUM").toUpperCase();
        if (imp !== "HIGH" && imp !== "MEDIUM" && imp !== "CRITICAL") continue;
        const evMs = parseCalendarEventTimeMs(ev);
        if (evMs === null || !Number.isFinite(evMs)) continue;
        if (barTimeMs >= evMs - 15 * 60_000 && barTimeMs <= evMs + 5 * 60_000) {
          newsBlock = true;
          newsDetails = `Опасное окно: ${ev.title}${ev.timeMsk ? ` (${ev.timeMsk})` : ""}`;
          break;
        }
      }
    }
  }

  const adrCap = adrPct >= 85;
  const regimeAllow = true;

  if (newsBlock) {
    return makeNoTrade(`Блокировка новостным окном (${newsDetails})`, {
      newsBlock: true,
      newsUnknown,
      newsDetails
    });
  }

  // -----------------------------------------------------------
  // Проверка персистентного сетапа (прогрессия ТОЛЬКО по барам строго после setupBarTime)
  // -----------------------------------------------------------
  const storeKey = `${cacheScope}::${symbol}_${timeframe}`;
  if (!skipSetupPersistence) {
    pruneCllSetupStore(timestamp);
    const existing = cllSetupStore.get(storeKey);
    if (existing) {
      // Если терминальный исход уже был зафиксирован на более раннем баре, а сейчас пришёл новый бар -> сбрасываем для поиска нового сетапа
      if (existing.terminalAtBarTime !== undefined && barTimeMs > existing.terminalAtBarTime) {
        cllSetupStore.delete(storeKey);
      } else if (barTimeMs >= existing.setupBarTime) {
        const isLongEx = existing.direction === "LONG";
        const [exLo, exHi] = existing.entryZone;
        const barsAfterSetup = candles.filter(c => toMs(c.time) > existing.setupBarTime);

        let entryTouched = false;
        let entryBarIdx = -1;
        let barsSinceEntry = 0;
        let tp1Touched = false;
        let tp2Touched = false;
        let slTouched = false;
        let sweptReclaimDetected = false;
        let missedRetestDetected = false;

        for (let i = 0; i < barsAfterSetup.length; i++) {
          const bar = barsAfterSetup[i];
          const touchedThisBar = !entryTouched && bar.low <= exHi && bar.high >= exLo;

          if (!entryTouched) {
            if (touchedThisBar) {
              entryTouched = true;
              entryBarIdx = i;
              barsSinceEntry = barsAfterSetup.length - 1 - i;
            } else {
              // Недоход до входа: цена ушла к TP1 без касания зоны входа -> B-MISS
              if ((isLongEx && bar.high >= existing.tp1.price) || (!isLongEx && bar.low <= existing.tp1.price)) {
                missedRetestDetected = true;
                break;
              }
              if (i + 1 >= 30) {
                break;
              }
              continue;
            }
          }

          // После касания зоны входа оцениваем исход хронологически (SL проверяется раньше TP на одном баре)
          const outcome = resolveBarOutcome(
            bar,
            existing.direction,
            existing.sl,
            existing.tp1.price,
            existing.tp2?.price ?? null,
            existing.tp3?.price ?? null
          );

          if (outcome.hitSl) {
            const barsFromEnd = barsAfterSetup.length - 1 - i;
            const rawBarHitTp1 = isLongEx ? bar.high >= existing.tp1.price : bar.low <= existing.tp1.price;
            // Тень за SL с возвратом в том же баре (и без одновременного касания TP) -> B-SWEEP
            if (!tp1Touched && !rawBarHitTp1 && barsFromEnd <= 2 && (isLongEx ? bar.close > existing.sl : bar.close < existing.sl)) {
              sweptReclaimDetected = true;
            } else {
              slTouched = true;
              break;
            }
          } else {
            if (outcome.hitTp1) tp1Touched = true;
            if (outcome.hitTp2) {
              tp2Touched = true;
              break;
            }
          }
        }

        if (entryTouched && entryBarIdx >= 0) {
          barsSinceEntry = barsAfterSetup.length - 1 - entryBarIdx;
        }

        const planB: ConfluencePlanB = { ...existing.planB };
        let status: ConfluenceStatus = "ST0_PENDING";
        let stage: "ST0" | "ST1" | "TP1" | "TP2" | "TRAIL" | "EXPIRED" | "STOP" = "ST0";

        if (missedRetestDetected && !entryTouched) {
          status = "EXPIRED";
          stage = "EXPIRED";
          planB.type = "B-MISS";
          planB.condition = `B-MISS: Цена достигла TP1 (${existing.tp1.price.toFixed(2)}) без входа. Ждём ретест ${existing.entryMid.toFixed(2)}`;
          planB.isActive = true;
          existing.terminalAtBarTime = barTimeMs;
        } else if (!entryTouched && barsAfterSetup.length >= 30) {
          status = "EXPIRED";
          stage = "EXPIRED";
          existing.terminalAtBarTime = barTimeMs;
        } else if (slTouched) {
          status = "STOPPED_OUT";
          stage = "STOP";
          planB.isActive = true;
          planB.isTriggered = true;
          existing.terminalAtBarTime = barTimeMs;
        } else if (sweptReclaimDetected) {
          status = "ST1_ACTIVE";
          stage = "ST1";
          planB.type = "B-SWEEP";
          planB.condition = `B-SWEEP: Свип SL (${existing.sl.toFixed(2)}) с быстрым возвратом! Активирована зеркальная лестница.`;
          planB.isActive = true;
          planB.isTriggered = true;
        } else if (entryTouched) {
          if (tp2Touched) {
            status = "TP2_HIT";
            stage = "TP2";
            existing.terminalAtBarTime = barTimeMs;
          } else if (tp1Touched) {
            status = "TP1_HIT";
            stage = "TP1";
          } else {
            status = "ST1_ACTIVE";
            stage = "ST1";
          }
        }

        existing.updatedAt = timestamp;

        return {
          symbol,
          timeframe,
          timestamp,
          setupBarTime: existing.setupBarTime,
          status,
          direction: existing.direction,
          score: existing.score,
          scoreLong: existing.scoreLong,
          scoreShort: existing.scoreShort,
          scoreNet: existing.scoreNet,
          activeLayers: existing.activeLayers,
          allLayers: existing.allLayers,
          entryZone: existing.entryZone,
          entryMid: existing.entryMid,
          // В CLL начальный SL не мутируем; managedSl переносится только в UFE
          sl: existing.sl,
          riskR: existing.riskR,
          riskAtrRatio: existing.riskAtrRatio,
          atr: existing.atr,
          tp1: { ...existing.tp1, isHit: tp1Touched },
          tp2: existing.tp2 ? { ...existing.tp2, isHit: tp2Touched } : null,
          tp3: existing.tp3 ? { ...existing.tp3 } : null,
          planB,
          gates: {
            newsBlock,
            newsUnknown,
            newsDetails,
            adrCap: existing.isScalpMode,
            regimeAllow
          },
          isScalpMode: existing.isScalpMode,
          stateProgression: {
            stage,
            barsSinceEntry,
            sweptReclaimDetected,
            missedRetestDetected,
            flipAdjusted: false
          }
        };
      }
    }
  }

  // Compute Volume Profile & Liquidity Pools по закрытым барам
  const vpLookback =
    timeframe === "1d" ? 40 : timeframe === "4h" ? 60 : timeframe === "1h" ? 100 : 200;
  const vp = precomputedVp !== undefined ? precomputedVp : computeVolumeProfile(candles, vpLookback);
  const pools = precomputedPools !== undefined ? precomputedPools : detectLiquidityPools(candles, 0.0008, symbol);

  // Compute all 6 layers (с проверкой качества GEX)
  const allLayers = sixLayers(candles, usableGex, schedule, adrPct, vp, pools, symbol, atr);

  // Голосование строго направленных слоёв L1..L5; L6 — нейтральный модулятор уверенности
  let longWeight = 0;
  let shortWeight = 0;
  const longLayers: ConfluenceLayer[] = [];
  const shortLayers: ConfluenceLayer[] = [];
  let l6Bonus = 0;

  for (const layer of allLayers) {
    if (!layer.active) continue;
    if (layer.id === "L6" || layer.bias === "NEUTRAL") {
      if (layer.id === "L6") l6Bonus += layer.weight;
      continue;
    }
    if (layer.bias === "LONG") {
      longWeight += layer.weight;
      longLayers.push(layer);
    } else if (layer.bias === "SHORT") {
      shortWeight += layer.weight;
      shortLayers.push(layer);
    }
  }

  const scoreLong = Math.round(longWeight * 100) / 100;
  const scoreShort = Math.round(shortWeight * 100) / 100;
  const scoreNet = Math.round(Math.abs(longWeight - shortWeight) * 100) / 100;

  // При равенстве весов или нейтральном рынке направление = NONE, сетап не строится
  if (Math.abs(longWeight - shortWeight) < 1e-6 || (longLayers.length === 0 && shortLayers.length === 0)) {
    return makeNoTrade(
      "Паритет весов LONG/SHORT или нейтральный рынок — направление не определено",
      { newsBlock, newsUnknown, adrCap, regimeAllow },
      allLayers,
      { scoreLong, scoreShort, scoreNet: 0 }
    );
  }

  const isLong = longWeight > shortWeight;
  const activeLayers = isLong ? longLayers : shortLayers;
  const direction = isLong ? "LONG" : "SHORT";

  let score = Math.min(1.0, Math.round((scoreNet + (scoreNet > 0 ? l6Bonus : 0)) * 100) / 100);
  const hasL1orL2 = activeLayers.some(l => l.id === "L1" || l.id === "L2");

  // Пороги чистого перевеса из CONFLUENCE_THRESHOLDS (по умолчанию >= 4 слоёв, net >= 0.45, score >= 0.70, наличие L1/L2)
  if (activeLayers.length < resolvedThresholds.minLayers) {
    return makeNoTrade(
      `Недостаточно согласных направленных слоев (${activeLayers.length}, требуется >= ${resolvedThresholds.minLayers})`,
      { newsBlock, newsUnknown, adrCap, regimeAllow },
      allLayers,
      { scoreLong, scoreShort, scoreNet }
    );
  }

  if (scoreNet < resolvedThresholds.minNet || score < resolvedThresholds.minScore) {
    return makeNoTrade(
      `Скор перевеса net=${scoreNet.toFixed(2)} (порог ${resolvedThresholds.minNet.toFixed(2)}) / S=${score.toFixed(2)} (порог ${resolvedThresholds.minScore.toFixed(2)}) ниже порога`,
      { newsBlock, newsUnknown, adrCap, regimeAllow },
      allLayers,
      { scoreLong, scoreShort, scoreNet }
    );
  }

  if (!hasL1orL2) {
    return makeNoTrade(
      `Отсутствует ключевой якорь L1 (GEX) или L2 (Volume Profile)`,
      { newsBlock, newsUnknown, adrCap, regimeAllow },
      allLayers,
      { scoreLong, scoreShort, scoreNet }
    );
  }

  // Calculate Entry Zone: Intersection of active layer zones
  let lo = -Infinity;
  let hi = Infinity;

  for (const l of activeLayers) {
    if (l.zone[0] > lo) lo = l.zone[0];
    if (l.zone[1] < hi) hi = l.zone[1];
  }

  if (lo >= hi) {
    const anchor = activeLayers.find(l => l.id === "L1" || l.id === "L2") || activeLayers[0];
    lo = anchor.zone[0];
    hi = anchor.zone[1];
  }

  const minWidth = 0.15 * atr;
  if (hi - lo < minWidth) {
    const mid = (lo + hi) / 2;
    lo = mid - minWidth / 2;
    hi = mid + minWidth / 2;
  }

  const entryZone: [number, number] = [lo, hi];
  const entryMid = (lo + hi) / 2;

  // Invalidation & SL calculation behind protecting liquidity pool + buffer
  const maxRiskAtr = RISK_LIMITS.getMaxAtr(timeframe);
  const structSearchDist = (maxRiskAtr + 1.0) * atr;
  const buffer = Math.max(0.25 * atr, 5 * tickSize);
  let sl = isLong ? lo - buffer : hi + buffer;
  let protectingPoolPrice: number | null = null;

  if (isLong) {
    const nearbyPools = pools.filter(
      p => !p.swept && (p.type === "EQL" || p.type === "PDL") && p.price <= entryMid && p.price >= entryMid - structSearchDist
    );
    if (nearbyPools.length > 0) {
      const lowestPool = nearbyPools.reduce((min, p) => (p.price < min.price ? p : min), nearbyPools[0]);
      protectingPoolPrice = lowestPool.price;
      sl = lowestPool.price - buffer;
    }
  } else {
    const nearbyPools = pools.filter(
      p => !p.swept && (p.type === "EQH" || p.type === "PDH") && p.price >= entryMid && p.price <= entryMid + structSearchDist
    );
    if (nearbyPools.length > 0) {
      const highestPool = nearbyPools.reduce((max, p) => (p.price > max.price ? p : max), nearbyPools[0]);
      protectingPoolPrice = highestPool.price;
      sl = highestPool.price + buffer;
    }
  }

  let riskR = Math.abs(entryMid - sl);
  const effectiveMinRiskAtr = Number.isFinite(minRiskAtr) && minRiskAtr > 0 ? minRiskAtr : RISK_LIMITS.minAtr;
  if (riskR < effectiveMinRiskAtr * atr) {
    riskR = effectiveMinRiskAtr * atr;
    sl = isLong ? entryMid - riskR : entryMid + riskR;
  } else if (riskR > maxRiskAtr * atr) {
    riskR = maxRiskAtr * atr;
    sl = isLong ? entryMid - riskR : entryMid + riskR;
    // Этап 3.9: Если после зажатия R стоп попал внутрь пула, который он должен был защищать -> NO_TRADE
    if (
      protectingPoolPrice !== null &&
      ((isLong && sl >= protectingPoolPrice - 1e-6) || (!isLong && sl <= protectingPoolPrice + 1e-6))
    ) {
      return makeNoTrade(
        "структурный стоп слишком далеко",
        { newsBlock, newsUnknown, adrCap, regimeAllow },
        allLayers,
        { scoreLong, scoreShort, scoreNet }
      );
    }
  }

  const riskAtrRatio = riskR / atr;

  // Take Profits
  const isHtf = timeframe === "1h" || timeframe === "4h" || timeframe === "1d";
  const maxTp1Dist = isHtf ? Math.max(2.6 * riskR, 2.5 * atr) : Math.max(5.0 * riskR, 6.2 * atr);
  const maxTp2Dist = isHtf ? Math.max(3.8 * riskR, 3.8 * atr) : Math.max(7.0 * riskR, 7.5 * atr);

  let tp1Price = isLong ? entryMid + 1.5 * riskR : entryMid - 1.5 * riskR;
  let tp1Tag = "[1.5R]";

  if (isLong) {
    const validEqh = pools
      .filter(p => p.type === "EQH" && !p.swept && p.price >= entryMid + 1.45 * riskR && p.price <= entryMid + maxTp1Dist)
      .sort((a, b) => a.price - b.price);
    const poolTp1 = validEqh[0];
    if (poolTp1) {
      tp1Price = poolTp1.price;
      tp1Tag = `[EQH] +${((tp1Price - entryMid) / riskR).toFixed(1)}R`;
    } else if (vp && vp.poc >= entryMid + 1.45 * riskR && vp.poc < entryMid + Math.min(2.5 * riskR, maxTp1Dist)) {
      tp1Price = vp.poc;
      tp1Tag = `[POC] +${((tp1Price - entryMid) / riskR).toFixed(1)}R`;
    }
  } else {
    const validEql = pools
      .filter(p => p.type === "EQL" && !p.swept && p.price <= entryMid - 1.45 * riskR && p.price >= entryMid - maxTp1Dist)
      .sort((a, b) => b.price - a.price);
    const poolTp1 = validEql[0];
    if (poolTp1) {
      tp1Price = poolTp1.price;
      tp1Tag = `[EQL] +${((entryMid - tp1Price) / riskR).toFixed(1)}R`;
    } else if (vp && vp.poc <= entryMid - 1.45 * riskR && vp.poc > entryMid - Math.min(2.5 * riskR, maxTp1Dist)) {
      tp1Price = vp.poc;
      tp1Tag = `[POC] +${((entryMid - tp1Price) / riskR).toFixed(1)}R`;
    }
  }

  const actualR1 = Math.abs(tp1Price - entryMid) / riskR;

  let minTp2Dist = Math.max(2.6 * riskR, Math.abs(tp1Price - entryMid) + 0.8 * atr);
  let tp2Price = isLong ? entryMid + minTp2Dist : entryMid - minTp2Dist;
  let tp2Tag = "[2.6R+]";

  if (isLong) {
    if (vp && vp.vah >= entryMid + minTp2Dist * 0.98 && vp.vah <= entryMid + maxTp2Dist) {
      tp2Price = vp.vah;
      tp2Tag = `[VAH] +${((tp2Price - entryMid) / riskR).toFixed(1)}R`;
    } else if (
      usableGex?.callWall &&
      Number(usableGex.callWall) >= entryMid + minTp2Dist * 0.98 &&
      Number(usableGex.callWall) <= entryMid + maxTp2Dist
    ) {
      tp2Price = Number(usableGex.callWall);
      tp2Tag = `[CW ${tp2Price.toFixed(0)}] +${((tp2Price - entryMid) / riskR).toFixed(1)}R`;
    }
  } else {
    if (vp && vp.val <= entryMid - minTp2Dist * 0.98 && vp.val >= entryMid - maxTp2Dist) {
      tp2Price = vp.val;
      tp2Tag = `[VAL] +${((entryMid - tp2Price) / riskR).toFixed(1)}R`;
    } else if (
      usableGex?.putWall &&
      Number(usableGex.putWall) <= entryMid - minTp2Dist * 0.98 &&
      Number(usableGex.putWall) >= entryMid - maxTp2Dist
    ) {
      tp2Price = Number(usableGex.putWall);
      tp2Tag = `[PW ${tp2Price.toFixed(0)}] +${((entryMid - tp2Price) / riskR).toFixed(1)}R`;
    }
  }

  const actualR2 = Math.abs(tp2Price - entryMid) / riskR;

  const tp3Dist = Math.max(3.8 * riskR, Math.abs(tp2Price - entryMid) + 1.0 * atr);
  const tp3Price = isLong ? entryMid + tp3Dist : entryMid - tp3Dist;
  const actualR3 = Math.abs(tp3Price - entryMid) / riskR;
  const tp3Tag = `[Runner] +${actualR3.toFixed(1)}R`;

  const planB: ConfluencePlanB = {
    type: "B-SWEEP",
    entry: sl,
    sl: isLong ? sl + 1.0 * riskR : sl - 1.0 * riskR,
    tp1: isLong ? sl - 1.5 * riskR : sl + 1.5 * riskR,
    tp2: isLong ? sl - 2.8 * riskR : sl + 2.8 * riskR,
    condition: `Активация при истинном пробое SL (${sl.toFixed(2)}) с закрытием свечи`,
    isActive: false,
    isTriggered: false
  };

  // Фиксируем сетап на закрытии текущего бара (ST0_PENDING) — без реплея задним числом!
  const tp1Target: ConfluenceTarget = {
    price: Number(tp1Price.toFixed(2)),
    tag: tp1Tag,
    r: Number(actualR1.toFixed(2)),
    isHit: false
  };

  const tp2Target: ConfluenceTarget | null = adrCap
    ? null
    : {
        price: Number(tp2Price.toFixed(2)),
        tag: tp2Tag,
        r: Number(actualR2.toFixed(2)),
        isHit: false
      };

  const tp3Target: ConfluenceTarget | null = adrCap
    ? null
    : {
        price: Number(tp3Price.toFixed(2)),
        tag: tp3Tag,
        r: Number(actualR3.toFixed(2))
      };

  // Модификатор уверенности (без голосования за направление) при наличии неснятого целевого пула в сторону сделки
  const hasUnsweptTargetPool = pools.some(p =>
    !p.swept &&
    (p.barsSinceFormed ?? 0) <= MARKET_STRUCTURE_CONFIG.maxAgeBars &&
    (isLong
      ? (p.type === "EQH" || p.type === "PDH") && p.price >= entryMid + 1.45 * riskR && p.price <= entryMid + maxTp2Dist
      : (p.type === "EQL" || p.type === "PDL") && p.price <= entryMid - 1.45 * riskR && p.price >= entryMid - maxTp2Dist)
  );
  if (hasUnsweptTargetPool) {
    score = Math.min(1.0, Math.round((score + 0.03) * 100) / 100);
  }

  const roundedEntryZone: [number, number] = [Number(lo.toFixed(2)), Number(hi.toFixed(2))];
  const roundedEntryMid = Number(entryMid.toFixed(2));
  const roundedSl = Number(sl.toFixed(2));
  const roundedRiskR = Number(riskR.toFixed(2));
  const roundedRiskRatio = Number(riskAtrRatio.toFixed(2));
  const roundedAtr = Number(atr.toFixed(2));

  // 8.1 Валидация сетапа при создании ST0_PENDING по close последнего закрытого бара
  if (lastBar && Number.isFinite(lastBar.close)) {
    const closePrice = lastBar.close;
    const [zoneLo, zoneHi] = roundedEntryZone;
    const barTouchedEntry = lastBar.low <= zoneHi && lastBar.high >= zoneLo;
    const gateSnapshot: ConfluenceGates = {
      newsBlock,
      newsUnknown,
      newsDetails,
      adrCap,
      regimeAllow
    };
    const scoreSnapshot = { scoreLong, scoreShort, scoreNet };

    if (isLong ? closePrice >= tp1Target.price - 1e-9 : closePrice <= tp1Target.price + 1e-9) {
      return makeNoTrade(
        `Цена закрытия (${closePrice.toFixed(2)}) уже достигла/прошла TP1 (${tp1Target.price.toFixed(2)})`,
        gateSnapshot,
        allLayers,
        scoreSnapshot
      );
    }

    if (isLong ? closePrice <= roundedSl + 1e-9 : closePrice >= roundedSl - 1e-9) {
      return makeNoTrade(
        `Цена закрытия (${closePrice.toFixed(2)}) уже за уровнем SL (${roundedSl.toFixed(2)})`,
        gateSnapshot,
        allLayers,
        scoreSnapshot
      );
    }

    const distAtr = Math.abs(closePrice - roundedEntryMid) / atr;
    if (distAtr > maxEntryDistAtr + 1e-9) {
      return makeNoTrade(
        `Цена закрытия слишком далеко от зоны входа (${distAtr.toFixed(2)} ATR > ${maxEntryDistAtr.toFixed(2)} ATR)`,
        gateSnapshot,
        allLayers,
        scoreSnapshot
      );
    }

    const tp1Span = isLong ? tp1Target.price - roundedEntryMid : roundedEntryMid - tp1Target.price;
    const progressToTp1 = tp1Span > 0
      ? (isLong ? closePrice - roundedEntryMid : roundedEntryMid - closePrice) / tp1Span
      : 0;
    if (!barTouchedEntry && progressToTp1 > 0.5) {
      return makeNoTrade(
        `Цена прошла ${(progressToTp1 * 100).toFixed(0)}% пути от входа к TP1 без касания зоны входа`,
        gateSnapshot,
        allLayers,
        scoreSnapshot
      );
    }
  }

  if (!skipSetupPersistence && barTimeMs > 0) {
    cllSetupStore.set(storeKey, {
      symbol,
      timeframe,
      setupBarTime: barTimeMs,
      direction,
      score,
      scoreLong,
      scoreShort,
      scoreNet,
      activeLayers,
      allLayers,
      entryZone: roundedEntryZone,
      entryMid: roundedEntryMid,
      sl: roundedSl,
      riskR: roundedRiskR,
      riskAtrRatio: roundedRiskRatio,
      atr: roundedAtr,
      tp1: tp1Target,
      tp2: tp2Target,
      tp3: tp3Target,
      planB,
      isScalpMode: adrCap,
      gates: {
        newsBlock,
        newsUnknown,
        newsDetails,
        adrCap,
        regimeAllow
      },
      updatedAt: timestamp
    });
  }

  return {
    symbol,
    timeframe,
    timestamp,
    setupBarTime: barTimeMs > 0 ? barTimeMs : undefined,
    status: "ST0_PENDING",
    direction,
    score,
    scoreLong,
    scoreShort,
    scoreNet,
    activeLayers,
    allLayers,
    entryZone: roundedEntryZone,
    entryMid: roundedEntryMid,
    sl: roundedSl,
    riskR: roundedRiskR,
    riskAtrRatio: roundedRiskRatio,
    atr: roundedAtr,
    tp1: tp1Target,
    tp2: tp2Target,
    tp3: tp3Target,
    planB,
    gates: {
      newsBlock,
      newsUnknown,
      newsDetails,
      adrCap,
      regimeAllow
    },
    isScalpMode: adrCap,
    stateProgression: {
      stage: "ST0",
      barsSinceEntry: 0,
      sweptReclaimDetected: false,
      missedRetestDetected: false,
      flipAdjusted: false
    }
  };
}
