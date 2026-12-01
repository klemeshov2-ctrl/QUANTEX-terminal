/**
 * unifiedForecastEngine.ts
 * UFE v1 (Unified Forecast Engine)
 * Единый квантовый движок прогнозных линий терминала QUANTEX.
 * 
 * Объединяет:
 * 1. 7 слоёв консенсуса с динамическими весами:
 *    - L1 GEX (0.18)
 *    - L2 Volume Profile (0.18)
 *    - L3 Liquidity Pools (0.16)
 *    - L4 Order Flow / CVD (0.14)
 *    - L5 Smart Money Concepts / Structure (0.14)
 *    - L6 Session Timing & ADR (0.10)
 *    - L7 Legacy Wave / Pine Engine (0.10)
 *    Сумма весов = 1.00
 * 
 * 2. Правила арбитража и голосования:
 *    (а) Согласие моделей -> основной сетап по правилам CLL
 *    (б) Расхождение + CLL score >= 0.80 + L1 GEX подтверждает -> CLL доминирует
 *    (в) Расхождение + CLL score [0.70, 0.80) -> статус BLOCKED (конфликт моделей) с сохранением лестницы и триггером разблокировки
 *    (г) Расхождение + GEX миграция в сторону Wave -> арбитр выбирает Wave
 *    (д) <50 свечей / нет prop context -> DEGRADED (только Legacy wave)
 * 
 * 3. Система допусков (Permission-Based Ladder):
 *    TRADEABLE | CONDITIONAL | BLOCKED | SCALP | DEGRADED | IN_POSITION | EXPIRED
 * 
 * 4. Инварианты направления:
 *    LONG:  sl < entryMid < tp1 < tp2 < tp3
 *    SHORT: sl > entryMid > tp1 > tp2 > tp3
 *    Если нарушен: лестница блокируется (BLOCKED)
 * 
 * 5. Управляемый стоп (managedSl):
 *    ST0/ST1: sl (начальный)
 *    TP1_HIT: BE + 0.15R
 *    TP2_HIT / TRAIL: трейлинг за структурой
 */

import {
  computeConfluenceSetup,
  CONFLUENCE_THRESHOLDS,
  MAX_ENTRY_DIST_ATR,
  ConfluenceSetupResult,
  ConfluenceTarget,
  ConfluencePlanB,
  CandleLike,
  computeVolumeProfile,
  detectLiquidityPools,
  VolumeProfileResult,
  LiquidityPoolItem,
  EconomicCalendarEvent,
  GexQuality,
  resolveGexQuality
} from "./confluenceEngine";
import { getSessionSchedule, SessionSchedule, toMs } from "./marketSessions";
import { atrWilder, RISK_LIMITS } from "./indicators";
import { computeIndependentTrendFilter, MARKET_STRUCTURE_CONFIG } from "./marketStructure";
import type { EmpiricalTouchTable } from "./forecastChartMath";

export type { EconomicCalendarEvent, GexQuality };

export type UnifiedPermissionState =
  | "TRADEABLE"
  | "CONDITIONAL"
  | "BLOCKED"
  | "SCALP"
  | "DEGRADED"
  | "IN_POSITION"
  | "EXPIRED";

export type UnifiedLayerId = "L1" | "L2" | "L3" | "L4" | "L5" | "L6" | "L7";

export interface UnifiedLayer {
  id: UnifiedLayerId;
  name: string;
  bias: "LONG" | "SHORT" | "NEUTRAL";
  zone: [number, number];
  weight: number;
  tag: string;
  active: boolean;
  rationale: string;
}

export interface UnifiedPermissionReason {
  code: string;
  text: string;
  unblockTrigger?: string;
}

export interface UnifiedPermission {
  state: UnifiedPermissionState;
  reasons: string[];
  reasonsDetailed?: UnifiedPermissionReason[];
  primaryReason: string;
  unblockTrigger: string;
  score: number;
  scoreLong?: number;
  scoreShort?: number;
  scoreNet?: number;
  activeLayers: UnifiedLayer[];
  allLayers: UnifiedLayer[];
  arbiterNote: string;
}

export interface PoolChip {
  id: string;
  type: string;
  price: number;
  volume: number;
  distancePts: number;
  label: string;
}

export interface UnifiedForecastResult {
  symbol: string;
  timeframe: string;
  timestamp: number;
  direction: "LONG" | "SHORT" | "NONE";
  scoreLong?: number;
  scoreShort?: number;
  scoreNet?: number;
  entryZone: [number, number];
  entryMid: number;
  sl: number;
  managedSl: number;
  riskR: number;
  riskAtrRatio: number;
  atr: number;
  tp1: ConfluenceTarget;
  tp2: ConfluenceTarget | null;
  tp3: ConfluenceTarget | null;
  planB: ConfluencePlanB | null;
  permission: UnifiedPermission;
  stateProgression: {
    stage: "ST0" | "ST1" | "TP1" | "TP2" | "TRAIL" | "EXPIRED" | "STOP";
    barsSinceEntry: number;
  };
  isScalpMode: boolean;
  cllSetup: ConfluenceSetupResult | null;
  legacyWave: {
    direction: "LONG" | "SHORT" | "NONE";
    entry: number;
    sl: number;
    tp1: number;
    tp2: number;
    confidence?: number;
  } | null;
  poolsChips: PoolChip[];
  vp?: VolumeProfileResult | null;
  adr?: {
    available: boolean;
    adr14: number | null;
    todayRange: number;
    usedPct: number | null;
  } | null;
  scheduleLabel?: string;
  stateHistoryLast5?: Array<{ state: UnifiedPermissionState; timestamp: number }>;
  nextSetup?: UnifiedForecastResult | null;
  invariantValid: boolean;
  dualPlan?: DualPlanResult | null;
  gexQuality?: GexQuality;
  gates?: {
    newsUnknown?: boolean;
    newsBlock?: boolean;
  };
  empiricalTouchTable?: EmpiricalTouchTable | null;
  atrToSigma?: number;
}

export interface UnifiedForecastParams {
  candles: CandleLike[];
  gexReport?: any;
  schedule?: SessionSchedule;
  adrPct?: number;
  adr?: {
    available: boolean;
    adr14: number | null;
    todayRange: number;
    usedPct: number | null;
  } | null;
  symbol?: string;
  timeframe?: string;
  currentPrice?: number;
  tickSize?: number;
  legacyWave?: {
    direction: "LONG" | "SHORT" | "NONE";
    entry: number;
    sl: number;
    tp1: number;
    tp2: number;
    confidence?: number;
    status?: string;
  } | null;
  dynamicWeights?: Partial<Record<UnifiedLayerId, number>>;
  now?: number;
  economicEvents?: EconomicCalendarEvent[] | null;
  stateProgressionOverride?: {
    stage: "ST0" | "ST1" | "TP1" | "TP2" | "TRAIL" | "EXPIRED" | "STOP";
    barsSinceEntry: number;
  };
  skipStateTracking?: boolean;
  /** true если последняя свеча закрыта (по умолчанию true); false — исключить формирующуюся свечу */
  lastBarClosed?: boolean;
  /** Изоляция ключей анти-фликера и истории между сессиями/тестами */
  cacheScope?: string;
  /** Переопределение порогов консенсуса (для walk-forward исследований) */
  thresholds?: {
    minLayers?: number;
    minNet?: number;
    minScore?: number;
  };
  /** Максимальное допустимое расстояние от close до entryMid в долях ATR */
  maxEntryDistAtr?: number;
  /** Минимальный риск в долях ATR (для walk-forward сетки по minAtr) */
  minRiskAtr?: number;
  /** Предвычисленный ATR (для ускорения walk-forward без изменения результата) */
  precomputedAtr?: number;
}

// Дефолтные веса 7 слоёв UFE v1 (сумма = 1.00)
export const DEFAULT_UFE_WEIGHTS: Record<UnifiedLayerId, number> = {
  L1: 0.18, // GEX опционы
  L2: 0.18, // Volume Profile 70% VA
  L3: 0.16, // Liquidity Pools (EQH/EQL/PDH/PDL)
  L4: 0.14, // Order Flow / CVD / Absorption
  L5: 0.14, // SMC структура & свипы
  L6: 0.10, // Session Timing & ADR
  L7: 0.10  // Legacy Wave (Pine Engine)
};

export function normalizeUfeWeights(
  partial?: Partial<Record<UnifiedLayerId, number>> | null
): Record<UnifiedLayerId, number> {
  const merged: Record<UnifiedLayerId, number> = { ...DEFAULT_UFE_WEIGHTS };
  if (partial && typeof partial === "object") {
    for (const k of Object.keys(DEFAULT_UFE_WEIGHTS) as UnifiedLayerId[]) {
      const v = partial[k];
      if (typeof v === "number" && Number.isFinite(v) && v >= 0) {
        merged[k] = v;
      }
    }
  }
  const sum = Object.values(merged).reduce((s, v) => s + v, 0);
  if (!(sum > 0)) return { ...DEFAULT_UFE_WEIGHTS };
  const out = { ...merged };
  for (const k of Object.keys(out) as UnifiedLayerId[]) {
    out[k] = Number((merged[k] / sum).toFixed(6));
  }
  return out;
}

const CACHE_TTL_MS = 24 * 3600_000;
const CACHE_MAX_ENTRIES = 500;

// Хранилище истории состояний UFE
const stateHistoryMap = new Map<string, { items: Array<{ state: UnifiedPermissionState; timestamp: number }>; updatedAt: number }>();

function pruneMapByTtl<V extends { updatedAt?: number }>(map: Map<string, V>, now: number): void {
  for (const [k, v] of map.entries()) {
    if (typeof v.updatedAt === "number" && now - v.updatedAt > CACHE_TTL_MS) {
      map.delete(k);
    }
  }
  if (map.size > CACHE_MAX_ENTRIES) {
    const excess = map.size - CACHE_MAX_ENTRIES;
    let count = 0;
    for (const k of map.keys()) {
      map.delete(k);
      if (++count >= excess) break;
    }
  }
}

export function recordStateHistory(key: string, state: UnifiedPermissionState, now: number): Array<{ state: UnifiedPermissionState; timestamp: number }> {
  pruneMapByTtl(stateHistoryMap, now);
  const existing = stateHistoryMap.get(key);
  let hist = existing ? [...existing.items] : [];
  if (hist.length === 0 || hist[hist.length - 1].state !== state) {
    hist.push({ state, timestamp: now });
    if (hist.length > 5) hist = hist.slice(-5);
  }
  stateHistoryMap.set(key, { items: hist, updatedAt: now });
  return hist;
}

/**
 * Проверка инвариантов направления:
 * LONG:  sl < entryMid < tp1 < tp2 < tp3
 * SHORT: sl > entryMid > tp1 > tp2 > tp3
 */
export function validateLadderInvariant(
  direction: "LONG" | "SHORT" | "NONE",
  entryMid: number,
  sl: number,
  tp1?: number | null,
  tp2?: number | null,
  tp3?: number | null
): boolean {
  if (direction === "NONE") return true;

  if (direction === "LONG") {
    if (sl >= entryMid) return false;
    if (tp1 != null && tp1 <= entryMid) return false;
    if (tp2 != null && tp1 != null && tp2 <= tp1) return false;
    if (tp3 != null && tp2 != null && tp3 <= tp2) return false;
    if (tp3 != null && tp1 != null && tp2 == null && tp3 <= tp1) return false;
    return true;
  }

  if (direction === "SHORT") {
    if (sl <= entryMid) return false;
    if (tp1 != null && tp1 >= entryMid) return false;
    if (tp2 != null && tp1 != null && tp2 >= tp1) return false;
    if (tp3 != null && tp2 != null && tp3 >= tp2) return false;
    if (tp3 != null && tp1 != null && tp2 == null && tp3 >= tp1) return false;
    return true;
  }

  return true;
}

/**
 * Дедупликация пулов ликвидности для отображения в чипах:
 * Пулы ближе чем max(2 пункта, 0.02%) объединяются в один кластер.
 * Суммируется объем, взвешивается цена, тип берется от наибольшего объема.
 * Возвращается максимум 6 чипов, отсортированных по близости к текущей цене.
 */
export function deduplicatePoolsForChips(
  pools: Array<LiquidityPoolItem | { type: string; price: number; volume?: number; swept?: boolean }>,
  currentPrice: number
): PoolChip[] {
  if (!pools || pools.length === 0) return [];

  // Фильтруем только активные (несметенные) пулы
  const unswept = pools.filter(p => !p.swept && isFinite(p.price) && p.price > 0);
  if (unswept.length === 0) return [];

  const threshold = Math.max(2.0, currentPrice * 0.0002);

  // Сортируем по цене для кластеризации
  const sorted = [...unswept].sort((a, b) => a.price - b.price);

  interface Cluster {
    items: Array<{ type: string; price: number; volume: number }>;
  }

  const clusters: Cluster[] = [];
  let currentCluster: Cluster | null = null;

  for (const item of sorted) {
    const vol = (item as any).volume && (item as any).volume > 0 ? (item as any).volume : 100;
    if (!currentCluster) {
      currentCluster = { items: [{ type: item.type, price: item.price, volume: vol }] };
    } else {
      const avgPrice =
        currentCluster.items.reduce((s, it) => s + it.price * it.volume, 0) /
        currentCluster.items.reduce((s, it) => s + it.volume, 0);

      if (Math.abs(item.price - avgPrice) <= threshold) {
        currentCluster.items.push({ type: item.type, price: item.price, volume: vol });
      } else {
        clusters.push(currentCluster);
        currentCluster = { items: [{ type: item.type, price: item.price, volume: vol }] };
      }
    }
  }
  if (currentCluster) {
    clusters.push(currentCluster);
  }

  // Создаем чипы из кластеров
  const chips: PoolChip[] = clusters.map((cl, idx) => {
    const totalVol = cl.items.reduce((s, it) => s + it.volume, 0);
    const weightedPrice = cl.items.reduce((s, it) => s + it.price * it.volume, 0) / totalVol;

    // Доминирующий тип
    const typeVolMap = new Map<string, number>();
    for (const it of cl.items) {
      typeVolMap.set(it.type, (typeVolMap.get(it.type) || 0) + it.volume);
    }
    let dominantType = cl.items[0].type;
    let maxTypeVol = 0;
    for (const [t, v] of typeVolMap.entries()) {
      if (v > maxTypeVol) {
        maxTypeVol = v;
        dominantType = t;
      }
    }

    const dist = Math.abs(weightedPrice - currentPrice);
    const roundedPrice = Number(weightedPrice.toFixed(2));

    return {
      id: `chip_pool_${idx}_${roundedPrice}`,
      type: dominantType,
      price: roundedPrice,
      volume: Math.round(totalVol),
      distancePts: Number(dist.toFixed(2)),
      label: `${dominantType} ${roundedPrice}`
    };
  });

  // Сортировка по расстоянию до спота и ограничение до 4 штук
  chips.sort((a, b) => a.distancePts - b.distancePts);
  return chips.slice(0, 4);
}

