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

import { getSessionSchedule, getTradingDayKey, getUsSeason, SessionSchedule, toMs } from "./marketSessions";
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
import {
  SetupRecord,
  SignalTier,
  TierProfile,
  CountertrendChecklist,
  SetupRebuildReasonCode,
  SetupGeometrySnapshot,
  SETUP_LIFECYCLE_CONFIG,
  buildSetupId,
  getSetupStoreKey,
  getSetupRecord,
  setSetupRecord,
  deleteSetupRecord,
  pruneSetupRecordStore,
  getPendingRebuildMeta,
  setPendingRebuildMeta,
  clearPendingRebuildMeta,
  clearSetupRecordStore,
  getRebuildReasonLabel,
  getTierRank,
  getTimeframeStepMs,
  snapshotSetupGeometry,
  exceedsGeometryHysteresis,
  computeLivePriceStatus
} from "./setupRecordManager";

export { toMs, resolveBarOutcome };
export type { SetupRecord, SignalTier, TierProfile, CountertrendChecklist, SetupRebuildReasonCode, SetupGeometrySnapshot };

export const CONFLUENCE_THRESHOLDS = {
  minLayers: 4,
  minNet: 0.45,
  minScore: 0.70
} as const;

export const SIGNAL_TIER_THRESHOLDS = {
  A: { minLayers: 4, minNet: 0.45, minScore: 0.70 },
  B: { minLayers: 3, minNet: 0.35, minScore: 0.55 }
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
  // Необязательные поля Этапа 9 (замороженная запись, перестройка, уровень, живой статус)
  setupRecord?: SetupRecord | null;
  setupId?: string;
  tier?: SignalTier;
  reasons?: string[];
  managedSl?: number;
  noRealTarget?: boolean;
  rebuildReason?: string;
  rebuildReasonCode?: SetupRebuildReasonCode;
  supersedes?: string;
  previousGeometry?: SetupGeometrySnapshot;
  livePriceStatus?: string;
  ctChecklist?: CountertrendChecklist;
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
// 4. Персистентное хранилище замороженных записей SetupRecord (Этап 9)
// -------------------------------------------------------------
export function clearCllSetupStore(scope?: string): void {
  clearSetupRecordStore(scope);
}

export interface SetupLifecycleConfigOverride {
  expiryBars?: number;
  hysteresisAtr?: number;
  atrShiftRatio?: number;
  oppositeScoreDelta?: number;
  oppositeConfirmBars?: number;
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
  /** Переопределение параметров жизненного цикла SetupRecord */
  lifecycleConfig?: SetupLifecycleConfigOverride;
  /** Профиль уровней сигналов (Этап 9, Часть B) */
  tierProfile?: TierProfile;
  /** Опциональные свечи старшего ТФ (1h/4h) для независимого расчёта тренда CT */
  htfCandles?: CandleLike[];
  /** Внешняя проверка на запрет неструктурного fallback [1.5R] (если требуется строгая валидация) */
  requireRealTp1?: boolean;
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

function stripDuplicateRTagLocal(tag?: string): string {
  if (!tag) return "";
  return tag
    .replace(/\s*\(\+?\d+(?:\.\d+)?R\+?\)/gi, "")
    .replace(/\s*\+?\d+(?:\.\d+)?R\b/gi, "")
    .replace(/\[\s+/g, "[")
    .replace(/\s+\]/g, "]")
    .replace(/\s{2,}/g, " ")
    .trim();
}

function extractPrevTradingDayHl(
  candles: CandleLike[],
  currentBarTimeMs: number,
  symbol: string
): { pdh: number | null; pdl: number | null } {
  if (!candles || candles.length === 0 || !(currentBarTimeMs > 0)) {
    return { pdh: null, pdl: null };
  }
  const curDayKey = getTradingDayKey(currentBarTimeMs, symbol);
  let targetPrevDayKey: string | null = null;
  let pdh = -Infinity;
  let pdl = Infinity;

  for (let i = candles.length - 1; i >= 0; i--) {
    const c = candles[i];
    const tMs = toMs(c.time);
    if (!tMs) continue;
    const dk = getTradingDayKey(tMs, symbol);
    if (dk === curDayKey) continue;
    if (targetPrevDayKey === null) {
      targetPrevDayKey = dk;
    } else if (dk !== targetPrevDayKey) {
      break;
    }
    if (Number.isFinite(c.high) && c.high > pdh) pdh = c.high;
    if (Number.isFinite(c.low) && c.low < pdl) pdl = c.low;
  }

  return {
    pdh: Number.isFinite(pdh) ? Number(pdh.toFixed(2)) : null,
    pdl: Number.isFinite(pdl) ? Number(pdl.toFixed(2)) : null
  };
}

// -------------------------------------------------------------
// Вспомогательные функции Части B (независимый тренд HTF + 6-факторный CT)
// -------------------------------------------------------------
function computeEmaValues(closes: number[], period: number): number[] {
  if (closes.length === 0) return [];
  const k = 2 / (Math.max(2, period) + 1);
  const out: number[] = [closes[0]];
  for (let i = 1; i < closes.length; i++) {
    out.push(closes[i] * k + out[i - 1] * (1 - k));
  }
  return out;
}

function computeRsiValues(candles: CandleLike[], period = 14): number[] {
  const n = candles.length;
  const out = new Array<number>(n).fill(50);
  if (n <= period) return out;
  let gainSum = 0;
  let lossSum = 0;
  for (let i = 1; i <= period; i++) {
    const diff = candles[i].close - candles[i - 1].close;
    if (diff >= 0) gainSum += diff;
    else lossSum -= diff;
  }
  let avgGain = gainSum / period;
  let avgLoss = lossSum / period;
  out[period] = avgLoss === 0 ? 100 : 100 - 100 / (1 + avgGain / avgLoss);
  for (let i = period + 1; i < n; i++) {
    const diff = candles[i].close - candles[i - 1].close;
    const g = diff > 0 ? diff : 0;
    const l = diff < 0 ? -diff : 0;
    avgGain = (avgGain * (period - 1) + g) / period;
    avgLoss = (avgLoss * (period - 1) + l) / period;
    out[i] = avgLoss === 0 ? 100 : 100 - 100 / (1 + avgGain / avgLoss);
  }
  return out;
}

function resampleCandlesForHtf(candles: CandleLike[], groupSize = 4): CandleLike[] {
  if (candles.length < groupSize * 20) return candles;
  const out: CandleLike[] = [];
  for (let i = 0; i + groupSize <= candles.length; i += groupSize) {
    const slice = candles.slice(i, i + groupSize);
    out.push({
      time: slice[slice.length - 1].time,
      open: slice[0].open,
      high: Math.max(...slice.map(b => b.high)),
      low: Math.min(...slice.map(b => b.low)),
      close: slice[slice.length - 1].close,
      volume: slice.reduce((s, b) => s + (b.volume || 0), 0)
    });
  }
  return out;
}

function computeSessionVwap(candles: CandleLike[], symbol: string, barTimeMs: number): number | null {
  if (!candles || candles.length === 0) return null;
  const curDayKey = barTimeMs > 0 ? getTradingDayKey(barTimeMs, symbol) : null;
  let pvSum = 0;
  let vSum = 0;
  let started = false;
  const startIdx = Math.max(0, candles.length - 96);
  for (let i = startIdx; i < candles.length; i++) {
    const c = candles[i];
    if (curDayKey && toMs(c.time) > 0) {
      if (getTradingDayKey(toMs(c.time), symbol) !== curDayKey) continue;
    }
    started = true;
    const tp = (c.high + c.low + c.close) / 3;
    const vol = Math.max(1, c.volume || 1);
    pvSum += tp * vol;
    vSum += vol;
  }
  if (!started || vSum <= 0) {
    // fallback по последним 48 барам
    for (let i = Math.max(0, candles.length - 48); i < candles.length; i++) {
      const c = candles[i];
      const tp = (c.high + c.low + c.close) / 3;
      const vol = Math.max(1, c.volume || 1);
      pvSum += tp * vol;
      vSum += vol;
    }
  }
  return vSum > 0 ? Number((pvSum / vSum).toFixed(2)) : null;
}

/**
 * Независимое определение тренда старшего ТФ для контртренда (Этап 9 B2):
 * структура свингов HH/HL/LH/LL на 1h/4h + положение и наклон EMA(96).
 */
export function determineIndependentHtfTrend(
  candles: CandleLike[],
  htfCandles?: CandleLike[],
  atrRef?: number
): "LONG" | "SHORT" | "SIDEWAYS" {
  if (!candles || candles.length < 20) return "SIDEWAYS";
  const htfSeries =
    htfCandles && htfCandles.length >= 20
      ? htfCandles
      : candles.length >= 80
      ? resampleCandlesForHtf(candles, 4)
      : candles;
  const swings = computeStructureSwings(htfSeries);
  const swingsList = swings?.swings || [];
  const sh = swingsList.filter(s => s.isHigh);
  const sl = swingsList.filter(s => !s.isHigh);

  let swingDir: "LONG" | "SHORT" | "SIDEWAYS" = "SIDEWAYS";
  if (sh.length >= 2 && sl.length >= 2) {
    const hPrev = sh[sh.length - 2].price;
    const hLast = sh[sh.length - 1].price;
    const lPrev = sl[sl.length - 2].price;
    const lLast = sl[sl.length - 1].price;
    if (hLast > hPrev && lLast > lPrev) swingDir = "LONG";
    else if (hLast < hPrev && lLast < lPrev) swingDir = "SHORT";
    else if (swings?.lastBos) {
      if (swings.lastBos.includes("вверх")) swingDir = "LONG";
      else if (swings.lastBos.includes("вниз")) swingDir = "SHORT";
    }
  }

  const closes = candles.map(c => c.close);
  const emaPeriod = Math.min(96, closes.length);
  const ema96 = computeEmaValues(closes, emaPeriod);
  const lastIdx = ema96.length - 1;
  const slopeIdx = Math.max(0, lastIdx - 4);
  const emaNow = ema96[lastIdx];
  const emaSlope = emaNow - ema96[slopeIdx];
  const lastClose = closes[closes.length - 1];
  const atrEst = atrRef && atrRef > 0 ? atrRef : Math.max(0.5, Math.abs(lastClose) * 0.001);

  let emaDir: "LONG" | "SHORT" | "SIDEWAYS" = "SIDEWAYS";
  if (lastClose > emaNow && emaSlope > 0.03 * atrEst) emaDir = "LONG";
  else if (lastClose < emaNow && emaSlope < -0.03 * atrEst) emaDir = "SHORT";
  else if (lastClose > emaNow + 0.35 * atrEst && emaSlope >= 0) emaDir = "LONG";
  else if (lastClose < emaNow - 0.35 * atrEst && emaSlope <= 0) emaDir = "SHORT";

  if (swingDir !== "SIDEWAYS" && emaDir !== "SIDEWAYS") {
    return swingDir === emaDir ? swingDir : "SIDEWAYS";
  }
  if (swingDir !== "SIDEWAYS" && (swingDir === "LONG" ? lastClose >= emaNow : lastClose <= emaNow)) {
    return swingDir;
  }
  if (emaDir !== "SIDEWAYS") {
    return emaDir;
  }
  return "SIDEWAYS";
}

function findSwingPivotsForDivergence(
  candles: CandleLike[],
  mode: "LOW" | "HIGH",
  lookback = 60
): Array<{ idx: number; price: number }> {
  const start = Math.max(2, candles.length - lookback);
  const end = candles.length - 1;
  const out: Array<{ idx: number; price: number }> = [];
  for (let i = start; i <= end; i++) {
    const winStart = Math.max(0, i - 2);
    const winEnd = Math.min(candles.length - 1, i + 2);
    if (mode === "LOW") {
      let isPivot = true;
      for (let j = winStart; j <= winEnd; j++) {
        if (j !== i && candles[j].low <= candles[i].low) {
          isPivot = false;
          break;
        }
      }
      if (isPivot) out.push({ idx: i, price: candles[i].low });
    } else {
      let isPivot = true;
      for (let j = winStart; j <= winEnd; j++) {
        if (j !== i && candles[j].high >= candles[i].high) {
          isPivot = false;
          break;
        }
      }
      if (isPivot) out.push({ idx: i, price: candles[i].high });
    }
  }
  return out;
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
    precomputedPools,
    lifecycleConfig,
    htfCandles,
    tierProfile = "strict",
    requireRealTp1 = false
  } = params;

  const lifecycle = {
    expiryBars: lifecycleConfig?.expiryBars ?? SETUP_LIFECYCLE_CONFIG.expiryBars,
    hysteresisAtr: lifecycleConfig?.hysteresisAtr ?? SETUP_LIFECYCLE_CONFIG.hysteresisAtr,
    atrShiftRatio: lifecycleConfig?.atrShiftRatio ?? SETUP_LIFECYCLE_CONFIG.atrShiftRatio,
    oppositeScoreDelta: lifecycleConfig?.oppositeScoreDelta ?? SETUP_LIFECYCLE_CONFIG.oppositeScoreDelta,
    oppositeConfirmBars: lifecycleConfig?.oppositeConfirmBars ?? SETUP_LIFECYCLE_CONFIG.oppositeConfirmBars
  };

  const resolvedThresholds = {
    minLayers: thresholdOverrides?.minLayers ?? SIGNAL_TIER_THRESHOLDS.A.minLayers,
    minNet: thresholdOverrides?.minNet ?? SIGNAL_TIER_THRESHOLDS.A.minNet,
    minScore: thresholdOverrides?.minScore ?? SIGNAL_TIER_THRESHOLDS.A.minScore
  };

  // Детерминированная метка времени: если now не передан, привязываемся к времени последнего закрытого бара
  const timestamp = typeof now === "number" ? now : (lastBarTimeMs > 0 ? lastBarTimeMs : Date.now());
  const atr =
    typeof precomputedAtr === "number" && Number.isFinite(precomputedAtr) && precomputedAtr > 0
      ? precomputedAtr
      : computeAtr(candles, 14);
  const hasValidAtr = Number.isFinite(atr) && atr > 0;
  // ВАЖНО (Этап 9 A1/A2): curPrice используется ТОЛЬКО для livePriceStatus; геометрия строится строго от закрытого бара
  const closedPrice = lastBar && Number.isFinite(lastBar.close) ? lastBar.close : 0;
  const curPrice = params.currentPrice ?? (lastRawBar ? lastRawBar.close : closedPrice);
  const gexQuality = resolveGexQuality(gexReport);
  const usableGex = gexQuality === "live" ? gexReport : null;

  const makeNoTrade = (
    reason: string,
    gates?: Partial<ConfluenceGates>,
    allL: ConfluenceLayer[] = [],
    extras?: { scoreLong?: number; scoreShort?: number; scoreNet?: number; ctChecklist?: CountertrendChecklist }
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
    entryZone: [closedPrice, closedPrice],
    entryMid: Number(closedPrice.toFixed(2)),
    sl: Number(closedPrice.toFixed(2)),
    managedSl: Number(closedPrice.toFixed(2)),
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
    },
    setupRecord: null,
    reasons: [reason],
    livePriceStatus: "нет активного сетапа",
    ctChecklist: extras?.ctChecklist
  });

  if (!candles || candles.length < 20 || !hasValidAtr) {
    return makeNoTrade(
      !hasValidAtr
        ? "Недостаточно свечей для расчёта ATR(14) по Уайлдеру (требуется >= 15)"
        : "Недостаточно свечей для расчета Confluence (требуется >= 20)"
    );
  }

  // Шаг 1: Оценка новостного окна БЕЗ раннего возврата (Этап 9 A5: новости НЕ удаляют существующий живой сетап)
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
  const tfStepMs = getTimeframeStepMs(timeframe);
  const storeKey = getSetupStoreKey(symbol, timeframe, cacheScope);

  // Микроструктура закрытого бара вычисляется детерминированно (не зависит от живого тика curPrice)
  const vpLookback =
    timeframe === "1d" ? 40 : timeframe === "4h" ? 60 : timeframe === "1h" ? 100 : 200;
  const vp = precomputedVp !== undefined ? precomputedVp : computeVolumeProfile(candles, vpLookback);
  const pools = precomputedPools !== undefined ? precomputedPools : detectLiquidityPools(candles, 0.0008, symbol);
  const prevDayHl = extractPrevTradingDayHl(candles, barTimeMs, symbol);

  // Внутренний построитель кандидата (строго от закрытых баров, единая геометрия для A/B/CT)
  interface BuiltCandidate {
    tier: SignalTier;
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
    tp1: ConfluenceTarget;
    tp2: ConfluenceTarget | null;
    tp3: ConfluenceTarget | null;
    planB: ConfluencePlanB;
    noRealTarget: boolean;
    reasons: string[];
    ctChecklist?: CountertrendChecklist;
  }

  // Единая проверка 8.1 при создании ST0_PENDING (применяется ко всем уровням A, B и CT)
  const validateCreationGeometry81 = (
    dir: "LONG" | "SHORT",
    entryZoneVal: [number, number],
    entryMidVal: number,
    slVal: number,
    tp1PriceVal: number
  ): string | null => {
    if (!lastBar || !Number.isFinite(lastBar.close)) return null;
    const isLongDir = dir === "LONG";
    const closePrice = lastBar.close;
    const [zoneLo, zoneHi] = entryZoneVal;
    const barTouchedEntry = lastBar.low <= zoneHi && lastBar.high >= zoneLo;

    if (isLongDir ? closePrice >= tp1PriceVal - 1e-9 : closePrice <= tp1PriceVal + 1e-9) {
      return `Цена закрытия (${closePrice.toFixed(2)}) уже достигла/прошла TP1 (${tp1PriceVal.toFixed(2)})`;
    }
    if (isLongDir ? closePrice <= slVal + 1e-9 : closePrice >= slVal - 1e-9) {
      return `Цена закрытия (${closePrice.toFixed(2)}) уже за уровнем SL (${slVal.toFixed(2)})`;
    }
    const distAtr = Math.abs(closePrice - entryMidVal) / atr;
    if (distAtr > maxEntryDistAtr + 1e-9) {
      return `Цена закрытия слишком далеко от зоны входа (${distAtr.toFixed(2)} ATR > ${maxEntryDistAtr.toFixed(2)} ATR)`;
    }
    const tp1Span = isLongDir ? tp1PriceVal - entryMidVal : entryMidVal - tp1PriceVal;
    const progressToTp1 = tp1Span > 0
      ? (isLongDir ? closePrice - entryMidVal : entryMidVal - closePrice) / tp1Span
      : 0;
    if (!barTouchedEntry && progressToTp1 > 0.5) {
      return `Цена прошла ${(progressToTp1 * 100).toFixed(0)}% пути от входа к TP1 без касания зоны входа`;
    }
    return null;
  };

  // Проверка стандартного консенсусного кандидата для уровня "A" или "B"
  const buildStandardTierCandidate = (
    tierLabel: "A" | "B",
    thr: { minLayers: number; minNet: number; minScore: number },
    allLayers: ConfluenceLayer[],
    longWeight: number,
    shortWeight: number,
    longLayers: ConfluenceLayer[],
    shortLayers: ConfluenceLayer[],
    l6Bonus: number,
    scoreLong: number,
    scoreShort: number,
    scoreNet: number
  ): {
    candidate: BuiltCandidate | null;
    rejectReason: string;
  } => {
    if (Math.abs(longWeight - shortWeight) < 1e-6 || (longLayers.length === 0 && shortLayers.length === 0)) {
      return {
        candidate: null,
        rejectReason: "Паритет весов LONG/SHORT или нейтральный рынок — направление не определено"
      };
    }

    const isLong = longWeight > shortWeight;
    const activeLayers = isLong ? longLayers : shortLayers;
    const direction: "LONG" | "SHORT" = isLong ? "LONG" : "SHORT";
    let score = Math.min(1.0, Math.round((scoreNet + (scoreNet > 0 ? l6Bonus : 0)) * 100) / 100);
    const hasL1orL2 = activeLayers.some(l => l.id === "L1" || l.id === "L2");

    if (activeLayers.length < thr.minLayers) {
      return {
        candidate: null,
        rejectReason: `Недостаточно согласных направленных слоев (${activeLayers.length}, требуется >= ${thr.minLayers})`
      };
    }

    if (scoreNet < thr.minNet || score < thr.minScore) {
      return {
        candidate: null,
        rejectReason: `Скор перевеса net=${scoreNet.toFixed(2)} (порог ${thr.minNet.toFixed(2)}) / S=${score.toFixed(2)} (порог ${thr.minScore.toFixed(2)}) ниже порога`
      };
    }

    if (!hasL1orL2) {
      return {
        candidate: null,
        rejectReason: "Отсутствует ключевой якорь L1 (GEX) или L2 (Volume Profile)"
      };
    }

    // Расчёт зоны входа (пересечение зон активных слоёв)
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

    const roundedEntryZone: [number, number] = [Number(lo.toFixed(2)), Number(hi.toFixed(2))];
    const roundedEntryMid = Number(((lo + hi) / 2).toFixed(2));

    // Защитный SL за неснятым структурным пулом (EQL/PDL для LONG, EQH/PDH для SHORT) + буфер
    const maxRiskAtr = RISK_LIMITS.getMaxAtr(timeframe);
    const structSearchDist = (maxRiskAtr + 1.0) * atr;
    const buffer = Math.max(0.25 * atr, 5 * tickSize);
    let sl = isLong ? lo - buffer : hi + buffer;
    let protectingPoolPrice: number | null = null;

    if (isLong) {
      const nearbyPools = pools.filter(
        p => !p.swept && (p.type === "EQL" || p.type === "PDL") && p.price <= roundedEntryMid && p.price >= roundedEntryMid - structSearchDist
      );
      if (nearbyPools.length > 0) {
        const lowestPool = nearbyPools.reduce((min, p) => (p.price < min.price ? p : min), nearbyPools[0]);
        protectingPoolPrice = lowestPool.price;
        sl = lowestPool.price - buffer;
      }
    } else {
      const nearbyPools = pools.filter(
        p => !p.swept && (p.type === "EQH" || p.type === "PDH") && p.price >= roundedEntryMid && p.price <= roundedEntryMid + structSearchDist
      );
      if (nearbyPools.length > 0) {
        const highestPool = nearbyPools.reduce((max, p) => (p.price > max.price ? p : max), nearbyPools[0]);
        protectingPoolPrice = highestPool.price;
        sl = highestPool.price + buffer;
      }
    }

    let riskR = Math.abs(roundedEntryMid - sl);
    const effectiveMinRiskAtr = Number.isFinite(minRiskAtr) && minRiskAtr > 0 ? minRiskAtr : RISK_LIMITS.minAtr;
    if (riskR < effectiveMinRiskAtr * atr) {
      riskR = effectiveMinRiskAtr * atr;
      sl = isLong ? roundedEntryMid - riskR : roundedEntryMid + riskR;
    } else if (riskR > maxRiskAtr * atr) {
      riskR = maxRiskAtr * atr;
      sl = isLong ? roundedEntryMid - riskR : roundedEntryMid + riskR;
      if (
        protectingPoolPrice !== null &&
        ((isLong && sl >= protectingPoolPrice - 1e-6) || (!isLong && sl <= protectingPoolPrice + 1e-6))
      ) {
        return {
          candidate: null,
          rejectReason: "структурный стоп слишком далеко"
        };
      }
    }

    const roundedSl = Number(sl.toFixed(2));
    const finalRiskR = Math.max(0.1, Number(Math.abs(roundedEntryMid - roundedSl).toFixed(2)));
    const roundedRiskRatio = Number((finalRiskR / atr).toFixed(2));

    // Единый выбор реальных структурных целей TP1 / TP2 / TP3 при создании SetupRecord
    const isHtf = timeframe === "1h" || timeframe === "4h" || timeframe === "1d";
    const wallCap: number | null =
      isLong && usableGex?.callWall && Number.isFinite(usableGex.callWall) && Number(usableGex.callWall) > 0
        ? Number(usableGex.callWall) + atr
        : !isLong && usableGex?.putWall && Number.isFinite(usableGex.putWall) && Number(usableGex.putWall) > 0
        ? Number(usableGex.putWall) - atr
        : null;

    const realLevels: Array<{ price: number; tag: string }> = [];
    const pushReal = (p: any, tag: string) => {
      const n = Number(p);
      if (Number.isFinite(n) && n > 0) realLevels.push({ price: n, tag });
    };
    if (usableGex) {
      pushReal(usableGex.callWall, `[CW ${Number(usableGex.callWall).toFixed(0)}]`);
      pushReal(usableGex.putWall, `[PW ${Number(usableGex.putWall).toFixed(0)}]`);
      pushReal(usableGex.maxPain, "[Magnet]");
      pushReal(usableGex.gammaFlip, "[Flip]");
    }
    if (vp) {
      pushReal(vp.poc, "[POC]");
      pushReal(vp.vah, "[VAH]");
      pushReal(vp.val, "[VAL]");
    }
    for (const p of pools) {
      if (!p.swept && Number.isFinite(p.price) && p.price > 0 && (p.barsSinceFormed ?? 0) <= MARKET_STRUCTURE_CONFIG.maxAgeBars) {
        pushReal(p.price, `[${p.type}]`);
      }
    }

    const maxTp1Dist = isHtf ? Math.max(3.2 * finalRiskR, 3.2 * atr) : Math.max(5.0 * finalRiskR, 6.2 * atr);
    const maxTp2Dist = isHtf ? Math.max(3.8 * finalRiskR, 3.8 * atr) : Math.max(5.5 * finalRiskR, 6.2 * atr);

    const minTp1Bound = isLong ? roundedEntryMid + 1.5 * finalRiskR : roundedEntryMid - 1.5 * finalRiskR;
    const validRealTp1 = realLevels
      .filter(lvl => {
        if (Math.abs(lvl.price - roundedEntryMid) > maxTp1Dist + 1e-4) return false;
        if (isLong) {
          if (lvl.price < minTp1Bound - 1e-4) return false;
          if (wallCap !== null && lvl.price > wallCap + 1e-4) return false;
          return true;
        }
        if (lvl.price > minTp1Bound + 1e-4) return false;
        if (wallCap !== null && lvl.price < wallCap - 1e-4) return false;
        return true;
      })
      .sort((a, b) => (isLong ? a.price - b.price : b.price - a.price));

    let tp1Price: number;
    let tp1Tag: string;
    let noRealTarget = false;

    if (validRealTp1.length > 0) {
      tp1Price = Number(validRealTp1[0].price.toFixed(2));
      tp1Tag = stripDuplicateRTagLocal(validRealTp1[0].tag) || "[TP1]";
    } else {
      noRealTarget = true;
      if (requireRealTp1) {
        return {
          candidate: null,
          rejectReason: "NO_REAL_TARGET: нет реального структурного уровня >= 1.5R в пределах cap"
        };
      }
      tp1Price = Number((isLong ? roundedEntryMid + 1.5 * finalRiskR : roundedEntryMid - 1.5 * finalRiskR).toFixed(2));
      tp1Tag = "[1.5R]";
    }

    const actualR1 = Number((Math.abs(tp1Price - roundedEntryMid) / finalRiskR).toFixed(2));
    const tp1Target: ConfluenceTarget = {
      price: tp1Price,
      tag: tp1Tag,
      r: actualR1,
      isHit: false
    };

    // TP2: ТОЛЬКО реальные структурные уровни (>= max(2.6R, TP1 + 0.8 ATR), в пределах wallCap и maxTp2Dist). Без синтетики.
    let tp2Target: ConfluenceTarget | null = null;
    if (!adrCap) {
      const minTp2Price = isLong
        ? Math.max(roundedEntryMid + 2.6 * finalRiskR, tp1Price + 0.8 * atr)
        : Math.min(roundedEntryMid - 2.6 * finalRiskR, tp1Price - 0.8 * atr);
      const maxTp2Price = isLong ? roundedEntryMid + maxTp2Dist : roundedEntryMid - maxTp2Dist;

      const capBlocksTp2 =
        wallCap !== null &&
        ((isLong && minTp2Price > wallCap + 1e-4) || (!isLong && minTp2Price < wallCap - 1e-4));

      if (!capBlocksTp2) {
        const validRealTp2 = realLevels
          .filter(lvl => {
            if (isLong) {
              if (lvl.price < minTp2Price - 1e-4 || lvl.price > maxTp2Price + 1e-4) return false;
              if (wallCap !== null && lvl.price > wallCap + 1e-4) return false;
              return true;
            }
            if (lvl.price > minTp2Price + 1e-4 || lvl.price < maxTp2Price - 1e-4) return false;
            if (wallCap !== null && lvl.price < wallCap - 1e-4) return false;
            return true;
          })
          .sort((a, b) => (isLong ? a.price - b.price : b.price - a.price));

        if (validRealTp2.length > 0) {
          const tp2P = Number(validRealTp2[0].price.toFixed(2));
          tp2Target = {
            price: tp2P,
            tag: stripDuplicateRTagLocal(validRealTp2[0].tag) || "[TP2]",
            r: Number((Math.abs(tp2P - roundedEntryMid) / finalRiskR).toFixed(2)),
            isHit: false
          };
        }
      }
    }

    // TP3: раннер от TP2 с ограничением min(6R, 3*ATR, gexCorridor) и wallCap (строго без live spot!)
    let tp3Target: ConfluenceTarget | null = null;
    if (!adrCap && tp2Target) {
      const gexCorridor =
        usableGex?.callWall && usableGex?.putWall && Number.isFinite(usableGex.callWall) && Number.isFinite(usableGex.putWall)
          ? Math.abs(Number(usableGex.callWall) - Number(usableGex.putWall))
          : 0.05 * Math.max(1, closedPrice);
      const maxRunnerDist = Math.min(6 * finalRiskR, 3 * atr, gexCorridor);
      const rawTp3Dist = Math.max(3.8 * finalRiskR, Math.abs(tp2Target.price - roundedEntryMid) + 1.0 * atr);
      const rawTp3 = isLong ? roundedEntryMid + rawTp3Dist : roundedEntryMid - rawTp3Dist;
      const maxTp3Bound = isLong
        ? Math.min(roundedEntryMid + maxRunnerDist, wallCap ?? Infinity)
        : Math.max(roundedEntryMid - maxRunnerDist, wallCap ?? -Infinity);
      let clampedTp3 = Number((isLong ? Math.min(rawTp3, maxTp3Bound) : Math.max(rawTp3, maxTp3Bound)).toFixed(2));
      if (Math.abs(clampedTp3 - roundedEntryMid) > maxRunnerDist + 1e-6) {
        clampedTp3 = Number((isLong ? clampedTp3 - 0.01 : clampedTp3 + 0.01).toFixed(2));
      }
      if ((isLong && clampedTp3 > tp2Target.price + 0.05 * atr) || (!isLong && clampedTp3 < tp2Target.price - 0.05 * atr)) {
        tp3Target = {
          price: clampedTp3,
          tag: "[Runner]",
          r: Number((Math.abs(clampedTp3 - roundedEntryMid) / finalRiskR).toFixed(2))
        };
      }
    }

    // Модификатор уверенности при наличии неснятого целевого пула в сторону сделки
    const hasUnsweptTargetPool = pools.some(p =>
      !p.swept &&
      (p.barsSinceFormed ?? 0) <= MARKET_STRUCTURE_CONFIG.maxAgeBars &&
      (isLong
        ? (p.type === "EQH" || p.type === "PDH") && p.price >= roundedEntryMid + 1.45 * finalRiskR && p.price <= roundedEntryMid + maxTp2Dist
        : (p.type === "EQL" || p.type === "PDL") && p.price <= roundedEntryMid - 1.45 * finalRiskR && p.price >= roundedEntryMid - maxTp2Dist)
    );
    if (hasUnsweptTargetPool) {
      score = Math.min(1.0, Math.round((score + 0.03) * 100) / 100);
    }

    // 8.1 Валидация сетапа при создании ST0_PENDING по close последнего закрытого бара
    const reject81 = validateCreationGeometry81(direction, roundedEntryZone, roundedEntryMid, roundedSl, tp1Target.price);
    if (reject81) {
      return {
        candidate: null,
        rejectReason: reject81
      };
    }

    const planB: ConfluencePlanB = {
      type: "B-SWEEP",
      entry: roundedSl,
      sl: Number((isLong ? roundedSl + 1.0 * finalRiskR : roundedSl - 1.0 * finalRiskR).toFixed(2)),
      tp1: Number((isLong ? roundedSl - 1.5 * finalRiskR : roundedSl + 1.5 * finalRiskR).toFixed(2)),
      tp2: Number((isLong ? roundedSl - 2.8 * finalRiskR : roundedSl + 2.8 * finalRiskR).toFixed(2)),
      condition: `Активация при истинном пробое SL (${roundedSl.toFixed(2)}) с закрытием свечи`,
      isActive: false,
      isTriggered: false
    };

    const reasons = activeLayers.map(l => `${l.id}: ${l.rationale}`);
    if (l6Bonus > 0) {
      const l6Layer = allLayers.find(l => l.id === "L6" && l.active);
      if (l6Layer) reasons.push(`L6: ${l6Layer.rationale}`);
    }
    if (tierLabel === "B") {
      reasons.unshift("Уровень B (Наблюдение, не рекомендация)");
    }

    return {
      candidate: {
        tier: tierLabel,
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
        riskR: finalRiskR,
        riskAtrRatio: roundedRiskRatio,
        tp1: tp1Target,
        tp2: tp2Target,
        tp3: tp3Target,
        planB,
        noRealTarget,
        reasons
      },
      rejectReason: ""
    };
  };

  // Независимый детектор контртренда CT (Этап 9 B2): 6 признаков (a..e >= 3 + обязательный f_reclaim)
  const evaluateCountertrendCandidate = (
    allLayers: ConfluenceLayer[],
    scoreLong: number,
    scoreShort: number,
    scoreNet: number
  ): { candidate: BuiltCandidate | null; rejectReason: string; checklist?: CountertrendChecklist } => {
    const htfTrend = determineIndependentHtfTrend(candles, htfCandles, atr);
    if (htfTrend === "SIDEWAYS") {
      return { candidate: null, rejectReason: "HTF тренд не выражен (SIDEWAYS) — контртренд CT не формируется" };
    }
    if (!lastBar) {
      return { candidate: null, rejectReason: "Нет закрытой свечи для оценки CT" };
    }

    const ctDir: "LONG" | "SHORT" = htfTrend === "LONG" ? "SHORT" : "LONG";
    const isCtLong = ctDir === "LONG";

    // a) Свежий свип пула с возвратом (barsSinceSweep <= sweepFreshBars)
    const freshSweepPools = pools.filter(p =>
      p.swept &&
      (p.barsSinceSweep ?? Infinity) <= MARKET_STRUCTURE_CONFIG.sweepFreshBars &&
      (isCtLong ? (p.type === "EQL" || p.type === "PDL") : (p.type === "EQH" || p.type === "PDH"))
    );
    const featA = freshSweepPools.length > 0;

    // б) Реакция на уровень старшего ТФ (PDH/PDL, VAH/VAL, стены при живом GEX)
    const htfLevels: number[] = [];
    if (prevDayHl.pdh !== null) htfLevels.push(prevDayHl.pdh);
    if (prevDayHl.pdl !== null) htfLevels.push(prevDayHl.pdl);
    if (vp) {
      if (Number.isFinite(vp.vah)) htfLevels.push(vp.vah);
      if (Number.isFinite(vp.val)) htfLevels.push(vp.val);
    }
    if (usableGex) {
      if (Number(usableGex.putWall) > 0) htfLevels.push(Number(usableGex.putWall));
      if (Number(usableGex.callWall) > 0) htfLevels.push(Number(usableGex.callWall));
    }
    const recent3 = candles.slice(-3);
    const featB = htfLevels.some(lvl =>
      recent3.some(b =>
        isCtLong
          ? (b.low <= lvl + 0.6 * atr && b.close >= lvl - 0.6 * atr)
          : (b.high >= lvl - 0.6 * atr && b.close <= lvl + 0.6 * atr)
      )
    );

    // в) Дивергенция RSI(14) на последних двух свингах
    const rsiArr = computeRsiValues(candles, 14);
    const pivots = findSwingPivotsForDivergence(candles, isCtLong ? "LOW" : "HIGH", 64);
    let featC = false;
    if (pivots.length >= 2) {
      const p1 = pivots[pivots.length - 2];
      const p2 = pivots[pivots.length - 1];
      if (p2.idx - p1.idx >= 3 && candles.length - 1 - p2.idx <= 20) {
        if (isCtLong) {
          featC = p2.price < p1.price && rsiArr[p2.idx] > rsiArr[p1.idx] + 0.5;
        } else {
          featC = p2.price > p1.price && rsiArr[p2.idx] < rsiArr[p1.idx] - 0.5;
        }
      }
    }

    // г) Климакс: z-score объёма > 2 и отвергающая тень >= 60% диапазона
    let featD = false;
    if (candles.length >= 20) {
      for (let idx = Math.max(20, candles.length - 3); idx < candles.length; idx++) {
        const b = candles[idx];
        const range = b.high - b.low;
        if (range <= 0) continue;
        const winVols = candles.slice(idx - 20, idx).map(x => x.volume || 0);
        const meanV = winVols.reduce((s, v) => s + v, 0) / winVols.length;
        const varianceV = winVols.reduce((s, v) => s + (v - meanV) * (v - meanV), 0) / winVols.length;
        const stdV = Math.sqrt(varianceV);
        const zVol = stdV > 0 ? ((b.volume || 0) - meanV) / stdV : 0;
        const rejWick = isCtLong
          ? Math.min(b.open, b.close) - b.low
          : b.high - Math.max(b.open, b.close);
        if (zVol > 2.0 && rejWick / range >= 0.60) {
          featD = true;
          break;
        }
      }
    }

    // д) ADR >= 85% (строго информационно, БЕЗ бонуса к score)
    const featE = adrPct >= 85;

    // е) Обязательно: закрытие бара обратно внутри диапазона после свипа
    const lookbackRangeStart = Math.max(0, candles.length - 26);
    const priorEnd = Math.max(lookbackRangeStart + 1, candles.length - 6);
    const priorSlice = candles.slice(lookbackRangeStart, priorEnd);
    const priorRangeLow = priorSlice.length > 0 ? Math.min(...priorSlice.map(b => b.low)) : lastBar.low;
    const priorRangeHigh = priorSlice.length > 0 ? Math.max(...priorSlice.map(b => b.high)) : lastBar.high;
    const recentSweepBars = candles.slice(-6);
    const sweptRefLevel =
      freshSweepPools.length > 0
        ? freshSweepPools[0].price
        : isCtLong
        ? priorRangeLow
        : priorRangeHigh;
    const wickedBeyondSweep = recentSweepBars.some(b =>
      isCtLong ? b.low < sweptRefLevel : b.high > sweptRefLevel
    );
    const featF =
      wickedBeyondSweep &&
      (isCtLong ? lastBar.close > sweptRefLevel : lastBar.close < sweptRefLevel);

    const metFiveCount = [featA, featB, featC, featD, featE].filter(Boolean).length;
    const checklist: CountertrendChecklist = {
      htfTrend,
      passed: metFiveCount >= 3 && featF,
      metCount: metFiveCount,
      requiredCount: 3,
      mandatoryReclaim: featF,
      features: [
        { code: "A_SWEEP", label: "Свежий свип пула с возвратом", met: featA },
        { code: "B_HTF_LEVEL", label: "Реакция на уровень HTF (PDH/PDL, VAH/VAL, GEX)", met: featB },
        { code: "C_RSI_DIV", label: "Дивергенция RSI(14) на последних 2 свингах", met: featC },
        { code: "D_CLIMAX", label: "Климакс: z-объём > 2 и тень ≥ 60%", met: featD },
        { code: "E_ADR_EXHAUST", label: "ADR ≥ 85% (без бонуса к score)", met: featE, infoOnly: true },
        { code: "F_RECLAIM", label: "Закрытие бара обратно внутрь диапазона", met: featF, mandatory: true }
      ]
    };

    if (!checklist.passed) {
      return {
        candidate: null,
        rejectReason: `CT отклонён: выполнено ${metFiveCount}/5 признаков (нужно ≥3), возврат в диапазон=${featF ? "да" : "нет"}`,
        checklist
      };
    }

    // Геометрия CT: вход по закрытию бара с возвратом, SL за экстремумом свипа
    const buffer = Math.max(0.25 * atr, 5 * tickSize);
    const zoneHalf = Math.max(0.15 * atr, 0.08);
    const roundedEntryZone: [number, number] = [
      Number((lastBar.close - zoneHalf).toFixed(2)),
      Number((lastBar.close + zoneHalf).toFixed(2))
    ];
    const roundedEntryMid = Number(lastBar.close.toFixed(2));

    const sweepExtreme = isCtLong
      ? Math.min(...recentSweepBars.map(b => b.low))
      : Math.max(...recentSweepBars.map(b => b.high));
    let slRaw = isCtLong ? sweepExtreme - buffer : sweepExtreme + buffer;
    const effectiveMinRiskAtr = Number.isFinite(minRiskAtr) && minRiskAtr > 0 ? minRiskAtr : RISK_LIMITS.minAtr;
    const maxRiskAtr = RISK_LIMITS.getMaxAtr(timeframe);
    let riskR = Math.abs(roundedEntryMid - slRaw);
    if (riskR < effectiveMinRiskAtr * atr) {
      riskR = effectiveMinRiskAtr * atr;
      slRaw = isCtLong ? roundedEntryMid - riskR : roundedEntryMid + riskR;
    } else if (riskR > maxRiskAtr * atr) {
      riskR = maxRiskAtr * atr;
      slRaw = isCtLong ? roundedEntryMid - riskR : roundedEntryMid + riskR;
    }
    const roundedSl = Number(slRaw.toFixed(2));
    const finalRiskR = Math.max(0.1, Number(Math.abs(roundedEntryMid - roundedSl).toFixed(2)));
    const roundedRiskRatio = Number((finalRiskR / atr).toFixed(2));

    // Ограничение TP1 для CT: ближайший из POC / VWAP / середины диапазона
    const vwap = computeSessionVwap(candles, symbol, barTimeMs);
    const rangeBars = candles.slice(-48);
    const rangeMid =
      rangeBars.length > 0
        ? Number((((Math.max(...rangeBars.map(b => b.high)) + Math.min(...rangeBars.map(b => b.low))) / 2)).toFixed(2))
        : null;
    const ctTargetsRaw: Array<{ price: number; tag: string }> = [];
    if (vp && Number.isFinite(vp.poc)) ctTargetsRaw.push({ price: vp.poc, tag: "[POC]" });
    if (vwap !== null && Number.isFinite(vwap)) ctTargetsRaw.push({ price: vwap, tag: "[VWAP]" });
    if (rangeMid !== null && Number.isFinite(rangeMid)) ctTargetsRaw.push({ price: rangeMid, tag: "[Середина диапазона]" });

    const validCtTargets = ctTargetsRaw
      .filter(t =>
        isCtLong
          ? t.price >= roundedEntryMid + Math.max(0.5 * atr, 0.8 * finalRiskR)
          : t.price <= roundedEntryMid - Math.max(0.5 * atr, 0.8 * finalRiskR)
      )
      .sort((a, b) => (isCtLong ? a.price - b.price : b.price - a.price));

    let tp1Price: number;
    let tp1Tag: string;
    let noRealTarget = false;
    if (validCtTargets.length > 0) {
      tp1Price = Number(validCtTargets[0].price.toFixed(2));
      tp1Tag = validCtTargets[0].tag;
    } else {
      noRealTarget = true;
      if (requireRealTp1) {
        return {
          candidate: null,
          rejectReason: "CT NO_REAL_TARGET: ни один из POC/VWAP/середины диапазона не лежит в сторону разворота",
          checklist
        };
      }
      tp1Price = Number((isCtLong ? roundedEntryMid + 1.5 * finalRiskR : roundedEntryMid - 1.5 * finalRiskR).toFixed(2));
      tp1Tag = "[1.5R]";
    }

    const tp1Target: ConfluenceTarget = {
      price: tp1Price,
      tag: tp1Tag,
      r: Number((Math.abs(tp1Price - roundedEntryMid) / finalRiskR).toFixed(2)),
      isHit: false
    };

    const reject81 = validateCreationGeometry81(ctDir, roundedEntryZone, roundedEntryMid, roundedSl, tp1Target.price);
    if (reject81) {
      return {
        candidate: null,
        rejectReason: reject81,
        checklist
      };
    }

    // Score для CT не включает бонус за E_ADR_EXHAUST (правило B2)
    const nonInfoMet = [featA, featB, featC, featD].filter(Boolean).length;
    const ctScore = Math.min(0.85, Math.round((0.36 + nonInfoMet * 0.11 + (featF ? 0.08 : 0)) * 100) / 100);
    const matchedReasons = checklist.features.filter(f => f.met).map(f => `CT: ${f.label}`);
    matchedReasons.unshift("Контртренд (экспериментально, это не рекомендация)");

    const ctActiveLayers = allLayers.filter(l => l.active && l.bias === ctDir);
    return {
      candidate: {
        tier: "CT",
        direction: ctDir,
        score: ctScore,
        scoreLong,
        scoreShort,
        scoreNet,
        activeLayers: ctActiveLayers,
        allLayers,
        entryZone: roundedEntryZone,
        entryMid: roundedEntryMid,
        sl: roundedSl,
        riskR: finalRiskR,
        riskAtrRatio: roundedRiskRatio,
        tp1: tp1Target,
        tp2: null,
        tp3: null,
        planB: {
          type: "B-SWEEP",
          entry: roundedSl,
          sl: Number((isCtLong ? roundedSl + finalRiskR : roundedSl - finalRiskR).toFixed(2)),
          tp1: Number((isCtLong ? roundedSl - 1.5 * finalRiskR : roundedSl + 1.5 * finalRiskR).toFixed(2)),
          condition: `Отмена CT при закрытии за ${roundedSl.toFixed(2)}`,
          isActive: false,
          isTriggered: false
        },
        noRealTarget,
        reasons: matchedReasons,
        ctChecklist: checklist
      },
      rejectReason: "",
      checklist
    };
  };

  const buildCandidateFromClosedBars = (): {
    candidate: BuiltCandidate | null;
    rejectReason: string;
    allLayers: ConfluenceLayer[];
    scoreLong: number;
    scoreShort: number;
    scoreNet: number;
    ctChecklist?: CountertrendChecklist;
  } => {
    const allLayers = sixLayers(candles, usableGex, schedule, adrPct, vp, pools, symbol, atr);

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

    // 1. Всегда сначала проверяем Уровень A (или явный thresholdOverrides)
    const resA = buildStandardTierCandidate(
      "A",
      resolvedThresholds,
      allLayers,
      longWeight,
      shortWeight,
      longLayers,
      shortLayers,
      l6Bonus,
      scoreLong,
      scoreShort,
      scoreNet
    );
    if (resA.candidate) {
      return {
        candidate: resA.candidate,
        rejectReason: "",
        allLayers,
        scoreLong,
        scoreShort,
        scoreNet
      };
    }

    // 2. Уровень B (Наблюдение), если не переопределены пороги вручную и профиль balanced/wide
    let resBReject = "";
    if (!thresholdOverrides && (tierProfile === "balanced" || tierProfile === "wide")) {
      const resB = buildStandardTierCandidate(
        "B",
        SIGNAL_TIER_THRESHOLDS.B,
        allLayers,
        longWeight,
        shortWeight,
        longLayers,
        shortLayers,
        l6Bonus,
        scoreLong,
        scoreShort,
        scoreNet
      );
      if (resB.candidate) {
        return {
          candidate: resB.candidate,
          rejectReason: "",
          allLayers,
          scoreLong,
          scoreShort,
          scoreNet
        };
      }
      resBReject = resB.rejectReason;
    }

    // 3. Независимый контртренд CT (только в широком профиле "wide")
    let ctChecklistOut: CountertrendChecklist | undefined;
    if (!thresholdOverrides && tierProfile === "wide") {
      const resCt = evaluateCountertrendCandidate(allLayers, scoreLong, scoreShort, scoreNet);
      ctChecklistOut = resCt.checklist;
      if (resCt.candidate) {
        return {
          candidate: resCt.candidate,
          rejectReason: "",
          allLayers,
          scoreLong,
          scoreShort,
          scoreNet,
          ctChecklist: resCt.checklist
        };
      }
    }

    return {
      candidate: null,
      rejectReason: resBReject || resA.rejectReason,
      allLayers,
      scoreLong,
      scoreShort,
      scoreNet,
      ctChecklist: ctChecklistOut
    };
  };

  // Вспомогательная сборка ConfluenceSetupResult строго из замороженной SetupRecord
  const formatResultFromRecord = (
    rec: SetupRecord,
    status: ConfluenceStatus,
    stage: "ST0" | "ST1" | "TP1" | "TP2" | "TRAIL" | "EXPIRED" | "STOP",
    barsSinceEntry: number,
    tp1Hit: boolean,
    tp2Hit: boolean,
    planB: ConfluencePlanB,
    sweptReclaimDetected: boolean,
    missedRetestDetected: boolean,
    flipAdjusted: boolean
  ): ConfluenceSetupResult => {
    const showPreviousGeom =
      rec.previousGeometry &&
      rec.previousGeometryUntilBarTime !== undefined &&
      barTimeMs < rec.previousGeometryUntilBarTime
        ? rec.previousGeometry
        : undefined;

    const livePriceStatus = computeLivePriceStatus(
      {
        direction: rec.direction,
        entryZone: rec.entryZone,
        entryMid: rec.entryMid,
        sl: rec.sl,
        tp1: rec.tp1,
        tp2: rec.tp2,
        status
      },
      curPrice
    );

    return {
      symbol: rec.symbol,
      timeframe: rec.timeframe,
      timestamp,
      setupBarTime: rec.createdBarTime,
      status,
      direction: rec.direction,
      score: rec.score,
      scoreLong: rec.scoreLong,
      scoreShort: rec.scoreShort,
      scoreNet: rec.scoreNet,
      activeLayers: rec.activeLayers,
      allLayers: rec.allLayers,
      entryZone: [rec.entryZone[0], rec.entryZone[1]],
      entryMid: rec.entryMid,
      sl: rec.sl,
      managedSl: rec.managedSl,
      riskR: rec.riskR,
      riskAtrRatio: rec.riskAtrRatio,
      atr: rec.atrAtCreation,
      tp1: { ...rec.tp1, isHit: tp1Hit },
      tp2: rec.tp2 ? { ...rec.tp2, isHit: tp2Hit } : null,
      tp3: rec.tp3 ? { ...rec.tp3 } : null,
      planB,
      gates: {
        newsBlock,
        newsUnknown,
        newsDetails,
        adrCap: rec.isScalpMode,
        regimeAllow
      },
      isScalpMode: rec.isScalpMode,
      stateProgression: {
        stage,
        barsSinceEntry,
        sweptReclaimDetected,
        missedRetestDetected,
        flipAdjusted
      },
      setupRecord: {
        ...rec,
        status,
        tp1: { ...rec.tp1, isHit: tp1Hit },
        tp2: rec.tp2 ? { ...rec.tp2, isHit: tp2Hit } : null,
        gates: {
          newsBlock,
          newsUnknown,
          newsDetails,
          adrCap: rec.isScalpMode,
          regimeAllow
        },
        previousGeometry: showPreviousGeom
      },
      setupId: rec.id,
      tier: rec.tier,
      reasons: rec.reasons,
      noRealTarget: rec.tp1.tag === "[1.5R]",
      rebuildReason: rec.rebuildReason,
      rebuildReasonCode: rec.rebuildReasonCode,
      supersedes: rec.supersedes,
      previousGeometry: showPreviousGeom,
      livePriceStatus,
      ctChecklist: rec.ctChecklist
    };
  };

  // Шаг 2: Поиск существующей замороженной записи SetupRecord ДО проверки новостного блока
  if (!skipSetupPersistence) {
    pruneSetupRecordStore(timestamp);
    let existing = getSetupRecord(storeKey);

    if (existing) {
      // Если терминальный исход (SL/TP2/EXPIRED) был зафиксирован на предыдущем баре -> очищаем для поиска нового сетапа (с сохранением PendingRebuildMeta)
      if (existing.terminalAtBarTime !== undefined && barTimeMs > existing.terminalAtBarTime) {
        if (!getPendingRebuildMeta(storeKey)) {
          const reasonCode: SetupRebuildReasonCode =
            existing.status === "STOPPED_OUT"
              ? "SL_HIT_OR_STRUCTURE_BREAK"
              : existing.status === "TP2_HIT"
              ? "TP2_REACHED"
              : "EXPIRED_BARS_OR_SESSION";
          setPendingRebuildMeta(storeKey, {
            supersedesId: existing.id,
            reasonCode,
            reason: getRebuildReasonLabel(reasonCode),
            previousGeometry: snapshotSetupGeometry(existing),
            previousGeometryUntilBarTime: barTimeMs + tfStepMs,
            createdAtBarTime: barTimeMs
          });
        }
        deleteSetupRecord(storeKey, true);
        existing = undefined;
      } else if (barTimeMs >= existing.createdBarTime) {
        // Если перешли на новый закрытый бар, сбрасываем одноразовый шлейф previousGeometry
        if (existing.previousGeometryUntilBarTime !== undefined && barTimeMs >= existing.previousGeometryUntilBarTime) {
          existing.previousGeometry = undefined;
          existing.previousGeometryUntilBarTime = undefined;
        }

        const isLongEx = existing.direction === "LONG";
        const [exLo, exHi] = existing.entryZone;
        const barsAfterSetup = candles.filter(c => toMs(c.time) > existing!.createdBarTime);

        let entryTouched = false;
        let entryBarIdx = -1;
        let barsSinceEntry = 0;
        let tp1Touched = false;
        let tp2Touched = false;
        let slTouched = false;
        let sweptReclaimDetected = false;
        let missedRetestDetected = false;
        let sessionExpiredNoEntry = false;

        const createdDayKey = getTradingDayKey(existing.createdBarTime, symbol);

        for (let i = 0; i < barsAfterSetup.length; i++) {
          const bar = barsAfterSetup[i];
          const barTsMs = toMs(bar.time);
          const touchedThisBar = !entryTouched && bar.low <= exHi && bar.high >= exLo;

          if (!entryTouched) {
            if (touchedThisBar) {
              entryTouched = true;
              entryBarIdx = i;
              barsSinceEntry = barsAfterSetup.length - 1 - i;
            } else {
              // B-MISS: цена ушла к TP1 без касания зоны входа
              if ((isLongEx && bar.high >= existing.tp1.price) || (!isLongEx && bar.low <= existing.tp1.price)) {
                missedRetestDetected = true;
                break;
              }
              // Смена торгового дня до входа (17:00 NY закрытие дня) -> истечение срока
              if (getTradingDayKey(barTsMs, symbol) !== createdDayKey) {
                sessionExpiredNoEntry = true;
                break;
              }
              if (i + 1 >= lifecycle.expiryBars) {
                break;
              }
              continue;
            }
          }

          // После входа проверяем исход хронологически по замороженному SL/TP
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
            // Тень за SL с возвратом в том же баре (и без одновременного TP1) -> B-SWEEP
            if (!tp1Touched && !rawBarHitTp1 && barsFromEnd <= 2 && (isLongEx ? bar.close > existing.sl : bar.close < existing.sl)) {
              sweptReclaimDetected = true;
            } else {
              slTouched = true;
              break;
            }
          } else if (isLongEx ? bar.close <= existing.sl : bar.close >= existing.sl) {
            // Явный пробой и закрытие бара за SL (структурный слом)
            slTouched = true;
            break;
          } else {
            if (outcome.hitTp1) tp1Touched = true;
            if (outcome.hitTp2) {
              tp2Touched = true;
              break;
            }
            // Если TP2 отсутствует (скальп или нет реального уровня), TP1 закрывает цикл жизни
            if (!existing.tp2 && tp1Touched) {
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
        let terminalReasonCode: SetupRebuildReasonCode | null = null;

        const reachedTp2OrOnlyTp1 = tp2Touched || (!existing.tp2 && tp1Touched && !slTouched);

        if (missedRetestDetected && !entryTouched) {
          status = "EXPIRED";
          stage = "EXPIRED";
          planB.type = "B-MISS";
          planB.condition = `B-MISS: Цена достигла TP1 (${existing.tp1.price.toFixed(2)}) без входа. Ждём ретест ${existing.entryMid.toFixed(2)}`;
          planB.isActive = true;
          terminalReasonCode = "EXPIRED_BARS_OR_SESSION";
        } else if (!entryTouched && (sessionExpiredNoEntry || barsAfterSetup.length >= lifecycle.expiryBars)) {
          status = "EXPIRED";
          stage = "EXPIRED";
          terminalReasonCode = "EXPIRED_BARS_OR_SESSION";
        } else if (slTouched) {
          status = "STOPPED_OUT";
          stage = "STOP";
          planB.isActive = true;
          planB.isTriggered = true;
          terminalReasonCode = "SL_HIT_OR_STRUCTURE_BREAK";
        } else if (sweptReclaimDetected) {
          status = "ST1_ACTIVE";
          stage = "ST1";
          planB.type = "B-SWEEP";
          planB.condition = `B-SWEEP: Свип SL (${existing.sl.toFixed(2)}) с быстрым возвратом! Активирована зеркальная лестница.`;
          planB.isActive = true;
          planB.isTriggered = true;
        } else if (entryTouched) {
          if (reachedTp2OrOnlyTp1) {
            status = "TP2_HIT";
            stage = "TP2";
            terminalReasonCode = "TP2_REACHED";
          } else if (tp1Touched) {
            status = "TP1_HIT";
            stage = "TP1";
          } else {
            status = "ST1_ACTIVE";
            stage = "ST1";
          }
        }

        // Единственное допустимое изменение чисел: перенос managedSl в безубыток + 0.15R после TP1
        const managedSl =
          tp1Touched && !slTouched
            ? Number(
                (isLongEx
                  ? existing.entryMid + 0.15 * existing.riskR
                  : existing.entryMid - 0.15 * existing.riskR
                ).toFixed(2)
              )
            : existing.sl;

        // Проверка причин перестройки 4, 5, 6 ТОЛЬКО при появлении нового закрытого бара и вне новостного окна
        const isNewClosedBar = barTimeMs > (existing.lastEvaluatedBarTime ?? existing.createdBarTime);
        let activeRebuildCode: SetupRebuildReasonCode | null = null;
        let activeRebuildDetail: string | undefined;

        if (!terminalReasonCode && isNewClosedBar && !newsBlock) {
          const atrRatioShift =
            existing.atrAtCreation > 0
              ? Math.abs(atr - existing.atrAtCreation) / existing.atrAtCreation
              : 0;
          const isAtrRegimeShifted = atrRatioShift > lifecycle.atrShiftRatio;

          const curDayKey = getTradingDayKey(barTimeMs, symbol);
          const dayChanged = curDayKey !== createdDayKey;
          const pdhShift =
            prevDayHl.pdh !== null && existing.pdhAtCreation != null
              ? Math.abs(prevDayHl.pdh - existing.pdhAtCreation)
              : 0;
          const pdlShift =
            prevDayHl.pdl !== null && existing.pdlAtCreation != null
              ? Math.abs(prevDayHl.pdl - existing.pdlAtCreation)
              : 0;
          const pdhPdlShifted = dayChanged && Math.max(pdhShift, pdlShift) >= lifecycle.hysteresisAtr * existing.atrAtCreation;

          const evalRes = buildCandidateFromClosedBars();
          const cand = evalRes.candidate;

          // Причина 4: противоположный сетап того же или более высокого уровня (2 закрытых бара подряд, score выше на +0.10)
          if (
            cand &&
            cand.direction !== existing.direction &&
            getTierRank(cand.tier) >= getTierRank(existing.tier) &&
            cand.score >= existing.score + lifecycle.oppositeScoreDelta
          ) {
            const nextStreak =
              existing.oppositeCandidateDir === cand.direction &&
              existing.oppositeLastBarTime !== barTimeMs
                ? (existing.oppositeConfirmStreak ?? 0) + 1
                : existing.oppositeLastBarTime === barTimeMs
                ? (existing.oppositeConfirmStreak ?? 1)
                : 1;
            existing.oppositeCandidateDir = cand.direction;
            existing.oppositeConfirmStreak = nextStreak;
            existing.oppositeLastBarTime = barTimeMs;

            if (nextStreak >= lifecycle.oppositeConfirmBars) {
              activeRebuildCode = "OPPOSITE_HIGHER_TIER";
              activeRebuildDetail = `${cand.tier} ${cand.direction} (S=${cand.score.toFixed(2)})`;
            }
          } else if (isNewClosedBar) {
            existing.oppositeCandidateDir = undefined;
            existing.oppositeConfirmStreak = 0;
            existing.oppositeLastBarTime = barTimeMs;
          }

          // Причина 6: резкое изменение ATR (> 40%) + гистерезис >= 0.3 ATR
          if (
            !activeRebuildCode &&
            isAtrRegimeShifted &&
            cand &&
            exceedsGeometryHysteresis(existing, cand, existing.atrAtCreation, lifecycle.hysteresisAtr)
          ) {
            activeRebuildCode = "ATR_REGIME_SHIFT";
            activeRebuildDetail = `ATR ${existing.atrAtCreation.toFixed(2)}→${atr.toFixed(2)}`;
          }

          // Причина 5: новый торговый день со сдвигом PDH/PDL >= 0.3 ATR + гистерезис >= 0.3 ATR
          if (
            !activeRebuildCode &&
            pdhPdlShifted &&
            cand &&
            exceedsGeometryHysteresis(existing, cand, existing.atrAtCreation, lifecycle.hysteresisAtr)
          ) {
            activeRebuildCode = "NEW_TRADING_DAY_LEVELS";
            activeRebuildDetail = `${curDayKey}`;
          }
        }

        if (activeRebuildCode) {
          // Сохраняем метаданные перестройки и удаляем старую запись, чтобы создать новую ниже
          setPendingRebuildMeta(storeKey, {
            supersedesId: existing.id,
            reasonCode: activeRebuildCode,
            reason: getRebuildReasonLabel(activeRebuildCode, activeRebuildDetail),
            previousGeometry: snapshotSetupGeometry(existing),
            previousGeometryUntilBarTime: barTimeMs + tfStepMs,
            createdAtBarTime: barTimeMs
          });
          deleteSetupRecord(storeKey, true);
          existing = undefined;
        } else {
          existing.status = status;
          existing.managedSl = managedSl;
          existing.planB = planB;
          existing.lastEvaluatedBarTime = Math.max(existing.lastEvaluatedBarTime ?? existing.createdBarTime, barTimeMs);
          existing.updatedAt = timestamp;
          if (terminalReasonCode) {
            existing.terminalAtBarTime = barTimeMs;
            setPendingRebuildMeta(storeKey, {
              supersedesId: existing.id,
              reasonCode: terminalReasonCode,
              reason: getRebuildReasonLabel(terminalReasonCode),
              previousGeometry: snapshotSetupGeometry(existing),
              previousGeometryUntilBarTime: barTimeMs + tfStepMs,
              createdAtBarTime: barTimeMs
            });
          }
          setSetupRecord(storeKey, existing);

          return formatResultFromRecord(
            existing,
            status,
            stage,
            barsSinceEntry,
            tp1Touched,
            tp2Touched,
            planB,
            sweptReclaimDetected,
            missedRetestDetected,
            false
          );
        }
      }
    }
  }

  // Шаг 3: Новых сетапов во время новостного окна не создаём (A5)
  if (newsBlock) {
    return makeNoTrade(`Блокировка новостным окном (${newsDetails})`, {
      newsBlock: true,
      newsUnknown,
      newsDetails
    });
  }

  // Шаг 4: Попытка создания нового замороженного SetupRecord на закрытии текущего бара
  const evaluated = buildCandidateFromClosedBars();
  if (!evaluated.candidate) {
    return makeNoTrade(
      evaluated.rejectReason,
      { newsBlock, newsUnknown, newsDetails, adrCap, regimeAllow },
      evaluated.allLayers,
      {
        scoreLong: evaluated.scoreLong,
        scoreShort: evaluated.scoreShort,
        scoreNet: evaluated.scoreNet,
        ctChecklist: evaluated.ctChecklist
      }
    );
  }

  const cand = evaluated.candidate;
  const pendingRebuild = !skipSetupPersistence ? getPendingRebuildMeta(storeKey) : undefined;
  const shouldExposePrevious = pendingRebuild ? pendingRebuild.previousGeometry : undefined;

  const newRecord: SetupRecord = {
    id: buildSetupId(symbol, timeframe, cand.tier, cand.direction, barTimeMs),
    symbol,
    timeframe,
    tier: cand.tier,
    direction: cand.direction,
    entryZone: cand.entryZone,
    entryMid: cand.entryMid,
    sl: cand.sl,
    managedSl: cand.sl,
    tp1: cand.tp1,
    tp2: cand.tp2,
    tp3: cand.tp3,
    riskR: cand.riskR,
    riskAtrRatio: cand.riskAtrRatio,
    atrAtCreation: Number(atr.toFixed(2)),
    createdBarTime: barTimeMs,
    validUntilBarTime: barTimeMs + lifecycle.expiryBars * tfStepMs,
    reasons: cand.reasons,
    status: "ST0_PENDING",
    score: cand.score,
    scoreLong: cand.scoreLong,
    scoreShort: cand.scoreShort,
    scoreNet: cand.scoreNet,
    activeLayers: cand.activeLayers,
    allLayers: cand.allLayers,
    planB: cand.planB,
    isScalpMode: adrCap,
    gates: {
      newsBlock,
      newsUnknown,
      newsDetails,
      adrCap,
      regimeAllow
    },
    pdhAtCreation: prevDayHl.pdh,
    pdlAtCreation: prevDayHl.pdl,
    lastEvaluatedBarTime: barTimeMs,
    rebuildReasonCode: pendingRebuild?.reasonCode,
    rebuildReason: pendingRebuild?.reason,
    supersedes: pendingRebuild?.supersedesId,
    previousGeometry: shouldExposePrevious,
    previousGeometryUntilBarTime: pendingRebuild ? barTimeMs + tfStepMs : undefined,
    tierProfile,
    ctChecklist: cand.ctChecklist ?? evaluated.ctChecklist,
    updatedAt: timestamp
  };

  if (!skipSetupPersistence && barTimeMs > 0) {
    clearPendingRebuildMeta(storeKey);
    setSetupRecord(storeKey, newRecord);
  }

  return formatResultFromRecord(
    newRecord,
    "ST0_PENDING",
    "ST0",
    0,
    false,
    false,
    cand.planB,
    false,
    false,
    false
  );
}
