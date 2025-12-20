// bot.js — ФИНАЛЬНАЯ ВЕРСИЯ С УЛУЧШЕННОЙ ОБРАБОТКОЙ ПРОКСИ
import "dotenv/config";
import TelegramBot from "node-telegram-bot-api";
import express from "express";
import crypto from "node:crypto";

import { startWsConnections, manageSubscription, unsubscribeAllForUser } from "./modules/wsManager.js";
import { startCacheUpdater, registerUser, unregisterUser } from "./modules/scannerEngine.js";
import { DEFAULTS as RAW_DEFAULTS, MODULE_NAMES, PRESETS } from "./modules/config.js";
import * as binanceApi from "./api/binance.js";
import * as bybitApi from "./api/bybit.js";
import { loadUserSettings, saveUserSettings, loadKlineHistory, saveKlineHistory, ensureDbConnection, closeDbConnection, tryAcquireLock, renewLock, releaseLock } from "./modules/userManager.js";
import { getNextProxyAgent, testProxyConnection } from "./modules/proxyRotator.js"; 

// ===== HTTP SERVER (Render healthcheck) =====
// Render Web Service ожидает, что процесс будет слушать PORT.
// Этот сервер нужен только для healthcheck/пинга (бот продолжает работать как обычно).
const app = express();
app.get("/", (_req, res) => res.status(200).send("OK"));
app.get("/healthz", (_req, res) => res.status(200).json({ ok: true }));

const PORT = Number(process.env.PORT) || 3000;
const server = app.listen(PORT, "0.0.0.0", () => {
  console.log(`[HTTP] ✅ Health server listening on :${PORT}`);
});

// ===== ПРОВЕРКА ПЕРЕМЕННЫХ ОКРУЖЕНИЯ =====
if (!process.env.TELEGRAM_TOKEN) {
  console.error("❌ ОШИБКА: TELEGRAM_TOKEN не найден в переменных окружения!");
  console.error("Добавьте TELEGRAM_TOKEN в Environment Variables (локально — в .env).");
  process.exit(1);
}

if (!process.env.MONGO_URI) {
  console.error("❌ ОШИБКА: MONGO_URI не найден в переменных окружения!");
  console.error("Добавьте MONGO_URI в Environment Variables (локально — в .env).");
  process.exit(1);
}

const TOKEN = process.env.TELEGRAM_TOKEN;
const SECRET_WORD = process.env.SECRET_WORD;
const PROXY_URL = process.env.PROXY_URL || "";

// Проверка секретного слова
if (!SECRET_WORD || SECRET_WORD.trim() === "") {
  console.error("❌ КРИТИЧЕСКАЯ ОШИБКА: SECRET_WORD не установлен!");
  console.error("Установите SECRET_WORD в переменных окружения (локально — в .env) для безопасности бота.");
  process.exit(1);
}

// ===== НАСТРОЙКА ПРОКСИ С РОТАЦИЕЙ =====
let proxyAgent = null;

// Функция для инициализации прокси с использованием ротатора
async function initializeProxy() {
  console.log('[PROXY] Инициализация прокси с ротацией...');
  
  try {
    // Получаем первый прокси из ротатора
    proxyAgent = getNextProxyAgent();
    
    if (proxyAgent) {
      // Тестируем подключение
      const testResult = await testProxyConnection(proxyAgent);
      if (testResult) {
        console.log('[PROXY] ✅ Прокси инициализирован и работает');
        
        // Сохраняем для использования в WebSocket
        global.wsProxyAgent = proxyAgent;
        return { success: true, agent: proxyAgent };
      } else {
        console.warn('[PROXY] ⚠️ Первый прокси не прошел тест, но ротатор будет пробовать другие');
        global.wsProxyAgent = proxyAgent;
        return { success: true, agent: proxyAgent };
      }
    } else {
      console.warn('[PROXY] ⚠️ Не удалось получить прокси агент из ротатора');
      return { success: false, agent: null };
    }
  } catch (e) {
    console.error(`[PROXY] ❌ Ошибка инициализации: ${e.message}`);
    return { success: false, agent: null };
  }
}

// Инициализируем прокси
const proxyInitResult = await initializeProxy();
if (proxyInitResult.success) {
  proxyAgent = proxyInitResult.agent;
  console.log('[PROXY] ✅ Прокси ротатор готов к работе');
} else {
  console.log('[PROXY] ℹ️ Бот будет работать без прокси');
  console.log('[PROXY] ⚠️ Предупреждение: без прокси могут быть проблемы с подключением к биржам!');
  proxyAgent = null;
  global.wsProxyAgent = null;
}

// ===== СОЗДАНИЕ БОТА =====
console.log("[TG] Запуск бота...");
// НЕ используем прокси для Telegram API, так как это вызывает проблемы с polling
// Telegram API обычно доступен напрямую, прокси нужен только для бирж
const bot = new TelegramBot(TOKEN, { 
  polling: {
    interval: 1000,
    autoStart: false, // стартуем polling только после leader-lock (иначе ETELEGRAM 409 на Render при 2 инстансах)
    params: {
      timeout: 10
    }
  }
});

// Проверка бота (без polling)
try {
  const me = await bot.getMe();
  console.log(`✅ Бот инициализирован: @${me.username}`);
} catch (err) {
  console.error("❌ Ошибка инициализации бота:", err.message);
  if (err.message.includes("ETELEGRAM") || err.message.includes("403")) {
    console.error("⚠️ Возможные причины:");
    console.error("1. Неверный TELEGRAM_TOKEN");
    console.error("2. Бот заблокирован или удален");
    console.error("3. Проблемы с сетью");
  }
  process.exit(1);
}

// ===== LEADER LOCK (чтобы не было 409 Conflict на Render) =====
const LOCK_ID = "telegram_polling_lock";
const LOCK_TTL_MS = 60_000;
const LOCK_RENEW_EVERY_MS = 20_000;
const LOCK_RETRY_EVERY_MS = 10_000;
const OWNER_ID =
  process.env.RENDER_INSTANCE_ID ||
  process.env.HOSTNAME ||
  crypto.randomUUID();

let pollingStarted = false;
let isLeader = false;
let renewTimer = null;
let retryTimer = null;

async function startPollingSafely() {
  if (pollingStarted) return;
  await bot.startPolling();
  pollingStarted = true;
  console.log(`[TG] ✅ Polling started (leader=${OWNER_ID})`);
}

async function stopPollingSafely() {
  try {
    if (pollingStarted) {
      await bot.stopPolling();
    }
  } catch {}
  pollingStarted = false;
}

async function becomeLeader() {
  isLeader = true;
  await startPollingSafely();

  if (renewTimer) clearInterval(renewTimer);
  renewTimer = setInterval(async () => {
    try {
      const ok = await renewLock(LOCK_ID, OWNER_ID, LOCK_TTL_MS);
      if (!ok) {
        console.warn("[LOCK] ❌ Потеряли lock, останавливаем polling (чтобы не было 409)...");
        isLeader = false;
        await stopPollingSafely();
        // Дальше будем пытаться стать лидером снова через retryTimer
      }
    } catch (e) {
      console.warn(`[LOCK] renew warning: ${e.message}`);
    }
  }, LOCK_RENEW_EVERY_MS);
}

async function startLeaderElection() {
  await ensureDbConnection();
  const ok = await tryAcquireLock(LOCK_ID, OWNER_ID, LOCK_TTL_MS);
  if (ok) {
    console.log("[LOCK] ✅ Lock acquired, этот инстанс — лидер");
    await becomeLeader();
    return;
  }

  console.warn("[LOCK] ⚠️ Другой инстанс уже держит lock — запускаем сервис без polling и будем пробовать снова");
  if (retryTimer) clearInterval(retryTimer);
  retryTimer = setInterval(async () => {
    if (isLeader) return;
    try {
      const ok2 = await tryAcquireLock(LOCK_ID, OWNER_ID, LOCK_TTL_MS);
      if (ok2) {
        console.log("[LOCK] ✅ Lock acquired после ожидания, становимся лидером");
        await becomeLeader();
      }
    } catch (e) {
      console.warn(`[LOCK] retry warning: ${e.message}`);
    }
  }, LOCK_RETRY_EVERY_MS);
}

await startLeaderElection();

// ===== УПРАВЛЕНИЕ ПОЛЬЗОВАТЕЛЯМИ =====
const userCache = new Map();