// Хранилище состояния анти-фликера
interface AntiFlickerEntry {
  lastState: UnifiedPermissionState;
  candidateState: UnifiedPermissionState;
  candidateCount: number;
  lastTransitionTime: number;
  updatedAt: number;
}

const antiFlickerCache = new Map<string, AntiFlickerEntry>();

export function clearUfeAntiFlickerCache(): void {
  antiFlickerCache.clear();
  stateHistoryMap.clear();
}

/**
 * Анти-фликер фильтр переходов между TRADEABLE и BLOCKED
 */
function applyAntiFlicker(
  key: string,
  rawState: UnifiedPermissionState,
  now: number
): UnifiedPermissionState {
  pruneMapByTtl(antiFlickerCache, now);
  let entry = antiFlickerCache.get(key);
  if (!entry) {
    entry = {
      lastState: rawState,
      candidateState: rawState,
      candidateCount: 1,
      lastTransitionTime: now,
      updatedAt: now
    };
    antiFlickerCache.set(key, entry);
    return rawState;
  }

  entry.updatedAt = now;

  if (rawState === entry.lastState) {
    entry.candidateState = rawState;
    entry.candidateCount = 1;
    return entry.lastState;
  }

  const elapsedMs = now - entry.lastTransitionTime;
  if (rawState === entry.candidateState) {
    entry.candidateCount++;
  } else {
    entry.candidateState = rawState;
    entry.candidateCount = 1;
  }

  if (entry.candidateCount >= 3 || elapsedMs >= 120000) {
    entry.lastState = rawState;
    entry.lastTransitionTime = now;
    entry.candidateCount = 1;
    return rawState;
  }

  return entry.lastState;
}

/**
 * Главный метод UFE v1: computeUnifiedForecast
 */
