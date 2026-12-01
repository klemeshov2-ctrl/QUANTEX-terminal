import assert from "node:assert";
import fs from "node:fs";
import path from "node:path";
import {
  ZIGZAG_TIMING_CONFIG,
  computeSigmaPerBar,
  computeExpectedTouchBars,
  computeVolatilityCone,
  computeReflectionTouchProbability,
  computeEmpiricalAtrToSigma,
  computeEmpiricalTouchTable,
  lookupEmpiricalTouchProbability,
  formatScoreBadge,
  matchCalibrationBucketFrequency,
  formatLevelProbabilityTag
} from "../src/lib/forecastChartMath";
import { atrWilderSeries } from "../src/lib/indicators";
import { parseCsvCandles } from "../scripts/backtest";
import { registerSuite } from "./helpers/vitestCompat";

async function run() {
  console.log("=== [QUANTEX STAGE 6 + 8.6] ТЕСТЫ ОТРИСОВКИ ГРАФИКА, КОНУСА И ЭМПИРИЧЕСКОЙ ТАБЛИЦЫ КАСАНИЙ ===");

  // 1. Время достижения уровней зависит от ATR и ТФ, не захардкожено на +8
  {
    const spot = 4000;
    const distanceToTp1 = 12;

    const sigma15m = computeSigmaPerBar({ atr: 4.5, spot, tfSec: 900, gexQuality: "unavailable" });
    const sigma4h = computeSigmaPerBar({ atr: 22.5, spot, tfSec: 14400, gexQuality: "unavailable" });
    assert.strictEqual(sigma15m.source, "ATR");
    assert.strictEqual(sigma4h.source, "ATR");
    assert.ok(Math.abs(sigma15m.sigmaBar - 4.5 / 1.25) < 1e-6);

    // 8.6(г): явная эмпирическая оценка ATR/sigma должна переопределять дефолт 1.25
    const sigmaEmpRatio = computeSigmaPerBar({ atr: 4.5, spot, tfSec: 900, gexQuality: "unavailable", atrToSigma: 1.05 });
    assert.ok(Math.abs(sigmaEmpRatio.sigmaBar - 4.5 / 1.05) < 1e-6);

    const bars15m = computeExpectedTouchBars(distanceToTp1, sigma15m.sigmaBar);
    const bars4h = computeExpectedTouchBars(distanceToTp1, sigma4h.sigmaBar);
    assert.notStrictEqual(bars15m, bars4h, "Время достижения TP1 на 15m и 4h должно меняться согласно ATR");
    assert.strictEqual(bars15m, 11, "15m: (12 / 3.6)^2 = 11.11 -> 11 баров (не +8)");
    assert.strictEqual(bars4h, 2, "4h: (12 / 18)^2 = 0.44 -> clamp minBars=2");

    const farBars15m = computeExpectedTouchBars(60, sigma15m.sigmaBar);
    const farBars4h = computeExpectedTouchBars(60, sigma4h.sigmaBar);
    assert.strictEqual(farBars15m, ZIGZAG_TIMING_CONFIG.maxBars, "Дальняя цель на 15m ограничена maxBars");
    assert.strictEqual(farBars4h, 11, "На 4h та же дистанция достижима быстрее в барах");

    console.log(`✅ [PASS] Stage 6.1: Тайминг зигзага зависит от ATR/ТФ (15m=${bars15m}б, 4h=${bars4h}б)`);
  }

  // 2. Конус волатильности ±1σ / ±2σ строится от закрытой свечи и растёт строго как √t (ATR и live IV)
  {
    const spot = 4000;
    const liveIv = computeSigmaPerBar({
      atr: 5.0,
      spot,
      tfSec: 900,
      impliedVolPct: 18.0,
      gexQuality: "live"
    });
    assert.strictEqual(liveIv.source, "IV", "При живом GEX σ_bar должна браться из IV");
    const expectedIvSigma = spot * 0.18 * Math.sqrt(900 / (365 * 86400));
    assert.ok(Math.abs(liveIv.sigmaBar - expectedIvSigma) < 1e-6);

    const staleIv = computeSigmaPerBar({
      atr: 5.0,
      spot,
      tfSec: 900,
      impliedVolPct: 18.0,
      gexQuality: "stale"
    });
    assert.strictEqual(staleIv.source, "ATR", "При неживом GEX σ_bar должна падать на ATR/divisor");

    const cone = computeVolatilityCone({
      startLogical: 198,
      startTime: 1_700_000_000,
      startPrice: 4000,
      sigmaBar: 4.0,
      tfSec: 900,
      source: "ATR",
      horizonBars: 20
    });
    assert.ok(cone && cone.points.length === 21);
    const p0 = cone.points[0];
    const p1 = cone.points[1];
    const p4 = cone.points[4];
    const p9 = cone.points[9];
    assert.strictEqual(p0.upper1, 4000);
    assert.strictEqual(p0.lower1, 4000);
    assert.ok(Math.abs((p1.upper1 - 4000) - 4.0) < 1e-9);
    assert.ok(Math.abs((p4.upper1 - 4000) - 2 * (p1.upper1 - 4000)) < 1e-9);
    assert.ok(Math.abs((p9.upper1 - 4000) - 3 * (p1.upper1 - 4000)) < 1e-9);
    assert.ok(Math.abs((p4.upper2 - 4000) - 2 * (p4.upper1 - 4000)) < 1e-9);

    console.log("✅ [PASS] Stage 6.2: Конус ±1σ / ±2σ растёт строго как √t и поддерживает live IV / ATR fallback");
  }

  // 3. 8.6 Эмпирическая таблица касаний, ATR/σ и подписи уровней
  {
    const p0 = computeReflectionTouchProbability(0, 4.0, 20);
    const pNear = computeReflectionTouchProbability(5, 4.0, 20);
    const pFar = computeReflectionTouchProbability(30, 4.0, 20);
    assert.strictEqual(p0, 1);
    assert.ok(pNear > pFar && pNear > 0 && pNear < 1 && pFar >= 0 && pFar < 1);

    const noCal = matchCalibrationBucketFrequency(0.75, [
      { bucket: "0.70-0.80", minScore: 0.7, maxScore: 0.8, sampleSize: 12, winsTp1: 8, historicalFrequencyPct: null }
    ]);
    assert.strictEqual(noCal, null, "При n < 30 историческая частота не выдумывается");

    // 8.6(в): при отсутствии эмпирики — "модельная верхняя оценка"
    const tagNoEmp = formatLevelProbabilityTag(pNear, null, null);
    assert.ok(tagNoEmp.includes("модельная верхняя оценка:"), `Ожидалась 'модельная верхняя оценка:', получено: ${tagNoEmp}`);
    assert.ok(!tagNoEmp.includes("историческая частота "), "Без эмпирики не должно быть исторической частоты");

    // 8.6(б): при наличии эмпирики (n >= 30) — "историческая частота X% (n=...)" без завышенной модели
    const tagWithEmp = formatLevelProbabilityTag(pNear, { frequencyPct: 48.2, sampleSize: 450 }, null);
    assert.ok(tagWithEmp.includes("историческая частота 48% (n=450)"), `Получено: ${tagWithEmp}`);
    assert.ok(!tagWithEmp.includes("модельная верхняя оценка"), "При наличии эмпирики теоретическая оценка скрывается");

    // 8.6(а, г): Проверка на свечах data/sample.csv и сравнение с прямым пересчётом <= 3 п.п.
    const candles = parseCsvCandles("data/sample.csv").slice(-600);
    const horizon = 20;
    const table = computeEmpiricalTouchTable(candles, { horizonBars: horizon, lookbackBars: 500 });
    assert.ok(table !== null && table.buckets.length === 8, "Таблица касаний должна содержать 8 корзин (0.5..4.0 ATR)");
    assert.ok(table.atrToSigma > 0.7 && table.atrToSigma < 2.2, `ATR/σ из данных должен быть реалистичен (получено ${table.atrToSigma})`);

    // Прямой независимый пересчёт на том же окне
    const relevant = candles.slice(-(500 + 14 + horizon));
    const atrSer = atrWilderSeries(relevant, 14);
    const endOrigin = relevant.length - 1 - horizon;
    const startOrigin = Math.max(14, endOrigin - 500 + 1);

    for (const d of [1.0, 2.0, 3.0, 4.0]) {
      let upCnt = 0;
      let dnCnt = 0;
      let total = 0;
      for (let i = startOrigin; i <= endOrigin; i++) {
        const a = atrSer[i];
        if (!Number.isFinite(a) || a <= 0) continue;
        let hiMax = -Infinity;
        let loMin = Infinity;
        for (let j = i + 1; j <= i + horizon; j++) {
          if (relevant[j].high > hiMax) hiMax = relevant[j].high;
          if (relevant[j].low < loMin) loMin = relevant[j].low;
        }
        total++;
        if (hiMax - relevant[i].close >= d * a) upCnt++;
        if (relevant[i].close - loMin >= d * a) dnCnt++;
      }
      const directUpPct = (upCnt / total) * 100;
      const directDnPct = (dnCnt / total) * 100;
      const lookupUp = lookupEmpiricalTouchProbability(table, d, "UP");
      const lookupDn = lookupEmpiricalTouchProbability(table, d, "DOWN");
      assert.ok(lookupUp && lookupDn, `Для d=${d} должны быть эмпирические значения`);
      const diffUp = Math.abs(lookupUp!.frequencyPct - directUpPct);
      const diffDn = Math.abs(lookupDn!.frequencyPct - directDnPct);
      assert.ok(diffUp <= 3.0, `Расхождение UP при d=${d} ATR = ${diffUp.toFixed(2)} п.п. (> 3 п.п.)`);
      assert.ok(diffDn <= 3.0, `Расхождение DOWN при d=${d} ATR = ${diffDn.toFixed(2)} п.п. (> 3 п.п.)`);
    }

    const atrToSigFallback = computeEmpiricalAtrToSigma(candles.slice(0, 10));
    assert.strictEqual(atrToSigFallback, 1.25, "При < 21 баре используется фолбэк 1.25");

    console.log(
      `✅ [PASS] Stage 6.3 / 8.6: Эмпирика касаний <= 3 п.п. от прямого пересчёта (n=${table.buckets[0].sampleSize}, ATR/σ=${table.atrToSigma.toFixed(2)})`
    );
  }

  // 4. Метка [S=…] всегда включает число слоёв и gexQuality
  {
    const badgeLive = formatScoreBadge(0.78, 5, "live");
    assert.ok(badgeLive.includes("S=0.78") && badgeLive.includes("5 сл.") && badgeLive.includes("GEX:живой"));
    const badgeDegraded = formatScoreBadge(0.62, 3, "degraded");
    assert.ok(badgeDegraded.includes("3 сл.") && badgeDegraded.includes("GEX:усечённый"));
    const badgeUnavailable = formatScoreBadge(0.50, 2, "unavailable");
    assert.ok(badgeUnavailable.includes("2 сл.") && badgeUnavailable.includes("GEX:нет"));

    console.log(`✅ [PASS] Stage 6.4: Метка скоринга формат OK -> ${badgeLive}`);
  }

  // 5. Статическая проверка UI-компонента и графического примитива (переключатель, дефолт false, newsUnknown)
  {
    const stationSrc = fs.readFileSync(
      path.resolve(process.cwd(), "src/components/AutonomousTradingStation.tsx"),
      "utf-8"
    );
    const primitiveSrc = fs.readFileSync(
      path.resolve(process.cwd(), "src/components/TradingViewZonesPrimitive.ts"),
      "utf-8"
    );

    assert.ok(
      stationSrc.includes('getInitialPref("showScheme", "quantex_show_scheme", false)'),
      "Переключатель showScheme по умолчанию должен быть выключен (false)"
    );
    assert.ok(stationSrc.includes("Показывать схему"), "В интерфейсе должен быть переключатель 'Показывать схему'");
    assert.ok(stationSrc.includes("схема сценария (не прогноз)"), "Зигзаг должен подписываться как 'схема сценария (не прогноз)'");
    assert.ok(stationSrc.includes("Новости: н/д"), "В интерфейсе должен отображаться индикатор newsUnknown");
    assert.ok(!stationSrc.includes("[S=${"), "Не должно оставаться голых меток [S=...] без числа слоёв и gexQuality");
    assert.ok(primitiveSrc.includes("data.volatilityCone"), "Примитив графика должен отрисовывать volatilityCone");
    assert.ok(primitiveSrc.includes("fc.schemeLabel"), "Примитив графика должен отрисовывать schemeLabel");

    console.log("✅ [PASS] Stage 6.5: Статический аудит AutonomousTradingStation & TradingViewZonesPrimitive OK");
  }

  console.log("=== [QUANTEX STAGE 6 + 8.6] ВСЕ ТЕСТЫ УСПЕШНО ПРОЙДЕНЫ: 5/5 PASS ===");
}

registerSuite("Регрессия Этап 6 + 8.6: График, конус волатильности и эмпирика касаний", run);

