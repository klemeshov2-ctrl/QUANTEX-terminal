/**
 * server/setupPersistence.ts
 * Атомарная дисковая персистентность записей SetupRecord в data/setups.json:
 * - Запись строго через временный файл и fs.renameSync (без битых JSON при рестарте).
 * - Загрузка при старте сервера с TTL-очисткой устаревших записей.
 * - Ключ записи: ${symbol}_${timeframe}.
 */

import fs from "node:fs";
import path from "node:path";
import {
  SetupRecord,
  SETUP_LIFECYCLE_CONFIG,
  exportSetupRecordsByCanonicalKey,
  hydrateSetupRecords,
  registerSetupPersistCallback,
  setSetupPersistHookEnabled
} from "../src/lib/setupRecordManager";

export const DEFAULT_SETUPS_FILE_PATH = path.join(process.cwd(), "data", "setups.json");

export interface PersistedSetupsPayload {
  version: 1;
  savedAt: number;
  setups: Record<string, SetupRecord>;
}

export function pruneSetupsRecordMap(
  raw: Record<string, SetupRecord>,
  now = Date.now(),
  ttlMs = SETUP_LIFECYCLE_CONFIG.storeTtlMs,
  maxEntries = SETUP_LIFECYCLE_CONFIG.storeMaxEntries
): Record<string, SetupRecord> {
  const entries = Object.entries(raw || {}).filter(([, rec]) => {
    if (!rec || !rec.id || !rec.symbol || !rec.timeframe) return false;
    const age = now - (rec.updatedAt || rec.createdBarTime || 0);
    if (age > ttlMs) return false;
    return true;
  });

  entries.sort((a, b) => (b[1].updatedAt || 0) - (a[1].updatedAt || 0));
  const trimmed = entries.slice(0, maxEntries);
  const out: Record<string, SetupRecord> = {};
  for (const [k, rec] of trimmed) {
    out[k] = rec;
  }
  return out;
}

export function saveSetupsAtomic(
  records: Record<string, SetupRecord>,
  filePath = DEFAULT_SETUPS_FILE_PATH,
  now = Date.now()
): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const pruned = pruneSetupsRecordMap(records, now);
  const payload: PersistedSetupsPayload = {
    version: 1,
    savedAt: now,
    setups: pruned
  };
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 7)}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(payload, null, 2), "utf8");
  fs.renameSync(tmpPath, filePath);
}

export function loadSetupsFromDisk(
  filePath = DEFAULT_SETUPS_FILE_PATH,
  now = Date.now()
): Record<string, SetupRecord> {
  if (!fs.existsSync(filePath)) return {};
  try {
    const rawText = fs.readFileSync(filePath, "utf8");
    const parsed = JSON.parse(rawText);
    const map: Record<string, SetupRecord> =
      parsed && typeof parsed === "object" && parsed.setups && typeof parsed.setups === "object"
        ? parsed.setups
        : (parsed && typeof parsed === "object" ? parsed : {});
    return pruneSetupsRecordMap(map, now);
  } catch (err: any) {
    console.warn("[SetupPersistence] Notice loading data/setups.json:", err?.message || err);
    return {};
  }
}

export function initSetupPersistence(
  filePath = DEFAULT_SETUPS_FILE_PATH,
  scope = "api_unified",
  options?: { enableInUnitTest?: boolean }
): { loadedCount: number; filePath: string } {
  const isUnitTest = process.env.QUANTEX_UNIT_TEST === "1" || process.env.NODE_ENV === "test";
  if (isUnitTest && !options?.enableInUnitTest) {
    registerSetupPersistCallback(null);
    return { loadedCount: 0, filePath };
  }

  const loaded = loadSetupsFromDisk(filePath);
  const loadedCount = hydrateSetupRecords(loaded, scope);

  setSetupPersistHookEnabled(true);
  registerSetupPersistCallback((records) => {
    try {
      saveSetupsAtomic(records, filePath);
    } catch (err: any) {
      console.warn("[SetupPersistence] Notice saving data/setups.json:", err?.message || err);
    }
  });

  // Если при старте отфильтровались протухшие записи, перезаписываем файл
  if (Object.keys(loaded).length !== loadedCount && fs.existsSync(filePath)) {
    try {
      saveSetupsAtomic(exportSetupRecordsByCanonicalKey(scope), filePath);
    } catch {}
  }

  return { loadedCount, filePath };
}
