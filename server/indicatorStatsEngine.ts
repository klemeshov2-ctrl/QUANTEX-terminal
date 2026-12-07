import fs from "fs";
import path from "path";
import { resolveBarOutcome } from "../src/lib/marketStructure";

export type IndicatorSetupStatus =
  | "PENDING"
  | "ACTIVE"
  | "WIN_TP1"
  | "WIN_TP2"
  | "WIN_TP3"
  | "WIN_TRAILING"
  | "BE"
  | "LOSS_SL"
  | "NOT_TRIGGERED"
  | "MISSED_ENTRY"
  | "EXPIRED";

export type IndicatorSetupTier = "A" | "B" | "CT" | "SCENARIO_1" | "SCENARIO_2" | "SCENARIO_3";

export interface IndicatorSetupItem {
  id: string;
  key: string; // e.g. "XAUUSD_15m"
  ticker: string; // "XAUUSD", "BTCUSDT", "MOEX_GOLD", etc.
  timeframe: string; // "5m", "15m", "30m", "1h", "4h", "1d"
  setupName: string; // e.g. "Лоренцевский ML + Zero-Flip", "OTE 0.618 + FVG", "Call Wall Отскок", "Put Wall Защита", "Импульсный Консенсус 5TF", "План Б (Реверс при сломе SL)"
  direction: "LONG" | "SHORT";
  status: IndicatorSetupStatus;
  tier?: IndicatorSetupTier;
  entryPrice: number;
  tp1: number;
  tp2: number;
  tp3: number;
  initialSl: number;
  activeTrailingSl: number;
  trailingStageStr: string;
  entryTriggered?: boolean; // сработала ли точка входа
  tp1Hit?: boolean; // сработал ли тейк 1
  tp2Hit?: boolean; // сработал ли тейк 2
  tp3Hit?: boolean; // сработал ли тейк 3
  slHit?: boolean; // сработал ли стоп-лосс
  trailingHit?: boolean; // сработал ли трейлинг-стоп
  exitReason?: "TP1" | "TP2" | "TP3" | "BE" | "TRAILING" | "SL" | "NOT_TRIGGERED" | "MISSED_ENTRY" | "EXPIRED";
  behaviorNote?: string; // как индикатор себя вел в данной ситуации (отскок, свип, срыв, реверс План Б)
  exitPrice?: number;
  exitTimestamp?: number;
  exitTimeMsk?: string;
  pnlPercent?: number;
  pnlR?: number;
  probability: number;
  createdAt: string;
  anchorCandleTime?: number;
  createdTimestamp: number;
  timeMsk: string;
  dateMsk: string;
  highestPriceSinceStart?: number;
  lowestPriceSinceStart?: number;
  barsHeld?: number;
  leg1Hit?: boolean;
  leg2Hit?: boolean;
  leg3Hit?: boolean;
  isPlanBActive?: boolean;
  counterTrend?: boolean;
  lockRole?: string;
  bundleKey?: string;
  linkedSetupId?: string;
  expirationReason?: string;
  notes?: string;
  activeLayers?: UnifiedLayerId[];
}

function tfToSecServer(tf: string): number {
  switch ((tf || "").toLowerCase()) {
    case "1m": return 60;
    case "3m": return 180;
    case "5m": return 300;
    case "15m": return 900;
    case "30m": return 1800;
    case "1h": return 3600;
    case "2h": return 7200;
    case "4h": return 14400;
    case "1d": return 86400;
    case "1w": return 604800;
    default: return 900;
  }
}

export interface IndicatorTickerMetric {
  ticker: string;
  total: number;
  pending: number;
  wins: number;
  losses: number;
  notTriggered?: number;
  winRate: number; // e.g. 78.5%
  pnlPercent: number; // e.g. +24.6%
  profitFactor: number;
  avgR: number;
}

export function wilsonConfidenceInterval(
  wins: number,
  n: number,
  z: number = 1.96
): { lower: number; upper: number } {
  if (!Number.isFinite(n) || n <= 0) {
    return { lower: 0, upper: 0 };
  }
  const safeWins = Math.max(0, Math.min(n, wins));
  const p = safeWins / n;
  const z2 = z * z;
  const denom = 1 + z2 / n;
  const center = (p + z2 / (2 * n)) / denom;
  const margin = (z * Math.sqrt((p * (1 - p) + z2 / (4 * n)) / n)) / denom;
  const lower = Math.max(0, Math.min(1, center - margin));
  const upper = Math.max(0, Math.min(1, center + margin));
  return {
    lower: Math.round(lower * 1000) / 10,
    upper: Math.round(upper * 1000) / 10
  };
}

export interface TierStatSummary {
  tier: IndicatorSetupTier | string;
  n: number;
  wins: number;
  losses: number;
  be: number;
  winRate: number;
  wilsonInterval: { lower: number; upper: number };
  expectancyR: number | null;
  ci95LowR: number | null;
  ci95HighR: number | null;
  profitFactor: number | null;
  rolling100N: number;
  rolling100ExpectancyR: number | null;
  rolling100Ci95HighR: number | null;
  autoHidden: boolean;
  summaryText: string;
}

export interface IndicatorOverallStats {
  totalSetups: number;
  activePending: number;
  n: number;
  winLossN: number;
  totalWins: number;
  totalLosses: number;
  totalBe: number;
  totalNotTriggered: number;
  totalExpired: number;
  winRate: number; // % строго WIN_* / (WIN_* + LOSS_*)
  wilsonLower: number;
  wilsonUpper: number;
  wilsonInterval: { lower: number; upper: number };
  profitFactor: number;
  avgRMultiple: number; // R
  expectancyR: number; // среднее pnlR по всем закрытым сделкам (вкл. BE)
  maxDrawdownR: number; // максимальная просадка в R по хронологии
  totalPnLPercent: number; // %
  maxConsecutiveWins: number;
  maxConsecutiveLosses: number;
  byTicker: Record<string, IndicatorTickerMetric>;
  byTimeframe: Record<string, {
    timeframe: string;
    total: number;
    pending: number;
    wins: number;
    losses: number;
    notTriggered: number;
    winRate: number;
    pnlPercent: number;
    profitFactor: number;
    avgR: number;
    description?: string;
  }>;
  bySetupType: Record<string, {
    setupName: string;
    total: number;
    wins: number;
    losses: number;
    winRate: number;
    pnlPercent: number;
  }>;
  byTier: Record<IndicatorSetupTier, TierStatSummary>;
  recentCompleted: IndicatorSetupItem[];
  scenarioCalibration?: {
    bucketLabel: string;
    minScore: number;
    maxScore: number;
    sampleSize: number;
    wins: number;
    historicalFrequencyPct: number | null;
  }[];
}

const DATA_DIR = path.resolve(process.cwd(), "data");
const INDICATOR_HISTORY_FILE = path.join(DATA_DIR, "indicator-setups-history.json");

if (!fs.existsSync(DATA_DIR)) {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  } catch {}
}

let indicatorSetupsHistory: IndicatorSetupItem[] = [];

function loadIndicatorHistory(): void {
  try {
    if (fs.existsSync(INDICATOR_HISTORY_FILE)) {
      const raw = fs.readFileSync(INDICATOR_HISTORY_FILE, "utf-8");
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        // Исключаем любые устаревшие демонстрационные seed-записи
        indicatorSetupsHistory = parsed.filter(
          (item: any) => item && typeof item.id === "string" && !item.id.startsWith("ind_seed_")
        );
        return;
      }
    }
  } catch (err: any) {
    console.warn("Notice loading indicator setups history:", err.message);
  }

  indicatorSetupsHistory = [];
  persistIndicatorHistory();
}

let saveTimer: ReturnType<typeof setTimeout> | null = null;
function persistIndicatorHistory(): void {
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    try {
      fs.writeFileSync(INDICATOR_HISTORY_FILE, JSON.stringify(indicatorSetupsHistory, null, 2), "utf-8");
    } catch (err: any) {
      console.warn("Notice writing indicator history:", err.message);
    }
  }, 400);
}

loadIndicatorHistory();

/**
 * Строгая валидация сетапа при гидратации и сохранении (/api/indicator/setups):
 * Отбрасывает сетап, если p1Entry/p2Tp1/activeTrailingSl не isFinite, <= 0 или R:R < 1.0.
 * Допускает одиночный TP1 (без TP2), если UFE/DualPlan не нашёл вторую цель до стены.
 */
