// api/binance.js — версия с прокси для Украины
import axios from "axios";
import { getNextProxyAgent } from "../modules/proxyRotator.js";

const BINANCE_API_BASE = "https://fapi.binance.com/fapi/v1";

// Получаем прокси агент с ротацией
function getProxyAgent() {
  return getNextProxyAgent();
}

function tfMinToBinancePeriod(min) {
  const m = Number(min);
  if (m === 5) return "5m";
  if (m === 15) return "15m";
  if (m === 30) return "30m";
  if (m === 60) return "1h";
  if (m === 120) return "2h";
  if (m === 240) return "4h";
  if (m === 360) return "6h";
  if (m === 720) return "12h";
  if (m === 1440) return "1d";
  return "15m";
}

// Функция конвертации таймфрейма для Binance API
function normalizeTfForBinanceAPI(tf) {
  const s = String(tf).toLowerCase();
  // Поддерживаем оба формата: "5m" и "5"
  if (s === "5" || s === "5m") return "5m";
  if (s === "15" || s === "15m") return "15m";
  if (s === "60" || s === "1h") return "1h";
  if (s === "240" || s === "4h") return "4h";
  // Если формат не распознан, возвращаем как есть или по умолчанию
  if (s.includes("m") || s.includes("h") || s.includes("d")) return s;
  return "15m"; // По умолчанию
}

// === Получение свечей ===
export async function getKlines(symbol, interval = "15m", limit = 200) {
  // Нормализуем таймфрейм для Binance API
  const normalizedInterval = normalizeTfForBinanceAPI(interval);
  const url = `${BINANCE_API_BASE}/klines?symbol=${symbol}&interval=${normalizedInterval}&limit=${limit}`;
  
  // Пробуем с ротацией прокси (максимум 3 попытки)
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const agent = getProxyAgent();
      const res = await axios.get(url, {
        httpsAgent: agent, 
        httpAgent: agent,
        headers: { "User-Agent": "Mozilla/5.0" },
        timeout: 15000
      });
      return res.data;
    } catch (e) {
      const errorMsg = e.response?.data?.msg || e.message;
      
      // Если это ошибка прокси или сети, пробуем следующий прокси
      if (attempt < 2 && (
        e.code === 'ECONNRESET' || 
        e.code === 'ETIMEDOUT' || 
        e.code === 'ECONNREFUSED' ||
        e.message?.includes('proxy') ||
        e.message?.includes('timeout') ||
        e.message?.includes('aborted')
      )) {
        console.warn(`[Binance] Klines попытка ${attempt + 1} не удалась, пробуем другой прокси...`);
        await new Promise(r => setTimeout(r, 1000));
        continue;
      }
      
      // Последняя попытка - пробуем без прокси
      if (attempt === 2) {
        try {
          const res = await axios.get(url, {
            headers: { "User-Agent": "Mozilla/5.0" },
            timeout: 15000
          });
          return res.data;
        } catch (noProxyErr) {
          // Игнорируем ошибки без прокси
        }
      }
      
      if (!String(errorMsg || "").includes("404") && !String(errorMsg || "").includes("Invalid symbol")) {
        console.error(`[Binance] Klines fetch error (${symbol}): ${errorMsg}`);
      }
      return [];
    }
  }
  return [];
}

// === OI ===
// Кеш символов, которые не поддерживают OI (чтобы не запрашивать повторно)
const unsupportedOISymbols = new Set();