export function computeUnifiedForecast(params: UnifiedForecastParams): UnifiedForecastResult {
  const rawCandles = params.candles || [];
  const candles =
    params.lastBarClosed === false && rawCandles.length > 1
      ? rawCandles.slice(0, -1)
      : rawCandles;
  const lastCandle = candles.length > 0 ? candles[candles.length - 1] : null;
  const lastRawCandle = rawCandles.length > 0 ? rawCandles[rawCandles.length - 1] : null;
  const lastClosedTimeMs = lastCandle && toMs(lastCandle.time) > 0 ? toMs(lastCandle.time) : 0;

  const resolvedNow = typeof params.now === "number"
    ? params.now
    : (lastClosedTimeMs > 0 ? lastClosedTimeMs : Date.now());

  const {
    gexReport,
    schedule = getSessionSchedule(new Date(resolvedNow)),
    adr = null,
    symbol = "XAUUSD",
    timeframe = "15m",
    currentPrice,
    tickSize = 0.01,
    legacyWave = null,
    dynamicWeights,
    economicEvents,
    stateProgressionOverride,
    skipStateTracking = false,
    cacheScope = "default",
    thresholds: thresholdOverrides,
    maxEntryDistAtr = MAX_ENTRY_DIST_ATR,
    minRiskAtr = RISK_LIMITS.minAtr,
    precomputedAtr
  } = params;
  const now = resolvedNow;

  const resolvedThresholds = {
    minLayers: thresholdOverrides?.minLayers ?? CONFLUENCE_THRESHOLDS.minLayers,
    minNet: thresholdOverrides?.minNet ?? CONFLUENCE_THRESHOLDS.minNet,
    minScore: thresholdOverrides?.minScore ?? CONFLUENCE_THRESHOLDS.minScore
  };

  const weights = normalizeUfeWeights(dynamicWeights);
  const spot = currentPrice ?? (lastRawCandle ? lastRawCandle.close : (lastCandle ? lastCandle.close : 0));

  // Проверка качества GEX: синтетический/устаревший/разреженный GEX не допускается к прогнозу
  const gexQuality: GexQuality = resolveGexQuality(gexReport);
  const usableGex = gexQuality === "live" ? gexReport : null;

  // Расчет ATR по Уайлдеру без выдуманных констант (при < 15 свечей -> NaN -> DEGRADED)
  const rawAtr =
    typeof precomputedAtr === "number" && Number.isFinite(precomputedAtr) && precomputedAtr > 0
      ? precomputedAtr
      : candles && candles.length >= 15
      ? atrWilder(candles, 14)
      : NaN;
  const hasValidAtr = Number.isFinite(rawAtr) && rawAtr > 0;
  const atr = hasValidAtr ? rawAtr : NaN;

  const anchorSuffix = lastClosedTimeMs > 0 ? `_${lastClosedTimeMs}` : "";
  const historyKey = `${cacheScope}::${symbol}_${timeframe}${anchorSuffix}`;
  const flickerKey = `${cacheScope}::${symbol}_${timeframe}`;

  // Вычисляем профиль объема (адаптивное окно для старших ТФ) и пулы для всех режимов по закрытым барам
  const vpLookback = timeframe === "1d" ? 40 : timeframe === "4h" ? 60 : timeframe === "1h" ? 100 : 200;
  const vp = candles && candles.length >= 20 ? computeVolumeProfile(candles, vpLookback) : null;
  const rawPoolsAll = candles && candles.length >= 20 ? detectLiquidityPools(candles, 0.0008, symbol) : [];
  const rawPools = rawPoolsAll.filter(p => (p.barsSinceFormed ?? 0) <= MARKET_STRUCTURE_CONFIG.maxAgeBars);
  const poolsChips = deduplicatePoolsForChips(rawPools, spot);

  // 1. ПРОВЕРКА РЕЖИМА DEGRADED (< 50 свечей или нет валидного ATR)
  if (!candles || candles.length < 50 || !hasValidAtr) {
    const hasWave = hasValidAtr && (legacyWave?.direction === "LONG" || legacyWave?.direction === "SHORT");
    if (!hasWave) {
      const degradedReason = !hasValidAtr
        ? "Недостаточно свечей для расчёта ATR(14) (< 15 свечей)"
        : "Недостаточно данных (< 50 свечей) и нет подтверждённого Wave";
      const degradedNoWavePerm: UnifiedPermission = {
        state: "DEGRADED",
        reasons: [degradedReason],
        primaryReason: !hasValidAtr ? "ATR недоступен (< 15 свечей)" : "Недостаточно свечей и нет Wave",
        unblockTrigger: !hasValidAtr
          ? "Накопление минимум 15 баров истории для расчёта ATR(14)"
          : "Накопление 50 баров истории или появление Wave-сетапа",
        score: 0,
        activeLayers: [],
        allLayers: [],
        arbiterNote: "DEGRADED: недостаточно данных (лестница не строится)"
      };
      const hist = recordStateHistory(historyKey, "DEGRADED", now);
      return {
        symbol,
        timeframe,
        timestamp: now,
        direction: "NONE",
        entryZone: [spot, spot],
        entryMid: spot,
        sl: spot,
        managedSl: spot,
        riskR: 0,
        riskAtrRatio: 0,
        atr,
        tp1: { price: 0, tag: "[NO_SETUP]", r: 0 },
        tp2: null,
        tp3: null,
        planB: null,
        permission: degradedNoWavePerm,
        stateProgression: stateProgressionOverride || { stage: "ST0", barsSinceEntry: 0 },
        isScalpMode: false,
        cllSetup: null,
        legacyWave: legacyWave || null,
        poolsChips,
        vp,
        adr: adr || { available: false, adr14: null, todayRange: 0, usedPct: null },
        scheduleLabel: schedule?.labelRu || "Regular",
        stateHistoryLast5: hist,
        nextSetup: null,
        invariantValid: true,
        gexQuality,
        gates: {
          newsUnknown: !Array.isArray(economicEvents),
          newsBlock: false
        }
      };
    }

    const legDir: "LONG" | "SHORT" = legacyWave!.direction as "LONG" | "SHORT";
    const entryMid = legacyWave?.entry && isFinite(legacyWave.entry) ? legacyWave.entry : spot;
    const entryZone: [number, number] = [entryMid - 0.2 * atr, entryMid + 0.2 * atr];
    const sl = legacyWave?.sl && isFinite(legacyWave.sl)
      ? legacyWave.sl
      : (legDir === "LONG" ? entryMid - 1.0 * atr : entryMid + 1.0 * atr);

    const tp1Price = legacyWave?.tp1 && isFinite(legacyWave.tp1)
      ? legacyWave.tp1
      : (legDir === "LONG" ? entryMid + 1.5 * atr : entryMid - 1.5 * atr);

    const tp2Price = legacyWave?.tp2 && isFinite(legacyWave.tp2)
      ? legacyWave.tp2
      : null;

    const tp3Price = null;

    const riskR = Math.max(0.1, Math.abs(entryMid - sl));

    const l7Layer: UnifiedLayer = {
      id: "L7",
      name: "Legacy Wave Engine",
      bias: legDir,
      zone: entryZone,
      weight: weights.L7,
      tag: "[Wave]",
      active: true,
      rationale: "Волновой анализ Pine Super Indicator (единственный активный слой)"
    };

    const degradedPerm: UnifiedPermission = {
      state: "DEGRADED",
      reasons: ["Недостаточно данных для микроструктуры (< 50 свечей)"],
      primaryReason: "Недостаточно свечей (< 50)",
      unblockTrigger: "Накопление 50 баров истории",
      score: weights.L7,
      activeLayers: [l7Layer],
      allLayers: [l7Layer],
      arbiterNote: "DEGRADED: только волновой анализ"
    };

    const invValid = validateLadderInvariant(legDir, entryMid, sl, tp1Price, tp2Price, tp3Price);
    const hist = recordStateHistory(historyKey, "DEGRADED", now);

    return {
      symbol,
      timeframe,
      timestamp: now,
      direction: legDir,
      entryZone,
      entryMid,
      sl,
      managedSl: sl,
      riskR,
      riskAtrRatio: riskR / atr,
      atr,
      tp1: { price: tp1Price, tag: stripDuplicateRFromTag("[Wave TP1]") || "[Wave TP1]", r: 1.5 },
      tp2: tp2Price !== null ? { price: tp2Price, tag: stripDuplicateRFromTag("[Wave TP2]") || "[Wave TP2]", r: Number((Math.abs(tp2Price - entryMid) / riskR).toFixed(2)) } : null,
      tp3: null,
      planB: null,
      permission: degradedPerm,
      stateProgression: stateProgressionOverride || { stage: "ST0", barsSinceEntry: 0 },
      isScalpMode: false,
      cllSetup: null,
      legacyWave,
      poolsChips,
      vp,
      adr: adr || { available: false, adr14: null, todayRange: 0, usedPct: null },
      scheduleLabel: schedule?.labelRu || "Regular",
      stateHistoryLast5: hist,
      nextSetup: null,
      invariantValid: invValid,
      gexQuality,
      gates: {
        newsUnknown: !Array.isArray(economicEvents),
        newsBlock: false
      }
    };
  }

  // 2. ВЫЧИСЛЕНИЕ CLL СЕТАПА (СЛОИ 1..6) — честный ADR без выдуманного 50%
  const isAdrAvailable = Boolean(adr?.available);
  const adrUsed = isAdrAvailable && adr!.usedPct != null ? Number(adr!.usedPct) : null;
  const effectiveAdrPct = isAdrAvailable && adrUsed !== null ? adrUsed : 0;

  const cllSetup = computeConfluenceSetup({
    candles,
    gexReport: usableGex,
    schedule,
    adrPct: effectiveAdrPct,
    symbol,
    timeframe,
    currentPrice: spot,
    tickSize,
    economicEvents,
    now,
    lastBarClosed: true,
    skipSetupPersistence: skipStateTracking,
    cacheScope,
    thresholds: resolvedThresholds,
    maxEntryDistAtr,
    minRiskAtr,
    precomputedAtr: atr,
    precomputedVp: vp,
    precomputedPools: rawPoolsAll
  });

  // Преобразуем слои CLL в UnifiedLayers с весами UFE (L6 — нейтральный модулятор)
  const cllLayers: UnifiedLayer[] = cllSetup.allLayers.map(l => ({
    id: l.id as UnifiedLayerId,
    name: l.name,
    bias: l.id === "L6" ? "NEUTRAL" : l.bias,
    zone: l.zone,
    weight: weights[l.id as UnifiedLayerId] || l.weight,
    tag: l.tag,
    active: l.active,
    rationale: l.rationale
  }));

  // 3. ДОБАВЛЕНИЕ СЛОЯ L7 (Legacy Wave)
  const legDir = legacyWave?.direction || "NONE";
  const cllDir = cllSetup.direction;
  const targetDir = cllDir !== "NONE" ? cllDir : legDir;

  const l7Active = legDir !== "NONE" && (targetDir === "NONE" || legDir === targetDir);
  const l7Zone: [number, number] = legacyWave?.entry
    ? [legacyWave.entry - 0.15 * atr, legacyWave.entry + 0.15 * atr]
    : [spot - 0.15 * atr, spot + 0.15 * atr];

  const l7Layer: UnifiedLayer = {
    id: "L7",
    name: "Legacy Wave Engine",
    bias: legDir === "LONG" || legDir === "SHORT" ? legDir : "NEUTRAL",
    zone: l7Zone,
    weight: weights.L7,
    tag: "[Wave]",
    active: l7Active,
    rationale: l7Active
      ? `Wave подтверждает направление ${legDir} (conf ${legacyWave?.confidence ?? 70}%)`
      : `Wave ${legDir === "NONE" ? "нейтрален" : `расходится (${legDir} vs ${targetDir})`}`
  };

  const allLayers = [...cllLayers, l7Layer];

  // Чистый перевес направленных слоёв L1..L5, L7; L6 — нейтральный модулятор уверенности
  let ufeLongW = 0;
  let ufeShortW = 0;
  const ufeLongLayers: UnifiedLayer[] = [];
  const ufeShortLayers: UnifiedLayer[] = [];
  let ufeL6Bonus = 0;

  for (const layer of allLayers) {
    if (!layer.active) continue;
    if (layer.id === "L6" || layer.bias === "NEUTRAL") {
      if (layer.id === "L6") ufeL6Bonus += layer.weight;
      continue;
    }
    if (layer.bias === "LONG") {
      ufeLongW += layer.weight;
      ufeLongLayers.push(layer);
    } else if (layer.bias === "SHORT") {
      ufeShortW += layer.weight;
      ufeShortLayers.push(layer);
    }
  }

  const scoreLong = Number(ufeLongW.toFixed(2));
  const scoreShort = Number(ufeShortW.toFixed(2));
  const scoreNet = Number(Math.abs(ufeLongW - ufeShortW).toFixed(2));

  // 4. ПРАВИЛА АРБИТРАЖА И ГОЛОСОВАНИЯ (без системного уклона в LONG)
  let decidedDirection: "LONG" | "SHORT" | "NONE" = cllDir;
  let arbiterNote = "Согласие моделей (CLL + Wave)";
  let isModelConflict = false;
  let modelConflictTrigger = "";

  const l1GexActive = cllLayers.find(l => l.id === "L1")?.active ?? false;

  if (cllDir !== "NONE" && legDir !== "NONE" && cllDir !== legDir) {
    if (cllSetup.score >= 0.80 && l1GexActive) {
      decidedDirection = cllDir;
      arbiterNote = "Арбитраж: CLL доминирует (расхождение с wave)";
    } else if (cllSetup.score >= 0.70 && cllSetup.score < 0.80) {
      decidedDirection = cllDir;
      isModelConflict = true;
      arbiterNote = `Конфликт моделей: CLL (${cllDir}) vs Wave (${legDir})`;
      modelConflictTrigger = cllDir === "LONG"
        ? `Пробой максимума ${cllSetup.entryZone[1].toFixed(2)} или свип ${cllSetup.entryZone[0].toFixed(2)}`
        : `Пробой минимума ${cllSetup.entryZone[0].toFixed(2)} или свип ${cllSetup.entryZone[1].toFixed(2)}`;
    } else {
      const gexRegime = usableGex?.regime || "";
      const isGexWaveShift =
        (legDir === "LONG" && (gexRegime.includes("BULL") || (usableGex?.callWall && spot > usableGex.callWall))) ||
        (legDir === "SHORT" && (gexRegime.includes("BEAR") || (usableGex?.putWall && spot < usableGex.putWall)));

      if (isGexWaveShift) {
        decidedDirection = legDir;
        arbiterNote = "Арбитраж: Выбрано направление Wave по миграции GEX";
      } else {
        decidedDirection = cllDir;
        arbiterNote = "Арбитраж: Оценка по доминирующему весу слоёв";
      }
    }
  } else if (cllDir === "NONE" && legDir !== "NONE") {
    decidedDirection = legDir;
    arbiterNote = "Арбитраж: Использовано направление Legacy Wave (CLL нейтрален)";
  } else if (cllDir !== "NONE") {
    decidedDirection = cllDir;
    arbiterNote = legDir === cllDir ? "Согласие моделей (CLL + Wave)" : "CLL активен";
  } else {
    decidedDirection = "NONE";
    arbiterNote = "Нейтральный рынок / паритет весов — направление не определено";
  }

  // Направленные слои выбранной стороны; totalScore учитывает чистый перевес + нейтральный модулятор L6
  const winningSideLayers =
    decidedDirection === "LONG"
      ? ufeLongLayers
      : decidedDirection === "SHORT"
      ? ufeShortLayers
      : [];
  const l6ModLayer = allLayers.find(l => l.id === "L6" && l.active);
  const activeLayers =
    decidedDirection !== "NONE" && l6ModLayer
      ? [...winningSideLayers, l6ModLayer]
      : winningSideLayers;

  const totalScore =
    decidedDirection === "NONE"
      ? 0
      : Math.min(1.0, Number((scoreNet + (scoreNet > 0 ? ufeL6Bonus : 0)).toFixed(2)));

  // Если направление не определено -> BLOCKED при newsBlock, иначе честный CONDITIONAL / NONE без вымышленной LONG-лестницы
  if (decidedDirection === "NONE") {
    const isScalpNeutral = Boolean(isAdrAvailable && adrUsed !== null && adrUsed >= 85);
    const isNewsBlockedNeutral = Boolean(cllSetup.gates.newsBlock);
    const rawNeutralState: UnifiedPermissionState = isNewsBlockedNeutral ? "BLOCKED" : "CONDITIONAL";
    const finalNeutralState = skipStateTracking
      ? rawNeutralState
      : applyAntiFlicker(flickerKey, rawNeutralState, now);
    const neutralHist = skipStateTracking
      ? (stateHistoryMap.get(historyKey)?.items || [])
      : recordStateHistory(historyKey, finalNeutralState, now);

    return {
      symbol,
      timeframe,
      timestamp: now,
      direction: "NONE",
      scoreLong,
      scoreShort,
      scoreNet,
      entryZone: [spot, spot],
      entryMid: Number(spot.toFixed(2)),
      sl: Number(spot.toFixed(2)),
      managedSl: Number(spot.toFixed(2)),
      riskR: 0,
      riskAtrRatio: 0,
      atr: Number(atr.toFixed(2)),
      tp1: { price: 0, tag: "[NO_SETUP]", r: 0 },
      tp2: null,
      tp3: null,
      planB: null,
      permission: {
        state: finalNeutralState,
        reasons: isNewsBlockedNeutral
          ? [cllSetup.gates.newsDetails || "Новостное макро-окно (высокая волатильность)"]
          : ["Паритет или недостаточный перевес слоёв — ожидание направления"],
        reasonsDetailed: isNewsBlockedNeutral
          ? [
              {
                code: "NEWS_WINDOW",
                text: cllSetup.gates.newsDetails || "Новостное макро-окно",
                unblockTrigger: "Истечение окна ±15 мин от выхода новости"
              }
            ]
          : [
              {
                code: "NEUTRAL_MARKET",
                text: "Нейтральный рынок / паритет LONG и SHORT",
                unblockTrigger: "Появление перевеса слоёв и импульсного BOS"
              }
            ],
        primaryReason: isNewsBlockedNeutral ? "Новостное окно" : "Нейтральный рынок (нет направления)",
        unblockTrigger: isNewsBlockedNeutral
          ? "Истечение окна ±15 мин от выхода новости"
          : "Ожидание подтверждения направления",
        score: totalScore,
        scoreLong,
        scoreShort,
        scoreNet,
        activeLayers: [],
        allLayers,
        arbiterNote
      },
      stateProgression: stateProgressionOverride || { stage: "ST0", barsSinceEntry: 0 },
      isScalpMode: isScalpNeutral,
      cllSetup,
      legacyWave,
      poolsChips,
      vp,
      adr: adr || { available: false, adr14: null, todayRange: 0, usedPct: null },
      scheduleLabel: schedule?.labelRu || "Regular",
      stateHistoryLast5: neutralHist,
      nextSetup: null,
      invariantValid: true,
      gexQuality,
      gates: {
        newsUnknown: cllSetup.gates.newsUnknown,
        newsBlock: cllSetup.gates.newsBlock
      }
    };
  }

  // 5. ПОСТРОЕНИЕ ПОЛНОЙ ГАРАНТИРОВАННОЙ ЛЕСТНИЦЫ С СОБЛЮДЕНИЕМ НАПРАВЛЕНИЯ
  let entryZone: [number, number];
  let entryMid: number;
  let sl: number;
  let tp1: ConfluenceTarget;
  let tp2: ConfluenceTarget | null = null;
  let tp3: ConfluenceTarget | null = null;
  let noRealTarget = false;

  const effectiveMinRiskAtr =
    typeof minRiskAtr === "number" && Number.isFinite(minRiskAtr) && minRiskAtr > 0
      ? minRiskAtr
      : RISK_LIMITS.minAtr;
  const minRiskAllowed = Math.max(4 * tickSize, effectiveMinRiskAtr * atr);
  const maxRiskAllowed = Math.max(minRiskAllowed * 1.05, RISK_LIMITS.getMaxAtr(timeframe) * atr);
  const buffer = Math.max(0.25 * atr, 5 * tickSize);

  const isHtfUfe = timeframe === "1h" || timeframe === "4h" || timeframe === "1d";

  const wallCap: number | null =
    decidedDirection === "LONG" && usableGex?.callWall && isFinite(usableGex.callWall) && Number(usableGex.callWall) > 0
      ? Number(usableGex.callWall) + atr
      : decidedDirection === "SHORT" && usableGex?.putWall && isFinite(usableGex.putWall) && Number(usableGex.putWall) > 0
      ? Number(usableGex.putWall) - atr
      : null;

  // Сбор реальных структурных уровней для таргетов (GEX + VP + актуальные неснятые пулы <= maxAgeBars)
  const realLevels: Array<{ price: number; tag: string }> = [];
  const pushRealLevel = (p: any, tag: string) => {
    const n = Number(p);
    if (isFinite(n) && n > 0) realLevels.push({ price: n, tag });
  };
  if (usableGex) {
    pushRealLevel(usableGex.callWall, `[CW ${Number(usableGex.callWall).toFixed(0)}]`);
    pushRealLevel(usableGex.putWall, `[PW ${Number(usableGex.putWall).toFixed(0)}]`);
    pushRealLevel(usableGex.maxPain, "[Magnet]");
    pushRealLevel(usableGex.gammaFlip, "[Flip]");
  }
  if (vp) {
    pushRealLevel(vp.poc, "[POC]");
    pushRealLevel(vp.vah, "[VAH]");
    pushRealLevel(vp.val, "[VAL]");
  }
  for (const p of rawPools) {
    if (!p.swept && isFinite(p.price) && p.price > 0 && (p.barsSinceFormed ?? 0) <= MARKET_STRUCTURE_CONFIG.maxAgeBars) {
      pushRealLevel(p.price, `[${p.type}]`);
    }
  }

  const pickRealTp1 = (
    dir: "LONG" | "SHORT",
    eMid: number,
    baseR: number
  ): { price: number; tag: string; foundReal: boolean } => {
    const isLong = dir === "LONG";
    const minDistPrice = isLong ? eMid + 1.5 * baseR : eMid - 1.5 * baseR;
    const maxTp1Dist = isHtfUfe ? Math.max(3.2 * baseR, 3.2 * atr) : Math.max(5.0 * baseR, 6.2 * atr);

    const validReal = realLevels
      .filter(lvl => {
        if (Math.abs(lvl.price - eMid) > maxTp1Dist + 1e-4) return false;
        if (isLong) {
          if (lvl.price < minDistPrice - 1e-4) return false;
          if (wallCap !== null && lvl.price > wallCap + 1e-4) return false;
          return true;
        } else {
          if (lvl.price > minDistPrice + 1e-4) return false;
          if (wallCap !== null && lvl.price < wallCap - 1e-4) return false;
          return true;
        }
      })
      .sort((a, b) => (isLong ? a.price - b.price : b.price - a.price));

    if (validReal.length > 0) {
      return { price: validReal[0].price, tag: stripDuplicateRFromTag(validReal[0].tag), foundReal: true };
    }

    const fallbackPrice = isLong ? eMid + 1.5 * baseR : eMid - 1.5 * baseR;
    return { price: fallbackPrice, tag: "[1.5R]", foundReal: false };
  };

  const pickRealTp2 = (
    dir: "LONG" | "SHORT",
    eMid: number,
    baseR: number,
    tp1Price: number
  ): { price: number; tag: string } | null => {
    const isLong = dir === "LONG";
    const minTp2Price = isLong
      ? Math.max(eMid + 2.6 * baseR, tp1Price + 0.8 * atr)
      : Math.min(eMid - 2.6 * baseR, tp1Price - 0.8 * atr);
    const maxTp2Dist = isHtfUfe ? Math.max(3.8 * baseR, 3.8 * atr) : Math.max(4.8 * baseR, 5.5 * atr);
    const maxTp2Price = isLong ? eMid + maxTp2Dist : eMid - maxTp2Dist;

    if (wallCap !== null && ((isLong && minTp2Price > wallCap + 1e-4) || (!isLong && minTp2Price < wallCap - 1e-4))) {
      return null;
    }

    const validReal = realLevels
      .filter(lvl => {
        if (isLong) {
          if (lvl.price < minTp2Price - 1e-4) return false;
          if (lvl.price > maxTp2Price + 1e-4) return false;
          if (wallCap !== null && lvl.price > wallCap + 1e-4) return false;
          return true;
        } else {
          if (lvl.price > minTp2Price + 1e-4) return false;
          if (lvl.price < maxTp2Price - 1e-4) return false;
          if (wallCap !== null && lvl.price < wallCap - 1e-4) return false;
          return true;
        }
      })
      .sort((a, b) => (isLong ? a.price - b.price : b.price - a.price));

    if (validReal.length > 0) {
      return { price: validReal[0].price, tag: stripDuplicateRFromTag(validReal[0].tag) };
    }

    return null;
  };

  // Если CLL направление совпадает с решением арбитра и точка входа не устарела относительно спота
  const cllEntryFresh =
    cllSetup.entryMid &&
    isFinite(cllSetup.entryMid) &&
    Math.abs(cllSetup.entryMid - spot) <= 5.0 * atr;

  const usedCllSetup = Boolean(
    cllSetup.status !== "NO_TRADE" &&
    cllSetup.entryZone &&
    isFinite(cllSetup.entryZone[0]) &&
    cllSetup.direction === decidedDirection &&
    cllEntryFresh
  );

  if (usedCllSetup) {
    entryZone = [cllSetup.entryZone[0], cllSetup.entryZone[1]];
    entryMid = cllSetup.entryMid;
    sl = cllSetup.sl;

    // 2.2 Структурный риск: привязка SL за ближайший неснятый EQL/PDL (LONG) или EQH/PDH (SHORT) до расчёта целей
    if (decidedDirection === "LONG") {
      if (sl >= entryMid) sl = entryMid - 1.0 * atr;
      const validEql = rawPools
        .filter(p => !p.swept && (p.type === "EQL" || p.type === "PDL") && p.price < entryMid)
        .sort((a, b) => b.price - a.price);
      for (const pool of validEql) {
        const candSl = pool.price - buffer;
        const structR = entryMid - candSl;
        if (structR >= minRiskAllowed && structR <= maxRiskAllowed) {
          sl = candSl;
          break;
        }
      }
      const clampedR = Math.max(minRiskAllowed, Math.min(maxRiskAllowed, Math.abs(entryMid - sl)));
      sl = entryMid - clampedR;
      const baseR = Math.max(0.1, clampedR);

      // 2.3 Реальные цели в CLL-ветке
      const realTp1 = pickRealTp1("LONG", entryMid, baseR);
      if (!realTp1.foundReal) noRealTarget = true;
      const tp1P = Number(realTp1.price.toFixed(2));
      const tp1TagClean = stripDuplicateRFromTag(realTp1.foundReal ? realTp1.tag : cllSetup.tp1?.tag) || "[CLL TP1]";
      tp1 = { price: tp1P, tag: tp1TagClean, r: Number((Math.abs(tp1P - entryMid) / baseR).toFixed(2)) };

      const realTp2 = pickRealTp2("LONG", entryMid, baseR, tp1P);
      if (realTp2) {
        const tp2P = Number(realTp2.price.toFixed(2));
        const tp2TagClean = stripDuplicateRFromTag(realTp2.tag) || "[CLL TP2]";
        tp2 = { price: tp2P, tag: tp2TagClean, r: Number((Math.abs(tp2P - entryMid) / baseR).toFixed(2)) };
        const tp3P = cllSetup.tp3 && cllSetup.tp3.price > tp2P ? cllSetup.tp3.price : tp2P + 1.2 * atr;
        tp3 = { price: Number(tp3P.toFixed(2)), tag: stripDuplicateRFromTag(cllSetup.tp3?.tag) || "[Runner]", r: Number((Math.abs(tp3P - entryMid) / baseR).toFixed(2)) };
      } else {
        tp2 = null;
        tp3 = null;
      }
    } else {
      // SHORT
      if (sl <= entryMid) sl = entryMid + 1.0 * atr;
      const validEqh = rawPools
        .filter(p => !p.swept && (p.type === "EQH" || p.type === "PDH") && p.price > entryMid)
        .sort((a, b) => a.price - b.price);
      for (const pool of validEqh) {
        const candSl = pool.price + buffer;
        const structR = candSl - entryMid;
        if (structR >= minRiskAllowed && structR <= maxRiskAllowed) {
          sl = candSl;
          break;
        }
      }
      const clampedR = Math.max(minRiskAllowed, Math.min(maxRiskAllowed, Math.abs(entryMid - sl)));
      sl = entryMid + clampedR;
      const baseR = Math.max(0.1, clampedR);

      const realTp1 = pickRealTp1("SHORT", entryMid, baseR);
      if (!realTp1.foundReal) noRealTarget = true;
      const tp1P = Number(realTp1.price.toFixed(2));
      const tp1TagClean = stripDuplicateRFromTag(realTp1.foundReal ? realTp1.tag : cllSetup.tp1?.tag) || "[CLL TP1]";
      tp1 = { price: tp1P, tag: tp1TagClean, r: Number((Math.abs(entryMid - tp1P) / baseR).toFixed(2)) };

      const realTp2 = pickRealTp2("SHORT", entryMid, baseR, tp1P);
      if (realTp2) {
        const tp2P = Number(realTp2.price.toFixed(2));
        const tp2TagClean = stripDuplicateRFromTag(realTp2.tag) || "[CLL TP2]";
        tp2 = { price: tp2P, tag: tp2TagClean, r: Number((Math.abs(entryMid - tp2P) / baseR).toFixed(2)) };
        const tp3P = cllSetup.tp3 && cllSetup.tp3.price < tp2P ? cllSetup.tp3.price : tp2P - 1.2 * atr;
        tp3 = { price: Number(tp3P.toFixed(2)), tag: stripDuplicateRFromTag(cllSetup.tp3?.tag) || "[Runner]", r: Number((Math.abs(entryMid - tp3P) / baseR).toFixed(2)) };
      } else {
        tp2 = null;
        tp3 = null;
      }
    }
  } else {
    // Синтез лестницы строго по направлению decidedDirection:
    // якоримся на vp.poc только если он в правильную сторону от цены (LONG не гонится выше рынка > 0.15 ATR, SHORT не ниже > 0.15 ATR)
    const lastClosedClose = lastCandle ? lastCandle.close : spot;
    const canAnchorToPoc =
      vp &&
      Math.abs(vp.poc - lastClosedClose) <= Math.min(0.85, maxEntryDistAtr) * atr &&
      (decidedDirection === "LONG"
        ? vp.poc <= lastClosedClose + 0.15 * atr
        : vp.poc >= lastClosedClose - 0.15 * atr);
    const anchor = canAnchorToPoc ? vp!.poc : lastClosedClose;
    const span = Math.max(0.2 * atr, 4 * tickSize);
    entryMid = anchor;
    entryZone = [entryMid - span, entryMid + span];

    const baseR = Math.max(minRiskAllowed, Math.min(maxRiskAllowed, 1.0 * atr));

    if (decidedDirection === "LONG") {
      const validEql = rawPools
        .filter(
          p =>
            !p.swept &&
            (p.type === "EQL" || p.type === "PDL") &&
            p.price < entryMid &&
            entryMid - (p.price - buffer) >= minRiskAllowed &&
            entryMid - (p.price - buffer) <= maxRiskAllowed
        )
        .sort((a, b) => b.price - a.price);
      const nearestPool = validEql[0];
      sl = nearestPool ? nearestPool.price - buffer : entryMid - baseR;
      const clampedR = Math.max(minRiskAllowed, Math.min(maxRiskAllowed, Math.abs(entryMid - sl)));
      sl = entryMid - clampedR;

      const actualR = Math.max(0.1, clampedR);
      const realTp1 = pickRealTp1("LONG", entryMid, actualR);
      if (!realTp1.foundReal) noRealTarget = true;
      const tp1P = Number(realTp1.price.toFixed(2));
      tp1 = { price: tp1P, tag: stripDuplicateRFromTag(realTp1.tag) || "[UFE TP1]", r: Number((Math.abs(tp1P - entryMid) / actualR).toFixed(2)) };

      const realTp2 = pickRealTp2("LONG", entryMid, actualR, tp1P);
      if (realTp2) {
        const tp2P = Number(realTp2.price.toFixed(2));
        tp2 = { price: tp2P, tag: stripDuplicateRFromTag(realTp2.tag) || "[UFE TP2]", r: Number((Math.abs(tp2P - entryMid) / actualR).toFixed(2)) };
        const tp3P = tp2P + 1.2 * atr;
        tp3 = { price: Number(tp3P.toFixed(2)), tag: "[Runner]", r: Number((Math.abs(tp3P - entryMid) / actualR).toFixed(2)) };
      } else {
        tp2 = null;
        tp3 = null;
      }
    } else {
      // SHORT: строго выше entryMid
      const validEqh = rawPools
        .filter(
          p =>
            !p.swept &&
            (p.type === "EQH" || p.type === "PDH") &&
            p.price > entryMid &&
            (p.price + buffer) - entryMid >= minRiskAllowed &&
            (p.price + buffer) - entryMid <= maxRiskAllowed
        )
        .sort((a, b) => a.price - b.price);
      const nearestPool = validEqh[0];
      sl = nearestPool ? nearestPool.price + buffer : entryMid + baseR;
      const clampedR = Math.max(minRiskAllowed, Math.min(maxRiskAllowed, Math.abs(entryMid - sl)));
      sl = entryMid + clampedR;

      const actualR = Math.max(0.1, clampedR);
      const realTp1 = pickRealTp1("SHORT", entryMid, actualR);
      if (!realTp1.foundReal) noRealTarget = true;
      const tp1P = Number(realTp1.price.toFixed(2));
      tp1 = { price: tp1P, tag: stripDuplicateRFromTag(realTp1.tag) || "[UFE TP1]", r: Number((Math.abs(entryMid - tp1P) / actualR).toFixed(2)) };

      const realTp2 = pickRealTp2("SHORT", entryMid, actualR, tp1P);
      if (realTp2) {
        const tp2P = Number(realTp2.price.toFixed(2));
        tp2 = { price: tp2P, tag: stripDuplicateRFromTag(realTp2.tag) || "[UFE TP2]", r: Number((Math.abs(entryMid - tp2P) / actualR).toFixed(2)) };
        const tp3P = tp2P - 1.2 * atr;
        tp3 = { price: Number(tp3P.toFixed(2)), tag: "[Runner]", r: Number((Math.abs(entryMid - tp3P) / actualR).toFixed(2)) };
      } else {
        tp2 = null;
        tp3 = null;
      }
    }
  }

  const riskR = Math.max(0.1, Math.abs(entryMid - sl));
  const riskAtrRatio = riskR / atr;

  // 2.6 Ограничитель раннера TP3: cap min(6R, 3*ATR, |CW-PW|) И wall cap (CW+1ATR / PW-1ATR)
  const gexCorridor = (usableGex?.callWall && usableGex?.putWall && isFinite(usableGex.callWall) && isFinite(usableGex.putWall))
    ? Math.abs(Number(usableGex.callWall) - Number(usableGex.putWall))
    : 0.05 * spot;
  const maxRunnerDist = Math.min(6 * riskR, 3 * atr, gexCorridor);

  if (tp3) {
    const isLong = decidedDirection === "LONG";
    const maxTp3Bound = isLong
      ? Math.min(entryMid + maxRunnerDist, wallCap ?? Infinity)
      : Math.max(entryMid - maxRunnerDist, wallCap ?? -Infinity);
    let clampedTp3 = isLong ? Math.min(tp3.price, maxTp3Bound) : Math.max(tp3.price, maxTp3Bound);
    clampedTp3 = Number(clampedTp3.toFixed(2));
    if (Math.abs(clampedTp3 - entryMid) > maxRunnerDist + 1e-6) {
      clampedTp3 = Number((isLong ? clampedTp3 - 0.01 : clampedTp3 + 0.01).toFixed(2));
    }
    const minAnchor = tp2 ? tp2.price : tp1.price;
    if ((isLong && clampedTp3 > minAnchor + 0.05 * atr) || (!isLong && clampedTp3 < minAnchor - 0.05 * atr)) {
      tp3 = {
        price: clampedTp3,
        tag: stripDuplicateRFromTag(tp3.tag) || "[Runner]",
        r: Number((Math.abs(clampedTp3 - entryMid) / riskR).toFixed(2))
      };
    } else {
      tp3 = null;
    }
  }

  // 6. ОПРЕДЕЛЕНИЕ СТАТУСА ДОПУСКА (PERMISSION-BASED LADDER)
  const reasons: string[] = [];
  const reasonsDetailed: UnifiedPermissionReason[] = [];
  let rawState: UnifiedPermissionState = "TRADEABLE";
  let primaryReason = "Условия соблюдены";
  let unblockTrigger = "Вход лимитным ордером в зоне";

  const stage =
    stateProgressionOverride?.stage ||
    (usedCllSetup ? cllSetup.stateProgression?.stage : undefined) ||
    "ST0";
  const barsSinceEntry =
    stateProgressionOverride?.barsSinceEntry ??
    (usedCllSetup ? cllSetup.stateProgression?.barsSinceEntry : undefined) ??
    0;

  const isPositionActive =
    stage === "ST1" ||
    stage === "TP1" ||
    stage === "TP2" ||
    stage === "TRAIL" ||
    (usedCllSetup &&
      (cllSetup.status === "ST1_ACTIVE" ||
        cllSetup.status === "TP1_HIT" ||
        cllSetup.status === "TP2_HIT" ||
        cllSetup.status === "TRAIL"));

  const isExpired = stage === "EXPIRED";

  // 2.5 Plan B только при входе в позицию или триггере
  const exposedPlanB =
    isPositionActive || (usedCllSetup && cllSetup.planB?.isTriggered)
      ? cllSetup.planB || null
      : null;

  if (isExpired) {
    rawState = "EXPIRED";
    primaryReason = "Время удержания сетапа истекло";
    unblockTrigger = "Ожидание нового импульса / следующего сетапа";
    reasons.push("Срок жизни сетапа превышен (> 30 баров)");
    reasonsDetailed.push({
      code: "SETUP_EXPIRED",
      text: "Срок жизни сетапа превышен",
      unblockTrigger: "Перезакрепление цены"
    });
  } else if (isPositionActive) {
    rawState = "IN_POSITION";
    primaryReason = "Позиция активна (вход взят)";
    unblockTrigger = "Сопровождение до TP/SL";
  } else if (cllSetup.gates.newsBlock) {
    rawState = "BLOCKED";
    const det = cllSetup.gates.newsDetails || "Новостное макро-окно (высокая волатильность)";
    reasons.push(det);
    reasonsDetailed.push({
      code: "NEWS_WINDOW",
      text: det,
      unblockTrigger: "Истечение окна ±15 мин от выхода новости"
    });
    primaryReason = "Новостное окно";
    unblockTrigger = "Истечение окна ±15 мин от выхода новости";
  } else if (isModelConflict) {
    rawState = "BLOCKED";
    reasons.push("Конфликт моделей CLL vs Wave");
    reasonsDetailed.push({
      code: "MODEL_CONFLICT",
      text: "Конфликт моделей CLL vs Wave",
      unblockTrigger: modelConflictTrigger
    });
    primaryReason = "Конфликт моделей CLL vs Wave";
    unblockTrigger = modelConflictTrigger;
  } else if (!cllSetup.gates.regimeAllow) {
    rawState = "BLOCKED";
    const det = cllSetup.gates.regimeDetails || "Гейт опционного режима блокирует вход";
    reasons.push(det);
    reasonsDetailed.push({
      code: "GEX_REGIME_BLOCKED",
      text: det,
      unblockTrigger: "Смена режима или возврат цены к Flip"
    });
    primaryReason = "Опционный режим GEX";
    unblockTrigger = "Смена режима или возврат цены к Flip";
  } else if (noRealTarget) {
    const pullbackLevel = decidedDirection === "LONG"
      ? (entryMid - 0.6 * atr).toFixed(2)
      : (entryMid + 0.6 * atr).toFixed(2);
    const triggerMsg = `Откат входа к ${pullbackLevel} сузит риск и вернёт R:R`;
    rawState = "BLOCKED";
    reasons.push("NO_REAL_TARGET");
    reasonsDetailed.push({
      code: "NO_REAL_TARGET",
      text: "Нет реального структурного уровня >= 1.5R в пределах cap",
      unblockTrigger: triggerMsg
    });
    primaryReason = "NO_REAL_TARGET";
    unblockTrigger = triggerMsg;
  } else if (!isAdrAvailable) {
    // ADR честно: мало дневных корзин -> не скальп, а CONDITIONAL
    rawState = "CONDITIONAL";
    reasons.push("ADR н/д (мало дневных корзин)");
    reasonsDetailed.push({
      code: "ADR_UNAVAILABLE",
      text: "ADR н/д (мало дневных корзин)",
      unblockTrigger: "Накопление дневной истории (>=10 дней)"
    });
    primaryReason = "ADR н/д (мало дневных корзин)";
    unblockTrigger = "Работа с фиксированным ATR";
  } else if (isAdrAvailable && adrUsed !== null && adrUsed >= 85) {
    // ADR исчерпан при доступных данных -> SCALP только при реальном ADR >= 85%
    if (cllSetup.isScalpMode) {
      rawState = "SCALP";
      primaryReason = "ADR >= 85%: разрешён только скальп к TP1";
      unblockTrigger = "Фиксация на TP1";
    } else {
      rawState = "BLOCKED";
      reasons.push("ADR >= 85% исчерпан для пробойного входа");
      reasonsDetailed.push({
        code: "ADR_EXHAUSTED",
        text: "ADR >= 85% исчерпан",
        unblockTrigger: "Откат от экстремума дня либо новая сессия"
      });
      primaryReason = "ADR >= 85% исчерпан";
      unblockTrigger = "Откат от экстремума дня либо новая сессия";
    }
  } else if (
    totalScore < resolvedThresholds.minScore ||
    winningSideLayers.length < resolvedThresholds.minLayers ||
    scoreNet < resolvedThresholds.minNet
  ) {
    rawState = "CONDITIONAL";
    reasons.push(
      `Score S=${totalScore.toFixed(2)} (net=${scoreNet.toFixed(2)}) или направленных слоёв ${winningSideLayers.length} (нужно S>=${resolvedThresholds.minScore.toFixed(2)}, net>=${resolvedThresholds.minNet.toFixed(2)}, >=${resolvedThresholds.minLayers} направленных слоёв)`
    );
    reasonsDetailed.push({
      code: "INSUFFICIENT_CONFLUENCE",
      text: `Score S=${totalScore.toFixed(2)}, net=${scoreNet.toFixed(2)}, слоёв ${winningSideLayers.length}`,
      unblockTrigger: "Ждать свип пула или подтверждение прокси-дельты"
    });
    primaryReason = `Недостаточно подтверждений (${winningSideLayers.length} напр. слоёв, S=${totalScore.toFixed(2)})`;
    unblockTrigger = "Ждать свип пула или подтверждение прокси-дельты";
  } else if (!l1GexActive && !cllLayers.find(l => l.id === "L2")?.active) {
    rawState = "CONDITIONAL";
    reasons.push("Отсутствует подтверждение институциональных уровней (L1 GEX или L2 VP)");
    reasonsDetailed.push({
      code: "NO_INSTITUTIONAL_ANCHOR",
      text: "Отсутствует подтверждение институциональных уровней (L1 GEX или L2 VP)",
      unblockTrigger: "Тест границы Value Area или опционной стены"
    });
    primaryReason = "Нет привязки к GEX или POC";
    unblockTrigger = "Тест границы Value Area или опционной стены";
  }

  // 6.1 (8.1) Валидация нового сетапа UFE при создании (ST0) по close последнего закрытого бара
  if (
    stage === "ST0" &&
    !isPositionActive &&
    !isExpired &&
    !cllSetup.gates.newsBlock &&
    lastCandle &&
    Number.isFinite(lastCandle.close)
  ) {
    const closePrice = lastCandle.close;
    const isLongUfe = decidedDirection === "LONG";
    const [zLo, zHi] = entryZone;
    const barTouchedEntry = lastCandle.low <= zHi && lastCandle.high >= zLo;
    const distAtr = Math.abs(closePrice - entryMid) / atr;
    const tp1Span = isLongUfe ? tp1.price - entryMid : entryMid - tp1.price;
    const progressToTp1 = tp1Span > 0
      ? (isLongUfe ? closePrice - entryMid : entryMid - closePrice) / tp1Span
      : 0;

    let creationInvalidReason: string | null = null;
    if (isLongUfe ? closePrice >= tp1.price - 1e-9 : closePrice <= tp1.price + 1e-9) {
      creationInvalidReason = `Цена закрытия (${closePrice.toFixed(2)}) уже достигла/прошла TP1 (${tp1.price.toFixed(2)})`;
    } else if (isLongUfe ? closePrice <= sl + 1e-9 : closePrice >= sl - 1e-9) {
      creationInvalidReason = `Цена закрытия (${closePrice.toFixed(2)}) уже за уровнем SL (${sl.toFixed(2)})`;
    } else if (distAtr > maxEntryDistAtr + 1e-9) {
      creationInvalidReason = `Цена закрытия слишком далеко от зоны входа (${distAtr.toFixed(2)} ATR > ${maxEntryDistAtr.toFixed(2)} ATR)`;
    } else if (!barTouchedEntry && progressToTp1 > 0.5) {
      creationInvalidReason = `Цена прошла ${(progressToTp1 * 100).toFixed(0)}% пути от входа к TP1 без касания зоны входа`;
    }

    if (creationInvalidReason) {
      const invalidState: UnifiedPermissionState = "CONDITIONAL";
      const finalInvState = skipStateTracking ? invalidState : applyAntiFlicker(flickerKey, invalidState, now);
      const invHist = skipStateTracking
        ? (stateHistoryMap.get(historyKey)?.items || [])
        : recordStateHistory(historyKey, finalInvState, now);
      return {
        symbol,
        timeframe,
        timestamp: now,
        direction: "NONE",
        scoreLong,
        scoreShort,
        scoreNet,
        entryZone: [closePrice, closePrice],
        entryMid: Number(closePrice.toFixed(2)),
        sl: Number(closePrice.toFixed(2)),
        managedSl: Number(closePrice.toFixed(2)),
        riskR: 0,
        riskAtrRatio: 0,
        atr: Number(atr.toFixed(2)),
        tp1: { price: 0, tag: "[NO_SETUP]", r: 0 },
        tp2: null,
        tp3: null,
        planB: null,
        permission: {
          state: finalInvState,
          reasons: [creationInvalidReason],
          reasonsDetailed: [
            {
              code: "NO_TRADE_STALE_ENTRY",
              text: creationInvalidReason,
              unblockTrigger: "Ожидание возврата цены в зону входа или нового сетапа"
            }
          ],
          primaryReason: creationInvalidReason,
          unblockTrigger: "Ожидание нового сетапа около зоны входа",
          score: totalScore,
          scoreLong,
          scoreShort,
          scoreNet,
          activeLayers: [],
          allLayers,
          arbiterNote: `NO_TRADE: ${creationInvalidReason}`
        },
        stateProgression: stateProgressionOverride || { stage: "ST0", barsSinceEntry: 0 },
        isScalpMode: false,
        cllSetup,
        legacyWave,
        poolsChips,
        vp,
        adr: adr || { available: false, adr14: null, todayRange: 0, usedPct: null },
        scheduleLabel: schedule?.labelRu || "Regular",
        stateHistoryLast5: invHist,
        nextSetup: null,
        invariantValid: true,
        gexQuality,
        gates: {
          newsUnknown: cllSetup.gates.newsUnknown,
          newsBlock: cllSetup.gates.newsBlock
        }
      };
    }
  }

  // 7. СКАЛЬП-РЕЖИМ СКРЫВАЕТ TP2 И TP3 (только при доступном ADR >= 85%)
  const isScalpMode = isAdrAvailable && adrUsed !== null && adrUsed >= 85 && (rawState === "SCALP" || cllSetup.isScalpMode);
  if (isScalpMode) {
    tp2 = null;
    tp3 = null;
  }

  // 8. УПРАВЛЯЕМЫЙ СТОП (managedSl) — единственное место перевода в БУ
  let managedSl = sl;
  if (stage === "TP1" || cllSetup.status === "TP1_HIT") {
    managedSl = decidedDirection === "LONG"
      ? Number((entryMid + 0.15 * riskR).toFixed(2))
      : Number((entryMid - 0.15 * riskR).toFixed(2));
  } else if (stage === "TP2" || stage === "TRAIL" || cllSetup.status === "TP2_HIT" || cllSetup.status === "TRAIL") {
    managedSl = decidedDirection === "LONG"
      ? Number(Math.max(entryMid + 0.15 * riskR, (tp1 ? tp1.price - 0.5 * atr : entryMid)).toFixed(2))
      : Number(Math.min(entryMid - 0.15 * riskR, (tp1 ? tp1.price + 0.5 * atr : entryMid)).toFixed(2));
  }

  // 9. ПРОВЕРКА ИНВАРИАНТА НАПРАВЛЕНИЯ
  const invariantValid = validateLadderInvariant(
    decidedDirection,
    entryMid,
    sl,
    tp1.price,
    tp2?.price ?? null,
    tp3?.price ?? null
  );

  if (!invariantValid) {
    rawState = "BLOCKED";
    reasons.push("Нарушен инвариант направления (LONG/SHORT)");
    reasonsDetailed.push({
      code: "DIRECTIONAL_INVARIANT_BROKEN",
      text: "Нарушен инвариант направления (LONG/SHORT)",
      unblockTrigger: "Синхронизация экстремумов"
    });
    primaryReason = "Нарушен инвариант направления (LONG/SHORT)";
    unblockTrigger = "Синхронизация моделей";
  }

  // 10. ПРИМЕНЕНИЕ АНТИ-ФЛИКЕРА (для синтетического nextSetup не трогаем основной кэш)
  const finalState = skipStateTracking ? rawState : applyAntiFlicker(flickerKey, rawState, now);
  const stateHistory = skipStateTracking
    ? (stateHistoryMap.get(historyKey)?.items || [])
    : recordStateHistory(historyKey, finalState, now);

  const permission: UnifiedPermission = {
    state: finalState,
    reasons,
    reasonsDetailed,
    primaryReason: finalState === rawState ? primaryReason : `Стабилизация: ${primaryReason}`,
    unblockTrigger,
    score: totalScore,
    scoreLong,
    scoreShort,
    scoreNet,
    activeLayers,
    allLayers,
    arbiterNote
  };

  // 11. ПОДГОТОВКА NEXT_SETUP ДЛЯ EXPIRED
  let nextSetup: UnifiedForecastResult | null = null;
  if (!skipStateTracking && finalState === "EXPIRED" && candles.length >= 50) {
    nextSetup = computeUnifiedForecast({
      ...params,
      stateProgressionOverride: { stage: "ST0", barsSinceEntry: 0 },
      skipStateTracking: true
    });
  }

  return {
    symbol,
    timeframe,
    timestamp: now,
    direction: decidedDirection,
    scoreLong,
    scoreShort,
    scoreNet,
    entryZone,
    entryMid: Number(entryMid.toFixed(2)),
    sl: Number(sl.toFixed(2)),
    managedSl: Number(managedSl.toFixed(2)),
    riskR: Number(riskR.toFixed(2)),
    riskAtrRatio: Number(riskAtrRatio.toFixed(2)),
    atr: Number(atr.toFixed(2)),
    tp1,
    tp2,
    tp3,
    planB: exposedPlanB,
    permission,
    stateProgression: {
      stage,
      barsSinceEntry
    },
    isScalpMode,
    cllSetup,
    legacyWave,
    poolsChips,
    vp,
    adr: adr || {
      available: false,
      adr14: null,
      todayRange: 0,
      usedPct: null
    },
    scheduleLabel: schedule?.labelRu || "Regular",
    stateHistoryLast5: stateHistory,
    nextSetup,
    invariantValid,
    gexQuality,
    gates: {
      newsUnknown: cllSetup.gates.newsUnknown,
      newsBlock: cllSetup.gates.newsBlock
    }
  };
}

