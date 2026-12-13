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