export async function fetchOI(symbol, tfMinStr) {
  // Проверяем кеш неподдерживаемых символов
  if (unsupportedOISymbols.has(symbol)) {
    return { oiPct: null, totalOIUsd: null };
  }

  const binancePeriod = tfMinToBinancePeriod(tfMinStr);
  
  // Пробуем с ротацией прокси (максимум 3 попытки)
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const agent = getProxyAgent();
      const url = `https://fapi.binance.com/futures/data/openInterestHist`;
      const r = await axios.get(url, {
        httpsAgent: agent, 
        httpAgent: agent,
        params: { symbol, period: binancePeriod, limit: 30 },
        headers: { "User-Agent": "Mozilla/5.0" },
        timeout: 15000,
        validateStatus: (status) => status < 500
      });

    // Если статус 400 или 404, символ не поддерживает OI
    if (r.status === 400 || r.status === 404) {
      unsupportedOISymbols.add(symbol);
      return { oiPct: null, totalOIUsd: null };
    }

    // Проверяем структуру ответа
    if (r.status !== 200) {
      return { oiPct: null, totalOIUsd: null };
    }

    const list = r.data;
    if (!list || !Array.isArray(list) || list.length < 2) {
      // Если данных нет, возможно символ не поддерживает OI
      if (list && Array.isArray(list) && list.length === 0) {
        unsupportedOISymbols.add(symbol);
      }
      return { oiPct: null, totalOIUsd: null };
    }

    const lastItem = list[list.length - 1];
    const prevItem = list[list.length - 2];

    if (!lastItem || !prevItem) {
      return { oiPct: null, totalOIUsd: null };
    }

    const prev = parseFloat(prevItem.sumOpenInterest);
    const cur = parseFloat(lastItem.sumOpenInterest);

    if (!Number.isFinite(prev) || !Number.isFinite(cur)) {
      return { oiPct: null, totalOIUsd: null };
    }

    // Если оба значения очень малы или равны 0, это может быть неактивный символ
    if (cur === 0 && prev === 0) {
      unsupportedOISymbols.add(symbol);
      return { oiPct: null, totalOIUsd: null };
    }

    let totalOIUsd = parseFloat(lastItem.sumOpenInterestValue);
    if (!totalOIUsd || totalOIUsd === 0 || !Number.isFinite(totalOIUsd)) {
      try {
        const kl = await getKlines(symbol, binancePeriod, 1);
        if (kl && kl.length > 0 && kl[0] && Array.isArray(kl[0]) && kl[0].length > 4) {
          const lastClose = parseFloat(kl[0][4]);
          if (Number.isFinite(lastClose) && lastClose > 0) {
            totalOIUsd = cur * lastClose;
          } else {
            totalOIUsd = cur;
          }
        } else {
          totalOIUsd = cur;
        }
      } catch {
        totalOIUsd = cur;
      }
    }
    
    // Если prev очень маленькое (близко к 0), расчет процента будет некорректным
    // Используем минимальный порог для prev
    const MIN_PREV_THRESHOLD = 0.0001;
    if (prev < MIN_PREV_THRESHOLD || !Number.isFinite(prev)) {
      // Если prev слишком маленькое, но cur есть, считаем что OI появился
      if (cur > MIN_PREV_THRESHOLD) {
        return { oiPct: 0, totalOIUsd: Number.isFinite(totalOIUsd) ? totalOIUsd : null };
      }
      return { oiPct: 0, totalOIUsd: Number.isFinite(totalOIUsd) ? totalOIUsd : null };
    }
    
    const oiPct = ((cur - prev) / prev) * 100;
    
    // Фильтруем экстремальные и подозрительные значения
    // Если изменение > 1000% или < -1000%, это подозрительно
    // Также фильтруем значения близкие к -100% (например, -99.98%), что указывает на почти полное обнуление OI
    // Это может быть ошибка данных или неактивный символ
    if (Math.abs(oiPct) > 1000) {
      console.warn(`[Binance] Подозрительное значение OI для ${symbol}: ${oiPct.toFixed(2)}% (prev=${prev}, cur=${cur})`);
      return { oiPct: null, totalOIUsd: Number.isFinite(totalOIUsd) ? totalOIUsd : null };
    }
    
    // Если OI изменился более чем на -90%, это подозрительно (почти полное обнуление)
    // Это может быть ошибка данных или неактивный символ
    if (oiPct < -90 && cur < prev * 0.1) {
      // Проверяем, не является ли это реальным обнулением OI
      // Если cur очень маленькое, возможно символ неактивен
      if (cur < 0.01) {
        unsupportedOISymbols.add(symbol);
        return { oiPct: null, totalOIUsd: null };
      }
    }
    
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
        e.message?.includes('timeout') ||
        e.message?.includes('aborted')
      )) {
        console.warn(`[Binance] OI попытка ${attempt + 1} не удалась, пробуем другой прокси...`);
        await new Promise(r => setTimeout(r, 1000));
        continue;
      }
      
      // Не логируем ошибки для символов, которые не поддерживают OI
      const errorMsg = String(e.message || "").toLowerCase();
      const isUnsupported = errorMsg.includes("404") || 
                           errorMsg.includes("invalid symbol") || 
                           errorMsg.includes("not found") ||
                           (e.response && (e.response.status === 400 || e.response.status === 404));
      
      if (isUnsupported) {
        unsupportedOISymbols.add(symbol);
        return { oiPct: null, totalOIUsd: null };
      }
      
      // Логируем только реальные ошибки (не связанные с неподдерживаемыми символами)
      if (!errorMsg.includes("timeout") && !errorMsg.includes("econnrefused")) {
        console.warn(`[Binance] OI fetch error (${symbol}): ${e.message}`);
      }
      return { oiPct: null, totalOIUsd: null };
    }
  }
  return { oiPct: null, totalOIUsd: null };
}

