require('dotenv').config();
const express = require('express');
const cron = require('node-cron');
const fs = require('fs');
const path = require('path');

const app = express();
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

const PORT = process.env.PORT || 3000;
const APP_PIN = (process.env.APP_PIN || '1234').trim();
const GEMINI_API_KEY = (process.env.GEMINI_API_KEY || '').trim();
const PREFERRED_MODEL = (process.env.GEMINI_MODEL || '').trim();
const LINE_CHANNEL_ACCESS_TOKEN = (process.env.LINE_CHANNEL_ACCESS_TOKEN || '').trim();
const LINE_USER_ID = (process.env.LINE_USER_ID || '').trim();

const DATA_FILE = path.join(__dirname, 'reminders.json');
const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;

let cachedModelList = null;

function loadReminders() {
  try {
    if (!fs.existsSync(DATA_FILE)) {
      fs.writeFileSync(DATA_FILE, JSON.stringify([], null, 2), 'utf8');
      return [];
    }
    const raw = fs.readFileSync(DATA_FILE, 'utf8');
    return JSON.parse(raw);
  } catch (err) {
    console.error('讀取提醒資料失敗:', err);
    return [];
  }
}

function saveReminders(items) {
  try {
    fs.writeFileSync(DATA_FILE, JSON.stringify(items, null, 2), 'utf8');
  } catch (err) {
    console.error('儲存提醒資料失敗:', err);
  }
}

function cleanupExpiredSentReminders(items) {
  const now = Date.now();
  return items.filter((item) => {
    if (item.status === 'sent' && item.sentAt) {
      return now - item.sentAt < SEVEN_DAYS_MS;
    }
    return true;
  });
}

function requirePin(req, res, next) {
  const pin = (req.headers['x-app-pin'] || '').trim();
  if (!pin || pin !== APP_PIN) {
    return res.status(401).json({ error: 'PIN 碼錯誤，請重新輸入。' });
  }
  next();
}

app.post('/api/auth', (req, res) => {
  const { pin } = req.body || {};
  if (String(pin || '').trim() === APP_PIN) {
    return res.json({ ok: true });
  }
  return res.status(401).json({ error: 'PIN 碼不正確，請再試一次。' });
});

app.get('/api/reminders', requirePin, (req, res) => {
  let items = loadReminders();
  const cleaned = cleanupExpiredSentReminders(items);
  if (cleaned.length !== items.length) {
    saveReminders(cleaned);
  }
  res.json({ reminders: cleaned });
});