export function isValidIndicatorSetupPayload(setupPayload: any): boolean {
  if (!setupPayload || typeof setupPayload !== "object") return false;
  const fc = setupPayload?.forecast || setupPayload;
  if (!fc || typeof fc !== "object") return false;
  if (fc.status === "NO_SETUP" || fc.executionStatus === "NO_SETUP" || fc.hasValidSetup === false) {
    return false;
  }

  const p1Entry = Number(fc?.p1Entry ?? fc?.entryPrice);
  const p2Tp1 = Number(fc?.p2Tp1 ?? fc?.tp1);
  const rawTp2 = fc?.p3Tp2 ?? fc?.tp2;
  const p3Tp2 = rawTp2 !== undefined && rawTp2 !== null && rawTp2 !== "" ? Number(rawTp2) : 0;
  const activeTrailingSl = Number(fc?.activeTrailingSl ?? fc?.trailingStop ?? fc?.invalidLevelSl ?? fc?.stopLoss ?? fc?.initialSl);

  if (
    !Number.isFinite(p1Entry) ||
    !Number.isFinite(p2Tp1) ||
    !Number.isFinite(activeTrailingSl)
  ) {
    return false;
  }

  if (p2Tp1 <= 0 || p1Entry <= 0 || activeTrailingSl <= 0) {
    return false;
  }

  if (Number.isFinite(p3Tp2) && p3Tp2 > 0 && Math.abs(p2Tp1 - p3Tp2) < 0.01) {
    return false;
  }

  const baseSl =
    Number.isFinite(Number(fc?.invalidLevelSl)) && Number(fc?.invalidLevelSl) > 0
      ? Number(fc.invalidLevelSl)
      : activeTrailingSl;
  const risk = Math.abs(p1Entry - baseSl);
  const rew1 = Math.abs(p2Tp1 - p1Entry);
  const calcRr1 = risk > 0 ? rew1 / risk : 0;
  const explicitRr1 = fc?.rrTp1 !== undefined && fc?.rrTp1 !== null ? Number(fc.rrTp1) : calcRr1;
  const minRequiredRr = fc?.tier === "CT" ? 0.8 : 1.0;

  if (!Number.isFinite(explicitRr1) || explicitRr1 < minRequiredRr || calcRr1 < minRequiredRr - 1e-6) {
    return false;
  }

  return true;
}

/**
 * Обработчик POST /api/indicator/setups: валидирует входящие сетапы,
 * удаляет битые записи из хранилища activeIndicatorSetups (не усыновляет их) и обновляет журнал.
 */
export function handleIndicatorSetupsPost(
  store: Record<string, any>,
  body: { key?: string; item?: any; setups?: Record<string, any> }
): { accepted: number; rejected: number; count: number } {
  let accepted = 0;
  let rejected = 0;
  const { key, item, setups } = body || {};

  if (key) {
    const kStr = String(key);
    if (isValidIndicatorSetupPayload(item)) {
      store[kStr] = item;
      recordOrUpdateIndicatorSetup(kStr, item);
      accepted++;
    } else {
      delete store[kStr];
      rejected++;
    }
  } else if (setups && typeof setups === "object") {
    for (const [k, v] of Object.entries(setups)) {
      if (isValidIndicatorSetupPayload(v)) {
        store[k] = v;
        recordOrUpdateIndicatorSetup(k, v);
        accepted++;
      } else {
        delete store[k];
        rejected++;
      }
    }
  }

  // Также очищаем уже существующие битые записи в хранилище
  for (const [existingKey, existingVal] of Object.entries(store)) {
    if (!isValidIndicatorSetupPayload(existingVal)) {
      delete store[existingKey];
      rejected++;
    }
  }

  return {
    accepted,
    rejected,
    count: Object.keys(store).length
  };
}

/**
 * Record or update a setup from chart indicator evaluation.
 * Returns null if forecast does not contain real engine levels (no fabricated 3995.8 defaults).
 */
export function recordOrUpdateIndicatorSetup(key: string, setupPayload: any): IndicatorSetupItem | null {
  const cleanKeyForSplit = key.endsWith("_COUNTER") ? key.slice(0, -"_COUNTER".length) : key;
  const lastUnderscore = cleanKeyForSplit.lastIndexOf("_");
  const ticker = lastUnderscore > 0 ? cleanKeyForSplit.slice(0, lastUnderscore) : (cleanKeyForSplit || "XAUUSD");
  const timeframe = lastUnderscore > 0 ? cleanKeyForSplit.slice(lastUnderscore + 1) : "15m";
  const fc = setupPayload?.forecast || setupPayload;

  if (!isValidIndicatorSetupPayload(setupPayload)) {
    // Удаляем битые незавершённые записи для этого ключа из истории
    const anchorTime = Number(setupPayload?.anchorCandleTime || fc?.startTime || 0);
    const brokenIdx = indicatorSetupsHistory.findIndex(
      s => s.ticker === ticker && s.timeframe === timeframe &&
        (anchorTime > 0 ? s.anchorCandleTime === anchorTime : (s.status === "PENDING" || s.status === "ACTIVE")) &&
        (!Number.isFinite(s.tp1) || s.tp1 <= 0 || Math.abs(s.tp1 - s.tp2) < 0.01)
    );
    if (brokenIdx >= 0) {
      indicatorSetupsHistory.splice(brokenIdx, 1);
      persistIndicatorHistory();
    }
    return null;
  }

  const rawEntry = Number(fc?.p1Entry ?? fc?.entryPrice);
  const rawTp1 = Number(fc?.p2Tp1 ?? fc?.tp1);
  const rawTp2Val = Number(fc?.p3Tp2 ?? fc?.tp2);
  const hasDistinctTp2 = Number.isFinite(rawTp2Val) && rawTp2Val > 0 && Math.abs(rawTp1 - rawTp2Val) >= 0.01;
  const rawTp2 = hasDistinctTp2 ? rawTp2Val : rawTp1;
  const rawSl = Number(fc?.invalidLevelSl ?? fc?.activeTrailingSl ?? fc?.trailingStop ?? fc?.stopLoss ?? fc?.initialSl);

  if (
    !Number.isFinite(rawEntry) || rawEntry <= 0 ||
    !Number.isFinite(rawTp1) || rawTp1 <= 0 ||
    !Number.isFinite(rawSl) || rawSl <= 0
  ) {
    return null;
  }

  const now = new Date();
  const timeMsk = new Intl.DateTimeFormat("ru-RU", { timeZone: "Europe/Moscow", hour: "2-digit", minute: "2-digit" }).format(now);
  const dateMsk = new Intl.DateTimeFormat("ru-RU", { timeZone: "Europe/Moscow", day: "2-digit", month: "2-digit", year: "numeric" }).format(now);

  const direction: "LONG" | "SHORT" =
    fc?.direction === "LONG" || fc?.direction === "SHORT"
      ? fc.direction
      : fc?.isBull === true
        ? "LONG"
        : fc?.isBull === false
          ? "SHORT"
          : rawTp1 > rawEntry
            ? "LONG"
            : "SHORT";

  const entry = rawEntry;
  const tp1 = rawTp1;
  const tp2 = rawTp2;
  const rawTp3 = Number(fc?.p5Tp3 ?? fc?.tp3);
  const tp3 = Number.isFinite(rawTp3) && rawTp3 > 0 ? rawTp3 : tp2;
  const sl = rawSl;

  // Строгая проверка иерархии уровней перед записью
  const validHierarchy =
    direction === "LONG"
      ? sl < entry && entry < tp1 && (!hasDistinctTp2 || tp1 < tp2)
      : sl > entry && entry > tp1 && (!hasDistinctTp2 || tp1 > tp2);
  if (!validHierarchy) {
    return null;
  }

  const rawActiveSl = Number(fc?.activeTrailingSl);
  const activeSl = Number.isFinite(rawActiveSl) && rawActiveSl > 0 ? rawActiveSl : sl;
  const trailingStr = fc?.trailingStageStr || "🛡️ Начальный SL";
  const rawProb = Number(fc?.probability);
  const prob = Number.isFinite(rawProb) && rawProb > 0 ? rawProb : 70;

  const isTriggered = Boolean(fc?.leg1Hit ?? fc?.entryTriggered);
  const isExpiredPayload = fc?.status === "EXPIRED" || Boolean(fc?.isExpired);
  const initialStatus: IndicatorSetupStatus = isExpiredPayload
    ? "EXPIRED"
    : isTriggered
    ? "ACTIVE"
    : "PENDING";

  let existing = indicatorSetupsHistory.find(
    (s) => s.key === key && (s.status === "PENDING" || s.status === "ACTIVE")
  );
  if (existing) {
    if (isExpiredPayload) {
      existing.status = "EXPIRED";
      existing.exitReason = "EXPIRED";
      existing.expirationReason = fc?.expirationReason;
      existing.exitTimestamp = Date.now();
      existing.exitTimeMsk = `${timeMsk} МСК`;
      existing.notes = fc?.reason || fc?.statusReason || "Сетап истёк";
      persistIndicatorHistory();
      return existing;
    }

    // If direction changed or setup significantly replaced before entry was triggered:
    // Mark previous setup as NOT_TRIGGERED (сетап сменился до входа)
    const directionChanged = existing.direction !== direction;
    const entryShifted = Math.abs(existing.entryPrice - entry) / (existing.entryPrice || 1) > 0.012;
    if ((directionChanged || entryShifted) && !existing.entryTriggered) {
      existing.status = "NOT_TRIGGERED";
      existing.exitReason = "NOT_TRIGGERED";
      existing.exitTimestamp = Date.now();
      existing.exitTimeMsk = `${timeMsk} МСК`;
      existing.notes = `Сетап сменился до срабатывания точки входа (с ${existing.direction} на ${direction}). Алгоритм деактивировал старый лимитный рубеж.`;
      existing.behaviorNote = "Сетап сменился до активации: алгоритм перестроился по новому рыночному контексту";
      existing = undefined; // Proceed to create fresh setup
    } else if (existing) {
      existing.activeTrailingSl = activeSl;
      existing.trailingStageStr = trailingStr;
      existing.leg1Hit = Boolean(fc?.leg1Hit);
      existing.leg2Hit = Boolean(fc?.leg2Hit);
      existing.leg3Hit = Boolean(fc?.leg3Hit);
      existing.isPlanBActive = Boolean(fc?.isPlanBActive);
      existing.entryTriggered = Boolean(fc?.leg1Hit ?? fc?.entryTriggered ?? existing.entryTriggered);
      existing.tp1Hit = Boolean(fc?.leg2Hit ?? fc?.tp1Hit ?? existing.tp1Hit);
      existing.tp2Hit = Boolean(fc?.leg3Hit ?? fc?.tp2Hit ?? existing.tp2Hit);
      if (existing.entryTriggered && existing.status === "PENDING") {
        existing.status = "ACTIVE";
      }
      if (fc?.counterTrend !== undefined) {
        existing.counterTrend = Boolean(fc.counterTrend);
      }
      if (fc?.tier || setupPayload?.tier) {
        existing.tier = resolveSetupTier(fc?.tier ?? setupPayload?.tier, Boolean(existing.counterTrend));
      } else if (!existing.tier) {
        existing.tier = existing.counterTrend ? "CT" : "A";
      }
      if (fc?.lockRole) {
        existing.lockRole = fc.lockRole;
      }
      enforceJournalOpposingLockArbitration(existing);
      persistIndicatorHistory();
      return existing;
    }
  }

  // Classify pattern / setup type name dynamically
  let setupName = "Лоренцевский ML + GEX Wall";
  let behaviorNote = "Стандартное удержание границ торгового диапазона индикатора";
  if (fc?.isPlanBActive) {
    setupName = "План Б (Реверс при сломе SL)";
    behaviorNote = "Индикатор мгновенно перевернулся в противоход после ложного закола";
  } else if (trailingStr.includes("Трейл") || trailingStr.includes("BE+")) {
    setupName = "Импульсный Консенсус 5TF";
    behaviorNote = "Динамическое подтягивание безубытка (BE+0.15) при развитии импульса";
  } else if (prob > 86) {
    setupName = "OTE 0.618 + FVG Свип";
    behaviorNote = "Свип ликвидности FVG с подтвержденным входом в зоне OTE 0.618";
  } else if (direction === "LONG") {
    setupName = "Put Wall Защита";
    behaviorNote = "Институциональный отскок от опционной стены поддержки Put Wall";
  } else {
    setupName = "Call Wall Отскок";
    behaviorNote = "Откат от опционной стены продавцов Call Wall под давлением дилеров";
  }

  const rawActiveLayers = setupPayload?.activeLayers || fc?.activeLayers || fc?.layers;
  const normalizedActiveLayers: UnifiedLayerId[] | undefined = Array.isArray(rawActiveLayers)
    ? (rawActiveLayers
        .map((l: any) => (typeof l === "string" ? l : l?.active === false ? null : l?.id))
        .filter((id: any): id is UnifiedLayerId =>
          id === "L1" || id === "L2" || id === "L3" || id === "L4" || id === "L5" || id === "L6" || id === "L7"
        ))
    : undefined;

  const resolvedTier = resolveSetupTier(fc?.tier ?? setupPayload?.tier, Boolean(fc?.counterTrend));
  const newSetup: IndicatorSetupItem = {
    id: `ind_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`,
    key,
    ticker,
    timeframe,
    setupName: fc?.setupName || setupName,
    direction,
    status: initialStatus,
    tier: resolvedTier,
    entryPrice: entry,
    tp1,
    tp2,
    tp3,
    initialSl: sl,
    activeTrailingSl: activeSl,
    trailingStageStr: trailingStr,
    entryTriggered: isTriggered,
    tp1Hit: Boolean(fc?.leg2Hit ?? fc?.tp1Hit),
    tp2Hit: Boolean(fc?.leg3Hit ?? fc?.tp2Hit),
    tp3Hit: false,
    slHit: false,
    trailingHit: false,
    behaviorNote: fc?.behaviorNote || behaviorNote,
    probability: prob,
    createdAt: now.toISOString(),
    createdTimestamp: Date.now(),
    timeMsk: `${timeMsk} МСК`,
    dateMsk,
    leg1Hit: Boolean(fc?.leg1Hit),
    leg2Hit: Boolean(fc?.leg2Hit),
    leg3Hit: Boolean(fc?.leg3Hit),
    isPlanBActive: Boolean(fc?.isPlanBActive),
    counterTrend: Boolean(fc?.counterTrend),
    lockRole: fc?.lockRole || (fc?.counterTrend ? "ОТКАТ (контртренд, уменьшенный размер)" : "ТРЕНД"),
    expirationReason: fc?.expirationReason,
    activeLayers: normalizedActiveLayers && normalizedActiveLayers.length > 0 ? normalizedActiveLayers : undefined
  };

  indicatorSetupsHistory.unshift(newSetup);
  enforceJournalOpposingLockArbitration(newSetup);

  if (indicatorSetupsHistory.length > 500) {
    indicatorSetupsHistory.length = 500;
  }
  persistIndicatorHistory();
  return newSetup;
}

