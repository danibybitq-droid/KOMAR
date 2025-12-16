// modules/userManager.js (ФІНАЛЬНА ВЕРСІЯ З ensureDbConnection)
import { MongoClient } from "mongodb";

const MONGO_URI = process.env.MONGO_URI;
if (!MONGO_URI) {
  console.error("❌ MONGO_URI missing from .env file");
  process.exit(1);
}

const client = new MongoClient(MONGO_URI, {
  maxPoolSize: 10,
  minPoolSize: 2,
  maxIdleTimeMS: 30000,
  connectTimeoutMS: 10000,
  socketTimeoutMS: 45000
});
let db;
let dbConnectedPromise;
let isConnecting = false;

// 
async function connectToDb() {
  if (isConnecting) {
    await dbConnectedPromise;
    return;
  }
  
  isConnecting = true;
  try {
    await client.connect();
    db = client.db("komar_bot_db"); 
    console.log("✅ Connected to MongoDB");
    
    // Создаем индексы для оптимизации
    try {
      await db.collection("users").createIndex({ userId: 1 }, { unique: true });
      await db.collection("kline_history").createIndex({ key: 1 }, { unique: true });
      await db.collection("kline_history").createIndex({ ts: 1 }, { expireAfterSeconds: 7 * 24 * 3600 }); // TTL 7 дней
      console.log("✅ MongoDB indexes created");
    } catch (idxError) {
      console.warn(`[MongoDB] Index creation warning: ${idxError.message}`);
    }
  } catch (e) {
    console.error("❌ MongoDB connection failed:", e.message);
    console.error("Проверьте правильность MONGO_URI в .env файле");
    process.exit(1);
  } finally {
    isConnecting = false;
  }
}

dbConnectedPromise = connectToDb();

// Функция проверки подключения
export async function ensureDbConnection() {
  if (db) return;
  await dbConnectedPromise;
}

// Функция закрытия соединения (для graceful shutdown)
export async function closeDbConnection() {
  try {
    if (client && client.topology && client.topology.isConnected()) {
      await client.close();
      console.log("✅ MongoDB connection closed");
    }
  } catch (e) {
    console.error(`[MongoDB] Error closing connection: ${e.message}`);
  }
}


// 
export async function loadUserSettings(userId, defaults = {}) {
  try {
    await ensureDbConnection();
    const users = db.collection("users"); 
    const user = await users.findOne({ userId: String(userId) });
    if (user) {
      return user.settings; 
    }
    const newSettings = { ...defaults, authorized: false }; 
    await users.insertOne({ 
      userId: String(userId), 
      settings: newSettings,
      createdAt: new Date(),
      updatedAt: new Date()
    });
    return newSettings;
  } catch (e) {
    console.warn(`[MongoDB] Error loading user ${userId}: ${e.message}`);
    return { ...defaults }; 
  }
}

// 
export async function saveUserSettings(userId, data) {
  try {
    await ensureDbConnection();
    const users = db.collection("users");
    await users.updateOne(
      { userId: String(userId) },
      { 
        $set: { 
          settings: data,
          updatedAt: new Date()
        } 
      },
      { upsert: true }
    );
  } catch (e) {
    console.warn(`[MongoDB] Error saving user ${userId}: ${e.message}`);
  }
}

// 
export async function saveKlineHistory(key, history) {
    try {
        await ensureDbConnection();
        await db.collection("kline_history").updateOne(
            { key: key }, 
            { 
              $set: { 
                history: history, 
                ts: Date.now(),
                updatedAt: new Date()
              } 
            },
            { upsert: true }
        );
    } catch (e) {
        console.warn(`[MongoDB] Error saving kline history ${key}: ${e.message}`);
    }
}

// 
export async function loadKlineHistory(key) {
    try {
        await ensureDbConnection();
        const doc = await db.collection("kline_history").findOne({ key: key });
        if (doc && (Date.now() - doc.ts) < 2 * 24 * 3600 * 1000) {
             return doc.history;
        }
        return null;
    } catch (e) {
        console.warn(`[MongoDB] Error loading kline history ${key}: ${e.message}`);
        return null;
    }
}

export function ensureUserDir() { /* no-op */ }
export function userFilePath(userId) { /* no-op */ }
export function listUsers() {
  console.warn("listUsers() is not fully supported in MongoDB mode yet.");
  return [];
}