// ===========================================================================
// DUAL-PLAN PROTOCOL: TREND (Master HTF) + SANCTIONED INTRADAY COUNTER-TREND
// ===========================================================================

export type DualPlanStyle = "solid_amber" | "dashed_cyan";
export type DualPlanVisibility = "bright" | "ghost";

export interface DualPlanLadder {
  planId: string;
  role: "TREND" | "COUNTER";
  status: "TRADEABLE" | "CONDITIONAL" | "SCALP" | "IN_POSITION";
  timeframe: string;
  direction: "LONG" | "SHORT";
  size: number; // 1.0 for TREND, 0.5 for COUNTER
  badge: string; // e.g. "ТРЕНД 1H" or "КОНТРТРЕНД ½"
  style: DualPlanStyle;
  visibility: DualPlanVisibility;
  entryZone: [number, number];
  entryMid: number;
  sl: number;
  managedSl: number;
  riskR: number;
  atr: number;
  tp1: ConfluenceTarget;
  tp2: ConfluenceTarget | null;
  tp3: ConfluenceTarget | null;
  cap: number | null;
  capLabel: string | null;
  anchorBarTime: number;
  barsElapsed: number;
  maxBars: number | null;
  expiryLabel: string;
  killSwitchCondition: string | null;
  permissionState: UnifiedPermissionState;
  score: number;
  activeLayers: UnifiedLayer[];
  planB: ConfluencePlanB | null;
  poolsChips: PoolChip[]; // max 4
  triggerDistanceAtr: number;
  isScalpMode: boolean;
}

