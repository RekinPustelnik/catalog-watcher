import test from 'node:test';
import assert from 'node:assert/strict';
import { fetchDetails, MAX_DETAILS_PER_RUN } from '../src/details.js';
import { silentLog } from './helpers.js';

const card = (overrides = {}) => async ({ productId }) => {
  if (overrides[productId]) return overrides[productId];
  return { ok: true, item: { id: productId, name: `Produkt ${productId}`, url: `https://www.zalando.pl/${productId}.html`, price: 100, size: 'M', image: null } };
};
const base = { template: {}, baseUrl: 'https://www.zalando.pl/x/', referer: 'https://www.zalando.pl/x/', sleep: async () => {}, delayMs: () => 0, log: silentLog };

test('dociąga szczegóły w podanej kolejności', async () => {
  const r = await fetchDetails({ ...base, ids: ['a', 'b', 'c'], fetchCard: card() });
  assert.deepEqual(r.items.map((i) => i.id), ['a', 'b', 'c']);
  assert.equal(r.failedIds.length + r.notTriedIds.length, 0);
  assert.equal(r.aborted, false);
});

test('limit na run: reszta ID wraca jako nieodpytana', async () => {
  const ids = Array.from({ length: 7 }, (_, i) => `id${i}`);
  const r = await fetchDetails({ ...base, ids, cap: 3, fetchCard: card() });
  assert.deepEqual(r.items.map((i) => i.id), ['id0', 'id1', 'id2']);
  assert.deepEqual(r.notTriedIds, ['id3', 'id4', 'id5', 'id6']);
  assert.ok(MAX_DETAILS_PER_RUN >= 20);
});

test('pojedynczy błąd nie przerywa pozostałych; ID z błędem wraca jako nieudane', async () => {
  const r = await fetchDetails({ ...base, ids: ['a', 'b', 'c'], fetchCard: card({ b: { ok: false, error: 'HTTP 500' } }) });
  assert.deepEqual(r.items.map((i) => i.id), ['a', 'c']);
  assert.deepEqual(r.failedIds, ['b']);
  assert.equal(r.aborted, false);
});

test('trzy porażki z rzędu przerywają; reszta wraca jako nieodpytana', async () => {
  const fail = { ok: false, error: 'HTTP 403' };
  const r = await fetchDetails({ ...base, ids: ['a', 'b', 'c', 'd', 'e'], fetchCard: card({ a: { ok: true, item: { id: 'a', name: 'A', price: 1, url: 'https://www.zalando.pl/a.html' } }, b: fail, c: fail, d: fail }) });
  assert.equal(r.aborted, true);
  assert.deepEqual(r.items.map((i) => i.id), ['a']);
  assert.deepEqual(r.failedIds, ['b', 'c', 'd']);
  assert.deepEqual(r.notTriedIds, ['e']);
});

test('filtry: odrzucone produkty są oddane jako filteredIds, nie jako items', async () => {
  const fetchCard = async ({ productId }) => ({
    ok: true,
    item: { id: productId, name: productId === 'bag' ? 'Torebka' : 'Sukienka', url: `https://www.zalando.pl/${productId}.html`, price: 1 },
  });
  const r = await fetchDetails({ ...base, ids: ['bag', 'dress'], filters: { exclude: ['torebk'] }, fetchCard });
  assert.deepEqual(r.items.map((i) => i.id), ['dress']);
  assert.deepEqual(r.filteredIds, ['bag']);
});

test('pauza między zapytaniami: bez pauzy po ostatnim', async () => {
  let sleeps = 0;
  await fetchDetails({ ...base, ids: ['a', 'b', 'c'], fetchCard: card(), sleep: async () => { sleeps++; } });
  assert.equal(sleeps, 2);
});
