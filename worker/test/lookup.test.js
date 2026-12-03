import test from 'node:test';
import assert from 'node:assert/strict';
import { fmtAddis, forwardedFrom, candidateLinks, lookupForward } from '../src/lookup.js';
import { handleUpdate } from '../src/panel.js';
import { makeDb } from './core_helpers.js';

const T = Math.floor(new Date('2026-12-03T06:12:00Z').getTime() / 1000); // 09:12 Addis

function add(env, row) {
  env.DB.raw.prepare(
    'INSERT INTO queue (created_at,status,name,caption_html,file_ids,source,src_link,posted_at,channel_msg_id,src_at) VALUES (?,?,?,?,?,?,?,?,?,?)',
  ).run(row.created_at ?? T, row.status ?? 'posted', row.name ?? 'Tile cutter 1.20', '<b>x</b>', JSON.stringify(row.file_ids ?? ['f1']),
    row.source ?? 'someshop', row.src_link ?? 'https://t.me/someshop/500', row.posted_at ?? T + 120, row.channel_msg_id ?? null, row.src_at ?? null);
}
const fwdOur = (id) => ({ forward_origin: { type: 'channel', chat: { id: -1001, username: 'rohatools', title: 'ROHA' }, message_id: id } });
const env0 = () => ({ DB: makeDb(), CHANNEL_ID: '@rohatools' });

test('fmtAddis shows Addis time', () => {
  assert.equal(fmtAddis(T), '3 Dec 09:12');
  assert.equal(fmtAddis(0), '');
});

test('forwardedFrom reads new and old Bot API fields, ignores normal messages', () => {
  assert.deepEqual(forwardedFrom(fwdOur(7)), { chatId: -1001, username: 'rohatools', title: 'ROHA', msgId: 7 });
  assert.equal(forwardedFrom({ forward_from_chat: { id: -1009, title: 'Private' }, forward_from_message_id: 3 }).msgId, 3);
  assert.equal(forwardedFrom({ text: 'hi' }), null);
  assert.equal(forwardedFrom({ forward_origin: { type: 'user', sender_user: { id: 5 } } }), null);
});

test('candidateLinks covers album photos and private channels', () => {
  const pub = candidateLinks({ username: 'SomeShop', chatId: -100123, msgId: 12 });
  assert.equal(pub[0], 'https://t.me/someshop/12');
  assert.equal(pub.length, 10);
  assert.equal(pub[9], 'https://t.me/someshop/3');
  assert.equal(candidateLinks({ username: '', chatId: -1003742244165, msgId: 2 })[0], 'https://t.me/c/3742244165/2');
  assert.equal(candidateLinks({ username: 'a', chatId: 1, msgId: 2 }).length, 2);
});

test('post from our channel: source, times and links', async () => {
  const env = env0();
  add(env, { channel_msg_id: 1943, src_at: T - 60 });
  const r = await lookupForward(env, fwdOur(1943));
  assert.match(r, /📦 Tile cutter 1\.20/);
  assert.match(r, /From: @someshop/);
  assert.match(r, /Original post: https:\/\/t\.me\/someshop\/500/);
  assert.match(r, /Supplier posted: 3 Dec 09:11/);
  assert.match(r, /Found by the reader: 3 Dec 09:12/);
  assert.match(r, /Posted on @rohatools: 3 Dec 09:14\nhttps:\/\/t\.me\/rohatools\/1943/);
});

