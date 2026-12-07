# Журнал аудита и исправлений QUANTEX (Этапы 1–8)

Этот документ фиксирует статус каждого пункта аудита, затронутые файлы и функции, а также автотесты, подтверждающие исправления.

---

## Этап 1. Безопасность

| № | Пункт аудита | Статус | Файл и функция | Проверка |
|---|---|---|---|---|
| 1.1 | Удаление `x-admin-password` и зашитых паролей на клиенте и сервере | исправлено | `src/lib/apiClient.ts`, `src/components/UnifiedStationSettings.tsx`, `server/middlewares/auth.ts` (`authenticateJwt`) | `grep -rn "AdminQuantex2026\|admin123\|x-admin-password" src server server.ts` (только чёрный список и предупреждения в `secretsService.ts`) |
| 1.2 | Обязательные `ADMIN_PASSWORD` и `JWT_SECRET` в production; случайные в dev; разделение секрета JWT и пароля | исправлено | `server/services/secretsService.ts` (`validateOrGenerateSecrets`, `getJwtSecret`, `getAdminPassword`) | Проверено запуском и статическим grep |
| 1.3 | Пароли строго через bcrypt + миграция устаревших | исправлено | `server/services/secretsService.ts` / `server/middlewares/auth.ts` (`verifyPassword`, `hashPassword`) | Аудит кода + `unifiedMirror.test.ts` (JWT auth 401/403/200) |
| 1.4 | JWT и `requireRole(["admin"])` на изменяющих маршрутах (`POST/PUT/PATCH/DELETE`) | исправлено | `server.ts`, `server/middlewares/auth.ts` (`authenticateJwt`, `requireRole`) | `tests/unifiedMirror.test.ts` (401 без токена, 403 при запрещённом `source`) |
| 1.5 | `/api/gex/telegram-alert`: только admin, `escapeHtml`, лимит длины | исправлено | `server.ts` (`/api/gex/telegram-alert`, `escapeHtml`) | Проверка маршрута и auth-middleware |
| 1.6 | Создание пользователя: обязательный пароль ≥ 10 символов | исправлено | `server.ts` (`/api/users/create`) | Проверка валидации в роуте |
| 1.7 | CORS без `* + credentials` в production + CSP через helmet | исправлено | `server.ts` (CORS config, `helmet` CSP) | Проверка конфигурации в `server.ts` |
| 1.8 | Query-токен только для краткоживущих SSE/WS-рукопожатий | исправлено | `server/middlewares/auth.ts`, `server.ts` | Статический аудит auth middleware |
| 1.9 | `/api/users/list` без `isDefaultPassword` и скрытие при `EXPOSE_USER_LIST !== "true"` | исправлено | `server.ts` (`/api/users/list`) | Статический аудит роута |
| 1.10 | Rate limit входа по IP и username с нарастающей задержкой | исправлено | `server/middlewares/auth.ts`, `server.ts` | Статический аудит лимитеров |
| 1.11 | Раздел «Безопасность» в README | исправлено | `README.md` | Проверка документации |

---

## Этап 2. Входные данные: GEX, ADR, ATR, время

