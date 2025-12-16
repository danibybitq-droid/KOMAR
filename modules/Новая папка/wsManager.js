// wsManager.js — ИСПРАВЛЕННАЯ ВЕРСИЯ (с корректной передачей isClosed)
import WebSocket from "ws";
import { HttpsProxyAgent } from "https-proxy-agent";

const PROXY_URL = process.env.PROXY_URL || "";
const proxyAgent = PROXY_URL ? new HttpsProxyAgent(PROXY_URL) : null;

const BINANCE_WSS = "wss://fstream.binance.com/ws";
const BYBIT_WSS   = "wss://stream.bybit.com/v5/public/linear";

// Улучшенные настройки для избежания "Too many requests"
const SUB_BATCH_SIZE = 3; // Уменьшено для Binance (лимит 5 подписок в секунду)
const SUB_BATCH_DELAY_MS = 1200; // Увеличено до 1.2 секунды между батчами
const BINANCE_RATE_LIMIT_DELAY = 2000; // Дополнительная задержка для Binance

export const subscriptions = new Map();
const sockets = { binance: new Map(), bybit: new Map() };
// Очередь для отложенных подписок Binance (чтобы избежать rate limit)
const binanceSubscriptionQueue = new Map();

export function tfToMinutes(tf) {
  const s = String(tf).toLowerCase();
  
  // МЕНЯЕМ ПОРЯДОК: Сначала 15, потом 5
  if (s.includes("15")) return 15;
  if (s.includes("5")) return 5;
  
  if (s.includes("1h") || s === "60") return 60;
  if (s.includes("4h") || s === "240") return 240;
  return 5; // Оставляем 5 по умолчанию, если ничего не найдено
}
function tfToBinance(tf) { const m = tfToMinutes(tf); return m === 60 ? "1h" : m === 240 ? "4h" : `${m}m`; }
function tfToBybit(tf)   { const m = tfToMinutes(tf); return m.toString(); }

function keyFor(ex, stream, sym, tf) {
  return `${ex}:${String(stream).toUpperCase()}:${sym.toUpperCase()}:${tf.toLowerCase()}`;
}
function ensureSocketHolder(ex, tf) {
  const map = sockets[ex];
  if (!map.has(tf)) map.set(tf, { ws: null, topics: new Set(), lastMsgTs: 0, pingTimer: null, ready: false });
  return map.get(tf);
}

export function startWsConnections(proxyAgentParam = null) {
  // Используем переданный proxyAgent или создаем свой
  const agent = proxyAgentParam || proxyAgent;
  
  if (agent) {
    const proxyInfo = PROXY_URL.includes('@') 
      ? PROXY_URL.split('@')[1].split(':')[0] 
      : PROXY_URL.split('://')[1]?.split(':')[0] || "unknown";
    console.log(`[WS] ✅ WebSocket менеджер готов (прокси: ${proxyInfo})`);
  } else {
    console.log(`[WS] ✅ WebSocket менеджер готов (без прокси)`);
  }
  
  // Сохраняем agent для использования в функциях
  global.wsProxyAgent = agent;
}