/**
 * Ensures no two open (ACTIVE / PENDING) setups for the same ticker have opposite direction
 * without marking the junior/conflicting setup as `counterTrend: true` and linking them into a single bundle.
 */
function enforceJournalOpposingLockArbitration(target: IndicatorSetupItem): void {
  if (target.status !== "ACTIVE" && target.status !== "PENDING") return;

  const openForTicker = indicatorSetupsHistory.filter(
    (s) => s.ticker === target.ticker && (s.status === "ACTIVE" || s.status === "PENDING")
  );
  if (openForTicker.length <= 1) return;

  // Sort by timeframe descending so senior TF (1D/4H) is first
  const sorted = [...openForTicker].sort((a, b) => tfToSecServer(b.timeframe) - tfToSecServer(a.timeframe));
  const senior = sorted[0];

  for (let i = 1; i < sorted.length; i++) {
    const cur = sorted[i];
    if (cur.direction !== senior.direction) {
      senior.counterTrend = false;
      senior.lockRole = "ТРЕНД";

      cur.counterTrend = true;
      cur.lockRole = "ОТКАТ (контртренд, уменьшенный размер)";

      const bKey = senior.bundleKey || cur.bundleKey || `bundle_${target.ticker}_${senior.id}`;
      senior.bundleKey = bKey;
      cur.bundleKey = bKey;
      senior.linkedSetupId = cur.id;
      cur.linkedSetupId = senior.id;

      // Apply Nested Ladder constraint for counter-trend junior setup (TP1 == TP2 is strictly forbidden)
      const atrHtf = Math.max(1.5, Math.abs(senior.entryPrice - senior.initialSl) / 0.72 || 10);
      const atrOwn = Math.max(0.5, Math.abs(cur.entryPrice - cur.initialSl) / 0.72 || 5);
      const htfBuffer = Math.max(0.26, 0.2 * atrHtf);

      if (cur.direction === "LONG" && senior.entryPrice > cur.entryPrice) {
        const ceiling = Math.round((senior.entryPrice - htfBuffer) * 100) / 100;
        cur.tp2 = Math.min(cur.tp2, ceiling);
        cur.tp1 = Math.min(cur.tp1, Math.round((cur.tp2 - 0.4 * atrOwn) * 100) / 100);
        cur.tp3 = Math.min(cur.tp3, ceiling);
      } else if (cur.direction === "SHORT" && senior.entryPrice < cur.entryPrice) {
        const floor = Math.round((senior.entryPrice + htfBuffer) * 100) / 100;
        cur.tp2 = Math.max(cur.tp2, floor);
        cur.tp1 = Math.max(cur.tp1, Math.round((cur.tp2 + 0.4 * atrOwn) * 100) / 100);
        cur.tp3 = Math.max(cur.tp3, floor);
      }
    }
  }
}

function formatMskTime(tsMs: number): string {
  return new Intl.DateTimeFormat("ru-RU", {
    timeZone: "Europe/Moscow",
    hour: "2-digit",
    minute: "2-digit"
  }).format(new Date(tsMs));
}

/**
 * Хронологический оценщик исходов сетапов индикатора по закрытым барам после createdTimestamp.
 * Без баров в priceMap (только currentPrice / high / low) решения WIN/LOSS не принимаются — сетап остаётся открытым.
 */
