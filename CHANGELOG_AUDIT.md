# Журнал аудита и исправлений QUANTEX (Этапы 1–7)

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
| 2.1 | Исключение синтетического/устаревшего GEX из прогноза (`gexQuality`, горизонт DAY/WEEK/MONTH, TTL и очистка `incrementalStrikeCache`) | исправлено | `src/lib/confluenceEngine.ts` (`resolveGexQuality`), `server.ts` (`/api/forecast/unified`), `server/gexEngine.ts`, `server/gexStateManager.ts` (`getStabilizedGexReport`, `mapTimeframeToGexHorizon`) | `tests/stage2Verification.test.ts`, `tests/gexEngine.test.tsx` (40/40) |
| 2.2 | Единый ATR Уайлдера (`atrWilder`), отказ от зашитых значений `10`/`15`/`4000`, общий `RISK_LIMITS` (`0.6–1.6 ATR`, для HTF до `2.0 ATR`) | исправлено | `src/lib/indicators.ts` (`atrWilder`, `atrWilderSeries`, `RISK_LIMITS`), `src/lib/confluenceEngine.ts`, `src/lib/unifiedForecastEngine.ts`, `server/propContextEngine.ts` | `tests/stage2Verification.test.ts` (сверка до `1e-10`), `tests/block5DefectVerification.test.ts` |
| 2.3 | Честный ADR (исключение неполного первого дня окна) + `getTradingDayKey` по `17:00 America/New_York` (XAUUSD/Forex), МСК (MOEX), UTC (крипта) | исправлено | `src/lib/marketSessions.ts` (`getTradingDayKey`), `server/propContextEngine.ts` (`computeAdr`, `computeSessionLevels`) | `tests/stage2Verification.test.ts`, `tests/block5DefectVerification.test.ts`, `tests/marketSessions.test.ts` |
| 2.4 | Новостной гейт строго по реальному календарю (`newsUnknown=true` без календаря, 09:30 ET и выходные не блокируются) | исправлено | `src/lib/confluenceEngine.ts` (`evaluateNewsGate`) | `tests/stage2Verification.test.ts`, `tests/block8Verification.test.ts` |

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