// ===== Binance =====
function openBinance(tf) {
  const holder = ensureSocketHolder("binance", tf);
  if (holder.ws) return holder;
  const binTf = tfToBinance(tf);

  const agent = global.wsProxyAgent || proxyAgent;
  holder.ws = new WebSocket(BINANCE_WSS, { agent: agent || undefined });
  holder.ready = false;

  holder.ws.on("open", () => {
    holder.ready = true;
    holder.lastMsgTs = Date.now();
    console.log(`[WS] Connected: binance:${binTf}`);
    subscribeBinance(holder, binTf);
  });

  // +++ ИСПРАВЛЕННЫЙ ОБРАБОТЧИК BINANCE +++
  holder.ws.on("message", raw => {
    holder.lastMsgTs = Date.now();
    try {
      const d = JSON.parse(raw.toString());
      const k = d?.k;
      // 1. Проверяем только наличие kline (убрали k?.x)
      if (d.e === "kline" && k) { 
        // 2. Берем НАСТОЯЩИЙ флаг (k.x - это 'is_closed' у Binance)
        const isClosed = k.x === true; 
        // 3. Передаем этот флаг в массиве
        const kline = [Number(k.t), Number(k.o), Number(k.h), Number(k.l), Number(k.c), Number(k.v), isClosed]; 
        import("./scannerEngine.js")
          .then(m => m.handleKlineUpdate?.("binance", k.s, binTf, kline))
          .catch(()=>{});
      }
    } catch {}
  });
  // +++ КОНЕЦ ИСПРАВЛЕНИЯ +++

  holder.ws.on("error", e => {
    console.warn(`[WS] Binance error ${tf}:`, e.message);
    if (e.code === 'ECONNREFUSED' || e.code === 'ETIMEDOUT') {
      console.warn(`[WS] Binance connection issue, will retry...`);
    }
  });
  
  holder.ws.on("close", (code, reason) => {
    holder.ready = false;
    safeClose(holder);
    const reasonStr = reason ? reason.toString() : 'unknown';
    
    // Специальная обработка для ошибки "Too many requests" (1008)
    let reconnectDelay = 3000;
    if (code === 1008 || reasonStr.includes("Too many requests")) {
      reconnectDelay = 10000; // Увеличиваем задержку до 10 секунд
      console.warn(`[WS] ⚠️ Binance ${tf} rate limit (1008). Увеличиваем задержку до ${reconnectDelay}ms`);
      
      // Очищаем topics чтобы не подписываться сразу при переподключении
      holder.topics.clear();
    } else {
      console.warn(`[WS] Binance closed ${tf} (code: ${code}, reason: ${reasonStr}). Reconnecting in ${reconnectDelay}ms...`);
    }
    
    setTimeout(() => {
      try {
        // При переподключении после rate limit не подписываемся сразу
        openBinance(tf);
      } catch (e) {
        console.error(`[WS] Failed to reconnect Binance ${tf}:`, e.message);
      }
    }, reconnectDelay);
  });

  holder.pingTimer = setInterval(() => {
    const idle = Date.now() - holder.lastMsgTs;
    if (idle > 180000) {
      console.warn(`[WS WATCHDOG] Binance ${tf} idle >180s, reconnecting`);
      try { holder.ws?.terminate(); } catch {}
    }
  }, 20000);

  return holder;
}

async function subscribeBinance(holder, binTf) {
  const allTopics = [...holder.topics].map(sym => `${sym.toLowerCase()}@kline_${binTf}`);
  if (allTopics.length === 0) return;
  
  const chunks = [];
  for (let i = 0; i < allTopics.length; i += SUB_BATCH_SIZE)
    chunks.push(allTopics.slice(i, i + SUB_BATCH_SIZE));
  
  console.log(`[WS] Binance ${binTf}: подписка на ${allTopics.length} символов (${chunks.length} батчей по ${SUB_BATCH_SIZE})`);
  
  for (let i = 0; i < chunks.length; i++) {
    const chunk = chunks[i];
    const msg = { method: "SUBSCRIBE", params: chunk, id: Date.now() };
    try { 
      holder.ws.send(JSON.stringify(msg));
      // Дополнительная задержка для Binance после каждого батча
      await new Promise(r => setTimeout(r, SUB_BATCH_DELAY_MS));
      
      // После каждого 10-го батча делаем дополнительную паузу
      if ((i + 1) % 10 === 0) {
        console.log(`[WS] Binance ${binTf}: пауза после ${i + 1} батчей...`);
        await new Promise(r => setTimeout(r, BINANCE_RATE_LIMIT_DELAY));
      }
    } catch (e) {
      console.warn(`[WS] Ошибка подписки Binance ${binTf}:`, e.message);
      // При ошибке увеличиваем задержку
      await new Promise(r => setTimeout(r, SUB_BATCH_DELAY_MS * 2));
    }
  }
  
  console.log(`[WS] ✅ Binance ${binTf}: подписки завершены`);
}