export function evaluateIndicatorSetups(
  priceMap: Record<
    string,
    {
      currentPrice: number;
      high?: number;
      low?: number;
      bars?: { timeMs: number; high: number; low: number; open?: number; close?: number; isClosed?: boolean }[];
    }
  >
): { updated: number; wins: number; losses: number; be: number } {
  let updated = 0;
  let wins = 0;
  let losses = 0;
  let be = 0;

  const now = Date.now();

  for (const item of indicatorSetupsHistory) {
    if (item.status !== "PENDING" && item.status !== "ACTIVE") continue;

    const quote = priceMap[item.ticker] || priceMap[item.ticker.toUpperCase()];
    if (!quote || !quote.currentPrice) continue;

    const futureBars = Array.isArray(quote.bars)
      ? quote.bars
          .filter(
            (b) =>
              b &&
              Number.isFinite(b.timeMs) &&
              b.timeMs > item.createdTimestamp &&
              b.isClosed !== false &&
              Number.isFinite(b.high) &&
              Number.isFinite(b.low)
          )
          .sort((a, b) => a.timeMs - b.timeMs)
      : [];

    // Если баров после создания нет, оцениваем только 48-часовой тайм-аут; по одному скаляру high/low WIN/LOSS не засчитывается
    if (futureBars.length === 0) {
      if (now - item.createdTimestamp > 48 * 60 * 60 * 1000) {
        if (!item.entryTriggered) {
          item.status = "NOT_TRIGGERED";
          item.exitReason = "NOT_TRIGGERED";
          item.notes = "Точка входа не была достигнута в течение 48 часов, сетап отменен";
          item.behaviorNote = "Лимитная точка входа не сработала: рынок ушел без активации ордера";
        } else {
          item.status = "EXPIRED";
          item.exitReason = "EXPIRED";
          item.notes = "Истек 48-часовой тайм-аут удержания позиции";
          item.behaviorNote = "Позиция закрыта по экспирации времени удержания";
        }
        item.exitPrice = quote.currentPrice;
        item.exitTimestamp = now;
        item.exitTimeMsk = `${formatMskTime(now)} МСК`;
        updated++;
      }
      continue;
    }

    const isLong = item.direction === "LONG";
    const initialRisk = Math.abs(item.entryPrice - item.initialSl);
    const hasDistinctTp2 = isLong
      ? Number.isFinite(item.tp2) && item.tp2 > item.tp1 + 0.005
      : Number.isFinite(item.tp2) && item.tp2 > 0 && item.tp2 < item.tp1 - 0.005;
    const hasDistinctTp3 = isLong
      ? Number.isFinite(item.tp3) && item.tp3 > (hasDistinctTp2 ? item.tp2 : item.tp1) + 0.005
      : Number.isFinite(item.tp3) && item.tp3 > 0 && item.tp3 < (hasDistinctTp2 ? item.tp2 : item.tp1) - 0.005;
    const beTick = Math.min(Math.max(0.01, initialRisk * 0.05), initialRisk > 0 ? initialRisk * 0.05 : 0.01);
    const targetR = initialRisk > 0 ? Math.abs(item.tp1 - item.entryPrice) / initialRisk : 1.5;

    for (const bar of futureBars) {
      // 1. Хронологическая фиксация входа по касанию зоны/уровня входа
      if (!item.entryTriggered) {
        const touchedEntry = bar.low <= item.entryPrice && bar.high >= item.entryPrice;
        if (!touchedEntry) {
          // Бары до входа не могут принести победу — только отмену по пробою SL или уход без ретеста
          const slBrokenBeforeEntry = isLong ? bar.low <= item.initialSl : bar.high >= item.initialSl;
          const runawayToTp = isLong ? bar.high >= item.tp1 : bar.low <= item.tp1;
          if (slBrokenBeforeEntry) {
            item.status = "NOT_TRIGGERED";
            item.exitReason = "NOT_TRIGGERED";
            item.exitPrice = item.initialSl;
            item.exitTimestamp = bar.timeMs;
            item.exitTimeMsk = `${formatMskTime(bar.timeMs)} МСК`;
            item.pnlPercent = 0;
            item.pnlR = 0;
            item.behaviorNote = "Сетап отменен: структура сломана до срабатывания точки входа";
            updated++;
            break;
          }
          if (runawayToTp) {
            item.status = "MISSED_ENTRY";
            item.exitReason = "MISSED_ENTRY";
            item.exitPrice = item.tp1;
            item.exitTimestamp = bar.timeMs;
            item.exitTimeMsk = `${formatMskTime(bar.timeMs)} МСК`;
            item.pnlPercent = 0;
            item.pnlR = 0;
            item.notes = `Недоход (Missed Entry): цена достигла TP1 без активации входа (${item.entryPrice})`;
            item.behaviorNote = "Недоход (Missed Entry): рынок достиг цели без активации лимитного ордера";
            updated++;
            break;
          }
          continue;
        }
        item.entryTriggered = true;
        if (item.status === "PENDING") {
          item.status = "ACTIVE";
        }
        updated++;
      }

      // 2. После входа на каждом баре сначала проверяется стоп (консервативно), затем цели через resolveBarOutcome
      const outcome = resolveBarOutcome(
        bar,
        item.direction,
        item.activeTrailingSl,
        item.tp1,
        hasDistinctTp2 ? item.tp2 : null,
        hasDistinctTp3 ? item.tp3 : null
      );

      if (outcome.hitSl) {
        const signedDiff = isLong
          ? item.activeTrailingSl - item.entryPrice
          : item.entryPrice - item.activeTrailingSl;
        const rawR = initialRisk > 0 ? signedDiff / initialRisk : -1.0;
        const roundedR = Math.round(rawR * 100) / 100;
        const roundedPct = Math.round((signedDiff / item.entryPrice) * 10000) / 100;
        const isBreakevenExit =
          Math.abs(roundedR) < 0.1 ||
          (Boolean(item.tp1Hit) && Math.abs(roundedR) < 0.1);

        item.exitPrice = item.activeTrailingSl;
        item.exitTimestamp = bar.timeMs;
        item.exitTimeMsk = `${formatMskTime(bar.timeMs)} МСК`;
        item.pnlPercent = roundedPct;
        item.pnlR = roundedR;

        if (isBreakevenExit) {
          item.status = "BE";
          item.trailingHit = true;
          item.exitReason = "BE";
          item.behaviorNote = "Закрытие остатка в безубытке (BE, |pnlR| < 0.1)";
          be++;
          recordUnifiedLayerOutcome(item.activeLayers || [], "BE", targetR, item.id);
        } else if (rawR >= 0.1 && (item.tp1Hit || (isLong ? item.activeTrailingSl > item.entryPrice : item.activeTrailingSl < item.entryPrice))) {
          item.status = "WIN_TRAILING";
          item.trailingHit = true;
          item.exitReason = "TRAILING";
          item.behaviorNote = "Позиция защищена прибыльным трейлинг-стопом";
          wins++;
          recordUnifiedLayerOutcome(item.activeLayers || [], "WIN", targetR, item.id);
        } else {
          item.status = "LOSS_SL";
          item.slHit = true;
          item.exitReason = "SL";
          item.behaviorNote = isLong
            ? "Срабатывание защитного стоп-лосса: слом структуры на импульсе продавцов"
            : "Срабатывание стоп-лосса: агрессивный выкуп покупателями";
          losses++;
          recordUnifiedLayerOutcome(item.activeLayers || [], "LOSS", targetR, item.id);
        }
        updated++;
        break;
      }

      if (outcome.outcome === "WIN_TP3") {
        const diff = Math.abs(item.tp3 - item.entryPrice);
        item.status = "WIN_TP3";
        item.tp1Hit = true;
        item.tp2Hit = true;
        item.tp3Hit = true;
        item.exitReason = "TP3";
        item.exitPrice = item.tp3;
        item.exitTimestamp = bar.timeMs;
        item.exitTimeMsk = `${formatMskTime(bar.timeMs)} МСК`;
        item.pnlPercent = Math.round((diff / item.entryPrice) * 10000) / 100;
        item.pnlR = initialRisk > 0 ? Math.round((diff / initialRisk) * 100) / 100 : 3.0;
        item.behaviorNote = "Полное раскрытие импульса: взяты все 3 цели TP1, TP2 и TP3";
        wins++;
        updated++;
        recordUnifiedLayerOutcome(item.activeLayers || [], "WIN", targetR, item.id);
        break;
      }

      if (outcome.outcome === "WIN_TP2") {
        const diff = Math.abs(item.tp2 - item.entryPrice);
        item.status = "WIN_TP2";
        item.tp1Hit = true;
        item.tp2Hit = true;
        item.exitReason = "TP2";
        item.exitPrice = item.tp2;
        item.exitTimestamp = bar.timeMs;
        item.exitTimeMsk = `${formatMskTime(bar.timeMs)} МСК`;
        item.pnlPercent = Math.round((diff / item.entryPrice) * 10000) / 100;
        item.pnlR = initialRisk > 0 ? Math.round((diff / initialRisk) * 100) / 100 : 2.0;
        item.behaviorNote = "Отработка импульса до институциональной цели TP2";
        wins++;
        updated++;
        recordUnifiedLayerOutcome(item.activeLayers || [], "WIN", targetR, item.id);
        break;
      }

      if (outcome.outcome === "WIN_TP1") {
        item.tp1Hit = true;
        if (!hasDistinctTp2) {
          const diff = Math.abs(item.tp1 - item.entryPrice);
          item.status = "WIN_TP1";
          item.exitReason = "TP1";
          item.exitPrice = item.tp1;
          item.exitTimestamp = bar.timeMs;
          item.exitTimeMsk = `${formatMskTime(bar.timeMs)} МСК`;
          item.pnlPercent = Math.round((diff / item.entryPrice) * 10000) / 100;
          item.pnlR = initialRisk > 0 ? Math.round((diff / initialRisk) * 100) / 100 : 1.5;
          item.behaviorNote = "Цель TP1 у ближайшего препятствия полностью отработана";
          wins++;
          updated++;
          recordUnifiedLayerOutcome(item.activeLayers || [], "WIN", targetR, item.id);
          break;
        } else {
          const nextBeSl = isLong
            ? Math.round((item.entryPrice + beTick) * 100) / 100
            : Math.round((item.entryPrice - beTick) * 100) / 100;
          if ((isLong && item.activeTrailingSl < nextBeSl) || (!isLong && item.activeTrailingSl > nextBeSl)) {
            item.activeTrailingSl = nextBeSl;
            item.trailingStageStr = "🎯 TP1 взят → Трейл в BE";
            updated++;
          }
        }
      }
    }

    // Проверка 48-часового тайм-аута, если сетап остался открытым после прохода по всем барам
    if ((item.status === "PENDING" || item.status === "ACTIVE") && now - item.createdTimestamp > 48 * 60 * 60 * 1000) {
      if (!item.entryTriggered) {
        item.status = "NOT_TRIGGERED";
        item.exitReason = "NOT_TRIGGERED";
        item.notes = "Точка входа не была достигнута в течение 48 часов, сетап отменен";
        item.behaviorNote = "Лимитная точка входа не сработала: рынок ушел без активации ордера";
      } else {
        item.status = "EXPIRED";
        item.exitReason = "EXPIRED";
        item.notes = "Истек 48-часовой тайм-аут удержания позиции";
        item.behaviorNote = "Позиция закрыта по экспирации времени удержания";
      }
      item.exitPrice = quote.currentPrice;
      item.exitTimestamp = now;
      item.exitTimeMsk = `${formatMskTime(now)} МСК`;
      updated++;
    }
  }

  if (updated > 0) {
    persistIndicatorHistory();
  }

  return { updated, wins, losses, be };
}

