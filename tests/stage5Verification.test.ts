import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import {
  recordOrUpdateIndicatorSetup,
  evaluateIndicatorSetups,
  computeIndicatorOverallStats,
  deleteIndicatorSetup,
  resetIndicatorStats,
  resetUnifiedLayerWeights,
  recordUnifiedLayerOutcome,
  getUnifiedLayerWeights,
  getUnifiedLayerWeightsReport,
  wilsonConfidenceInterval,
  DEFAULT_UNIFIED_LAYER_WEIGHTS
} from "../server/indicatorStatsEngine.js";

import {
  recordAiForecast,
  evaluateForecastOutcomes,
  computeAiLearningStats,
  deleteForecastRecord,
  deleteLearnedRule
} from "../server/aiLearningEngine.js";
import { registerSuite } from "./helpers/vitestCompat";

const DATA_DIR = path.resolve(process.cwd(), "data");
const INDICATOR_FILE = path.join(DATA_DIR, "indicator-setups-history.json");
const WEIGHTS_FILE = path.join(DATA_DIR, "unified-layer-weights.json");
const JOURNAL_FILE = path.join(DATA_DIR, "ai-forecast-journal.json");
const RULES_FILE = path.join(DATA_DIR, "ai-learned-rules.json");

function snapshotFile(filePath: string): string | null {
  return fs.existsSync(filePath) ? fs.readFileSync(filePath, "utf-8") : null;
}

function restoreFile(filePath: string, content: string | null): void {
  if (content === null) {
    if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
  } else {
    fs.writeFileSync(filePath, content, "utf-8");
  }
}

