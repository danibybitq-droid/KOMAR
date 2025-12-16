// wsManager.js — ПОЛНОСТЬЮ ПЕРЕРАБОТАННАЯ ВЕРСИЯ ДЛЯ 10+ ПОЛЬЗОВАТЕЛЕЙ
import WebSocket from "ws";
import { getNextProxyAgent, markProxyAsFailed, markProxyAsWorking } from "./proxyRotator.js";

const BINANCE_WSS = "wss://fstream.binance.com/ws";
const BYBIT_WSS   = "wss://stream.bybit.com/v5/public/linear";

// ===== ОПТИМИЗИРОВАННЫЕ НАСТРОЙКИ ДЛЯ 10+ ПОЛЬЗОВАТЕЛЕЙ =====
const SUB_BATCH_SIZE = 5; // Binance максимум 5 подписок в одном запросе
const SUB_BATCH_DELAY_MS = 250; // 250мс между батчами (безопасно для множественных пользователей)
const BINANCE_RATE_LIMIT_DELAY = 2000; // Пауза после каждых 10 батчей
const BYBIT_BATCH_SIZE = 10; // Bybit позволяет больше подписок
const BYBIT_BATCH_DELAY_MS = 200; // Bybit быстрее обрабатывает подписки

// Максимальное количество символов на одно WebSocket соединение (для стабильности)
const MAX_SYMBOLS_PER_CONNECTION = 200; // Binance рекомендует не более 200 подписок на соединение

// ===== ГЛОБАЛЬНОЕ ХРАНИЛИЩЕ ПОДПИСОК =====
// Структура: "exchange:stream:symbol:tf" -> { users: Set<chatId>, count: number }
export const subscriptions = new Map();

// ===== УПРАВЛЕНИЕ WEBSOCKET СОЕДИНЕНИЯМИ =====
// Структура: exchange -> tf -> holder
const sockets = { binance: new Map(), bybit: new Map() };

// Очереди подписок для Binance (по таймфреймам) - для батчинга
const binanceSubscriptionQueue = new Map();

// Счетчики для управления переподключениями и прокси
const reconnectCounters = new Map();
const proxyFailureCounters = new Map();
const MAX_PROXY_FAILURES = 3;
const RECONNECT_BASE_DELAY = 3000;
const MAX_RECONNECT_DELAY = 30000;

// Периодический сброс счетчиков неудач прокси (каждые 10 минут)
setInterval(() => {
  const now = Date.now();
  for (const [key, failData] of proxyFailureCounters.entries()) {
    if (failData.lastFailureTime && (now - failData.lastFailureTime > 10 * 60 * 1000)) {
      proxyFailureCounters.delete(key);
      console.log(`[WS] 🔄 Сброшен счетчик неудач прокси для ${key}`);
    }
  }
}, 5 * 60 * 1000);

// ===== УТИЛИТЫ =====
export function tfToMinutes(tf) {
  const s = String(tf).toLowerCase();
  if (s.includes("15")) return 15;
  if (s.includes("5")) return 5;
  if (s.includes("1h") || s === "60") return 60;
  if (s.includes("4h") || s === "240") return 240;
  return 5;
}

function tfToBinance(tf) { 
  const m = tfToMinutes(tf); 
  return m === 60 ? "1h" : m === 240 ? "4h" : `${m}m`; 
}

function tfToBybit(tf) { 
  const m = tfToMinutes(tf); 
  return m.toString(); 
}

function keyFor(ex, stream, sym, tf) {
  return `${ex}:${String(stream).toUpperCase()}:${sym.toUpperCase()}:${tf.toLowerCase()}`;
}

// ===== УПРАВЛЕНИЕ СОЕДИНЕНИЯМИ =====
function ensureSocketHolder(ex, tf) {
  const map = sockets[ex];
  if (!map.has(tf)) {
    map.set(tf, { 
      ws: null, 
      topics: new Set(), // Символы, на которые нужно подписаться
      subscribedTopics: new Set(), // Топики, на которые уже подписаны
      lastMsgTs: 0, 
      pingTimer: null, 
      ready: false,
      reconnectAttempts: 0,
      lastReconnectTime: 0,
      isConnecting: false,
      connectionTimeout: null,
      subscriptionInProgress: false // Флаг для предотвращения параллельных подписок
    });
    reconnectCounters.set(`${ex}:${tf}`, 0);
  }
  return map.get(tf);
}

