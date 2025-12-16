// modules/scannerEngine.js — МАКСИМАЛЬНО УЛУЧШЕННАЯ ВЕРСИЯ
import { GLOBAL, DEFAULTS } from "./config.js";
import { rsi, sma, macd, klineHistory } from "./indicators.js";
import * as binanceApi from "../api/binance.js";
import * as bybitApi from "../api/bybit.js";
import { tfToMinutes, subscriptions } from "./wsManager.js";
import { loadKlineHistory, saveKlineHistory } from "./userManager.js"; 
import pLimitLib from "p-limit";

// Импорт p-limit
let pLimit = pLimitLib;
if (typeof pLimit !== "function" && typeof pLimitLib.default === "function") {
  pLimit = pLimitLib.default;
}
if (typeof pLimit !== "function" && typeof pLimitLib.pLimit === "function") {
  pLimit = pLimitLib.pLimit;
}
if (typeof pLimit !== "function") {
  throw new Error("[scannerEngine] ❌ p-limit is not a function. Check package installation.");
}
const cacheLimit = pLimit(8); // Увеличено для лучшей производительности

const USERS = new Map();
export function registerUser(chatId, user, onSignal) { 
  USERS.set(chatId, { user, onSignal }); 
  console.log(`[USER] Зарегистрирован пользователь ${chatId}`);
}
export function unregisterUser(chatId) { 
  USERS.delete(chatId);
  console.log(`[USER] Отменена регистрация пользователя ${chatId}`);
}

const CACHE = { OI: new Map(), CVD: new Map() };
export function startCacheUpdater() {
  console.log("[CACHE] ✅ Обновление кеша каждые 5 минут");
  updateCache();
  setInterval(updateCache, 5 * 60 * 1000);
  
  // Первое обновление через 30 секунд после старта
  setTimeout(updateCache, 30 * 1000);
}

async function updateCache() {
  try {
    const active = new Map();
    for (const [key, sub] of subscriptions.entries()) {
      if (sub.count > 0) {
        const [ex, stream, sym, tf] = key.split(":");
        if (stream === "KLINE")
          active.set(`${ex}:${sym}:${tf}`.toUpperCase(), { ex: ex.toLowerCase(), sym, tf: tf.toLowerCase() });
      }
    }
    if (active.size === 0) return;
    
    const tasks = [];
    for (const [, sub] of active) {
      tasks.push(cacheLimit(async () => {
        const api = sub.ex === "binance" ? binanceApi : bybitApi;
        const tfM = tfToMinutes(sub.tf);
        try {
          const [oi, cvd] = await Promise.all([
            api.fetchOI(sub.sym, tfM).catch(() => ({ oiPct: null, totalOIUsd: null })),
            api.fetchCVD(sub.sym, tfM).catch(() => ({ cvdUsd: 0 }))
          ]);
          
          if (oi && oi.oiPct != null) {
            if (!CACHE.OI.has(sub.ex)) CACHE.OI.set(sub.ex, new Map());
            if (!CACHE.OI.get(sub.ex).has(sub.sym)) CACHE.OI.get(sub.ex).set(sub.sym, new Map());
            CACHE.OI.get(sub.ex).get(sub.sym).set(sub.tf, oi);
          }
          if (cvd && cvd.cvdUsd != null) {
            if (!CACHE.CVD.has(sub.ex)) CACHE.CVD.set(sub.ex, new Map());
            if (!CACHE.CVD.get(sub.ex).has(sub.sym)) CACHE.CVD.get(sub.ex).set(sub.sym, new Map());
            CACHE.CVD.get(sub.ex).get(sub.sym).set(sub.tf, cvd);
          }
        } catch (e) {
          if (!String(e.message || "").includes("404")) {
            console.warn(`[CACHE] Ошибка обновления ${sub.ex}:${sub.sym}:`, e.message);
          }
        }
      }));
    }
    await Promise.allSettled(tasks);
    const oiCount = Array.from(CACHE.OI.values()).reduce((sum, map) => sum + Array.from(map.values()).reduce((s, m) => s + m.size, 0), 0);
    const cvdCount = Array.from(CACHE.CVD.values()).reduce((sum, map) => sum + Array.from(map.values()).reduce((s, m) => s + m.size, 0), 0);
    console.log(`[CACHE] ✅ Обновление завершено (OI: ${oiCount} символов, CVD: ${cvdCount} символов)`);
  } catch (e) { 
    console.warn("[CACHE] ⚠️ Глобальная ошибка:", e.message); 
  }
}

