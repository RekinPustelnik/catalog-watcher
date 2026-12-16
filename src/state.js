// =============================================================================
// state.js — stan (state.json) i porównywanie listingów
//
// Zasady:
//  - Pierwszy udany run danego wpisu tylko "zasiewa" stan (bez alertów).
//  - Produkt, który zniknął z listingu (np. sprzedany pre-owned), zostaje w stanie
//    jako "ślad" przez RETAIN_DAYS dni, żeby jego ewentualny powrót na listę
//    (np. po przesunięciu na dalszą stronę) nie był fałszywym alertem "nowy".
//  - lastSeen zapisujemy z dokładnością do dnia, żeby state.json nie zmieniał się
//    (i nie generował commitów) przy każdym runie.
//  - Blokada / błąd pobrania NIE kasuje stanu (patrz markFailure).
// =============================================================================

import { readFile, writeFile, rename } from 'node:fs/promises';

export const STATE_VERSION = 1;
export const RETAIN_DAYS = 90;
export const PRICE_EPSILON = 0.005;
// Minimalna liczba produktów na pobranej liście, od której "żaden znany produkt" oznacza lukę
// (Zalando pokazuje 24 produkty na stronę, więc pełna strona to ok. 24).
export const GAP_MIN_ITEMS = 20;

export function emptyState() {
  return { version: STATE_VERSION, watches: {} };
}

export function serializeState(state) {
  return JSON.stringify(state, null, 2) + '\n';
}

/**
 * Wczytuje state.json. Brak pliku = pusty stan. Uszkodzony plik = błąd
 * (nie zasiewamy po cichu od nowa, bo ukryłoby to problem).
 * @returns {Promise<{ state: object, text: string }>}
 */
export async function loadState(filePath) {
  let text;
  try {
    text = await readFile(filePath, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return { state: emptyState(), text: '' };
    throw err;
  }

  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    throw new Error(`${filePath} jest uszkodzony (${err.message})`);
  }
  if (!parsed || typeof parsed !== 'object' || !parsed.watches || typeof parsed.watches !== 'object') {
    throw new Error(`${filePath} ma nieprawidłową strukturę (brak obiektu "watches")`);
  }
  return { state: parsed, text };
}

/** Zapis atomowy (plik tymczasowy + rename). */
export async function saveState(filePath, state) {
  const tmp = `${filePath}.tmp`;
  await writeFile(tmp, serializeState(state), 'utf8');
  await rename(tmp, filePath);
}

const dayOf = (date) => date.toISOString().slice(0, 10);

/**
 * Porównuje świeży listing z zapisanym stanem.
 *
 * @param {object|undefined} prev  — stan wpisu z state.json (albo undefined)
 * @param {{ label: string, kind: string, alerts: string[] }} watch
 * @param {Array<{ id: string, name: string, url: string|null, price: number|null, size: string|null, image: string|null }>} items
 * @param {Date} now
 * @param {{ hiddenItems?: number, pagesFetched?: number, undetailedIds?: string[], attemptedIds?: string[] }} [opts]
 *   pagesFetched — ile stron listy faktycznie dało produkty w tym runie (domyślnie watch.pages albo 1)
 *   undetailedIds — ID produktów z listy, dla których HTML nie ma nazwy ani ceny. Zapisujemy je jako znane,
 *   żeby produkt, który później przesunie się do widocznej części strony, nie wyglądał na nowy.
 *   attemptedIds — ID, dla których w tym runie próbowano dociągnąć szczegóły (kolejka sprawdzania cen).
 * @returns {{ next: object, alerts: object[], seeding: boolean, widened: boolean, gap: boolean }}
 */
