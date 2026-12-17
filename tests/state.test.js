import test from 'node:test';
import assert from 'node:assert/strict';
import { diffWatch, knownIds, normalizeEntry, revertFailedDeliveries, markFailure, RETAIN_DAYS } from '../src/state.js';

const watch = { label: 'JC pre-owned', kind: 'preowned' };
const item = (id, price = 100, extra = {}) => ({ id, name: `Produkt ${id}`, url: `https://www.zalando.pl/x-${id}.html`, price, size: '38', image: null, ...extra });
const T0 = new Date('2026-12-13T10:00:00Z');
const days = (n) => new Date(T0.getTime() + n * 86_400_000);

test('pierwszy run zasiewa stan bez alertów', () => {
  const { next, alerts, seeding } = diffWatch(undefined, watch, [item('aaaaaaaaa-001'), item('bbbbbbbbb-002')], T0);
  assert.equal(seeding, true);
  assert.equal(alerts.length, 0);
  assert.equal(Object.keys(next.items).length, 2);
  assert.equal(next.seededAt, T0.toISOString());
});

test('stan przechowuje tylko nazwę i daty — bez ceny i rozmiaru', () => {
  const { next } = diffWatch(undefined, watch, [item('aaaaaaaaa-001', 189)], T0);
  assert.deepEqual(next.items['aaaaaaaaa-001'], { name: 'Produkt aaaaaaaaa-001', firstSeen: '2026-12-13', lastSeen: '2026-12-13' });
  assert.equal('pages' in next, false);
});

test('nowy produkt po zasiewie daje alert "new" (z ceną w produkcie)', () => {
  const first = diffWatch(undefined, watch, [item('aaaaaaaaa-001')], T0).next;
  const { alerts, next } = diffWatch(first, watch, [item('bbbbbbbbb-002', 200), item('aaaaaaaaa-001')], days(1));
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0].type, 'new');
  assert.equal(alerts[0].item.id, 'bbbbbbbbb-002');
  assert.equal(alerts[0].item.price, 200);
  assert.equal(next.items['bbbbbbbbb-002'].firstSeen, '2026-12-14');
});

test('zmiana ceny znanego produktu nie daje żadnego alertu', () => {
  const first = diffWatch(undefined, watch, [item('aaaaaaaaa-001', 100), item('bbbbbbbbb-002', 200)], T0).next;
  const r = diffWatch(first, watch, [item('aaaaaaaaa-001', 80), item('bbbbbbbbb-002', 250)], days(1));
  assert.equal(r.alerts.length, 0);
});

test('produkt, który zniknął, zostaje śladem — powrót nie jest "nowy"', () => {
  const first = diffWatch(undefined, watch, [item('aaaaaaaaa-001'), item('bbbbbbbbb-002')], T0).next;
  const gone = diffWatch(first, watch, [item('bbbbbbbbb-002')], days(1));
  assert.ok(gone.next.items['aaaaaaaaa-001']);
  const back = diffWatch(gone.next, watch, [item('aaaaaaaaa-001'), item('bbbbbbbbb-002')], days(2));
  assert.equal(back.alerts.length, 0);
});

test('ślady starsze niż RETAIN_DAYS są usuwane', () => {
  const first = diffWatch(undefined, watch, [item('aaaaaaaaa-001'), item('bbbbbbbbb-002')], T0).next;
  const later = diffWatch(first, watch, [item('bbbbbbbbb-002')], days(RETAIN_DAYS + 5));
  assert.equal(later.next.items['aaaaaaaaa-001'], undefined);
  assert.ok(later.next.items['bbbbbbbbb-002']);
});

test('knownIds pomija ślady starsze niż RETAIN_DAYS', () => {
  const first = diffWatch(undefined, watch, [item('aaaaaaaaa-001')], T0).next;
  assert.deepEqual([...knownIds(first, days(1))], ['aaaaaaaaa-001']);
  assert.equal(knownIds(first, days(RETAIN_DAYS + 5)).size, 0);
  assert.equal(knownIds(undefined, T0).size, 0);
});

test('state nie zmienia się w ciągu tego samego dnia (brak zbędnych commitów)', () => {
  const first = diffWatch(undefined, watch, [item('aaaaaaaaa-001', 100)], T0, { idOnlyIds: ['hhhhhhhh1-001'] }).next;
  const again = diffWatch(first, watch, [item('aaaaaaaaa-001', 55)], new Date(T0.getTime() + 3_600_000), { idOnlyIds: ['hhhhhhhh1-001'] }).next;
  assert.equal(JSON.stringify(again), JSON.stringify(first), 'także zmiana ceny nie rusza stanu');
});