export interface DualPlanWaitTrend {
  planId: string;
  role: "TREND";
  status: "WAIT";
  timeframe: string;
  direction: "NONE";
  size: 0;
  badge: string;
  reason: string;
  anchorBarTime: number;
}

export interface DualPlanBanner {
  trendRow: string;
  counterRow: string | null;
  counterBlockedBadge: string | null;
  adrText: string;
  poolsChips: PoolChip[]; // <= 4 chips
}

export interface DualPlanObservation {
  direction: "LONG" | "SHORT";
  timeframe: string;
  score: number;
  entryZone: [number, number];
  entryMid: number;
  atr: number;
  reason: string;
}

export interface DualPlanResult {
  symbol: string;
  workingTimeframe: string;
  timestamp: number;
  anchorBarTime: number;
  spot: number;
  trend: DualPlanLadder | DualPlanWaitTrend;
  counter: DualPlanLadder | null;
  counterBlockReason: string | null;
  activeRole: "TREND" | "COUNTER" | null;
  ladders: DualPlanLadder[]; // strictly <= 2, no EXPIRED/STOPPED/WAIT
  maxLadders: 2;
  htfTrendFilter?: "LONG" | "SHORT" | "SIDEWAYS" | null;
  observation?: DualPlanObservation | null;
  banner: DualPlanBanner;
}

export interface ComputeDualPlanOptions {
  symbol?: string;
  workingTimeframe?: string;
  currentPrice?: number;
  now?: number;
  anchorBarTime?: number;
  barsElapsed?: number;
  maxCounterBars?: number;
  sessionEnded?: boolean;
  masterBosDirection?: "LONG" | "SHORT" | null;
  skipAntiRepaint?: boolean;
  /** Независимый фильтр тренда старшего ТФ (свинги HH/HL + наклон EMA(50)) */
  htfTrendFilter?: "LONG" | "SHORT" | "SIDEWAYS" | null;
  htfCandles?: CandleLike[];
  cacheScope?: string;
}

export interface DualPlanAntiRepaintEntry {
  planId: string;
  anchorBarTime: number;
  trend: DualPlanLadder | DualPlanWaitTrend;
  counter: DualPlanLadder | null;
  counterBlockReason: string | null;
  updatedAt: number;
}

const dualPlanGeometryLockMap = new Map<string, DualPlanAntiRepaintEntry>();

export function clearDualPlanCache(): void {
  dualPlanGeometryLockMap.clear();
}

export function stripDuplicateRFromTag(tag?: string | null): string {
  if (!tag) return "";
  return String(tag)
    .replace(/\(\s*\+?\d+(?:\.\d+)?\s*R\s*\)/gi, "")
    .replace(/\s*\+?\d+(?:\.\d+)?\s*R\b/gi, "")
    .replace(/\(\s*\)/g, "")
    .replace(/\[\s*\]/g, "")
    .replace(/\s+\]/g, "]")
    .replace(/\s{2,}/g, " ")
    .trim();
}

export function formatAdrLabel(
  adr?: { available?: boolean; adr14?: number | null; todayRange?: number; usedPct?: number | null } | null
): string {
  if (!adr || !adr.available || adr.usedPct === null || adr.usedPct === undefined || !isFinite(adr.usedPct)) {
    return "ADR н/д";
  }
  return `${Number(adr.usedPct).toFixed(1)}%`;
}

const TF_HIERARCHY_DESC = ["1d", "4h", "1h", "30m", "15m", "5m", "1m"];

function getTfRank(tf: string): number {
  const idx = TF_HIERARCHY_DESC.indexOf(tf.toLowerCase());
  return idx !== -1 ? idx : 99;
}

interface StructuralPoint {
  price: number;
  label: string;
  kind: string;
}

