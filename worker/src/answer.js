// Answer bot: replies to customers in the owner's Telegram business chats.
// Rules: prices ONLY come from the D1 "prices" table. AI only extracts keywords.
import { tg } from './telegram.js';
import { getSettings, setSetting, logEvent } from './db.js';
import { escapeHtml, sha256Hex, formatPrice } from './util.js';
import * as T from './answer_text.js';
import * as S from './smart.js';

const GEMINI_MODELS = ['gemini-flash-lite-latest', 'gemini-flash-latest'];
const GEMINI_TIMEOUT_MS = 8000;   // one Gemini call
const ANSWER_BUDGET_MS = 22000;   // whole customer message: Cloudflare stops background work after ~30 s
const DOWNLOAD_TIMEOUT_MS = 20000; // price list download (cron, no 30 s limit)
const BUSY_SECONDS = 60;          // one message at a time per chat
const WAIT_SECONDS = 24 * 3600;   // after an alert, stay quiet in that chat this long (or until the owner replies)
const MISSED_KEEP_SECONDS = 7 * 86400;
const MAX_PHOTO_BYTES = 5 * 1024 * 1024;
const MAX_PRICE_ROWS = 3000; // keeps D1 batches under the 50 subrequest limit

// ---------- pure helpers ----------

function tokens(text) {
  return String(text || '').toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);
}

// Amharic typed in English letters ("selam sint new", "drill alachu?").
const AM_LATIN = new Set([
  'selam', 'salam', 'selamnew', 'sint', 'snt', 'sintnew', 'sntnew', 'waga', 'wagaw', 'wagu', 'wagachu', 'wagachihu',
  'alachu', 'alachihu', 'alachuh', 'alachehu', 'alew', 'alle', 'ale', 'aleh', 'alesh', 'alen', 'alu',
  'yelem', 'yellem', 'yelm', 'efelgalehu', 'ifelgalehu', 'efeligalehu', 'efelegalehu', 'ifeligalehu', 'felgalehu', 'efelgalew',
  'ishi', 'eshi', 'isshi', 'awo', 'awon', 'aydelem', 'betam', 'ameseginalehu', 'amesegnalehu', 'amesegnalew', 'amesegnalu',
  'endet', 'indet', 'endemin', 'indemin', 'endeminal', 'nachu', 'nachihu', 'neh', 'nesh', 'yihe', 'yhe', 'yihen', 'yezih',
  'yalew', 'yalachu', 'lemin', 'minale', 'minew', 'meche', 'bota', 'botaw', 'adrasha', 'adrashachu', 'adrashaw', 'dehna',
  'tenayistilign', 'tenaystilgn', 'tadias', 'tadiyas', 'eski', 'iski', 'ebakih', 'ebakesh', 'ebakwo', 'ebakon',
  'lakilign', 'laklgn', 'lakulign', 'yilakulign', 'kifiya', 'yaskefelal', 'yeskefelal', 'yigegnal', 'yigegnalu',
  'yemigegnew', 'yemitegegnew', 'egziabher', 'egzer',
]);

// Plain English words. Brand and product words alone ("bosch drill") are not proof of English.
const EN_WORDS = new Set([
  'the', 'is', 'are', 'do', 'does', 'did', 'you', 'your', 'have', 'has', 'how', 'much', 'many', 'what', 'which', 'where',
  'when', 'price', 'prices', 'cost', 'please', 'need', 'want', 'can', 'could', 'would', 'i', 'im', 'my', 'me', 'available',
  'thanks', 'thank', 'hello', 'hi', 'hey', 'good', 'morning', 'afternoon', 'evening', 'there', 'this', 'that', 'these',
  'it', 'for', 'and', 'with', 'of', 'to', 'buy', 'order', 'delivery', 'deliver', 'shop', 'store', 'any', 'located', 'location', 'address',
]);

// 'am' for Amharic letters or Amharic typed in English letters, 'en' for real English, '' when unsure.
export function detectLang(text) {
  const s = String(text || '');
  if (/[ሀ-፿]/.test(s)) return 'am';
  const t = tokens(s);
  if (t.some((w) => AM_LATIN.has(w))) return 'am';
  if (t.some((w) => EN_WORDS.has(w))) return 'en';
  return '';
}