function normalizeUser(u) {
  const D = RAW_DEFAULTS;
  return {
    ...D,
    ...u,
    modules: Array.isArray(u?.modules) ? u.modules : D.modules,
    exchanges: Array.isArray(u?.exchanges) ? u.exchanges : D.exchanges,
    sp: { ...D.sp, ...(u?.sp || {}) },
    pd: { ...D.pd, ...(u?.pd || {}) },
    div: { ...D.div, ...(u?.div || {}) },
    perModuleTF: { ...D.perModuleTF, ...(u?.perModuleTF || {}) },
    realtime: typeof u?.realtime === "boolean" ? u.realtime : true,
    minVolumeUsd: Number.isFinite(+u?.minVolumeUsd) ? +u.minVolumeUsd : D.minVolumeUsd,
    authorized: !!u?.authorized,
  };
}

async function ensureUser(id) {
  await ensureDbConnection(); 
  if (userCache.has(id)) return userCache.get(id);
  let u = await loadUserSettings(id, RAW_DEFAULTS);
  u = normalizeUser(u);
  userCache.set(id, u);
  return u;
}

function saveUser(id, u) {
  ensureDbConnection().then(() => {
    const n = normalizeUser(u);
    saveUserSettings(id, n);
    userCache.set(id, n);
  }).catch(e => console.error("[DB] Ошибка сохранения:", e.message));
}

// ===== МЕНЮ =====
const mainMenu = {
  reply_markup: {
    keyboard: [
      [{ text: "🚀 Начать сканирование" }, { text: "⛔ Остановить" }],
      [{ text: "⚙️ Настройки" }, { text: "📊 Статус" }]
    ],
    resize_keyboard: true,
  },
};

const waitingInput = new Map();
const activeUsers = new Map();

// ===== ФОРМАТИРОВАНИЕ СИГНАЛОВ =====
const sideEmoji = (s) => (s === "Лонг" ? "🟢" : s === "Шорт" ? "🔴" : "▪️");
const num = (v, d = 2) => { const n = Number(v); return Number.isFinite(n) ? n.toFixed(d) : "—"; };
const pct = (v) => { const n = Number(v); return Number.isFinite(n) ? (n > 0 ? "+" : "") + n.toFixed(2) + "%" : "—"; };
const money = (n) => { const v = Number(n); const a = Math.abs(v); if (a >= 1e6) return (v/1e6).toFixed(2) + "M$"; if (a >= 1e3) return (v/1e3).toFixed(1) + "K$"; return v.toFixed(0) + "$"; };

function formatSignal(sig) {
  const ex = String(sig.exchange || "").toUpperCase();
  const tf = sig.detail?.signalActualTf || sig.detail?.signalTf || "";
  const kind = sig.kind, side = sig.side, d = sig.detail || {};
  
  // Улучшенные названия модулей
  let kindName = "";
  let kindEmoji = "";
  if (kind.includes("Smart Pump") || kind.includes("Умный Памп")) {
    kindName = "⚡ УМНЫЙ ПАМП";
    kindEmoji = "⚡";
  } else if (kind.includes("PumpDump") || kind.includes("Памп/Дамп")) {
    kindName = "🚀 ПАМП/ДАМП";
    kindEmoji = "🚀";
  } else if (kind.includes("Divergence") || kind.includes("Дивергенция")) {
    kindName = `📈 ДИВЕРГЕНЦИЯ (${d.strictMode ? 'MACD' : 'RSI'})`;
    kindEmoji = "📈";
  } else {
    kindName = kind.toUpperCase();
    kindEmoji = "📊";
  }
  
  // Заголовок сигнала
  const title = `${sideEmoji(side)} *${side.toUpperCase()}* • ${kindName}\n` +
                `${ex} • *${sig.symbol}* • ${tf}`;
  
  // Основные параметры свечи
  let candleInfo = [];
  if (d.open && d.high && d.low) {
    const open = Number(d.open);
    const high = Number(d.high);
    const low = Number(d.low);
    const close = Number(sig.price);
    const range = high - low;
    const rangePct = range > 0 ? ((range / open) * 100).toFixed(2) : "0.00";
    
    candleInfo = [
      `📊 *СВЕЧА:*`,
      `Открытие:           \`${num(open, 6)}\``,
      `Максимум:           \`${num(high, 6)}\``,
      `Минимум:            \`${num(low, 6)}\``,
      `Закрытие:           \`${num(close, 6)}\``,
      `Диапазон:           \`${pct(rangePct)}\``,
    ];
  } else {
    candleInfo = [
      `📊 *СВЕЧА:*`,
      `Цена закрытия:      \`${num(sig.price, 6)}\``,
    ];
  }
  
  // Параметры сигнала
  let signalParams = [
    `\n💹 *ПАРАМЕТРЫ СИГНАЛА:*`,
  ];
  
  if (d.priceChangePct !== undefined) {
    signalParams.push(`Изменение цены:     \`${pct(d.priceChangePct)}\``);
  }
  
  const oiVal = Number(d.oi || 0);
  const cvdVal = Number(d.cvd || 0);
  const oiVolUsd = Number(d.oiVolUsd || 0);
  
  signalParams.push(
    `Объем ×SMA20:        \`${num(d.volMult, 2)}×\``
  );
  
  // Улучшенное отображение OI и CVD с пояснениями
  if (oiVal === 0 && cvdVal === 0) {
    signalParams.push(
      `OI Дельта:           \`${pct(oiVal)}\` ⚠️`,
      `OI Объем:            \`${money(oiVolUsd)}\` ⚠️`,
      `CVD Дельта:          \`${money(cvdVal)}\` ⚠️`,
      `\n💡 *Примечание:* Данные OI/CVD могут быть недоступны или обновляются.`
    );
  } else {
    signalParams.push(
      `OI Дельта:           \`${pct(oiVal)}\``,
      `OI Объем:            \`${money(oiVolUsd)}\``,
      `CVD Дельта:          \`${money(cvdVal)}\``
    );
  }
  
  if (d.bodyRatio !== undefined) {
    signalParams.push(`Тело свечи:         \`${num(d.bodyRatio, 1)}%\``);
  }

  // Специфичные детали для каждого модуля
  let specificDetails = [];
  
  if (kind.includes("Smart Pump") || kind.includes("Умный Памп")) {
    const strength = calculateSignalStrength(d, side);
    specificDetails = [
      `\n${kindEmoji} *ДЕТАЛИ УМНОГО ПАМПА:*`,
      `Сила сигнала:       ${strength.emoji} ${strength.text}`,
      `OI рост:            \`${pct(d.oi || 0)}\``,
      `Цена изменилась:    \`${pct(d.priceChangePct || 0)}\``,
      `Объем превышен:     \`${num(d.volMult, 2)}×\``,
    ];
    
    if (d.strictCvd !== undefined) {
      specificDetails.push(`CVD фильтр:         ${d.strictCvd ? "✅ Включен" : "⚪ Выключен"}`);
    }
  }
  
  if (kind.includes("PumpDump") || kind.includes("Памп/Дамп")) {
    const isPump = side === "Лонг";
    specificDetails = [
      `\n${kindEmoji} *ДЕТАЛИ ПАМП/ДАМП:*`,
      `Тип:                ${isPump ? "🚀 ПАМП" : "📉 ДАМП"}`,
      `OI изменение:       \`${pct(d.oi || 0)}\``,
      `CVD изменение:     \`${money(d.cvd || 0)}\``,
      `Тело свечи:         \`${num(d.bodyPct || 0, 1)}%\``,
      `Объем превышен:     \`${num(d.volMult, 2)}×\``,
    ];
    
    if (d.priceChangePct !== undefined) {
      specificDetails.splice(2, 0, `Изменение цены:     \`${pct(d.priceChangePct)}\``);
    }
  }
  
  if (kind.includes("Divergence") || kind.includes("Дивергенция")) {
    const mode = d.strictMode ? "Строгий (MACD)" : "Мягкий (RSI)";
    const rsiDirection = (side === 'Лонг' ? `Цена ↓ vs RSI ↑` : `Цена ↑ vs RSI ↓`);
    const rsiOversoldParam = d.rsiOversold || 30;
    const rsiOverboughtParam = d.rsiOverbought || 70;
    const zoneRequirement = (side === 'Лонг' ? `< ${rsiOversoldParam}` : `> ${rsiOverboughtParam}`);
    const priceChange = d.pricePrev ? ((sig.price - d.pricePrev) / d.pricePrev * 100) : 0;

    specificDetails = [
      `\n${kindEmoji} *ДЕТАЛИ ДИВЕРГЕНЦИЯ:*`,
      `Режим:              ${mode}`,
      `Направление:        ${rsiDirection}`,
      `RSI текущий:        \`${num(d.rsiNow, 1)}\``,
      `RSI предыдущий:     \`${num(d.rsiPrev, 1)}\``,
      `Разница RSI:        \`${num(Math.abs((d.rsiNow || 0) - (d.rsiPrev || 0)), 1)}\``,
      `Сработало на:       \`${d.lookback} свеч назад\``,
      `Изменение цены:     \`${pct(priceChange)}\``,
      `Зона RSI:           ${zoneRequirement}`,
    ];
    
    if (d.strictMode) {
      specificDetails.push(`MACD Пересечение:    ✅ Подтверждено`);
    }
  }

  // Улучшенный анализ риска
  const riskAnalysis = analyzeRisk(d, side, kind);
  
  // Время сигнала
  const timeStr = new Date(sig.detail?.candleTs || Date.now()).toLocaleString('ru-RU', {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit'
  });
  
  // Формируем финальное сообщение
  let message = `${title}\n\n`;
  message += `━━━━━━━━━━━━━━━━━━━━\n\n`;
  message += candleInfo.join("\n") + "\n";
  message += signalParams.join("\n") + "\n";
  
  if (specificDetails.length > 0) {
    message += specificDetails.join("\n") + "\n";
  }
  
  message += `\n━━━━━━━━━━━━━━━━━━━━\n\n`;
  message += `*📊 АНАЛИЗ РИСКА:*\n`;
  message += `${riskAnalysis.emoji} *${riskAnalysis.title}*\n\n`;
  message += `${riskAnalysis.description}\n\n`;
  
  if (riskAnalysis.warnings && riskAnalysis.warnings.length > 0) {
    message += `*⚠️ Предупреждения:*\n`;
    riskAnalysis.warnings.forEach(w => {
      message += `• ${w}\n`;
    });
    message += `\n`;
  }
  
  message += `━━━━━━━━━━━━━━━━━━━━\n\n`;
  message += `⏰ *Время сигнала:* ${timeStr}\n`;
  message += `📡 *Режим:* Реальное время\n\n`;
  
  // Добавляем ссылку на торговлю
  const exchangeUrl = ex === "BINANCE" 
    ? `https://www.binance.com/ru/futures/${sig.symbol}`
    : `https://www.bybit.com/trade/usdt/${sig.symbol}`;
  
  message += `🔗 [Открыть на ${ex}](${exchangeUrl})`;
  
  return message;
}