function collectStructuralLevels(
  gex: any,
  propContext: any,
  setup?: UnifiedForecastResult | null
): StructuralPoint[] {
  const out: StructuralPoint[] = [];
  const push = (price: any, label: string, kind: string) => {
    const n = Number(price);
    if (isFinite(n) && n > 0) out.push({ price: n, label, kind });
  };

  if (gex) {
    push(gex.callWall, "CW", "GEX_CW");
    push(gex.putWall, "PW", "GEX_PW");
    push(gex.maxPain, "Magnet", "GEX_PAIN");
    push(gex.gammaFlip, "Flip", "GEX_FLIP");
  }

  const vp = propContext?.volumeProfile || setup?.vp;
  if (vp) {
    push(vp.poc, "POC", "VP_POC");
    push(vp.vah, "VAH", "VP_VAH");
    push(vp.val, "VAL", "VP_VAL");
  }

  const sl = propContext?.sessionLevels;
  if (sl) {
    push(sl.pdh, "PDH", "PDH");
    push(sl.pdl, "PDL", "PDL");
    push(sl.asia?.high, "ASIA_H", "ASIA_H");
    push(sl.asia?.low, "ASIA_L", "ASIA_L");
    push(sl.london?.high, "LONDON_H", "LONDON_H");
    push(sl.london?.low, "LONDON_L", "LONDON_L");
    push(sl.ny?.high, "NY_H", "NY_H");
    push(sl.ny?.low, "NY_L", "NY_L");
    push(sl.currentDayHigh, "DayHigh", "DAY_H");
    push(sl.currentDayLow, "DayLow", "DAY_L");
  }

  const pools = propContext?.liquidityPools || [];
  if (Array.isArray(pools)) {
    for (const p of pools) {
      if (p && !p.swept && isFinite(p.price) && p.price > 0) {
        push(p.price, p.type || "POOL", p.type || "POOL");
      }
    }
  }

  return out;
}

function validateAndCapTrendSetup(
  setup: UnifiedForecastResult,
  gex: any,
  propContext: any,
  spot: number,
  anchorBarTime: number
): { valid: true; ladder: DualPlanLadder } | { valid: false; reason: string } {
  const pState = setup.permission?.state;
  if (
    pState !== "TRADEABLE" &&
    pState !== "CONDITIONAL" &&
    pState !== "IN_POSITION" &&
    pState !== "SCALP"
  ) {
    return { valid: false, reason: `статус ${pState}` };
  }

  // Этап 3.10: Сетапы CONDITIONAL при score < 0.70 допускаются только как «наблюдение», но не как ТРЕНД
  if (pState === "CONDITIONAL" && (setup.permission?.score ?? 0) < 0.70) {
    return { valid: false, reason: `CONDITIONAL при S=${(setup.permission?.score ?? 0).toFixed(2)} < 0.70 (наблюдение)` };
  }

  const stage = setup.stateProgression?.stage;
  if (stage === "EXPIRED" || stage === "STOP") {
    return { valid: false, reason: `стадия ${stage}` };
  }

  if (setup.direction !== "LONG" && setup.direction !== "SHORT") {
    return { valid: false, reason: "нет направления" };
  }

  const isLong = setup.direction === "LONG";
  const atr = Math.max(0.1, setup.atr || Math.abs(setup.entryMid - setup.sl));
  const riskR = Math.max(0.1, setup.riskR || Math.abs(setup.entryMid - setup.sl));

  // Cap: CW + 1 ATR (LONG) / PW - 1 ATR (SHORT)
  let cap: number | null = null;
  let capLabel: string | null = null;
  if (isLong && gex?.callWall && isFinite(gex.callWall) && gex.callWall > 0) {
    cap = Number((Number(gex.callWall) + atr).toFixed(2));
    capLabel = `CW+1ATR (${cap.toFixed(1)})`;
  } else if (!isLong && gex?.putWall && isFinite(gex.putWall) && gex.putWall > 0) {
    cap = Number((Number(gex.putWall) - atr).toFixed(2));
    capLabel = `PW-1ATR (${cap.toFixed(1)})`;
  }

  const rawTag = String(setup.tp1?.tag || "");
  if (/NO_LEVEL|MID_AIR|FAKE|SYNTH_INVALID/i.test(rawTag)) {
    return { valid: false, reason: "TP1 не привязан к реальному уровню" };
  }

  let tp1Price = setup.tp1?.price;
  if (!isFinite(tp1Price)) {
    return { valid: false, reason: "отсутствует TP1" };
  }

  if (cap !== null) {
    if (isLong && tp1Price > cap) tp1Price = cap;
    if (!isLong && tp1Price < cap) tp1Price = cap;
  }

  const tp1R = Number((Math.abs(tp1Price - setup.entryMid) / riskR).toFixed(2));
  if (tp1R < 1.5 - 1e-4) {
    return { valid: false, reason: `TP1 ${tp1R.toFixed(2)}R < 1.5R${cap !== null ? ` (cap ${cap.toFixed(1)})` : ""}` };
  }

  // Real level check when structural levels exist and tag isn't explicit structural
  const structural = collectStructuralLevels(gex, propContext, setup);
  const tagClean = stripDuplicateRFromTag(rawTag) || "[TP1]";
  let finalTp1Tag = tagClean;
  if (structural.length > 0) {
    const tol = Math.max(0.8 * atr, 0.008 * Math.max(spot, setup.entryMid));
    const nearLevel = structural
      .filter(pt => Math.abs(pt.price - tp1Price) <= tol)
      .sort((a, b) => Math.abs(a.price - tp1Price) - Math.abs(b.price - tp1Price))[0];
    if (nearLevel && (tagClean === "[1.5R]" || tagClean === "[UFE TP1]" || tagClean === "[CLL TP1]" || tagClean === "[TP1]")) {
      finalTp1Tag = `[${nearLevel.label}]`;
    }
  }

  const tp1: ConfluenceTarget = {
    price: Number(tp1Price.toFixed(2)),
    tag: finalTp1Tag,
    r: tp1R,
    isHit: setup.tp1?.isHit
  };

  let tp2: ConfluenceTarget | null = setup.tp2 ? { ...setup.tp2 } : null;
  if (tp2) {
    let tp2Price = tp2.price;
    if (cap !== null) {
      if (isLong && tp2Price > cap) tp2Price = cap;
      if (!isLong && tp2Price < cap) tp2Price = cap;
    }
    if ((isLong && tp2Price <= tp1.price) || (!isLong && tp2Price >= tp1.price)) {
      tp2 = null;
    } else {
      tp2 = {
        price: Number(tp2Price.toFixed(2)),
        tag: stripDuplicateRFromTag(tp2.tag) || "[TP2]",
        r: Number((Math.abs(tp2Price - setup.entryMid) / riskR).toFixed(2)),
        isHit: tp2.isHit
      };
    }
  }

  let tp3: ConfluenceTarget | null = setup.tp3 ? { ...setup.tp3 } : null;
  if (tp3 && tp2) {
    let tp3Price = tp3.price;
    if (cap !== null) {
      if (isLong && tp3Price > cap) tp3Price = cap;
      if (!isLong && tp3Price < cap) tp3Price = cap;
    }
    if ((isLong && tp3Price <= tp2.price) || (!isLong && tp3Price >= tp2.price)) {
      tp3 = null;
    } else {
      tp3 = {
        price: Number(tp3Price.toFixed(2)),
        tag: stripDuplicateRFromTag(tp3.tag) || "[TP3]",
        r: Number((Math.abs(tp3Price - setup.entryMid) / riskR).toFixed(2)),
        isHit: tp3.isHit
      };
    }
  } else {
    tp3 = null;
  }

  const isScalpTrend = Boolean(setup.isScalpMode || pState === "SCALP");
  if (isScalpTrend) {
    tp2 = null;
    tp3 = null;
  }

  if (!validateLadderInvariant(setup.direction, setup.entryMid, setup.sl, tp1.price, tp2?.price ?? null, tp3?.price ?? null)) {
    return { valid: false, reason: "нарушен инвариант лестницы" };
  }

  const mappedStatus: DualPlanLadder["status"] =
    pState === "IN_POSITION"
      ? "IN_POSITION"
      : pState === "SCALP"
      ? "SCALP"
      : pState === "CONDITIONAL"
      ? "CONDITIONAL"
      : "TRADEABLE";

  const triggerDistanceAtr = Number((Math.abs(spot - setup.entryMid) / atr).toFixed(2));
  const barsSince = setup.stateProgression?.barsSinceEntry ?? 0;

  return {
    valid: true,
    ladder: {
      planId: `TREND_${setup.symbol}_${setup.timeframe}_${setup.direction}_${anchorBarTime}`,
      role: "TREND",
      status: mappedStatus,
      timeframe: setup.timeframe,
      direction: setup.direction,
      size: 1.0,
      badge: `ТРЕНД ${setup.timeframe.toUpperCase()}`,
      style: "solid_amber",
      visibility: "bright",
      entryZone: [Number(setup.entryZone[0].toFixed(2)), Number(setup.entryZone[1].toFixed(2))],
      entryMid: Number(setup.entryMid.toFixed(2)),
      sl: Number(setup.sl.toFixed(2)),
      managedSl: Number(setup.managedSl.toFixed(2)),
      riskR: Number(riskR.toFixed(2)),
      atr: Number(atr.toFixed(2)),
      tp1,
      tp2,
      tp3,
      cap,
      capLabel,
      anchorBarTime,
      barsElapsed: barsSince,
      maxBars: null,
      expiryLabel: "До слома HTF / достижения целей",
      killSwitchCondition: null,
      permissionState: pState,
      score: setup.permission.score,
      activeLayers: setup.permission.activeLayers || [],
      planB: setup.planB || null,
      poolsChips: (setup.poolsChips || []).slice(0, 4),
      triggerDistanceAtr,
      isScalpMode: isScalpTrend
    }
  };
}