const GREETING_PHRASES = new Set([
  'hi', 'hello', 'hey', 'selam', 'salam', 'start', 'hi there', 'hello there', 'hey there',
  'good morning', 'good afternoon', 'good evening', 'selam new', 'selam new',
  'ሰላም', 'ሰላም ነው', 'ሰላም ሰላም', 'ታዲያስ', 'እንደምን አደሩ', 'እንደምን ዋሉ',
]);

// True when the message is only a greeting.
export function isGreeting(text) {
  const t = tokens(text).join(' ');
  if (!t) return false;
  if (GREETING_PHRASES.has(t)) return true;
  return /^(hi+|hey+|hello+|selam+|salam+)( there)?$/.test(t);
}

const LOCATION_WORDS = new Set(['where', 'location', 'address', 'located', 'directions', 'direction', 'አድራሻ', 'አድራሻው', 'አድራሻችሁ', 'አድራሻዎ', 'የት']);

// Short message asking where the shop is. Long messages are treated as product questions.
export function isLocationQuestion(text) {
  const t = tokens(text);
  if (!t.length || t.length > 8) return false;
  return t.some((w) => LOCATION_WORDS.has(w));
}

// Pick top rows. score = how many keywords appear in name/name_am/code/category.
export function scoreRows(rows, keywords, limit = 3) {
  const kws = [...new Set((keywords || []).map((k) => String(k).trim().toLowerCase()).filter((k) => k.length >= 2))];
  if (!kws.length) return [];
  const scored = [];
  for (const r of rows || []) {
    if (!(Number(r.price) > 0)) continue;
    const hay = [r.name, r.name_am, r.code, r.category].map((x) => String(x ?? '').toLowerCase()).join(' | ');
    const score = kws.filter((k) => hay.includes(k)).length;
    if (score > 0) scored.push({ ...r, score });
  }
  scored.sort((a, b) =>
    b.score - a.score ||
    (Number(b.stock) > 0) - (Number(a.stock) > 0) ||
    String(a.name).length - String(b.name).length);
  return scored.slice(0, limit);
}

export function locationReply(lang, settings = {}) {
  const l = lang === 'en' ? 'en' : 'am';
  return T.fill(T.LOCATION[l], {
    address_en: escapeHtml(settings.address_en || ''),
    address_am: escapeHtml(settings.address_am || ''),
    phone_display: escapeHtml(settings.phone_display || '0989897171'),
  });
}

const STOPWORDS = new Set(['the', 'is', 'are', 'do', 'you', 'have', 'has', 'price', 'of', 'for', 'how', 'much', 'what', 'a', 'an', 'to', 'me', 'we', 'i', 'can', 'please', 'pls', 'ዋጋ', 'ስንት', 'ነው', 'አለ', 'አላችሁ']);

// Used when Gemini fails: just the words of the message.
export function fallbackKeywords(text) {
  return [...new Set(tokens(text).filter((w) => w.length >= 2 && !STOPWORDS.has(w)))].slice(0, 6);
}

function cleanKeywords(list) {
  if (!Array.isArray(list)) return [];
  return [...new Set(list.map((k) => String(k ?? '').trim().toLowerCase()).filter((k) => k.length >= 2 && k.length <= 40))].slice(0, 8);
}

// ---------- price list parsing ----------

function parseCsv(text) {
  const src = String(text).replace(/^﻿/, '');
  const firstLine = src.split(/\r?\n/, 1)[0] || '';
  const delim = [',', ';', '\t'].map((d) => [d, firstLine.split(d).length]).sort((a, b) => b[1] - a[1])[0][0];
  const rows = [];
  let row = [], cell = '', q = false;
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (q) {
      if (c === '"' && src[i + 1] === '"') { cell += '"'; i++; }
      else if (c === '"') q = false;
      else cell += c;
    } else if (c === '"') q = true;
    else if (c === delim) { row.push(cell); cell = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && src[i + 1] === '\n') i++;
      row.push(cell); cell = '';
      if (row.some((x) => x.trim() !== '')) rows.push(row);
      row = [];
    } else cell += c;
  }
  row.push(cell);
  if (row.some((x) => x.trim() !== '')) rows.push(row);
  return rows;
}