| № | Пункт аудита | Статус | Файл и функция | Проверка |
|---|---|---|---|---|
| 2.1 | Исключение синтетического/устаревшего GEX из прогноза (`gexQuality`, горизонт DAY/WEEK/MONTH, TTL и очистка `incrementalStrikeCache`) | исправлено | `src/lib/confluenceEngine.ts` (`resolveGexQuality`), `server.ts` (`/api/forecast/unified`, `mapTimeframeToGexHorizon`), `server/gexEngine.ts`, `server/gexStateManager.ts` (`getStabilizedGexReport`) | `tests/stage2Verification.test.ts`, `tests/gexEngine.test.tsx` (40/40) |
| 2.2 | Единый ATR Уайлдера (`atrWilder`), отказ от зашитых значений `10`/`15`/`4000`, общий `RISK_LIMITS` (`0.6–1.6 ATR`, для HTF до `2.0 ATR`) | исправлено | `src/lib/indicators.ts` (`atrWilder`, `atrWilderSeries`, `RISK_LIMITS`), `src/lib/confluenceEngine.ts`, `src/lib/unifiedForecastEngine.ts`, `server/propContextEngine.ts` | `tests/stage2Verification.test.ts` (сверка до `1e-10`), `tests/block5DefectVerification.test.ts` |
| 2.3 | Честный ADR (исключение неполного первого дня окна) + `getTradingDayKey` по `17:00 America/New_York` (XAUUSD/Forex), МСК (MOEX), UTC (крипта) | исправлено | `src/lib/marketSessions.ts` (`getTradingDayKey`), `server/propContextEngine.ts` (`computeAdr`, `computeSessionLevels`) | `tests/stage2Verification.test.ts`, `tests/block5DefectVerification.test.ts`, `tests/marketSessions.test.ts` |
| 2.4 | Новостной гейт строго по реальному календарю (`newsUnknown=true` без календаря, 09:30 ET и выходные не блокируются) | исправлено | `src/lib/confluenceEngine.ts` (логика новостного гейта в `computeConfluenceSetup`; отдельной функции `evaluateNewsGate` нет), `server.ts` (`/api/economic/calendar`) | `tests/stage2Verification.test.ts`, `tests/block8Verification.test.ts`, `tests/stage6Verification.test.ts` |

---

## Этап 3. Ядро прогнозных линий (`confluenceEngine.ts`, `unifiedForecastEngine.ts`)

| № | Пункт аудита | Статус | Файл и функция | Проверка |
|---|---|---|---|---|
| 3.1 | Устранение системного уклона в LONG (L6 нейтральный модулятор, паритет -> `NONE`) | исправлено | `src/lib/confluenceEngine.ts` (`sixLayers`, `computeConfluenceSetup`), `src/lib/unifiedForecastEngine.ts` (`computeUnifiedForecast`) | `tests/stage3Verification.test.ts`, `tests/stage7Bias.test.ts` (551 сетап на 40 зёрнах, 45.19% LONG) |
| 3.2 | Чистый перевес скоринга: `scoreLong`, `scoreShort`, `scoreNet = |longWeight - shortWeight|` | исправлено | `src/lib/confluenceEngine.ts` (`computeConfluenceSetup`), `src/lib/unifiedForecastEngine.ts` | `tests/stage3Verification.test.ts` |
| 3.3 | Свежесть пулов и свипов (`maxAgeBars`, `sweepFreshBars`, промежуточные экстремумы в EQH/EQL) | исправлено | `src/lib/marketStructure.ts` (`detectLiquidityPools`), `src/lib/confluenceEngine.ts` | `tests/stage3Verification.test.ts`, `tests/confluenceEngine.test.ts` |
| 3.4 | Дедупликация логики VP / пулов / `toMs` в общем изоморфном модуле `marketStructure.ts` | исправлено | `src/lib/marketStructure.ts` (`MARKET_STRUCTURE_CONFIG`, `computeVolumeProfile`, `detectLiquidityPools`), `src/lib/confluenceEngine.ts`, `server/propContextEngine.ts` | `tests/stage3Verification.test.ts`, `tests/propContextEngine.test.ts` |
| 3.5 | Профиль объёма: треугольное распределение вокруг `(O+C)/2`, пропуск `volume = 0`, документация покрытия | исправлено | `src/lib/marketStructure.ts` (`computeVolumeProfile`) | `tests/stage3Verification.test.ts`, `tests/propContextEngine.test.ts` |
| 3.6 | L4: относительный z-score объёма за 50 баров и явный статус «прокси-дельта» | исправлено | `src/lib/confluenceEngine.ts` (`sixLayers` -> L4), `src/lib/marketStructure.ts` (`computeOrderFlow`) | `tests/stage3Verification.test.ts` |
| 3.7 | L5: опора на структурные свинги `computeStructureSwings` (неактивен без структуры) | исправлено | `src/lib/marketStructure.ts` (`computeStructureSwings`), `src/lib/confluenceEngine.ts` | `tests/stage3Verification.test.ts` |
| 3.8 | Без look-ahead: расчёт по закрытым свечам, персистентные уровни по `setupBarTime`, `resolveBarOutcome`, единый `managedSl` | исправлено | `src/lib/marketStructure.ts` (`resolveBarOutcome`), `src/lib/unifiedForecastEngine.ts`, `src/lib/confluenceEngine.ts` | `tests/stage3Verification.test.ts`, `tests/confluenceEngine.test.ts` (тесты г, д) |
| 3.9 | Отклонение сетапа (`NO_TRADE`) при конфликте зажатого стопа с пулом | исправлено | `src/lib/confluenceEngine.ts` (`computeConfluenceSetup`) | `tests/stage3Verification.test.ts` |
| 3.10 | Потолок `maxTp1Dist` в UFE, скрытие лестницы при `CONDITIONAL` с `score < 0.70` в «наблюдение» | исправлено | `src/lib/unifiedForecastEngine.ts` (`pickRealTp1`, `computeDualPlan`, `validateAndCapTrendSetup`), `src/components/AutonomousTradingStation.tsx` | `tests/stage3Verification.test.ts`, `tests/dualPlan.test.ts` |
| 3.11 | Независимый фильтр тренда HTF (`computeIndependentTrendFilter`: свинги + наклон EMA50) | исправлено | `src/lib/marketStructure.ts` (`computeIndependentTrendFilter`), `src/lib/unifiedForecastEngine.ts` (`computeDualPlan`) | `tests/stage3Verification.test.ts` |
| 3.12 | Явные `now` и `cacheScope` в кэшах анти-фликера и истории | исправлено | `src/lib/unifiedForecastEngine.ts`, `src/lib/confluenceEngine.ts` | `tests/stage3Verification.test.ts` |
| 3.13 | Скобки в `counterKillSwitchFired` и перенормировка частичных `dynamicWeights` | исправлено | `src/lib/unifiedForecastEngine.ts` (`normalizeUfeWeights`, `computeDualPlan`) | `tests/stage3Verification.test.ts` |