function evaluateCounterPlan(
  trend: DualPlanLadder,
  trendRaw: UnifiedForecastResult,
  workingSetup: UnifiedForecastResult,
  gex: any,
  propContext: any,
  schedule: SessionSchedule,
  spot: number,
  anchorBarTime: number,
  opts: ComputeDualPlanOptions,
  independentHtfTrend: "LONG" | "SHORT" | "SIDEWAYS" | null
): { counter: DualPlanLadder; blockReason: null } | { counter: null; blockReason: string } {
  // Check opposite direction
  if (workingSetup.direction !== "LONG" && workingSetup.direction !== "SHORT") {
    return { counter: null, blockReason: "нет направления рабочего ТФ" };
  }
  if (workingSetup.direction === trend.direction) {
    return { counter: null, blockReason: `направление совпадает с ТРЕНД (${trend.direction})` };
  }
  if (independentHtfTrend === "SIDEWAYS") {
    return { counter: null, blockReason: "независимый фильтр HTF (HH/HL + EMA50) в боковике" };
  }
  if ((independentHtfTrend === "LONG" || independentHtfTrend === "SHORT") && workingSetup.direction === independentHtfTrend) {
    return { counter: null, blockReason: `совпадает с независимым трендом HTF (${independentHtfTrend})` };
  }

  const wState = workingSetup.permission?.state;
  const wStage = workingSetup.stateProgression?.stage;
  if (wState === "EXPIRED" || wStage === "EXPIRED" || wStage === "STOP") {
    return { counter: null, blockReason: `рабочий сетап ${wState === "EXPIRED" ? "EXPIRED" : wStage}` };
  }
  if (wState === "DEGRADED") {
    return { counter: null, blockReason: "DEGRADED (< 50 свечей)" };
  }

  const barsElapsed = opts.barsElapsed ?? workingSetup.stateProgression?.barsSinceEntry ?? 0;
  const maxBars = opts.maxCounterBars ?? 24;

  // -------------------------------------------------------------------------
  // KILL-SWITCH CHECKS FOR COUNTER
  // -------------------------------------------------------------------------
  // 1) Trend entry filled
  const trendFilled =
    trend.status === "IN_POSITION" ||
    trendRaw.stateProgression?.stage === "ST1" ||
    trendRaw.stateProgression?.stage === "TP1" ||
    trendRaw.stateProgression?.stage === "TP2" ||
    trendRaw.stateProgression?.stage === "TRAIL" ||
    trendRaw.cllSetup?.status === "ST1_ACTIVE" ||
    trendRaw.cllSetup?.status === "TP1_HIT" ||
    trendRaw.cllSetup?.status === "TP2_HIT" ||
    trendRaw.cllSetup?.status === "TRAIL";
  if (trendFilled) {
    return { counter: null, blockReason: "kill-switch: вход ТРЕНД заполнен" };
  }

  // 2) Master BOS in trend direction
  const masterBosTriggered =
    opts.masterBosDirection === trend.direction ||
    propContext?.masterBosDirection === trend.direction ||
    (propContext?.masterBosTriggered === true &&
      ((trend.direction === "LONG" && propContext?.masterStructure?.trend === "BULLISH") ||
        (trend.direction === "SHORT" && propContext?.masterStructure?.trend === "BEARISH")));
  if (masterBosTriggered) {
    return { counter: null, blockReason: `kill-switch: BOS мастера (${trend.timeframe.toUpperCase()}) по тренду` };
  }

  // 3) Current price entered trend's supply/demand entryZone
  const zoneLo = Math.min(trend.entryZone[0], trend.entryZone[1]);
  const zoneHi = Math.max(trend.entryZone[0], trend.entryZone[1]);
  if (spot >= zoneLo && spot <= zoneHi) {
    return { counter: null, blockReason: `kill-switch: цена в зоне входа ТРЕНД (${zoneLo.toFixed(1)}–${zoneHi.toFixed(1)})` };
  }

  // 4) Session ended / expired / weekend
  const utcDay = new Date(opts.now ?? Date.now()).getUTCDay();
  if (opts.sessionEnded || barsElapsed >= maxBars || utcDay === 0 || utcDay === 6) {
    return { counter: null, blockReason: "kill-switch: конец сессии или истекло время" };
  }

  // -------------------------------------------------------------------------
  // GATE (a): Цена у реального пула мастера
  // LONG counter -> PW / VAL / EQL / PDL / ASIA_L / sessionLow
  // SHORT counter -> CW / VAH / EQH / PDH / ASIA_H / sessionHigh
  // -------------------------------------------------------------------------
  const cDir = workingSetup.direction;
  const isLong = cDir === "LONG";
  const atr = Math.max(0.1, workingSetup.atr || Math.abs(workingSetup.entryMid - workingSetup.sl));
  const poolProximity = Math.max(1.2 * atr, 0.015 * spot);

  const masterPools: StructuralPoint[] = [];
  const vp = propContext?.volumeProfile || workingSetup.vp;
  const sess = propContext?.sessionLevels;
  const liqPools = propContext?.liquidityPools || [];

  if (isLong) {
    if (gex?.putWall && isFinite(gex.putWall)) masterPools.push({ price: Number(gex.putWall), label: "PW", kind: "PW" });
    if (vp?.val && isFinite(vp.val)) masterPools.push({ price: Number(vp.val), label: "VAL", kind: "VAL" });
    if (sess?.pdl && isFinite(sess.pdl)) masterPools.push({ price: Number(sess.pdl), label: "PDL", kind: "PDL" });
    if (sess?.asia?.low && isFinite(sess.asia.low)) masterPools.push({ price: Number(sess.asia.low), label: "ASIA_L", kind: "SESSION_LOW" });
    if (sess?.london?.low && isFinite(sess.london.low)) masterPools.push({ price: Number(sess.london.low), label: "LONDON_L", kind: "SESSION_LOW" });
    if (sess?.ny?.low && isFinite(sess.ny.low)) masterPools.push({ price: Number(sess.ny.low), label: "NY_L", kind: "SESSION_LOW" });
    if (sess?.currentDayLow && isFinite(sess.currentDayLow)) masterPools.push({ price: Number(sess.currentDayLow), label: "SessionLow", kind: "SESSION_LOW" });
    for (const p of liqPools) {
      if (p && isFinite(p.price) && (p.type === "EQL" || p.type === "PDL" || p.type === "ASIA_L" || p.type === "LONDON_L")) {
        masterPools.push({ price: Number(p.price), label: p.type, kind: p.type });
      }
    }
  } else {
    if (gex?.callWall && isFinite(gex.callWall)) masterPools.push({ price: Number(gex.callWall), label: "CW", kind: "CW" });
    if (vp?.vah && isFinite(vp.vah)) masterPools.push({ price: Number(vp.vah), label: "VAH", kind: "VAH" });
    if (sess?.pdh && isFinite(sess.pdh)) masterPools.push({ price: Number(sess.pdh), label: "PDH", kind: "PDH" });
    if (sess?.asia?.high && isFinite(sess.asia.high)) masterPools.push({ price: Number(sess.asia.high), label: "ASIA_H", kind: "SESSION_HIGH" });
    if (sess?.london?.high && isFinite(sess.london.high)) masterPools.push({ price: Number(sess.london.high), label: "LONDON_H", kind: "SESSION_HIGH" });
    if (sess?.ny?.high && isFinite(sess.ny.high)) masterPools.push({ price: Number(sess.ny.high), label: "NY_H", kind: "SESSION_HIGH" });
    if (sess?.currentDayHigh && isFinite(sess.currentDayHigh)) masterPools.push({ price: Number(sess.currentDayHigh), label: "SessionHigh", kind: "SESSION_HIGH" });
    for (const p of liqPools) {
      if (p && isFinite(p.price) && (p.type === "EQH" || p.type === "PDH" || p.type === "ASIA_H" || p.type === "LONDON_H")) {
        masterPools.push({ price: Number(p.price), label: p.type, kind: p.type });
      }
    }
  }

  const nearMasterPool = masterPools
    .filter(pt => Math.abs(pt.price - spot) <= poolProximity || Math.abs(pt.price - workingSetup.entryMid) <= poolProximity)
    .sort((a, b) => Math.abs(a.price - spot) - Math.abs(b.price - spot))[0];

  if (!nearMasterPool) {
    const expectedList = isLong ? "PW/VAL/EQL/PDL/SessionLow" : "CW/VAH/EQH/PDH/SessionHigh";
    return { counter: null, blockReason: `нет пула мастера рядом (${expectedList})` };
  }

  // -------------------------------------------------------------------------
  // GATE (c): L4 дивергенция дельты ИЛИ поглощение
  // -------------------------------------------------------------------------
  const of = propContext?.orderFlow;
  const l4Layer = (workingSetup.permission?.allLayers || []).find(l => l.id === "L4");
  const ofHasDiv = isLong ? of?.deltaDivergence === "BULLISH" : of?.deltaDivergence === "BEARISH";
  const ofHasAbs = isLong ? of?.absorption?.side === "BUY" : of?.absorption?.side === "SELL";
  const l4LayerConfirm = Boolean(
    l4Layer?.active &&
    l4Layer.bias === cDir &&
    /диверг|поглощ|absorption|divergence|cvd/i.test(l4Layer.rationale || "")
  );

  const hasL4Confirmation = Boolean(ofHasDiv || ofHasAbs || l4LayerConfirm);
  if (!hasL4Confirmation) {
    return { counter: null, blockReason: "нет L4 дивергенции дельты или поглощения" };
  }

  // -------------------------------------------------------------------------
  // GATE (b): Режим GEX (+GEX разрешён, -GEX только скальп с L4)
  // -------------------------------------------------------------------------
  const gexRegimeRaw = String(gex?.netGexRegime || gex?.regime || "").toUpperCase();
  const isNegativeGex =
    gexRegimeRaw.includes("NEGATIVE") ||
    gexRegimeRaw.includes("-GAMMA") ||
    gexRegimeRaw.includes("-GEX") ||
    (typeof gex?.netGexTotal === "number" && gex.netGexTotal < 0);

  const hasL4Active = Boolean(hasL4Confirmation && (l4Layer ? l4Layer.active : true));
  if (isNegativeGex && !hasL4Active) {
    return { counter: null, blockReason: "-GEX требует активного L4 Order Flow" };
  }
  const counterIsScalp = isNegativeGex || Boolean(workingSetup.isScalpMode);

  // -------------------------------------------------------------------------
  // GATE (d): TP1 = ближайший реальный >= 1.5R, TP2 = первое препятствие мастера (cap)
  //           если до cap < 1.5R -> counter = null
  // -------------------------------------------------------------------------
  const entryMid = workingSetup.entryMid;
  const sl = workingSetup.sl;
  const riskR = Math.max(0.1, Math.abs(entryMid - sl));

  // Первое препятствие мастера в сторону цели контртренда
  const obstacleCandidates: Array<{ price: number; label: string }> = [];
  const pushObstacle = (price: any, label: string) => {
    const n = Number(price);
    if (!isFinite(n) || n <= 0) return;
    if (isLong && n > entryMid) obstacleCandidates.push({ price: n, label });
    if (!isLong && n < entryMid) obstacleCandidates.push({ price: n, label });
  };

  pushObstacle(gex?.maxPain, "Magnet");
  pushObstacle(gex?.gammaFlip, "Flip");
  pushObstacle(vp?.poc, "POC");
  if (isLong) {
    pushObstacle(gex?.callWall, "CW");
    pushObstacle(trend.entryZone[0], `Зона ТРЕНД ${trend.timeframe.toUpperCase()}`);
    pushObstacle(trend.entryMid, `Вход ТРЕНД ${trend.timeframe.toUpperCase()}`);
  } else {
    pushObstacle(gex?.putWall, "PW");
    pushObstacle(trend.entryZone[1], `Зона ТРЕНД ${trend.timeframe.toUpperCase()}`);
    pushObstacle(trend.entryMid, `Вход ТРЕНД ${trend.timeframe.toUpperCase()}`);
  }

  obstacleCandidates.sort((a, b) =>
    isLong ? a.price - b.price : b.price - a.price
  );

  // Cap: первое существенное препятствие мастера >= entryMid (для LONG) / <= entryMid (для SHORT)
  const capCandidate = obstacleCandidates[0] || null;
  const capPrice = capCandidate ? Number(capCandidate.price.toFixed(2)) : null;

  if (capPrice !== null) {
    const distCapR = Math.abs(capPrice - entryMid) / riskR;
    if (distCapR < 1.5 - 1e-6) {
      return {
        counter: null,
        blockReason: `до cap ${capCandidate!.label} (${capPrice.toFixed(1)}) ${distCapR.toFixed(2)}R < 1.5R`
      };
    }
  }

  // Находим ближайший реальный уровень для TP1 (>= 1.5R и <= cap)
  const minTp1Price = isLong ? entryMid + 1.5 * riskR : entryMid - 1.5 * riskR;
  const allReal = collectStructuralLevels(gex, propContext, workingSetup);
  const validRealTp1 = allReal
    .filter(pt => {
      if (isLong) {
        if (pt.price < minTp1Price - 1e-4) return false;
        if (capPrice !== null && pt.price > capPrice + 1e-4) return false;
        return true;
      } else {
        if (pt.price > minTp1Price + 1e-4) return false;
        if (capPrice !== null && pt.price < capPrice - 1e-4) return false;
        return true;
      }
    })
    .sort((a, b) => (isLong ? a.price - b.price : b.price - a.price));

  let tp1Price = workingSetup.tp1?.price ?? minTp1Price;
  let tp1Tag = stripDuplicateRFromTag(workingSetup.tp1?.tag) || "[1.5R]";

  if (validRealTp1.length > 0) {
    // Выбираем ближайший реальный уровень >= 1.5R (предпочтительно строго до cap, чтобы TP2 = cap)
    const strictlyBeforeCap = capPrice !== null
      ? validRealTp1.find(pt => (isLong ? pt.price < capPrice - 0.1 * atr : pt.price > capPrice + 0.1 * atr))
      : validRealTp1[0];
    const chosen = strictlyBeforeCap || validRealTp1[0];
    tp1Price = chosen.price;
    tp1Tag = `[${chosen.label}]`;
  } else {
    // Проверяем рабочий TP1, если он попадает в [1.5R, cap]
    if (isLong) {
      tp1Price = Math.max(minTp1Price, tp1Price);
      if (capPrice !== null && tp1Price > capPrice) tp1Price = minTp1Price;
    } else {
      tp1Price = Math.min(minTp1Price, tp1Price);
      if (capPrice !== null && tp1Price < capPrice) tp1Price = minTp1Price;
    }
  }

  const tp1R = Number((Math.abs(tp1Price - entryMid) / riskR).toFixed(2));
  if (tp1R < 1.5 - 1e-4) {
    return { counter: null, blockReason: `TP1 ${tp1R.toFixed(2)}R < 1.5R` };
  }

  const tp1: ConfluenceTarget = {
    price: Number(tp1Price.toFixed(2)),
    tag: tp1Tag,
    r: tp1R,
    isHit: workingSetup.tp1?.isHit
  };

  // TP2 = первое препятствие мастера (cap), но в -GEX скальпе TP2 скрыт и никогда не выходит за cap
  let tp2: ConfluenceTarget | null = null;
  if (!counterIsScalp) {
    const capSafe = (price: number) =>
      capPrice === null ? true : (isLong ? price <= capPrice + 1e-4 : price >= capPrice - 1e-4);

    const tp2Obstacle = obstacleCandidates.find(ob =>
      capSafe(ob.price) &&
      (isLong ? ob.price > tp1.price + Math.max(0.05, 0.05 * atr) : ob.price < tp1.price - Math.max(0.05, 0.05 * atr))
    ) || (capCandidate && capSafe(capCandidate.price) ? capCandidate : null);

    if (tp2Obstacle && ((isLong && tp2Obstacle.price > tp1.price) || (!isLong && tp2Obstacle.price < tp1.price))) {
      const p2 = Number(tp2Obstacle.price.toFixed(2));
      tp2 = {
        price: p2,
        tag: `[cap ${tp2Obstacle.label}]`,
        r: Number((Math.abs(p2 - entryMid) / riskR).toFixed(2))
      };
    } else if (workingSetup.tp2 && ((isLong && workingSetup.tp2.price > tp1.price) || (!isLong && workingSetup.tp2.price < tp1.price))) {
      const p2 = capPrice !== null
        ? (isLong ? Math.min(capPrice, workingSetup.tp2.price) : Math.max(capPrice, workingSetup.tp2.price))
        : workingSetup.tp2.price;
      if ((isLong && p2 > tp1.price) || (!isLong && p2 < tp1.price)) {
        tp2 = {
          price: Number(p2.toFixed(2)),
          tag: stripDuplicateRFromTag(workingSetup.tp2.tag) || "[TP2]",
          r: Number((Math.abs(p2 - entryMid) / riskR).toFixed(2))
        };
      }
    }
  }

  if (!validateLadderInvariant(cDir, entryMid, sl, tp1.price, tp2?.price ?? null, null)) {
    return { counter: null, blockReason: "нарушен инвариант лестницы контртренда" };
  }

  const expiryLabel = schedule?.usOpenMsk && schedule?.usCloseMsk
    ? `Конец сессии (${schedule.usOpenMsk}–${schedule.usCloseMsk} МСК) / ${maxBars} баров`
    : `До конца сессии / ${maxBars} баров`;

  const killSwitchText = `вход ТРЕНД (${trend.entryZone[0].toFixed(1)}–${trend.entryZone[1].toFixed(1)}), BOS ${trend.timeframe.toUpperCase()} ${trend.direction}`;
  const triggerDistanceAtr = Number((Math.abs(spot - entryMid) / atr).toFixed(2));

  return {
    blockReason: null,
    counter: {
      planId: `COUNTER_${workingSetup.symbol}_${workingSetup.timeframe}_${cDir}_${anchorBarTime}`,
      role: "COUNTER",
      status: counterIsScalp ? "SCALP" : (wState === "IN_POSITION" ? "IN_POSITION" : "CONDITIONAL"),
      timeframe: workingSetup.timeframe,
      direction: cDir,
      size: 0.5,
      badge: `КОНТРТРЕНД ½ [${nearMasterPool.label}]`,
      style: "dashed_cyan",
      visibility: "ghost",
      entryZone: [Number(workingSetup.entryZone[0].toFixed(2)), Number(workingSetup.entryZone[1].toFixed(2))],
      entryMid: Number(entryMid.toFixed(2)),
      sl: Number(sl.toFixed(2)),
      managedSl: Number(workingSetup.managedSl.toFixed(2)),
      riskR: Number(riskR.toFixed(2)),
      atr: Number(atr.toFixed(2)),
      tp1,
      tp2,
      tp3: null,
      cap: capPrice,
      capLabel: capCandidate ? `${capCandidate.label} ${capPrice?.toFixed(1)}` : null,
      anchorBarTime,
      barsElapsed,
      maxBars,
      expiryLabel,
      killSwitchCondition: killSwitchText,
      permissionState: counterIsScalp ? "SCALP" : wState,
      score: workingSetup.permission.score,
      activeLayers: workingSetup.permission.activeLayers || [],
      planB: null,
      poolsChips: (workingSetup.poolsChips || []).slice(0, 4),
      triggerDistanceAtr,
      isScalpMode: counterIsScalp
    }
  };
}

/**
 * Dual-Plan Protocol: computeDualPlan(setupsByTf, gex, propContext, schedule, opts?)
 * - trend: старший валидный (TRADEABLE/CONDITIONAL/IN_POSITION) с target-валидностью (TP1 >=1.5R, cap CW+1ATR/PW-1ATR); иначе WAIT.
 * - counter: рабочий ТФ противоположного направления при прохождении всех 5 ворот и отсутствии kill-switch.
 * - anti-repaint: геометрия фиксируется по planId + anchorBarTime и пересматривается только при смене закрытого бара со структурой, SL, kill-switch или expiry.
 */
