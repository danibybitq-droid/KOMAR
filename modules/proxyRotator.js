// modules/proxyRotator.js
import { HttpsProxyAgent } from 'https-proxy-agent';
import axios from 'axios';

// СПИСОК ВСЕХ ПРОКСИ ИЗ PROXYSELLER
const proxyList = [
  'http://molekpott1987:Y7K6c73htL@5.22.206.157:50100',
  'http://molekpott1987:Y7K6c73htL@5.22.206.98:50100',
  'http://molekpott1987:Y7K6c73htL@5.22.204.136:50100',
  'http://molekpott1987:Y7K6c73htL@5.22.204.188:50100',
  'http://molekpott1987:Y7K6c73htL@5.22.204.179:50100',
  'http://molekpott1987:Y7K6c73htL@5.22.207.98:50100',
  'http://molekpott1987:Y7K6c73htL@5.22.206.237:50100',
  'http://molekpott1987:Y7K6c73htL@5.22.206.215:50100',
  'http://molekpott1987:Y7K6c73htL@5.22.205.193:50100',
  'http://molekpott1987:Y7K6c73htL@5.22.204.199:50100',
  'http://molekpott1987:Y7K6c73htL@5.22.204.196:50100',
  'http://molekpott1987:Y7K6c73htL@5.22.206.149:50100'
];

let currentProxyIndex = 0;
let proxyAgents = new Map();
const proxyStatus = new Map(); // Статус прокси: 'working', 'failed', 'testing'
const proxyFailCount = new Map(); // Счетчик неудач для каждого прокси
const MAX_FAIL_COUNT = 3; // Максимум неудач перед пометкой как нерабочий
const PROXY_TEST_INTERVAL = 5 * 60 * 1000; // Тестируем нерабочие прокси каждые 5 минут

// Создаем HttpsProxyAgent для каждого прокси заранее
function initializeProxyAgents() {
  proxyAgents.clear();
  proxyStatus.clear();
  proxyFailCount.clear();
  
  proxyList.forEach((proxyUrl, index) => {
    try {
      const agent = new HttpsProxyAgent(proxyUrl);
      proxyAgents.set(index, agent);
      proxyStatus.set(index, 'testing'); // Изначально помечаем как тестируемый
      proxyFailCount.set(index, 0);
    } catch (e) {
      console.warn(`[PROXY] Не удалось создать агент для прокси ${index}: ${e.message}`);
      proxyStatus.set(index, 'failed');
      proxyFailCount.set(index, MAX_FAIL_COUNT);
    }
  });
  
  // Асинхронно тестируем все прокси
  testAllProxies().catch(() => {});
}

// Тестирование всех прокси
async function testAllProxies() {
  const testPromises = [];
  
  for (let i = 0; i < proxyList.length; i++) {
    if (proxyStatus.get(i) === 'failed') {
      // Тестируем только нерабочие прокси
      testPromises.push(testProxyConnection(proxyAgents.get(i), proxyList[i], i));
    }
  }
  
  if (testPromises.length > 0) {
    await Promise.allSettled(testPromises);
  }
}

// Периодическое тестирование нерабочих прокси
setInterval(() => {
  testAllProxies().catch(() => {});
}, PROXY_TEST_INTERVAL);

// Получить следующий рабочий прокси агент
export function getNextProxyAgent() {
  if (proxyAgents.size === 0) {
    initializeProxyAgents();
  }
  
  // Ищем рабочий прокси, начиная с текущего индекса
  let attempts = 0;
  const maxAttempts = proxyList.length;
  
  while (attempts < maxAttempts) {
    const proxyIndex = currentProxyIndex;
    currentProxyIndex = (currentProxyIndex + 1) % proxyList.length;
    
    const status = proxyStatus.get(proxyIndex);
    
    // Пропускаем нерабочие прокси
    if (status === 'failed') {
      attempts++;
      continue;
    }
    
    const agent = proxyAgents.get(proxyIndex);
    if (agent) {
      const proxyInfo = proxyList[proxyIndex].split('@')[1] || 'unknown';
      if (status === 'working') {
        // Логируем только иногда, чтобы не засорять консоль
        if (Math.random() < 0.1) {
          console.log(`[PROXY] Используем прокси ${proxyIndex + 1}/${proxyList.length}: ${proxyInfo}`);
        }
      }
      return agent;
    }
    
    attempts++;
  }
  
  // Если все прокси нерабочие, возвращаем первый доступный
  console.warn('[PROXY] Все прокси помечены как нерабочие, используем первый доступный');
  const firstAgent = proxyAgents.get(0);
  if (firstAgent) {
    return firstAgent;
  }
  
  // Последняя попытка - создаем новый агент
  try {
    const agent = new HttpsProxyAgent(proxyList[0]);
    proxyAgents.set(0, agent);
    return agent;
  } catch (e) {
    console.error('[PROXY] Не удалось создать прокси агент');
    return null;
  }
}

