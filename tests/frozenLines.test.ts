/**
 * tests/frozenLines.test.ts
 * Верификация Этапа 9 (Часть A + D2):
 * 1. Тест 1 (drift_test_reference): фиксированная закрытая свеча, меняется только currentPrice (-1..+1 ATR) -> геометрия не меняется (0 сдвигов), меняется только livePriceStatus.
 * 2. Тест 2: прогон 600 баров XAUUSD M15 из data/XAUUSD_m15.csv -> пока SetupRecord.id жив, entryMid/sl/tp1/tp2/tp3 меняются 0 раз; отсутствие синтеза лестницы по close.
 * 3. Тест 3: новостное окно не удаляет уже активный SetupRecord (gates.newsBlock=true), но блокирует создание нового.
 * 4. Тест 4: атомарная дисковая персистентность (saveSetupsAtomic -> очистка RAM -> loadSetupsFromDisk -> hydrateSetupRecords).
 * 5. Тест 5: все 7 причин перестройки и гистерезис 0.3 ATR + одноразовый шлейф previousGeometry.
 */

process.env.QUANTEX_UNIT_TEST = "1";

import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  computeUnifiedForecast,
  clearUfeAntiFlickerCache
} from "../src/lib/unifiedForecastEngine";
import {
  clearCllSetupStore,
  computeConfluenceSetup,
  CandleLike
} from "../src/lib/confluenceEngine";
import {
  clearSetupRecordStore,
  markManualSetupReset,
  getSetupRecord,
  setSetupRecord,
  getSetupStoreKey,
  exceedsGeometryHysteresis,
  SetupRecord
} from "../src/lib/setupRecordManager";
import {
  saveSetupsAtomic,
  loadSetupsFromDisk,
  initSetupPersistence
} from "../server/setupPersistence";
import { computeAdr } from "../server/propContextEngine";
import { getSessionSchedule, getTradingDayKey } from "../src/lib/marketSessions";
import { registerSuite } from "./helpers/vitestCompat";

import { parseCsvCandlesContent } from "../scripts/backtest";

function loadXauCsv(maxRows?: number): CandleLike[] {
  const realCsvPath = path.resolve(process.cwd(), "data", "XAUUSD_m15.csv");
  if (fs.existsSync(realCsvPath)) {
    const lines = fs.readFileSync(realCsvPath, "utf8").trim().split("\n").slice(1);
    const slice = maxRows ? lines.slice(0, maxRows) : lines;
    return slice.map((l) => {
      const p = l.split(",");
      const rawTime = Number(p[1]);
      return {
        time: rawTime < 1e11 ? rawTime * 1000 : rawTime,
        open: Number(p[2]),
        high: Number(p[3]),
        low: Number(p[4]),
        close: Number(p[5]),
        volume: Number(p[6] || 100)
      };
    });
  }
  const sampleCsvPath = path.resolve(process.cwd(), "data", "sample.csv");
  assert.ok(fs.existsSync(sampleCsvPath), `CSV не найден: ни ${realCsvPath}, ни ${sampleCsvPath}`);
  console.log("ℹ️ [frozenLines.test] data/XAUUSD_m15.csv отсутствует — используется детерминированный data/sample.csv");
  const all = parseCsvCandlesContent(fs.readFileSync(sampleCsvPath, "utf8"));
  return maxRows ? all.slice(0, maxRows) : all;
}