export async function handleKlineUpdate(exchange, symbol, tf, kline) {
  try {
    if (!kline || !Array.isArray(kline) || kline.length < 6) {
      return;
    }

    const tfKey = normalizeTf(exchange, tf);
    const key = `${exchange}:${symbol}:${tfKey}`.toUpperCase();
    const arr = klineHistory.get(key) || [];
    
    const isClosed = kline[6] === true; 
    const norm = [
      Number(kline[0]) || 0, 
      Number(kline[1]) || 0, 
      Number(kline[2]) || 0, 
      Number(kline[3]) || 0, 
      Number(kline[4]) || 0, 
      Number(kline[5]) || 0, 
      isClosed
    ];
    
    if (isClosed) { 
        arr.push(norm); 
        if (arr.length > 200) arr.shift();
        try {
          await saveKlineHistory(key, arr);
        } catch (saveErr) {
          console.warn(`[HIST] Ошибка сохранения истории ${key}:`, saveErr.message);
        }
    } else {
        if (arr.length > 0 && arr[arr.length - 1][6] === false) {
            arr[arr.length - 1] = norm;
        } else {
            arr.push(norm);
        }
    }
    
    klineHistory.set(key, arr);

    // Анализ только на закрытых свечах
    if (!isClosed) return;

    // Получаем OI и CVD из кеша, если нет - запрашиваем в реальном времени
    let oiData = CACHE.OI.get(exchange)?.get(symbol)?.get(tfKey);
    let cvdData = CACHE.CVD.get(exchange)?.get(symbol)?.get(tfKey);
    
    const hadOiInCache = !!oiData;
    const hadCvdInCache = !!cvdData;
    
    // Если данных нет в кеше, запрашиваем их сразу (для реального времени)
    if (!oiData || !cvdData) {
      try {
        const api = exchange === "binance" ? binanceApi : bybitApi;
        const tfM = tfToMinutes(tfKey);
        
        // Запрашиваем данные параллельно для скорости
        const [oi, cvd] = await Promise.allSettled([
          !oiData ? api.fetchOI(symbol, tfM).catch(() => ({ oiPct: null, totalOIUsd: null })) : Promise.resolve(null),
          !cvdData ? api.fetchCVD(symbol, tfM).catch(() => ({ cvdUsd: 0 })) : Promise.resolve(null)
        ]);
        
        // Обрабатываем результаты OI
        if (oi.status === 'fulfilled' && oi.value) {
          oiData = oi.value;
          if (!CACHE.OI.has(exchange)) CACHE.OI.set(exchange, new Map());
          if (!CACHE.OI.get(exchange).has(symbol)) CACHE.OI.get(exchange).set(symbol, new Map());
          CACHE.OI.get(exchange).get(symbol).set(tfKey, oi.value);
          if (!hadOiInCache && oi.value.oiPct != null) {
            console.log(`[OI] ✅ Получен OI для ${exchange}:${symbol}:${tfKey} = ${oi.value.oiPct.toFixed(2)}% (${oi.value.totalOIUsd ? (oi.value.totalOIUsd / 1e6).toFixed(1) + 'M$' : 'N/A'})`);
          }
        } else if (oi.status === 'rejected' && !hadOiInCache) {
          console.warn(`[OI] ❌ Ошибка получения OI для ${exchange}:${symbol}:${tfKey}:`, oi.reason?.message || 'Unknown error');
        }
        
        // Обрабатываем результаты CVD
        if (cvd.status === 'fulfilled' && cvd.value) {
          cvdData = cvd.value;
          if (!CACHE.CVD.has(exchange)) CACHE.CVD.set(exchange, new Map());
          if (!CACHE.CVD.get(exchange).has(symbol)) CACHE.CVD.get(exchange).set(symbol, new Map());
          CACHE.CVD.get(exchange).get(symbol).set(tfKey, cvd.value);
          // Логируем только ненулевые значения CVD
          if (!hadCvdInCache && cvd.value.cvdUsd != null && Math.abs(cvd.value.cvdUsd) > 0.01) {
            const cvdValue = Math.abs(cvd.value.cvdUsd);
            const sign = cvd.value.cvdUsd < 0 ? '-' : '';
            console.log(`[CVD] ✅ Получен CVD для ${exchange}:${symbol}:${tfKey} = ${sign}${(cvdValue / 1000).toFixed(0)}K$`);
          }
        } else if (!cvdData) {
          // CVD может быть 0, это нормально
          cvdData = { cvdUsd: 0 };
        }
      } catch (e) {
        // Игнорируем ошибки запроса, используем данные из кеша или 0
        console.warn(`[CACHE] Ошибка получения OI/CVD в реальном времени для ${exchange}:${symbol}:${tfKey}:`, e.message);
      }
    }
    
    const oiVal = Number(oiData?.oiPct ?? 0);
    const cvdVal = Number(cvdData?.cvdUsd ?? 0);
    const oiVolUsd = Number(oiData?.totalOIUsd ?? 0);
    
    // Логируем использование данных только для значимых значений (не 0 и не null)
    const hasSignificantOI = oiData?.oiPct != null && Math.abs(oiVal) > 0.01;
    const hasSignificantCVD = cvdData?.cvdUsd != null && Math.abs(cvdVal) > 0.01;
    
    if (hasSignificantOI || hasSignificantCVD) {
      const oiStr = oiData?.oiPct != null ? `${oiVal.toFixed(2)}%` : 'N/A';
      let cvdStr = 'N/A';
      if (cvdData?.cvdUsd != null) {
        if (Math.abs(cvdVal) > 0.01) {
          const cvdValue = Math.abs(cvdVal);
          const sign = cvdVal < 0 ? '-' : '';
          cvdStr = `${sign}${(cvdValue / 1000).toFixed(0)}K$`;
        } else {
          cvdStr = '0K$';
        }
      }
      const oiVolStr = oiVolUsd ? `${(oiVolUsd / 1e6).toFixed(1)}M$` : 'N/A';
      console.log(`[DATA] ${exchange.toUpperCase()}:${symbol}:${tfKey} | OI: ${oiStr} | CVD: ${cvdStr} | OI Vol: ${oiVolStr}`);
    }

    // Обработка для каждого пользователя с его настройками
    for (const [chatId, { user, onSignal }] of USERS.entries()) {
      try {
        const mods = user.modules.filter(m => (user.perModuleTF?.[m] || "5m") === tfKey);
        if (mods.length === 0) continue;
        
        for (const mod of mods) {
          const sig = analyzeModule(mod, arr, oiVal, cvdVal, user, oiVolUsd, symbol, exchange);
          if (sig) {
            try {
              console.log(`[SIGNAL] ${exchange.toUpperCase()}:${symbol} | ${sig.kind} | ${sig.side} | TF:${tfKey} | User:${chatId}`);
              
              onSignal({
                exchange,
                symbol,
                side: sig.side,
                kind: sig.kind,
                price: sig.price,
                ts: Date.now(),
                candleTs: sig.detail?.candleTs || Date.now(),
                detail: {
                  ...sig.detail,
                  signalTf: tfKey,
                  signalActualTf: tfKey,
                  signalMode: "RT",
                  oiVolUsd: oiVolUsd, 
                },
              });
            } catch (signalErr) {
              console.error(`[SIGNAL ERROR] Пользователь ${chatId}:`, signalErr.message);
            }
          }
        }
      } catch (userErr) {
        console.warn(`[USER ERROR] Пользователь ${chatId}:`, userErr.message);
      }
    }
  } catch (e) { 
    console.error(`[KLINE ERROR] ${exchange}:${symbol}:${tf}:`, e.message);
  }
}