export function startWsConnections(proxyAgentParam = null) {
  const agent = proxyAgentParam || getNextProxyAgent();
  
  if (agent) {
    console.log(`[WS] ✅ WebSocket менеджер инициализирован (с ротацией прокси)`);
  } else {
    console.log(`[WS] ⚠️ WebSocket менеджер инициализирован (без прокси)`);
  }
  
  global.wsProxyAgent = agent;
}

function getProxyAgent() {
  return getNextProxyAgent();
}

// ===== БЕЗОПАСНОЕ ЗАКРЫТИЕ СОЕДИНЕНИЯ =====
function safeClose(holder) {
  if (!holder) return;
  
  try { 
    if (holder.pingTimer) {
      clearInterval(holder.pingTimer);
      holder.pingTimer = null;
    }
    if (holder.connectionTimeout) {
      clearTimeout(holder.connectionTimeout);
      holder.connectionTimeout = null;
    }
  } catch (e) {
    // Игнорируем ошибки
  }
  
  try { 
    if (holder.ws) {
      const ws = holder.ws;
      
      const errorHandler = (err) => {
        if (err.code !== 'ECONNRESET' && err.code !== 'EPIPE') {
          // Логируем только нестандартные ошибки
        }
      };
      ws.on('error', errorHandler);
      
      try {
        ws.removeAllListeners('open');
        ws.removeAllListeners('message');
        ws.removeAllListeners('close');
        ws.removeAllListeners('ping');
        ws.removeAllListeners('pong');
      } catch (e) {
        // Игнорируем
      }
      
      const state = ws.readyState;
      if (state === WebSocket.OPEN) {
        try {
          ws.close(1000, 'Normal closure');
        } catch (closeErr) {
          try {
            ws.terminate();
          } catch (termErr) {
            // Игнорируем
          }
        }
      } else if (state === WebSocket.CONNECTING) {
        try {
          ws.terminate();
        } catch (termErr) {
          // Игнорируем
        }
      }
      
      setTimeout(() => {
        try {
          ws.removeListener('error', errorHandler);
        } catch {}
      }, 100);
      
      holder.ws = null;
    }
  } catch (e) {
    // Игнорируем все ошибки при закрытии
  }
  
  holder.ready = false;
  holder.isConnecting = false;
  holder.subscriptionInProgress = false;
}