/**
 * Aggregates complete analytics across all tickers, timeframes, and setups
 */
export function computeIndicatorOverallStats(): IndicatorOverallStats {
  // Collapse linked "тренд+откат" bundles into single evaluation units so winrate is not diluted
  const effectiveItems: IndicatorSetupItem[] = [];
  const processedBundles = new Set<string>();

  for (const item of indicatorSetupsHistory) {
    if (!item.bundleKey) {
      effectiveItems.push(item);
      continue;
    }
    if (processedBundles.has(item.bundleKey)) {
      continue;
    }
    processedBundles.add(item.bundleKey);

    const bundleMembers = indicatorSetupsHistory.filter((s) => s.bundleKey === item.bundleKey);
    if (bundleMembers.length === 1) {
      effectiveItems.push(bundleMembers[0]);
      continue;
    }

    // Prefer senior trend lock as primary metadata carrier, and combine bundle outcome
    const sorted = [...bundleMembers].sort((a, b) => tfToSecServer(b.timeframe) - tfToSecServer(a.timeframe));
    const primary = sorted.find((s) => !s.counterTrend) || sorted[0];

    const anyWin = bundleMembers.some((s) => s.status.startsWith("WIN"));
    const allFinished = bundleMembers.every((s) => s.status !== "PENDING" && s.status !== "ACTIVE");
    const anyLoss = bundleMembers.some((s) => s.status === "LOSS_SL");
    const combinedPnlPercent = bundleMembers.reduce((sum, s) => sum + (s.pnlPercent || 0), 0);
    const combinedPnlR = bundleMembers.reduce((sum, s) => sum + (s.pnlR || (s.status.startsWith("WIN") ? 1.5 : s.status === "LOSS_SL" ? -1.0 : 0)), 0);

    let bundleStatus: IndicatorSetupStatus = primary.status;
    if (anyWin && (combinedPnlR >= 0 || !anyLoss)) {
      bundleStatus = "WIN_TP1";
    } else if (anyLoss && combinedPnlR < 0 && allFinished) {
      bundleStatus = "LOSS_SL";
    } else if (!allFinished && !anyWin) {
      bundleStatus = "PENDING";
    }

    effectiveItems.push({
      ...primary,
      status: bundleStatus,
      pnlPercent: combinedPnlPercent,
      pnlR: combinedPnlR
    });
  }

  const totalSetups = effectiveItems.length;
  let activePending = 0;
  let totalWins = 0;
  let totalLosses = 0;
  let totalBe = 0;
  let totalNotTriggered = 0;
  let totalExpired = 0;

  let grossProfitR = 0;
  let grossLossR = 0;
  let totalR = 0;
  let closedRCount = 0;
  let totalPnLPercent = 0;

  let currentConsecWins = 0;
  let maxConsecutiveWins = 0;
  let currentConsecLosses = 0;
  let maxConsecutiveLosses = 0;

  const byTicker: Record<string, IndicatorTickerMetric> = {};

  const TF_DESCRIPTIONS: Record<string, string> = {
    "5m": "⚡ M5 Скальпинг (Быстрый импульс, вход OTE, трейл BE+0.15)",
    "15m": "🎯 M15 Интрадей (Лоренцевский ML, Zero-Flip, Call/Put Walls)",
    "30m": "🧭 M30 Свинг (Консенсус старших TF, FVG баланс)",
    "1h": "📊 H1 Интрадей/Свинг (Институциональный поток, OTE 0.618)",
    "4h": "🏛️ H4 Трендовый Свинг (SMC ордерблоки, EMA 200, крупные уровни)",
    "1d": "👑 D1 Макро Цикл (Глобальные тренды, открытый интерес, гамма)"
  };

  const byTimeframe: IndicatorOverallStats["byTimeframe"] = {};
  for (const tf of ["5m", "15m", "30m", "1h", "4h", "1d"]) {
    byTimeframe[tf] = {
      timeframe: tf,
      total: 0,
      pending: 0,
      wins: 0,
      losses: 0,
      notTriggered: 0,
      winRate: 0,
      pnlPercent: 0,
      profitFactor: 0,
      avgR: 0,
      description: TF_DESCRIPTIONS[tf] || `${tf.toUpperCase()} таймфрейм`
    };
  }

  const bySetupType: IndicatorOverallStats["bySetupType"] = {};
  const tfRStats: Record<string, { profitR: number; lossR: number; totalR: number }> = {};
  const tickerRStats: Record<string, { profitR: number; lossR: number; totalR: number }> = {};
  const closedCurve: { ts: number; r: number }[] = [];

  for (const item of effectiveItems) {
    // 1. Ticker bucket
    if (!byTicker[item.ticker]) {
      byTicker[item.ticker] = {
        ticker: item.ticker,
        total: 0,
        pending: 0,
        wins: 0,
        losses: 0,
        notTriggered: 0,
        winRate: 0,
        pnlPercent: 0,
        profitFactor: 0,
        avgR: 0
      };
    }
    const tBucket = byTicker[item.ticker];
    tBucket.total++;
    if (!tickerRStats[item.ticker]) {
      tickerRStats[item.ticker] = { profitR: 0, lossR: 0, totalR: 0 };
    }

    // 2. Timeframe bucket
    if (!byTimeframe[item.timeframe]) {
      byTimeframe[item.timeframe] = {
        timeframe: item.timeframe,
        total: 0,
        pending: 0,
        wins: 0,
        losses: 0,
        notTriggered: 0,
        winRate: 0,
        pnlPercent: 0,
        profitFactor: 0,
        avgR: 0,
        description: TF_DESCRIPTIONS[item.timeframe] || `${item.timeframe.toUpperCase()} таймфрейм`
      };
    }
    const tfBucket = byTimeframe[item.timeframe];
    tfBucket.total++;
    if (!tfRStats[item.timeframe]) {
      tfRStats[item.timeframe] = { profitR: 0, lossR: 0, totalR: 0 };
    }

    // 3. Setup type bucket
    if (!bySetupType[item.setupName]) {
      bySetupType[item.setupName] = {
        setupName: item.setupName,
        total: 0,
        wins: 0,
        losses: 0,
        winRate: 0,
        pnlPercent: 0
      };
    }
    const stBucket = bySetupType[item.setupName];
    stBucket.total++;

    if (item.status === "PENDING" || item.status === "ACTIVE") {
      activePending++;
      tBucket.pending++;
      tfBucket.pending++;
      continue;
    }

    if (item.status === "NOT_TRIGGERED" || item.status === "MISSED_ENTRY") {
      totalNotTriggered++;
      tBucket.notTriggered = (tBucket.notTriggered || 0) + 1;
      tfBucket.notTriggered++;
      continue;
    }

    // Безубыток (BE или WIN_TRAILING с |pnlR| < 0.1) — отдельная категория, не победа и не поражение
    const isBreakevenTrade =
      item.status === "BE" ||
      (item.status === "WIN_TRAILING" && item.pnlR !== undefined && Math.abs(item.pnlR) < 0.1);

    if (isBreakevenTrade) {
      totalBe++;
      const r = Number.isFinite(item.pnlR) ? Number(item.pnlR) : 0;
      const pnl = item.pnlPercent || 0;
      totalPnLPercent += pnl;
      tBucket.pnlPercent += pnl;
      tfBucket.pnlPercent += pnl;
      stBucket.pnlPercent += pnl;
      totalR += r;
      closedRCount++;
      tickerRStats[item.ticker].totalR += r;
      tfRStats[item.timeframe].totalR += r;
      closedCurve.push({ ts: item.exitTimestamp || item.createdTimestamp, r });
      continue;
    }

    if (item.status.startsWith("WIN")) {
      totalWins++;
      tBucket.wins++;
      tfBucket.wins++;
      stBucket.wins++;

      const pnl = item.pnlPercent || 0;
      const r = item.pnlR ?? 1.5;
      totalPnLPercent += pnl;
      tBucket.pnlPercent += pnl;
      tfBucket.pnlPercent += pnl;
      stBucket.pnlPercent += pnl;

      grossProfitR += r;
      totalR += r;
      closedRCount++;
      tickerRStats[item.ticker].profitR += r;
      tickerRStats[item.ticker].totalR += r;
      tfRStats[item.timeframe].profitR += r;
      tfRStats[item.timeframe].totalR += r;
      closedCurve.push({ ts: item.exitTimestamp || item.createdTimestamp, r });

      currentConsecWins++;
      if (currentConsecWins > maxConsecutiveWins) maxConsecutiveWins = currentConsecWins;
      currentConsecLosses = 0;
    } else if (item.status === "LOSS_SL") {
      totalLosses++;
      tBucket.losses++;
      tfBucket.losses++;
      stBucket.losses++;

      const pnl = item.pnlPercent || -1.0;
      const r = Math.abs(item.pnlR ?? 1.0);
      totalPnLPercent += pnl;
      tBucket.pnlPercent += pnl;
      tfBucket.pnlPercent += pnl;
      stBucket.pnlPercent += pnl;

      grossLossR += r;
      totalR -= r;
      closedRCount++;
      tickerRStats[item.ticker].lossR += r;
      tickerRStats[item.ticker].totalR -= r;
      tfRStats[item.timeframe].lossR += r;
      tfRStats[item.timeframe].totalR -= r;
      closedCurve.push({ ts: item.exitTimestamp || item.createdTimestamp, r: -r });

      currentConsecLosses++;
      if (currentConsecLosses > maxConsecutiveLosses) maxConsecutiveLosses = currentConsecLosses;
      currentConsecWins = 0;
    } else if (item.status === "EXPIRED") {
      totalExpired++;
    }
  }

  // Хронологический расчёт максимальной просадки в R
  closedCurve.sort((a, b) => a.ts - b.ts);
  let equityR = 0;
  let peakR = 0;
  let maxDrawdownR = 0;
  for (const pt of closedCurve) {
    equityR += pt.r;
    if (equityR > peakR) peakR = equityR;
    const dd = peakR - equityR;
    if (dd > maxDrawdownR) maxDrawdownR = dd;
  }

  const winLossN = totalWins + totalLosses;
  const closedN = totalWins + totalLosses + totalBe;
  const winRate = winLossN > 0 ? Math.round((totalWins / winLossN) * 1000) / 10 : 0;
  const wilson = wilsonConfidenceInterval(totalWins, winLossN);
  const profitFactor = grossLossR > 0 ? Math.round((grossProfitR / grossLossR) * 100) / 100 : grossProfitR > 0 ? 99.0 : 0;
  const avgRMultiple = winLossN > 0 ? Math.round((totalR / winLossN) * 100) / 100 : 0;
  const expectancyR = closedRCount > 0 ? Math.round((totalR / closedRCount) * 1000) / 1000 : 0;

  // Finalize ticker rates
  for (const k of Object.keys(byTicker)) {
    const t = byTicker[k];
    const fin = t.wins + t.losses;
    const tStat = tickerRStats[k] || { profitR: 0, lossR: 0, totalR: 0 };
    t.winRate = fin > 0 ? Math.round((t.wins / fin) * 1000) / 10 : 0;
    t.pnlPercent = Math.round(t.pnlPercent * 100) / 100;
    t.profitFactor = tStat.lossR > 0 ? Math.round((tStat.profitR / tStat.lossR) * 100) / 100 : tStat.profitR > 0 ? 99.0 : 0;
    t.avgR = fin > 0 ? Math.round((tStat.totalR / fin) * 100) / 100 : 0;
  }

  // Finalize tf rates
  for (const k of Object.keys(byTimeframe)) {
    const tf = byTimeframe[k];
    const fin = tf.wins + tf.losses;
    const rStat = tfRStats[k] || { profitR: 0, lossR: 0, totalR: 0 };
    tf.winRate = fin > 0 ? Math.round((tf.wins / fin) * 1000) / 10 : 0;
    tf.pnlPercent = Math.round(tf.pnlPercent * 100) / 100;
    tf.profitFactor = rStat.lossR > 0 ? Math.round((rStat.profitR / rStat.lossR) * 100) / 100 : rStat.profitR > 0 ? 99.0 : 0;
    tf.avgR = fin > 0 ? Math.round((rStat.totalR / fin) * 100) / 100 : 0;
  }

  // Finalize setup rates
  for (const k of Object.keys(bySetupType)) {
    const st = bySetupType[k];
    const fin = st.wins + st.losses;
    st.winRate = fin > 0 ? Math.round((st.wins / fin) * 1000) / 10 : 0;
    st.pnlPercent = Math.round(st.pnlPercent * 100) / 100;
  }

  const recentCompleted = indicatorSetupsHistory
    .filter(s => s.status !== "PENDING" && s.status !== "ACTIVE")
    .slice(0, 50);

  const byTier = computeTierStatsFromItems(indicatorSetupsHistory);

  return {
    totalSetups,
    activePending,
    n: closedN,
    winLossN,
    totalWins,
    totalLosses,
    totalBe,
    totalNotTriggered,
    totalExpired,
    winRate,
    wilsonLower: wilson.lower,
    wilsonUpper: wilson.upper,
    wilsonInterval: wilson,
    profitFactor,
    avgRMultiple,
    expectancyR,
    maxDrawdownR: Math.round(maxDrawdownR * 100) / 100,
    totalPnLPercent: Math.round(totalPnLPercent * 100) / 100,
    maxConsecutiveWins,
    maxConsecutiveLosses,
    byTicker,
    byTimeframe,
    bySetupType,
    byTier,
    recentCompleted,
    scenarioCalibration: computeScenarioScoreCalibration()
  };
}

