// modules/config.js — ФИНАЛЬНАЯ ВЕРСИЯ (Обновленные настройки SP)

export const GLOBAL = {
  MAX_SYMBOLS_PER_EXCHANGE: 300, 
  MAX_SIGNALS_PER_PASS: 16 
};

export const DEFAULTS = {
  exchanges: ["binance", "bybit"],
  modules: ["sp", "pd", "div"],

  perModuleTF: {
    sp: "5m",
    pd: "15m",
    div: "15m"
  },

  // === НАСТРОЙКИ SMART PUMP 3.0 (УЛУЧШЕННЫЕ) ===
  sp: {
    oiPlusPct: 1.5,     // Мин. рост OI (%)
    minPricePct: 0.4,   // Мин. % движения цены (снижено для больше сигналов)
    maxPricePct: 6.0,   // Макс. % движения (увеличено)
    minVolX: 1.2,       // Текущий объем должен быть в X раз выше среднего (снижено)
    strictCvd: false    // Требовать подтверждение CVD (Вкл/Выкл)
  },
  // ===============================

  pd: {
    oiPct: 2.5,         // Мин. изменение OI (%)
    cvdUsdMin: 80000,   // Мин. $ CVD
    minBodyPct: 25,     // Мин. тело свечи (%) - увеличено для качества
    minVolX: 1.8        // Мин. объем (x)
  },

  div: {
    rsiPeriod: 14,
    rsiMinDiff: 5,      // Увеличено для более четких сигналов
    rsiOverbought: 70,
    rsiOversold: 30,
    macdFast: 12,
    macdSlow: 26,
    macdSignal: 9,
    mode: "strict"      // По умолчанию строгий режим для качества
  },

  minVolumeUsd: 30_000_000, // $30M - снижено для больше символов
  cooldownSec: 1800,        // 30 минут
  analysisMode: "Closed",
  authorized: true,
  realtime: true
};

export const MODULE_NAMES = {
  sp: "⚡ Умный Памп",
  pd: "🚀 Памп/Дамп",
  div: "📈 Дивергенция",
};

export const TF_MAP = {
  "5m": { binance: "5m", bybit: "5" },
  "15m": { binance: "15m", bybit: "15" },
  "1h": { binance: "1h", bybit: "60" },
  "4h": { binance: "4h", bybit: "240" }
};

// === СИСТЕМА ПРЕСЕТОВ ДЛЯ МОДУЛЕЙ ===
export const PRESETS = {
  // === SMART PUMP ПРЕСЕТЫ ===
  sp: {
    noisy: { // Шумный - много сигналов
      name: "🔊 Шумный",
      description: "Много сигналов, мягкие фильтры",
      oiPlusPct: 1.0,
      minPricePct: 0.2,
      maxPricePct: 8.0,
      minVolX: 1.1,
      strictCvd: false
    },
    balanced: { // Средний - баланс
      name: "⚖️ Средний",
      description: "Баланс между количеством и качеством",
      oiPlusPct: 1.5,
      minPricePct: 0.4,
      maxPricePct: 6.0,
      minVolX: 1.2,
      strictCvd: false
    },
    strict: { // Строгий - только качественные сигналы
      name: "🎯 Строгий",
      description: "Только качественные сигналы, жесткие фильтры",
      oiPlusPct: 2.0,
      minPricePct: 0.6,
      maxPricePct: 5.0,
      minVolX: 1.5,
      strictCvd: true
    }
  },
  
  // === PUMP/DUMP ПРЕСЕТЫ ===
  pd: {
    noisy: {
      name: "🔊 Шумный",
      description: "Много сигналов, мягкие фильтры",
      oiPct: 1.5,
      cvdUsdMin: 50000,
      minBodyPct: 20,
      minVolX: 1.5
    },
    balanced: {
      name: "⚖️ Средний",
      description: "Баланс между количеством и качеством",
      oiPct: 2.5,
      cvdUsdMin: 80000,
      minBodyPct: 25,
      minVolX: 1.8
    },
    strict: {
      name: "🎯 Строгий",
      description: "Только качественные сигналы, жесткие фильтры",
      oiPct: 3.5,
      cvdUsdMin: 120000,
      minBodyPct: 30,
      minVolX: 2.2
    }
  },
  
  // === DIVERGENCE ПРЕСЕТЫ ===
  div: {
    noisy: {
      name: "🔊 Шумный",
      description: "Много сигналов, мягкие фильтры",
      rsiPeriod: 14,
      rsiMinDiff: 3,
      rsiOverbought: 75,
      rsiOversold: 25,
      macdFast: 12,
      macdSlow: 26,
      macdSignal: 9,
      mode: "soft"
    },
    balanced: {
      name: "⚖️ Средний",
      description: "Баланс между количеством и качеством",
      rsiPeriod: 14,
      rsiMinDiff: 5,
      rsiOverbought: 70,
      rsiOversold: 30,
      macdFast: 12,
      macdSlow: 26,
      macdSignal: 9,
      mode: "soft"
    },
    strict: {
      name: "🎯 Строгий",
      description: "Только качественные сигналы, жесткие фильтры",
      rsiPeriod: 14,
      rsiMinDiff: 7,
      rsiOverbought: 70,
      rsiOversold: 30,
      macdFast: 12,
      macdSlow: 26,
      macdSignal: 9,
      mode: "strict"
    }
  }
};
