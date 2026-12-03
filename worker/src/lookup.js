// The owner forwards a post to @Rohareposterbot and asks: where did this come from?
// Works for posts in our channel (made by this system) and for posts forwarded straight from a supplier channel.

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

// Unix seconds -> "3 Dec 09:14" in Addis Ababa time (UTC+3).
export function fmtAddis(sec) {
  const n = Number(sec);
  if (!n) return '';
  const d = new Date(n * 1000 + 3 * 3600 * 1000);
  const p = (x) => String(x).padStart(2, '0');
  return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}`;
}

// The channel a forwarded message came from, or null (new Bot API field, then the old one).
export function forwardedFrom(msg) {
  const o = msg?.forward_origin;
  const chat = o?.type === 'channel' ? o.chat : msg?.forward_from_chat;
  const msgId = o?.type === 'channel' ? o.message_id : msg?.forward_from_message_id;
  if (!chat || !msgId) return null;
  return { chatId: chat.id, username: String(chat.username || ''), title: String(chat.title || ''), msgId: Number(msgId) };
}

function isOurChannel(f, channelId) {
  const c = String(channelId || '');
  if (c.startsWith('@')) return f.username.toLowerCase() === c.slice(1).toLowerCase();
  return c !== '' && String(f.chatId) === c;
}

// Links the reader would have saved for this supplier post. An album is saved under its first
// photo's id, so a forwarded later photo is matched by the 9 ids before it too.
export function candidateLinks(f) {
  const base = f.username
    ? `https://t.me/${f.username}/`
    : `https://t.me/c/${String(Math.abs(Number(f.chatId))).replace(/^100/, '')}/`;
  const out = [];
  for (let i = 0; i < 10 && f.msgId - i > 0; i++) out.push((base + (f.msgId - i)).toLowerCase());
  return out;
}

function channelLink(channelId, msgId) {
  const c = String(channelId || '');
  return c.startsWith('@') ? `https://t.me/${c.slice(1)}/${msgId}` : '';
}

function sourceName(row) {
  const m = /^https:\/\/t\.me\/([A-Za-z][A-Za-z0-9_]{3,31})\//.exec(row.src_link || '');
  return m ? '@' + m[1] : (row.source || 'unknown');
}

const STATUS = {
  queued: 'Waiting in the queue to be posted',
  pending_approval: 'Waiting for your ✅ approval',
  skipped: 'Skipped (not posted)',
  failed: 'Failed to post',
};

export function describe(row, env) {
  const lines = [`📦 ${row.name || 'Item'}`, `From: ${sourceName(row)}`];
  if (row.src_link) lines.push(`Original post: ${row.src_link}`);
  if (row.src_at) lines.push(`Supplier posted: ${fmtAddis(row.src_at)}`);
  lines.push(`Found by the reader: ${fmtAddis(row.created_at)}`);
  if (row.status === 'posted') {
    const link = channelLink(env.CHANNEL_ID, row.channel_msg_id);
    lines.push(`Posted on ${env.CHANNEL_ID}: ${fmtAddis(row.posted_at)}${link ? '\n' + link : ''}`);
  } else {
    lines.push(STATUS[row.status] || `Status: ${row.status}`);
  }
  return lines.join('\n');
}

// The posted row that holds channel message msgId. channel_msg_id is an album's first message; the rest follow it.
export async function findPosted(env, msgId) {
  const row = await env.DB.prepare(
    "SELECT * FROM queue WHERE status = 'posted' AND channel_msg_id <= ? AND channel_msg_id > ? ORDER BY channel_msg_id DESC LIMIT 1",
  ).bind(msgId, msgId - 10).first();
  if (!row) return null;
  let n = 1;
  try { n = JSON.parse(row.file_ids).length || 1; } catch { /* keep 1 */ }
  return msgId - row.channel_msg_id < n ? row : null;
}

// Reply text for a forwarded message, or null when the message is not a forward from a channel.
export async function lookupForward(env, msg) {
  const f = forwardedFrom(msg);
  if (!f) return null;
  let row = null;
  if (isOurChannel(f, env.CHANNEL_ID)) {
    row = await findPosted(env, f.msgId);
    if (!row) {
      return "🔎 I couldn't find this post in my records.\nIt was probably posted before 18 Nov (old reposter) or posted by hand.";
    }
    return describe(row, env);
  }
  const links = candidateLinks(f);
  row = await env.DB.prepare(
    `SELECT * FROM queue WHERE lower(src_link) IN (${links.map(() => '?').join(',')}) ORDER BY id DESC LIMIT 1`,
  ).bind(...links).first();
  const who = f.username ? '@' + f.username : (f.title || 'that channel');
  if (!row) return `🔎 This post is from ${who}. I have not reposted it.`;
  return describe(row, env);
}