// Функция расчета силы сигнала
function calculateSignalStrength(d, side) {
  let score = 0;
  
  // Оценка OI
  const oiAbs = Math.abs(Number(d.oi || 0));
  if (oiAbs >= 3) score += 3;
  else if (oiAbs >= 2) score += 2;
  else if (oiAbs >= 1) score += 1;
  
  // Оценка объема
  const volMult = Number(d.volMult || 1);
  if (volMult >= 3) score += 3;
  else if (volMult >= 2) score += 2;
  else if (volMult >= 1.5) score += 1;
  
  // Оценка CVD
  const cvdAbs = Math.abs(Number(d.cvd || 0));
  if (cvdAbs >= 100000) score += 2;
  else if (cvdAbs >= 50000) score += 1;
  
  // Оценка изменения цены
  const priceChange = Math.abs(Number(d.priceChangePct || 0));
  if (priceChange >= 2) score += 2;
  else if (priceChange >= 1) score += 1;
  
  if (score >= 8) return { emoji: "🔥", text: "ОЧЕНЬ СИЛЬНЫЙ" };
  if (score >= 6) return { emoji: "💪", text: "СИЛЬНЫЙ" };
  if (score >= 4) return { emoji: "✅", text: "СРЕДНИЙ" };
  return { emoji: "⚠️", text: "СЛАБЫЙ" };
}

// Улучшенный анализ риска
function analyzeRisk(d, side, kind) {
  const oi = Number(d.oi || 0);
  const cvd = Number(d.cvd || 0);
  const volMult = Number(d.volMult || 1);
  const priceChange = Math.abs(Number(d.priceChangePct || 0));
  const isDivergence = kind.includes("Divergence") || kind.includes("Дивергенция");
  
  // Для дивергенции используем более мягкие пороги
  const oiThreshold = isDivergence ? 0.01 : 0.05;
  const cvdThreshold = isDivergence ? 500 : 1000;
  const isOiLong = oi > oiThreshold;
  const isOiShort = oi < -oiThreshold;
  const isCvdLong = cvd > cvdThreshold;
  const isCvdShort = cvd < -cvdThreshold;
  
  let title = "";
  let description = "";
  let emoji = "ℹ️";
  const warnings = [];
  
  // Специальная логика для дивергенции
  if (isDivergence) {
    const rsiDiff = Math.abs(Number(d.rsiNow || 0) - Number(d.rsiPrev || 0));
    const strictMode = d.strictMode === true;
    const priceChangeAbs = Math.abs(priceChange);
    
    // Для дивергенции важнее RSI и MACD, чем OI/CVD
    if (strictMode && rsiDiff >= 5 && priceChangeAbs >= 1.0) {
      if (isOiLong || isCvdLong) {
        emoji = "🟢";
        title = "ДИВЕРГЕНЦИЯ ПОДТВЕРЖДЕНА";
        description = "Сильная разворотная дивергенция! MACD подтверждает, RSI показывает четкое расхождение. OI/CVD поддерживают разворот.";
      } else if (isOiShort || isCvdShort) {
        emoji = "🔴";
        title = "ДИВЕРГЕНЦИЯ ПОДТВЕРЖДЕНА";
        description = "Сильная разворотная дивергенция! MACD подтверждает, RSI показывает четкое расхождение. OI/CVD поддерживают разворот.";
      } else {
        emoji = "⚠️";
        title = "ДИВЕРГЕНЦИЯ ОБНАРУЖЕНА";
        description = "Разворотная дивергенция обнаружена с подтверждением MACD. OI и CVD нейтральны - сигнал основан на техническом анализе.";
        warnings.push("⚠️ OI и CVD не подтверждают - сигнал основан на техническом анализе");
      }
    } else if (rsiDiff >= 5 && priceChangeAbs >= 1.0) {
      emoji = "⚠️";
      title = "ДИВЕРГЕНЦИЯ (МЯГКИЙ РЕЖИМ)";
      description = "Разворотная дивергенция обнаружена, но без подтверждения MACD. Рекомендуется дождаться подтверждения.";
      warnings.push("⚠️ Мягкий режим - рекомендуется подтверждение MACD");
      if (!isOiLong && !isOiShort && !isCvdLong && !isCvdShort) {
        warnings.push("⚠️ OI и CVD нейтральны - сигнал основан на техническом анализе");
      }
    } else {
      emoji = "❌";
      title = "СЛАБАЯ ДИВЕРГЕНЦИЯ";
      description = "Дивергенция обнаружена, но параметры слабые. Рекомендуется дождаться более четких сигналов.";
      warnings.push("⚠️ Слабая разница RSI или изменение цены");
    }
    
    // Специфичные предупреждения для дивергенции
    if (rsiDiff < 5) {
      warnings.push("⚠️ Малая разница RSI - дивергенция может быть слабой");
    }
    if (priceChangeAbs < 1.0) {
      warnings.push("⚠️ Слабое изменение цены - дивергенция может быть преждевременной");
    }
    if (volMult < 1.2) {
      warnings.push("⚠️ Низкий объем - сигнал может быть слабым");
    }
  } else {
    // Логика для пампов/дампов
    if (side === "Лонг") {
      if (isOiLong && isCvdLong) {
        emoji = "🟢";
        title = "ЛОНГ ПОДТВЕРЖДЕН";
        description = "Сильный бычий импульс! OI и CVD растут вместе, что указывает на реальный интерес покупателей и рост позиций.";
      } else if (isCvdLong && !isOiLong) {
        emoji = "⚠️";
        title = "ЛОЖНЫЙ РОСТ";
        description = "CVD растет, но OI не увеличивается. Возможен Short Squeeze - закрытие коротких позиций без реального роста интереса.";
        warnings.push("Высокий риск разворота после сквиза");
      } else if (isOiLong && !isCvdLong) {
        emoji = "⚠️";
        title = "СЛАБЫЙ ЛОНГ";
        description = "OI растет, но CVD не подтверждает. Нет достаточной поддержки покупателей по рынку.";
        warnings.push("Возможна коррекция");
      } else {
        emoji = "❌";
        title = "ЛОНГ НЕ ПОДТВЕРЖДЕН";
        description = "OI и CVD не показывают сильной активности. Сигнал может быть ложным.";
        warnings.push("Рекомендуется дождаться подтверждения");
      }
    } else if (side === "Шорт") {
      if (isOiShort && isCvdShort) {
        emoji = "🔴";
        title = "ШОРТ ПОДТВЕРЖДЕН";
        description = "Сильный медвежий импульс! OI и CVD падают вместе, что указывает на реальный интерес продавцов и рост коротких позиций.";
      } else if (isCvdShort && !isOiShort) {
        emoji = "⚠️";
        title = "ЛОЖНОЕ ПАДЕНИЕ";
        description = "CVD падает, но OI не уменьшается. Возможен Long Squeeze - закрытие длинных позиций без реального падения интереса.";
        warnings.push("Высокий риск разворота после сквиза");
      } else if (isOiShort && !isCvdShort) {
        emoji = "⚠️";
        title = "СЛАБЫЙ ШОРТ";
        description = "OI падает, но CVD не подтверждает. Нет достаточной поддержки продавцов по рынку.";
        warnings.push("Возможна коррекция");
      } else {
        emoji = "❌";
        title = "ШОРТ НЕ ПОДТВЕРЖДЕН";
        description = "OI и CVD не показывают сильной активности. Сигнал может быть ложным.";
        warnings.push("Рекомендуется дождаться подтверждения");
      }
    }
    
    // Дополнительные предупреждения для пампов
    if (volMult < 1.5) {
      warnings.push("⚠️ Низкий объем - сигнал может быть слабым");
    }
    
    if (priceChange > 5) {
      warnings.push("⚠️ Большое изменение цены - возможна перекупленность/перепроданность");
    }
    
    if (priceChange < 0.5) {
      warnings.push("⚠️ Слабое изменение цены - сигнал может быть преждевременным");
    }
  }
  
  // Общие проверки
  const oiCvdRatio = Math.abs(cvd) > 0 ? Math.abs(oi) / Math.max(0.001, Math.abs(cvd) / 1000000) : 0;
  if (oiCvdRatio > 100 && Math.abs(oi) > 2 && !isDivergence) {
    warnings.push("⚠️ Подозрительное соотношение OI/CVD - возможна манипуляция");
  }
  
  if (d.oiVolUsd && d.oiVolUsd < 1000000 && !isDivergence) {
    warnings.push("⚠️ Низкий объем OI - сигнал может быть менее надежным");
  }
  
  return { emoji, title, description, warnings };
}

