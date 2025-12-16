// api/bybit.js — версия с прокси для Украины
import axios from "axios";
import { getNextProxyAgent } from "../modules/proxyRotator.js";

const BASE = "https://api.bybit.com";

// Получаем прокси агент с ротацией
function getProxyAgent() {
  return getNextProxyAgent();
}

function tfMinToBybitOI(min) {
  const m = Number(String(min).replace("m", ""));
  if (m === 5) return "5min";
  if (m === 15) return "15min";
  if (m === 30) return "30min";
  if (m === 60) return "1h";
  if (m === 120) return "2h";
  if (m === 240) return "4h";
  if (m === 720) return "12h";
  if (m === 1440) return "1d";
  return "15min";
}

// Функция конвертации таймфрейма для Bybit API
function normalizeTfForBybitAPI(tf) {
  const s = String(tf).toLowerCase();
  // Поддерживаем оба формата: "5m" и "5"
  if (s === "5" || s === "5m") return "5";
  if (s === "15" || s === "15m") return "15";
  if (s === "60" || s === "1h") return "60";
  if (s === "240" || s === "4h") return "240";
  // Если формат не распознан, пытаемся извлечь число
  const num = parseInt(s.replace(/[^0-9]/g, ""));
  if (num) return String(num);
  return "15"; // По умолчанию
}

// === Klines ===
export async function getKlines(symbol, interval = "15", limit = 200) {
  // Нормализуем таймфрейм для Bybit API
  const normalizedInterval = normalizeTfForBybitAPI(interval);
  
  // Пробуем с ротацией прокси (максимум 3 попытки)
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const agent = getProxyAgent();
      const res = await axios.get(`${BASE}/v5/market/kline`, {
        httpsAgent: agent, 
        httpAgent: agent,
        params: { category: "linear", symbol, interval: normalizedInterval, limit },
        headers: { "User-Agent": "Mozilla/5.0" },
        timeout: 15000
      });
      const list = res.data?.result?.list || [];
      // +++ КРИТИЧНЕ ВИПРАВЛЕННЯ: Сортування Bybit +++
      // Bybit повертає свічки від найновішої до найстарішої, 
      // але для індикаторів потрібен порядок від найстарішої до найновішої.
      return list.reverse(); 
      // +++ КІНЕЦЬ ВИПРАВЛЕННЯ +++
    } catch (e) {
      // Если это ошибка прокси или сети, пробуем следующий прокси
      if (attempt < 2 && (
        e.code === 'ECONNRESET' || 
        e.code === 'ETIMEDOUT' || 
        e.code === 'ECONNREFUSED' ||
        e.message?.includes('proxy') ||
        e.message?.includes('timeout') ||
        e.message?.includes('aborted')
      )) {
        console.warn(`[Bybit] Klines попытка ${attempt + 1} не удалась, пробуем другой прокси...`);
        await new Promise(r => setTimeout(r, 1000));
        continue;
      }
      
      // Последняя попытка - пробуем без прокси
      if (attempt === 2) {
        try {
          const res = await axios.get(`${BASE}/v5/market/kline`, {
            params: { category: "linear", symbol, interval: normalizedInterval, limit },
            headers: { "User-Agent": "Mozilla/5.0" },
            timeout: 15000
          });
          const list = res.data?.result?.list || [];
          return list.reverse();
        } catch (noProxyErr) {
          // Игнорируем ошибки без прокси
        }
      }
      
      const errorMsg = e.response?.data?.retMsg || e.message;
      if (!String(errorMsg || "").includes("not found") && !String(errorMsg || "").includes("Invalid")) {
        console.warn(`[Bybit] Klines error (${symbol}): ${errorMsg}`);
      }
      return [];
    }
  }
  return [];
}

// === Open Interest ===
export async function fetchOI(symbol, tfMinStr) {
  const tf = tfMinToBybitOI(tfMinStr);
  
  // Пробуем с ротацией прокси (максимум 3 попытки)
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const agent = getProxyAgent();
      const res = await axios.get(`${BASE}/v5/market/open-interest`, {
        httpsAgent: agent, 
        httpAgent: agent,
        params: { category: "linear", symbol, intervalTime: tf, limit: 30 },
        headers: { "User-Agent": "Mozilla/5.0" },
        timeout: 15000,
        validateStatus: (status) => status < 500
      });
    const list = res.data?.result?.list;
    if (!list || !Array.isArray(list) || list.length < 2) {
      return { oiPct: null, totalOIUsd: null };
    }

    const prevItem = list[list.length - 2];
    const lastItem = list[list.length - 1];
    
    if (!prevItem || !lastItem) {
      return { oiPct: null, totalOIUsd: null };
    }

    const prev = parseFloat(prevItem.openInterest);
    const cur = parseFloat(lastItem.openInterest);
    const valUsd = parseFloat(lastItem.value || 0);

    if (!Number.isFinite(prev) || !Number.isFinite(cur)) {
      return { oiPct: null, totalOIUsd: null };
    }

      const oiPct = prev && prev > 0 ? ((cur - prev) / prev) * 100 : 0;
      const totalOIUsd = (Number.isFinite(valUsd) && valUsd > 0) ? valUsd : (Number.isFinite(cur) ? cur : null);
      
      return { 
        oiPct: Number.isFinite(oiPct) ? oiPct : null, 
        totalOIUsd: Number.isFinite(totalOIUsd) ? totalOIUsd : null 
      };
    } catch (e) {
      // Если это ошибка прокси или сети, пробуем следующий прокси
      if (attempt < 2 && (
        e.code === 'ECONNRESET' || 
        e.code === 'ETIMEDOUT' || 
        e.code === 'ECONNREFUSED' ||
        e.message?.includes('proxy') ||
        e.message?.includes('timeout')
      )) {
        console.warn(`[Bybit] OI попытка ${attempt + 1} не удалась, пробуем другой прокси...`);
        await new Promise(r => setTimeout(r, 1000));
        continue;
      }
      
      if (!String(e.message || "").includes("404") && !String(e.message || "").includes("not found")) {
        console.warn(`[Bybit] OI fetch error (${symbol}, TF=${tfMinStr}): ${e.message}`);
      }
      return { oiPct: null, totalOIUsd: null };
    }
  }
  return { oiPct: null, totalOIUsd: null };
}

