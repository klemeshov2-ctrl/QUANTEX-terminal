process.env.NODE_ENV = "test";
process.env.QUANTEX_UNIT_TEST = "1";

import assert from "node:assert/strict";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  computeZeroGammaFlipWithMeta,
  findCallAndPutWalls,
  computeMaxPainWithRange,
  calculateOptionGreeks,
  getGexReportForAsset,
  clearGexEngineCache,
  type GexStrikeData,
  type GexMarketReport
} from "../server/gexEngine";
import {
  computeOptionCharmPerDay,
  calculateOptionGreeksUnified
} from "../src/lib/indicators";
import {
  f_calc_charm,
  calculateGexProbabilityEngine
} from "../src/lib/pineSuperIndicatorEngine";
import { computeScenarioScoreCalibration } from "../server/indicatorStatsEngine";
import { registerSuite } from "./helpers/vitestCompat";
import { GexProbabilityHero } from "../src/components/GexProbabilityHero";

async function runStage4Tests() {
  console.log("═══════════════════════════════════════════════════════════════════");
  console.log("🧪 STAGE 4 AUDIT VERIFICATION SUITE (GEX & OPTIONS MATH)");
  console.log("═══════════════════════════════════════════════════════════════════\n");

  let passed = 0;

  // 1. Тест на zero-gamma с известным симметричным решением (spot-sweep vs strike-crossing fallback)
  {
    // Два симметричных страйка: Put на K1=3950, Call на K2=4050 с одинаковыми OI и IV при r=0
    // Аналитическая точка равенства гаммы дилеров (BS/Black-76):
    // gamma(S, 3950) == gamma(S, 4050) => d1(S, 3950)^2 == d1(S, 4050)^2 => ln(S/sqrt(K1*K2)) ≈ -0.5*sigma^2*T
    // при S ~ sqrt(3950*4050) = 3999.69
    const T = 14 / 365;
    const sigma = 0.20;
    const g1 = calculateOptionGreeksUnified(4000, 3950, T, sigma, false, 0, { isFutures: false }).gamma;
    const g2 = calculateOptionGreeksUnified(4000, 4050, T, sigma, true, 0, { isFutures: false }).gamma;

    const symStrikes: GexStrikeData[] = [
      {
        strike: 3950,
        callOi: 0,
        putOi: 5000,
        totalOi: 5000,
        callVolume: 0,
        putVolume: 0,
        callGex: 0,
        putGex: -g1 * 5000,
        netGex: -g1 * 5000,
        iv: sigma
      },
      {
        strike: 4050,
        callOi: 5000,
        putOi: 0,
        totalOi: 5000,
        callVolume: 0,
        putVolume: 0,
        callGex: g2 * 5000,
        putGex: 0,
        netGex: g2 * 5000,
        iv: sigma
      }
    ];

    const flipSweep = computeZeroGammaFlipWithMeta(symStrikes, 4000, 10, 1, undefined, undefined, {
      tYears: T,
      dealerSignModel: "standard",
      isFutures: false,
      rate: 0
    });
    assert.equal(flipSweep.flipMethod, "spot-sweep", "Expected spot-sweep method");
    const geometricMid = Math.sqrt(3950 * 4050);
    assert.ok(
      Math.abs(flipSweep.gammaFlip - geometricMid) <= 6,
      `Expected spot-sweep gammaFlip near ${geometricMid.toFixed(1)}, got ${flipSweep.gammaFlip}`
    );

    // Проверка параметра dealerSignModel = "inverse": при смене знака на оба слагаемых ноль остаётся там же,
    // а при асимметричном OI метод должен возвращать корректный spot-sweep
    const flipInv = computeZeroGammaFlipWithMeta(symStrikes, 4000, 10, 1, undefined, undefined, {
      tYears: T,
      dealerSignModel: "inverse",
      isFutures: false,
      rate: 0
    });
    assert.equal(flipInv.flipMethod, "spot-sweep");
    assert.ok(Math.abs(flipInv.gammaFlip - flipSweep.gammaFlip) <= 1e-6);

    // Fallback strike-crossing (если нет OI, только netGex)
    const noOiStrikes = symStrikes.map(s => ({ ...s, callOi: 0, putOi: 0, totalOi: 0 }));
    const flipFallback = computeZeroGammaFlipWithMeta(noOiStrikes, 4000, 10, 1);
    assert.equal(flipFallback.flipMethod, "strike-crossing", "Expected strike-crossing fallback without OI");

    console.log(
      `✅ [PASS] 1. Zero-Gamma spot-sweep=${flipSweep.gammaFlip} (геом. центр ${geometricMid.toFixed(1)}), fallback=${flipFallback.flipMethod}`
    );
    passed++;
  }

  // 2. Call/Put Wall по гамма-экспозиции внутри ожидаемого движения (далёкий лотерейный страйк исключается)
  {
    const spot = 4000;
    const strikesWithLottery: GexStrikeData[] = [
      // Ближние стены в пределах ±2.5*EM (для sigma=0.18, T=7/365 EM ≈ 99.6)
      { strike: 3930, callOi: 50, putOi: 4000, totalOi: 4050, callVolume: 0, putVolume: 0, callGex: 0.2, putGex: -12.5, netGex: -12.3, iv: 0.18 },
      { strike: 3970, callOi: 100, putOi: 4200, totalOi: 4300, callVolume: 0, putVolume: 0, callGex: 0.4, putGex: -9.0, netGex: -8.6, iv: 0.18 },
      { strike: 4040, callOi: 3500, putOi: 100, totalOi: 3600, callVolume: 0, putVolume: 0, callGex: 14.0, putGex: -0.3, netGex: 13.7, iv: 0.18 },
      // Далёкий «лотерейный» страйк с огромным OI, но низкой гаммой и далеко за пределами 2.5*EM (~4250)
      { strike: 4500, callOi: 95000, putOi: 0, totalOi: 95000, callVolume: 0, putVolume: 0, callGex: 0.01, putGex: 0, netGex: 0.01, iv: 0.18 }
    ];

    const res = findCallAndPutWalls(strikesWithLottery, spot, 10, 0, { tYears: 7 / 365, avgIv: 0.18 });
    assert.equal(res.wallMethod, "gex");
    assert.equal(res.callWall, 4040, `Expected callWall=4040 by GEX inside EM (ignoring lottery strike 4500), got ${res.callWall}`);
    assert.equal(res.putWall, 3930, `Expected putWall=3930 by peak |putGex| (-12.5 > -9.0 despite lower OI 4000 < 4200), got ${res.putWall}`);

    console.log(`✅ [PASS] 2. Call/Put Wall по GEX внутри EM: CW=${res.callWall}, PW=${res.putWall}, method=${res.wallMethod}`);
    passed++;
  }

  // 3. Классический Max Pain на маленькой книге с ручным расчётом + отдельное поле maxPainCorridor
  {
    // Книга 3 реальных страйка (без интерполяции и без обнуления границ):
    // K=90: CallOI=0, PutOI=10
    // K=100: CallOI=20, PutOI=20
    // K=110: CallOI=30, PutOI=0
    // Выплата при S=90: Calls = 0; Puts = 10*0 + 20*10 + 0 = 200 -> итого 200
    // Выплата при S=100: Calls = 0; Puts = 10*10 + 20*0 + 0 = 100 -> итого 100 (МИНИМУМ!)
    // Выплата при S=110: Calls = 20*10 + 30*0 = 200; Puts = 10*20 + 20*10 = 400 -> итого 600
    const manualBook: GexStrikeData[] = [
      { strike: 90, callOi: 0, putOi: 10, totalOi: 10, callVolume: 0, putVolume: 0, callGex: 0, putGex: -1, netGex: -1, iv: 0.2 },
      { strike: 100, callOi: 20, putOi: 20, totalOi: 40, callVolume: 0, putVolume: 0, callGex: 1, putGex: -1, netGex: 0, iv: 0.2 },
      { strike: 110, callOi: 30, putOi: 0, totalOi: 30, callVolume: 0, putVolume: 0, callGex: 2, putGex: 0, netGex: 2, iv: 0.2 }
    ];
    const mp = computeMaxPainWithRange(manualBook, 100, 10, 0, 90, 110);
    assert.equal(mp.maxPain, 100, `Expected manual classic Max Pain = 100, got ${mp.maxPain}`);
    assert.ok(Number.isFinite(mp.maxPainCorridor), "Expected maxPainCorridor to be calculated separately");

    console.log(`✅ [PASS] 3. Классический Max Pain по ручной книге = ${mp.maxPain}, maxPainCorridor = ${mp.maxPainCorridor}`);
    passed++;
  }

  // 4. Black-76 (фьючерсы) vs Black-Scholes q=0 (ETF-прокси) + Charm (единый знак и масштаб с конечной разностью)
  {
    const S = 4000;
    const K = 4150;
    const T = 30 / 365;
    const sigma = 0.22;
    const r = 0.05;

    // 4a. Проверка Charm против конечной разности Δ(T - 1/365) - Δ(T) для r=0 и r>0
    const dt = 1e-4; // малый шаг в годах для численной производной, пересчитанной на 1 день
    const dTodayR0 = calculateOptionGreeksUnified(S, K, T, sigma, true, 0, { isFutures: false }).delta;
    const dSoonR0 = calculateOptionGreeksUnified(S, K, T - dt, sigma, true, 0, { isFutures: false }).delta;
    const fdCharmPerDayR0 = ((dSoonR0 - dTodayR0) / dt) / 365;

    const charmGexR0 = calculateOptionGreeks(S, K, T, sigma, true, 0, { isFutures: false }).charm;
    const charmPineR0 = f_calc_charm(S, K, sigma, T, false);

    assert.ok(
      Math.abs(charmGexR0 - fdCharmPerDayR0) < 1e-5,
      `Charm at r=0 (${charmGexR0}) must match finite-diff Δ(T-dt)-Δ(T) (${fdCharmPerDayR0})`
    );
    assert.ok(
      Math.abs(charmGexR0 - charmPineR0) < 1e-10,
      `gexEngine charm (${charmGexR0}) and pineEngine f_calc_charm (${charmPineR0}) MUST be strictly equal`
    );
    // Для OTM call (K > S) при приближении экспирации дельта падает к 0 -> charm < 0
    assert.ok(charmGexR0 < 0, `OTM call charm when T decreases must be negative (<0), got ${charmGexR0}`);

    const dTodayFut = calculateOptionGreeksUnified(S, K, T, sigma, true, r, { isFutures: true }).delta;
    const dSoonFut = calculateOptionGreeksUnified(S, K, T - dt, sigma, true, r, { isFutures: true }).delta;
    const fdCharmFut = ((dSoonFut - dTodayFut) / dt) / 365;
    const charmFut = calculateOptionGreeks(S, K, T, sigma, true, r, { isFutures: true }).charm;
    assert.ok(
      Math.abs(charmFut - fdCharmFut) < 1e-5,
      `Black-76 charm (${charmFut}) must match finite-diff (${fdCharmFut})`
    );

    // 4b. Проверка различия Black-76 и Black-Scholes при r > 0 (дисконт e^{-rT} у дельты/гаммы Black-76)
    const bs = calculateOptionGreeks(S, K, T, sigma, true, r, { isFutures: false });
    const b76 = calculateOptionGreeks(S, K, T, sigma, true, r, { isFutures: true });
    assert.notEqual(Math.round(bs.gamma * 1e6), Math.round(b76.gamma * 1e6), "BS and Black-76 gamma should differ at r=0.05");

    console.log(
      `✅ [PASS] 4. Единый Charm (${charmGexR0.toFixed(6)}/день == pine ${charmPineR0.toFixed(6)}) и Black-76 vs BS (r=0.05)`
    );
    passed++;
  }

  // 5. GLD Proxy и сценарии/отсутствие «вероятности» без калибровки (n < 30 -> н/д)
  {
    const uncal = calculateGexProbabilityEngine({
      spotPrice: 4000,
      callWall: 4050,
      putWall: 3950,
      zeroFlip: 4000,
      totalCallVolume: 10000,
      totalPutVolume: 10000,
      iv: 20,
      rv: 16,
      maxPain: 4000
    });

    assert.equal(uncal.confidenceScore, null, "Without n>=30 calibration confidenceScore must be null (no [54..94] clamp)");
    assert.equal(uncal.isCalibrated, false);
    assert.equal(uncal.sweepProbability, null, "sweepProbability must be null without empirical dataset");
    assert.ok(uncal.scenarioScores.long + uncal.scenarioScores.short + uncal.scenarioScores.flat === 100);
    assert.ok(!uncal.recommendation.includes("Вероятность"), "Recommendation must not claim calibrated probability");

    // Калибровка из indicatorStatsEngine: < 30 -> historicalFrequencyPct === null; >= 30 -> реальный %
    const smallItems = Array.from({ length: 12 }, (_, idx) => ({
      id: `t_${idx}`,
      key: "XAUUSD_15m",
      ticker: "XAUUSD",
      timeframe: "15m",
      setupName: "Test",
      direction: "LONG" as const,
      status: "WIN_TP1" as const,
      entryPrice: 4000,
      tp1: 4020,
      tp2: 4040,
      tp3: 4060,
      initialSl: 3990,
      activeTrailingSl: 3990,
      trailingStageStr: "SL",
      probability: 75,
      createdAt: new Date().toISOString(),
      createdTimestamp: Date.now(),
      timeMsk: "12:00",
      dateMsk: "28.11.2026"
    }));
    const calSmall = computeScenarioScoreCalibration(smallItems);
    const b70Small = calSmall.find(b => b.bucketLabel === "70+ б.");
    assert.ok(b70Small && b70Small.historicalFrequencyPct === null && b70Small.sampleSize === 12);

    const uncalDomScore = Math.max(uncal.scenarioScores.long, uncal.scenarioScores.short, uncal.scenarioScores.flat);
    const largeItems = Array.from({ length: 30 }, (_, idx) => ({
      ...smallItems[0],
      id: `l_${idx}`,
      probability: 75,
      status: idx < 18 ? ("WIN_TP1" as const) : ("LOSS_SL" as const)
    }));
    const calLarge = computeScenarioScoreCalibration(largeItems);
    const b70Large = calLarge.find(b => b.bucketLabel === "70+ б.");
    assert.ok(b70Large && b70Large.sampleSize === 30 && b70Large.historicalFrequencyPct === 60.0);

    const domBucketItems = Array.from({ length: 30 }, (_, idx) => ({
      ...smallItems[0],
      id: `d_${idx}`,
      probability: uncalDomScore,
      status: idx < 18 ? ("WIN_TP1" as const) : ("LOSS_SL" as const)
    }));
    const calDomBucket = computeScenarioScoreCalibration(domBucketItems);

    const withCal = calculateGexProbabilityEngine({
      spotPrice: 4000,
      callWall: 4050,
      putWall: 3950,
      zeroFlip: 4000,
      totalCallVolume: 10000,
      totalPutVolume: 10000,
      iv: 20,
      rv: 16,
      empiricalCalibration: calDomBucket
    });
    assert.equal(withCal.isCalibrated, true);
    assert.equal(withCal.confidenceScore, 60.0);

    // Проверка UI рендера: синтетический отчёт не содержит "Высокая точность" или "Вероятность" в качестве гарантии
    const mockSynthetic: GexMarketReport = {
      asset: "XAUUSD",
      horizon: "WEEK",
      spotPrice: 4000,
      timestamp: new Date().toISOString(),
      source: "Синтетическая модель",
      isSynthetic: true,
      proxy: true,
      dealerSignModel: "standard",
      lowConfidence: true,
      netGexTotal: 10,
      gammaFlip: 4000,
      callWall: 4060,
      putWall: 3940,
      maxPain: 4000,
      strikes: [
        { strike: 3940, callOi: 100, putOi: 4000, totalOi: 4100, callGex: 0.2, putGex: -8, netGex: -7.8, callVolume: 0, putVolume: 0, iv: 0.18 },
        { strike: 4060, callOi: 4000, putOi: 100, totalOi: 4100, callGex: 8, putGex: -0.2, netGex: 7.8, callVolume: 0, putVolume: 0, iv: 0.18 }
      ]
    };
    const html = renderToStaticMarkup(
      React.createElement(GexProbabilityHero, {
        gexReport: mockSynthetic,
        candles: [],
        activeAsset: "XAUUSD"
      })
    );
    assert.ok(!html.includes("Высокая точность"), "UI must NOT render hardcoded 'Высокая точность'");
    assert.ok(html.includes("н/д (мало данных)"), "UI must display 'н/д (мало данных)' when uncalibrated");
    assert.ok(html.includes("Сценарные баллы") && html.includes("модельная оценка"), "UI must label scores as model evaluation");

    console.log(`✅ [PASS] 5. Сценарные баллы, калибровка n>=30 (${b70Large!.historicalFrequencyPct}%), UI без фейкового 'Высокая точность%'`);
    passed++;
  }

  // 6. Smoke-check: GLD proxy flag на XAUUSD GEX при моке GLD (или оффлайн fallback)
  {
    clearGexEngineCache();
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const u = String(input);
      if (u.includes("tradingview.com")) {
        return new Response(JSON.stringify({ close: 4000, open: 3990, high: 4015, low: 3985, rtc: 4000 }), { status: 200 });
      }
      if (u.includes("cboe.com")) {
        return new Response(
          JSON.stringify({
            timestamp: new Date().toISOString(),
            data: {
              current_price: 370,
              options: [
                { option: "GLD261218C00365000", open_interest: 2000, volume: 100, iv: 0.18 },
                { option: "GLD261218P00365000", open_interest: 4000, volume: 200, iv: 0.18 },
                { option: "GLD261218C00370000", open_interest: 3000, volume: 150, iv: 0.18 },
                { option: "GLD261218P00370000", open_interest: 3000, volume: 150, iv: 0.18 },
                { option: "GLD261218C00375000", open_interest: 5000, volume: 250, iv: 0.18 },
                { option: "GLD261218P00375000", open_interest: 1500, volume: 80, iv: 0.18 },
                { option: "GLD261218C00380000", open_interest: 2500, volume: 100, iv: 0.18 },
                { option: "GLD261218P00380000", open_interest: 500, volume: 30, iv: 0.18 }
              ]
            }
          }),
          { status: 200 }
        );
      }
      return new Response("{}", { status: 404 });
    }) as typeof fetch;

    try {
      const rep = await getGexReportForAsset("XAUUSD", "WEEK");
      assert.equal(rep.proxy, true, "GLD option feed for XAUUSD must set proxy: true");
      assert.equal(rep.optionPricingModel, "black-scholes", "ETF proxy GLD must use black-scholes model");
      assert.equal(rep.lowConfidence, true, "GLD proxy without GC=F verification must set lowConfidence: true");
      assert.equal(rep.dealerSignModel, "standard");
      assert.ok(rep.flipMethod === "spot-sweep" || rep.flipMethod === "strike-crossing");
      assert.ok(rep.wallMethod === "gex" || rep.wallMethod === "oi-fallback");
      assert.ok(rep.maxPainCorridor !== undefined);
      console.log(`✅ [PASS] 6. GLD proxy: proxy=${rep.proxy}, model=${rep.optionPricingModel}, lowConfidence=${rep.lowConfidence}, flipMethod=${rep.flipMethod}, wallMethod=${rep.wallMethod}`);
      passed++;
    } finally {
      globalThis.fetch = origFetch;
      clearGexEngineCache();
    }
  }

  // 7. 8.10: Индивидуальная экспирация страйков tYears в computeZeroGammaFlipWithMeta
  {
    const spot = 4000;
    const sigma = 0.22;
    // Ближний пут (2 DTE) vs дальний колл (45 DTE): при одном и том же OI гамма ближнего страйка гораздо выше ->
    // Zero-Gamma Flip заметно смещается относительно расчёта с единым горизонтом 7/365.
    const multiExpiryStrikes: GexStrikeData[] = [
      {
        strike: 3940,
        callOi: 0,
        putOi: 4000,
        totalOi: 4000,
        callVolume: 0,
        putVolume: 0,
        callGex: 0,
        putGex: -8,
        netGex: -8,
        iv: sigma,
        tYears: 2 / 365,
        dte: 2
      },
      {
        strike: 4060,
        callOi: 4000,
        putOi: 0,
        totalOi: 4000,
        callVolume: 0,
        putVolume: 0,
        callGex: 4,
        putGex: 0,
        netGex: 4,
        iv: sigma,
        tYears: 45 / 365,
        dte: 45
      }
    ];

    const perStrikeRes = computeZeroGammaFlipWithMeta(multiExpiryStrikes, spot, 5, 1, undefined, undefined, {
      tYears: 7 / 365,
      dealerSignModel: "standard",
      isFutures: false,
      rate: 0
    });
    assert.equal(perStrikeRes.flipMethod, "spot-sweep");
    assert.equal(perStrikeRes.tYearsApproximation, "per-strike");

    const uniformStrikes = multiExpiryStrikes.map(({ tYears: _t, dte: _d, ...rest }) => rest);
    const uniformRes = computeZeroGammaFlipWithMeta(uniformStrikes, spot, 5, 1, undefined, undefined, {
      tYears: 7 / 365,
      dealerSignModel: "standard",
      isFutures: false,
      rate: 0
    });
    assert.equal(uniformRes.flipMethod, "spot-sweep");
    assert.equal(uniformRes.tYearsApproximation, "uniform-horizon");
    assert.ok(
      Math.abs(perStrikeRes.gammaFlip - uniformRes.gammaFlip) >= 1,
      `Ожидалось заметное различие gammaFlip при разных tYears (${perStrikeRes.gammaFlip}) против uniform (${uniformRes.gammaFlip})`
    );

    console.log(
      `✅ [PASS] 7. 8.10 tYears: per-strike flip=${perStrikeRes.gammaFlip} vs uniform=${uniformRes.gammaFlip}`
    );
    passed++;
  }

  console.log(`\n═══════════════════════════════════════════════════════════════════`);
  console.log(`🎉 STAGE 4 VERIFICATION: ${passed}/7 TESTS PASSED`);
  console.log(`═══════════════════════════════════════════════════════════════════`);
}

registerSuite("Регрессия Этап 4: GEX-математика и калибровка вероятностей", runStage4Tests);