// Анти-спам для сигналов
function makeOnSignal(chatId) {
  const dedup = new Map();
  const clearOldKeys = () => {
      const oneHourAgo = Date.now() - 3600 * 1000;
      for (const [key, ts] of dedup.entries()) {
          if (ts < oneHourAgo) dedup.delete(key);
      }
  };
  setInterval(clearOldKeys, 10 * 60 * 1000);

  return async (sig) => {
    const key = `${sig.exchange}:${sig.symbol}:${sig.kind}:${sig.detail?.signalTf}:${sig.candleTs}`;
    if (dedup.has(key)) {
      console.log(`[DEDUP] Пропущен дубликат сигнала для пользователя ${chatId}: ${key}`);
      return;
    }
    dedup.set(key, Date.now());
    
    try {
      const signalText = formatSignal(sig);
      await bot.sendMessage(chatId, signalText, { 
        parse_mode: "Markdown",
        disable_web_page_preview: false // Разрешаем превью ссылок
      });
      console.log(`[SENT] ✅ Сигнал отправлен пользователю ${chatId}: ${sig.exchange}:${sig.symbol} ${sig.side} (${sig.kind})`);
    }
    catch (e) {
      console.error(`[SEND ERROR] Пользователь ${chatId}:`, e.message);
      // Если ошибка не критическая (например, пользователь заблокировал бота), не удаляем из дедупа
      if (e.response?.statusCode === 403) {
        console.warn(`[SEND ERROR] Пользователь ${chatId} заблокировал бота`);
      } else {
        dedup.delete(key);
      }
    }
  };
}

// ===== ОБРАБОТЧИКИ КОМАНД =====
bot.onText(/^\/start$/, async (msg) => {
  const id = msg.chat.id;
  const u = await ensureUser(id);
  
  // ВСЕГДА проверяем авторизацию при /start
  if (!u.authorized) {
    bot.sendMessage(
      id, 
      "🔐 *Добро пожаловать!*\n\n" +
      "Для доступа к боту необходимо ввести секретное слово.\n\n" +
      "Введите секретное слово:",
      { parse_mode: "Markdown" }
    );
    waitingInput.set(id, { field: "auth" });
  } else {
    const username = msg.from?.first_name || "Пользователь";
    bot.sendMessage(id, `👋 Привет, ${username}!\n\nБот готов к работе. Выберите действие:`, mainMenu);
  }
});

