import test from 'node:test';
import assert from 'node:assert/strict';
import { diffWatch, revertFailedDeliveries, markFailure, RETAIN_DAYS } from '../src/state.js';

const watch = { label: 'JC pre-owned', kind: 'preowned', alerts: ['new', 'price_drop'] };
const item = (id, price, extra = {}) => ({ id, name: `Produkt ${id}`, url: `https://www.zalando.pl/x-${id}.html`, price, size: '38', image: null, ...extra });
const T0 = new Date('2026-12-13T10:00:00Z');
const days = (n) => new Date(T0.getTime() + n * 86_400_000);

test('pierwszy run zasiewa stan bez alertów', () => {
  const { next, alerts, seeding } = diffWatch(undefined, watch, [item('aaaaaaaaa-001', 100), item('bbbbbbbbb-002', 200)], T0);
  assert.equal(seeding, true);
  assert.equal(alerts.length, 0);
  assert.equal(Object.keys(next.items).length, 2);
  assert.equal(next.seededAt, T0.toISOString());
});

test('nowy produkt po zasiewie daje alert "new"', () => {
  const first = diffWatch(undefined, watch, [item('aaaaaaaaa-001', 100)], T0).next;
  const { alerts, next } = diffWatch(first, watch, [item('bbbbbbbbb-002', 200), item('aaaaaaaaa-001', 100)], days(1));
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0].type, 'new');
  assert.equal(alerts[0].item.id, 'bbbbbbbbb-002');
  assert.equal(next.items['bbbbbbbbb-002'].firstSeen, '2026-12-14');
});

test('spadek ceny daje alert, wzrost ceny nie', () => {
  const first = diffWatch(undefined, watch, [item('aaaaaaaaa-001', 100), item('bbbbbbbbb-002', 200)], T0).next;
  const r = diffWatch(first, watch, [item('aaaaaaaaa-001', 80), item('bbbbbbbbb-002', 250)], days(1));
  assert.equal(r.alerts.length, 1);
  assert.equal(r.alerts[0].type, 'price_drop');
  assert.equal(r.alerts[0].oldPrice, 100);
  assert.equal(r.next.items['bbbbbbbbb-002'].price, 250); // nowa (wyższa) cena zapisana
});

test('brak ceny w świeżym listingu nie kasuje zapisanej ceny ani nie daje alertu', () => {
  const first = diffWatch(undefined, watch, [item('aaaaaaaaa-001', 100)], T0).next;
  const r = diffWatch(first, watch, [item('aaaaaaaaa-001', null)], days(1));
  assert.equal(r.alerts.length, 0);
  assert.equal(r.next.items['aaaaaaaaa-001'].price, 100);
});

test('produkt, który zniknął, zostaje śladem — powrót nie jest "nowy"', () => {
  const first = diffWatch(undefined, watch, [item('aaaaaaaaa-001', 100), item('bbbbbbbbb-002', 200)], T0).next;
  const gone = diffWatch(first, watch, [item('bbbbbbbbb-002', 200)], days(1));
  assert.ok(gone.next.items['aaaaaaaaa-001']);
  const back = diffWatch(gone.next, watch, [item('aaaaaaaaa-001', 100), item('bbbbbbbbb-002', 200)], days(2));
  assert.equal(back.alerts.length, 0);
});

test('ślady starsze niż RETAIN_DAYS są usuwane', () => {
  const first = diffWatch(undefined, watch, [item('aaaaaaaaa-001', 100), item('bbbbbbbbb-002', 200)], T0).next;
  const later = diffWatch(first, watch, [item('bbbbbbbbb-002', 200)], days(RETAIN_DAYS + 5));
  assert.equal(later.next.items['aaaaaaaaa-001'], undefined);
  assert.ok(later.next.items['bbbbbbbbb-002']);
});

test('wyłączone typy alertów są respektowane', () => {
  const onlyNew = { ...watch, alerts: ['new'] };
  const first = diffWatch(undefined, onlyNew, [item('aaaaaaaaa-001', 100)], T0).next;
  const r = diffWatch(first, onlyNew, [item('aaaaaaaaa-001', 50)], days(1));
  assert.equal(r.alerts.length, 0);
  assert.equal(r.next.items['aaaaaaaaa-001'].price, 50);
});

test('state nie zmienia się w ciągu tego samego dnia (brak zbędnych commitów)', () => {
  const first = diffWatch(undefined, watch, [item('aaaaaaaaa-001', 100)], T0).next;
  const again = diffWatch(first, watch, [item('aaaaaaaaa-001', 100)], new Date(T0.getTime() + 3_600_000)).next;
  assert.equal(JSON.stringify(again), JSON.stringify(first));
});