// ===== BINANCE WEBSOCKET =====
function openBinance(tf) {
  const holder = ensureSocketHolder("binance", tf);
  const key = `binance:${tf}`;
  
  if (holder.isConnecting) {
    return holder;
  }
  
  if (holder.ws) {
    const state = holder.ws.readyState;
    if (state === WebSocket.OPEN) {
      return holder;
    }
    if (state === WebSocket.CLOSING) {
      setTimeout(() => {
        if (!holder.ws || holder.ws.readyState !== WebSocket.OPEN) {
          openBinance(tf);
        }
      }, 1000);
      return holder;
    }
  }
  
  const now = Date.now();
  const lastReconnect = holder.lastReconnectTime || 0;
  
  if (now - lastReconnect < RECONNECT_BASE_DELAY && holder.reconnectAttempts > 2) {
    setTimeout(() => {
      if (!holder.ws || holder.ws.readyState !== WebSocket.OPEN) {
        openBinance(tf);
      }
    }, 5000);
    return holder;
  }
  
  holder.lastReconnectTime = now;
  holder.reconnectAttempts++;
  holder.isConnecting = true;
  
  safeClose(holder);
  
  const binTf = tfToBinance(tf);
  const proxyFailKey = `binance:${tf}`;
  const proxyFailData = proxyFailureCounters.get(proxyFailKey);
  const proxyFailCount = proxyFailData?.count || 0;
  const useProxy = proxyFailCount < MAX_PROXY_FAILURES;
  const agent = useProxy ? (global.wsProxyAgent || getProxyAgent()) : null;
  
  if (useProxy && agent) {
    console.log(`[WS] 🔌 Открываем Binance ${binTf} с прокси...`);
  } else {
    console.log(`[WS] 🔌 Открываем Binance ${binTf} без прокси...`);
  }
  
  try {
    const ws = new WebSocket(BINANCE_WSS, { 
      agent: agent || undefined,
      handshakeTimeout: 30000
    });
    
    holder.ws = ws;
    holder.ready = false;
    
    ws.on('error', (err) => {
      if (err.code !== 'ECONNRESET' && err.code !== 'EPIPE') {
        // Логируем только нестандартные ошибки
      }
    });
    
    const connectionTimeout = setTimeout(() => {
      if (ws && (ws.readyState === WebSocket.CONNECTING || ws.readyState === WebSocket.OPEN)) {
        console.warn(`[WS] ⏱️ Binance ${tf} таймаут подключения`);
        
        if (useProxy && agent) {
          const currentFailData = proxyFailureCounters.get(proxyFailKey) || { count: 0 };
          proxyFailureCounters.set(proxyFailKey, { 
            count: currentFailData.count + 1, 
            lastFailureTime: Date.now() 
          });
          markProxyAsFailed(agent);
        }
        
        try {
          if (ws.readyState === WebSocket.CONNECTING) {
            ws.terminate();
          } else if (ws.readyState === WebSocket.OPEN) {
            ws.close(1000, 'Connection timeout');
          }
        } catch (err) {
          // Игнорируем
        }
      }
    }, 30000);
    
    holder.connectionTimeout = connectionTimeout;
    
    ws.on("open", () => {
      clearTimeout(connectionTimeout);
      holder.ready = true;
      holder.lastMsgTs = Date.now();
      holder.reconnectAttempts = 0;
      holder.isConnecting = false;
      
      if (useProxy && agent) {
        proxyFailureCounters.delete(proxyFailKey);
        markProxyAsWorking(agent);
      }
      
      const proxyStatus = useProxy && agent ? "с прокси" : "без прокси";
      console.log(`[WS] ✅ Binance ${binTf} подключен (${proxyStatus})`);
      
      // Подписываемся на все накопленные топики после подключения
      subscribeBinance(holder, binTf).catch(err => {
        console.warn(`[WS] ⚠️ Ошибка подписки Binance ${binTf}:`, err.message);
      });
    });

    ws.on("message", raw => {
      holder.lastMsgTs = Date.now();
      try {
        const d = JSON.parse(raw.toString());
        const k = d?.k;
        if (d.e === "kline" && k) { 
          const isClosed = k.x === true; 
          const kline = [Number(k.t), Number(k.o), Number(k.h), Number(k.l), Number(k.c), Number(k.v), isClosed]; 
          import("./scannerEngine.js")
            .then(m => m.handleKlineUpdate?.("binance", k.s, binTf, kline))
            .catch(()=>{});
        }
      } catch (e) {
        // Игнорируем ошибки парсинга
      }
    });

    ws.on("error", e => {
      clearTimeout(connectionTimeout);
      holder.isConnecting = false;
      if (!e.message?.includes('closed') && !e.message?.includes('terminated')) {
        console.warn(`[WS] ⚠️ Binance ${tf} ошибка:`, e.message);
      }
    });
    
    ws.on("close", (code, reason) => {
      clearTimeout(connectionTimeout);
      holder.isConnecting = false;
      holder.ready = false;
      holder.subscribedTopics.clear(); // Очищаем подписки при закрытии
      console.warn(`[WS] 🔴 Binance ${tf} закрыт (code: ${code})`);
      
      if (useProxy && agent && (code === 1006 || code === 1000)) {
        const currentFailData = proxyFailureCounters.get(proxyFailKey) || { count: 0 };
        proxyFailureCounters.set(proxyFailKey, { 
          count: currentFailData.count + 1, 
          lastFailureTime: Date.now() 
        });
        markProxyAsFailed(agent);
        if (currentFailData.count + 1 >= MAX_PROXY_FAILURES) {
          console.warn(`[WS] ⚠️ Binance ${tf}: переключение на работу без прокси`);
        }
      }
      
      const currentCount = reconnectCounters.get(key) || 0;
      reconnectCounters.set(key, currentCount + 1);
      
      let reconnectDelay = Math.min(RECONNECT_BASE_DELAY * (currentCount + 1), MAX_RECONNECT_DELAY);
      
      if (code === 1006) {
        reconnectDelay = 10000;
      } else if (code === 1008) {
        reconnectDelay = 15000;
      }
      
      console.log(`[WS] 🔄 Переподключение Binance ${tf} через ${reconnectDelay/1000}с...`);
      
      setTimeout(() => {
        try {
          if (!holder.ws || holder.ws.readyState !== WebSocket.OPEN) {
            openBinance(tf);
          }
        } catch (e) {
          console.error(`[WS] ❌ Ошибка переподключения Binance ${tf}:`, e.message);
        }
      }, reconnectDelay);
    });

    holder.pingTimer = setInterval(() => {
      if (holder.ws && holder.ws.readyState === WebSocket.OPEN) {
        const idle = Date.now() - holder.lastMsgTs;
        if (idle > 60000) {
          try {
            holder.ws.ping();
          } catch {}
        }
      }
    }, 30000);

  } catch (e) {
    holder.isConnecting = false;
    console.error(`[WS] ❌ Ошибка создания Binance WebSocket ${tf}:`, e.message);
    
    if (useProxy && agent && (
      e.message?.includes('proxy') || 
      e.message?.includes('ECONNREFUSED') ||
      e.message?.includes('ETIMEDOUT') ||
      e.code === 'ECONNREFUSED' ||
      e.code === 'ETIMEDOUT'
    )) {
      const currentFailData = proxyFailureCounters.get(proxyFailKey) || { count: 0 };
      proxyFailureCounters.set(proxyFailKey, { 
        count: currentFailData.count + 1, 
        lastFailureTime: Date.now() 
      });
      markProxyAsFailed(agent);
      
      setTimeout(() => {
        if (!holder.ws || holder.ws.readyState !== WebSocket.OPEN) {
          openBinance(tf);
        }
      }, 3000);
      return holder;
    }
    
    setTimeout(() => {
      if (!holder.ws || holder.ws.readyState !== WebSocket.OPEN) {
        openBinance(tf);
      }
    }, 5000);
  }
  
  return holder;
}