function normalizeTf(exchange, tf) {
  const s = String(tf).toLowerCase();
  // Нормализуем таймфрейм в единый формат для внутреннего использования
  // Всегда возвращаем формат "5m", "15m", "1h", "4h"
  if (s === "5" || s === "5m") return "5m";
  if (s === "15" || s === "15m") return "15m";
  if (s === "60" || s === "1h") return "1h";
  if (s === "240" || s === "4h") return "4h";
  // Если формат не распознан, пытаемся извлечь число
  const num = parseInt(s.replace(/[^0-9]/g, ""));
  if (num === 5) return "5m";
  if (num === 15) return "15m";
  if (num === 60) return "1h";
  if (num === 240) return "4h";
  // Если ничего не подошло, возвращаем как есть (на случай других форматов)
  return s;
}

function volumesArr(kl) { return kl.filter(k => k[6] === true).map(k => Number(k[5])); } 
function closesArr(kl)  { return kl.filter(k => k[6] === true).map(k => Number(k[4]));} 
function highsArr(kl)   { return kl.filter(k => k[6] === true).map(k => Number(k[2])); }
function lowsArr(kl)    { return kl.filter(k => k[6] === true).map(k => Number(k[3])); }

function analyzeModule(name, kl, oiVal, cvdVal, u, oiVolUsd = 0, sym = "UNKNOWN", exchange = "binance") {
  try {
    if (name === "sp") return analyzeSmartPump(kl, oiVal, cvdVal, u, oiVolUsd);
    if (name === "pd") return analyzePumpDump(kl, oiVal, cvdVal, u, oiVolUsd);
    if (name === "div") return analyzeDivergenceSmart(kl, oiVal, cvdVal, u);
  } catch (e) { 
    console.warn(`[ANALYZE] Ошибка модуля ${name}:`, e.message); 
  }
  return null;
}