test('nieudana dostawa alertu cofa wpis, żeby następny run spróbował ponownie', () => {
  const first = diffWatch(undefined, watch, [item('aaaaaaaaa-001', 100)], T0).next;
  const r = diffWatch(first, watch, [item('aaaaaaaaa-001', 80), item('bbbbbbbbb-002', 200)], days(1));
  revertFailedDeliveries(r.next, r.alerts);
  assert.equal(r.next.items['bbbbbbbbb-002'], undefined);
  assert.equal(r.next.items['aaaaaaaaa-001'].price, 100);
  const retry = diffWatch(r.next, watch, [item('aaaaaaaaa-001', 80), item('bbbbbbbbb-002', 200)], days(1));
  assert.equal(retry.alerts.length, 2);
});

test('markFailure zachowuje produkty i ustawia failingSince tylko raz', () => {
  const seeded = diffWatch(undefined, watch, [item('aaaaaaaaa-001', 100)], T0).next;
  const f1 = markFailure(seeded, watch, days(1));
  const f2 = markFailure(f1, watch, days(2));
  assert.equal(f1.failingSince, days(1).toISOString());
  assert.equal(f2.failingSince, f1.failingSince);
  assert.deepEqual(f2.items, seeded.items);
});

test('po nieudanym pierwszym runie następny udany nadal tylko zasiewa', () => {
  const failed = markFailure(undefined, watch, T0);
  const r = diffWatch(failed, watch, [item('aaaaaaaaa-001', 100)], days(1));
  assert.equal(r.seeding, true);
  assert.equal(r.alerts.length, 0);
  assert.equal(r.next.failingSince, undefined);
});

test('luka: pełna strona bez ani jednego znanego produktu jest wykrywana', () => {
  const batch = (from) => Array.from({ length: 24 }, (_, i) => item(`zir${String(from + i).padStart(3, '0')}aaa-001`, 100));
  const first = diffWatch(undefined, watch, batch(0), T0).next;

  const overlap = diffWatch(first, watch, [...batch(30).slice(0, 10), ...batch(0).slice(0, 14)], days(1));
  assert.equal(overlap.gap, false, 'jest znany produkt na stronie, więc nowsze są nad nim');

  const rollover = diffWatch(first, watch, batch(100), days(1));
  assert.equal(rollover.gap, true);
  assert.equal(rollover.alerts.length, 24);
});

test('luka: nie dotyczy zasiewu ani małych list', () => {
  const many = Array.from({ length: 24 }, (_, i) => item(`zir${String(i).padStart(3, '0')}aaa-001`, 100));
  assert.equal(diffWatch(undefined, watch, many, T0).gap, false, 'zasiew');

  const first = diffWatch(undefined, watch, [item('aaaaaaaaa-001', 100)], T0).next;
  assert.equal(diffWatch(first, watch, [item('bbbbbbbbb-002', 100), item('ccccccccc-003', 100)], days(1)).gap, false, 'mała lista');
});

test('luka: produkty odrzucone przez exclude liczą się do wielkości strony', () => {
  const ten = Array.from({ length: 10 }, (_, i) => item(`zir${String(i).padStart(3, '0')}aaa-001`, 100));
  const first = diffWatch(undefined, watch, [item('known0000-001', 100)], T0).next;
  assert.equal(diffWatch(first, watch, ten, days(1)).gap, false, '10 produktów to nie pełna strona');
  assert.equal(diffWatch(first, watch, ten, days(1), { hiddenItems: 12 }).gap, true, '10 + 12 odfiltrowanych to pełna strona');
});

const many = (from, to) => Array.from({ length: to - from + 1 }, (_, i) => item(`p${String(from + i).padStart(8, '0')}-001`, 100));

test('zwiększenie "pages" zasiewa nowe strony po cichu, bez alertów "new"', () => {
  const w1 = { ...watch, pages: 1 };
  const w3 = { ...watch, pages: 3 };
  const first = diffWatch(undefined, w1, many(1, 24), T0, { pagesFetched: 1 });
  assert.equal(first.next.pages, undefined, 'pages=1 nie trafia do stanu');

  // ten sam wpis, ale teraz 3 strony (72 produkty): 48 "nowych" to tylko głębsza lista
  const widened = diffWatch(first.next, w3, many(1, 72), days(1), { pagesFetched: 3 });
  assert.equal(widened.widened, true);
  assert.equal(widened.seeding, true);
  assert.equal(widened.alerts.length, 0);
  assert.equal(widened.gap, false);
  assert.equal(widened.next.pages, 3);
  assert.equal(Object.keys(widened.next.items).length, 72);

  // kolejny run: normalny, nowość na górze daje alert
  const later = diffWatch(widened.next, w3, [...many(100, 100), ...many(1, 71)], days(2), { pagesFetched: 3 });
  assert.equal(later.widened, false);
  assert.equal(later.alerts.length, 1);
  assert.equal(later.alerts[0].item.id, 'p00000100-001');
});