// ===== Bybit =====
function openBybit(tf) {
  const holder = ensureSocketHolder("bybit", tf);
  if (holder.ws) return holder;
  const bybitTf = tfToBybit(tf);

  const agent = global.wsProxyAgent || proxyAgent;
  holder.ws = new WebSocket(BYBIT_WSS, { agent: agent || undefined });
  holder.ready = false;

  holder.ws.on("open", () => {
    holder.ready = true;
    holder.lastMsgTs = Date.now();
    console.log(`[WS] Connected: bybit:${tf}`);
    subscribeBybit(holder, bybitTf);
  });

  // +++ ИСПРАВЛЕННЫЙ ОБРАБОТЧИК BYBIT +++
  holder.ws.on("message", raw => {
    holder.lastMsgTs = Date.now();
    try {
      const msg = JSON.parse(raw.toString());
      if (!msg?.topic?.startsWith("kline.")) return;
      const parts = msg.topic.split(".");
      const tfNum = parts[1];
      const symbol = parts[2];
      for (const it of msg.data || []) {
        // 1. Убрали if(it.confirm)
        // 2. Берем НАСТОЯЩИЙ флаг (it.confirm - это 'is_closed' у Bybit)
        const isClosed = it.confirm === true;
        // 3. Передаем этот флаг в массиве
        const kline = [Number(it.start), Number(it.open), Number(it.high), Number(it.low), Number(it.close), Number(it.volume), isClosed];
        import("./scannerEngine.js")
          .then(m => m.handleKlineUpdate?.("bybit", symbol, tfNum, kline))
          .catch(()=>{});
      }
    } catch {}
  });
  // +++ КОНЕЦ ИСПРАВЛЕНИЯ +++

  holder.ws.on("error", e => {
    console.warn(`[WS] Bybit error ${tf}:`, e.message);
    if (e.code === 'ECONNREFUSED' || e.code === 'ETIMEDOUT') {
      console.warn(`[WS] Bybit connection issue, will retry...`);
    }
  });
  
  holder.ws.on("close", (code, reason) => {
    holder.ready = false;
    safeClose(holder);
    const reasonStr = reason ? reason.toString() : 'unknown';
    console.warn(`[WS] Bybit closed ${tf} (code: ${code}, reason: ${reasonStr}). Reconnecting in 3s...`);
    setTimeout(() => {
      try {
        openBybit(tf);
      } catch (e) {
        console.error(`[WS] Failed to reconnect Bybit ${tf}:`, e.message);
      }
    }, 3000);
  });

  holder.pingTimer = setInterval(() => {
    const idle = Date.now() - holder.lastMsgTs;
    if (idle > 180000) {
      console.warn(`[WS WATCHDOG] Bybit ${tf} idle >180s, reconnecting`);
      try { holder.ws?.terminate(); } catch {}
    }
  }, 20000);

  return holder;
}

async function subscribeBybit(holder, tf) {
  const all = [...holder.topics].map(sym => `kline.${tf}.${sym}`);
  const chunks = [];
  for (let i = 0; i < all.length; i += SUB_BATCH_SIZE)
    chunks.push(all.slice(i, i + SUB_BATCH_SIZE));
  for (const chunk of chunks) {
    const msg = { op: "subscribe", args: chunk };
    try { holder.ws.send(JSON.stringify(msg)); } catch {}
    await new Promise(r => setTimeout(r, SUB_BATCH_DELAY_MS));
  }
}