// ===== ПОДПИСКА НА BINANCE =====
async function subscribeBinance(holder, binTf) {
  if (holder.subscriptionInProgress) {
    return; // Уже идет подписка
  }
  
  const allSymbols = [...holder.topics];
  if (allSymbols.length === 0) return;
  
  // Фильтруем уже подписанные символы
  const newSymbols = allSymbols.filter(sym => {
    const topic = `${sym.toLowerCase()}@kline_${binTf}`;
    return !holder.subscribedTopics.has(topic);
  });
  
  if (newSymbols.length === 0) {
    return; // Все уже подписаны
  }
  
  holder.subscriptionInProgress = true;
  
  try {
    await new Promise(r => setTimeout(r, 200));
    
    const chunks = [];
    for (let i = 0; i < newSymbols.length; i += SUB_BATCH_SIZE) {
      chunks.push(newSymbols.slice(i, i + SUB_BATCH_SIZE));
    }
    
    console.log(`[WS] 📡 Binance ${binTf}: подписка на ${newSymbols.length} символов (${chunks.length} батчей)`);
    
    for (let i = 0; i < chunks.length; i++) {
      const chunk = chunks[i];
      const topics = chunk.map(sym => `${sym.toLowerCase()}@kline_${binTf}`);
      const msg = { method: "SUBSCRIBE", params: topics, id: Date.now() };
      
      try { 
        if (holder.ws && holder.ws.readyState === WebSocket.OPEN) {
          holder.ws.send(JSON.stringify(msg));
          // Отмечаем топики как подписанные
          topics.forEach(topic => holder.subscribedTopics.add(topic));
        } else {
          console.warn(`[WS] ⚠️ Binance ${binTf} не готов для подписки`);
          break;
        }
        
        await new Promise(r => setTimeout(r, SUB_BATCH_DELAY_MS));
        
        if ((i + 1) % 10 === 0) {
          console.log(`[WS] ⏸️ Binance ${binTf}: пауза после ${i + 1} батчей...`);
          await new Promise(r => setTimeout(r, BINANCE_RATE_LIMIT_DELAY));
        }
      } catch (e) {
        console.warn(`[WS] ⚠️ Ошибка подписки Binance ${binTf}:`, e.message);
        await new Promise(r => setTimeout(r, SUB_BATCH_DELAY_MS * 2));
      }
    }
    
    console.log(`[WS] ✅ Binance ${binTf}: подписки завершены (${newSymbols.length} символов)`);
  } finally {
    holder.subscriptionInProgress = false;
  }
}

