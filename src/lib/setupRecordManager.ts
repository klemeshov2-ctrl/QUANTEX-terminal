/**
 * setupRecordManager.ts
 * Изоморфный менеджер жизненного цикла замороженных записей сетапов (SetupRecord).
 * Работает одинаково в Node.js (бэкенд / бэктестер / тесты) и в браузере (типы и чтение без Node fs).
 *
 * Правила Этапа 9 (Часть A):
 * - Геометрия (entryZone, entryMid, sl, tp1, tp2, tp3, riskR, atrAtCreation) записывается ОДИН раз
 *   на закрытии бара создания и не меняется, пока запись жива.
 * - Допустимо изменение только managedSl (перевод в безубыток + 0.15R после TP1) и статуса.
 * - Замена записи происходит только по 7 явным причинам с гистерезисом сдвига >= 0.3 ATR.
 */

import type {
  ConfluenceGates,
  ConfluenceLayer,
  ConfluencePlanB,
  ConfluenceStatus,
  ConfluenceTarget
} from "./confluenceEngine";

export type SignalTier = "A" | "B" | "CT";
export type TierProfile = "strict" | "balanced" | "wide";

export interface CountertrendFeatureCheck {
  code: "A_SWEEP" | "B_HTF_LEVEL" | "C_RSI_DIV" | "D_CLIMAX" | "E_ADR_EXHAUST" | "F_RECLAIM";
  label: string;
  met: boolean;
  mandatory?: boolean;
  infoOnly?: boolean;
  details?: string;
}

export interface CountertrendChecklist {
  htfTrend: "LONG" | "SHORT" | "SIDEWAYS";
  passed: boolean;
  metCount: number;
  requiredCount: number;
  mandatoryReclaim: boolean;
  features: CountertrendFeatureCheck[];
}

export type SetupRebuildReasonCode =
  | "SL_HIT_OR_STRUCTURE_BREAK"
  | "TP2_REACHED"
  | "EXPIRED_BARS_OR_SESSION"
  | "OPPOSITE_HIGHER_TIER"
  | "NEW_TRADING_DAY_LEVELS"
  | "ATR_REGIME_SHIFT"
  | "MANUAL_RESET";

export interface SetupGeometrySnapshot {
  id: string;
  tier: SignalTier;
  direction: "LONG" | "SHORT";
  entryZone: [number, number];
  entryMid: number;
  sl: number;
  tp1: ConfluenceTarget;
  tp2: ConfluenceTarget | null;
  tp3: ConfluenceTarget | null;
  riskR: number;
  createdBarTime: number;
}

export interface SetupRecord {
  id: string;
  symbol: string;
  timeframe: string;
  tier: SignalTier;
  direction: "LONG" | "SHORT";
  entryZone: [number, number];
  entryMid: number;
  sl: number;
  managedSl: number;
  tp1: ConfluenceTarget;
  tp2: ConfluenceTarget | null;
  tp3: ConfluenceTarget | null;
  riskR: number;
  riskAtrRatio: number;
  atrAtCreation: number;
  createdBarTime: number;
  validUntilBarTime: number;
  reasons: string[];
  status: ConfluenceStatus;
  score: number;
  scoreLong: number;
  scoreShort: number;
  scoreNet: number;
  activeLayers: ConfluenceLayer[];
  allLayers: ConfluenceLayer[];
  planB: ConfluencePlanB;
  isScalpMode: boolean;
  gates: ConfluenceGates;
  pdhAtCreation?: number | null;
  pdlAtCreation?: number | null;
  barsWithoutEntry?: number;
  entryBarTime?: number;
  lastEvaluatedBarTime?: number;
  terminalAtBarTime?: number;
  oppositeCandidateDir?: "LONG" | "SHORT";
  oppositeConfirmStreak?: number;
  oppositeLastBarTime?: number;
  rebuildReasonCode?: SetupRebuildReasonCode;
  rebuildReason?: string;
  supersedes?: string;
  previousGeometry?: SetupGeometrySnapshot;
  previousGeometryUntilBarTime?: number;
  tierProfile?: TierProfile;
  ctChecklist?: CountertrendChecklist;
  updatedAt: number;
}