bot.on("message", async (msg) => {
  try {
    const id = msg.chat.id;
    if (msg.chat.type !== "private") return;
    const text = (msg.text || "").trim();
    let u = await ensureUser(id);

    // Обработка ввода секретного слова
    if (waitingInput.has(id)) {
      const w = waitingInput.get(id);
      waitingInput.delete(id);
      bot.deleteMessage(id, msg.message_id).catch(() => {});

      if (w.field === "auth") {
        const inputWord = text.trim().toLowerCase();
        const correctWord = SECRET_WORD.trim().toLowerCase();
        
        if (inputWord === correctWord) {
          u.authorized = true;
          saveUser(id, u);
          const username = msg.from?.first_name || "Пользователь";
          const userId = msg.from?.id || id;
          
          console.log(`[AUTH] ✅ Пользователь ${userId} (${username}) успешно авторизован`);
          
          return bot.sendMessage(
            id, 
            `✅ *Доступ разрешён!*\n\n` +
            `Привет, ${username}!\n\n` +
            `Бот готов к работе. Выберите действие:`,
            { parse_mode: "Markdown", ...mainMenu }
          );
        } else {
          const userId = msg.from?.id || id;
          console.warn(`[AUTH] ❌ Неверная попытка входа от пользователя ${userId}: "${text}"`);
          
          return bot.sendMessage(
            id, 
            "❌ *Неверное секретное слово*\n\n" +
            "Попробуйте еще раз. Отправьте команду /start и введите правильное секретное слово.",
            { parse_mode: "Markdown" }
          );
        }
      }

      // Обработка ввода числовых значений
      try {
        const value = parseFloat(text.replace(",", "."));
        if (!Number.isFinite(value) || value < 0) throw new Error("Invalid number");
        
        const [mod, field] = w.field.split(".");
        if (mod === "common") {
          u[field] = value;
        } else if (["sp","pd","div"].includes(mod)) {
          u[mod][field] = value;
        } else {
          return bot.sendMessage(id, "⚠️ Поле не распознано.", mainMenu);
        }
        
        saveUser(id, u);
        
        // Удаляем сообщения
        if (w.promptId) {
          await bot.deleteMessage(id, w.promptId).catch(() => {});
        }
        
        // Возвращаемся в настройки модуля
        if (mod !== "common") {
          return renderSettings(id, null, mod, u);
        } else {
          return renderSettings(id, null, "common", u);
        }
      } catch {
        return bot.sendMessage(id, "❌ Ошибка: нужно положительное число.\n\nПопробуйте еще раз:", mainMenu);
      }
    }

    // СТРОГАЯ ПРОВЕРКА АВТОРИЗАЦИИ - блокируем ВСЕ команды
    if (!u.authorized) {
      // Удаляем сообщение пользователя для безопасности
      try {
        await bot.deleteMessage(id, msg.message_id);
      } catch {}
      
      return bot.sendMessage(
        id, 
        "🔐 *Доступ запрещен*\n\n" +
        "Для использования бота необходимо ввести секретное слово.\n\n" +
        "Отправьте команду /start и введите секретное слово.",
        { parse_mode: "Markdown" }
      );
    }

    if (text === "⚙️ Настройки") {
      return renderRootSettings(id);
    }
    if (text === "📊 Статус") {
      const isActive = activeUsers.has(id);
      const modulesCount = u.modules.length;
      const exchangesCount = u.exchanges.length;
      const activeModules = u.modules.map(m => MODULE_NAMES[m] || m).join(", ") || "Нет";
      const activeExchanges = u.exchanges.map(e => e.charAt(0).toUpperCase() + e.slice(1)).join(", ") || "Нет";
      
      let statusInfo = "";
      if (isActive) {
        const userData = activeUsers.get(id);
        const uptime = userData?.startTime ? Math.floor((Date.now() - userData.startTime) / 1000 / 60) : 0;
        statusInfo = `\n⏱️ Работает: ${uptime} мин.`;
      }
      
      return bot.sendMessage(
        id,
        `📊 *Статус вашего аккаунта*\n\n` +
        `🟢 *Сканирование:* ${isActive ? "✅ Активно" : "⏸ Остановлено"}${statusInfo}\n\n` +
        `🧩 *Модули:* ${modulesCount}/3\n${activeModules}\n\n` +
        `💰 *Биржи:* ${exchangesCount}/2\n${activeExchanges}\n\n` +
        `⏱️ *Таймфреймы:*\n` +
        `   • Умный Памп: ${u.perModuleTF.sp}\n` +
        `   • Памп/Дамп: ${u.perModuleTF.pd}\n` +
        `   • Дивергенция: ${u.perModuleTF.div}\n\n` +
        `💰 *Мин. объем:* ${(u.minVolumeUsd / 1_000_000).toFixed(1)}M$\n\n` +
        `💡 *Важно:* Каждый пользователь работает со своими настройки и получает свои сигналы.`,
        { parse_mode: "Markdown", ...mainMenu }
      );
    }
    if (text === "🚀 Начать сканирование" || text === "🚀 Начать") {
      if (activeUsers.has(id)) {
        return bot.sendMessage(id, "⏳ Сканирование уже запущено!\n\nИспользуйте кнопку \"⛔ Остановить\" для остановки.", mainMenu);
      }
      if (u.modules.length === 0) {
        return bot.sendMessage(id, "❌ Ошибка: не выбрано ни одного модуля.\n\nПерейдите в ⚙️ Настройки → 🧩 Модули и включите хотя бы один модуль.", mainMenu);
      }
      if (u.exchanges.length === 0) {
        return bot.sendMessage(id, "❌ Ошибка: не выбрано ни одной биржи.\n\nПерейдите в ⚙️ Настройки → 💰 Биржи и выберите биржи.", mainMenu);
      }

      const msgStart = await bot.sendMessage(id, "🔎 Запуск сканирования...\n\n⏳ Подключение к биржам и загрузка данных...");
      try {
        registerUser(id, u, makeOnSignal(id));
        await subscribeUserUniverse(id, u);
        activeUsers.set(id, { subscribed: true, startTime: Date.now() });
        bot.deleteMessage(id, msgStart.message_id).catch(() => {});
        
        const moduleNames = u.modules.map(m => MODULE_NAMES[m] || m).join(", ");
        const exchangeNames = u.exchanges.map(e => e.charAt(0).toUpperCase() + e.slice(1)).join(", ");
        
        console.log(`[USER START] Пользователь ${id} запустил сканирование: модули=${u.modules.join(",")}, биржи=${u.exchanges.join(",")}`);
        
        return bot.sendMessage(
          id,
          `✅ *Сканирование успешно запущено!*\n\n` +
          `🧩 *Активные модули:*\n${moduleNames}\n\n` +
          `💰 *Биржи:* ${exchangeNames}\n\n` +
          `⏱️ *Таймфреймы:*\n` +
          `• Умный Памп: ${u.perModuleTF.sp}\n` +
          `• Памп/Дамп: ${u.perModuleTF.pd}\n` +
          `• Дивергенция: ${u.perModuleTF.div}\n\n` +
          `📡 *Теперь вы будете получать сигналы в реальном времени!*\n\n` +
          `💡 Каждый пользователь получает сигналы согласно своим настройкам.`,
          { ...mainMenu, parse_mode: "Markdown" }
        );
      } catch (err) {
        bot.deleteMessage(id, msgStart.message_id).catch(() => {});
        return bot.sendMessage(id, `❌ Ошибка запуска: ${err.message}\n\nПопробуйте еще раз через несколько секунд.`, mainMenu);
      }
    }

    if (text === "⛔ Остановить" || text === "⛔ Стоп") {
      if (!activeUsers.has(id)) {
        return bot.sendMessage(id, "⏹ Сканирование уже остановлено.", mainMenu);
      }
      try {
        unregisterUser(id);
        await unsubscribeAllForUser(id);
        activeUsers.delete(id);
        return bot.sendMessage(id, "🛑 *Сканирование остановлено.*\n\nВсе подписки отменены. Для возобновления нажмите \"🚀 Начать сканирование\".", { ...mainMenu, parse_mode: "Markdown" });
      } catch (err) {
        return bot.sendMessage(id, `❌ Ошибка при остановке: ${err.message}`, mainMenu);
      }
    }
  } catch (e) {
    console.error("[BOT] Ошибка:", e.message);
  }
});

// ===== НАСТРОЙКИ (UI) =====
function renderRootSettings(id, msgId = null) {
  const text = `⚙️ *Настройки бота*\n\n` +
    `Выберите раздел для настройки:\n\n` +
    `📋 *Основные:*\n` +
    `🧩 Модули анализа\n` +
    `💰 Биржи\n\n` +
    `⚙️ *Параметры модулей:*\n` +
    `⚡ Умный Памп\n` +
    `🚀 Памп/Дамп\n` +
    `📈 Дивергенция\n\n` +
    `🔧 Общие параметры`;
  
  const markup = {
    reply_markup: {
      inline_keyboard: [
        [{ text: "🧩 Модули анализа", callback_data: "modules" }],
        [{ text: "💰 Биржи", callback_data: "exchanges" }],
        [{ text: "⚡ Умный Памп", callback_data: "sp" }, { text: "🚀 Памп/Дамп", callback_data: "pd" }],
        [{ text: "📈 Дивергенция", callback_data: "div" }],
        [{ text: "🔧 Общие параметры", callback_data: "common" }],
        [{ text: "🏠 Главное меню", callback_data: "back_to_main" }],
      ]
    }
  };
  
  if (msgId) {
    bot.editMessageText(text, {
      chat_id: id,
      message_id: msgId,
      parse_mode: "Markdown",
      ...markup
    }).catch(() => {
      // Если не удалось отредактировать, отправляем новое
      bot.sendMessage(id, text, { parse_mode: "Markdown", ...markup });
    });
  } else {
    bot.sendMessage(id, text, { parse_mode: "Markdown", ...markup });
  }
}

function renderDivModeMenu(id, msgId, u) {
    const current = String(u.div.mode || "soft").toLowerCase();
    const kb = [
        [{ text: `${current === 'soft' ? '✅ ' : '⚪ '}🪶 Мягкий (RSI)`, callback_data: "set_div_mode_soft" }],
        [{ text: `${current === 'strict' ? '✅ ' : '⚪ '}🧩 Строгий (MACD)`, callback_data: "set_div_mode_strict" }],
        [{ text: "⬅️ Назад", callback_data: "div" }]
    ];
    bot.editMessageText(
        `🎯 *Режим анализа Дивергенции*\n\n` +
        `Текущий режим: *${current === 'strict' ? 'Строгий (MACD)' : 'Мягкий (RSI)'}*\n\n` +
        `━━━━━━━━━━━━━━━━━━━━\n\n` +
        `🪶 *Мягкий (RSI)*\n` +
        `Только RSI дивергенция\n\n` +
        `🧩 *Строгий (MACD)*\n` +
        `RSI + подтверждение MACD\n\n` +
        `Выберите режим:`,
        {
            chat_id: id, 
            message_id: msgId, 
            parse_mode: "Markdown",
            reply_markup: { inline_keyboard: kb }
        }
    ).catch(() => {
      bot.sendMessage(id, `🎯 *Режим анализа Дивергенции*`, {
        parse_mode: "Markdown",
        reply_markup: { inline_keyboard: kb }
      });
    });
}