// Отметить прокси как нерабочий
export function markProxyAsFailed(agent) {
  // Находим индекс прокси по агенту
  for (const [index, proxyAgent] of proxyAgents.entries()) {
    if (proxyAgent === agent) {
      const currentFailCount = proxyFailCount.get(index) || 0;
      const newFailCount = currentFailCount + 1;
      proxyFailCount.set(index, newFailCount);
      
      if (newFailCount >= MAX_FAIL_COUNT) {
        proxyStatus.set(index, 'failed');
        const proxyInfo = proxyList[index].split('@')[1] || 'unknown';
        console.warn(`[PROXY] Прокси ${index + 1} (${proxyInfo}) помечен как нерабочий после ${newFailCount} неудач`);
      }
      break;
    }
  }
}

// Отметить прокси как рабочий
export function markProxyAsWorking(agent) {
  for (const [index, proxyAgent] of proxyAgents.entries()) {
    if (proxyAgent === agent) {
      proxyStatus.set(index, 'working');
      proxyFailCount.set(index, 0);
      break;
    }
  }
}

// Получить конкретный прокси агент по индексу
export function getProxyAgentByIndex(index) {
  if (proxyAgents.size === 0) {
    initializeProxyAgents();
  }
  
  const normalizedIndex = index % proxyList.length;
  const agent = proxyAgents.get(normalizedIndex);
  
  if (agent) {
    const proxyInfo = proxyList[normalizedIndex].split('@')[1] || 'unknown';
    console.log(`[PROXY] Используем прокси #${normalizedIndex}: ${proxyInfo}`);
    return agent;
  }
  
  return getNextProxyAgent();
}

// Тестирование прокси
export async function testProxyConnection(agent, proxyUrl = null, index = null) {
  if (!agent) return false;
  
  try {
    const testUrl = 'https://api.ipify.org?format=json';
    const response = await axios.get(testUrl, { 
      httpsAgent: agent,
      httpAgent: agent,
      timeout: 10000,
      headers: { 'User-Agent': 'Mozilla/5.0' }
    });
    
    if (response.status === 200 && response.data?.ip) {
      const ip = response.data.ip;
      if (index !== null) {
        proxyStatus.set(index, 'working');
        proxyFailCount.set(index, 0);
        const proxyInfo = proxyUrl ? proxyUrl.split('@')[1] || 'unknown' : 'unknown';
        console.log(`[PROXY TEST] ✅ Прокси ${index + 1} (${proxyInfo}) работает, IP: ${ip}`);
      } else {
        console.log(`[PROXY TEST] ✅ Работает, ваш IP: ${ip}`);
      }
      return true;
    }
    return false;
  } catch (e) {
    if (index !== null) {
      const currentFailCount = proxyFailCount.get(index) || 0;
      proxyFailCount.set(index, currentFailCount + 1);
      if (currentFailCount + 1 >= MAX_FAIL_COUNT) {
        proxyStatus.set(index, 'failed');
        const proxyInfo = proxyUrl ? proxyUrl.split('@')[1] || 'unknown' : 'unknown';
        console.warn(`[PROXY TEST] ❌ Прокси ${index + 1} (${proxyInfo}) не работает: ${e.message}`);
      }
    } else {
      console.warn(`[PROXY TEST] ❌ Ошибка: ${e.message}`);
    }
    return false;
  }
}

// Инициализация при импорте
initializeProxyAgents();