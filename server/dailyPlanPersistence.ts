/**
 * server/dailyPlanPersistence.ts
 * Атомарная дисковая персистентность дневного плана в data/daily-plans.json.
 */

import fs from "node:fs";
import path from "node:path";
import {
  DailyPlanResult,
  exportDailyPlansByCanonicalKey,
  hydrateDailyPlans,
  registerDailyPlanPersistCallback,
  setDailyPlanPersistHookEnabled
} from "../src/lib/dailyPlanEngine";

export const DEFAULT_DAILY_PLANS_FILE_PATH = path.join(process.cwd(), "data", "daily-plans.json");
const DAILY_PLAN_TTL_MS = 3 * 86400_000;

export interface PersistedDailyPlansPayload {
  version: 1;
  savedAt: number;
  plans: Record<string, DailyPlanResult>;
}

export function pruneDailyPlansMap(
  raw: Record<string, DailyPlanResult>,
  now = Date.now()
): Record<string, DailyPlanResult> {
  const out: Record<string, DailyPlanResult> = {};
  for (const [k, p] of Object.entries(raw || {})) {
    if (!p || !p.planId || !p.symbol || !p.timeframe) continue;
    if (now - (p.anchorBarTime || p.frozenAtBarTime || 0) > DAILY_PLAN_TTL_MS) continue;
    out[k] = p;
  }
  return out;
}

export function saveDailyPlansAtomic(
  records: Record<string, DailyPlanResult>,
  filePath = DEFAULT_DAILY_PLANS_FILE_PATH,
  now = Date.now()
): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const payload: PersistedDailyPlansPayload = {
    version: 1,
    savedAt: now,
    plans: pruneDailyPlansMap(records, now)
  };
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 7)}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(payload, null, 2), "utf8");
  fs.renameSync(tmpPath, filePath);
}

export function loadDailyPlansFromDisk(
  filePath = DEFAULT_DAILY_PLANS_FILE_PATH,
  now = Date.now()
): Record<string, DailyPlanResult> {
  if (!fs.existsSync(filePath)) return {};
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
    const map: Record<string, DailyPlanResult> =
      parsed && typeof parsed === "object" && parsed.plans && typeof parsed.plans === "object"
        ? parsed.plans
        : (parsed && typeof parsed === "object" ? parsed : {});
    return pruneDailyPlansMap(map, now);
  } catch (err: any) {
    console.warn("[DailyPlanPersistence] Notice loading data/daily-plans.json:", err?.message || err);
    return {};
  }
}

export function initDailyPlanPersistence(
  filePath = DEFAULT_DAILY_PLANS_FILE_PATH,
  scope = "api_unified",
  options?: { enableInUnitTest?: boolean }
): { loadedCount: number; filePath: string } {
  const isUnitTest = process.env.QUANTEX_UNIT_TEST === "1" || process.env.NODE_ENV === "test";
  if (isUnitTest && !options?.enableInUnitTest) {
    registerDailyPlanPersistCallback(null);
    return { loadedCount: 0, filePath };
  }

  const loaded = loadDailyPlansFromDisk(filePath);
  const loadedCount = hydrateDailyPlans(loaded, scope);

  setDailyPlanPersistHookEnabled(true);
  registerDailyPlanPersistCallback((records) => {
    try {
      saveDailyPlansAtomic(records, filePath);
    } catch (err: any) {
      console.warn("[DailyPlanPersistence] Notice saving data/daily-plans.json:", err?.message || err);
    }
  });

  if (Object.keys(loaded).length !== loadedCount && fs.existsSync(filePath)) {
    try {
      saveDailyPlansAtomic(exportDailyPlansByCanonicalKey(scope), filePath);
    } catch {}
  }

  return { loadedCount, filePath };
}