bot.on("callback_query", async (q) => {
  try {
    const id = q.message.chat.id;
    let u = await ensureUser(id);
    
    // СТРОГАЯ ПРОВЕРКА АВТОРИЗАЦИИ для всех callback
    if (!u.authorized) {
      await bot.answerCallbackQuery(q.id, { 
        text: "❌ Доступ запрещен. Введите секретное слово через /start", 
        show_alert: true 
      });
      return;
    }
    
    const data = q.data || "";

    if (data === "back_to_main") {
      // Возвращаемся в главное меню - удаляем сообщение настроек
      await bot.deleteMessage(id, q.message.message_id).catch(() => {});
      await bot.answerCallbackQuery(q.id, { text: "🏠 Главное меню" });
      return;
    }
    
    if (data === "back_to_settings") {
      // Возвращаемся в меню настроек
      return renderRootSettings(id, q.message.message_id);
    }
    
    if (data === "modules") {
      await bot.answerCallbackQuery(q.id);
      return renderModules(id, q.message.message_id, u);
    }
    
    if (data === "exchanges") {
      await bot.answerCallbackQuery(q.id);
      return renderExchanges(id, q.message.message_id, u);
    }
    
    if (["sp","pd","div","common"].includes(data)) {
      await bot.answerCallbackQuery(q.id);
      return renderSettings(id, q.message.message_id, data, u);
    }
    
    // Обработка пресетов
    if (data.startsWith("presets_")) {
      const mod = data.replace("presets_", "");
      if (["sp","pd","div"].includes(mod)) {
        await bot.answerCallbackQuery(q.id);
        return renderPresets(id, q.message.message_id, mod, u);
      }
    }
    
    if (data.startsWith("apply_preset_")) {
      // Парсим: "apply_preset_sp_balanced" -> mod="sp", preset="balanced"
      const parts = data.split("_");
      if (parts.length >= 4) {
        const mod = parts[2]; // "sp", "pd", или "div"
        const preset = parts[3]; // "noisy", "balanced", или "strict"
        
        if (["sp","pd","div"].includes(mod) && ["noisy","balanced","strict"].includes(preset)) {
          const presetData = PRESETS[mod][preset];
          if (presetData) {
            // Применяем пресет к настройкам пользователя
            // Копируем только параметры, без name и description
            const { name, description, ...presetParams } = presetData;
            Object.assign(u[mod], presetParams);
            
            // Убираем name и description если они были добавены
            delete u[mod].name;
            delete u[mod].description;
            
            // Нормализуем пользователя для корректных значений по умолчанию
            u = normalizeUser(u);
            
            // Сохраняем в базу
            saveUser(id, u);
            
            // Обновляем кеш пользователя
            userCache.set(id, u);
            
            console.log(`[PRESET] ✅ Применен пресет "${presetData.name}" для модуля ${mod}, пользователь ${id}`);
            console.log(`[PRESET] Новые настройки ${mod}:`, JSON.stringify(u[mod], null, 2));
            
            await bot.answerCallbackQuery(q.id, { 
              text: `✅ Применен пресет: ${presetData.name}`,
              show_alert: false 
            });
            
            // Перезагружаем пользователя из кеша для гарантии актуальных данных
            const updatedUser = await ensureUser(id);
            return renderSettings(id, q.message.message_id, mod, updatedUser);
          }
        }
      }
    }

    if (data === "div_mode_menu") return renderDivModeMenu(id, q.message.message_id, u);
    if (data.startsWith("set_div_mode_")) {
        const mode = data.replace("set_div_mode_", "");
        u.div.mode = mode;
        saveUser(id, u);
        bot.answerCallbackQuery(q.id, { text: `✅ Режим: ${mode.toUpperCase()}` });
        return renderSettings(id, q.message.message_id, 'div', u); 
    }

    if (data === "toggle_sp_cvd") {
        u.sp.strictCvd = !u.sp.strictCvd;
        saveUser(id, u);
        bot.answerCallbackQuery(q.id, { text: `CVD фильтр: ${u.sp.strictCvd ? 'ВКЛ' : 'ВЫКЛ'}` });
        return renderSettings(id, q.message.message_id, 'sp', u);
    }

    if (data.startsWith("toggle_mod_")) {
      const k = data.replace("toggle_mod_", "");
      const i = u.modules.indexOf(k);
      const wasActive = i > -1;
      if (wasActive) {
        u.modules.splice(i, 1);
      } else {
        u.modules.push(k);
      }
      saveUser(id, u);
      const moduleName = MODULE_NAMES[k] || k;
      bot.answerCallbackQuery(q.id, { 
        text: `${moduleName}: ${wasActive ? "Выключен" : "Включен"}`,
        show_alert: false 
      });
      return renderModules(id, q.message.message_id, u);
    }

    if (data.startsWith("toggle_ex_")) {
      const k = data.replace("toggle_ex_", "");
      const i = u.exchanges.indexOf(k);
      const wasActive = i > -1;
      if (wasActive) {
        u.exchanges.splice(i, 1);
      } else {
        u.exchanges.push(k);
      }
      saveUser(id, u);
      const exchangeName = k.charAt(0).toUpperCase() + k.slice(1);
      bot.answerCallbackQuery(q.id, { 
        text: `${exchangeName}: ${wasActive ? "Выключена" : "Включена"}`,
        show_alert: false 
      });
      return renderExchanges(id, q.message.message_id, u);
    }

    if (data.startsWith("tf_")) {
      const [, mod, tf] = data.split("_");
      if (["sp","pd","div"].includes(mod) && ["5m","15m","1h","4h"].includes(tf)) {
        u.perModuleTF[mod] = tf;
        saveUser(id, u);
        bot.answerCallbackQuery(q.id, { text: `✅ TF: ${tf}` });
        return renderSettings(id, q.message.message_id, mod, u);
    }
    }

    if (data.startsWith("edit_")) {
      const field = data.replace("edit_", "");
      const fieldNames = {
        "sp.oiPlusPct": "Мин. рост OI (%)",
        "sp.minPricePct": "Мин. изменение цены (%)",
        "sp.maxPricePct": "Макс. изменение цены (%)",
        "sp.minVolX": "Мин. объём (кратность)",
        "pd.oiPct": "Мин. изменение OI (%)",
        "pd.cvdUsdMin": "Мин. CVD ($)",
        "pd.minBodyPct": "Мин. тело свечи (%)",
        "pd.minVolX": "Мин. объём (кратность)",
        "div.rsiPeriod": "RSI Период",
        "div.rsiMinDiff": "RSI Мин. разница",
        "div.rsiOverbought": "RSI Перекупленность",
        "div.rsiOversold": "RSI Перепроданность",
        "div.macdFast": "MACD Быстрый",
        "div.macdSlow": "MACD Медленный",
        "div.macdSignal": "MACD Сигнал",
        "common.minVolumeUsd": "Мин. объём ($)"
      };
      const fieldName = fieldNames[field] || field;
      
      await bot.answerCallbackQuery(q.id, { text: "💬 Введите новое значение" });
      
      // Удаляем текущее сообщение настроек и отправляем запрос
      await bot.deleteMessage(id, q.message.message_id).catch(() => {});
      const promptMsg = await bot.sendMessage(
        id, 
        `💬 *Изменение настройки*\n\n` +
        `Параметр: *${fieldName}*\n\n` +
        `Введите новое значение (число):`,
        { parse_mode: "Markdown" }
      );
      waitingInput.set(id, { field, promptId: promptMsg.message_id });
      return;
    }
  } catch (e) {
    console.error("[BOT] Ошибка callback:", e.message);
  }
});