async function getCandidateModels() {
  if (cachedModelList && cachedModelList.length > 0) return cachedModelList;

  const listUrl = `https://generativelanguage.googleapis.com/v1beta/models?key=${encodeURIComponent(GEMINI_API_KEY)}`;
  const res = await fetch(listUrl);
  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`查詢可用模型失敗 (${res.status}): ${errText}`);
  }

  const data = await res.json();
  const models = Array.isArray(data.models) ? data.models : [];

  const supported = models
    .filter((m) => Array.isArray(m.supportedGenerationMethods) && m.supportedGenerationMethods.includes('generateContent'))
    .map((m) => String(m.name || '').replace(/^models\//, ''));

  const filtered = supported.filter(
    (name) =>
      name !== 'gemini-2.5-flash' &&
      !name.includes('embedding') &&
      !name.includes('imagen') &&
      !name.includes('veo') &&
      !name.includes('tts') &&
      !name.includes('robotics') &&
      !name.includes('computer-use') &&
      !name.includes('deep-research') &&
      !name.includes('lyria')
  );

  const prioritized = [
    ...(PREFERRED_MODEL ? [PREFERRED_MODEL] : []),
    ...filtered.filter((n) => n.includes('3.') && n.includes('flash') && !n.includes('lite')),
    ...filtered.filter((n) => n.includes('3.') && n.includes('flash')),
    ...filtered.filter((n) => n.includes('flash') && !n.includes('lite')),
    ...filtered.filter((n) => n.includes('flash')),
    ...filtered
  ];

  cachedModelList = [...new Set(prioritized)];
  return cachedModelList.length > 0 ? cachedModelList : ['gemini-3.1-flash-lite-preview'];
}

function safeParseJsonObject(rawText) {
  const cleaned = String(rawText || '')
    .replace(/```json\s*/gi, '')
    .replace(/```\s*/g, '')
    .trim();

  try {
    return JSON.parse(cleaned);
  } catch {
    const start = cleaned.indexOf('{');
    const end = cleaned.lastIndexOf('}');
    if (start !== -1 && end !== -1 && end > start) {
      return JSON.parse(cleaned.slice(start, end + 1));
    }
    throw new Error(`無法解析模型回傳內容: ${cleaned.slice(0, 200)}`);
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function callGeminiWithModel(modelName, prompt) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);

  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(modelName)}:generateContent?key=${encodeURIComponent(GEMINI_API_KEY)}`;

  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: controller.signal,
      body: JSON.stringify({
        contents: [{ parts: [{ text: prompt }] }],
        generationConfig: {
          temperature: 0.2,
          responseMimeType: 'application/json'
        }
      })
    });

    if (!response.ok) {
      const errText = await response.text();
      throw new Error(`模型 ${modelName} 呼叫失敗 (${response.status}): ${errText}`);
    }

    const data = await response.json();
    const textOut = data?.candidates?.[0]?.content?.parts?.[0]?.text || '';
    return safeParseJsonObject(textOut);
  } finally {
    clearTimeout(timer);
  }
}

async function parseReminderWithGemini(userText, nowIso, timeZone) {
  const prompt = `
你是一個貼心、精準的繁體中文提醒小幫手。
目前時間（ISO）：${nowIso}
使用者時區：${timeZone}

請分析使用者的輸入：「${userText}」
判斷是否包含「要提醒的事情」與「時間」。
請只回傳合法的 JSON 格式，不要加上 markdown 程式碼框，格式如下：
{
  "understood": true 或 false,
  "title": "精簡清楚的提醒事項內容（例如：去繳信用卡卡費）",
  "recipient": "提醒對象，預設為「自己」",
  "scheduledAtIso": "推算出的未來時間 ISO 8601 字串（含 +08:00 時區，例如 2026-12-09T10:00:00+08:00），若無法確定時間則為 null",
  "humanReadableTime": "好懂的中文時間描述（例如：2026/12/09 週三 上午 10:00）",
  "replyMessage": "給使用者的繁體中文確認或引導回覆"
}

規則：
1. 若使用者說「下週三早上十點提醒我去繳信用卡卡費」，請依目前時間精準推算下週三的 10:00。
2. 若使用者說「一個小時後提醒我去拿包裹」或「2 分鐘後提醒我去拿衣服」，請依目前時間加上對應時間。
3. 若缺少明確時間或內容，understood 設為 false，並在 replyMessage 用溫和、簡潔的繁體中文請對方補充。
4. 若 understood 為 true，replyMessage 請清楚列出「時間、對象、內容」，並詢問是否確認建立提醒。
`;

  const candidates = await getCandidateModels();
  let lastError = null;

  for (const modelName of candidates) {
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        const parsed = await callGeminiWithModel(modelName, prompt);
        // 把成功的模型移到最前面，下次優先使用
        cachedModelList = [modelName, ...candidates.filter((m) => m !== modelName)];
        console.log('成功使用 Gemini 模型:', modelName);
        return parsed;
      } catch (err) {
        console.warn(`[${modelName} 第 ${attempt} 次嘗試失敗]:`, err.message);
        lastError = err;
        if (attempt < 2) {
          await sleep(800);
        }
      }
    }
  }

  throw lastError || new Error('找不到任何可正常回應的 Gemini 模型');
}

app.post('/api/chat', requirePin, async (req, res) => {
  const { message, nowIso, timeZone } = req.body || {};
  const trimmed = String(message || '').trim();

  if (!trimmed) {
    return res.status(400).json({ error: '請先輸入訊息內容。' });
  }

  if (trimmed === '好') {
    return res.json({
      type: 'goodbye',
      reply: '好的，那我們先聊到這裡！有需要建立新提醒時，隨時再點筆記本或輸入內容給我。'
    });
  }

  if (!GEMINI_API_KEY) {
    return res.status(500).json({
      type: 'error',
      reply: '尚未設定 GEMINI_API_KEY，請先在環境變數中填入你的 Google AI 金鑰。'
    });
  }

  try {
    const parsed = await parseReminderWithGemini(
      trimmed,
      nowIso || new Date().toISOString(),
      timeZone || 'Asia/Taipei'
    );

    if (parsed.understood && parsed.scheduledAtIso && parsed.title) {
      const targetTime = new Date(parsed.scheduledAtIso).getTime();
      if (Number.isNaN(targetTime)) {
        return res.json({
          type: 'clarify',
          reply: '我聽懂你想設提醒，不過時間格式好像有點模糊，可以再說一次確切時間嗎？'
        });
      }

      return res.json({
        type: 'proposal',
        reply:
          parsed.replyMessage ||
          `我幫你整理好了：\n• 時間：${parsed.humanReadableTime}\n• 對象：${parsed.recipient || '自己'}\n• 內容：${parsed.title}\n\n請問這樣沒問題嗎？按「確認建立」我就幫你排程！`,
        proposal: {
          title: parsed.title,
          recipient: parsed.recipient || '自己',
          scheduledAt: parsed.scheduledAtIso,
          humanReadableTime: parsed.humanReadableTime
        }
      });
    }

    return res.json({
      type: 'clarify',
      reply:
        parsed.replyMessage ||
        '請問你想在什麼時候、提醒你做什麼事呢？（例如：下週三早上十點提醒我去繳信用卡卡費）'
    });
  } catch (err) {
    console.error('解析提醒時發生錯誤:', err);
    return res.status(500).json({
      type: 'error',
      reply: '連線 AI 時發生一點狀況，請稍後再試一次。'
    });
  }
});

app.post('/api/reminders', requirePin, (req, res) => {
  const { title, recipient, scheduledAt, humanReadableTime } = req.body || {};
  if (!title || !scheduledAt) {
    return res.status(400).json({ error: '缺少提醒內容或時間。' });
  }

  const items = cleanupExpiredSentReminders(loadReminders());
  const newReminder = {
    id: `rem_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
    title: String(title).trim(),
    recipient: String(recipient || '自己').trim(),
    scheduledAt: String(scheduledAt),
    humanReadableTime: String(humanReadableTime || scheduledAt),
    status: 'pending',
    createdAt: Date.now(),
    sentAt: null
  };

  items.push(newReminder);
  saveReminders(items);

  res.json({
    ok: true,
    reminder: newReminder,
    reply: `已為你建立提醒：「${newReminder.title}」（${newReminder.humanReadableTime}）。時間一到會自動傳送到你的 LINE！`
  });
});