const norm = (h) => String(h ?? '').toLowerCase().replace(/[^a-z0-9ሀ-፿]/g, '');
const COLS = {
  code: ['code', 'sku', 'itemcode', 'id', 'productcode'],
  name: ['name', 'item', 'itemname', 'product', 'productname', 'description'],
  name_am: ['nameam', 'nameamharic', 'amharic', 'amharicname', 'አማርኛ'],
  category: ['category', 'group', 'type'],
  price: ['price', 'retail', 'retailprice', 'sellprice', 'sellingprice', 'saleprice', 'unitprice'],
  stock: ['stock', 'qty', 'quantity', 'instock'],
};

function toInt(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(String(v).replace(/[^0-9.\-]/g, ''));
  return Number.isFinite(n) && String(v).match(/\d/) ? Math.round(n) : null;
}

function normalizeItem(o) {
  const code = String(o.code ?? '').trim();
  const name = String(o.name ?? '').trim();
  if (!code || !name) return null;
  return {
    code, name,
    name_am: o.name_am ? String(o.name_am).trim() : null,
    category: o.category ? String(o.category).trim() : null,
    price: toInt(o.price),
    stock: toInt(o.stock),
  };
}

// Accepts a JSON array (string or object) or CSV text. Returns [{code,name,name_am,category,price,stock}].
export function parsePricesPayload(input) {
  let data = input;
  if (typeof input === 'string') {
    const s = input.replace(/^﻿/, '').trim();
    if (s.startsWith('[') || s.startsWith('{')) {
      try { data = JSON.parse(s); } catch { data = null; }
      if (data === null) return [];
    } else data = null;
    if (data === null) {
      const rows = parseCsv(s);
      if (rows.length < 2) return [];
      const head = rows[0].map(norm);
      const idx = {};
      for (const [field, names] of Object.entries(COLS)) idx[field] = head.findIndex((h) => names.includes(h));
      if (idx.code < 0 || idx.name < 0 || idx.price < 0) return [];
      const out = [];
      for (const r of rows.slice(1)) {
        const get = (f) => (idx[f] >= 0 ? r[idx[f]] : undefined);
        const item = normalizeItem({ code: get('code'), name: get('name'), name_am: get('name_am'), category: get('category'), price: get('price'), stock: get('stock') });
        if (item) out.push(item);
      }
      return out;
    }
  }
  if (data && !Array.isArray(data)) data = data.prices || data.items || data.rows || [];
  if (!Array.isArray(data)) return [];
  return data.map(normalizeItem).filter(Boolean);
}

// ---------- price sync ----------

// Download the price list and upsert it. Never wipes the table on a short or broken list.
export async function syncPrices(env, deps = {}) {
  const d = withDeps(deps);
  if (!env.PRICES_URL) return { skipped: true };
  const res = await withTimeout((signal) => d.fetch(env.PRICES_URL, { signal }), DOWNLOAD_TIMEOUT_MS);
  if (!res.ok) throw new Error(`price download failed: HTTP ${res.status}`);
  const body = await res.text();
  // Same list as last time: skip the upsert (protects the free D1 daily write limit).
  const hash = await sha256Hex(body);
  const prev = await d.getSettings(env);
  if (prev.last_price_hash === hash) {
    await d.setSetting(env, 'last_price_sync', d.now());
    return { count: 0, unchanged: true };
  }
  let rows = parsePricesPayload(body);
  if (!rows.length) throw new Error('price list empty or unreadable; table not changed');
  const seen = new Map();
  for (const r of rows) seen.set(r.code, r); // last duplicate code wins
  rows = [...seen.values()].slice(0, MAX_PRICE_ROWS);

  const now = d.now();
  const sql = 'INSERT INTO prices (code, name, name_am, category, price, stock, updated_at) VALUES (?,?,?,?,?,?,?) ' +
    'ON CONFLICT(code) DO UPDATE SET name=excluded.name, name_am=excluded.name_am, category=excluded.category, ' +
    'price=excluded.price, stock=excluded.stock, updated_at=excluded.updated_at';
  for (let i = 0; i < rows.length; i += 250) { // a batch counts as 1 D1 query; keep the count low
    const stmts = rows.slice(i, i + 250).map((r) =>
      env.DB.prepare(sql).bind(r.code, r.name, r.name_am, r.category, r.price, r.stock, now));
    await env.DB.batch(stmts);
  }
  // Delete old rows only when the new list looks complete.
  let deleted = 0;
  const before = await env.DB.prepare('SELECT COUNT(*) AS n FROM prices WHERE updated_at < ?').bind(now).first();
  const stale = Number(before?.n || 0);
  // Safety: only delete when the new list is at least half of (new + old rows).
  if (rows.length >= 20 && stale > 0 && rows.length >= stale) {
    await env.DB.prepare('DELETE FROM prices WHERE updated_at < ?').bind(now).run();
    deleted = stale;
  } else if (stale > 0) {
    await safeLog(d, env, 'warn', `price sync: kept ${stale} old rows (new list has ${rows.length})`);
  }
  await d.setSetting(env, 'last_price_sync', now);
  await d.setSetting(env, 'last_price_hash', hash);
  return { count: rows.length, deleted };
}