async function runTests() {
  console.log("=== [Stage 5] Верификация хронологической оценки исходов и самообучения весов ===");

  const snapIndicator = snapshotFile(INDICATOR_FILE);
  const snapWeights = snapshotFile(WEIGHTS_FILE);
  const snapJournal = snapshotFile(JOURNAL_FILE);
  const snapRules = snapshotFile(RULES_FILE);

  const createdIds: string[] = [];
  const createdForecastIds: string[] = [];
  const rulesBefore = computeAiLearningStats().rules.map((r) => r.id);

  try {
    resetIndicatorStats();
    resetUnifiedLayerWeights();

    // 1. Тест «стоп раньше цели в разных барах -> LOSS_SL»
    const s1 = recordOrUpdateIndicatorSetup("S5STOPFIRST_15m", {
      forecast: {
        direction: "LONG",
        p1Entry: 3000,
        p2Tp1: 3020,
        p3Tp2: 0,
        invalidLevelSl: 2990,
        activeTrailingSl: 2990,
        rrTp1: 2.0
      }
    });
    assert.ok(s1);
    createdIds.push(s1.id);
    const t0 = s1.createdTimestamp;

    const r1 = evaluateIndicatorSetups({
      S5STOPFIRST: {
        currentPrice: 3025,
        bars: [
          { timeMs: t0 + 60_000, high: 3002, low: 2999, isClosed: true }, // касание входа
          { timeMs: t0 + 120_000, high: 3005, low: 2989, isClosed: true }, // стоп на баре 2
          { timeMs: t0 + 180_000, high: 3025, low: 3001, isClosed: true }  // цель на баре 3
        ]
      }
    });
    assert.equal(s1.status, "LOSS_SL", "Стоп раньше цели в разных барах обязан давать LOSS_SL");
    assert.equal(r1.losses, 1);
    assert.equal(r1.wins, 0);

    // 2. Тест «цель и стоп в одном баре -> LOSS_SL» (и индикатор, и aiLearningEngine)
    const s2 = recordOrUpdateIndicatorSetup("S5SAMEBAR_15m", {
      forecast: {
        direction: "LONG",
        p1Entry: 3000,
        p2Tp1: 3015,
        p3Tp2: 0,
        invalidLevelSl: 2990,
        activeTrailingSl: 2990,
        rrTp1: 1.5
      }
    });
    assert.ok(s2);
    createdIds.push(s2.id);

    evaluateIndicatorSetups({
      S5SAMEBAR: {
        currentPrice: 3020,
        bars: [
          { timeMs: s2.createdTimestamp + 60_000, high: 3001, low: 2999, isClosed: true }, // вход
          { timeMs: s2.createdTimestamp + 120_000, high: 3020, low: 2988, isClosed: true } // и TP1, и SL в одном баре
        ]
      }
    });
    assert.equal(s2.status, "LOSS_SL", "Консервативно: цель и стоп в одном баре -> LOSS_SL");

    const aiSameBar = recordAiForecast({
      ticker: "S5AISAME",
      timeframe: "15m",
      direction: "SHORT",
      entryPrice: 3000,
      tp1: 2980,
      tp2: 2970,
      sl: 3010,
      provider: "TestAI"
    });
    createdForecastIds.push(aiSameBar.id);
    evaluateForecastOutcomes({
      S5AISAME: {
        currentPrice: 2980,
        bars: [
          { timeMs: aiSameBar.createdTimestamp + 60_000, high: 3002, low: 2998, isClosed: true }, // вход
          { timeMs: aiSameBar.createdTimestamp + 120_000, high: 3012, low: 2975, isClosed: true } // оба уровня в одном баре
        ]
      }
    });
    assert.equal(aiSameBar.status, "LOSS", "AI: цель и стоп в одном баре -> LOSS");

    // 3. Тест «TP до входа не засчитывается -> MISSED_ENTRY»
    const s3 = recordOrUpdateIndicatorSetup("S5TPBEFORE_15m", {
      forecast: {
        direction: "LONG",
        p1Entry: 3000,
        p2Tp1: 3020,
        p3Tp2: 0,
        invalidLevelSl: 2990,
        activeTrailingSl: 2990,
        rrTp1: 2.0
      }
    });
    assert.ok(s3);
    createdIds.push(s3.id);

    const r3 = evaluateIndicatorSetups({
      S5TPBEFORE: {
        currentPrice: 3025,
        bars: [
          // Цена выше зоны входа 3000 (low 3005 > 3000), сразу дошла до TP1 3020
          { timeMs: s3.createdTimestamp + 60_000, high: 3025, low: 3005, isClosed: true }
        ]
      }
    });
    assert.equal(s3.status, "MISSED_ENTRY", "TP до касания входа не засчитывается как победа");
    assert.equal(r3.wins, 0);

    // 4. Тест «скаляр high/low без bars не закрывает сделку в WIN/LOSS»
    const s4Scalar = recordOrUpdateIndicatorSetup("S5SCALAR_15m", {
      forecast: {
        direction: "LONG",
        p1Entry: 3000,
        p2Tp1: 3020,
        p3Tp2: 0,
        invalidLevelSl: 2990,
        activeTrailingSl: 2990,
        rrTp1: 2.0
      }
    });
    assert.ok(s4Scalar);
    createdIds.push(s4Scalar.id);

    evaluateIndicatorSetups({
      S5SCALAR: { currentPrice: 3050, high: 3055, low: 2980 }
    });
    assert.equal(s4Scalar.status, "PENDING", "Без массива баров сетап не должен закрываться по скалярному high/low");
    deleteIndicatorSetup(s4Scalar.id);

    // 5. Тест «безубыток BE не увеличивает win-rate» + expectancyR + Wilson CI + maxDrawdownR
    resetIndicatorStats();
    const sWin = recordOrUpdateIndicatorSetup("S5WIN_15m", {
      forecast: {
        direction: "LONG",
        p1Entry: 3000,
        p2Tp1: 3015,
        p3Tp2: 0,
        invalidLevelSl: 2990,
        activeTrailingSl: 2990,
        rrTp1: 1.5
      }
    });
    const sLoss = recordOrUpdateIndicatorSetup("S5LOSS_15m", {
      forecast: {
        direction: "LONG",
        p1Entry: 3000,
        p2Tp1: 3015,
        p3Tp2: 0,
        invalidLevelSl: 2990,
        activeTrailingSl: 2990,
        rrTp1: 1.5
      }
    });
    const sBe = recordOrUpdateIndicatorSetup("S5BE_15m", {
      forecast: {
        direction: "LONG",
        p1Entry: 3000,
        p2Tp1: 3015,
        p3Tp2: 3030, // есть TP2 -> после TP1 переводим стоп в BE (+0.05R), затем закрытие по BE
        invalidLevelSl: 2990,
        activeTrailingSl: 2990,
        rrTp1: 1.5
      },
      activeLayers: ["L1", "L2"]
    });
    assert.ok(sWin && sLoss && sBe);
    createdIds.push(sWin.id, sLoss.id, sBe.id);

    const bt = Math.max(sWin.createdTimestamp, sLoss.createdTimestamp, sBe.createdTimestamp) + 60_000;
    const resBe = evaluateIndicatorSetups({
      S5WIN: {
        currentPrice: 3016,
        bars: [
          { timeMs: bt, high: 3002, low: 2999, isClosed: true },
          { timeMs: bt + 60_000, high: 3016, low: 3000, isClosed: true }
        ]
      },
      S5LOSS: {
        currentPrice: 2989,
        bars: [
          { timeMs: bt, high: 3002, low: 2999, isClosed: true },
          { timeMs: bt + 60_000, high: 3002, low: 2989, isClosed: true }
        ]
      },
      S5BE: {
        currentPrice: 3000.2,
        bars: [
          { timeMs: bt, high: 3002, low: 2999, isClosed: true }, // вход
          { timeMs: bt + 60_000, high: 3016, low: 2999.5, isClosed: true }, // TP1 -> трейл в BE 3000.5
          { timeMs: bt + 120_000, high: 3005, low: 3000.0, isClosed: true } // откат к BE 3000.5
        ]
      }
    });
    assert.equal(sBe.status, "BE", `Трейлинг BE (+0.05R) обязан иметь статус BE, получено ${sBe.status}`);
    assert.equal(resBe.be, 1);

    const overall = computeIndicatorOverallStats();
    assert.equal(overall.totalWins, 1);
    assert.equal(overall.totalLosses, 1);
    assert.equal(overall.totalBe, 1);
    assert.equal(overall.winLossN, 2);
    assert.equal(overall.n, 3);
    assert.equal(overall.winRate, 50, "BE не должен завышать win-rate (1 WIN vs 1 LOSS = 50%)");
    const expectedWilson = wilsonConfidenceInterval(1, 2);
    assert.equal(overall.wilsonLower, expectedWilson.lower);
    assert.equal(overall.wilsonUpper, expectedWilson.upper);
    assert.ok(Math.abs(overall.expectancyR - (1.5 - 1.0 + (sBe.pnlR ?? 0)) / 3) < 0.05, "expectancyR считается по всем закрытым сделкам включая BE");
    assert.ok(overall.maxDrawdownR >= 0, "maxDrawdownR рассчитан");

    // 6. Тест заморозки весов при n < 30, Байеса p0 = 1 / (1 + R), ±10% макс шага при n >= 30
    resetUnifiedLayerWeights();
    for (let i = 0; i < 20; i++) {
      recordUnifiedLayerOutcome(["L1", "L2"], "WIN", 1.5, `w_pre_${i}`);
    }
    const preWeights = getUnifiedLayerWeights();
    assert.deepEqual(preWeights, DEFAULT_UNIFIED_LAYER_WEIGHTS, "До n >= 30 веса слоёв заморожены");

    for (let i = 0; i < 15; i++) {
      recordUnifiedLayerOutcome(["L1", "L2"], "WIN", 1.5, `w_post_${i}`);
    }
    const postReport = getUnifiedLayerWeightsReport();
    assert.equal(postReport.stats.L1.weightFrozen, false, "При n >= 30 вес L1 разморожен");
    assert.ok(Math.abs(postReport.stats.L1.baselineP0 - 0.4) < 0.01, "База p0 при R=1.5 должна быть 1/(1+1.5)=0.4");
    assert.ok(postReport.stats.L1.attributionNote.includes("приблизительная"), "Атрибуция честно помечена как приблизительная");
    const postSum = Object.values(postReport.weights).reduce((s, v) => s + v, 0);
    assert.ok(Math.abs(postSum - 1.0) <= 0.01, `Сумма весов после обновления = 1.0 (got ${postSum})`);
    for (const id of ["L1", "L2"] as const) {
      const ratio = postReport.weights[id] / DEFAULT_UNIFIED_LAYER_WEIGHTS[id];
      assert.ok(ratio <= 1.105 && ratio >= 0.895, `Шаг изменения веса ${id} ограничен ±10% (ratio=${ratio})`);
    }

    // Проверка статистики aiLearningEngine (n, expectancyR, wilsonLower/Upper, maxDrawdownR)
    const aiStats = computeAiLearningStats();
    assert.ok(typeof aiStats.n === "number" && aiStats.n >= 1);
    assert.ok(typeof aiStats.expectancyR === "number");
    assert.ok(typeof aiStats.maxDrawdownR === "number");
    assert.ok(typeof aiStats.wilsonLower === "number" && typeof aiStats.wilsonUpper === "number");
    assert.ok(aiStats.wilsonUpper >= aiStats.winRate && aiStats.wilsonLower <= aiStats.winRate);

    console.log("✅ [PASS] Все проверки Stage 5 пройдены (хронология, same-bar SL, pre-entry TP, BE, Wilson CI, freeze n<30, Bayes k=20).");
  } finally {
    for (const id of createdIds) deleteIndicatorSetup(id);
    for (const id of createdForecastIds) deleteForecastRecord(id);
    const rulesAfter = computeAiLearningStats().rules.map((r) => r.id);
    for (const rId of rulesAfter) {
      if (!rulesBefore.includes(rId)) deleteLearnedRule(rId);
    }
    await new Promise((r) => setTimeout(r, 550));
    restoreFile(INDICATOR_FILE, snapIndicator);
    restoreFile(WEIGHTS_FILE, snapWeights);
    restoreFile(JOURNAL_FILE, snapJournal);
    restoreFile(RULES_FILE, snapRules);
    await new Promise((r) => setTimeout(r, 50));
  }
}

registerSuite("Регрессия Этап 5: Статистика исходов, Wilson CI и веса слоёв", runTests);