export function diffWatch(prev, watch, items, now, { hiddenItems = 0, pagesFetched, undetailedIds = [], attemptedIds = [] } = {}) {
  const day = dayOf(now);
  const cutoff = dayOf(new Date(now.getTime() - RETAIN_DAYS * 86_400_000));
  const wanted = watch.pages ?? 1;
  const fetched = pagesFetched ?? wanted;
  // `pages` w stanie = do której strony produkty są już śledzone. Gdy run obejmuje głębszą listę niż dotąd
  // (ktoś zwiększył "pages"), produkty z nowych stron zasiewamy po cichu, bez alertów "nowy".
  const covered = prev?.pages ?? 1;
  const widened = Boolean(prev?.seededAt) && fetched > covered;
  const seeding = !prev?.seededAt || widened;

  // Kopia poprzednich produktów (ze śladami), bez tych starszych niż RETAIN_DAYS.
  const nextItems = {};
  for (const [id, it] of Object.entries(prev?.items ?? {})) {
    if ((it.lastSeen ?? day) >= cutoff) nextItems[id] = { ...it };
  }

  // Lista jest posortowana od najnowszych: jeśli na pobranej stronie jest choć jeden znany produkt,
  // wszystkie nowsze od niego leżą wyżej na tej samej stronie. Gdy nie ma ani jednego znanego,
  // a strona jest pełna, część nowości mogła wypaść poza nią (luka).
  const knownOnPage = items.filter((it) => nextItems[it.id]).length;

  const alerts = [];
  for (const item of items) {
    const old = nextItems[item.id];

    if (!old) {
      nextItems[item.id] = {
        name: item.name,
        price: item.price,
        size: item.size,
        firstSeen: day,
        lastSeen: day,
        pricedAt: day,
      };
      if (!seeding && watch.alerts.includes('new')) alerts.push({ type: 'new', item });
      continue;
    }

    const dropped = item.price != null && old.price != null && item.price < old.price - PRICE_EPSILON;
    if (dropped && !seeding && watch.alerts.includes('price_drop')) {
      alerts.push({ type: 'price_drop', item, oldPrice: old.price });
    }

    nextItems[item.id] = {
      ...old,
      name: item.name || old.name,
      price: item.price ?? old.price,
      size: item.size ?? old.size,
      lastSeen: day,
      pricedAt: day,
    };
  }

  // Same ID: bez alertów (bez nazwy i ceny nie ma co pokazać), ale od teraz produkt jest znany.
  // pricedAt = kiedy ostatnio widzieliśmy (lub próbowaliśmy zobaczyć) cenę: porządkuje kolejkę sprawdzania.
  const attempted = new Set(attemptedIds);
  for (const id of undetailedIds) {
    const old = nextItems[id];
    const pricedAt = attempted.has(id) ? day : old?.pricedAt;
    nextItems[id] = { ...(old ?? { firstSeen: day }), lastSeen: day, ...(pricedAt ? { pricedAt } : {}) };
  }

  alerts.sort((a, b) => (a.type === b.type ? 0 : a.type === 'new' ? -1 : 1));

  // Zakres rośnie tylko po udanym pobraniu głębszej listy; zmniejszenie "pages" w watchliście go obcina.
  const pages = fetched > covered ? fetched : Math.min(covered, wanted);
  const next = {
    label: watch.label,
    kind: watch.kind,
    seededAt: prev?.seededAt ?? now.toISOString(),
    ...(pages > 1 ? { pages } : {}),
    items: nextItems,
  };

  // hiddenItems = produkty odrzucone przez "exclude": liczą się do wielkości strony.
  const gap = !seeding && items.length + hiddenItems >= GAP_MIN_ITEMS && knownOnPage === 0;

  return { next, alerts, seeding, widened, gap };
}

/**
 * Cofa w nowym stanie wpisy, których alertu nie udało się wysłać,
 * żeby następny run spróbował ponownie.
 */
export function revertFailedDeliveries(next, failedAlerts) {
  for (const alert of failedAlerts) {
    if (alert.type === 'new') {
      delete next.items[alert.item.id];
    } else if (alert.type === 'price_drop' && next.items[alert.item.id]) {
      next.items[alert.item.id].price = alert.oldPrice;
    }
  }
  return next;
}

/**
 * Zapisuje fakt niepowodzenia pobrania, zachowując dotychczasowe produkty.
 * `failingSince` ustawiamy tylko raz (przy pierwszej porażce w serii), dzięki czemu
 * stan zmienia się tylko na początku i na końcu awarii, a nie przy każdym runie.
 */
export function markFailure(prev, watch, now) {
  return {
    label: watch.label,
    kind: watch.kind,
    seededAt: prev?.seededAt ?? null,
    ...(prev?.pages > 1 ? { pages: prev.pages } : {}),
    items: prev?.items ?? {},
    failingSince: prev?.failingSince ?? now.toISOString(),
    ...(prev?.failureNotified ? { failureNotified: true } : {}),
  };
}

export function hoursSince(isoString, now) {
  const t = Date.parse(isoString);
  return Number.isFinite(t) ? (now.getTime() - t) / 3_600_000 : 0;
}
