import assert from "node:assert/strict";
import { computeUnifiedForecast, clearUfeAntiFlickerCache } from "../src/lib/unifiedForecastEngine";
import { computeAtr } from "../src/lib/confluenceEngine";
import { getSessionSchedule } from "../src/lib/marketSessions";
import { generateSyntheticCandles } from "./helpers/synthetic";
import { registerSuite } from "./helpers/vitestCompat";

/**
 * Этап 7.3 + 8.8: Усиленный тест на отсутствие направленного уклона (zero directional bias).
 * На 40 случайных зёрнах без дрейфа (drift = 0), при продакшен-порогах CONFLUENCE_THRESHOLDS:
 * - число построенных сетапов (LONG/SHORT) >= 600;
 * - доля LONG среди построенных сетапов лежит в симметричном коридоре 47–53%.
 */
async function runBiasTest() {
  console.log("=== [STAGE 7 / 8.8] ТЕСТ ОТСУТСТВИЯ НАПРАВЛЕННОГО УКЛОНА (40 ЗЁРЕН, ДРЕЙФ=0) ===");

  let totalSetups = 0;
  let longCount = 0;
  let shortCount = 0;

  const SEEDS = 40;
  const BARS_PER_SEED = 2200;
  const LOOKBACK_BARS = 220;
  const START_BAR = 220;
  const STEP = 1;
  // Стартуем в понедельник 10:00 UTC (активная европейско-американская сессия для валидного окна)
  const BASE_TIME_MS = Date.UTC(2026, 0, 5, 10, 0, 0);
  // Нейтральный торговый график и умеренный ADR (без направленного уклона)
  const neutralSchedule = getSessionSchedule(new Date(Date.UTC(2026, 0, 7, 14, 0, 0)));
  const neutralAdr = { available: true, adr14: 60, todayRange: 20, usedPct: 33.3 };

  for (let s = 1; s <= SEEDS; s++) {
    const candles = generateSyntheticCandles({
      seed: 1000 + s * 37,
      count: BARS_PER_SEED,
      startPrice: 4000,
      startTimeMs: BASE_TIME_MS,
      intervalMs: 15 * 60_000,
      drift: 0,
      volatility: 0.0028,
      baseVolume: 1200
    });

    for (let endIdx = START_BAR; endIdx < BARS_PER_SEED; endIdx += STEP) {
      const slice = candles.slice(endIdx - LOOKBACK_BARS + 1, endIdx + 1);
      const last = slice[slice.length - 1];
      const spot = last.close;
      const nowMs = last.time;
      const atr = computeAtr(slice, 14);
      const last25 = slice.slice(-25);
      const hi25 = Math.max(...last25.map(x => x.high));
      const lo25 = Math.min(...last25.map(x => x.low));
      const mid25 = (hi25 + lo25) / 2;
      const halfSpan = (hi25 - lo25) / 2;
      const offset = Math.max(0.8 * atr, 0.65 * halfSpan);
      const symGex = {
        spotPrice: spot,
        putWall: Number((mid25 - offset).toFixed(2)),
        callWall: Number((mid25 + offset).toFixed(2)),
        gammaFlip: mid25,
        regime: "+GAMMA"
      };

      const scope = `bias_seed_${s}_bar_${endIdx}`;
      clearUfeAntiFlickerCache();

      const res = computeUnifiedForecast({
        candles: slice,
        symbol: "XAUUSD",
        timeframe: "15m",
        currentPrice: spot,
        gexReport: symGex,
        schedule: neutralSchedule,
        adr: neutralAdr,
        now: nowMs,
        economicEvents: [],
        skipStateTracking: true,
        lastBarClosed: true,
        cacheScope: scope,
        precomputedAtr: atr
      });

      if (res.direction === "LONG") {
        longCount++;
        totalSetups++;
      } else if (res.direction === "SHORT") {
        shortCount++;
        totalSetups++;
      }
    }
  }

  const longSharePct = totalSetups > 0 ? (longCount / totalSetups) * 100 : 0;
  console.log(
    `[Bias Test] seeds=${SEEDS}, setups=${totalSetups}, LONG=${longCount} (${longSharePct.toFixed(2)}%), SHORT=${shortCount}`
  );

  assert.ok(
    totalSetups >= 600,
    `Ожидалось минимум 600 построенных сетапов на 40 зёрнах, получено ${totalSetups}`
  );
  assert.ok(
    longSharePct >= 47 && longSharePct <= 53,
    `Доля LONG=${longSharePct.toFixed(2)}% вышла за пределы 47–53% (обнаружен направленный уклон!)`
  );

  console.log(
    `✅ [PASS] Stage 7.3 / 8.8: Отсутствие уклона подтверждено (${longSharePct.toFixed(2)}% LONG из ${totalSetups} сетапов)`
  );
}

registerSuite("Регрессия Этап 7 / 8.8: отсутствие уклона LONG/SHORT (>= 600 сетапов, 47-53%)", runBiasTest);