---

## Этап 4. GEX и опционная математика (`server/gexEngine.ts`, `src/lib/pineSuperIndicatorEngine.ts`)

| № | Пункт аудита | Статус | Файл и функция | Проверка |
|---|---|---|---|---|
| 4.1 | Zero-Gamma Flip методом `spot-sweep` (±8% от спота, линейная интерполяция) + `flipMethod` | исправлено | `server/gexEngine.ts` (`computeZeroGammaFlipWithMeta`, `computeZeroGammaFlip`) | `tests/stage4Verification.test.ts` |
| 4.2 | Call/Put Wall по максимуму гамма-экспозиции в пределах ожидаемого движения + `wallMethod` | исправлено | `server/gexEngine.ts` (`findCallAndPutWalls`) | `tests/stage4Verification.test.ts` |
| 4.3 | Классический Max Pain по реальным страйкам без обнуления/коридора + отдельный `maxPainCorridor` | исправлено | `server/gexEngine.ts` (`computeMaxPainWithRange`, `computeMaxPain`), `server/gexStateManager.ts` | `tests/stage4Verification.test.ts`, `tests/gexEngine.test.tsx` (Test 9) |
| 4.4 | Разделение Black-76 (фьючерсы) и BS q=0 (спот/ETF), пометка `proxy: true` без смешивания страйков GLD с XAUUSD | исправлено | `src/lib/indicators.ts`, `server/gexEngine.ts` (`calculateOptionGreeks`) | `tests/stage4Verification.test.ts` |
| 4.5 | Единая реализация Charm (`computeOptionCharmPerDay`) с явной конвенцией знака | исправлено | `src/lib/indicators.ts` (`computeOptionCharmPerDay`), `server/gexEngine.ts`, `src/lib/pineSuperIndicatorEngine.ts` (`f_calc_charm`) | `tests/stage4Verification.test.ts` |
| 4.6 | Явная модель позиции дилеров `dealerSignModel` + подпись «модельная оценка» в UI | исправлено | `server/gexEngine.ts`, `src/components/GexProbabilityHero.tsx` | `tests/stage4Verification.test.ts` |
| 4.7 | Сценарные баллы (`scenarioScores`) вместо псевдо-вероятностей, отмена зажима 54–94%, калибровка при n ≥ 30 | исправлено | `src/lib/pineSuperIndicatorEngine.ts` (`calculateGexProbabilityEngine`), `server/indicatorStatsEngine.ts` (`computeScenarioScoreCalibration`), `src/components/GexProbabilityHero.tsx` | `tests/stage4Verification.test.ts` |