// === CVD ===
export async function fetchCVD(symbol, timeframeMin) {
  const interval = tfMinToBinancePeriod(timeframeMin);
  const url = `${BINANCE_API_BASE}/klines?symbol=${symbol}&interval=${interval}&limit=2`;
  
  // Пробуем с ротацией прокси (максимум 3 попытки)
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const agent = getProxyAgent();
      const r = await axios.get(url, {
        httpsAgent: agent, 
        httpAgent: agent,
        headers: { "User-Agent": "Mozilla/5.0" },
        timeout: 15000,
        validateStatus: (status) => status < 500
      });
    const kl = r.data;
    if (!kl || !kl.length) return { cvdUsd: 0 };

    const lastKline = kl[kl.length - 1];
    if (!lastKline || !Array.isArray(lastKline) || lastKline.length < 6) {
      return { cvdUsd: 0 };
    }
    
    const [, open, , , close, volume] = lastKline;
    const o = parseFloat(open);
    const c = parseFloat(close);
    const v = parseFloat(volume);
    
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
        e.message?.includes('timeout') ||
        e.message?.includes('aborted')
      )) {
        console.warn(`[Binance] CVD попытка ${attempt + 1} не удалась, пробуем другой прокси...`);
        await new Promise(r => setTimeout(r, 1000));
        continue;
      }
      
      if (!String(e.message || "").includes("404") && !String(e.message || "").includes("Invalid symbol")) {
        console.warn(`[Binance] CVD fetch error (${symbol}): ${e.message}`);
      }
      return { cvdUsd: 0 };
    }
  }
  return { cvdUsd: 0 };
}

// === Активные символы ===
export async function getActiveSymbols(minQuote) {
  // Пробуем с ротацией прокси (максимум 3 попытки)
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const agent = getProxyAgent();
      const res = await axios.get(`${BINANCE_API_BASE}/ticker/24hr`, {
        httpsAgent: agent, 
        httpAgent: agent,
        headers: { "User-Agent": "Mozilla/5.0" },
        timeout: 20000
      });
      return res.data
        .filter(x => x.symbol.endsWith("USDT"))
        .filter(x => Number(x.quoteVolume) >= minQuote)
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
        console.warn(`[Binance] getActiveSymbols попытка ${attempt + 1} не удалась, пробуем другой прокси...`);
        await new Promise(r => setTimeout(r, 2000));
        continue;
      }
      
      // Последняя попытка - пробуем без прокси
      if (attempt === 2) {
        try {
          console.log('[Binance] Пробуем получить символы без прокси...');
          const res = await axios.get(`${BINANCE_API_BASE}/ticker/24hr`, {
            headers: { "User-Agent": "Mozilla/5.0" },
            timeout: 20000
          });
          return res.data
            .filter(x => x.symbol.endsWith("USDT"))
            .filter(x => Number(x.quoteVolume) >= minQuote)
            .map(x => x.symbol);
        } catch (noProxyErr) {
          console.error(`[❌ API Error] Binance 24hr failed (with and without proxy): ${noProxyErr.message}`);
          throw noProxyErr;
        }
      }
      
      console.error(`[❌ API Error] Binance 24hr failed: ${e.message}`);
      throw e;
    }
  }
  throw new Error("Не удалось получить активные символы после всех попыток");
}

// Заглушки для совместимости
export async function getAllOI() { return {}; }
export async function getAllCVD() { return {}; }
export async function getUsdtPerpSymbols() { return getActiveSymbols(0); }
export async function getOpenInterestHistChange() { return null; }
export async function getOpenInterestChangeUsd() { return null; }
