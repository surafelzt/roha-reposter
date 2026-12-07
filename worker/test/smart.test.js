import { test } from 'node:test';
import assert from 'node:assert/strict';
import { numbersIn, unknownNumbers, scorePosts, stripHtml, checkReply } from '../src/smart.js';

test('numbersIn ignores links and commas', () => {
  assert.deepEqual(numbersIn('8,500 ብር https://t.me/rohatools/2172 call 0989897171, 2 pcs'), ['8500', '0989897171']);
});

test('unknownNumbers catches made-up prices', () => {
  assert.deepEqual(unknownNumbers('8,500 ብር', '- Drill: 8,500 birr'), []);
  assert.deepEqual(unknownNumbers('7,900 ብር', '- Drill: 8,500 birr'), ['7900']);
  assert.deepEqual(unknownNumbers('300mm saw', 'Electric Ring Saw 300mm'), []);
});

test('checkReply', () => {
  assert.equal(checkReply(null, ''), null);
  assert.equal(checkReply({ reply: '' }, ''), null);
  assert.equal(checkReply({ reply: 'Price 999' }, 'Price 100'), null);
  assert.deepEqual(checkReply({ reply: 'ok 100 ✅', answered: true }, '100'), { reply: 'ok 100 ✅', answered: true });
});

test('scorePosts: name beats caption, no duplicates', () => {
  const rows = [
    { name: 'Angle Grinder', caption_html: 'drill bits inside', channel_msg_id: 1, posted_at: 1 },
    { name: 'Bosch Drill', caption_html: '', channel_msg_id: 2, posted_at: 2 },
    { name: 'Bosch Drill', caption_html: '', channel_msg_id: 3, posted_at: 3 },
  ];
  const r = scorePosts(rows, ['drill']);
  assert.equal(r[0].name, 'Bosch Drill');
  assert.equal(r.length, 2);
});

test('stripHtml drops tags and the contact block', () => {
  assert.equal(stripHtml('🔧 <b>Saw</b> &amp; more\n👇 ለማዘዝ 0989897171'), '🔧 Saw & more');
});