// ===== Управление подписками =====
function subscribeTopic(ex, tf, sym) {
  const holder = ensureSocketHolder(ex, tf);
  const s = sym.toUpperCase();
  if (holder.topics.has(s)) return;
  holder.topics.add(s);

  if (holder.ready) {
    if (ex === "binance") {
      // Для Binance используем очередь с задержками для избежания rate limit
      const queueKey = `${tf}`;
      if (!binanceSubscriptionQueue.has(queueKey)) {
        binanceSubscriptionQueue.set(queueKey, []);
      }
      const queue = binanceSubscriptionQueue.get(queueKey);
      queue.push({ holder, sym, tf });
      
      // Запускаем обработку очереди асинхронно
      processBinanceQueue(queueKey).catch(() => {});
    } else {
      // Bybit может подписываться сразу
      const sub = { op: "subscribe", args: [`kline.${tfToBybit(tf)}.${sym.toUpperCase()}`] };
      try { holder.ws.send(JSON.stringify(sub)); } catch {}
    }
  }
}

// Обработка очереди подписок Binance с задержками
async function processBinanceQueue(queueKey) {
  const queue = binanceSubscriptionQueue.get(queueKey);
  if (!queue || queue.length === 0) return;
  
  // Проверяем, не обрабатывается ли уже очередь
  if (queue.processing) return;
  queue.processing = true;
  
  while (queue.length > 0) {
    const { holder, sym, tf } = queue.shift();
    if (!holder || !holder.ready) continue;
    
    const binTf = tfToBinance(tf);
    const subMsg = { method: "SUBSCRIBE", params: [`${sym.toLowerCase()}@kline_${binTf}`], id: Date.now() };
    try { 
      holder.ws.send(JSON.stringify(subMsg));
      // Задержка между подписками для Binance (300ms между каждой подпиской)
      await new Promise(r => setTimeout(r, 300));
    } catch (e) {
      console.warn(`[WS] Ошибка подписки Binance ${sym}:`, e.message);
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

  if (holder.ready) {
    if (ex === "binance") {
      const binTf = tfToBinance(tf);
      const msg = { method: "UNSUBSCRIBE", params: [`${sym.toLowerCase()}@kline_${binTf}`], id: Date.now() };
      try { holder.ws.send(JSON.stringify(msg)); } catch {}
    } else {
      const msg = { op: "unsubscribe", args: [`kline.${tfToBybit(tf)}.${sym.toUpperCase()}`] };
      try { holder.ws.send(JSON.stringify(msg)); } catch {}
    }
  }
}

function safeClose(holder) {
  try { if (holder.pingTimer) clearInterval(holder.pingTimer); } catch {}
  try { holder.ws?.close(); } catch {}
  holder.pingTimer = null;
  holder.ws = null;
  holder.ready = false;
}

// ===== Основная логика управления =====
export async function manageSubscription(ex, stream, symbol, tf, chatId, enable) {
  const key = keyFor(ex, stream, symbol, tf);
  let obj = subscriptions.get(key);

  if (enable) {
    if (!obj) {
      obj = { users: new Set(), count: 0 };
      subscriptions.set(key, obj);
    }

    const needSocket = !sockets[ex].has(tf) || !sockets[ex].get(tf).ws;
    if (needSocket) ex === "binance" ? openBinance(tf) : openBybit(tf);

    obj.users.add(chatId);
    obj.count++;
    subscribeTopic(ex, tf, symbol);
  } else {
    if (!obj) return;
    obj.users.delete(chatId);
    obj.count = Math.max(0, obj.count - 1);
    if (obj.count === 0) {
      unsubscribeTopic(ex, tf, symbol);
      subscriptions.delete(key);
    }
  }
}

export async function unsubscribeAllForUser(chatId) {
  for (const [key, sub] of subscriptions.entries()) {
    if (sub.users.has(chatId)) {
      const [ex, stream, sym, tf] = key.split(":");
      await manageSubscription(ex.toLowerCase(), stream.toLowerCase(), sym, tf, chatId, false);
    }
  }
}