export interface PendingRebuildMeta {
  supersedesId: string;
  reasonCode: SetupRebuildReasonCode;
  reason: string;
  previousGeometry: SetupGeometrySnapshot;
  previousGeometryUntilBarTime: number;
  createdAtBarTime: number;
}

export const SETUP_LIFECYCLE_CONFIG = {
  expiryBars: 30,
  hysteresisAtr: 0.30,
  atrShiftRatio: 0.40,
  oppositeScoreDelta: 0.10,
  oppositeConfirmBars: 2,
  storeTtlMs: 48 * 3600_000,
  storeMaxEntries: 500
} as const;

export const REBUILD_REASON_LABELS: Record<SetupRebuildReasonCode, string> = {
  SL_HIT_OR_STRUCTURE_BREAK: "1. SL затронут или структура сломана (закрытие за SL)",
  TP2_REACHED: "2. Достигнут TP2 (или TP1 с выходом)",
  EXPIRED_BARS_OR_SESSION: "3. Истёк срок: нет входа за N баров или конец сессии NY",
  OPPOSITE_HIGHER_TIER: "4. Противоположный сетап более высокого уровня (2 закрытых бара, +0.10)",
  NEW_TRADING_DAY_LEVELS: "5. Смена торгового дня и пересчёт уровней PDH/PDL",
  ATR_REGIME_SHIFT: "6. Изменение ATR > 40% относительно создания сетапа",
  MANUAL_RESET: "7. Ручной сброс из интерфейса"
};

export function getRebuildReasonLabel(code: SetupRebuildReasonCode, detail?: string): string {
  const base = REBUILD_REASON_LABELS[code] || code;
  return detail ? `${base}: ${detail}` : base;
}

export function getTierRank(tier: SignalTier): number {
  if (tier === "A") return 3;
  if (tier === "B") return 2;
  return 1;
}

export function snapshotSetupGeometry(rec: SetupRecord): SetupGeometrySnapshot {
  return {
    id: rec.id,
    tier: rec.tier,
    direction: rec.direction,
    entryZone: [rec.entryZone[0], rec.entryZone[1]],
    entryMid: rec.entryMid,
    sl: rec.sl,
    tp1: { ...rec.tp1 },
    tp2: rec.tp2 ? { ...rec.tp2 } : null,
    tp3: rec.tp3 ? { ...rec.tp3 } : null,
    riskR: rec.riskR,
    createdBarTime: rec.createdBarTime
  };
}

export function getTimeframeStepMs(timeframe: string): number {
  const tf = timeframe.toLowerCase();
  if (tf === "1m") return 60_000;
  if (tf === "5m") return 5 * 60_000;
  if (tf === "15m") return 15 * 60_000;
  if (tf === "30m") return 30 * 60_000;
  if (tf === "1h") return 3600_000;
  if (tf === "4h") return 4 * 3600_000;
  if (tf === "1d") return 24 * 3600_000;
  return 15 * 60_000;
}

export function buildSetupId(
  symbol: string,
  timeframe: string,
  tier: SignalTier,
  direction: "LONG" | "SHORT",
  createdBarTime: number
): string {
  return `${symbol.toUpperCase()}_${timeframe}_${tier}_${direction}_${createdBarTime}`;
}

export function getSetupStoreKey(symbol: string, timeframe: string, cacheScope = "default"): string {
  return `${cacheScope}::${symbol.toUpperCase()}_${timeframe}`;
}

export function getCanonicalSymbolTfKey(symbol: string, timeframe: string): string {
  return `${symbol.toUpperCase()}_${timeframe}`;
}

