// =============================================================================
// state.js — stan (state.json) i porównywanie listingów
//
// Stan = zbiór ID produktów, które już widzieliśmy (per wpis z watchlisty). Produkt jest "nowy",
// gdy jego ID nie ma w stanie. Zasady:
//  - Pierwszy udany run danego wpisu tylko "zasiewa" stan (bez alertów).
//  - Produkt, który zniknął z listingu (np. sprzedany pre-owned), zostaje w stanie jako "ślad"
//    przez RETAIN_DAYS dni, żeby jego ewentualny powrót na listę nie był fałszywym alertem "nowy".
//  - Wpis produktu: { name?, firstSeen, lastSeen }. Nazwy nie mają produkty znane tylko z ID
//    (ukryte w HTML listy), ale też są znane.
//  - lastSeen zapisujemy z dokładnością do dnia, żeby state.json nie zmieniał się
//    (i nie generował commitów) przy każdym runie.
//  - Blokada / błąd pobrania NIE kasuje stanu (patrz markFailure).
// =============================================================================

import { readFile, writeFile, rename } from 'node:fs/promises';

export const STATE_VERSION = 1;
export const RETAIN_DAYS = 90;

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

/** Zostawia w wpisie produktu tylko pola, których używamy (porządkuje też stany z wcześniejszych wersji). */
export function normalizeEntry(entry, day) {
  const lastSeen = entry?.lastSeen ?? day;
  return {
    ...(entry?.name ? { name: entry.name } : {}),
    firstSeen: entry?.firstSeen ?? lastSeen,
    lastSeen,
  };
}

/** ID produktów, które uznajemy za znane (zapisane i nie starsze niż RETAIN_DAYS). */
export function knownIds(prev, now) {
  const cutoff = dayOf(new Date(now.getTime() - RETAIN_DAYS * 86_400_000));
  const day = dayOf(now);
  const known = new Set();
  for (const [id, it] of Object.entries(prev?.items ?? {})) {
    if ((it.lastSeen ?? day) >= cutoff) known.add(id);
  }
  return known;
}

/**
 * Porównuje produkty z listingu ze zapisanym stanem.
 *
 * @param {object|undefined} prev  — stan wpisu z state.json (albo undefined)
 * @param {{ label: string, kind: string }} watch
 * @param {Array<{ id: string, name: string, url: string|null, price: number|null, size: string|null, image: string|null }>} items
 *   produkty ze szczegółami (z HTML albo dociągnięte po ID), w kolejności listy
 * @param {Date} now
 * @param {{ idOnlyIds?: string[] }} [opts]
 *   idOnlyIds — ID widziane na liście, które zapisujemy jako znane bez alertu: produkty bez szczegółów
 *   (pierwszy zasiew), odfiltrowane przez "match"/"exclude" i te, które już znamy. NIE podajemy tu ID,
 *   po których szczegóły nie udało się pobrać: zostają nowe i następny run spróbuje ponownie.
 * @returns {{ next: object, alerts: Array<{ type: 'new', item: object }>, seeding: boolean }}
 */
export function diffWatch(prev, watch, items, now, { idOnlyIds = [] } = {}) {
  const day = dayOf(now);
  const cutoff = dayOf(new Date(now.getTime() - RETAIN_DAYS * 86_400_000));
  const seeding = !prev?.seededAt;

  // Kopia poprzednich produktów (ze śladami), bez tych starszych niż RETAIN_DAYS.
  const nextItems = {};
  for (const [id, it] of Object.entries(prev?.items ?? {})) {
    if ((it.lastSeen ?? day) >= cutoff) nextItems[id] = normalizeEntry(it, day);
  }

  const alerts = [];
  for (const item of items) {
    const old = nextItems[item.id];
    if (!old) {
      nextItems[item.id] = { name: item.name, firstSeen: day, lastSeen: day };
      if (!seeding) alerts.push({ type: 'new', item });
    } else {
      nextItems[item.id] = { ...old, ...(item.name ? { name: item.name } : {}), lastSeen: day };
    }
  }

  for (const id of idOnlyIds) {
    nextItems[id] = { ...(nextItems[id] ?? { firstSeen: day }), lastSeen: day };
  }

  const next = {
    label: watch.label,
    kind: watch.kind,
    seededAt: prev?.seededAt ?? now.toISOString(),
    items: nextItems,
  };
  return { next, alerts, seeding };
}

/**
 * Cofa w nowym stanie wpisy, których alertu nie udało się wysłać,
 * żeby następny run spróbował ponownie.
 */
export function revertFailedDeliveries(next, failedAlerts) {
  for (const alert of failedAlerts) {
    delete next.items[alert.item.id];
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
    items: prev?.items ?? {},
    failingSince: prev?.failingSince ?? now.toISOString(),
    ...(prev?.failureNotified ? { failureNotified: true } : {}),
  };
}

export function hoursSince(isoString, now) {
  const t = Date.parse(isoString);
  return Number.isFinite(t) ? (now.getTime() - t) / 3_600_000 : 0;
}
