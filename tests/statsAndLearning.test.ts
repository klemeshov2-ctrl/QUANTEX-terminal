import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import {
  isValidIndicatorSetupPayload,
  recordOrUpdateIndicatorSetup,
  evaluateIndicatorSetups,
  computeIndicatorOverallStats,
  deleteIndicatorSetup,
  getUnifiedLayerWeights,
  getUnifiedLayerWeightsReport,
  loadUnifiedLayerWeights,
  resetUnifiedLayerWeights
} from "../server/indicatorStatsEngine.js";

import {
  recordAiForecast,
  evaluateForecastOutcomes,
  computeAiLearningStats,
  getAiFeedbackLoopContext,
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
  console.log("=== [QUANTEX] Запуск тестов статистики индикатора и самообучения ИИ ===");

  const snapIndicator = snapshotFile(INDICATOR_FILE);
  const snapWeights = snapshotFile(WEIGHTS_FILE);
  const snapJournal = snapshotFile(JOURNAL_FILE);
  const snapRules = snapshotFile(RULES_FILE);

  const createdSetupIds: string[] = [];
  const createdForecastIds: string[] = [];
  const createdRuleIds: string[] = [];

  try {
    // 1. Индикатор: одиночный TP1 (без TP2) должен приниматься и закрываться как WIN_TP1
    const singleTpPayload = {
      forecast: {
        direction: "LONG",
        p1Entry: 3860.0,
        p2Tp1: 3875.0,
        p3Tp2: 0,
        invalidLevelSl: 3850.0,
        activeTrailingSl: 3850.0,
        rrTp1: 1.5,
        probability: 82,
        leg1Hit: false,
        setupName: "TEST_UFE_SINGLE_TP"
      },
      activeLayers: ["L1", "L2", "L3", "L5"]
    };
    assert.equal(isValidIndicatorSetupPayload(singleTpPayload), true, "Одиночный TP1 с R=1.5 должен быть валиден");

    const setup1 = recordOrUpdateIndicatorSetup("TESTGOLD_15m", singleTpPayload);
    assert.ok(setup1, "Setup 1 должен создаться");
    createdSetupIds.push(setup1.id);
    assert.deepEqual(setup1.activeLayers, ["L1", "L2", "L3", "L5"], "Active layers должны сохраниться");

    // 2. Индикатор: многоцелевой SHORT и оценка SL -> LOSS_SL + обновление UFE весов
    const shortPayload = {
      forecast: {
        direction: "SHORT",
        p1Entry: 3880.0,
        p2Tp1: 3862.0,
        p3Tp2: 3845.0,
        invalidLevelSl: 3890.0,
        activeTrailingSl: 3890.0,
        rrTp1: 1.8,
        probability: 76,
        leg1Hit: false,
        setupName: "TEST_UFE_MULTI_SHORT"
      },
      activeLayers: ["L1", "L4", "L6"]
    };
    const setup2 = recordOrUpdateIndicatorSetup("TESTBTC_1h", shortPayload);
    assert.ok(setup2, "Setup 2 должен создаться");
    createdSetupIds.push(setup2.id);

    // 2b. Проверка парсинга _COUNTER ключа и защиты от ложного срабатывания по историческим свечам до создания сетапа
    const counterSetup = recordOrUpdateIndicatorSetup("TESTGOLD_15m_COUNTER", {
      forecast: {
        direction: "LONG",
        p1Entry: 3865.0,
        p2Tp1: 3880.0,
        p3Tp2: 0,
        invalidLevelSl: 3855.0,
        activeTrailingSl: 3855.0,
        rrTp1: 1.5,
        counterTrend: true
      }
    });
    assert.ok(counterSetup, "Counter setup должен создаться");
    createdSetupIds.push(counterSetup.id);
    assert.equal(counterSetup.ticker, "TESTGOLD", "_COUNTER ключ не должен портить ticker");
    assert.equal(counterSetup.timeframe, "15m", "_COUNTER ключ не должен портить timeframe");

    // Передаем бар, начавшийся ДО counterSetup.createdTimestamp с ложным пробоем SL: он должен игнорироваться
    evaluateIndicatorSetups({
      TESTGOLD: {
        currentPrice: 3868.0,
        bars: [
          { timeMs: counterSetup.createdTimestamp - 60_000, high: 3890.0, low: 3840.0 }
        ]
      }
    });
    assert.equal(counterSetup.status, "PENDING", "Свеча ДО создания сетапа не должна вызывать ложный стоп/тейк");
    deleteIndicatorSetup(counterSetup.id);

    // Активируем вход setup1 и setup2 закрытым баром после createdTimestamp (скаляр high/low без bars больше не закрывает сделки)
    const baseTs = Math.max(setup1.createdTimestamp, setup2.createdTimestamp) + 60_000;
    evaluateIndicatorSetups({
      TESTGOLD: {
        currentPrice: 3860.0,
        bars: [{ timeMs: baseTs, high: 3862.0, low: 3859.0, isClosed: true }]
      },
      TESTBTC: {
        currentPrice: 3880.0,
        bars: [{ timeMs: baseTs, high: 3882.0, low: 3878.0, isClosed: true }]
      }
    });

    // Затем setup1 достигает TP1 -> WIN_TP1; setup2 срывает SL -> LOSS_SL на следующем закрытом баре
    resetUnifiedLayerWeights();
    const evalRes = evaluateIndicatorSetups({
      TESTGOLD: {
        currentPrice: 3875.5,
        bars: [{ timeMs: baseTs + 60_000, high: 3876.0, low: 3861.0, isClosed: true }]
      },
      TESTBTC: {
        currentPrice: 3891.0,
        bars: [{ timeMs: baseTs + 60_000, high: 3892.0, low: 3879.0, isClosed: true }]
      }
    });
    assert.equal(evalRes.wins >= 1, true, "Setup 1 должен закрыться в WIN_TP1");
    assert.equal(evalRes.losses >= 1, true, "Setup 2 должен закрыться в LOSS_SL");
    assert.equal(setup1.status, "WIN_TP1", "Одиночный TP1 должен давать WIN_TP1");
    assert.equal(setup2.status, "LOSS_SL", "Срыв SL должен давать LOSS_SL");

    // 3. Проверка адаптивных весов 7 слоёв UFE и персистентности recentHistory
    const weightsReport = getUnifiedLayerWeightsReport();
    assert.equal(weightsReport.totalTrades, 7, "L1,L2,L3,L5 (4 WIN) + L1,L4,L6 (3 LOSS) = 7 layer events");
    const weightSum = Object.values(getUnifiedLayerWeights()).reduce((s, v) => s + v, 0);
    assert.ok(Math.abs(weightSum - 1.0) <= 0.02, `Сумма весов UFE должна быть ~1.0 (got ${weightSum})`);
    // При n < 30 на слой веса должны оставаться замороженными на базовых значениях
    assert.equal(weightsReport.stats.L1.weightFrozen, true, "При n < 30 вес слоя L1 заморожен");
    // Проверим, что recentHistory записан на диск и перечитывается при loadUnifiedLayerWeights()
    const rawWeightsOnDisk = JSON.parse(fs.readFileSync(WEIGHTS_FILE, "utf-8"));
    assert.equal(Array.isArray(rawWeightsOnDisk.recentHistory) && rawWeightsOnDisk.recentHistory.length === 7, true, "recentHistory должен сохраняться на диск");
    loadUnifiedLayerWeights();
    assert.equal(getUnifiedLayerWeightsReport().totalTrades, 7, "После перезагрузки recentHistory должен сохранять totalTrades=7");

    // 4. Проверка агрегированной статистики индикатора (ticker profitFactor, avgR, recentCompleted)
    const indStats = computeIndicatorOverallStats();
    assert.ok(indStats.byTicker["TESTGOLD"], "byTicker должен содержать TESTGOLD");
    assert.equal(indStats.byTicker["TESTGOLD"].wins, 1);
    assert.ok(indStats.byTicker["TESTGOLD"].avgR >= 1.4, "byTicker avgR должен считаться реально");
    assert.ok(indStats.byTimeframe["15m"].avgR !== 0, "byTimeframe avgR должен считаться реально");
    assert.equal(indStats.recentCompleted.some((s) => s.status === "ACTIVE" || s.status === "PENDING"), false, "recentCompleted не должен содержать незавершённые сделки");
    console.log("✅ [PASS] Тест 1-4: Индикатор (Single/Multi TP, BE/SL, UFE Layer Adaptation + recentHistory, per-ticker/TF metrics) OK");

    // 5. ИИ-самообучение: валидация уровней (отброс <= 0), оценка LOSS -> автогенерация правила + Feedback Loop
    assert.throws(() => {
      recordAiForecast({
        ticker: "TESTAI",
        direction: "LONG",
        entryPrice: 3860,
        tp1: 0,
        tp2: 0,
        sl: 0,
        provider: "TestAI"
      });
    }, /Invalid forecast/, "Нулевые SL/TP должны отклоняться");

    const rulesBefore = computeAiLearningStats().rules.map((r) => r.id);

    const aiFcWin = recordAiForecast({
      ticker: "TESTAIWIN",
      timeframe: "15m",
      direction: "LONG",
      entryPrice: 3860,
      tp1: 3875,
      tp2: 3875, // single-TP
      sl: 3850,
      gexRegime: "POSITIVE_GAMMA",
      provider: "DeepSeek"
    });
    createdForecastIds.push(aiFcWin.id);

    const aiFcLoss = recordAiForecast({
      ticker: "TESTAILOSS",
      timeframe: "1h",
      direction: "SHORT",
      entryPrice: 3860,
      tp1: 3840,
      tp2: 3825,
      sl: 3872,
      gexRegime: "NEGATIVE_GAMMA",
      provider: "Google Gemini"
    });
    createdForecastIds.push(aiFcLoss.id);

    const aiBarTs = Math.max(aiFcWin.createdTimestamp, aiFcLoss.createdTimestamp) + 60_000;
    const aiEval = evaluateForecastOutcomes({
      TESTAIWIN: {
        currentPrice: 3876,
        bars: [
          { timeMs: aiBarTs, high: 3862, low: 3859, isClosed: true },
          { timeMs: aiBarTs + 60_000, high: 3877, low: 3861, isClosed: true }
        ]
      },
      TESTAILOSS: {
        currentPrice: 3875,
        bars: [
          { timeMs: aiBarTs, high: 3862, low: 3858, isClosed: true },
          { timeMs: aiBarTs + 60_000, high: 3876, low: 3861, isClosed: true }
        ]
      }
    });
    assert.equal(aiEval.wins >= 1, true, "AI WIN должен зафиксироваться");
    assert.equal(aiEval.losses >= 1, true, "AI LOSS должен зафиксироваться");
    assert.equal(aiFcWin.winLevel, "TP1", "Одиночный TP у ИИ должен фиксироваться как TP1, а не TP2");

    const statsAfterAi = computeAiLearningStats();
    const newRules = statsAfterAi.rules.filter((r) => !rulesBefore.includes(r.id));
    for (const nr of newRules) createdRuleIds.push(nr.id);
    assert.ok(newRules.length >= 1, "После LOSS ИИ должен автоматически создать или обновить правило");

    const feedbackPrompt = getAiFeedbackLoopContext("TESTAILOSS");
    assert.ok(feedbackPrompt.includes("TESTAILOSS"), "Feedback loop должен содержать тикер из свежей ошибки");
    assert.ok(!feedbackPrompt.includes("Put Wall 4120"), "Feedback loop не должен содержать хардкодный фейковый текст 4120");
    console.log("✅ [PASS] Тест 5: ИИ-журнал (валидация, WIN/LOSS оценка, авто-генерация правила, честный Feedback Loop) OK");
  } finally {
    for (const id of createdSetupIds) deleteIndicatorSetup(id);
    for (const id of createdForecastIds) deleteForecastRecord(id);
    for (const id of createdRuleIds) deleteLearnedRule(id);

    // Ждём дольше 400ms debounced persist перед восстановлением снапшотов
    await new Promise((r) => setTimeout(r, 550));
    restoreFile(INDICATOR_FILE, snapIndicator);
    restoreFile(WEIGHTS_FILE, snapWeights);
    restoreFile(JOURNAL_FILE, snapJournal);
    restoreFile(RULES_FILE, snapRules);
    // Убираем возможные отложенные таймеры после восстановления
    await new Promise((r) => setTimeout(r, 50));
  }

  console.log("=== [QUANTEX] ВСЕ ТЕСТЫ СТАТИСТИКИ И САМООБУЧЕНИЯ ПРОЙДЕНЫ УСПЕШНО! ===");
}

registerSuite("Статистика индикатора и самообучение ИИ (statsAndLearning)", runTests);