function renderModules(id, msgId, u) {
  const btn = (k) => {
    const name = MODULE_NAMES[k] || k;
    const on = u.modules.includes(k);
    return { text: `${on ? "✅" : "⚪"} ${name}`, callback_data: `toggle_mod_${k}` };
  };
  const kb = [
    [btn("sp")], 
    [btn("pd")], 
    [btn("div")],
    [{ text: "⬅️ Назад", callback_data: "back_to_settings" }]
  ];
  const activeCount = u.modules.length;
  const activeList = u.modules.map(m => MODULE_NAMES[m] || m).join(", ") || "Нет";
  const text = `🧩 *Модули анализа*\n\n` +
    `Выберите модули для сканирования:\n\n` +
    `📊 *Активных:* ${activeCount}/3\n` +
    `📋 *Выбрано:* ${activeList}\n\n` +
    `━━━━━━━━━━━━━━━━━━━━\n\n` +
    `⚡ *Умный Памп* - обнаружение умных пампов\n` +
    `🚀 *Памп/Дамп* - сильные движения с OI и CVD\n` +
    `📈 *Дивергенция* - разворотные сигналы`;
  
  if (msgId) {
    bot.editMessageText(text, {
      chat_id: id, 
      message_id: msgId, 
      parse_mode: "Markdown",
      reply_markup: { inline_keyboard: kb }
    }).catch(() => {
      bot.sendMessage(id, text, {
        parse_mode: "Markdown",
        reply_markup: { inline_keyboard: kb }
      });
    });
  } else {
    bot.sendMessage(id, text, {
      parse_mode: "Markdown",
      reply_markup: { inline_keyboard: kb }
    });
  }
}

function renderExchanges(id, msgId, u) {
  const btn = (k) => {
    const name = k.charAt(0).toUpperCase() + k.slice(1);
    const on = u.exchanges.includes(k);
    return { text: `${on ? "✅" : "⚪"} ${name}`, callback_data: `toggle_ex_${k}` };
  };
  const kb = [
    [btn("binance")], 
    [btn("bybit")],
    [{ text: "⬅️ Назад", callback_data: "back_to_settings" }]
  ];
  const activeCount = u.exchanges.length;
  const activeList = u.exchanges.map(e => e.charAt(0).toUpperCase() + e.slice(1)).join(", ") || "Нет";
  const text = `💰 *Выбор бирж*\n\n` +
    `Выберите биржи для сканирования:\n\n` +
    `📊 *Активных:* ${activeCount}/2\n` +
    `📋 *Выбрано:* ${activeList}\n\n` +
    `━━━━━━━━━━━━━━━━━━━━\n\n` +
    `💱 *Binance* - крупнейшая криптобиржа\n` +
    `💱 *Bybit* - популярная биржа для фьючерсов`;
  
  if (msgId) {
    bot.editMessageText(text, {
      chat_id: id, 
      message_id: msgId, 
      parse_mode: "Markdown",
      reply_markup: { inline_keyboard: kb }
    }).catch(() => {
      bot.sendMessage(id, text, {
        parse_mode: "Markdown",
        reply_markup: { inline_keyboard: kb }
      });
    });
  } else {
    bot.sendMessage(id, text, {
      parse_mode: "Markdown",
      reply_markup: { inline_keyboard: kb }
    });
  }
}

function renderSettings(id, msgId, mod, u) {
  const modNames = { 
    sp:"⚡ Умный Памп", 
    pd:"🚀 Памп/Дамп", 
    div:"📈 Дивергенция", 
    common:"🔧 Общие параметры" 
  };
  const tfButtons = (modKey) => {
    const cur = u.perModuleTF[modKey];
    const mk = (tf) => ({ text: tf === cur ? `${tf} ✅` : tf, callback_data: `tf_${modKey}_${tf}` });
    return [[mk("5m"), mk("15m"), mk("1h"), mk("4h")]];
  };

  let inline = [];
  if (mod === "sp") {
    const cvdStatus = u.sp.strictCvd ? "✅ Включен" : "⚪ Выключен";
    inline = [
      [{ text: "🎨 Выбрать пресет", callback_data: "presets_sp" }],
      [{ text: `📈 Мин. рост OI: ${u.sp.oiPlusPct}%`, callback_data: "edit_sp.oiPlusPct" }],
      [{ text: `📉 Мин. изменение цены: ${u.sp.minPricePct}%`, callback_data: "edit_sp.minPricePct" }],
      [{ text: `📊 Макс. изменение цены: ${u.sp.maxPricePct}%`, callback_data: "edit_sp.maxPricePct" }],
      [{ text: `💹 Мин. объём: ${u.sp.minVolX}x`, callback_data: "edit_sp.minVolX" }],
      [{ text: `💎 Фильтр CVD: ${cvdStatus}`, callback_data: "toggle_sp_cvd" }],
      [{ text: `⏱️ Таймфрейм: ${u.perModuleTF.sp}`, callback_data: "noop" }],
      ...tfButtons("sp"),
      [{ text: "⬅️ Назад", callback_data: "back_to_settings" }]
    ];
  } else if (mod === "pd") {
    inline = [
      [{ text: "🎨 Выбрать пресет", callback_data: "presets_pd" }],
      [{ text: `📈 Мин. изменение OI: ${u.pd.oiPct}%`, callback_data: "edit_pd.oiPct" }],
      [{ text: `💰 Мин. CVD: ${(u.pd.cvdUsdMin / 1000).toFixed(0)}K$`, callback_data: "edit_pd.cvdUsdMin" }],
      [{ text: `🕯️ Мин. тело свечи: ${u.pd.minBodyPct}%`, callback_data: "edit_pd.minBodyPct" }],
      [{ text: `💹 Мин. объём: ${u.pd.minVolX}x`, callback_data: "edit_pd.minVolX" }],
      [{ text: `⏱️ Таймфрейм: ${u.perModuleTF.pd}`, callback_data: "noop" }],
      ...tfButtons("pd"),
      [{ text: "⬅️ Назад", callback_data: "back_to_settings" }]
    ];
  } else if (mod === "div") {
    const currentMode = String(u.div.mode || "soft").toLowerCase() === "strict";
    inline = [
      [{ text: "🎨 Выбрать пресет", callback_data: "presets_div" }],
      [{ text: `🎯 Режим: ${currentMode ? "🧩 Строгий (MACD)" : "🪶 Мягкий (RSI)"}`, callback_data: "div_mode_menu" }], 
      [{ text: `📊 RSI Период: ${u.div.rsiPeriod}`, callback_data: "edit_div.rsiPeriod" }],
      [{ text: `📈 RSI Мин. разница: ${u.div.rsiMinDiff}`, callback_data: "edit_div.rsiMinDiff" }],
      [{ text: `🔴 RSI Перекупленность: ${u.div.rsiOverbought}`, callback_data: "edit_div.rsiOverbought" }],
      [{ text: `🟢 RSI Перепроданность: ${u.div.rsiOversold}`, callback_data: "edit_div.rsiOversold" }],
      [{ text: `🔹 MACD Быстрый: ${u.div.macdFast}`, callback_data: "edit_div.macdFast" }],
      [{ text: `🔹 MACD Медленный: ${u.div.macdSlow}`, callback_data: "edit_div.macdSlow" }],
      [{ text: `🔹 MACD Сигнал: ${u.div.macdSignal}`, callback_data: "edit_div.macdSignal" }],
      [{ text: `⏱️ Таймфрейм: ${u.perModuleTF.div}`, callback_data: "noop" }],
      ...tfButtons("div"),
      [{ text: "⬅️ Назад", callback_data: "back_to_settings" }]
    ];
  } else if (mod === "common") {
    inline = [
      [{ text: `💰 Мин. объём: ${(u.minVolumeUsd / 1_000_000).toFixed(1)}M$`, callback_data: "edit_common.minVolumeUsd" }],
      [{ text: "⬅️ Назад", callback_data: "back_to_settings" }]
    ];
  } else {
    inline.push([{ text: "⬅️ Назад", callback_data: "back_to_settings" }]);
  }

  const descriptions = {
    sp: `⚡ *Умный Памп*\n\n` +
        `Обнаруживает умные пампы с фильтрацией по OI, цене и объему.\n\n` +
        `━━━━━━━━━━━━━━━━━━━━\n\n` +
        `*Текущие настройки:*`,
    pd: `🚀 *Памп/Дамп*\n\n` +
        `Находит сильные движения с подтверждением OI и CVD.\n\n` +
        `━━━━━━━━━━━━━━━━━━━━\n\n` +
        `*Текущие настройки:*`,
    div: `📈 *Дивергенция*\n\n` +
         `Ищет разворотные сигналы на основе RSI/MACD дивергенций.\n\n` +
         `━━━━━━━━━━━━━━━━━━━━\n\n` +
         `*Текущие настройки:*`,
    common: `🔧 *Общие параметры*\n\n` +
            `Базовые настройки для всех модулей.\n\n` +
            `━━━━━━━━━━━━━━━━━━━━\n\n` +
            `*Текущие настройки:*`
  };
  
  const text = descriptions[mod] || `${modNames[mod]}\n\n*Текущие настройки:*`;
  
  if (msgId) {
    // Редактируем существующее сообщение
    bot.editMessageText(text, {
      chat_id: id, 
      message_id: msgId,
      parse_mode: "Markdown",
      reply_markup: { inline_keyboard: inline }
    }).catch(() => {
      // Если не удалось отредактировать, отправляем новое
      bot.sendMessage(id, text, {
        parse_mode: "Markdown",
        reply_markup: { inline_keyboard: inline }
      });
    });
  } else {
    // Отправляем новое сообщение
    bot.sendMessage(id, text, {
      parse_mode: "Markdown",
      reply_markup: { inline_keyboard: inline }
    });
  }
}