---

## Этап 5. Статистика исходов и самообучение весов

| № | Пункт аудита | Статус | Файл и функция | Проверка |
|---|---|---|---|---|
| 5.1 | Хронологическая оценка исходов строго на закрытых барах после `createdTimestamp`, касание зоны входа, SL перед TP внутри бара | исправлено | `server/indicatorStatsEngine.ts` (`evaluateIndicatorSetups`), `server.ts` (`buildLiveEvaluationPriceMap`) | `tests/stage5Verification.test.ts`, `tests/statsAndLearning.test.ts` |
| 5.2 | Категория безубытка `BE` (`\|pnlR\| < 0.1`), отдельный `winRate = WIN / (WIN + LOSS)`, `expectancyR`, `maxDrawdownR` | исправлено | `server/indicatorStatsEngine.ts` (`computeIndicatorOverallStats`), `src/components/IndicatorStatsDashboard.tsx` | `tests/stage5Verification.test.ts`, `tests/statsAndLearning.test.ts` |
| 5.3 | Веса слоёв: безубыточная база `p0 = 1/(1+R)`, сглаживание Бэйеса (`k=20`), заморозка при `n < 30`, ограничение шага ±10%, пометка приблизительной атрибуции | исправлено | `server/indicatorStatsEngine.ts` (`recalculateUnifiedLayerWeights`, `recordUnifiedLayerOutcome`), `src/components/IndicatorStatsDashboard.tsx` | `tests/stage5Verification.test.ts`, `tests/unifiedVerification.test.ts` |
| 5.4 | Поля `n`, `expectancyR`, `profitFactor`, `maxDrawdownR`, `wilsonLower/Upper/Interval` в `/api/ai/forecast/stats` и статистических эндпоинтах | исправлено | `server.ts` (`/api/ai/forecast/stats`, `/api/indicator/stats`, `/api/ai-learning/stats`), `server/indicatorStatsEngine.ts` (`wilsonConfidenceInterval`) | `tests/stage5Verification.test.ts` |
| 5.5 | Приведение `aiLearningEngine.evaluateForecastOutcomes` к хронологической оценке через `resolveBarOutcome` и строгой проверке `BE` | исправлено | `server/aiLearningEngine.ts` (`evaluateForecastOutcomes`, `computeAiLearningStats`), `src/components/AiLearningDashboard.tsx` | `tests/stage5Verification.test.ts`, `tests/statsAndLearning.test.ts` |

---

## Этап 6. Отрисовка «прогнозных линий» на графике (`AutonomousTradingStation.tsx`)

| № | Пункт аудита | Статус | Файл и функция | Проверка |
|---|---|---|---|---|
| 6.1 | Оценка времени касания от `σ_bar` и `ATR`: `clamp((d / σ_bar)^2, minBars, maxBars)` с вынесением констант в конфиг | исправлено | `src/lib/forecastChartMath.ts` (`ZIGZAG_TIMING_CONFIG`, `computeSigmaPerBar`, `computeExpectedTouchBars`), `src/components/AutonomousTradingStation.tsx` (`buildZigzagFromLadder`) | `tests/stage6Verification.test.ts` (`15m` vs `4h`) |
| 6.2 | Подпись «схема сценария (не прогноз)» и переключатель «Показывать схему» (по умолчанию `false`) | исправлено | `src/components/AutonomousTradingStation.tsx` (`showScheme`), `src/components/TradingViewZonesPrimitive.ts` (`drawForecastArrow`) | `tests/stage6Verification.test.ts` |
| 6.3 | Конус ожидаемого движения `±1σ` и `±2σ` на `N=20` баров от последней закрытой свечи (из live IV или ATR/1.25) | исправлено | `src/lib/forecastChartMath.ts` (`computeVolatilityCone`), `src/components/TradingViewZonesPrimitive.ts`, `src/components/AutonomousTradingStation.tsx` | `tests/stage6Verification.test.ts` (рост строго `√t`) |
| 6.4 | Оценка вероятности касания по формуле отражения `P ≈ 2·(1 − Φ(d / (σ_bar·√N)))` + историческая частота при наличии калибровки `n ≥ 30` | исправлено | `src/lib/forecastChartMath.ts` (`computeReflectionTouchProbability`, `matchCalibrationBucketFrequency`, `formatLevelProbabilityTag`), `src/components/AutonomousTradingStation.tsx` | `tests/stage6Verification.test.ts` |
| 6.5 | Вывод метки `[S=…]` строго вместе с числом активных слоёв и `gexQuality` | исправлено | `src/lib/forecastChartMath.ts` (`formatScoreBadge`), `src/components/AutonomousTradingStation.tsx` | `tests/stage6Verification.test.ts` |

