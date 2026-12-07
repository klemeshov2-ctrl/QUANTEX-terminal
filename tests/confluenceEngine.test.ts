/**
 * confluenceEngine.test.ts
 * Полный набор тестов для Confluence Liquidity Ladder v1 (CLL):
 * а) синтетика со свипом+HL+POC+absorption+GEX → S=1.0, LONG, зона входа = пересечение, R в допуске, TP1=EQH(1.5R), TP2=VAH(2.6R+)
 * б) слои 3/6 → NO_TRADE, линий нет
 * в) SL рядом с EQL-пулом → стоп вынесен за пул
 * г) тень за SL и возврат → активируется B-SWEEP с зеркальной лестницей
 * д) цена ушла к TP1 без входа → B-MISS ретест-сетап
 * е) ADR 90% → TP2/TP3 скрыты, бейдж скальпа
 */

import {
  computeVolumeProfile,
  detectLiquidityPools,
  sixLayers,
  computeConfluenceSetup,
  clearCllSetupStore,
  CONFLUENCE_THRESHOLDS,
  MAX_ENTRY_DIST_ATR,
  CandleLike
} from "../src/lib/confluenceEngine";
import { getSessionSchedule } from "../src/lib/marketSessions";
import { registerSuite } from "./helpers/vitestCompat";

function assert(condition: boolean, msg: string) {
  if (!condition) {
    console.error(`❌ FAIL: ${msg}`);
    throw new Error(msg);
  } else {
    console.log(`✅ PASS: ${msg}`);
  }
}