// === CVD ===
export async function fetchCVD(symbol, timeframeMin) {
  // Нормализуем таймфрейм для Bybit API (нужен формат "5", "15", "60", "240")
  const tf = normalizeTfForBybitAPI(timeframeMin);
  
  // Пробуем с ротацией прокси (максимум 3 попытки)
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const agent = getProxyAgent();
      const r = await axios.get(`${BASE}/v5/market/kline`, {
        httpsAgent: agent, 
        httpAgent: agent,
        params: { category: "linear", symbol, interval: tf, limit: 2 },
        headers: { "User-Agent": "Mozilla/5.0" },
        timeout: 15000,
        validateStatus: (status) => status < 500
      });
    const kl = r.data?.result?.list || [];
    if (!kl.length) return { cvdUsd: 0 };
    // Bybit возвращает свечи от новой к старой, берем первую (самую новую)
    const k = kl[0]; 
    if (!k || !Array.isArray(k) || k.length < 6) return { cvdUsd: 0 };
    const o = parseFloat(k[1]);
    const c = parseFloat(k[4]);
    const v = parseFloat(k[5]);
    if (!Number.isFinite(o) || !Number.isFinite(c) || !Number.isFinite(v) || o === 0) {
      return { cvdUsd: 0 };
    }
      // Правильная формула CVD: volume * (close - open) / open * close
      // Это дает изменение CVD в долларах за эту свечу
      // Используем цену закрытия вместо средней для более точного расчета
      const priceChangeRatio = (c - o) / o;
      const cvdUsd = v * priceChangeRatio * c;
      return { cvdUsd: Number.isFinite(cvdUsd) ? cvdUsd : 0 };
    } catch (e) {
      // Если это ошибка прокси или сети, пробуем следующий прокси
      if (attempt < 2 && (
        e.code === 'ECONNRESET' || 
        e.code === 'ETIMEDOUT' || 
        e.code === 'ECONNREFUSED' ||
        e.message?.includes('proxy') ||
        e.message?.includes('timeout')
      )) {
        console.warn(`[Bybit] CVD попытка ${attempt + 1} не удалась, пробуем другой прокси...`);
        await new Promise(r => setTimeout(r, 1000));
        continue;
      }
      
      if (!String(e.message || "").includes("404") && !String(e.message || "").includes("not found")) {
        console.warn(`[Bybit] CVD fetch error (${symbol}): ${e.message}`);
      }
      return { cvdUsd: 0 };
    }
  }
  return { cvdUsd: 0 };
}

// === Активные символы ===
export async function getActiveSymbols(minQuote = 5000000) {
  // Пробуем с ротацией прокси (максимум 3 попытки)
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const agent = getProxyAgent();
      const res = await axios.get(`${BASE}/v5/market/tickers`, {
        httpsAgent: agent, 
        httpAgent: agent,
        params: { category: "linear" },
        headers: { "User-Agent": "Mozilla/5.0" },
        timeout: 20000
      });
      const list = res.data?.result?.list || [];
      return list
        .filter(x => x.symbol.endsWith("USDT"))
        .filter(x => Number(x.turnover24h) >= minQuote)
        .map(x => x.symbol);
    } catch (e) {
      // Если это ошибка прокси или сети, пробуем следующий прокси или без прокси
      if (attempt < 2 && (
        e.code === 'ECONNRESET' || 
        e.code === 'ETIMEDOUT' || 
        e.code === 'ECONNREFUSED' ||
        e.message?.includes('proxy') ||
        e.message?.includes('timeout') ||
        e.message?.includes('aborted')
      )) {
        console.warn(`[Bybit] getActiveSymbols попытка ${attempt + 1} не удалась, пробуем другой прокси...`);
        await new Promise(r => setTimeout(r, 2000));
        continue;
      }
      
      // Последняя попытка - пробуем без прокси
      if (attempt === 2) {
        try {
          console.log('[Bybit] Пробуем получить символы без прокси...');
          const res = await axios.get(`${BASE}/v5/market/tickers`, {
            params: { category: "linear" },
            headers: { "User-Agent": "Mozilla/5.0" },
            timeout: 20000
          });
          const list = res.data?.result?.list || [];
          return list
            .filter(x => x.symbol.endsWith("USDT"))
            .filter(x => Number(x.turnover24h) >= minQuote)
            .map(x => x.symbol);
        } catch (noProxyErr) {
          console.error(`[❌ API Error] Bybit 24hr failed (with and without proxy): ${noProxyErr.message}`);
          throw noProxyErr;
        }
      }
      
      console.error(`[❌ API Error] Bybit 24hr failed: ${e.message}`);
      throw e;
    }
  }
  throw new Error("Не удалось получить активные символы после всех попыток");
}

// Заглушки
export async function getAllOI() { return {}; }
export async function getAllCVD() { return {}; }
export async function getUsdtPerpSymbols() { return getActiveSymbols(0); }
export async function getOpenInterestHistChange() { return null; }
export async function getOpenInterestChangeUsd() { return null; }