---

## Этап 7. Тесты, воспроизводимость, бэктест

| № | Пункт аудита | Статус | Файл и функция | Проверка |
|---|---|---|---|---|
| 7.1 | Установка `vitest`, конфигурация `vitest.config.ts`, скрипт `test`, адаптация всех 16 существующих тестов | исправлено | `package.json`, `vitest.config.ts`, `tests/helpers/vitestCompat.ts`, `tests/*.test.ts(x)` | `npm run verify` (17/17 файлов) |
| 7.2 | Регрессионные автотесты на каждый пункт этапов 2–6 | исправлено | `tests/stage2Verification.test.ts`, `stage3Verification.test.ts`, `stage4Verification.test.ts`, `stage5Verification.test.ts`, `stage6Verification.test.ts` | `npm run verify` |
| 7.3 | Детерминированный генератор свечей и тест отсутствия уклона (40 зёрен, шаг 6 баров, ≥ 500 сетапов, 45–55% LONG) | исправлено | `tests/helpers/synthetic.ts` (`generateSyntheticCandles`), `tests/stage7Bias.test.ts` | `npm run verify` (551 сетап, 45.19% LONG) |
| 7.4 | Автономный walk-forward бэктестер без сети с таблицей калибровки, издержками и сравнением с бейзлайнами | исправлено | `scripts/backtest.ts` (`runOfflineBacktest`), `data/sample.csv`, `reports/backtest_XAUUSD_15m.json` | `npx tsx scripts/backtest.ts data/sample.csv --symbol XAUUSD --tf 15m` |
| 7.5 | Единый скрипт проверки `npm run verify` (`tsc --noEmit && vitest run`) | исправлено | `package.json` | `npm run verify` |

---

## Этап 8. Валидация сетапов, калибровка вероятностей, симулятор бэктеста и безопасность (8.1–8.10)