export function computeDualPlan(
  setupsByTf: Partial<Record<string, UnifiedForecastResult | null>>,
  gex: any = null,
  propContext: any = null,
  schedule?: SessionSchedule,
  opts: ComputeDualPlanOptions = {}
): DualPlanResult {
  const workingTfLower = (opts.workingTimeframe || "").toLowerCase();
  const workingRank = opts.workingTimeframe ? getTfRank(opts.workingTimeframe) : 99;
  const orderedKeys = Object.keys(setupsByTf)
    .filter(
      k =>
        setupsByTf[k] != null &&
        (!opts.workingTimeframe ||
          k.toLowerCase() === workingTfLower ||
          getTfRank(k) <= workingRank)
    )
    .sort((a, b) => getTfRank(a) - getTfRank(b));

  const firstSetup = orderedKeys.length > 0 ? setupsByTf[orderedKeys[0]]! : null;
  const symbol = opts.symbol || firstSetup?.symbol || "XAUUSD";
  const workingTf = opts.workingTimeframe || orderedKeys[orderedKeys.length - 1] || "15m";
  const workingSetup = setupsByTf[workingTf] || firstSetup;
  const spot =
    opts.currentPrice ??
    (gex?.spotPrice && isFinite(gex.spotPrice) ? Number(gex.spotPrice) : undefined) ??
    workingSetup?.entryMid ??
    firstSetup?.entryMid ??
    0;

  const anchorBarTime = opts.anchorBarTime ?? workingSetup?.timestamp ?? firstSetup?.timestamp ?? (opts.now ?? Date.now());
  const now = opts.now ?? anchorBarTime;
  const resolvedSchedule = schedule ?? getSessionSchedule(new Date(now));
  const cacheScope = opts.cacheScope || "default";
  const lockKey = `${cacheScope}::${symbol}_${workingTf}`;
  pruneMapByTtl(dualPlanGeometryLockMap, now);
  const locked = !opts.skipAntiRepaint ? dualPlanGeometryLockMap.get(lockKey) : undefined;

  // Независимое определение тренда старшего ТФ (свинги HH/HL + наклон EMA(50))
  const independentHtfTrend: "LONG" | "SHORT" | "SIDEWAYS" | null =
    opts.htfTrendFilter !== undefined
      ? opts.htfTrendFilter
      : opts.htfCandles && opts.htfCandles.length >= 20
      ? computeIndependentTrendFilter(opts.htfCandles).direction
      : propContext?.masterStructure?.trend === "BULLISH"
      ? "LONG"
      : propContext?.masterStructure?.trend === "BEARISH"
      ? "SHORT"
      : null;

  const effectiveGex = resolveGexQuality(gex) === "live" ? gex : null;

  let htfTrend: DualPlanLadder | null = null;
  let htfTrendRaw: UnifiedForecastResult | null = null;
  let lastRejectReason = "нет валидного HTF сетапа";

  for (const tfKey of orderedKeys) {
    const candidate = setupsByTf[tfKey];
    if (!candidate) continue;
    const res = validateAndCapTrendSetup(candidate, effectiveGex, propContext, spot, anchorBarTime);
    if (res.valid) {
      htfTrend = res.ladder;
      htfTrendRaw = candidate;
      break;
    } else {
      lastRejectReason = `${tfKey.toUpperCase()}: ${"reason" in res ? res.reason : "отклонено"}`;
    }
  }

  let selectedTrend: DualPlanLadder | null = htfTrend;
  let selectedTrendRaw: UnifiedForecastResult | null = htfTrendRaw;

  const workingRes = workingSetup
    ? validateAndCapTrendSetup(workingSetup, effectiveGex, propContext, spot, anchorBarTime)
    : null;

  if (workingSetup && workingRes?.valid && (!htfTrend || workingRes.ladder.direction === htfTrend.direction)) {
    selectedTrend = workingRes.ladder;
    selectedTrendRaw = workingSetup;
  } else if (htfTrend && opts.workingTimeframe) {
    const nearestAlignedKeys = orderedKeys
      .filter(k => getTfRank(k) < workingRank)
      .sort((a, b) => getTfRank(b) - getTfRank(a));
    for (const tfKey of nearestAlignedKeys) {
      const candidate = setupsByTf[tfKey];
      if (!candidate) continue;
      const res = validateAndCapTrendSetup(candidate, effectiveGex, propContext, spot, anchorBarTime);
      if (res.valid && res.ladder.direction === htfTrend.direction) {
        selectedTrend = res.ladder;
        selectedTrendRaw = candidate;
        break;
      }
    }
  } else if (workingSetup && workingSetup.timeframe.toLowerCase() === workingTfLower && !htfTrend && workingRes && !workingRes.valid) {
    lastRejectReason = `${workingSetup.timeframe.toUpperCase()}: ${"reason" in workingRes ? workingRes.reason : "отклонено"}`;
  }

  let trend: DualPlanLadder | DualPlanWaitTrend;
  if (selectedTrend) {
    trend = selectedTrend;
  } else {
    const refTf = setupsByTf[workingTf] ? workingTf : (orderedKeys[0] || workingTf || "1h");
    trend = {
      planId: `TREND_${symbol}_${refTf}_WAIT_${anchorBarTime}`,
      role: "TREND",
      status: "WAIT",
      timeframe: refTf,
      direction: "NONE",
      size: 0,
      badge: `ТРЕНД ${refTf.toUpperCase()} WAIT`,
      reason: lastRejectReason,
      anchorBarTime
    };
  }

  // Наблюдение: CONDITIONAL при S < 0.70 с направлением (не торгуется, только маркер наблюдения)
  let observation: DualPlanObservation | null = null;
  if (
    trend.status === "WAIT" &&
    workingSetup &&
    workingSetup.permission?.state === "CONDITIONAL" &&
    (workingSetup.permission?.score ?? 0) < 0.70 &&
    (workingSetup.direction === "LONG" || workingSetup.direction === "SHORT") &&
    Number.isFinite(workingSetup.entryMid)
  ) {
    observation = {
      direction: workingSetup.direction,
      timeframe: workingSetup.timeframe,
      score: workingSetup.permission.score,
      entryZone: workingSetup.entryZone,
      entryMid: workingSetup.entryMid,
      atr: workingSetup.atr,
      reason: `Наблюдение: S=${workingSetup.permission.score.toFixed(2)} < 0.70`
    };
  }

  // 2. Выбираем рабочий ТФ для контртренда (противоположное направление)
  let counterCandidateSetup: UnifiedForecastResult | null = workingSetup || null;
  if (trend.status !== "WAIT" && orderedKeys.length > 1) {
    if (workingSetup && workingSetup.timeframe !== trend.timeframe && workingSetup.direction !== trend.direction) {
      counterCandidateSetup = workingSetup;
    } else {
      const oppSetup = [...orderedKeys]
        .reverse()
        .map(k => setupsByTf[k])
        .find(s => s && s.timeframe !== trend.timeframe && s.direction !== "NONE" && s.direction !== trend.direction);
      counterCandidateSetup = oppSetup || workingSetup;
    }
  }

  let counter: DualPlanLadder | null = null;
  let counterBlockReason: string | null = null;

  if (trend.status === "WAIT") {
    counterBlockReason = `ТРЕНД в режиме WAIT (${trend.reason})`;
  } else if (!counterCandidateSetup) {
    counterBlockReason = "нет данных рабочего ТФ";
  } else if (counterCandidateSetup.timeframe === trend.timeframe && orderedKeys.length === 1) {
    counterBlockReason = "требуется отдельный рабочий ТФ для контртренда";
  } else {
    const evalRes = evaluateCounterPlan(
      trend,
      selectedTrendRaw!,
      counterCandidateSetup,
      effectiveGex,
      propContext,
      resolvedSchedule,
      spot,
      anchorBarTime,
      { ...opts, now },
      independentHtfTrend
    );
    counter = evalRes.counter;
    counterBlockReason = evalRes.blockReason;
  }

  // 3. АНТИ-ПЕРИРИСОВКА: Фиксация геометрии по planId + anchorBarTime
  if (locked && !opts.skipAntiRepaint) {
    const lockedTrendDir = locked.trend.direction;
    const lockedTrendStatus = locked.trend.status;
    const lockedCounterDir = locked.counter?.direction ?? null;

    const isHitSl = (l: DualPlanLadder | null): boolean => {
      if (!l || spot <= 0) return false;
      return l.direction === "LONG" ? spot <= l.sl : spot >= l.sl;
    };

    const trendSlHit = locked.trend.status !== "WAIT" && isHitSl(locked.trend);
    const counterSlHit = isHitSl(locked.counter);
    const geometryDrift =
      anchorBarTime > locked.anchorBarTime &&
      locked.trend.status !== "WAIT" &&
      trend.status !== "WAIT" &&
      (Math.abs(trend.entryMid - locked.trend.entryMid) > 0.5 * locked.trend.atr ||
        Math.abs(trend.tp1.price - locked.trend.tp1.price) > 0.5 * locked.trend.atr ||
        Math.abs(trend.riskR - locked.trend.riskR) / Math.max(0.01, locked.trend.riskR) > 0.25);

    const barClosedAndStructureChanged =
      (anchorBarTime > locked.anchorBarTime &&
        (trend.direction !== lockedTrendDir ||
          trend.status !== lockedTrendStatus ||
          (counter?.direction ?? null) !== lockedCounterDir)) ||
      geometryDrift;

    const barsElapsed = opts.barsElapsed ?? 0;
    const counterExpired = Boolean(locked.counter && (opts.sessionEnded || barsElapsed >= (locked.counter.maxBars ?? 24)));
    const trendBecameInPosition =
      locked.trend.status !== "WAIT" &&
      trend.status === "IN_POSITION" &&
      locked.trend.status !== "IN_POSITION";
    const counterKillSwitchFired = Boolean(
      locked.counter &&
        ((!counter && Boolean(counterBlockReason?.startsWith("kill-switch"))) || trendBecameInPosition)
    );

    if (
      !trendSlHit &&
      !counterSlHit &&
      !barClosedAndStructureChanged &&
      !counterExpired
    ) {
      if (locked.trend.status !== "WAIT") {
        const atrT = Math.max(0.1, locked.trend.atr);
        const liveInPos = trend.status === "IN_POSITION" && trend.direction === locked.trend.direction;
        trend = {
          ...locked.trend,
          status: liveInPos ? "IN_POSITION" : locked.trend.status,
          permissionState: liveInPos ? "IN_POSITION" : locked.trend.permissionState,
          managedSl: liveInPos && trend.status !== "WAIT" ? trend.managedSl : locked.trend.managedSl,
          triggerDistanceAtr: Number((Math.abs(spot - locked.trend.entryMid) / atrT).toFixed(2))
        };
      } else {
        trend = locked.trend;
      }

      if (counterKillSwitchFired || trend.status === "IN_POSITION") {
        counter = null;
        if (!counterBlockReason) {
          counterBlockReason = "kill-switch: вход ТРЕНД-плана активирован";
        }
      } else if (locked.counter) {
        const atrC = Math.max(0.1, locked.counter.atr);
        counter = {
          ...locked.counter,
          triggerDistanceAtr: Number((Math.abs(spot - locked.counter.entryMid) / atrC).toFixed(2)),
          barsElapsed
        };
        counterBlockReason = null;
      }
    }
  }

  // Сохраняем/обновляем замок геометрии
  if (!opts.skipAntiRepaint) {
    const lockedAnchor =
      locked &&
      anchorBarTime === locked.anchorBarTime &&
      trend.direction === locked.trend.direction
        ? locked.anchorBarTime
        : anchorBarTime;

    dualPlanGeometryLockMap.set(lockKey, {
      planId: trend.planId,
      anchorBarTime: lockedAnchor,
      trend,
      counter,
      counterBlockReason,
      updatedAt: now
    });
  }

  // 4. Определение активной/яркой vs приглушённой (ghost) лестницы и макс 2 лестницы
  const renderable: DualPlanLadder[] = [];
  if (
    trend.status !== "WAIT" &&
    trend.permissionState !== "EXPIRED" &&
    !(trend.permissionState === "CONDITIONAL" && trend.score < 0.70)
  ) {
    renderable.push(trend);
  }
  if (
    counter &&
    counter.permissionState !== "EXPIRED"
  ) {
    renderable.push(counter);
  }

  let activeRole: "TREND" | "COUNTER" | null = null;
  if (renderable.length === 1) {
    renderable[0].visibility = "bright";
    activeRole = renderable[0].role;
  } else if (renderable.length === 2) {
    const tLadder = renderable[0];
    const cLadder = renderable[1];
    if (tLadder.status === "IN_POSITION") {
      tLadder.visibility = "bright";
      cLadder.visibility = "ghost";
      activeRole = "TREND";
    } else if (cLadder.status === "IN_POSITION" || cLadder.triggerDistanceAtr < tLadder.triggerDistanceAtr) {
      cLadder.visibility = "bright";
      tLadder.visibility = "ghost";
      activeRole = "COUNTER";
    } else {
      tLadder.visibility = "bright";
      cLadder.visibility = "ghost";
      activeRole = "TREND";
    }
  }

  const finalLadders = renderable.slice(0, 2);

  // 5. Формирование баннера (<= 4 пулов, 1 R-лейбл, честный ADR)
  const rawPoolsChips =
    (trend.status !== "WAIT" && trend.poolsChips.length > 0 ? trend.poolsChips : null) ||
    workingSetup?.poolsChips ||
    [];
  const bannerPoolsChips = rawPoolsChips.slice(0, 4);

  const adrObj = propContext?.adr ?? workingSetup?.adr ?? firstSetup?.adr ?? null;
  const adrText = formatAdrLabel(adrObj);

  const trendRow =
    trend.status === "WAIT"
      ? `ТРЕНД ${trend.timeframe.toUpperCase()} WAIT (${trend.reason})`
      : `ТРЕНД ${trend.timeframe.toUpperCase()} ${trend.direction} | Вход ${trend.entryMid.toFixed(1)} | SL ${trend.sl.toFixed(1)} | TP1 ${trend.tp1.price.toFixed(1)} (+${trend.tp1.r}R)${trend.tp2 ? ` | TP2 ${trend.tp2.price.toFixed(1)}` : ""}${trend.capLabel ? ` | cap ${trend.capLabel}` : ""}`;

  const counterRow = counter
    ? `ИНТРАДЕЙ-контр ${counter.timeframe.toUpperCase()} ${counter.direction} ½ | Вход ${counter.entryMid.toFixed(1)} | SL ${counter.sl.toFixed(1)} | TP1 ${counter.tp1.price.toFixed(1)} (+${counter.tp1.r}R)${counter.capLabel ? ` | cap ${counter.capLabel}` : ""} | kill-switch: ${counter.killSwitchCondition}`
    : null;

  const counterBlockedBadge = counter
    ? null
    : `контртренд запрещён: ${counterBlockReason || "ворота не пройдены"}`;

  return {
    symbol,
    workingTimeframe: workingTf,
    timestamp: now,
    anchorBarTime,
    spot: Number(spot.toFixed(2)),
    trend,
    counter,
    counterBlockReason,
    activeRole,
    ladders: finalLadders,
    maxLadders: 2,
    htfTrendFilter: independentHtfTrend,
    observation,
    banner: {
      trendRow,
      counterRow,
      counterBlockedBadge,
      adrText,
      poolsChips: bannerPoolsChips
    }
  };
}