function makeConfluenceBullCandles(startMs = 1700000000000): { candles: CandleLike[]; gexReport: any } {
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
      time: startMs + i * 900_000,
      open: c - 0.5,
      high: c + 2.5,
      low: c - 2.5,
      close: c + 0.5,
      volume: i >= 59 ? 1200 : i >= 36 && i <= 52 ? 1100 : 300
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

registerSuite("Этап 9 (D2): Замороженные линии и жизненный цикл SetupRecord", () => {
  const all = loadXauCsv();
  assert.ok(all.length >= 13000, `Ожидается >= 13000 баров XAUUSD M15, получено ${all.length}`);

  const W = 300;
  const START = 12000;
  const N = 600;

  // -------------------------------------------------------------------------
  // ТЕСТ 1: Фиксированная закрытая свеча, меняется только currentPrice
  // -------------------------------------------------------------------------
  {
    let barsWithSetup = 0;
    let ladderChangedWithPriceOnly = 0;

    for (let i = START; i < START + N; i += 4) {
      const h = all.slice(i + 1 - W, i + 1);
      const bar = h[h.length - 1];
      const base = bar.close;
      const atr = 8.8;
      const adr = computeAdr(h, "XAUUSD");
      const schedule = getSessionSchedule(new Date(bar.time));

      const outs = [-1, -0.5, 0, 0.5, 1].map((k) => {
        clearUfeAntiFlickerCache();
        return computeUnifiedForecast({
          candles: h,
          symbol: "XAUUSD",
          timeframe: "15m",
          currentPrice: base + k * atr,
          gexReport: null,
          schedule,
          adr,
          now: bar.time,
          economicEvents: [],
          skipStateTracking: true,
          lastBarClosed: true,
          cacheScope: `fl_t1_${i}_${k}`,
          thresholds: { minLayers: 2, minNet: 0.25, minScore: 0.45 }
        });
      });

      const activeOuts = outs.filter((o) => o.direction === "LONG" || o.direction === "SHORT");
      if (activeOuts.length === 0) continue;
      barsWithSetup++;

      const geomKey = (o: typeof outs[number]) =>
        [
          o.direction,
          o.entryZone.join(".."),
          o.entryMid.toFixed(2),
          o.sl.toFixed(2),
          o.tp1.price.toFixed(2),
          o.tp2 ? o.tp2.price.toFixed(2) : "null",
          o.tp3 ? o.tp3.price.toFixed(2) : "null"
        ].join("|");

      const uniqueGeom = new Set(outs.map(geomKey));
      if (uniqueGeom.size > 1) {
        ladderChangedWithPriceOnly++;
      }

      // При этом livePriceStatus обновляется в зависимости от текущей цены
      const liveStatuses = new Set(activeOuts.map((o) => o.livePriceStatus).filter(Boolean));
      assert.ok(liveStatuses.size >= 1, "livePriceStatus должен вычисляться относительно currentPrice");
    }

    assert.ok(barsWithSetup >= 5, `Ожидалось >= 5 баров с сетапом для теста, получено ${barsWithSetup}`);
    assert.strictEqual(
      ladderChangedWithPriceOnly,
      0,
      `Геометрия не должна зависеть от currentPrice (сдвигов=${ladderChangedWithPriceOnly})`
    );
    console.log(`✅ Тест 1 PASS: проверено баров с сетапом=${barsWithSetup}, сдвигов геометрии от тика=${ladderChangedWithPriceOnly}`);
  }

  // -------------------------------------------------------------------------
  // ТЕСТ 2: Последовательный прогон 600 баров на реальном CSV (без перерисовки живой записи)
  // -------------------------------------------------------------------------
  {
    clearUfeAntiFlickerCache();
    clearCllSetupStore("fl_t2");
    clearSetupRecordStore("fl_t2");

    let prev: ReturnType<typeof computeUnifiedForecast> | null = null;
    let aliveTransitions = 0;
    let entryChangedWhileAlive = 0;
    let slChangedWhileAlive = 0;
    let tp1ChangedWhileAlive = 0;
    let tp2ChangedWhileAlive = 0;
    let tp3ChangedWhileAlive = 0;
    let noneFallbackOk = true;
    const seenSetupIds = new Set<string>();
    const setupsByDay = new Map<string, Set<string>>();

    for (let i = START; i < START + N; i++) {
      const h = all.slice(i + 1 - W, i + 1);
      const bar = h[h.length - 1];
      const o = computeUnifiedForecast({
        candles: h,
        symbol: "XAUUSD",
        timeframe: "15m",
        currentPrice: bar.close,
        gexReport: null,
        schedule: getSessionSchedule(new Date(bar.time)),
        adr: computeAdr(h, "XAUUSD"),
        now: bar.time,
        economicEvents: [],
        lastBarClosed: true,
        cacheScope: "fl_t2",
        thresholds: { minLayers: 2, minNet: 0.25, minScore: 0.45 }
      });

      const hasActive = (o.direction === "LONG" || o.direction === "SHORT") && Boolean(o.setupId);
      if (o.direction === "NONE") {
        // Нет синтеза: status NO_TRADE не маскируется под активное направление
        if (o.cllSetup.status !== "NO_TRADE") noneFallbackOk = false;
      }

      if (hasActive && o.setupId) {
        seenSetupIds.add(o.setupId);
        const dayKey = getTradingDayKey(bar.time, "XAUUSD");
        if (!setupsByDay.has(dayKey)) setupsByDay.set(dayKey, new Set());
        setupsByDay.get(dayKey)!.add(o.setupId);
      }

      if (hasActive && prev && prev.setupId && prev.setupId === o.setupId) {
        aliveTransitions++;
        if (Math.abs(prev.entryMid - o.entryMid) > 1e-6) entryChangedWhileAlive++;
        if (Math.abs(prev.sl - o.sl) > 1e-6) slChangedWhileAlive++;
        if (Math.abs(prev.tp1.price - o.tp1.price) > 1e-6) tp1ChangedWhileAlive++;
        if ((prev.tp2?.price ?? null) !== (o.tp2?.price ?? null)) tp2ChangedWhileAlive++;
        if ((prev.tp3?.price ?? null) !== (o.tp3?.price ?? null)) tp3ChangedWhileAlive++;
      }

      prev = hasActive ? o : null;
    }

    assert.strictEqual(noneFallbackOk, true, "При direction=NONE не должно быть синтетической лестницы");
    assert.ok(seenSetupIds.size >= 3, `Должно создаться >= 3 реальных сетапов (получено ${seenSetupIds.size})`);
    assert.ok(aliveTransitions >= 10, `Должно быть >= 10 переходов при живом сетапе (получено ${aliveTransitions})`);
    assert.strictEqual(entryChangedWhileAlive, 0, "entryMid не должен меняться, пока SetupRecord.id жив");
    assert.strictEqual(slChangedWhileAlive, 0, "sl не должен меняться, пока SetupRecord.id жив");
    assert.strictEqual(tp1ChangedWhileAlive, 0, "tp1 не должен меняться, пока SetupRecord.id жив");
    assert.strictEqual(tp2ChangedWhileAlive, 0, "tp2 не должен меняться, пока SetupRecord.id жив");
    assert.strictEqual(tp3ChangedWhileAlive, 0, "tp3 не должен меняться, пока SetupRecord.id жив");
    console.log(
      `✅ Тест 2 PASS: живых переходов=${aliveTransitions}, уникальных сетапов=${seenSetupIds.size}, изменений геометрии=0`
    );
  }

  // -------------------------------------------------------------------------
  // ТЕСТ 3: Новостное окно сохраняет существующий сетап, но блокирует создание нового
  // -------------------------------------------------------------------------
  {
    const { candles, gexReport } = makeConfluenceBullCandles(new Date("2026-11-10T12:00:00Z").getTime() - 69 * 900_000);
    const bar69Time = candles[69].time;
    const nextBarTime = bar69Time + 900_000;
    const schedule = getSessionSchedule(new Date(bar69Time));

    clearSetupRecordStore("fl_news_keep");
    clearUfeAntiFlickerCache();
    // Бар 69 без новостей -> создаём замороженный SetupRecord
    const created = computeUnifiedForecast({
      candles,
      gexReport,
      schedule,
      adrPct: 40,
      adr: { available: true, adr14: 25, todayRange: 10, usedPct: 40 },
      symbol: "XAUUSD",
      timeframe: "15m",
      currentPrice: candles[69].close,
      economicEvents: [],
      now: bar69Time,
      lastBarClosed: true,
      cacheScope: "fl_news_keep"
    });
    assert.ok(created.direction === "LONG" && created.setupId, "Базовый сетап должен создаться вне новостей");

    // Следующий бар попадает в HIGH-новостное окно -> существующий SetupRecord СОХРАНЯЕТСЯ с gates.newsBlock=true
    const nextCandles: CandleLike[] = [
      ...candles,
      {
        time: nextBarTime,
        open: created.entryMid + 0.5,
        high: created.entryMid + 1.2,
        low: created.entryMid - 0.1,
        close: created.entryMid + 0.8,
        volume: 500
      }
    ];
    const duringNews = computeUnifiedForecast({
      candles: nextCandles,
      gexReport,
      schedule: getSessionSchedule(new Date(nextBarTime)),
      adrPct: 40,
      adr: { available: true, adr14: 25, todayRange: 10, usedPct: 40 },
      symbol: "XAUUSD",
      timeframe: "15m",
      currentPrice: created.entryMid + 0.8,
      economicEvents: [{ title: "US CPI", importance: "HIGH", timestampMs: nextBarTime }],
      now: nextBarTime,
      lastBarClosed: true,
      cacheScope: "fl_news_keep"
    });

    assert.strictEqual(duringNews.setupId, created.setupId, "Живой сетап не должен удаляться новостным окном");
    assert.strictEqual(duringNews.gates?.newsBlock, true, "gates.newsBlock должен быть true во время новости");
    assert.strictEqual(duringNews.entryMid, created.entryMid, "Замороженный entryMid сохраняется в новости");
    assert.strictEqual(duringNews.sl, created.sl, "Замороженный SL сохраняется в новости");
    assert.strictEqual(duringNews.tp1.price, created.tp1.price, "Замороженный TP1 сохраняется в новости");

    // При отсутствии живого сетапа новость блокирует создание нового
    clearSetupRecordStore("fl_news_new");
    const newDuringNews = computeConfluenceSetup({
      candles,
      gexReport,
      schedule,
      adrPct: 40,
      symbol: "XAUUSD",
      timeframe: "15m",
      currentPrice: candles[69].close,
      economicEvents: [{ title: "FOMC Rate Decision", importance: "HIGH", timestampMs: bar69Time }],
      now: bar69Time,
      cacheScope: "fl_news_new"
    });
    assert.strictEqual(newDuringNews.status, "NO_TRADE", "Новый сетап не создаётся в новостном окне");
    assert.strictEqual(newDuringNews.gates.newsBlock, true);
    console.log("✅ Тест 3 PASS: новостное окно сохраняет живой сетап и блокирует создание нового");
  }

  // -------------------------------------------------------------------------
  // ТЕСТ 4: Атомарная дисковая персистентность переживает рестарт
  // -------------------------------------------------------------------------
  {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "quantex-setups-"));
    const tmpFile = path.join(tmpDir, "setups.json");
    try {
      clearSetupRecordStore("api_unified");
      initSetupPersistence(tmpFile, "api_unified", { enableInUnitTest: true });

      const { candles, gexReport } = makeConfluenceBullCandles(Date.now() - 70 * 900_000);
      const setup1 = computeConfluenceSetup({
        candles,
        gexReport,
        schedule: getSessionSchedule(new Date(candles[69].time)),
        adrPct: 40,
        symbol: "XAUUSD",
        timeframe: "15m",
        currentPrice: candles[69].close,
        economicEvents: [],
        now: candles[69].time,
        cacheScope: "api_unified"
      });
      assert.ok(setup1.setupId && fs.existsSync(tmpFile), "data/setups.json должен создаваться атомарно");

      const diskMap = loadSetupsFromDisk(tmpFile, candles[69].time);
      assert.ok(diskMap["XAUUSD_15m"]?.id === setup1.setupId, "На диске хранится верный SetupRecord");

      // Симуляция рестарта процесса: очищаем память и гидратируем с диска
      clearSetupRecordStore("api_unified");
      assert.strictEqual(getSetupRecord(getSetupStoreKey("XAUUSD", "15m", "api_unified")), undefined);

      const hydrated = initSetupPersistence(tmpFile, "api_unified", { enableInUnitTest: true });
      assert.strictEqual(hydrated.loadedCount, 1, "После рестарта должен загрузиться 1 сетап");

      const restored = computeConfluenceSetup({
        candles,
        gexReport,
        schedule: getSessionSchedule(new Date(candles[69].time)),
        adrPct: 40,
        symbol: "XAUUSD",
        timeframe: "15m",
        currentPrice: candles[69].close + 0.5,
        economicEvents: [],
        now: candles[69].time,
        cacheScope: "api_unified"
      });
      assert.strictEqual(restored.setupId, setup1.setupId, "setupId идентичен после рестарта");
      assert.strictEqual(restored.entryMid, setup1.entryMid);
      assert.strictEqual(restored.sl, setup1.sl);
      assert.strictEqual(restored.tp1?.price, setup1.tp1?.price);

      // Запасная прямая проверка saveSetupsAtomic
      saveSetupsAtomic({ XAUUSD_15m: restored.setupRecord as SetupRecord }, tmpFile, Date.now());
      assert.ok(JSON.parse(fs.readFileSync(tmpFile, "utf8")).version === 1);
      console.log("✅ Тест 4 PASS: атомарная запись и восстановление после рестарта");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
      initSetupPersistence(tmpFile, "api_unified"); // выключаем hook обратно
      clearSetupRecordStore("api_unified");
    }
  }

  // -------------------------------------------------------------------------
  // ТЕСТ 5: Все 7 причин перестройки и гистерезис 0.3 ATR
  // -------------------------------------------------------------------------
  {
    const { candles, gexReport } = makeConfluenceBullCandles(new Date("2026-11-10T10:00:00Z").getTime() - 69 * 900_000);
    const schedule = getSessionSchedule(new Date(candles[69].time));
    const stepMs = 900_000;

    // Проверка функции гистерезиса 0.3 ATR
    assert.strictEqual(
      exceedsGeometryHysteresis(
        { direction: "LONG", entryMid: 4000, sl: 3990, tp1: { price: 4020, tag: "[TP1]", r: 2 } },
        { direction: "LONG", entryMid: 4001.2, sl: 3990.5, tp1: { price: 4021.0, tag: "[TP1]", r: 2 } },
        10.0,
        0.3
      ),
      false,
      "Сдвиг < 0.3 ATR не должен вызывать перестройку"
    );
    assert.strictEqual(
      exceedsGeometryHysteresis(
        { direction: "LONG", entryMid: 4000, sl: 3990, tp1: { price: 4020, tag: "[TP1]", r: 2 } },
        { direction: "LONG", entryMid: 4003.5, sl: 3990, tp1: { price: 4020, tag: "[TP1]", r: 2 } },
        10.0,
        0.3
      ),
      true,
      "Сдвиг >= 0.3 ATR должен вызывать перестройку"
    );

    // 7) Ручной сброс (MANUAL_RESET) + одноразовый шлейф previousGeometry
    clearSetupRecordStore("fl_r7");
    const r7Init = computeConfluenceSetup({
      candles,
      gexReport,
      schedule,
      adrPct: 40,
      currentPrice: candles[69].close,
      economicEvents: [],
      cacheScope: "fl_r7"
    });
    assert.ok(r7Init.setupId);
    const resetInfo = markManualSetupReset("XAUUSD", "15m", "fl_r7", candles[69].time);
    assert.strictEqual(resetInfo.reset, true);
    const nextC = [
      ...candles,
      { ...candles[69], time: candles[69].time + stepMs }
    ];
    const r7Rebuilt = computeConfluenceSetup({
      candles: nextC,
      gexReport,
      schedule,
      adrPct: 40,
      currentPrice: candles[69].close,
      economicEvents: [],
      cacheScope: "fl_r7"
    });
    assert.strictEqual(r7Rebuilt.rebuildReasonCode, "MANUAL_RESET", "Причина №7 = MANUAL_RESET");
    assert.strictEqual(r7Rebuilt.supersedes, r7Init.setupId);
    assert.ok(r7Rebuilt.previousGeometry?.entryMid === r7Init.entryMid, "На текущем баре видна previousGeometry");
    // На следующем закрытом баре previousGeometry исчезает
    const r7Next = computeConfluenceSetup({
      candles: [...nextC, { ...candles[69], time: candles[69].time + 2 * stepMs }],
      gexReport,
      schedule,
      adrPct: 40,
      currentPrice: candles[69].close,
      economicEvents: [],
      cacheScope: "fl_r7"
    });
    assert.strictEqual(r7Next.previousGeometry, undefined, "На следующем закрытом баре previousGeometry скрывается");

    // 1) Пробой SL (SL_HIT_OR_STRUCTURE_BREAK)
    clearSetupRecordStore("fl_r1");
    const r1Init = computeConfluenceSetup({
      candles,
      gexReport,
      schedule,
      adrPct: 40,
      currentPrice: candles[69].close,
      economicEvents: [],
      cacheScope: "fl_r1"
    });
    assert.ok(r1Init.setupId);
    const entryBar = {
      time: candles[69].time + stepMs,
      open: r1Init.entryMid + 0.5,
      high: r1Init.entryMid + 1.0,
      low: r1Init.entryMid - 0.1,
      close: r1Init.entryMid + 0.2,
      volume: 600
    };
    const slBar = {
      time: candles[69].time + 2 * stepMs,
      open: r1Init.entryMid,
      high: r1Init.entryMid + 0.3,
      low: r1Init.sl - 1.5,
      close: r1Init.sl - 0.5,
      volume: 900
    };
    const r1Stop = computeConfluenceSetup({
      candles: [...candles, entryBar, slBar],
      gexReport,
      schedule,
      adrPct: 40,
      currentPrice: slBar.close,
      economicEvents: [],
      cacheScope: "fl_r1"
    });
    assert.strictEqual(r1Stop.status, "STOPPED_OUT", "Причина №1 фиксирует STOPPED_OUT");
    assert.strictEqual(
      r1Stop.setupRecord?.sl,
      r1Init.sl,
      "В баре STOPPED_OUT замороженный SL ещё не изменился"
    );

    // 2) Достижение TP2 / TP1 (TP2_REACHED)
    clearSetupRecordStore("fl_r2");
    const r2Init = computeConfluenceSetup({
      candles,
      gexReport,
      schedule,
      adrPct: 40,
      currentPrice: candles[69].close,
      economicEvents: [],
      cacheScope: "fl_r2"
    });
    assert.ok(r2Init.tp1);
    const hitTarget = r2Init.tp2?.price ?? r2Init.tp1!.price;
    const tpHitBar = {
      time: candles[69].time + 2 * stepMs,
      open: r2Init.entryMid + 1,
      high: hitTarget + 1.0,
      low: r2Init.entryMid,
      close: hitTarget + 0.2,
      volume: 1100
    };
    const r2Done = computeConfluenceSetup({
      candles: [...candles, { ...entryBar, time: candles[69].time + stepMs }, tpHitBar],
      gexReport,
      schedule,
      adrPct: 40,
      currentPrice: tpHitBar.close,
      economicEvents: [],
      cacheScope: "fl_r2"
    });
    assert.strictEqual(r2Done.status, "TP2_HIT", "Причина №2 завершает цикл TP2_HIT");

    // 3) Истечение срока без входа (EXPIRED_BARS_OR_SESSION)
    clearSetupRecordStore("fl_r3");
    computeConfluenceSetup({
      candles,
      gexReport,
      schedule,
      adrPct: 40,
      currentPrice: candles[69].close,
      economicEvents: [],
      cacheScope: "fl_r3"
    });
    const waitBars: CandleLike[] = [];
    for (let k = 1; k <= 6; k++) {
      waitBars.push({
        time: candles[69].time + k * stepMs,
        open: candles[69].close + 0.5,
        high: candles[69].close + 1.0,
        low: candles[69].close + 0.3,
        close: candles[69].close + 0.6,
        volume: 200
      });
    }
    const r3Expired = computeConfluenceSetup({
      candles: [...candles, ...waitBars],
      gexReport,
      schedule,
      adrPct: 40,
      currentPrice: candles[69].close + 0.6,
      economicEvents: [],
      cacheScope: "fl_r3",
      lifecycleConfig: { expiryBars: 4 }
    });
    assert.strictEqual(r3Expired.status, "EXPIRED", "Причина №3 (N баров без входа) -> EXPIRED");

    // 4) Противоположный сетап того же/выше уровня 2 закрытых бара подряд (+0.10) -> OPPOSITE_HIGHER_TIER
    clearSetupRecordStore("fl_r4");
    const storeKey4 = getSetupStoreKey("XAUUSD", "15m", "fl_r4");
    const fakeShort: SetupRecord = {
      ...(r7Init.setupRecord as SetupRecord),
      id: "XAUUSD_15m_A_SHORT_FAKE",
      direction: "SHORT",
      score: Math.max(0.1, Number((r7Init.score - 0.15).toFixed(2))),
      entryZone: [3970, 3972],
      entryMid: 3971,
      sl: 3982,
      managedSl: 3982,
      tp1: { price: 3950, tag: "[EQL]", r: 1.9 },
      tp2: null,
      tp3: null,
      createdBarTime: candles[69].time - 2 * stepMs,
      lastEvaluatedBarTime: candles[69].time - stepMs
    };
    setSetupRecord(storeKey4, fakeShort, true);
    // 1-й закрытый бар с противоположным сигналом -> не меняет (нужно 2 бара)
    const r4Bar1 = computeConfluenceSetup({
      candles: candles.slice(0, 69).concat([{ ...candles[69], time: candles[69].time }]),
      gexReport,
      schedule,
      adrPct: 40,
      currentPrice: candles[69].close,
      economicEvents: [],
      cacheScope: "fl_r4"
    });
    assert.strictEqual(r4Bar1.setupId, fakeShort.id, "На 1-м противоположном баре старый сетап ещё удерживается");
    // 2-й закрытый бар -> переключение OPPOSITE_HIGHER_TIER
    const r4Bar2 = computeConfluenceSetup({
      candles: [...candles, { ...candles[69], time: candles[69].time + stepMs }],
      gexReport,
      schedule,
      adrPct: 40,
      currentPrice: candles[69].close,
      economicEvents: [],
      cacheScope: "fl_r4"
    });
    assert.strictEqual(r4Bar2.rebuildReasonCode, "OPPOSITE_HIGHER_TIER", "Причина №4: после 2 баров переключение");
    assert.strictEqual(r4Bar2.direction, "LONG");

    // 6) Резкое изменение ATR > 40% + гистерезис >= 0.3 ATR -> ATR_REGIME_SHIFT
    clearSetupRecordStore("fl_r6");
    const storeKey6 = getSetupStoreKey("XAUUSD", "15m", "fl_r6");
    const oldLowAtrRec: SetupRecord = {
      ...(r7Init.setupRecord as SetupRecord),
      id: "XAUUSD_15m_A_LONG_OLD_ATR",
      entryMid: r7Init.entryMid - 5.0, // сдвиг >> 0.3 ATR
      entryZone: [r7Init.entryZone[0] - 5.0, r7Init.entryZone[1] - 5.0],
      sl: r7Init.sl - 5.0,
      managedSl: r7Init.sl - 5.0,
      atrAtCreation: Math.max(0.5, Number((r7Init.atr * 0.4).toFixed(2))), // ATR вырос более чем на 40%
      createdBarTime: candles[69].time - stepMs,
      lastEvaluatedBarTime: candles[69].time - stepMs
    };
    setSetupRecord(storeKey6, oldLowAtrRec, true);
    const r6Shift = computeConfluenceSetup({
      candles,
      gexReport,
      schedule,
      adrPct: 40,
      currentPrice: candles[69].close,
      economicEvents: [],
      cacheScope: "fl_r6"
    });
    assert.strictEqual(r6Shift.rebuildReasonCode, "ATR_REGIME_SHIFT", "Причина №6 = ATR_REGIME_SHIFT");

    // 5) Новый торговый день со сдвигом PDH/PDL >= 0.3 ATR -> NEW_TRADING_DAY_LEVELS
    clearSetupRecordStore("fl_r5");
    const day1BarTime = new Date("2026-11-09T20:00:00Z").getTime(); // 15:00 NY (понедельник, день 2026-11-09)
    const day2BarTime = new Date("2026-11-10T12:00:00Z").getTime(); // 07:00 NY (вторник, день 2026-11-10)
    const dayCandles = makeConfluenceBullCandles(day1BarTime - 67 * stepMs).candles;
    // bar [67] = day1BarTime, bar [68] = day1 + 15m (касается входа -> ST1_ACTIVE), bar [69] = day2BarTime (смена дня)
    dayCandles[69].time = day2BarTime;
    const storeKey5 = getSetupStoreKey("XAUUSD", "15m", "fl_r5");
    const day1Rec: SetupRecord = {
      ...(r7Init.setupRecord as SetupRecord),
      id: "XAUUSD_15m_A_LONG_DAY1",
      entryMid: r7Init.entryMid - 3.5,
      entryZone: [r7Init.entryZone[0] - 3.5, r7Init.entryZone[1] - 3.5],
      sl: r7Init.sl - 3.5,
      managedSl: r7Init.sl - 3.5,
      pdhAtCreation: 4005, // естественный PDH Дня 1 = 4014.1 -> сдвиг +9.1 >> 0.3 ATR
      pdlAtCreation: 3980,
      createdBarTime: day1BarTime,
      lastEvaluatedBarTime: day1BarTime
    };
    setSetupRecord(storeKey5, day1Rec, true);
    const r5DayShift = computeConfluenceSetup({
      candles: dayCandles,
      gexReport,
      schedule: getSessionSchedule(new Date(day2BarTime)),
      adrPct: 40,
      currentPrice: dayCandles[dayCandles.length - 1].close,
      economicEvents: [],
      cacheScope: "fl_r5"
    });
    assert.strictEqual(r5DayShift.rebuildReasonCode, "NEW_TRADING_DAY_LEVELS", "Причина №5 = NEW_TRADING_DAY_LEVELS");

    console.log("✅ Тест 5 PASS: все 7 причин перестройки и гистерезис 0.3 ATR проверены");
  }
});
