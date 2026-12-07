import fs from "node:fs";
import { describe, expect, it } from "vitest";
import {
  parseCsvCandlesContent,
  parseCliArgs,
  simulateSetupForward,
  computeExpectancyCi95,
  runOfflineBacktest,
  BacktestCandle
} from "../scripts/backtest";

describe("8.7 & 8.7б: Backtester & Simulator Fixes", () => {
  it("8.7b(а,е): свеча, пробивающая вход и SL на одном баре ожидания, даёт LOSS_SL (а не NO_ENTRY)", () => {
    const candles: BacktestCandle[] = [
      { time: 1_700_000_000_000, open: 102, high: 103, low: 101.5, close: 102, volume: 100 },
      // Бар signalIdx+1 касается зоны входа [100, 101] И одновременно пробивает SL=99
      { time: 1_700_000_900_000, open: 102, high: 102, low: 98.5, close: 98.8, volume: 120 }
    ];

    const realistic = simulateSetupForward({
      candles,
      signalIdx: 0,
      direction: "LONG",
      entryMin: 100,
      entryMax: 101,
      entryMid: 100.5,
      sl: 99,
      tp1: 103.5,
      tp2: null,
      tp3: null,
      riskR: 1.5,
      spread: 0,
      commission: 0,
      mode: "realistic"
    });

    expect(realistic.outcome).toBe("LOSS_SL");
    expect(realistic.pnlR).toBe(-1);

    // Проверка, что оптимистичный режим (legacy) действительно иллюстрирует старое смещение
    const optimistic = simulateSetupForward({
      candles,
      signalIdx: 0,
      direction: "LONG",
      entryMin: 100,
      entryMax: 101,
      entryMid: 100.5,
      sl: 99,
      tp1: 103.5,
      tp2: null,
      tp3: null,
      riskR: 1.5,
      spread: 0,
      commission: 0,
      mode: "optimistic"
    });
    expect(optimistic.outcome).toBe("NO_ENTRY");
    expect(optimistic.pnlR).toBe(0);
  });

  it("8.7b(а): NO_ENTRY только если цена пробила SL, не коснувшись зоны входа", () => {
    const candles: BacktestCandle[] = [
      { time: 1_700_000_000_000, open: 101, high: 101.5, low: 100.5, close: 101, volume: 100 },
      // Гэп/движение мимо зоны [102, 103] (для SHORT): цена уходит выше SL=104 не заходя >=102? Нет, для LONG:
      // вход [100, 101], SL=99 — цена открылась 99.5 и пробила 98.9, не дойдя до 100
      { time: 1_700_000_900_000, open: 99.5, high: 99.8, low: 98.9, close: 99.0, volume: 100 }
    ];
    const res = simulateSetupForward({
      candles,
      signalIdx: 0,
      direction: "LONG",
      entryMin: 100,
      entryMax: 101,
      entryMid: 100.5,
      sl: 99,
      tp1: 103,
      tp2: null,
      tp3: null,
      riskR: 1.5,
      spread: 0,
      commission: 0,
      mode: "realistic"
    });
    expect(res.outcome).toBe("NO_ENTRY");
    expect(res.pnlR).toBe(0);
  });

  it("8.7b(б): вход по краю зоны (без касания entryMid) пересчитывает фактический риск и R на TP1", () => {
    const candles: BacktestCandle[] = [
      { time: 1_700_000_000_000, open: 102, high: 102.5, low: 101.5, close: 102, volume: 100 },
      // Коснулась только верхнего края entryMax=101, не дошла до entryMid=100
      { time: 1_700_000_900_000, open: 102, high: 102, low: 100.6, close: 101.2, volume: 100 },
      // На следующем баре достигла TP1=105
      { time: 1_700_001_800_000, open: 101.2, high: 105.2, low: 101.0, close: 105.0, volume: 100 }
    ];

    const res = simulateSetupForward({
      candles,
      signalIdx: 0,
      direction: "LONG",
      entryMin: 99,
      entryMax: 101,
      entryMid: 100,
      sl: 98, // от entryMax=101 фактический риск = 3 (а не 2 от entryMid=100)
      tp1: 105, // от entryMax=101 прибыль = 4 -> 4/3 = 1.3333R
      tp2: null,
      tp3: null,
      riskR: 2,
      spread: 0,
      commission: 0,
      mode: "realistic"
    });

    expect(res.outcome).toBe("WIN_TP1");
    expect(res.fillPrice).toBe(101);
    expect(res.actualRiskR).toBe(3);
    expect(res.pnlR).toBeCloseTo(4 / 3, 3);
  });

  it("8.7: CSV парсер принимает time | timestamp | datetime (сек, мс, ISO) независимо от регистра", () => {
    const isoCsv = [
      "DateTime,Open,High,Low,Close,Volume",
      "2026-01-06T12:00:00Z,2650,2655,2648,2652,100",
      "2026-01-06T12:15:00Z,2652,2656,2650,2654,120"
    ].join("\n");
    const c1 = parseCsvCandlesContent(isoCsv);
    expect(c1).toHaveLength(2);
    expect(c1[0].time).toBe(Date.parse("2026-01-06T12:00:00Z"));

    const secCsv = [
      "TIMESTAMP,OPEN,HIGH,LOW,CLOSE",
      "1767700800,2650,2655,2648,2652"
    ].join("\n");
    const c2 = parseCsvCandlesContent(secCsv);
    expect(c2).toHaveLength(1);
    expect(c2[0].time).toBe(1767700800 * 1000);
  });

  it("8.7: при n < 100 выдаётся предупреждение статистически не значимо и корректный 95% ДИ", () => {
    const ciSmall = computeExpectancyCi95([-1, 2, -1, 2]);
    expect(ciSmall.statisticallySignificant).toBe(false);
    expect(ciSmall.warning).toContain("статистически не значимо");
    expect(ciSmall.meanR).toBe(0.5);
    expect(ciSmall.ci95LowR).toBeLessThan(0.5);
    expect(ciSmall.ci95HighR).toBeGreaterThan(0.5);
  });

  it("8.7 + 8.1: walk-forward на детерминированных свечах не создаёт сетапы за TP1 и держит медиану <= 1 ATR", () => {
    const res = runOfflineBacktest({
      csvPath: "data/sample.csv",
      symbol: "XAUUSD",
      timeframe: "15m",
      spread: 0.3,
      commission: 0,
      step: 5,
      oos: 0.3,
      window: 300,
      symGex: true,
      writeReport: false
    });
    expect(res.report.splits.full.lag.pastTp1AtCreationPct).toBe(0);
    expect(res.report.splits.full.lag.medianEntryDistAtr).toBeLessThanOrEqual(1.0);

    // Независимый прямой пересчёт ожидания в R по исполненным сделкам
    const executedPnls = res.trades.filter(t => t.outcome !== "NO_ENTRY").map(t => t.pnlR);
    if (executedPnls.length > 0) {
      const directMean = executedPnls.reduce((s, v) => s + v, 0) / executedPnls.length;
      const summary = res.report.splits.full.summary;
      expect(Math.abs(directMean - summary.expectancyR)).toBeLessThanOrEqual(0.002);
      expect(directMean).toBeGreaterThanOrEqual(summary.ci95.ci95LowR - 0.002);
      expect(directMean).toBeLessThanOrEqual(summary.ci95.ci95HighR + 0.002);
    }
  });

  it("9.D1: поддержка --tiers A,B,CT и --scenarios sweep,breakout,poc с 0 дрейфом геометрии и покрытием дней", () => {
    const parsed = parseCliArgs([
      "node",
      "scripts/backtest.ts",
      "data/sample.csv",
      "--tiers",
      "A,B,CT",
      "--scenarios",
      "sweep,breakout,poc",
      "--oos",
      "0.3"
    ]);
    expect(parsed.tiers).toEqual(["A", "B", "CT"]);
    expect(parsed.scenarios).toEqual(["sweep", "breakout", "poc"]);

    const candles = parseCsvCandlesContent(
      fs.readFileSync("data/sample.csv", "utf8")
    ).slice(0, 2400);

    const bt = runOfflineBacktest({
      candles,
      csvPath: "data/sample.csv",
      symbol: "XAUUSD",
      timeframe: "15m",
      spread: 0.3,
      commission: 0,
      step: 4,
      oos: 0.3,
      window: 300,
      tiers: ["A", "B", "CT"],
      scenarios: ["sweep", "breakout", "poc"],
      writeReport: false
    });

    expect(bt.report.tierReports).toBeDefined();
    expect(bt.report.scenarioReports).toBeDefined();
    for (const k of ["A", "B", "CT"]) {
      const row = bt.report.tierReports![k];
      expect(row).toBeDefined();
      expect(row.full.coverage.geometryChangesWhileAlive).toBe(0);
      expect(row.oos.coverage.totalTradingDays).toBeGreaterThan(0);
    }
    for (const s of ["sweep", "breakout", "poc"]) {
      const row = bt.report.scenarioReports![s];
      expect(row).toBeDefined();
      expect(row.full.coverage.geometryChangesWhileAlive).toBe(0);
      expect(row.train.coverage.totalTradingDays).toBeGreaterThan(0);
    }
  });
});