test('album: any photo finds the post, the next post is not mixed up', async () => {
  const env = env0();
  add(env, { channel_msg_id: 100, file_ids: ['a', 'b', 'c'], name: 'Album item' });
  add(env, { channel_msg_id: 103, name: 'Next item', src_link: 'https://t.me/other/9' });
  assert.match(await lookupForward(env, fwdOur(102)), /Album item/);
  assert.match(await lookupForward(env, fwdOur(103)), /Next item/);
  assert.match(await lookupForward(env, fwdOur(99)), /couldn't find/);   // older than our records
});

test('forwarded straight from a supplier channel', async () => {
  const env = env0();
  add(env, { channel_msg_id: 50, src_link: 'https://t.me/someshop/500', status: 'posted' });
  add(env, { src_link: 'https://t.me/c/3742244165/7', source: 'murad tools', status: 'queued', posted_at: null });
  const sup = (u, id, chatId = -100555) => ({ forward_origin: { type: 'channel', chat: { id: chatId, username: u, title: 'Shop' }, message_id: id } });
  assert.match(await lookupForward(env, sup('SomeShop', 502)), /Posted on @rohatools/);           // 3rd photo of their album
  assert.match(await lookupForward(env, sup('someshop', 900)), /from @someshop\. I have not reposted it/);
  const priv = await lookupForward(env, sup(undefined, 7, -1003742244165));
  assert.match(priv, /From: murad tools/);
  assert.match(priv, /Waiting in the queue/);
  assert.equal(await lookupForward(env, { text: 'hello' }), null);
});

test('panel answers a forward from the owner only', async () => {
  const env = { ...env0(), OWNER_ID: '111', REPOSTER_BOT_TOKEN: 'T' };
  add(env, { channel_msg_id: 1943 });
  const sent = [];
  globalThis.fetch = async (url, opts) => { sent.push(JSON.parse(opts.body)); return new Response(JSON.stringify({ ok: true, result: {} })); };
  const upd = (from) => ({ message: { message_id: 1, chat: { id: from, type: 'private' }, from: { id: from }, caption: 'x', ...fwdOur(1943) } });
  await handleUpdate(upd(222), env, {});
  assert.equal(sent.length, 0);
  await handleUpdate(upd(111), env, {});
  assert.equal(sent.length, 1);
  assert.match(sent[0].text, /From: @someshop/);
});

test('robot endpoint: clean photos by channel message, READER_KEY only', async () => {
  const { default: worker } = await import('../src/index.js');
  const env = { ...env0(), READER_KEY: 'rk', IMG_SIGN_KEY: 'sig', PUBLIC_URL: 'https://w.dev' };
  add(env, { channel_msg_id: 200, file_ids: ['m1', 'm2'] });
  env.DB.raw.prepare("UPDATE queue SET clean_file_ids = ? WHERE channel_msg_id = 200").run(JSON.stringify(['c1', 'c2']));
  add(env, { channel_msg_id: 150 }); // older post, no clean copy
  const get = (msg, key = 'rk') => worker.fetch(new Request(`https://w.dev/api/reader/post?msg=${msg}`, { headers: { Authorization: `Bearer ${key}` } }), env, { waitUntil() {} });

  assert.equal((await get(201, 'wrong')).status, 401);
  const { sha256Hex } = await import('../src/util.js');
  env.DB.raw.prepare("INSERT INTO settings (key, value) VALUES ('robot_key_hash', ?)").run(JSON.stringify(await sha256Hex('robot1')));
  assert.equal((await get(201, 'robot1')).status, 200);         // robots' own key
  assert.equal((await get(201, 'robot2')).status, 401);
  const r = await (await get(201)).json();                       // 2nd photo of the album
  assert.equal(r.clean, true);
  assert.equal(r.photos.length, 2);
  assert.match(r.photos[0], /^https:\/\/w\.dev\/img\/c1\?s=[0-9a-f]{32}$/);
  assert.equal((await (await get(150)).json()).clean, false);
  assert.equal((await get(999)).status, 404);
});

test('reader item keeps clean_file_ids only when valid', async () => {
  const { default: worker } = await import('../src/index.js');
  const env = { ...env0(), READER_KEY: 'rk' };
  const post = (body) => worker.fetch(new Request('https://w.dev/api/reader/item', {
    method: 'POST', headers: { Authorization: 'Bearer rk', 'content-type': 'application/json' }, body: JSON.stringify(body),
  }), env, { waitUntil() {} });
  await post({ file_ids: ['w1'], caption_html: 'x', clean_file_ids: ['c1'] });
  await post({ file_ids: ['w2'], caption_html: 'x', clean_file_ids: [5] });
  const rows = env.DB.raw.prepare('SELECT clean_file_ids FROM queue ORDER BY id').all();
  assert.equal(rows[0].clean_file_ids, '["c1"]');
  assert.equal(rows[1].clean_file_ids, null);
});