| № | Пункт аудита | Статус | Файл и функция | Проверка |
|---|---|---|---|---|
| 8.1 | Предсозданная ценовая валидация `ST0_PENDING` vs `NO_TRADE` (за TP1, за SL, `\|close − entryMid\| > MAX_ENTRY_DIST_ATR`, >50% пути к TP1 без касания входа) | исправлено | `src/lib/confluenceEngine.ts` (`validateEntryPriceProximity`, `MAX_ENTRY_DIST_ATR=1.0`), `src/lib/unifiedForecastEngine.ts` | `tests/confluenceEngine.test.ts`, `tests/stage3Verification.test.ts`; на `data/sample.csv` 0% за TP1, медиана `0.328 ATR` |
| 8.2 | Конфиг порогов `CONFLUENCE_THRESHOLDS {minLayers: 4, minNet: 0.45, minScore: 0.70}` + исправление шапки файла | исправлено | `src/lib/confluenceEngine.ts` (`CONFLUENCE_THRESHOLDS`), `src/lib/unifiedForecastEngine.ts` | `tests/stage3Verification.test.ts`, `tests/stage7Bias.test.ts` |
| 8.3 | Слой L3 голосует только при свежем свипе с возвратом (`barsSinceSweep ≤ sweepFreshBars`); притяжение неснятых пулов оставлено только в TP и модификаторе | исправлено | `src/lib/confluenceEngine.ts` (`sixLayers` -> L3), `src/lib/marketStructure.ts` | `tests/stage3Verification.test.ts`; доля активного L3 = `39.48%` на `data/sample.csv` и `30.78%` на 15 RW-сериях (цель `15–40%`) |
| 8.4 | Параметризация `minRiskAtr` (`minAtr`) и сетка `{0.6, 0.8, 1.0, 1.2}` с разделением на 70% train / 30% OOS | исправлено | `src/lib/confluenceEngine.ts`, `src/lib/unifiedForecastEngine.ts`, `scripts/backtest.ts` (`--min-atr`, `--grid-min-atr`) | Train/OOS сетка на `data/sample.csv`: на синтетике сохранён `minAtr=0.6` без подгонки под OOS (`n < 100`, 95% ДИ пересекает 0) |
| 8.5 | Передача реальных кэшируемых событий экономического календаря в `computeUnifiedForecast` / `computeConfluenceSetup`; `newsUnknown=true` в UI при недоступности | исправлено | `server.ts` (`getCachedEconomicCalendarEvents`, `/api/economic/calendar`, 3 вызова UFE), `src/components/AutonomousTradingStation.tsx` | `tests/stage6Verification.test.ts`, `tests/block5DefectVerification.test.ts` (HIGH −15/+5 блокирует; выходной/пустой не блокирует) |
| 8.6 | Эмпирическая таблица касания уровней (вверх/вниз, `0.5..4.0 ATR`) + оценка `ATR/σ` по данным вместо `1.25`; подпись «историческая частота X% (n=…)» / «модельная верхняя оценка» | исправлено | `src/lib/forecastChartMath.ts` (`computeEmpiricalTouchTable`, `computeEmpiricalAtrToSigma`, `formatLevelProbabilityTag`), `src/lib/unifiedForecastEngine.ts`, `server.ts`, `src/components/AutonomousTradingStation.tsx` | `tests/stage6Verification.test.ts` (расхождение `0.00 п.п. ≤ 3 п.п.` при прямом пересчёте на 500 барах) |
| 8.7 / 8.7б | Парсер `time\|timestamp\|datetime`, `--step`, `--oos`, `--window`, инкрементальный Wilder ATR, `getSessionSchedule(new Date(bar.time))`, исправленный `simulateSetupForward` (`LOSS_SL` при одновременном касании entry+SL, вход по краю зоны, 95% ДИ + колонка «оптимистичный») | исправлено | `scripts/backtest.ts`, `data/sample.csv` (18 000 синтетических баров), `reports/backtest_XAUUSD_15m.json` | `tests/backtestSimulator.test.ts` (6 тестов), `npx tsx scripts/backtest.ts data/sample.csv --step 1 --oos 0.3 --grid-min-atr --sym-gex` |
| 8.8 | Проверка `vitest` (`5.1.2`), актуализация `CHANGELOG_AUDIT.md` и `README.md`, синхронизация `package-lock.json` (`npm ci && npm run verify`), усиленный тест уклона (`≥ 600` сетапов, `47–53%` LONG) | исправлено | `CHANGELOG_AUDIT.md`, `README.md`, `package-lock.json`, `tests/stage7Bias.test.ts` | `npm ci && npm run verify`, `tests/stage7Bias.test.ts` (40 зёрен) |
| 8.9 | Закрытие `POST/GET /api/journal/trades` (изоляция по `owner`), `requireRole(["admin"])` на `/api/indicator/*` и `/api/ai-learning/forecasts/*`, `403` на чужие `user-preferences`, 12ч JWT + `jti` + серверный отзыв при logout/смене пароля, `timingSafeEqual` для `WEBHOOK_SECRET`, аудит неудачных логинов с IP | исправлено | `server/middlewares/auth.ts`, `server/routes/authRoutes.ts`, `server.ts`, `src/lib/apiClient.ts`, `src/App.tsx`, `tests/securityHardening.test.ts` | `tests/securityHardening.test.ts` (7 сценариев: 401, 403, изоляция, logout/revocation, HMAC/timingSafeEqual) |
| 8.10 | Учёт индивидуальной экспирации страйков `tYears` / `dte` в `computeZeroGammaFlipWithMeta` (`tYearsApproximation: "per-strike" \| "uniform-horizon"`) во всех живых провайдерах | исправлено | `server/gexEngine.ts` (`GexStrikeData`, `computeZeroGammaFlipWithMeta`, Deribit/CBOE/Yahoo), `tests/stage4Verification.test.ts` | `tests/stage4Verification.test.ts` (Тест 7) |