// === SMART PUMP 3.0 (МАКСИМАЛЬНО УЛУЧШЕННЫЙ) ===
function analyzeSmartPump(kl, oiVal, cvdVal, u, oiVolUsd = 0) {
  const d = u.sp || {};
  const closedKlines = kl.filter(k => k[6] === true);
  const idx = closedKlines.length - 1;
  const last = closedKlines[idx];
  
  // Проверка минимальных данных
  if (!last || closedKlines.length < 25) return null; // Увеличено до 25 для лучшей точности
  
  // OI обязателен для качества сигнала
  if (oiVal === 0 || oiVal === null || !Number.isFinite(oiVal)) return null;

  const open = +last[1], close = +last[4], high = +last[2], low = +last[3];
  const priceChangePct = ((close - open) / open) * 100;
  const absChange = Math.abs(priceChangePct);

  // 1. Улучшенная проверка направления OI и Цены
  const minOIPct = Number(d.oiPlusPct) || 1.5;
  
  // ЛОНГ: Цена растет + OI растет (набор лонгов)
  const isOiLong = oiVal >= minOIPct && priceChangePct > 0.2; // Снижен порог до 0.2%
  // ШОРТ: Цена падает + OI растет (набор шортов)
  const isOiShort = oiVal >= minOIPct && priceChangePct < -0.2; // Снижен порог до 0.2%

  if (!isOiLong && !isOiShort) return null;

  // 2. Улучшенный фильтр Цены (Импульс)
  const minPrice = Number(d.minPricePct) || 0.4; // Снижен до 0.4%
  const maxPrice = Number(d.maxPricePct) || 6.0;  // Снижен до 6% для больше сигналов
  
  if (absChange < minPrice) return null;
  if (absChange > maxPrice) return null;

  // 3. Улучшенный фильтр Объема
  const vol = volumesArr(closedKlines);
  const cls = closesArr(closedKlines);
  if (vol.length < 25 || cls.length < 25) return null;
  
  const volUsd = vol.map((v, i) => (v * cls[i])); 
  const vAvg = sma(volUsd.slice(0, idx), 20);
  const vLast = volUsd[idx];
  const volMult = vAvg && vAvg > 0 ? vLast / vAvg : 1;
  
  const minVolX = Number(d.minVolX) || 1.2; // Снижен до 1.2x
  if (volMult < minVolX) return null;

  // 4. Дополнительная проверка: сила свечи
  const candleRange = high - low;
  const bodySize = Math.abs(close - open);
  const bodyRatio = candleRange > 0 ? (bodySize / candleRange) * 100 : 0;
  if (bodyRatio < 30) return null; // Минимум 30% тела свечи
  
  // Проверка на разворотные свечи (доджи, молот и т.д.) - они менее надежны
  if (bodyRatio < 10 && candleRange > 0) {
    const dojiRatio = bodySize / candleRange;
    if (dojiRatio < 0.1) return null; // Слишком похоже на доджи
  }

  // 5. Фильтр CVD (Опционально, но улучшенный)
  if (d.strictCvd) {
      const cvdThreshold = Math.abs(cvdVal);
      if (isOiLong && (cvdVal <= 0 || cvdThreshold < 5000)) return null; 
      if (isOiShort && (cvdVal >= 0 || cvdThreshold < 5000)) return null;
  } else {
      // Даже без strictCvd, проверяем что CVD не противоречит сигналу
      if (isOiLong && cvdVal < -10000) return null; // Сильное противоречие
      if (isOiShort && cvdVal > 10000) return null; // Сильное противоречие
  }

  // 6. Проверка тренда (дополнительная фильтрация) - улучшенная
  if (closedKlines.length >= 10) {
    const recentCloses = cls.slice(-10);
    const trend = recentCloses[recentCloses.length - 1] - recentCloses[0];
    const trendPct = (trend / recentCloses[0]) * 100;
    
    // Для лонга предпочитаем восходящий тренд, для шорта - нисходящий
    // Но не блокируем полностью, только сильно противоречивые тренды
    if (isOiLong && trendPct < -3) return null; // Слишком сильный нисходящий тренд
    if (isOiShort && trendPct > 3) return null;  // Слишком сильный восходящий тренд
  }
  
  // 7. Дополнительная проверка: верхняя/нижняя тень не должна быть слишком большой
  const upperShadow = high - Math.max(open, close);
  const lowerShadow = Math.min(open, close) - low;
  const shadowRatio = candleRange > 0 ? ((upperShadow + lowerShadow) / candleRange) * 100 : 0;
  
  // Для лонга нижняя тень не должна быть слишком большой (признак отката)
  if (isOiLong && lowerShadow > 0 && (lowerShadow / candleRange) > 0.4) return null;
  // Для шорта верхняя тень не должна быть слишком большой
  if (isOiShort && upperShadow > 0 && (upperShadow / candleRange) > 0.4) return null;

  const side = isOiLong ? "Лонг" : "Шорт";
  
  return { 
      side, 
      kind: "⚡ Smart Pump", 
      price: close, 
      detail: { 
          oi: oiVal, 
          cvd: cvdVal, 
          volMult, 
          priceChangePct,
          bodyRatio,
          open: open,
          high: high,
          low: low,
          candleTs: last[0],
          strictCvd: d.strictCvd || false
      } 
  };
}