export function computeLivePriceStatus(
  rec: Pick<SetupRecord, "direction" | "entryZone" | "entryMid" | "sl" | "tp1" | "tp2" | "status">,
  livePrice?: number | null
): string {
  if (livePrice == null || !Number.isFinite(livePrice) || livePrice <= 0) {
    return "текущая цена н/д";
  }
  if (rec.status === "STOPPED_OUT") return "сетап закрыт по SL";
  if (rec.status === "TP2_HIT") return "сетап закрыт по TP2";
  if (rec.status === "EXPIRED") return "срок сетапа истёк";

  const isLong = rec.direction === "LONG";
  const lo = Math.min(rec.entryZone[0], rec.entryZone[1]);
  const hi = Math.max(rec.entryZone[0], rec.entryZone[1]);

  if (isLong ? livePrice <= rec.sl : livePrice >= rec.sl) {
    return "цена у/за SL (ожидание закрытия бара)";
  }
  if (rec.tp2 && (isLong ? livePrice >= rec.tp2.price : livePrice <= rec.tp2.price)) {
    return "цена достигла зоны TP2";
  }
  if (isLong ? livePrice >= rec.tp1.price : livePrice <= rec.tp1.price) {
    return "цена вышла за TP1";
  }
  if (livePrice >= lo && livePrice <= hi) {
    return "цена в зоне входа";
  }
  if (rec.status === "ST1_ACTIVE" || rec.status === "TP1_HIT" || rec.status === "TRAIL") {
    return "позиция сопровождается по плану";
  }
  return "цена вне зоны входа (ожидание ретеста)";
}

/** Проверка гистерезиса: небольшие сдвиги (< 0.3 ATR) никогда не приводят к перестройке */
export function exceedsGeometryHysteresis(
  a: Pick<SetupRecord, "direction" | "entryMid" | "sl" | "tp1">,
  b: Pick<SetupRecord, "direction" | "entryMid" | "sl" | "tp1">,
  atrRef: number,
  thresholdAtr: number = SETUP_LIFECYCLE_CONFIG.hysteresisAtr
): boolean {
  if (a.direction !== b.direction) return true;
  if (!(atrRef > 0) || !Number.isFinite(atrRef)) return true;
  const minShift = thresholdAtr * atrRef;
  return (
    Math.abs(a.entryMid - b.entryMid) >= minShift ||
    Math.abs(a.sl - b.sl) >= minShift ||
    Math.abs(a.tp1.price - b.tp1.price) >= minShift
  );
}

// ---------------------------------------------------------------------------
// Изоморфное хранилище записей с опциональным хуком атомарной записи на диск
// ---------------------------------------------------------------------------
const setupRecordStore = new Map<string, SetupRecord>();
const pendingRebuildStore = new Map<string, PendingRebuildMeta>();

type SetupPersistCallback = (records: Record<string, SetupRecord>) => void;
let persistCallback: SetupPersistCallback | null = null;
let persistHookEnabled = true;

export function registerSetupPersistCallback(cb: SetupPersistCallback | null): void {
  persistCallback = cb;
}

export function setSetupPersistHookEnabled(enabled: boolean): void {
  persistHookEnabled = enabled;
}

function emitPersistIfApplicable(storeKey: string): void {
  if (!persistHookEnabled || !persistCallback) return;
  if (!storeKey.startsWith("api_unified::")) return;
  persistCallback(exportSetupRecordsByCanonicalKey("api_unified"));
}

export function pruneSetupRecordStore(now: number): boolean {
  let changed = false;
  for (const [k, v] of setupRecordStore.entries()) {
    if (now - v.updatedAt > SETUP_LIFECYCLE_CONFIG.storeTtlMs) {
      setupRecordStore.delete(k);
      changed = true;
    }
  }
  if (setupRecordStore.size > SETUP_LIFECYCLE_CONFIG.storeMaxEntries) {
    const excess = setupRecordStore.size - SETUP_LIFECYCLE_CONFIG.storeMaxEntries;
    let i = 0;
    for (const k of setupRecordStore.keys()) {
      setupRecordStore.delete(k);
      changed = true;
      if (++i >= excess) break;
    }
  }
  return changed;
}