// ===== BYBIT WEBSOCKET =====
function openBybit(tf) {
  const holder = ensureSocketHolder("bybit", tf);
  const key = `bybit:${tf}`;
  
  if (holder.isConnecting) {
    return holder;
  }
  
  if (holder.ws) {
    const state = holder.ws.readyState;
    if (state === WebSocket.OPEN) {
      return holder;
    }
    if (state === WebSocket.CLOSING) {
      setTimeout(() => {
        if (!holder.ws || holder.ws.readyState !== WebSocket.OPEN) {
          openBybit(tf);
        }
      }, 1000);
      return holder;
    }
  }
  
  const now = Date.now();
  const lastReconnect = holder.lastReconnectTime || 0;
  
  if (now - lastReconnect < RECONNECT_BASE_DELAY && holder.reconnectAttempts > 2) {
    setTimeout(() => {
      if (!holder.ws || holder.ws.readyState !== WebSocket.OPEN) {
        openBybit(tf);
      }
    }, 5000);
    return holder;
  }
  
  holder.lastReconnectTime = now;
  holder.reconnectAttempts++;
  holder.isConnecting = true;
  
  safeClose(holder);
  
  const bybitTf = tfToBybit(tf);
  const proxyFailKey = `bybit:${tf}`;
  const proxyFailData = proxyFailureCounters.get(proxyFailKey);
  const proxyFailCount = proxyFailData?.count || 0;
  const useProxy = proxyFailCount < MAX_PROXY_FAILURES;
  const agent = useProxy ? (global.wsProxyAgent || getProxyAgent()) : null;
  
  if (useProxy && agent) {
    console.log(`[WS] 🔌 Открываем Bybit ${tf} с прокси...`);
  } else {
    console.log(`[WS] 🔌 Открываем Bybit ${tf} без прокси...`);
  }
  
  try {
    const ws = new WebSocket(BYBIT_WSS, { 
      agent: agent || undefined,
      handshakeTimeout: 30000
    });
    
    holder.ws = ws;
    holder.ready = false;
    
    ws.on('error', (err) => {
      if (err.code !== 'ECONNRESET' && err.code !== 'EPIPE') {
        // Логируем только нестандартные ошибки
      }
    });
    
    const connectionTimeout = setTimeout(() => {
      if (ws && (ws.readyState === WebSocket.CONNECTING || ws.readyState === WebSocket.OPEN)) {
        console.warn(`[WS] ⏱️ Bybit ${tf} таймаут подключения`);
        
        if (useProxy && agent) {
          const currentFailData = proxyFailureCounters.get(proxyFailKey) || { count: 0 };
          proxyFailureCounters.set(proxyFailKey, { 
            count: currentFailData.count + 1, 
            lastFailureTime: Date.now() 
          });
          markProxyAsFailed(agent);
        }
        
        try {
          if (ws.readyState === WebSocket.CONNECTING) {
            ws.terminate();
          } else if (ws.readyState === WebSocket.OPEN) {
            ws.close(1000, 'Connection timeout');
          }
        } catch (err) {
          // Игнорируем
        }
      }
    }, 30000);
    
    holder.connectionTimeout = connectionTimeout;
    
    ws.on("open", () => {
      clearTimeout(connectionTimeout);
      holder.ready = true;
      holder.lastMsgTs = Date.now();
      holder.reconnectAttempts = 0;
      holder.isConnecting = false;
      
      if (useProxy && agent) {
        proxyFailureCounters.delete(proxyFailKey);
        markProxyAsWorking(agent);
      }
      
      const proxyStatus = useProxy && agent ? "с прокси" : "без прокси";
      console.log(`[WS] ✅ Bybit ${tf} подключен (${proxyStatus})`);
      
      subscribeBybit(holder, bybitTf).catch(err => {
        console.warn(`[WS] ⚠️ Ошибка подписки Bybit ${tf}:`, err.message);
      });
    });

    ws.on("message", raw => {
      holder.lastMsgTs = Date.now();
      try {
        const msg = JSON.parse(raw.toString());
        if (!msg?.topic?.startsWith("kline.")) return;
        const parts = msg.topic.split(".");
        const tfNum = parts[1];
        const symbol = parts[2];
        for (const it of msg.data || []) {
          const isClosed = it.confirm === true;
          const kline = [Number(it.start), Number(it.open), Number(it.high), Number(it.low), Number(it.close), Number(it.volume), isClosed];
          import("./scannerEngine.js")
            .then(m => m.handleKlineUpdate?.("bybit", symbol, tfNum, kline))
            .catch(()=>{});
        }
      } catch {}
    });

    ws.on("error", e => {
      clearTimeout(connectionTimeout);
      holder.isConnecting = false;
      if (!e.message?.includes('closed') && !e.message?.includes('terminated')) {
        console.warn(`[WS] ⚠️ Bybit ${tf} ошибка:`, e.message);
      }
    });
    
    ws.on("close", (code, reason) => {
      clearTimeout(connectionTimeout);
      holder.isConnecting = false;
      holder.ready = false;
      holder.subscribedTopics.clear(); // Очищаем подписки при закрытии
      console.warn(`[WS] 🔴 Bybit ${tf} закрыт (code: ${code})`);
      
      if (useProxy && agent && (code === 1006 || code === 1000)) {
        const currentFailData = proxyFailureCounters.get(proxyFailKey) || { count: 0 };
        proxyFailureCounters.set(proxyFailKey, { 
          count: currentFailData.count + 1, 
          lastFailureTime: Date.now() 
        });
        markProxyAsFailed(agent);
        if (currentFailData.count + 1 >= MAX_PROXY_FAILURES) {
          console.warn(`[WS] ⚠️ Bybit ${tf}: переключение на работу без прокси`);
        }
      }
      
      const currentCount = reconnectCounters.get(key) || 0;
      reconnectCounters.set(key, currentCount + 1);
      
      let reconnectDelay = Math.min(RECONNECT_BASE_DELAY * (currentCount + 1), MAX_RECONNECT_DELAY);
      
      if (code === 1006) {
        reconnectDelay = 10000;
      }
      
      console.log(`[WS] 🔄 Переподключение Bybit ${tf} через ${reconnectDelay/1000}с...`);
      
      setTimeout(() => {
        try {
          if (!holder.ws || holder.ws.readyState !== WebSocket.OPEN) {
            openBybit(tf);
          }
        } catch (e) {
          console.error(`[WS] ❌ Ошибка переподключения Bybit ${tf}:`, e.message);
        }
      }, reconnectDelay);
    });

    holder.pingTimer = setInterval(() => {
      if (holder.ws && holder.ws.readyState === WebSocket.OPEN) {
        const idle = Date.now() - holder.lastMsgTs;
        if (idle > 60000) {
          try {
            holder.ws.ping();
          } catch {}
        }
      }
    }, 30000);

  } catch (e) {
    holder.isConnecting = false;
    console.error(`[WS] ❌ Ошибка создания Bybit WebSocket ${tf}:`, e.message);
    
    if (useProxy && agent && (
      e.message?.includes('proxy') || 
      e.message?.includes('ECONNREFUSED') ||
      e.message?.includes('ETIMEDOUT') ||
      e.code === 'ECONNREFUSED' ||
      e.code === 'ETIMEDOUT'
    )) {
      const currentFailData = proxyFailureCounters.get(proxyFailKey) || { count: 0 };
      proxyFailureCounters.set(proxyFailKey, { 
        count: currentFailData.count + 1, 
        lastFailureTime: Date.now() 
      });
      markProxyAsFailed(agent);
      
      setTimeout(() => {
        if (!holder.ws || holder.ws.readyState !== WebSocket.OPEN) {
          openBybit(tf);
        }
      }, 3000);
      return holder;
    }
    
    setTimeout(() => {
      if (!holder.ws || holder.ws.readyState !== WebSocket.OPEN) {
        openBybit(tf);
      }
    }, 5000);
  }
  
  return holder;
}