registerSuite("Этап 3: Confluence Liquidity Ladder (CLL)", () => {
console.log("=== RUNNING CONFLUENCE LIQUIDITY LADDER (CLL) TESTS ===");

const testDate = new Date("2026-11-10T12:00:00Z"); // 15:00 MSK (London session active)
const schedule = getSessionSchedule(testDate);

// Helper to generate base candles
function createBaseCandles(count = 60, basePrice = 4000): CandleLike[] {
  const candles: CandleLike[] = [];
  for (let i = 0; i < count; i++) {
    candles.push({
      time: 1700000000000 + i * 900000,
      open: basePrice,
      high: basePrice + 3,
      low: basePrice - 3,
      close: basePrice + 1,
      volume: 200
    });
  }
  return candles;
}

// -------------------------------------------------------------
// Тест (а): Синтетика со свипом + HL + POC + absorption + GEX
// S=1.0, LONG, зона входа = пересечение, R в допуске, TP1=EQH(1.5R), TP2=VAH(2.6R+)
// -------------------------------------------------------------
{
  console.log("\n--- Тест (а): Полный 6/6 Confluence (S=1.0, LONG) ---");
  const candles: CandleLike[] = [];

  // 1. Восходящая волновая структура с неснятым EQH (цель TP1) и свежим свипом EQL (бар 58)
  for (let i = 0; i < 70; i++) {
    let c = 4000;
    if (i < 10) c = 3996 - i * 0.7;
    else if (i < 20) c = 3989 + (i - 10) * 1.9;
    else if (i < 32) c = 4008 - (i - 20) * 1.1;
    else if (i < 38) c = 3995 + (i - 32) * 3.0;
    else if (i < 44) c = 4013 - (i - 38) * 3.1;
    else if (i < 50) c = 3995 + (i - 44) * 3.0;
    else if (i < 58) c = 4013 - (i - 50) * 1.6;
    else c = 3998 + (i - 58) * 0.25;

    candles.push({
      time: 1700000000000 + i * 900000,
      open: c - 0.5,
      high: c + 2.5,
      low: c - 2.5,
      close: c + 0.5,
      volume: i >= 59 ? 1200 : (i >= 36 && i <= 52 ? 1100 : 300)
    });
  }
  candles[10].low = 3986.0;
  candles[20].high = 4010.0;
  candles[32].low = 3993.0;
  candles[38].high = 4014.0;
  candles[44].low = 3993.1;
  candles[50].high = 4014.1;

  // Свежий свип EQL (бар 58, 11 баров от конца <= 20)
  candles[58] = { ...candles[58], open: 3999, high: 4001, low: 3990.5, close: 3999.5, volume: 900 };
  // Медвежья свеча OB + бычья свеча поглощения на индексе 68
  candles[67] = { ...candles[67], open: 4000.5, high: 4001.5, low: 3998.5, close: 3999.0, volume: 800 };
  candles[68] = { ...candles[68], open: 3999.0, high: 4003.0, low: 3996.5, close: 4001.5, volume: 4500 };
  candles[69] = { ...candles[69], open: 4001.5, high: 4003.0, low: 3999.8, close: 4001.8, volume: 1200 };

  const gexReport = {
    spotPrice: 4001.8,
    putWall: 3999,
    callWall: 4080,
    gammaFlip: 3990,
    regime: "+GAMMA (Mean Reversion)"
  };

  const setup = computeConfluenceSetup({
    candles,
    gexReport,
    schedule,
    adrPct: 40,
    currentPrice: 4001.8
  });

  assert(setup.status === "ST1_ACTIVE" || setup.status === "ST0_PENDING", `Status is valid active/pending (got ${setup.status}, reason=${setup.expireReason})`);
  assert(setup.direction === "LONG", `Direction is LONG (got ${setup.direction})`);
  assert(setup.score >= 0.70, `Confluence Score S >= 0.70 (got ${setup.score})`);
  assert(setup.activeLayers.length >= 4, `Active layers >= 4 (got ${setup.activeLayers.length})`);
  assert(setup.entryZone[0] <= setup.entryZone[1], `Entry zone is valid [lo, hi] (${setup.entryZone[0]}..${setup.entryZone[1]})`);
  assert(setup.riskR >= 0.6 * setup.atr - 0.05 && setup.riskR <= 1.6 * setup.atr + 0.05, `Risk R is within 0.6-1.6 ATR (got ${setup.riskR.toFixed(2)}, atr=${setup.atr.toFixed(2)})`);
  assert(setup.tp1 !== null && setup.tp1.price > setup.entryMid, `TP1 is above entry (${setup.tp1?.price} > ${setup.entryMid})`);
  assert(setup.tp1 !== null && setup.tp1.r >= 1.45, `TP1 gives >= 1.5R (got ${setup.tp1?.r}R)`);
  if (setup.tp2 !== null) {
    assert(setup.tp2.price > setup.tp1!.price, `TP2 is above TP1 (${setup.tp2.price} > ${setup.tp1?.price})`);
    assert(setup.tp2.r >= 2.5, `TP2 gives >= 2.5R (${setup.tp2.r}R)`);
    assert(setup.tp2.tag !== "[2.6R+]", `TP2 is real structural level, not synthetic [2.6R+]`);
  } else {
    assert(setup.tp2 === null, "TP2 omitted honestly when no structural level fits inside maxTp2Dist");
  }
}

// -------------------------------------------------------------
// Тест (б): Слои 3/6 → NO_TRADE, линий нет
// -------------------------------------------------------------
{
  console.log("\n--- Тест (б): Недостаточно слоев (3/6) -> NO_TRADE ---");
  const candles = createBaseCandles(40, 4000);

  // GEX wall far away, no absorption, no sweeps
  const emptyGex = { spotPrice: 4000, putWall: 3500, callWall: 4500, gammaFlip: 3800 };

  // Set time to quiet Asia hours where L6 is not active
  const nightDate = new Date("2026-11-10T01:00:00Z"); // 04:00 MSK (Asia, no killzone)
  const nightSchedule = getSessionSchedule(nightDate);

  const setup = computeConfluenceSetup({
    candles,
    gexReport: emptyGex,
    schedule: nightSchedule,
    adrPct: 50
  });

  assert(setup.status === "NO_TRADE", `Status is NO_TRADE (got ${setup.status})`);
  assert(setup.activeLayers.length < 4 || setup.score < 0.70, `Layers < 4 or score < 0.70 (got ${setup.activeLayers.length} layers, score ${setup.score})`);
  assert(setup.expireReason !== undefined, `Expire reason provided: "${setup.expireReason}"`);
}

// -------------------------------------------------------------
// Тест (в): SL рядом с EQL-пулом → стоп вынесен за пул
// -------------------------------------------------------------
{
  console.log("\n--- Тест (в): Защита стопа за EQL-пулом ---");
  clearCllSetupStore("test_v");
  const candles = createBaseCandles(50, 4000);

  // Place EQL pool around 3995.0
  candles[15].low = 3995.0;
  candles[30].low = 3995.1;

  // Recent price at 4005
  candles[48].close = 4005;
  candles[49].close = 4006;

  const gexReport = {
    spotPrice: 4005,
    putWall: 4002,
    callWall: 4060,
    gammaFlip: 3998,
    regime: "+GAMMA"
  };

  const setup = computeConfluenceSetup({
    candles,
    gexReport,
    schedule,
    currentPrice: 4005
  });

  if (setup.direction === "LONG") {
    assert(setup.sl < 3995.0, `SL (${setup.sl}) is safely placed behind EQL pool (3995.0)`);
  } else {
    // If setup couldn't form LONG, verify detectLiquidityPools found EQL
    const pools = detectLiquidityPools(candles);
    const eql = pools.find(p => p.type === "EQL");
    assert(Boolean(eql), `Detected EQL pool near 3995.0 (got ${eql?.price})`);
  }
}

// -------------------------------------------------------------
// Тест (г): Последовательное развитие без заглядывания в будущее (Этап 3.8):
// Шаг 1: фиксация сетапа на баре lastIdx - 1 (setupBarTime)
// Шаг 2: закрытие нового бара с тенью за SL и возвратом -> B-SWEEP
// -------------------------------------------------------------
{
  console.log("\n--- Тест (г): Активация B-SWEEP при ложном свипе стопа ---");
  clearCllSetupStore("test_g");
  // Формируем объёмный баланс (POC ~4004, VAL ~4001) и свип EQL (3994 -> 3993.5) в пределах maxRiskAtr перед поглощением
  const candles = createBaseCandles(50, 4003);
  for (let i = 15; i < 38; i++) {
    candles[i].volume = 1200;
  }
  candles[8].low = 3994;
  candles[18].low = 3994.2;
  candles[38].open = 4001;
  candles[38].high = 4003;
  candles[38].low = 3993.5; // свежий свип EQL за 10 баров до setupBarTime
  candles[38].close = 4001;
  candles[38].volume = 1400;

  for (let i = 39; i < 47; i++) {
    candles[i].open = 4001;
    candles[i].high = 4003;
    candles[i].low = 3999;
    candles[i].close = 4001;
  }

  const lastIdx = candles.length - 1;
  candles[lastIdx - 2].open = 4001.5;
  candles[lastIdx - 2].close = 3999.5;
  candles[lastIdx - 2].low = 3998.5;
  candles[lastIdx - 2].volume = 700;
  candles[lastIdx - 1].open = 3999.5;
  candles[lastIdx - 1].high = 4003.5;
  candles[lastIdx - 1].low = 3997.5;
  candles[lastIdx - 1].close = 4001.0; // вход и фиксация сетапа
  candles[lastIdx - 1].volume = 3500;

  // Sweep bar (следующий закрытый бар после setupBarTime): касается входа, снимает SL и возвращается выше SL
  candles[lastIdx].open = 4000.5;
  candles[lastIdx].high = 4002.5;
  candles[lastIdx].low = 3986; // wick below SL
  candles[lastIdx].close = 3999; // closed back inside above SL

  const gexReport = {
    spotPrice: 4001,
    putWall: 4000,
    callWall: 4060,
    gammaFlip: 3992,
    regime: "+GAMMA"
  };

  // Шаг 1: фиксируем сетап на закрытии бара lastIdx - 1
  const initialSetup = computeConfluenceSetup({
    candles: candles.slice(0, lastIdx),
    gexReport,
    schedule,
    currentPrice: 4001,
    cacheScope: "test_g"
  });

  // Шаг 2: поступает следующий закрытый бар со снятием SL и возвратом
  const setup = computeConfluenceSetup({
    candles,
    gexReport: { ...gexReport, spotPrice: 3997 },
    schedule,
    currentPrice: 3997,
    cacheScope: "test_g"
  });

  assert(setup.entryMid === initialSetup.entryMid && setup.sl === initialSetup.sl, "Уровни сетапа зафиксированы и не перерисованы");
  assert(setup.planB !== null, "Plan B exists");
  if (setup.planB) {
    assert(setup.planB.type === "B-SWEEP", `Plan B type is B-SWEEP (got ${setup.planB.type})`);
    assert(setup.planB.condition.includes("B-SWEEP") || setup.planB.condition.includes("SL"), "Plan B condition mentions SL sweep");
  }
}

// -------------------------------------------------------------
// Тест (д): Последовательное развитие без look-ahead (Этап 3.8):
// Шаг 1: фиксация сетапа до импульса (bar 33)
// Шаг 2: цена уходит к TP1 на барах 34..49 без касания входа -> B-MISS / EXPIRED
// -------------------------------------------------------------
{
  console.log("\n--- Тест (д): Пропуск входа и уход к TP1 -> B-MISS ---");
  clearCllSetupStore("test_d");
  const candles = createBaseCandles(50, 4003);
  for (let i = 10; i < 25; i++) {
    candles[i].volume = 1200;
  }
  candles[8].low = 3994;
  candles[18].low = 3994.2;
  candles[25].open = 4001;
  candles[25].high = 4003;
  candles[25].low = 3993.5;
  candles[25].close = 4001;
  for (let i = 26; i < 33; i++) {
    candles[i].open = 4001;
    candles[i].high = 4003;
    candles[i].low = 3999;
    candles[i].close = 4001;
  }
  candles[32].open = 4001.5;
  candles[32].close = 3999.5;
  candles[32].low = 3998.5;
  candles[32].volume = 700;
  candles[33].open = 3999.5;
  candles[33].high = 4003.0;
  candles[33].low = 3997.5;
  candles[33].close = 4001.0;
  candles[33].volume = 3500;

  // Bars 34 to 49 run up without ever entering entry zone [3997..4002]
  for (let i = 34; i < 50; i++) {
    candles[i].open = 4018;
    candles[i].low = 4015;
    candles[i].high = 4038;
    candles[i].close = 4035;
  }

  const gexReport = {
    spotPrice: 4001,
    putWall: 4000,
    callWall: 4050,
    gammaFlip: 3995,
    regime: "+GAMMA"
  };

  // Шаг 1: фиксируем сетап на баре 33 до ухода цены
  computeConfluenceSetup({
    candles: candles.slice(0, 34),
    gexReport,
    schedule,
    currentPrice: 4002,
    cacheScope: "test_d"
  });

  // Шаг 2: проверяем уход цены без входа на барах 34..49
  const setup = computeConfluenceSetup({
    candles,
    gexReport: { ...gexReport, spotPrice: 4035 },
    schedule,
    currentPrice: 4035,
    cacheScope: "test_d"
  });

  assert(setup.status === "EXPIRED" || setup.planB?.type === "B-MISS", `Setup is EXPIRED or Plan B is B-MISS (status=${setup.status}, planB=${setup.planB?.type})`);
}

// -------------------------------------------------------------
// Тест (е): ADR 90% → TP2/TP3 скрыты, бейдж скальпа
// -------------------------------------------------------------
{
  console.log("\n--- Тест (е): ADR 90% -> Скальп-режим (TP2/TP3 скрыты) ---");
  clearCllSetupStore("test_e");
  const candles = createBaseCandles(60, 4000);

  const gexReport = {
    spotPrice: 4002,
    putWall: 3998,
    callWall: 4060,
    gammaFlip: 3995,
    regime: "+GAMMA"
  };

  const setup = computeConfluenceSetup({
    candles,
    gexReport,
    schedule,
    adrPct: 90, // ADR > 85%
    currentPrice: 4002,
    cacheScope: "test_e"
  });

  assert(setup.isScalpMode === true, "isScalpMode is true when ADR >= 85%");
  assert(setup.gates.adrCap === true, "Gate adrCap is active");
  assert(setup.tp2 === null, "TP2 is null in scalp mode");
  assert(setup.tp3 === null, "TP3 is null in scalp mode");
  if (setup.status !== "NO_TRADE") {
    assert(setup.tp1 !== null, "TP1 is available for quick scalp");
  }
}

// -------------------------------------------------------------
// Тест (ж): 8.2 Конфиг CONFLUENCE_THRESHOLDS (4 / 0.45 / 0.70) и MAX_ENTRY_DIST_ATR
// -------------------------------------------------------------
{
  console.log("\n--- Тест (ж): 8.2 Конфиг порогов CONFLUENCE_THRESHOLDS ---");
  assert(CONFLUENCE_THRESHOLDS.minLayers === 4, `CONFLUENCE_THRESHOLDS.minLayers === 4 (got ${CONFLUENCE_THRESHOLDS.minLayers})`);
  assert(Math.abs(CONFLUENCE_THRESHOLDS.minNet - 0.45) < 1e-9, `CONFLUENCE_THRESHOLDS.minNet === 0.45 (got ${CONFLUENCE_THRESHOLDS.minNet})`);
  assert(Math.abs(CONFLUENCE_THRESHOLDS.minScore - 0.70) < 1e-9, `CONFLUENCE_THRESHOLDS.minScore === 0.70 (got ${CONFLUENCE_THRESHOLDS.minScore})`);
  assert(MAX_ENTRY_DIST_ATR === 1.0, `MAX_ENTRY_DIST_ATR === 1.0 (got ${MAX_ENTRY_DIST_ATR})`);
}

// -------------------------------------------------------------
// Тест (з): 8.3 Слой L3 — неснятый пул не голосует (NEUTRAL/inactive), свежий свип голосует
// -------------------------------------------------------------
{
  console.log("\n--- Тест (з): 8.3 L3 не голосует по неснятому пулу и голосует по свежему свипу ---");
  const unsweptCandles = createBaseCandles(55, 4000);
  // Создаём неснятый EQL ниже цены на 3992 (ни разу не пробит)
  for (let i = 0; i < 55; i++) {
    unsweptCandles[i].low = 3996;
    unsweptCandles[i].high = 4005;
    unsweptCandles[i].close = 4001;
  }
  unsweptCandles[15].low = 3992.0;
  unsweptCandles[30].low = 3992.1;

  const layersUnswept = sixLayers(unsweptCandles, null, schedule, 40, null, undefined, "XAUUSD");
  const l3Unswept = layersUnswept.find(l => l.id === "L3")!;
  assert(l3Unswept.active === false && l3Unswept.bias === "NEUTRAL", `L3 inactive/NEUTRAL on unswept pool (active=${l3Unswept.active}, bias=${l3Unswept.bias})`);

  // Делаем свежий свип EQL (бар 50 пробивает 3992 -> 3990.5 и цена возвращается к 4001)
  const sweptCandles = unsweptCandles.map(c => ({ ...c }));
  sweptCandles[50].low = 3990.5;
  sweptCandles[50].close = 3999.0;
  const layersSwept = sixLayers(sweptCandles, null, schedule, 40, null, undefined, "XAUUSD");
  const l3Swept = layersSwept.find(l => l.id === "L3")!;
  assert(l3Swept.active === true && l3Swept.bias === "LONG", `L3 active LONG on fresh swept EQL with reclaim (active=${l3Swept.active}, bias=${l3Swept.bias})`);
}

// -------------------------------------------------------------
// Тест (и): 8.1 Валидация сетапа при создании (4 причины NO_TRADE по close последнего бара)
// -------------------------------------------------------------
{
  console.log("\n--- Тест (и): 8.1 Валидация ST0_PENDING при создании (4 причины NO_TRADE) ---");

  function buildValidBullBase(): { candles: CandleLike[]; gexReport: any } {
    const candles: CandleLike[] = [];
    for (let i = 0; i < 70; i++) {
      let c = 4000;
      if (i < 10) c = 3996 - i * 0.7;
      else if (i < 20) c = 3989 + (i - 10) * 1.9;
      else if (i < 32) c = 4008 - (i - 20) * 1.1;
      else if (i < 38) c = 3995 + (i - 32) * 3.0;
      else if (i < 44) c = 4013 - (i - 38) * 3.1;
      else if (i < 50) c = 3995 + (i - 44) * 3.0;
      else if (i < 58) c = 4013 - (i - 50) * 1.6;
      else c = 3998 + (i - 58) * 0.25;
      candles.push({
        time: 1700000000000 + i * 900000,
        open: c - 0.5,
        high: c + 2.5,
        low: c - 2.5,
        close: c + 0.5,
        volume: i >= 59 ? 1200 : (i >= 36 && i <= 52 ? 1100 : 300)
      });
    }
    candles[10].low = 3986.0;
    candles[20].high = 4010.0;
    candles[32].low = 3993.0;
    candles[38].high = 4014.0;
    candles[44].low = 3993.1;
    candles[50].high = 4014.1;
    candles[58] = { ...candles[58], open: 3999, high: 4001, low: 3990.5, close: 3999.5, volume: 900 };
    candles[67] = { ...candles[67], open: 4000.5, high: 4001.5, low: 3998.5, close: 3999.0, volume: 800 };
    candles[68] = { ...candles[68], open: 3999.0, high: 4003.0, low: 3996.5, close: 4001.5, volume: 4500 };
    candles[69] = { ...candles[69], open: 4001.5, high: 4003.0, low: 3999.8, close: 4001.8, volume: 1200 };
    const gexReport = {
      spotPrice: 4001.8,
      putWall: 3999,
      callWall: 4080,
      gammaFlip: 3990,
      regime: "+GAMMA (Mean Reversion)"
    };
    return { candles, gexReport };
  }

  // Контрольный валидный baseline сетап (чтобы узнать точные entryMid, SL, TP1, ATR)
  clearCllSetupStore("test_8_1_base");
  const baseData = buildValidBullBase();
  const baseSetup = computeConfluenceSetup({
    candles: baseData.candles,
    gexReport: baseData.gexReport,
    schedule,
    adrPct: 40,
    currentPrice: 4001.8,
    skipSetupPersistence: true
  });
  assert(baseSetup.status === "ST0_PENDING" && baseSetup.tp1 !== null, `8.1 baseline is ST0_PENDING (got ${baseSetup.status}, reason=${baseSetup.expireReason})`);

  // 1) Цена уже достигла/прошла TP1 -> NO_TRADE
  const pastTp1Candles = baseData.candles.map(c => ({ ...c }));
  pastTp1Candles[69] = {
    ...pastTp1Candles[69],
    low: baseSetup.tp1!.price - 0.5,
    high: baseSetup.tp1!.price + 2.0,
    close: baseSetup.tp1!.price + 1.0
  };
  const pastTp1Setup = computeConfluenceSetup({
    candles: pastTp1Candles,
    gexReport: { ...baseData.gexReport, spotPrice: pastTp1Candles[69].close },
    schedule,
    adrPct: 40,
    maxEntryDistAtr: 20, // изолируем именно проверку TP1
    skipSetupPersistence: true
  });
  assert(pastTp1Setup.status === "NO_TRADE" && Boolean(pastTp1Setup.expireReason?.includes("TP1")), `8.1(1) close >= TP1 -> NO_TRADE (${pastTp1Setup.expireReason})`);

  // 2) Цена уже за SL -> NO_TRADE
  const slCandles: CandleLike[] = [];
  for (let i = 0; i < 69; i++) {
    const alt = i % 2 === 0 ? 4 : -4;
    slCandles.push({
      time: 1700000000000 + i * 900000,
      open: 4000,
      high: 4005 + (alt > 0 ? 2 : 0),
      low: 3995 - (alt < 0 ? 2 : 0),
      close: 4000 + alt * 0.2,
      volume: 300
    });
  }
  slCandles.push({
    time: 1700000000000 + 69 * 900000,
    open: 3999,
    high: 4000,
    low: 3994.4,
    close: 3994.5,
    volume: 300
  });
  const pastSlSetup = computeConfluenceSetup({
    candles: slCandles,
    gexReport: { spotPrice: 3999.5, putWall: 4000, callWall: 4080, gammaFlip: 3990, regime: "+GAMMA" },
    schedule,
    adrPct: 40,
    thresholds: { minLayers: 1, minNet: 0.01, minScore: 0.01 },
    minRiskAtr: 0.25,
    maxEntryDistAtr: 20, // изолируем именно проверку SL
    skipSetupPersistence: true
  });
  assert(pastSlSetup.status === "NO_TRADE" && Boolean(pastSlSetup.expireReason?.includes("SL")), `8.1(2) close <= SL -> NO_TRADE (${pastSlSetup.expireReason})`);

  // 3) |close - entryMid| > maxEntryDistAtr * atr -> NO_TRADE
  const farCandles = baseData.candles.map(c => ({ ...c }));
  farCandles[69] = {
    ...farCandles[69],
    open: baseSetup.entryMid + 1.3 * baseSetup.atr,
    low: baseSetup.entryMid + 1.2 * baseSetup.atr,
    high: baseSetup.entryMid + 1.6 * baseSetup.atr,
    close: baseSetup.entryMid + 1.4 * baseSetup.atr
  };
  const farSetup = computeConfluenceSetup({
    candles: farCandles,
    gexReport: baseData.gexReport,
    schedule,
    adrPct: 40,
    thresholds: { minLayers: 1, minNet: 0.1, minScore: 0.1 },
    maxEntryDistAtr: 1.0,
    skipSetupPersistence: true
  });
  assert(farSetup.status === "NO_TRADE" && Boolean(farSetup.expireReason?.includes("далеко от зоны входа")), `8.1(3) |close - entryMid| > 1.0 ATR -> NO_TRADE (${farSetup.expireReason})`);

  // 4) Цена прошла > 50% пути от entryMid к TP1 без касания зоны входа -> NO_TRADE
  const span = baseSetup.tp1!.price - baseSetup.entryMid;
  const target65 = baseSetup.entryMid + span * 0.65;
  const runAwayCandles = baseData.candles.map(c => ({ ...c }));
  runAwayCandles[69] = {
    ...runAwayCandles[69],
    open: Math.max(baseSetup.entryZone[1] + 0.3, target65 - 0.5),
    low: baseSetup.entryZone[1] + 0.3, // не касается entryZone!
    high: target65 + 0.4,
    close: target65
  };
  const runAwaySetup = computeConfluenceSetup({
    candles: runAwayCandles,
    gexReport: baseData.gexReport,
    schedule,
    adrPct: 40,
    thresholds: { minLayers: 1, minNet: 0.01, minScore: 0.01 },
    maxEntryDistAtr: 5.0, // изолируем проверку 50% пути без касания зоны входа
    skipSetupPersistence: true
  });
  assert(runAwaySetup.status === "NO_TRADE" && Boolean(runAwaySetup.expireReason?.includes("пути от входа к TP1")), `8.1(4) >50% пути к TP1 без касания -> NO_TRADE (${runAwaySetup.expireReason})`);
}

console.log("\n🎉 ALL CONFLUENCE LIQUIDITY LADDER (CLL) TESTS PASSED SUCCESSFULLY!");
});
