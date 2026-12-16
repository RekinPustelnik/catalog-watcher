import test from 'node:test';
import assert from 'node:assert/strict';
import { pickSweepIds, sweepDetails } from '../src/sweep.js';

const silent = { log() {}, warn() {} };
const card = (id, price) => ({ ok: true, item: { id, name: `Produkt ${id}`, price, url: `https://www.zalando.pl/x-${id}.html`, size: null, image: null } });

test('pickSweepIds: nieznane najpierw, potem od najdawniej sprawdzonych, w granicach budżetu', () => {
  const prev = {
    'a-1': { pricedAt: '2026-12-10' },
    'b-2': { pricedAt: '2026-12-01' },
    'c-3': {},
    'd-4': { pricedAt: '2026-12-15' },
  };
  assert.deepEqual(pickSweepIds(['d-4', 'new-1', 'a-1', 'b-2', 'c-3'], prev, 10), ['new-1', 'c-3', 'b-2', 'a-1', 'd-4']);
  assert.deepEqual(pickSweepIds(['d-4', 'new-1', 'a-1', 'b-2', 'c-3'], prev, 2), ['new-1', 'c-3']);
  assert.deepEqual(pickSweepIds([], prev, 5), []);
});

test('sweepDetails: zbiera szczegóły, liczy błędy i nie przerywa po pojedynczej porażce', async () => {
  const fetchCard = async ({ productId }) => (productId === 'b-2' ? { ok: false, error: 'HTTP 500' } : card(productId, 10));
  const r = await sweepDetails({ ids: ['a-1', 'b-2', 'c-3'], template: {}, baseUrl: 'https://www.zalando.pl/', sleep: async () => {}, delayMs: () => 0, log: silent, fetchCard });
  assert.deepEqual(r.items.map((i) => i.id), ['a-1', 'c-3']);
  assert.deepEqual(r.attemptedIds, ['a-1', 'b-2', 'c-3']);
  assert.equal(r.failures, 1);
  assert.equal(r.aborted, false);
});

test('sweepDetails: po 3 porażkach z rzędu przerywa (blokada), reszta nie jest tykana', async () => {
  let calls = 0;
  const fetchCard = async () => { calls++; return { ok: false, error: 'HTTP 403' }; };
  const r = await sweepDetails({ ids: ['a-1', 'b-2', 'c-3', 'd-4', 'e-5'], template: {}, baseUrl: 'https://www.zalando.pl/', sleep: async () => {}, delayMs: () => 0, log: silent, fetchCard });
  assert.equal(calls, 3);
  assert.equal(r.aborted, true);
  assert.deepEqual(r.attemptedIds, ['a-1', 'b-2', 'c-3']);
});

test('sweepDetails: filtr "exclude" odrzuca produkty po nazwie, ale zlicza je jako sprawdzone', async () => {
  const fetchCard = async ({ productId }) => card(productId, 10);
  const r = await sweepDetails({
    ids: ['a-1', 'b-2'], template: {}, baseUrl: 'https://www.zalando.pl/', sleep: async () => {}, delayMs: () => 0, log: silent, fetchCard,
    filters: { exclude: ['b-2'] },
  });
  assert.deepEqual(r.items.map((i) => i.id), ['a-1']);
  assert.equal(r.excluded, 1);
  assert.deepEqual(r.attemptedIds, ['a-1', 'b-2']);
});