test('produkty z samym ID są znane: późniejsze wejście do widocznej części nie daje alertu "new"', () => {
  const first = diffWatch(undefined, watch, [item('aaaaaaaaa-001')], T0, { idOnlyIds: ['h1h1h1h1h-001', 'h2h2h2h2h-002'] });
  assert.equal(first.alerts.length, 0);
  assert.equal(Object.keys(first.next.items).length, 3);
  assert.equal(first.next.items['h1h1h1h1h-001'].name, undefined);

  // nowy produkt na górze przesuwa listę: h1 staje się widoczny (ze szczegółami), h2 nadal tylko ID
  const r = diffWatch(first.next, watch, [item('nnnnnnnnn-003', 50), item('aaaaaaaaa-001'), item('h1h1h1h1h-001', 70)], days(1), {
    idOnlyIds: ['h2h2h2h2h-002'],
  });
  assert.deepEqual(r.alerts.map((a) => [a.type, a.item.id]), [['new', 'nnnnnnnnn-003']]);
  assert.equal(r.next.items['h1h1h1h1h-001'].name, 'Produkt h1h1h1h1h-001', 'nazwa dopisana po zobaczeniu szczegółów');
  assert.equal(r.next.items['h2h2h2h2h-002'].lastSeen, '2026-12-14');
});

test('ID bez szczegółów podane jako idOnlyIds nie dają alertu, a nieznane nieujęte w stanie zostają nowe', () => {
  const first = diffWatch(undefined, watch, [item('aaaaaaaaa-001')], T0).next;
  // h1 dociągnięty i odfiltrowany (idOnly), h2 nieudany (nie podany nigdzie)
  const r = diffWatch(first, watch, [item('aaaaaaaaa-001')], days(1), { idOnlyIds: ['h1h1h1h1h-001'] });
  assert.equal(r.alerts.length, 0);
  assert.ok(r.next.items['h1h1h1h1h-001']);
  assert.equal(r.next.items['h2h2h2h2h-002'], undefined);
});

test('stan z wcześniejszej wersji (cena, rozmiar, pricedAt, pages) jest czyszczony, a ID zostają', () => {
  const legacy = {
    label: 'Guess', kind: 'preowned', seededAt: T0.toISOString(), pages: 17,
    items: {
      'aaaaaaaaa-001': { name: 'Botki', price: 189, size: '38', firstSeen: '2026-12-10', lastSeen: '2026-12-13', pricedAt: '2026-12-13' },
      'hhhhhhhh1-001': { firstSeen: '2026-12-10', lastSeen: '2026-12-13', pricedAt: '2026-12-12' },
    },
  };
  const r = diffWatch(legacy, watch, [item('aaaaaaaaa-001', 150)], days(1));
  assert.equal(r.alerts.length, 0);
  assert.equal('pages' in r.next, false);
  assert.deepEqual(r.next.items['aaaaaaaaa-001'], { name: 'Produkt aaaaaaaaa-001', firstSeen: '2026-12-10', lastSeen: '2026-12-14' });
  assert.deepEqual(r.next.items['hhhhhhhh1-001'], { firstSeen: '2026-12-10', lastSeen: '2026-12-13' });
  assert.deepEqual(normalizeEntry({ name: 'X', price: 1, size: 'M', firstSeen: 'a', lastSeen: 'b', pricedAt: 'c' }, 'd'), { name: 'X', firstSeen: 'a', lastSeen: 'b' });
});

test('nieudana dostawa alertu cofa wpis, żeby następny run spróbował ponownie', () => {
  const first = diffWatch(undefined, watch, [item('aaaaaaaaa-001')], T0).next;
  const r = diffWatch(first, watch, [item('aaaaaaaaa-001'), item('bbbbbbbbb-002', 200)], days(1));
  revertFailedDeliveries(r.next, r.alerts);
  assert.equal(r.next.items['bbbbbbbbb-002'], undefined);
  assert.ok(r.next.items['aaaaaaaaa-001']);
  const retry = diffWatch(r.next, watch, [item('aaaaaaaaa-001'), item('bbbbbbbbb-002', 200)], days(1));
  assert.equal(retry.alerts.length, 1);
});

test('markFailure zachowuje produkty i ustawia failingSince tylko raz', () => {
  const seeded = diffWatch(undefined, watch, [item('aaaaaaaaa-001')], T0).next;
  const f1 = markFailure(seeded, watch, days(1));
  const f2 = markFailure(f1, watch, days(2));
  assert.equal(f1.failingSince, days(1).toISOString());
  assert.equal(f2.failingSince, f1.failingSince);
  assert.deepEqual(f2.items, seeded.items);
});

test('po nieudanym pierwszym runie następny udany nadal tylko zasiewa', () => {
  const failed = markFailure(undefined, watch, T0);
  const r = diffWatch(failed, watch, [item('aaaaaaaaa-001')], days(1));
  assert.equal(r.seeding, true);
  assert.equal(r.alerts.length, 0);
  assert.equal(r.next.failingSince, undefined);
});