export const ALL_STATS_TIERS: IndicatorSetupTier[] = [
  "A",
  "B",
  "CT",
  "SCENARIO_1",
  "SCENARIO_2",
  "SCENARIO_3"
];

export function resolveSetupTier(rawTier: any, isCounterTrend = false): IndicatorSetupTier {
  const s = String(rawTier || "").toUpperCase();
  if (
    s === "A" ||
    s === "B" ||
    s === "CT" ||
    s === "SCENARIO_1" ||
    s === "SCENARIO_2" ||
    s === "SCENARIO_3"
  ) {
    return s;
  }
  return isCounterTrend ? "CT" : "A";
}

function summarizeRDistribution(rVals: number[]): {
  mean: number | null;
  ci95Low: number | null;
  ci95High: number | null;
} {
  const n = rVals.length;
  if (n === 0) return { mean: null, ci95Low: null, ci95High: null };
  const mean = rVals.reduce((s, v) => s + v, 0) / n;
  if (n < 2) {
    return {
      mean: Math.round(mean * 1000) / 1000,
      ci95Low: null,
      ci95High: null
    };
  }
  const variance = rVals.reduce((s, v) => s + (v - mean) * (v - mean), 0) / (n - 1);
  const se = Math.sqrt(Math.max(0, variance) / n);
  return {
    mean: Math.round(mean * 1000) / 1000,
    ci95Low: Math.round((mean - 1.96 * se) * 1000) / 1000,
    ci95High: Math.round((mean + 1.96 * se) * 1000) / 1000
  };
}

/**
 * Статистика в разбивке по уровням (A, B, CT, SCENARIO_1..3):
 * - Количество, Уилсоновский ДИ по винрейту, матожидание в R и 95% ДИ, Profit Factor
 * - Автоскрытие при скользящих 100 последних закрытых сделках с верхним 95% ДИ < 0.
 */
export function computeTierStatsFromItems(
  items: IndicatorSetupItem[]
): Record<IndicatorSetupTier, TierStatSummary> {
  const result = {} as Record<IndicatorSetupTier, TierStatSummary>;
  const closedByTier: Record<IndicatorSetupTier, Array<{ ts: number; kind: "WIN" | "LOSS" | "BE"; r: number }>> = {
    A: [],
    B: [],
    CT: [],
    SCENARIO_1: [],
    SCENARIO_2: [],
    SCENARIO_3: []
  };

  for (const item of items) {
    const tier = resolveSetupTier(item.tier, Boolean(item.counterTrend));
    const isBe =
      item.status === "BE" ||
      (item.status === "WIN_TRAILING" && item.pnlR !== undefined && Math.abs(item.pnlR) < 0.1);
    const ts = item.exitTimestamp || item.createdTimestamp || 0;
    if (isBe) {
      const r = Number.isFinite(item.pnlR) ? Number(item.pnlR) : 0;
      closedByTier[tier].push({ ts, kind: "BE", r });
    } else if (item.status.startsWith("WIN")) {
      const r = Number.isFinite(item.pnlR) ? Number(item.pnlR) : 1.5;
      closedByTier[tier].push({ ts, kind: "WIN", r });
    } else if (item.status === "LOSS_SL") {
      const r = -Math.abs(Number.isFinite(item.pnlR) ? Number(item.pnlR) : 1.0);
      closedByTier[tier].push({ ts, kind: "LOSS", r });
    }
  }

  for (const tier of ALL_STATS_TIERS) {
    const list = closedByTier[tier].sort((a, b) => a.ts - b.ts);
    const n = list.length;
    const wins = list.filter(x => x.kind === "WIN").length;
    const losses = list.filter(x => x.kind === "LOSS").length;
    const be = list.filter(x => x.kind === "BE").length;
    const winLossN = wins + losses;
    const winRate = winLossN > 0 ? Math.round((wins / winLossN) * 1000) / 10 : 0;
    const wilsonInterval = wilsonConfidenceInterval(wins, winLossN);

    const rValues = list.map(x => x.r);
    const rDist = summarizeRDistribution(rValues);
    const grossProfitR = list.filter(x => x.r > 0).reduce((s, x) => s + x.r, 0);
    const grossLossR = list.filter(x => x.r < 0).reduce((s, x) => s + Math.abs(x.r), 0);
    const profitFactor =
      n === 0
        ? null
        : grossLossR > 0
        ? Math.round((grossProfitR / grossLossR) * 100) / 100
        : grossProfitR > 0
        ? 99.0
        : 0;

    const last100 = list.slice(-100);
    const r100Dist = summarizeRDistribution(last100.map(x => x.r));
    const autoHidden =
      last100.length >= 100 &&
      r100Dist.ci95High !== null &&
      r100Dist.ci95High < 0;

    let summaryText: string;
    if (n < 30) {
      summaryText = `мало данных (n=${n})`;
    } else {
      const expStr = rDist.mean !== null ? `${rDist.mean >= 0 ? "+" : ""}${rDist.mean.toFixed(2)}` : "н/д";
      const ciStr =
        rDist.ci95Low !== null && rDist.ci95High !== null
          ? `[${rDist.ci95Low.toFixed(2)}; ${rDist.ci95High.toFixed(2)}]`
          : "[н/д]";
      summaryText = `история: n=${n}, ожидание ${expStr} R (ДИ ${ciStr})${
        autoHidden ? " • статистика отрицательная" : ""
      }`;
    }

    result[tier] = {
      tier,
      n,
      wins,
      losses,
      be,
      winRate,
      wilsonInterval,
      expectancyR: rDist.mean,
      ci95LowR: rDist.ci95Low,
      ci95HighR: rDist.ci95High,
      profitFactor,
      rolling100N: last100.length,
      rolling100ExpectancyR: r100Dist.mean,
      rolling100Ci95HighR: r100Dist.ci95High,
      autoHidden,
      summaryText
    };
  }

  return result;
}