test('chwilowo płytsze pobranie (błąd strony 3) nie cofa zakresu ani nie robi fałszywych alertów', () => {
  const w3 = { ...watch, pages: 3 };
  const seeded = diffWatch(undefined, w3, many(1, 72), T0, { pagesFetched: 3 }).next;
  assert.equal(seeded.pages, 3);

  const partial = diffWatch(seeded, w3, many(1, 48), days(1), { pagesFetched: 2 });
  assert.equal(partial.widened, false);
  assert.equal(partial.alerts.length, 0);
  assert.equal(partial.next.pages, 3, 'zakres zostaje');

  // strona 3 wraca: produkty znane ze stanu, więc zero alertów
  const full = diffWatch(partial.next, w3, many(1, 72), days(2), { pagesFetched: 3 });
  assert.equal(full.alerts.length, 0);
});

test('zmniejszenie "pages" w watchliście zmniejsza zakres, a ponowne zwiększenie znów zasiewa po cichu', () => {
  const seeded = diffWatch(undefined, { ...watch, pages: 3 }, many(1, 72), T0, { pagesFetched: 3 }).next;
  const shrunk = diffWatch(seeded, { ...watch, pages: 1 }, many(1, 24), days(1), { pagesFetched: 1 });
  assert.equal(shrunk.next.pages, undefined);
  const grown = diffWatch(shrunk.next, { ...watch, pages: 3 }, many(1, 72), days(2), { pagesFetched: 3 });
  assert.equal(grown.widened, true);
  assert.equal(grown.alerts.length, 0);
});

test('markFailure zachowuje zakres "pages"', () => {
  const seeded = diffWatch(undefined, { ...watch, pages: 4 }, many(1, 96), T0, { pagesFetched: 4 }).next;
  assert.equal(markFailure(seeded, { ...watch, pages: 4 }, days(1)).pages, 4);
});

test('produkty z samym ID są znane: późniejsze wejście do widocznej części nie daje alertu "new"', () => {
  const w = { ...watch, pages: 2 };
  // pierwszy run: widoczny a, ukryte h1 i h2
  const first = diffWatch(undefined, w, [item('aaaaaaaaa-001', 100)], T0, { pagesFetched: 2, undetailedIds: ['h1h1h1h1h-001', 'h2h2h2h2h-002'] });
  assert.equal(first.alerts.length, 0);
  assert.equal(Object.keys(first.next.items).length, 3);
  assert.equal(first.next.items['h1h1h1h1h-001'].name, undefined);

  // nowy produkt n na górze przesuwa listę: h1 staje się widoczny (ze szczegółami), h2 nadal ukryty
  const r = diffWatch(first.next, w, [item('nnnnnnnnn-003', 50), item('aaaaaaaaa-001', 100), item('h1h1h1h1h-001', 70)], days(1), {
    pagesFetched: 2, undetailedIds: ['h2h2h2h2h-002'],
  });
  assert.deepEqual(r.alerts.map((a) => [a.type, a.item.id]), [['new', 'nnnnnnnnn-003']]);
  assert.equal(r.next.items['h1h1h1h1h-001'].price, 70, 'cena zapisana po raz pierwszy, bez alertu o obniżce');
  assert.equal(r.next.items['h1h1h1h1h-001'].name, 'Produkt h1h1h1h1h-001');
  assert.equal(r.next.items['h2h2h2h2h-002'].lastSeen, '2026-12-14');

  // dopiero kolejna zmiana ceny jest obniżką
  const drop = diffWatch(r.next, w, [item('h1h1h1h1h-001', 60)], days(2), { pagesFetched: 2 });
  assert.deepEqual(drop.alerts.map((a) => a.type), ['price_drop']);
});

test('pricedAt: produkty ze szczegółami dostają dzień sprawdzenia, ukryte tylko gdy próbowano je dociągnąć', () => {
  const first = diffWatch(undefined, watch, [item('aaaaaaaaa-001', 100)], T0, { undetailedIds: ['h1h1h1h1h-001', 'h2h2h2h2h-002'], attemptedIds: ['h1h1h1h1h-001'] });
  assert.equal(first.next.items['aaaaaaaaa-001'].pricedAt, '2026-12-13');
  assert.equal(first.next.items['h1h1h1h1h-001'].pricedAt, '2026-12-13');
  assert.equal('pricedAt' in first.next.items['h2h2h2h2h-002'], false);

  // następnego dnia h2 próbowano, h1 nie → h1 zachowuje starą datę
  const second = diffWatch(first.next, watch, [item('aaaaaaaaa-001', 100)], days(1), { undetailedIds: ['h1h1h1h1h-001', 'h2h2h2h2h-002'], attemptedIds: ['h2h2h2h2h-002'] });
  assert.equal(second.next.items['h1h1h1h1h-001'].pricedAt, '2026-12-13');
  assert.equal(second.next.items['h2h2h2h2h-002'].pricedAt, '2026-12-14');
});