// ===== ПОДПИСКА НА BYBIT =====
async function subscribeBybit(holder, tf) {
  if (holder.subscriptionInProgress) {
    return; // Уже идет подписка
  }
  
  const allSymbols = [...holder.topics];
  if (allSymbols.length === 0) return;
  
  // Фильтруем уже подписанные символы
  const newSymbols = allSymbols.filter(sym => {
    const topic = `kline.${tf}.${sym.toUpperCase()}`;
    return !holder.subscribedTopics.has(topic);
  });
  
  if (newSymbols.length === 0) {
    return;
  }
  
  holder.subscriptionInProgress = true;
  
  try {
    await new Promise(r => setTimeout(r, 200));
    
    const chunks = [];
    for (let i = 0; i < newSymbols.length; i += BYBIT_BATCH_SIZE)
      chunks.push(newSymbols.slice(i, i + BYBIT_BATCH_SIZE));
    
    console.log(`[WS] 📡 Bybit ${tf}: подписка на ${newSymbols.length} символов (${chunks.length} батчей)`);
    
    for (let i = 0; i < chunks.length; i++) {
      const chunk = chunks[i];
      const topics = chunk.map(sym => `kline.${tf}.${sym.toUpperCase()}`);
      const msg = { op: "subscribe", args: topics };
      try { 
        if (holder.ws && holder.ws.readyState === WebSocket.OPEN) {
          holder.ws.send(JSON.stringify(msg));
          // Отмечаем топики как подписанные
          topics.forEach(topic => holder.subscribedTopics.add(topic));
        } else {
          break;
        }
      } catch (e) {
        console.warn(`[WS] ⚠️ Ошибка подписки Bybit ${tf}:`, e.message);
      }
      await new Promise(r => setTimeout(r, BYBIT_BATCH_DELAY_MS));
      
      if ((i + 1) % 10 === 0) {
        await new Promise(r => setTimeout(r, BINANCE_RATE_LIMIT_DELAY));
      }
    }
    
    console.log(`[WS] ✅ Bybit ${tf}: подписки завершены (${newSymbols.length} символов)`);
  } finally {
    holder.subscriptionInProgress = false;
  }
}