// === PUMPDUMP  ===
function analyzePumpDump(kl, oiVal, cvdVal, u, oiVolUsd = 0) {
  const d = u.pd || {};
  const closedKlines = kl.filter(k => k[6] === true);
  const idx = closedKlines.length - 1;
  const last = closedKlines[idx];

  if (!last || closedKlines.length < 25) return null;

  const minOIPct = Number(d.oiPct) || 2.5;
  const isOiLong = oiVal >= minOIPct;
  const isOiShort = oiVal <= -minOIPct;
  if (!isOiLong && !isOiShort) return null;

  const minCvdUsd = Number(d.cvdUsdMin) || 80000;
  const isCvdLong = cvdVal >= minCvdUsd;
  const isCvdShort = cvdVal <= -minCvdUsd; 

  const isPump = isOiLong && isCvdLong; 
  const isDump = isOiShort && isCvdShort; 

  if (!isPump && !isDump) return null; 

  const open = +last[1], close = +last[4], high = +last[2], low = +last[3];
  const priceChangePct = ((close - open) / open) * 100;
  const minBodyPct = Number(d.minBodyPct) || 25; // Увеличено до 25%
  const body = Math.abs(close - open);
  const candleRange = Math.max(1e-9, high - low);
  const bodyPct = (body / candleRange) * 100;
  if (bodyPct < minBodyPct) return null;

  // Улучшенная проверка объема
  const vol = volumesArr(closedKlines);
  const cls = closesArr(closedKlines);
  if (vol.length < 25 || cls.length < 25) return null;
  
  const volUsd = vol.map((v, i) => (v * cls[i])); 
  const vAvg = sma(volUsd.slice(0, idx), 20);
  const vLast = volUsd[idx];
  const volMult = vAvg && vAvg > 0 ? vLast / vAvg : 1;
  const minVolX = Number(d.minVolX) || 1.8;
  if (volMult < minVolX) return null;

  // Проверка направления цены - улучшенная
  if (isPump && priceChangePct <= 0.15) return null; // Минимум 0.15% роста для памп
  if (isDump && priceChangePct >= -0.15) return null; // Минимум 0.15% падения для дамп
  
  // Дополнительная проверка: для пампов цена должна закрыться выше середины диапазона
  // Для дампов - ниже середины
  const midPrice = (high + low) / 2;
  if (isPump && close < midPrice) return null;
  if (isDump && close > midPrice) return null;

  // Дополнительная проверка: верхняя/нижняя тень не должна быть слишком большой
  const upperShadow = high - Math.max(open, close);
  const lowerShadow = Math.min(open, close) - low;
  const shadowRatio = candleRange > 0 ? ((upperShadow + lowerShadow) / candleRange) * 100 : 0;
  
  // Для пампов нижняя тень не должна быть слишком большой
  if (isPump && lowerShadow > 0 && (lowerShadow / candleRange) > 0.45) return null;
  // Для дампов верхняя тень не должна быть слишком большой
  if (isDump && upperShadow > 0 && (upperShadow / candleRange) > 0.45) return null;
  
  // Общая проверка теней
  if (shadowRatio > 55) return null; // Тени не должны быть больше 55% от диапазона

  const side = isPump ? "Лонг" : "Шорт";
  
  return { 
    side, 
    kind: "🚀 PumpDump", 
    price: close, 
    detail: { 
      oi: oiVal, 
      cvd: cvdVal, 
      volMult, 
      bodyPct,
      priceChangePct,
      open: open,
      high: high,
      low: low,
      candleTs: last[0] 
    } 
  };
}