/**
 * Эмпирическая калибровка сценарных баллов по закрытым сетапам журнала.
 * Историческая частота (%) вычисляется ТОЛЬКО при n >= 30 наблюдений в корзине, иначе null.
 */
export function computeScenarioScoreCalibration(items: IndicatorSetupItem[] = indicatorSetupsHistory): {
  bucketLabel: string;
  minScore: number;
  maxScore: number;
  sampleSize: number;
  wins: number;
  historicalFrequencyPct: number | null;
}[] {
  const buckets = [
    { bucketLabel: "<40 б.", minScore: 0, maxScore: 39.999, sampleSize: 0, wins: 0 },
    { bucketLabel: "40–54 б.", minScore: 40, maxScore: 54.999, sampleSize: 0, wins: 0 },
    { bucketLabel: "55–69 б.", minScore: 55, maxScore: 69.999, sampleSize: 0, wins: 0 },
    { bucketLabel: "70+ б.", minScore: 70, maxScore: 100, sampleSize: 0, wins: 0 }
  ];

  for (const item of items) {
    const isWin = item.status === "WIN_TP1" || item.status === "WIN_TP2" || item.status === "WIN_TP3";
    const isLoss = item.status === "LOSS_SL";
    if (!isWin && !isLoss) continue;

    const score = Number(item.probability);
    if (!Number.isFinite(score)) continue;
    const clamped = Math.max(0, Math.min(100, score));
    const bucket = buckets.find(b => clamped >= b.minScore && clamped <= b.maxScore);
    if (!bucket) continue;
    bucket.sampleSize++;
    if (isWin) bucket.wins++;
  }

  return buckets.map(b => ({
    bucketLabel: b.bucketLabel,
    minScore: b.minScore,
    maxScore: b.maxScore,
    sampleSize: b.sampleSize,
    wins: b.wins,
    historicalFrequencyPct:
      b.sampleSize >= 30 ? Math.round((b.wins / b.sampleSize) * 1000) / 10 : null
  }));
}

export function getIndicatorSetupsHistory(filters?: { ticker?: string; timeframe?: string; status?: string; limit?: number }): IndicatorSetupItem[] {
  let list = [...indicatorSetupsHistory];
  if (filters?.ticker && filters.ticker !== "ALL") {
    list = list.filter(s => s.ticker === filters.ticker);
  }
  if (filters?.timeframe && filters.timeframe !== "ALL") {
    list = list.filter(s => s.timeframe === filters.timeframe);
  }
  if (filters?.status && filters.status !== "ALL") {
    if (filters.status === "WIN") {
      list = list.filter(s => s.status.startsWith("WIN"));
    } else {
      list = list.filter(s => s.status === filters.status);
    }
  }
  const limit = filters?.limit || 150;
  return list.slice(0, limit);
}

export function deleteIndicatorSetup(id: string): boolean {
  const initialLen = indicatorSetupsHistory.length;
  indicatorSetupsHistory = indicatorSetupsHistory.filter(s => s.id !== id);
  if (indicatorSetupsHistory.length !== initialLen) {
    persistIndicatorHistory();
    return true;
  }
  return false;
}

export function resetIndicatorStats(): void {
  indicatorSetupsHistory = [];
  if (saveTimer) {
    clearTimeout(saveTimer);
    saveTimer = null;
  }
  try {
    fs.writeFileSync(INDICATOR_HISTORY_FILE, "[]", "utf-8");
  } catch {}
}

// ---------------------------------------------------------------------------
// UNIFIED FORECAST ENGINE (UFE v1): 7-LAYER WEIGHT ADAPTATION
// ---------------------------------------------------------------------------

export type UnifiedLayerId = "L1" | "L2" | "L3" | "L4" | "L5" | "L6" | "L7";

export interface UnifiedLayerStatEntry {
  wins: number;
  losses: number;
  n: number;
  winRate: number;
  smoothedWinRate: number;
  baselineP0: number;
  marginalDelta: number | null;
  weightFrozen: boolean;
  attributionNote: string;
}

export interface UnifiedLayerWeightsFile {
  updatedAt: string;
  totalTrades: number;
  weights: Record<UnifiedLayerId, number>;
  stats: Record<UnifiedLayerId, UnifiedLayerStatEntry>;
  recentHistory?: LayerTradeRecord[];
}

export const DEFAULT_UNIFIED_LAYER_WEIGHTS: Record<UnifiedLayerId, number> = {
  L1: 0.18, // GEX
  L2: 0.18, // Volume Profile
  L3: 0.16, // Liquidity Pools
  L4: 0.14, // Order Flow
  L5: 0.14, // SMC
  L6: 0.10, // Session / ADR
  L7: 0.10  // Legacy Wave
};

const UNIFIED_WEIGHTS_FILE = path.join(DATA_DIR, "unified-layer-weights.json");
const WEIGHT_BAYES_K = 20;
const WEIGHT_MIN_SAMPLES = 30;
const WEIGHT_MAX_STEP_PCT = 0.10;
const DEFAULT_TARGET_R = 1.5;

interface LayerTradeRecord {
  tradeId?: string;
  timestamp: number;
  layer: UnifiedLayerId;
  outcome: "WIN" | "LOSS" | "BE";
  targetR?: number;
  activeLayers?: UnifiedLayerId[];
}

function makeDefaultLayerStats(): Record<UnifiedLayerId, UnifiedLayerStatEntry> {
  const baseP0 = Math.round((1 / (1 + DEFAULT_TARGET_R)) * 1000) / 1000;
  const mk = (): UnifiedLayerStatEntry => ({
    wins: 0,
    losses: 0,
    n: 0,
    winRate: baseP0,
    smoothedWinRate: baseP0,
    baselineP0: baseP0,
    marginalDelta: null,
    weightFrozen: true,
    attributionNote: "приблизительная атрибуция (marginal)"
  });
  return {
    L1: mk(),
    L2: mk(),
    L3: mk(),
    L4: mk(),
    L5: mk(),
    L6: mk(),
    L7: mk()
  };
}

let layerTradeHistory: LayerTradeRecord[] = [];
let currentUnifiedWeights: Record<UnifiedLayerId, number> = { ...DEFAULT_UNIFIED_LAYER_WEIGHTS };
let currentLayerStats: Record<UnifiedLayerId, UnifiedLayerStatEntry> = makeDefaultLayerStats();

/**
 * Loads weights from data/unified-layer-weights.json on startup
 */
export function loadUnifiedLayerWeights(): Record<UnifiedLayerId, number> {
  try {
    if (fs.existsSync(UNIFIED_WEIGHTS_FILE)) {
      const raw = fs.readFileSync(UNIFIED_WEIGHTS_FILE, "utf-8");
      const parsed: UnifiedLayerWeightsFile = JSON.parse(raw);
      if (parsed && parsed.weights) {
        currentUnifiedWeights = { ...DEFAULT_UNIFIED_LAYER_WEIGHTS, ...parsed.weights };
        if (parsed.stats) {
          currentLayerStats = { ...makeDefaultLayerStats(), ...parsed.stats };
        }
        if (Array.isArray(parsed.recentHistory)) {
          layerTradeHistory = parsed.recentHistory.slice(-1000);
        }
        return currentUnifiedWeights;
      }
    }
  } catch (err: any) {
    console.warn("[UFE Weights] Notice loading unified-layer-weights.json, using defaults:", err.message);
  }
  return currentUnifiedWeights;
}

// Initial load
loadUnifiedLayerWeights();

/**
 * Returns currently active UFE weights
 */
export function getUnifiedLayerWeights(): Record<UnifiedLayerId, number> {
  return { ...currentUnifiedWeights };
}

/**
 * Пересчитывает веса слоёв с:
 * - базовым безубыточным уровнем p0 = 1 / (1 + R)
 * - сглаживанием Байеса: (wins + k * p0) / (n + k), k = 20
 * - заморозкой весов при n < 30 на слой
 * - ограничением шага +-10% за пересчёт, коридором [0.05, 0.30] и суммой 1.00
 * - маржинальной приблизительной атрибуцией (winRate со слоем - winRate без слоя)
 */
