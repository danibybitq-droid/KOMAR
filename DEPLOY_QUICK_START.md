# 🚀 Быстрый старт: Деплой на Render.com

## ⚡ Краткая инструкция (5 минут)

### 1️⃣ Подготовка GitHub репозитория

```bash
# Убедитесь, что все файлы закоммичены
git add .
git commit -m "Готово к деплою на Render"
git push origin main
```

### 2️⃣ Регистрация на Render.com

1. Перейдите: https://render.com
2. Нажмите **"Get Started for Free"**
3. Войдите через GitHub

### 3️⃣ Создание Web Service

1. Нажмите **"New +"** → **"Web Service"**
2. Выберите ваш репозиторий
3. Заполните:
   - **Name**: `crypto-scanner-bot`
   - **Environment**: `Node`
   - **Build Command**: `npm install`
   - **Start Command**: `npm start`
   - **Plan**: `Free`

### 4️⃣ Настройка переменных окружения

В разделе **Environment** добавьте:

```
TELEGRAM_TOKEN = ваш_токен_от_BotFather
MONGO_URI = mongodb+srv://user:pass@cluster.mongodb.net/komar_bot_db
SECRET_WORD = ваше_секретное_слово
PROXY_URL = http://user:pass@proxy:port (опционально)
```

### 5️⃣ Настройка MongoDB

**Вариант 1: MongoDB Atlas (бесплатно)**
1. https://www.mongodb.com/cloud/atlas → Sign Up
2. Создайте кластер (Free M0)
3. Database Access → Create User
4. Network Access → Add IP: `0.0.0.0/0`
5. Clusters → Connect → Copy connection string
6. Замените `<password>` на ваш пароль

**Вариант 2: MongoDB на Render**
1. Render Dashboard → "New +" → "MongoDB"
2. Создайте MongoDB
3. Скопируйте Internal Connection String

### 6️⃣ Деплой

1. Нажмите **"Create Web Service"**
2. Дождитесь завершения деплоя
3. Проверьте логи: должно быть `✅ Бот готов к работе!`

### 7️⃣ Проверка

1. Откройте Telegram
2. Найдите вашего бота
3. Отправьте секретное слово
4. Бот должен ответить!

---

## 📋 Чеклист

- [ ] Код в GitHub
- [ ] TELEGRAM_TOKEN получен
- [ ] MongoDB настроен
- [ ] MONGO_URI скопирован
- [ ] SECRET_WORD придуман
- [ ] Все переменные добавлены в Render
- [ ] Деплой успешен
- [ ] Бот отвечает в Telegram

---

## ⚠️ Важно для Free плана

На Free плане бот "засыпает" после 15 минут неактивности.

**Решение:**
- Используйте UptimeRobot (https://uptimerobot.com)
- Добавьте мониторинг URL вашего бота
- Пингуйте каждые 5-10 минут

Или перейдите на **Starter план** ($7/месяц) для постоянной работы.

---

## 🆘 Проблемы?

1. **Бот не запускается** → Проверьте логи в Render
2. **Ошибка MongoDB** → Проверьте MONGO_URI и Network Access
3. **WebSocket не работает** → Проверьте PROXY_URL или удалите его

Подробная инструкция: см. `RENDER_DEPLOY.md`