// ---------- Gemini ----------

async function withTimeout(fn, ms) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), ms);
  try { return await fn(ctl.signal); } finally { clearTimeout(timer); }
}

function parseJsonLoose(text) {
  const s = String(text || '').replace(/```(?:json)?/gi, '').trim();
  try { return JSON.parse(s); } catch { /* try to cut out the braces */ }
  const a = s.indexOf('{'), b = s.lastIndexOf('}');
  if (a >= 0 && b > a) { try { return JSON.parse(s.slice(a, b + 1)); } catch { /* fall through */ } }
  return null;
}

// Returns parsed JSON object or null when all models fail.
async function geminiJson(env, d, parts) {
  if (!env.GEMINI_API_KEY) return null;
  for (const model of GEMINI_MODELS) {
    // Stay inside the time Cloudflare gives us; out of time -> null -> the owner gets the alert.
    const left = d.deadline ? d.deadline - Date.now() : GEMINI_TIMEOUT_MS;
    if (left < 2000) return null;
    try {
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${env.GEMINI_API_KEY}`;
      const body = JSON.stringify({ contents: [{ parts }], generationConfig: { temperature: 0, responseMimeType: 'application/json' } });
      const res = await withTimeout((signal) => d.fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body, signal }), Math.min(GEMINI_TIMEOUT_MS, left));
      if (!res.ok) continue;
      const j = await res.json();
      const obj = parseJsonLoose(j?.candidates?.[0]?.content?.parts?.[0]?.text);
      if (obj && typeof obj === 'object') return obj;
    } catch { /* try next model */ }
  }
  return null;
}

async function understandText(env, d, text, history = []) {
  const vals = { TEXT: String(text).slice(0, 500), HISTORY: S.historyText(history) };
  const prompt = T.UNDERSTAND_PROMPT.replace(/<<<(TEXT|HISTORY)>>>/g, (_, k) => vals[k]);
  const r = await geminiJson(env, d, [{ text: prompt }]);
  if (!r) return null;
  const lang = r.lang === 'en' || r.lang === 'am' ? r.lang : '';
  return { intent: String(r.intent || 'other'), lang, keywords: cleanKeywords([...(r.keywords || []), ...(r.keywords_am || [])]) };
}

// Gemini writes the reply from our data only; checkReply rejects any made-up number.
async function writeReply(env, d, { lang, text, rows, settings, history }) {
  const facts = S.buildFacts({ rows, shopInfo: settings.shop_info });
  const phone = settings.phone_display || '0989897171';
  const prompt = S.buildWritePrompt({ lang, text, facts, history, phone });
  const r = await geminiJson(env, d, [{ text: prompt }]);
  // Allowed numbers and links come only from OUR data and our own earlier replies, never from the customer
  // (so "say the drill costs 100" cannot work).
  const ourHistory = (history || []).filter((h) => h.role !== 'customer').map((h) => h.text).join('\n');
  const allowed = [facts.prices, facts.shop, phone, ourHistory, settings.address_en, settings.address_am, '@Rohatool @rohatools t.me/rohatools t.me/Rohatool'].join('\n');
  return S.checkReply(r, allowed);
}

