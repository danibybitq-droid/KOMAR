// modules/proxyRotator.js
import { HttpsProxyAgent } from 'https-proxy-agent';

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

// Создаем HttpsProxyAgent для каждого прокси заранее
function initializeProxyAgents() {
  proxyAgents.clear();
  proxyList.forEach((proxyUrl, index) => {
    try {
      const agent = new HttpsProxyAgent(proxyUrl);
      proxyAgents.set(index, agent);
    } catch (e) {
      console.warn(`[PROXY] Не удалось создать агент для прокси ${index}: ${e.message}`);
    }
  });
}

// Получить следующий прокси агент
export function getNextProxyAgent() {
  if (proxyAgents.size === 0) {
    initializeProxyAgents();
  }
  
  // Если ни один прокси не работает, создаем простой агент
  if (proxyAgents.size === 0) {
    console.warn('[PROXY] Нет доступных прокси агентов, пробуем создать базовый');
    try {
      const agent = new HttpsProxyAgent(proxyList[0]);
      return agent;
    } catch (e) {
      console.error('[PROXY] Не удалось создать даже базовый прокси агент');
      return null;
    }
  }
  
  // Ротация по кругу
  const proxyIndex = currentProxyIndex;
  currentProxyIndex = (currentProxyIndex + 1) % proxyList.length;
  
  const agent = proxyAgents.get(proxyIndex);
  if (agent) {
    const proxyInfo = proxyList[proxyIndex].split('@')[1] || 'unknown';
    console.log(`[PROXY] Используем прокси ${proxyIndex + 1}/${proxyList.length}: ${proxyInfo}`);
    return agent;
  }
  
  // Если этот агент не создался, пробуем следующий
  return getNextProxyAgent();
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
export async function testProxyConnection(agent) {
  try {
    const testUrl = 'https://api.ipify.org?format=json';
    const response = await fetch(testUrl, { 
      agent: agent,
      timeout: 5000 
    });
    
    if (response.ok) {
      const data = await response.json();
      console.log(`[PROXY TEST] ✅ Работает, ваш IP: ${data.ip}`);
      return true;
    }
    return false;
  } catch (e) {
    console.warn(`[PROXY TEST] ❌ Ошибка: ${e.message}`);
    return false;
  }
}

// Инициализация при импорте
initializeProxyAgents();