// ===== ПРЕСЕТЫ =====
function renderPresets(id, msgId, mod, u) {
  const modNames = { 
    sp: "⚡ Умный Памп", 
    pd: "🚀 Памп/Дамп", 
    div: "📈 Дивергенция"
  };
  
  const presets = PRESETS[mod];
  if (!presets) {
    return renderSettings(id, msgId, mod, u);
  }
  
  const kb = [
    [
      { 
        text: `${presets.noisy.name}`, 
        callback_data: `apply_preset_${mod}_noisy` 
      }
    ],
    [
      { 
        text: `${presets.balanced.name}`, 
        callback_data: `apply_preset_${mod}_balanced` 
      }
    ],
    [
      { 
        text: `${presets.strict.name}`, 
        callback_data: `apply_preset_${mod}_strict` 
      }
    ],
    [{ text: "⬅️ Назад", callback_data: mod }]
  ];
  
  const text = `🎨 *Пресеты для ${modNames[mod]}*\n\n` +
    `Выберите пресет для автоматической настройки модуля:\n\n` +
    `━━━━━━━━━━━━━━━━━━━━\n\n` +
    `${presets.noisy.name}\n` +
    `${presets.noisy.description}\n\n` +
    `${presets.balanced.name}\n` +
    `${presets.balanced.description}\n\n` +
    `${presets.strict.name}\n` +
    `${presets.strict.description}\n\n` +
    `━━━━━━━━━━━━━━━━━━━━\n\n` +
    `💡 *Примечание:* После применения пресета вы можете вручную изменить любые параметры.`;
  
  if (msgId) {
    bot.editMessageText(text, {
      chat_id: id, 
      message_id: msgId,
      parse_mode: "Markdown",
      reply_markup: { inline_keyboard: kb }
    }).catch(() => {
      bot.sendMessage(id, text, {
        parse_mode: "Markdown",
        reply_markup: { inline_keyboard: kb }
      });
    });
  } else {
    bot.sendMessage(id, text, {
      parse_mode: "Markdown",
      reply_markup: { inline_keyboard: kb }
    });
  }
}

// ===== ПОДПИСКИ НА СИМВОЛЫ =====
const symbolCache = new Map();
const CACHE_SYMBOLS_TTL_MS = 30 * 60 * 1000;

async function getCachedActiveSymbols(ex, minVolumeUsd) {
  const cache = symbolCache.get(ex);
  if (cache && (Date.now() - cache.ts < CACHE_SYMBOLS_TTL_MS)) return cache.symbols;
  const api = ex === "binance" ? binanceApi : bybitApi;
  try {
    const syms = await api.getActiveSymbols(minVolumeUsd);
    symbolCache.set(ex, { symbols: syms, ts: Date.now() });
    return syms;
  } catch (e) {
    console.warn(`[CACHE] ${ex.toUpperCase()} ошибка получения символов: ${e.message}`);
    return cache?.symbols || [];
  }
}

async function subscribeUserUniverse(chatId, u) {
  const tfs = new Set(u.modules.map(m => u.perModuleTF[m]));
  const tfList = [...tfs];
  
  console.log(`[SUB] Подписка для пользователя ${chatId}: ${u.exchanges.join(", ")}`);
  
  for (const ex of u.exchanges) {
    const symsAll = await getCachedActiveSymbols(ex, u.minVolumeUsd || 5_000_000);
    if (!symsAll || symsAll.length === 0) {
      console.warn(`[SUB] ${ex.toUpperCase()} символы не найдены`);
      continue;
    }
    
    // ОГРАНИЧЕНИЕ: максимум 80 символов на биржу для безопасной поддержки множественных пользователей
    // WebSocket соединения переиспользуются между пользователями, поэтому можно увеличить лимит
    // 80 символов × 2 таймфрейма = 160 подписок на пользователя (безопасно для Binance/Bybit)
    const symbolsToSubscribe = symsAll.slice(0, 80);
    
    console.log(`[SUB] ${ex.toUpperCase()} подписка на ${symbolsToSubscribe.length} символов (из ${symsAll.length}), TF: ${tfList.join(", ")}`);
    
    const api = ex === "binance" ? binanceApi : bybitApi; 
    const indicatorsModule = await import("./modules/indicators.js"); 
    
    await ensureDbConnection(); 

    for (const sym of symbolsToSubscribe) {
      for (const tf of tfList) {
        const key = `${ex}:${sym}:${tf}`.toUpperCase();

        const history = await loadKlineHistory(key);

        if (history && history.length > 0) {
            indicatorsModule.klineHistory.set(key, history);
        } else {
            try {
              const klines = await api.getKlines(sym, tf, 100); // Уменьшено до 100 свечей
              if (klines && klines.length > 0) {
                  const normKlines = klines.map(k => [Number(k[0]), Number(k[1]), Number(k[2]), Number(k[3]), Number(k[4]), Number(k[5]), true]);
                  indicatorsModule.klineHistory.set(key, normKlines);
                  await saveKlineHistory(key, normKlines);
              }
            } catch (e) {
               console.warn(`[HIST] Ошибка загрузки истории ${sym}:${tf}: ${e.message}`);
            }
        }
        
        // Минимальная задержка - WebSocket менеджер сам управляет батчами и задержками
        // Подписки добавляются в очередь и обрабатываются батчами для эффективности
        manageSubscription(ex, "kline", sym, tf, chatId, true);
        
        // Небольшая задержка только для предотвращения перегрузки очереди
        // (каждые 10 подписок делаем паузу)
        if ((symbolsToSubscribe.indexOf(sym) + 1) % 10 === 0) {
          await new Promise(r => setTimeout(r, 50));
        }
      }
    }
  }
}

// ===== ОБРАБОТКА НЕОБРАБОТАННЫХ ОШИБОК =====
process.on('unhandledRejection', (reason, promise) => {
  console.error('[UNHANDLED REJECTION]', reason);
  // Не завершаем процесс, просто логируем
});

process.on('uncaughtException', (error) => {
  console.error('[UNCAUGHT EXCEPTION]', error);
  // Не завершаем процесс для критических ошибок, просто логируем
  // Критические ошибки будут обработаны в соответствующих модулях
});

// ===== ЗАПУСК ДВИЖКА =====
console.log("[WS] Запуск WebSocket соединений...");
startWsConnections(proxyAgent); // Передаем proxyAgent для использования в WebSocket
console.log("[CACHE] Запуск обновления кеша...");
startCacheUpdater();

// ===== КОРРЕКТНОЕ ЗАВЕРШЕНИЕ =====
process.on("SIGINT", async () => {
  console.log("\n[SHUTDOWN] Остановка бота...");
  try {
    if (renewTimer) clearInterval(renewTimer);
    if (retryTimer) clearInterval(retryTimer);
    await releaseLock(LOCK_ID, OWNER_ID);
    await stopPollingSafely();
    await closeDbConnection();
    server?.close?.();
    console.log("[SHUTDOWN] ✅ Бот остановлен");
  } catch (e) {
    console.error("[SHUTDOWN] Ошибка:", e.message);
  }
  process.exit(0);
});

process.on("SIGTERM", async () => {
  console.log("\n[SHUTDOWN] Остановка бота...");
  try {
    if (renewTimer) clearInterval(renewTimer);
    if (retryTimer) clearInterval(retryTimer);
    await releaseLock(LOCK_ID, OWNER_ID);
    await stopPollingSafely();
    await closeDbConnection();
    server?.close?.();
    console.log("[SHUTDOWN] ✅ Бот остановлен");
  } catch (e) {
    console.error("[SHUTDOWN] Ошибка:", e.message);
  }
  process.exit(0);
});

console.log("✅ Бот готов к работе!");