// ===== УПРАВЛЕНИЕ ПОДПИСКАМИ =====
function subscribeTopic(ex, tf, sym) {
  const holder = ensureSocketHolder(ex, tf);
  const s = sym.toUpperCase();
  
  if (holder.topics.has(s)) {
    return; // Уже в списке для подписки
  }
  
  holder.topics.add(s);

  if (holder.ready && !holder.subscriptionInProgress) {
    if (ex === "binance") {
      // Для Binance используем очередь для батчинга
      const queueKey = `${tf}`;
      if (!binanceSubscriptionQueue.has(queueKey)) {
        binanceSubscriptionQueue.set(queueKey, []);
      }
      const queue = binanceSubscriptionQueue.get(queueKey);
      queue.push({ holder, sym, tf });
      processBinanceQueue(queueKey).catch(() => {});
    } else {
      // Для Bybit подписываемся сразу
      const bybitTf = tfToBybit(tf);
      const topic = `kline.${bybitTf}.${s}`;
      if (!holder.subscribedTopics.has(topic)) {
        const sub = { op: "subscribe", args: [topic] };
        try { 
          if (holder.ws && holder.ws.readyState === WebSocket.OPEN) {
            holder.ws.send(JSON.stringify(sub));
            holder.subscribedTopics.add(topic);
          }
        } catch {}
      }
    }
  }
}

async function processBinanceQueue(queueKey) {
  const queue = binanceSubscriptionQueue.get(queueKey);
  if (!queue || queue.length === 0) return;
  
  if (queue.processing) return;
  queue.processing = true;
  
  const batchSize = SUB_BATCH_SIZE;
  let batch = [];
  let batchCount = 0;
  
  while (queue.length > 0 || batch.length > 0) {
    while (batch.length < batchSize && queue.length > 0) {
      const item = queue.shift();
      if (item && item.holder && item.holder.ready) {
        batch.push(item);
      }
    }
    
    if (batch.length > 0) {
      const { holder, tf } = batch[0];
      const binTf = tfToBinance(tf);
      
      if (holder && holder.ready && holder.ws && holder.ws.readyState === WebSocket.OPEN && !holder.subscriptionInProgress) {
        const params = batch.map(({ sym }) => {
          const topic = `${sym.toLowerCase()}@kline_${binTf}`;
          return topic;
        }).filter(topic => !holder.subscribedTopics.has(topic)); // Фильтруем уже подписанные
        
        if (params.length > 0) {
          const subMsg = { method: "SUBSCRIBE", params, id: Date.now() };
          
          try {
            holder.ws.send(JSON.stringify(subMsg));
            // Отмечаем топики как подписанные
            params.forEach(topic => holder.subscribedTopics.add(topic));
            batchCount++;
            
            await new Promise(r => setTimeout(r, SUB_BATCH_DELAY_MS));
            
            if (batchCount % 10 === 0) {
              await new Promise(r => setTimeout(r, BINANCE_RATE_LIMIT_DELAY));
              console.log(`[WS] 📊 Binance ${binTf}: обработано ${batchCount} батчей`);
            }
          } catch (e) {
            console.warn(`[WS] ⚠️ Ошибка подписки Binance батча:`, e.message);
            await new Promise(r => setTimeout(r, SUB_BATCH_DELAY_MS));
          }
        }
      }
      
      batch = [];
    } else if (queue.length === 0) {
      break;
    }
  }
  
  queue.processing = false;
  if (queue.length === 0) {
    binanceSubscriptionQueue.delete(queueKey);
  }
}

