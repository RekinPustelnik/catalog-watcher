import test from 'node:test';
import assert from 'node:assert/strict';
import { validateWebhookUrl, buildEmbed, sendAlerts, sendNotice, MAX_ALERTS_PER_WATCH } from '../src/discord.js';
import { silentLog } from './helpers.js';

const watch = { label: 'JC pre-owned', kind: 'preowned', alerts: ['new', 'price_drop'] };
const mk = (n, type = 'new') => ({
  type,
  item: { id: `id${n}`, name: `Botki ${n}`, url: `https://www.zalando.pl/x-${n}.html`, price: 189, size: '38', image: 'https://img01.ztat.net/a.jpg' },
  ...(type === 'price_drop' ? { oldPrice: 250 } : {}),
});
const WEBHOOK = 'https://discord.com/api/webhooks/123/secret-token';

function recorder(statuses = []) {
  const calls = [];
  const queue = [...statuses];
  const fn = async (url, init) => {
    calls.push({ url, body: JSON.parse(init.body) });
    const status = queue.length ? queue.shift() : 204;
    return {
      status, ok: status >= 200 && status < 300,
      headers: { get: () => null },
      json: async () => ({ retry_after: 0.5 }),
    };
  };
  fn.calls = calls;
  return fn;
}

test('validateWebhookUrl akceptuje discord.com i odrzuca resztę, bez ujawniania adresu', () => {
  assert.equal(validateWebhookUrl(WEBHOOK), WEBHOOK);
  for (const bad of ['http://discord.com/api/webhooks/1/x', 'https://evil.example/api/webhooks/1/x', 'https://discord.com/other', 'nie-url']) {
    assert.throws(() => validateWebhookUrl(bad), (err) => !err.message.includes(bad));
  }
});

test('buildEmbed: nowy produkt i spadek ceny', () => {
  const n = buildEmbed(mk(1), watch);
  assert.match(n.title, /🆕 Botki 1/);
  assert.equal(n.url, 'https://www.zalando.pl/x-1.html');
  assert.equal(n.thumbnail.url, 'https://img01.ztat.net/a.jpg');
  assert.equal(n.fields.find((f) => f.name === 'Rozmiar').value, '38');
  assert.equal(n.footer.text, 'JC pre-owned');

  const d = buildEmbed(mk(2, 'price_drop'), watch);
  assert.match(d.title, /📉/);
  assert.match(d.fields[0].value, /−24%/);
});

test('sendAlerts: 12 alertów to dwie wiadomości (10 + 2), z nagłówkiem tylko w pierwszej', async () => {
  const fetchImpl = recorder();
  const alerts = Array.from({ length: 12 }, (_, i) => mk(i));
  const { sent, failed } = await sendAlerts(WEBHOOK, watch, alerts, { fetchImpl, sleep: async () => {}, log: silentLog });
  assert.equal(sent.length, 12);
  assert.equal(failed.length, 0);
  assert.equal(fetchImpl.calls.length, 2);
  assert.equal(fetchImpl.calls[0].body.embeds.length, 10);
  assert.equal(fetchImpl.calls[1].body.embeds.length, 2);
  assert.match(fetchImpl.calls[0].body.content, /nowe: 12/);
  assert.equal(fetchImpl.calls[1].body.content, undefined);
  assert.deepEqual(fetchImpl.calls[0].body.allowed_mentions, { parse: [] });
});

test('sendAlerts: nadmiar ponad limit jest streszczony i liczony jako dostarczony', async () => {
  const fetchImpl = recorder();
  const total = MAX_ALERTS_PER_WATCH + 7;
  const { sent, failed } = await sendAlerts(WEBHOOK, watch, Array.from({ length: total }, (_, i) => mk(i)), { fetchImpl, sleep: async () => {}, log: silentLog });
  assert.equal(sent.length, total);
  assert.equal(failed.length, 0);
  const embeds = fetchImpl.calls.reduce((n, c) => n + c.body.embeds.length, 0);
  assert.equal(embeds, MAX_ALERTS_PER_WATCH);
  assert.match(fetchImpl.calls[0].body.content, new RegExp(`pokazano ${MAX_ALERTS_PER_WATCH} z ${total}`));
});

test('sendAlerts: 429 jest ponawiane po retry_after', async () => {
  const fetchImpl = recorder([429, 204]);
  const waits = [];
  const { sent, failed } = await sendAlerts(WEBHOOK, watch, [mk(1)], { fetchImpl, sleep: async (ms) => waits.push(ms), log: silentLog });
  assert.equal(sent.length, 1);
  assert.equal(failed.length, 0);
  assert.equal(fetchImpl.calls.length, 2);
  assert.deepEqual(waits, [500]);
});

test('sendAlerts: błąd HTTP oznacza alerty jako nieudane', async () => {
  const fetchImpl = recorder([500]);
  const { sent, failed } = await sendAlerts(WEBHOOK, watch, [mk(1), mk(2)], { fetchImpl, sleep: async () => {}, log: silentLog });
  assert.equal(sent.length, 0);
  assert.equal(failed.length, 2);
});

test('sendNotice zwraca false przy błędzie', async () => {
  assert.equal(await sendNotice(WEBHOOK, 'test', { fetchImpl: recorder([500]), sleep: async () => {}, log: silentLog }), false);
  assert.equal(await sendNotice(WEBHOOK, 'test', { fetchImpl: recorder(), sleep: async () => {}, log: silentLog }), true);
});

test('buildEmbed: opis zdjęcia trafia do description, bez opisu pole nie istnieje', () => {
  const withDesc = buildEmbed({ type: 'new', item: { ...mk(1).item, description: 'Czarny botek ze skóry.' } }, watch);
  assert.equal(withDesc.description, 'Czarny botek ze skóry.');
  assert.equal(buildEmbed(mk(1), watch).description, undefined);

  const long = buildEmbed({ type: 'new', item: { ...mk(1).item, description: 'x'.repeat(500) } }, watch);
  assert.ok(long.description.length <= 300);
});