export function getSetupRecord(storeKey: string): SetupRecord | undefined {
  return setupRecordStore.get(storeKey);
}

export function setSetupRecord(storeKey: string, rec: SetupRecord, skipPersist = false): void {
  setupRecordStore.set(storeKey, rec);
  if (!skipPersist) {
    emitPersistIfApplicable(storeKey);
  }
}

export function deleteSetupRecord(storeKey: string, skipPersist = false): boolean {
  const deleted = setupRecordStore.delete(storeKey);
  if (deleted && !skipPersist) {
    emitPersistIfApplicable(storeKey);
  }
  return deleted;
}

export function getPendingRebuildMeta(storeKey: string): PendingRebuildMeta | undefined {
  return pendingRebuildStore.get(storeKey);
}

export function setPendingRebuildMeta(storeKey: string, meta: PendingRebuildMeta): void {
  pendingRebuildStore.set(storeKey, meta);
}

export function clearPendingRebuildMeta(storeKey: string): void {
  pendingRebuildStore.delete(storeKey);
}

export function markManualSetupReset(
  symbol: string,
  timeframe: string,
  cacheScope = "api_unified",
  barTimeMs = Date.now()
): { reset: boolean; previousId?: string } {
  const key = getSetupStoreKey(symbol, timeframe, cacheScope);
  const existing = setupRecordStore.get(key);
  if (existing) {
    pendingRebuildStore.set(key, {
      supersedesId: existing.id,
      reasonCode: "MANUAL_RESET",
      reason: getRebuildReasonLabel("MANUAL_RESET"),
      previousGeometry: snapshotSetupGeometry(existing),
      previousGeometryUntilBarTime: barTimeMs + getTimeframeStepMs(timeframe),
      createdAtBarTime: barTimeMs
    });
    setupRecordStore.delete(key);
    emitPersistIfApplicable(key);
    return { reset: true, previousId: existing.id };
  }
  pendingRebuildStore.delete(key);
  return { reset: false };
}

export function clearSetupRecordStore(scope?: string): void {
  if (!scope) {
    setupRecordStore.clear();
    pendingRebuildStore.clear();
    return;
  }
  const prefix = `${scope}::`;
  for (const k of setupRecordStore.keys()) {
    if (k.startsWith(prefix)) setupRecordStore.delete(k);
  }
  for (const k of pendingRebuildStore.keys()) {
    if (k.startsWith(prefix)) pendingRebuildStore.delete(k);
  }
}

export function exportSetupRecordsByCanonicalKey(scope = "api_unified"): Record<string, SetupRecord> {
  const out: Record<string, SetupRecord> = {};
  const prefix = `${scope}::`;
  for (const [k, rec] of setupRecordStore.entries()) {
    if (k.startsWith(prefix)) {
      const canonicalKey = getCanonicalSymbolTfKey(rec.symbol, rec.timeframe);
      out[canonicalKey] = rec;
    }
  }
  return out;
}

export function hydrateSetupRecords(
  recordsByCanonicalKey: Record<string, SetupRecord>,
  scope = "api_unified",
  now = Date.now()
): number {
  let loaded = 0;
  for (const [canonicalKey, rec] of Object.entries(recordsByCanonicalKey || {})) {
    if (!rec || !rec.id || !rec.symbol || !rec.timeframe) continue;
    if (now - (rec.updatedAt || rec.createdBarTime || 0) > SETUP_LIFECYCLE_CONFIG.storeTtlMs) {
      continue;
    }
    if (!Number.isFinite(rec.entryMid) || !Number.isFinite(rec.sl) || !rec.tp1 || !Number.isFinite(rec.tp1.price)) {
      continue;
    }
    const key = `${scope}::${canonicalKey}`;
    setupRecordStore.set(key, rec);
    loaded++;
  }
  return loaded;
}