async function sendLinePushMessage(reminder) {
  if (!LINE_CHANNEL_ACCESS_TOKEN || !LINE_USER_ID) {
    throw new Error('尚未設定 LINE_CHANNEL_ACCESS_TOKEN 或 LINE_USER_ID');
  }

  const text = `⏰ 提醒通知\n\n事項：${reminder.title}\n時間：${reminder.humanReadableTime}`;

  const response = await fetch('https://api.line.me/v2/bot/message/push', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${LINE_CHANNEL_ACCESS_TOKEN}`
    },
    body: JSON.stringify({
      to: LINE_USER_ID,
      messages: [
        {
          type: 'text',
          text
        }
      ]
    })
  });

  if (!response.ok) {
    const body = await response.text();
    throw new Error(`LINE 推播失敗 (${response.status}): ${body}`);
  }
}

cron.schedule('* * * * *', async () => {
  let items = loadReminders();
  items = cleanupExpiredSentReminders(items);

  const now = Date.now();
  let changed = false;

  for (const item of items) {
    if (item.status === 'pending') {
      const targetMs = new Date(item.scheduledAt).getTime();
      if (!Number.isNaN(targetMs) && targetMs <= now) {
        try {
          await sendLinePushMessage(item);
          item.status = 'sent';
          item.sentAt = Date.now();
          changed = true;
          console.log(`[已送出] ${item.title} (${item.id})`);
        } catch (err) {
          console.error(`[發送失敗] ${item.id}:`, err.message);
        }
      }
    }
  }

  if (changed) {
    saveReminders(items);
  }
});

app.listen(PORT, () => {
  console.log(`LINE 自動提醒小工具已啟動：http://localhost:${PORT}`);
});