function unsubscribeTopic(ex, tf, sym) {
  const holder = ensureSocketHolder(ex, tf);
  const s = sym.toUpperCase();
  
  if (!holder.topics.has(s)) return;
  holder.topics.delete(s);

  if (holder.ready && holder.ws && holder.ws.readyState === WebSocket.OPEN) {
    if (ex === "binance") {
      const binTf = tfToBinance(tf);
      const topic = `${sym.toLowerCase()}@kline_${binTf}`;
      if (holder.subscribedTopics.has(topic)) {
        const msg = { method: "UNSUBSCRIBE", params: [topic], id: Date.now() };
        try { 
          holder.ws.send(JSON.stringify(msg));
          holder.subscribedTopics.delete(topic);
        } catch {}
      }
    } else {
      const bybitTf = tfToBybit(tf);
      const topic = `kline.${bybitTf}.${s}`;
      if (holder.subscribedTopics.has(topic)) {
        const msg = { op: "unsubscribe", args: [topic] };
        try { 
          holder.ws.send(JSON.stringify(msg));
          holder.subscribedTopics.delete(topic);
        } catch {}
      }
    }
  }
}

// ===== ОСНОВНАЯ ЛОГИКА УПРАВЛЕНИЯ ПОДПИСКАМИ =====
export async function manageSubscription(ex, stream, symbol, tf, chatId, enable) {
  const key = keyFor(ex, stream, symbol, tf);
  let obj = subscriptions.get(key);

  if (enable) {
    if (!obj) {
      obj = { users: new Set(), count: 0 };
      subscriptions.set(key, obj);
    }

    // Проверяем, нужно ли создавать новое соединение
    const needSocket = !sockets[ex].has(tf) || 
                       !sockets[ex].get(tf).ws || 
                       sockets[ex].get(tf).ws.readyState !== WebSocket.OPEN;
    
    if (needSocket) {
      await new Promise(r => setTimeout(r, 500));
      if (ex === "binance") {
        openBinance(tf);
      } else {
        openBybit(tf);
      }
    }

    const wasNewUser = !obj.users.has(chatId);
    obj.users.add(chatId);
    obj.count = obj.users.size;
    
    // Подписываемся только если это первая подписка на этот топик
    const isFirstSubscription = obj.count === 1;
    
    if (isFirstSubscription) {
      subscribeTopic(ex, tf, symbol);
    }
    
    if (wasNewUser) {
      // Подсчитываем статистику
      const totalUsers = new Set();
      let totalSubscriptions = 0;
      for (const sub of subscriptions.values()) {
        for (const userId of sub.users) {
          totalUsers.add(userId);
        }
        totalSubscriptions += sub.count;
      }
      
      // Логируем каждую 10-ю подписку для уменьшения спама в логах
      if (totalSubscriptions % 10 === 0 || wasNewUser) {
        console.log(`[SUB] 👤 Пользователь ${chatId} → ${ex}:${symbol}:${tf} | Всего: ${totalUsers.size} пользователей, ${totalSubscriptions} подписок, ${subscriptions.size} топиков`);
      }
    }
  } else {
    if (!obj) return;
    const hadUser = obj.users.has(chatId);
    obj.users.delete(chatId);
    obj.count = obj.users.size;
    
    if (hadUser) {
      const totalUsers = new Set();
      for (const sub of subscriptions.values()) {
        for (const userId of sub.users) {
          totalUsers.add(userId);
        }
      }
      console.log(`[SUB] 🚫 Пользователь ${chatId} отписался от ${ex}:${symbol}:${tf} (всего: ${totalUsers.size} пользователей, ${subscriptions.size} топиков)`);
    }
    
    // Отписываемся только если больше нет пользователей на этот топик
    if (obj.count === 0) {
      unsubscribeTopic(ex, tf, symbol);
      subscriptions.delete(key);
    }
  }
}

export async function unsubscribeAllForUser(chatId) {
  const keysToUnsubscribe = [];
  for (const [key, sub] of subscriptions.entries()) {
    if (sub.users.has(chatId)) {
      keysToUnsubscribe.push(key);
    }
  }
  
  for (const key of keysToUnsubscribe) {
    const [ex, stream, sym, tf] = key.split(":");
    await manageSubscription(ex.toLowerCase(), stream.toLowerCase(), sym, tf, chatId, false);
  }
  
  console.log(`[SUB] 🗑️ Все подписки пользователя ${chatId} удалены`);
}