export function recalculateUnifiedLayerWeights(): Record<UnifiedLayerId, number> {
  const layerIds: UnifiedLayerId[] = ["L1", "L2", "L3", "L4", "L5", "L6", "L7"];
  const recentEvents = layerTradeHistory.slice(-1000);

  // Восстанавливаем уникальные сделки для маржинального вклада "со слоем vs без слоя"
  const tradeGroups = new Map<string, { outcome: "WIN" | "LOSS"; layers: Set<UnifiedLayerId> }>();
  for (let i = 0; i < recentEvents.length; i++) {
    const ev = recentEvents[i];
    if (ev.outcome !== "WIN" && ev.outcome !== "LOSS") continue;
    const key = ev.tradeId || `ts_${ev.timestamp}_${ev.outcome}`;
    let g = tradeGroups.get(key);
    if (!g) {
      g = { outcome: ev.outcome, layers: new Set<UnifiedLayerId>(ev.activeLayers || []) };
      tradeGroups.set(key, g);
    }
    g.layers.add(ev.layer);
  }

  const unlockedIds: UnifiedLayerId[] = [];
  const rawDesired: Record<UnifiedLayerId, number> = {} as any;
  const prevWeights: Record<UnifiedLayerId, number> = { ...currentUnifiedWeights };

  for (const id of layerIds) {
    const events = recentEvents.filter(t => t.layer === id && (t.outcome === "WIN" || t.outcome === "LOSS"));
    const wins = events.filter(t => t.outcome === "WIN").length;
    const losses = events.filter(t => t.outcome === "LOSS").length;
    const n = wins + losses;

    const rVals = events.map(t => t.targetR).filter((r): r is number => typeof r === "number" && Number.isFinite(r) && r > 0);
    const avgR = rVals.length > 0 ? rVals.reduce((s, v) => s + v, 0) / rVals.length : DEFAULT_TARGET_R;
    const p0 = 1 / (1 + avgR);
    const winRate = n > 0 ? wins / n : p0;
    const smoothed = (wins + WEIGHT_BAYES_K * p0) / (n + WEIGHT_BAYES_K);

    // Маржинальная атрибуция по уникальным сделкам
    let withW = 0;
    let withN = 0;
    let withoutW = 0;
    let withoutN = 0;
    for (const g of tradeGroups.values()) {
      if (g.layers.has(id)) {
        withN++;
        if (g.outcome === "WIN") withW++;
      } else {
        withoutN++;
        if (g.outcome === "WIN") withoutW++;
      }
    }
    const marginalDelta =
      withN > 0 && withoutN > 0 ? Math.round((withW / withN - withoutW / withoutN) * 1000) / 1000 : null;

    const isUnlocked = n >= WEIGHT_MIN_SAMPLES;
    if (isUnlocked) {
      unlockedIds.push(id);
    }

    currentLayerStats[id] = {
      wins,
      losses,
      n,
      winRate: Math.round(winRate * 1000) / 1000,
      smoothedWinRate: Math.round(smoothed * 1000) / 1000,
      baselineP0: Math.round(p0 * 1000) / 1000,
      marginalDelta,
      weightFrozen: !isUnlocked,
      attributionNote: "приблизительная атрибуция (marginal)"
    };

    const ratio = p0 > 0 ? smoothed / p0 : 1.0;
    const targetWeight = DEFAULT_UNIFIED_LAYER_WEIGHTS[id] * Math.max(0.5, Math.min(1.5, ratio));
    rawDesired[id] = Math.max(0.05, Math.min(0.30, targetWeight));
  }

  // Применяем изменение весов только если хотя бы 2 слоя набрали n >= 30 (иначе все веса заморожены)
  if (unlockedIds.length >= 2) {
    const frozenSum = layerIds
      .filter(id => !unlockedIds.includes(id))
      .reduce((s, id) => s + prevWeights[id], 0);
    const targetUnlockedSum = Math.max(0.05 * unlockedIds.length, 1.0 - frozenSum);

    const lowerBounds: Record<UnifiedLayerId, number> = {} as any;
    const upperBounds: Record<UnifiedLayerId, number> = {} as any;
    const nextW: Record<UnifiedLayerId, number> = { ...prevWeights };

    let desiredSum = 0;
    for (const id of unlockedIds) {
      lowerBounds[id] = Math.max(0.05, prevWeights[id] * (1 - WEIGHT_MAX_STEP_PCT));
      upperBounds[id] = Math.min(0.30, prevWeights[id] * (1 + WEIGHT_MAX_STEP_PCT));
      desiredSum += rawDesired[id];
    }

    // Начальная проекция по желаемым весам + клампинг [lower, upper]
    for (const id of unlockedIds) {
      const scaled = desiredSum > 0 ? (rawDesired[id] / desiredSum) * targetUnlockedSum : prevWeights[id];
      nextW[id] = Math.max(lowerBounds[id], Math.min(upperBounds[id], scaled));
    }

    // Итеративная проекция для точного попадания суммы в 1.00 без нарушения ±10% и [0.05, 0.30]
    for (let iter = 0; iter < 15; iter++) {
      const curUnlockedSum = unlockedIds.reduce((s, id) => s + nextW[id], 0);
      const diff = targetUnlockedSum - curUnlockedSum;
      if (Math.abs(diff) < 1e-6) break;
      const adjustable = unlockedIds.filter(id =>
        diff > 0 ? nextW[id] < upperBounds[id] - 1e-7 : nextW[id] > lowerBounds[id] + 1e-7
      );
      if (adjustable.length === 0) break;
      const deltaEach = diff / adjustable.length;
      for (const id of adjustable) {
        nextW[id] = Math.max(lowerBounds[id], Math.min(upperBounds[id], nextW[id] + deltaEach));
      }
    }

    // Округляем до 3 знаков, корректируя последний разблокированный слой
    let accum = 0;
    for (const id of layerIds) {
      if (!unlockedIds.includes(id)) {
        currentUnifiedWeights[id] = Math.round(prevWeights[id] * 1000) / 1000;
        accum += currentUnifiedWeights[id];
      }
    }
    for (let i = 0; i < unlockedIds.length; i++) {
      const id = unlockedIds[i];
      if (i === unlockedIds.length - 1) {
        const rem = Math.round((1.0 - accum) * 1000) / 1000;
        currentUnifiedWeights[id] = Math.max(lowerBounds[id], Math.min(upperBounds[id], rem));
      } else {
        const val = Math.round(nextW[id] * 1000) / 1000;
        currentUnifiedWeights[id] = val;
        accum += val;
      }
    }
  } else {
    for (const id of layerIds) {
      currentLayerStats[id].weightFrozen = true;
    }
  }

  // Сохраняем на диск
  try {
    if (!fs.existsSync(DATA_DIR)) {
      fs.mkdirSync(DATA_DIR, { recursive: true });
    }
    const payload: UnifiedLayerWeightsFile = {
      updatedAt: new Date().toISOString(),
      totalTrades: layerTradeHistory.length,
      weights: currentUnifiedWeights,
      stats: currentLayerStats,
      recentHistory: layerTradeHistory.slice(-1000)
    };
    fs.writeFileSync(UNIFIED_WEIGHTS_FILE, JSON.stringify(payload, null, 2), "utf-8");
  } catch (err: any) {
    console.warn("[UFE Weights] Notice saving unified-layer-weights.json:", err.message);
  }

  return { ...currentUnifiedWeights };
}

/**
 * Записывает исход сделки (WIN / LOSS / BE) для участвующих слоёв.
 * BE не засчитывается в победы/поражения; веса заморожены при n < 30 на слой.
 */
export function recordUnifiedLayerOutcome(
  activeLayers: UnifiedLayerId[],
  outcome: "WIN" | "LOSS" | "BE",
  targetR: number = DEFAULT_TARGET_R,
  tradeId?: string
): Record<UnifiedLayerId, number> {
  if (outcome === "BE") {
    return { ...currentUnifiedWeights };
  }

  const now = Date.now();
  const validLayers = Array.isArray(activeLayers) && activeLayers.length > 0
    ? activeLayers
    : (["L1", "L2", "L3", "L4", "L5", "L6", "L7"] as UnifiedLayerId[]);
  const safeTradeId = tradeId || `trade_${now}_${Math.random().toString(36).slice(2, 7)}`;

  for (const layer of validLayers) {
    layerTradeHistory.push({
      tradeId: safeTradeId,
      timestamp: now,
      layer,
      outcome,
      targetR: Number.isFinite(targetR) && targetR > 0 ? targetR : DEFAULT_TARGET_R,
      activeLayers: validLayers
    });
  }

  if (layerTradeHistory.length > 1000) {
    layerTradeHistory = layerTradeHistory.slice(-1000);
  }

  return recalculateUnifiedLayerWeights();
}

/**
 * Returns full report of layer weights and stats
 */
export function getUnifiedLayerWeightsReport(): UnifiedLayerWeightsFile {
  return {
    updatedAt: new Date().toISOString(),
    totalTrades: layerTradeHistory.length,
    weights: { ...currentUnifiedWeights },
    stats: { ...currentLayerStats }
  };
}

export function resetUnifiedLayerWeights(): void {
  layerTradeHistory = [];
  currentUnifiedWeights = { ...DEFAULT_UNIFIED_LAYER_WEIGHTS };
  currentLayerStats = makeDefaultLayerStats();
  try {
    if (!fs.existsSync(DATA_DIR)) {
      fs.mkdirSync(DATA_DIR, { recursive: true });
    }
    const payload: UnifiedLayerWeightsFile = {
      updatedAt: new Date().toISOString(),
      totalTrades: 0,
      weights: currentUnifiedWeights,
      stats: currentLayerStats,
      recentHistory: []
    };
    fs.writeFileSync(UNIFIED_WEIGHTS_FILE, JSON.stringify(payload, null, 2), "utf-8");
  } catch {}
}