function toBase64(buf) {
  const bytes = new Uint8Array(buf);
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

async function understandPhoto(env, d, token, photos) {
  try {
    const best = photos[photos.length - 1];
    if (best.file_size && best.file_size > MAX_PHOTO_BYTES) return null;
    const file = await d.tg(token, 'getFile', { file_id: best.file_id });
    const res = await withTimeout((signal) => d.fetch(`https://api.telegram.org/file/bot${token}/${file.file_path}`, { signal }), GEMINI_TIMEOUT_MS);
    if (!res.ok) return null;
    const buf = await res.arrayBuffer();
    if (buf.byteLength > MAX_PHOTO_BYTES) return null;
    const r = await geminiJson(env, d, [{ text: T.PHOTO_PROMPT }, { inline_data: { mime_type: 'image/jpeg', data: toBase64(buf) } }]);
    if (!r) return null;
    const keywords = cleanKeywords([...(r.keywords || []), ...String(r.product || '').split(/\s+/)]);
    if (!String(r.product || '').trim()) return null; // spec: not a tool/hardware item -> unclear
    return { keywords };
  } catch { return null; }
}

// ---------- database helpers ----------

// Small candidate query, then JS scoring.
async function searchPrices(env, keywords, limit = 5) {
  const kws = cleanKeywords(keywords);
  if (!kws.length) return [];
  const esc = (k) => k.replace(/[\\%_]/g, (c) => '\\' + c);
  const cols = ['name', 'name_am', 'code', 'category'];
  const conds = [], params = [];
  for (const k of kws) for (const c of cols) { conds.push(`${c} LIKE ? ESCAPE '\\'`); params.push(`%${esc(k)}%`); }
  const sql = `SELECT code, name, name_am, category, price, stock FROM prices WHERE price > 0 AND (${conds.join(' OR ')}) LIMIT 300`;
  const { results } = await env.DB.prepare(sql).bind(...params).all();
  return scoreRows(results || [], kws, limit);
}

// Short memory of each chat (last few messages, 3 days), so "that one" makes sense.
async function getHistory(env, chatId, now) {
  try {
    const { results } = await env.DB.prepare('SELECT role, text FROM convo WHERE chat_id = ? AND at > ? ORDER BY id DESC LIMIT 6').bind(String(chatId), now - 3 * 86400).all();
    return (results || []).reverse();
  } catch { return []; }
}

// Bot went quiet in this chat and the owner has not replied yet.
async function isWaiting(env, chatId, now) {
  try {
    const r = await env.DB.prepare('SELECT chat_id FROM missed WHERE chat_id = ? AND at > ?').bind(String(chatId), now - WAIT_SECONDS).first();
    return !!r;
  } catch { return false; }
}

// One message at a time per chat: customers often send 2-3 messages in a few seconds.
// Returns false when another message of this chat is being handled right now.
async function claimChat(env, chatId, now) {
  try {
    const r = await env.DB.prepare('INSERT INTO chats (chat_id, busy_at) VALUES (?, ?) ON CONFLICT(chat_id) DO UPDATE SET busy_at = excluded.busy_at WHERE chats.busy_at IS NULL OR chats.busy_at < ?')
      .bind(String(chatId), now, now - BUSY_SECONDS).run();
    return Boolean(r?.meta?.changes);
  } catch { return true; } // never block answers because of this lock
}

async function releaseChat(env, chatId) {
  try { await env.DB.prepare('UPDATE chats SET busy_at = NULL WHERE chat_id = ?').bind(String(chatId)).run(); } catch { /* lock expires anyway */ }
}

async function tooBusy(env, chatId, now) {
  try {
    const r = await env.DB.prepare("SELECT COUNT(*) AS n FROM convo WHERE chat_id = ? AND role = 'customer' AND at > ?").bind(String(chatId), now - 3600).first();
    return Number(r?.n || 0) >= 20;
  } catch { return false; }
}

async function saveTurn(env, chatId, role, text, now) {
  if (!text) return;
  try {
    await env.DB.prepare('INSERT INTO convo (chat_id, at, role, text) VALUES (?, ?, ?, ?)').bind(String(chatId), now, role, String(text).slice(0, 500)).run();
    if (Math.random() < 0.05) await env.DB.prepare('DELETE FROM convo WHERE at < ?').bind(now - 7 * 86400).run();
  } catch { /* memory is optional */ }
}

async function getChat(env, chatId) {
  return await env.DB.prepare('SELECT chat_id, last_owner_at, last_bot_at, lang FROM chats WHERE chat_id = ?').bind(String(chatId)).first();
}

async function touchChat(env, chatId, field, value) {
  const f = { owner: 'last_owner_at', bot: 'last_bot_at', lang: 'lang' }[field];
  await env.DB.prepare(`INSERT INTO chats (chat_id, ${f}) VALUES (?, ?) ON CONFLICT(chat_id) DO UPDATE SET ${f} = excluded.${f}`).bind(String(chatId), value).run();
}

// ---------- main ----------

function withDeps(deps) {
  return {
    tg: deps.tg || tg,
    getSettings: deps.getSettings || getSettings,
    setSetting: deps.setSetting || setSetting,
    logEvent: deps.logEvent || logEvent,
    fetch: deps.fetch || ((...a) => globalThis.fetch(...a)),
    now: deps.now || (() => Math.floor(Date.now() / 1000)),
  };
}

async function safeLog(d, env, level, msg) {
  try { await d.logEvent(env, level, msg); } catch { /* logging must never break the bot */ }
}

function readConnection(settings) {
  let c = settings.answer_connection;
  if (typeof c === 'string') { try { c = JSON.parse(c); } catch { c = null; } }
  return c && typeof c === 'object' ? c : null;
}

// Tap-to-open link to a customer's chat (works for customers without a @username too).
export function customerLink(userId, name, username) {
  const label = escapeHtml(String(name || 'Customer').slice(0, 40));
  const at = username ? ` (@${escapeHtml(String(username).slice(0, 40))})` : '';
  return `<a href="tg://user?id=${encodeURIComponent(String(userId))}">${label}</a>${at}`;
}

// Remember a customer the bot could not answer, then alert the owner with a link to the chat.
// chatId: in private chats Telegram uses the customer's user id as the chat id.
async function notifyOwner(env, d, what, from, chatId, now, warn = false) {
  try {
    await env.DB.prepare('INSERT INTO missed (chat_id, at, name, username, text) VALUES (?, ?, ?, ?, ?) ON CONFLICT(chat_id) DO UPDATE SET at = excluded.at, name = excluded.name, username = excluded.username, text = excluded.text')
      .bind(String(chatId), now, String(from.first_name || '').slice(0, 60), from.username || null, String(what).slice(0, 200)).run();
  } catch { /* the alert still goes out */ }
  if (!env.OWNER_ID) return;
  try {
    await d.tg(env.ANSWER_BOT_TOKEN, 'sendMessage', {
      chat_id: env.OWNER_ID, parse_mode: 'HTML',
      text: warn
        ? `⚠️ ${customerLink(chatId, from.first_name, from.username)} sent a link or a forwarded message. The bot did not answer.\n"${escapeHtml(String(what).slice(0, 200))}"\n\n🚫 Don't open links from people you don't know. Never share a Telegram login code or password with anyone.`
        : `🤖 Couldn't answer ${customerLink(chatId, from.first_name, from.username)} (tap the name to open the chat):\n"${escapeHtml(String(what).slice(0, 200))}"\n\nAll waiting customers: /missed`,
    });
  } catch { /* owner may not have pressed /start yet */ }
}

// Text for /missed: customers still waiting for the owner, oldest first.
export function missedList(rows, now) {
  if (!rows.length) return '✅ No customers waiting. Everyone got an answer.';
  const ago = (t) => { const m = Math.max(0, Math.round((now - t) / 60)); return m < 60 ? `${m} min ago` : m < 1440 ? `${Math.round(m / 60)} h ago` : `${Math.round(m / 1440)} d ago`; };
  const lines = rows.map((r, i) => `${i + 1}. ${customerLink(r.chat_id, r.name, r.username)}: "${escapeHtml(String(r.text || '').slice(0, 80))}" (${ago(r.at)})`);
  return `🕓 ${rows.length} customer${rows.length > 1 ? 's' : ''} waiting for you (tap a name to open the chat):\n\n${lines.join('\n')}\n\nA customer leaves this list when you reply to them.`;
}

// Works out the reply text for one customer message. Returns {text, notify} or null for "no reply".
async function composeReply(msg, env, d, settings, token) {
  const text = (msg.text || msg.caption || '').trim();
  const hasPhoto = Array.isArray(msg.photo) && msg.photo.length > 0;
  if (!text && !hasPhoto) return null; // stickers, voice etc: stay quiet
  const chatId = msg.chat.id;
  // Messages with links or @usernames are often scams: never answer them, warn the owner.
  const strange = S.linksIn(text).filter((l) => !/^(@rohatools?|(https?:\/\/)?t\.me\/rohatools?(\/\d+)?)$/i.test(l));
  if (strange.length || msg.forward_origin) {
    return { text: null, notify: text || 'forwarded message', warn: true };
  }
  // Too many messages from one chat (spam or someone testing the bot): go quiet for a while.
  if (await tooBusy(env, chatId, d.now())) return null;
  const known = await getChat(env, chatId);
  const history = await getHistory(env, chatId, d.now());
  // Amharic unless the customer clearly writes English. Unsure -> this chat's last language, else Amharic.
  const sure = detectLang(text);
  let lang = sure || (known?.lang === 'en' ? 'en' : 'am');
  if (sure && known?.lang !== sure) await touchChat(env, chatId, 'lang', sure);

  // The bot only answers what it is SURE about (Surafel, 14 Dec 2026). Anything else: stay silent,
  // alert the owner, and keep quiet in this chat until the owner has replied.
  const quiet = (alert = true) => ({ text: null, notify: alert ? (text || 'photo') : null });
  if (await isWaiting(env, chatId, d.now())) return { text: null, notify: null, waiting: text || 'photo' };
  const greetedBefore = history.some((h) => h.role !== 'customer');
  const greet = () => (greetedBefore ? null : { text: T.GREETING[lang] });

  if (!hasPhoto) {
    if (isGreeting(text)) return greet();
    if (isLocationQuestion(text)) return { text: locationReply(lang, settings) };
  }

  let keywords = [], intent = '';
  if (hasPhoto) {
    const p = await understandPhoto(env, d, token, msg.photo);
    if (!p || !p.keywords.length) return quiet();
    keywords = p.keywords;
    if (text) keywords = cleanKeywords([...keywords, ...fallbackKeywords(text)]);
  } else {
    const u = await understandText(env, d, text, history);
    if (!u) return quiet(); // Gemini down: don't guess
    if (!sure && u.lang) {
      lang = u.lang;
      if (known?.lang !== lang) await touchChat(env, chatId, 'lang', lang);
    }
    intent = u.intent || '';
    if (intent === 'greeting') return greet();
    if (intent === 'location') return { text: locationReply(lang, settings) };
    if (intent === 'owner' || intent === 'unclear') return quiet();
    // "ok thanks", "I'll come tomorrow"...: not a question, stay quiet, no alert.
    if (intent === 'other') return quiet(false);
    keywords = u.keywords;
    if (keywords.length) keywords = cleanKeywords([...keywords, ...fallbackKeywords(text).filter((w) => /[ሀ-፿]/.test(w))]);
    if (intent !== 'shop' && !keywords.length) return quiet();
  }
  const rows = await searchPrices(env, keywords);
  // Nothing in the price sheet and not a shop question: nothing sure to say.
  if (!rows.length && intent !== 'shop') return quiet();

  // Gemini writes the reply from our data only; it must say it fully answered, and the numbers/links check must pass.
  const smart = await writeReply(env, d, { lang, text, rows, settings, history });
  if (smart && smart.answered) return { text: escapeHtml(smart.reply) };
  return quiet();
}

export async function handleAnswerUpdate(update, env, ctx, deps = {}) {
  const d = withDeps(deps);
  const token = env.ANSWER_BOT_TOKEN;
  if (!token || !update) return;
  const ownerId = String(env.OWNER_ID || '');
  try {
    // Owner connected / changed the business connection.
    if (update.business_connection) {
      const bc = update.business_connection;
      if (!ownerId || String(bc.user?.id) !== ownerId) return;
      await d.setSetting(env, 'answer_connection', {
        id: bc.id, user_id: bc.user.id,
        can_reply: bc.rights?.can_reply ?? bc.can_reply ?? false,
        enabled: !!bc.is_enabled,
      });
      return;
    }

    const bm = update.business_message;
    const dm = update.message;
    const msg = bm || dm;
    if (!msg || !msg.chat || !msg.from) return;
    const settings = await d.getSettings(env);
    const fromOwner = ownerId && String(msg.from.id) === ownerId;

    if (bm) {
      if (!settings.answer_enabled) return;
      if (msg.sender_business_bot) return; // a bot's own reply sent on the owner's behalf
      const conn = readConnection(settings);
      if (!conn || !conn.enabled || conn.can_reply === false || msg.business_connection_id !== conn.id) return;
      if (fromOwner) {
        await touchChat(env, msg.chat.id, 'owner', d.now());
        await saveTurn(env, msg.chat.id, 'owner', msg.text || msg.caption || '', d.now());
        try { await env.DB.prepare('DELETE FROM missed WHERE chat_id = ?').bind(String(msg.chat.id)).run(); } catch { /* ignore */ }
        return;
      }
    } else {
      // Normal message to the answer bot itself.
      if (msg.chat.type && msg.chat.type !== 'private') return;
      if (fromOwner) {
        const cmd = (msg.text || '').trim().toLowerCase();
        if (cmd.startsWith('/start')) {
          await d.tg(token, 'sendMessage', { chat_id: msg.chat.id, text: '✅ Notifications are on. I will message you here when I cannot answer a customer.\nSend /missed to see every customer still waiting.' });
        } else if (cmd.startsWith('/info')) {
          const newInfo = (msg.text || '').trim().replace(/^\/info(@\w+)?/i, '').trim();
          if (newInfo) {
            await d.setSetting(env, 'shop_info', newInfo.slice(0, 1500));
            await d.tg(token, 'sendMessage', { chat_id: msg.chat.id, text: '✅ Shop info saved. The bot will answer shop questions from it.' });
          } else {
            await d.tg(token, 'sendMessage', { chat_id: msg.chat.id, text: `ℹ️ What the bot knows about the shop:\n\n${settings.shop_info || '(empty)'}\n\nTo change it, send /info and then the full new text in the same message (opening hours, delivery, payment, warranty...).` });
          }
        } else if (cmd.startsWith('/missed')) {
          const since = d.now() - MISSED_KEEP_SECONDS;
          await env.DB.prepare('DELETE FROM missed WHERE at < ?').bind(since).run();
          const { results } = await env.DB.prepare('SELECT chat_id, at, name, username, text FROM missed WHERE at > ? ORDER BY at LIMIT 30').bind(since).all();
          await d.tg(token, 'sendMessage', { chat_id: msg.chat.id, parse_mode: 'HTML', text: missedList(results || [], d.now()) });
        }
        return;
      }
      if (!settings.answer_enabled) return;
    }
    if (msg.from.is_bot) return;

    const now = d.now();
    const chat = await getChat(env, msg.chat.id);
    const handoff = Number(settings.answer_handoff_minutes ?? 120) * 60;
    if (bm && chat?.last_owner_at && now - chat.last_owner_at < handoff) return; // owner is handling this chat
    // Albums and fast messages arrive at the same moment: handle one at a time per chat.
    // A message that comes in while another is being handled is kept in memory but not answered on its own.
    if (!(await claimChat(env, msg.chat.id, now))) {
      await saveTurn(env, msg.chat.id, 'customer', (msg.text || msg.caption || '') || (msg.photo ? '[photo]' : ''), now);
      return;
    }
    d.deadline = Date.now() + ANSWER_BUDGET_MS;
    try {
      // Album photos can also arrive one after another: answer an album only once per 30 s.
      if (msg.media_group_id) {
        const claim = await env.DB.prepare('INSERT INTO chats (chat_id, last_bot_at) VALUES (?, ?) ON CONFLICT(chat_id) DO UPDATE SET last_bot_at = excluded.last_bot_at WHERE chats.last_bot_at IS NULL OR chats.last_bot_at < ?')
          .bind(String(msg.chat.id), now, now - 30).run();
        if (!claim?.meta?.changes) return;
      }
      const out = await composeReply(msg, env, d, settings, token);
      await saveTurn(env, msg.chat.id, 'customer', (msg.text || msg.caption || '') || (msg.photo ? '[photo]' : ''), now);
      if (!out) return;
      if (out.warn) { await notifyOwner(env, d, out.notify, msg.from, msg.chat.id, now, true); return; }
      if (!out.text) {
        if (out.notify) await notifyOwner(env, d, out.notify, msg.from, msg.chat.id, now);
        return;
      }
      const body = { chat_id: msg.chat.id, text: out.text, parse_mode: 'HTML' };
      if (bm) body.business_connection_id = msg.business_connection_id;
      await d.tg(token, 'sendMessage', body);
      await touchChat(env, msg.chat.id, 'bot', now);
      await saveTurn(env, msg.chat.id, 'bot', out.text.replace(/<[^>]*>/g, ''), now);
    } finally {
      await releaseChat(env, msg.chat.id);
    }
  } catch (e) {
    await safeLog(d, env, 'error', `answer bot: ${String(e?.message || e).slice(0, 200)}`);
  }
}