---

## Этап 9. Замороженные линии прогноза, уровни A/B/CT, дневной план и расширение бэктестера (A–D)

| № | Пункт аудита | Статус | Файл и функция | Проверка |
|---|---|---|---|---|
| 9.A | Замороженная запись `SetupRecord` (перестройка только по 7 явным причинам и гистерезису 0.3 ATR), одноразовый шлейф `previousGeometry`, отказ от синтетической лестницы при `NONE/WAIT` и атомарная персистентность `data/setups.json` | исправлено | `src/lib/setupRecordManager.ts`, `src/lib/confluenceEngine.ts`, `src/lib/unifiedForecastEngine.ts`, `server/setupPersistence.ts`, `server.ts`, `src/components/AutonomousTradingStation.tsx` | `tests/frozenLines.test.ts` (Тесты 1–5: 0 сдвигов от тика, сохранение в новостном окне, рестарт и 7 причин) |
| 9.B | Разделение уровней `A` (4/0.45/0.70), `B` (3/0.35/0.55, пунктир «наблюдение»), контртренд `CT` (≥3/5 + обязательный возврат `F_RECLAIM`, без бонуса за ADR, TP1 до POC/VWAP/mid), профили `strict`/`balanced`/`wide`, серверная статистика по уровням (Wilson CI, 95% ДИ, автоскрытие при `rolling100Ci95HighR < 0`) | исправлено | `src/lib/confluenceEngine.ts`, `src/lib/unifiedForecastEngine.ts` (`computeDualPlan`, передача `thresholdOverrides`), `server/indicatorStatsEngine.ts` (`computeTierStatsFromItems`), `server.ts`, `src/components/UnifiedStationSettings.tsx`, `src/components/AutonomousTradingStation.tsx` | `tests/signalTiers.test.ts` (`A`, `B`, `CT`, `dualPlan.counter`, чеклист и статистика) |
| 9.C | Замороженный 2 раза в день внутридневной план (`LONDON` / `NY`), ключевые уровни (`PDH`, `PDL`, `PDC`, `Asia H/L`, вчерашние `POC/VAH/VAL`, `Day/Week/London/NY Open`), 3 сценария строго по закрытой свече (`Sweep`, `Breakout+Retest`, `POC/VA`), статус ожидания «План дня: ждём …», честная пометка «преимущество не подтверждено» и персистентность `data/daily-plans.json` | исправлено | `src/lib/dailyPlanEngine.ts` (`computeDailyPlan`, `evaluateScenariosOnClosedBars`), `server/dailyPlanPersistence.ts`, `src/lib/unifiedForecastEngine.ts`, `server.ts`, `src/components/AutonomousTradingStation.tsx` | `tests/dailyPlan.test.ts` (Тесты 1–6) |
| 9.D | Бэктестер `--tiers A,B,CT` и `--scenarios sweep,breakout,poc` (Train 70% / OOS 30%, покрытие дней, Wilson CI, 95% ДИ, контроль `geometryChangesWhileAlive = 0`), генерация детерминированного `data/sample.csv`, согласование `computeEmpiricalAtrToSigma` по среднему ATR окна, проверка MOEX/GEX без ложных fetch-ошибок | исправлено | `scripts/backtest.ts`, `src/lib/forecastChartMath.ts`, `data/sample.csv`, `reports/backtest_XAUUSD_15m.json`, `server/gexEngine.ts` | `tests/backtestSimulator.test.ts` (7/7), `npx tsx scripts/backtest.ts data/sample.csv --symbol XAUUSD --tf 15m --step 1 --oos 0.3 --tiers A,B,CT --scenarios sweep,breakout,poc` (`Дрейф=0`), `npm run verify` |