// === DIVERGENCE (МАКСИМАЛЬНО УЛУЧШЕННЫЙ) ===
function analyzeDivergenceSmart(kl, oiVal, cvdVal, u) {
  const d = u.div || {};
  const closedKlines = kl.filter(k => k[6] === true);
  
  if (!closedKlines || closedKlines.length < 30) return null; // Увеличено до 30 для точности
  const cls = closesArr(closedKlines);
  const rsiSeries = rsi(cls, Number(d.rsiPeriod || 14));
  if (rsiSeries.length === 0) return null;
  const idx = closedKlines.length - 1;
  
  const lookbacks = [5, 8, 13, 21, 34]; // Добавлен 34 для более глубокого анализа

  const diff = Number(d.rsiMinDiff || 5); // Увеличено до 5 для более четких сигналов
  const RSI_OVERSOLD = Number(d.rsiOversold || 30);
  const RSI_OVERBOUGHT = Number(d.rsiOverbought || 70);
  
  let side = null;
  let foundLookback = null;
  let rsiPrevFound = null;
  let pricePrevFound = null;

  const priceNow = +closedKlines[idx][4];
  const rsiNow = rsiSeries[idx];
  
  if (rsiNow === null || !Number.isFinite(rsiNow)) return null;

  // Улучшенный поиск дивергенции
  for (const lookback of lookbacks) {
    const idxPrev = idx - lookback;
    if (idxPrev < 0) continue; 

    const pricePrev = +closedKlines[idxPrev][4];
    const rsiPrev = rsiSeries[idxPrev];
    
    if (rsiPrev === null || !Number.isFinite(rsiPrev)) continue; 

    // Бычья дивергенция: цена падает, RSI растет
    if (priceNow < pricePrev && rsiNow > rsiPrev + diff && rsiPrev <= RSI_OVERSOLD) {
      // Дополнительная проверка: цена должна упасть минимум на 1%
      const priceDrop = ((pricePrev - priceNow) / pricePrev) * 100;
      if (priceDrop >= 1.0) {
        side = "Лонг";
        foundLookback = lookback;
        rsiPrevFound = rsiPrev;
        pricePrevFound = pricePrev;
        break;
      }
    }
    
    // Медвежья дивергенция: цена растет, RSI падает
    if (priceNow > pricePrev && rsiNow < rsiPrev - diff && rsiPrev >= RSI_OVERBOUGHT) {
      // Дополнительная проверка: цена должна вырасти минимум на 1%
      const priceRise = ((priceNow - pricePrev) / pricePrev) * 100;
      if (priceRise >= 1.0) {
        side = "Шорт";
        foundLookback = lookback;
        rsiPrevFound = rsiPrev;
        pricePrevFound = pricePrev;
        break;
      }
    }
  }

  if (!side) return null;

  const strictMode = String(d.mode || "soft").toLowerCase() === "strict";
  if (strictMode) {
      const { macdLine, signalLine } = macd(cls, d.macdFast || 12, d.macdSlow || 26, d.macdSignal || 9);
      const macdLen = macdLine.length;
      const macdOffset = cls.length - macdLen;
      const macdIdx = idx - macdOffset;
      if (macdIdx < 1) return null;
      
      const isCrossLong = macdLine[macdIdx - 1] < signalLine[macdIdx - 1] && macdLine[macdIdx] >= signalLine[macdIdx];
      const isCrossShort = macdLine[macdIdx - 1] > signalLine[macdIdx - 1] && macdLine[macdIdx] <= signalLine[macdIdx];
      const macdNow = macdLine[macdIdx];
      const signalNow = signalLine[macdIdx];
      
      const macdOk =
        (side === "Лонг" && isCrossLong && macdNow <= 0 && signalNow <= 0) ||
        (side === "Шорт" && isCrossShort && macdNow >= 0 && signalNow >= 0);
      if (!macdOk) return null;
  }
  
  // Проверка объема для дивергенции
  const vol = volumesArr(closedKlines);
  const cls2 = closesArr(closedKlines);
  if (vol.length < 20 || cls2.length < 20) return null;
  
  const volUsdRaw = vol.map((v, i) => v * cls2[i]);
  const vAvg = sma(volUsdRaw.slice(0, idx), 20);
  const vLast = volUsdRaw[idx];
  const volMult = vAvg && vAvg > 0 ? vLast / vAvg : 1;
  
  // Для дивергенции требуем минимум 1.1x объема
  if (volMult < 1.1) return null;
  
  // Дополнительная проверка: цена должна измениться минимум на 0.5% для валидности дивергенции
  const priceChange = Math.abs(priceNow - pricePrevFound) / pricePrevFound * 100;
  if (priceChange < 0.5) return null;

  // Дополнительная информация о свече
  const lastCandle = closedKlines[idx];
  const open = +lastCandle[1];
  const high = +lastCandle[2];
  const low = +lastCandle[3];
  const pricePrev = pricePrevFound || priceNow;
  
  return {
    side,
    kind: "🎯 Divergence",
    price: priceNow,
    detail: {
      oi: oiVal,
      cvd: cvdVal,
      volMult,
      strictMode,
      rsiNow,
      rsiPrev: rsiPrevFound,
      pricePrev: pricePrev,
      lookback: foundLookback,
      rsiOverbought: RSI_OVERBOUGHT, 
      rsiOversold: RSI_OVERSOLD,
      open: open,
      high: high,
      low: low,
      candleTs: closedKlines[idx][0]
    },
  };
}