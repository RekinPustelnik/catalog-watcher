// =============================================================================
// config.js — wczytywanie i walidacja watchlist.json
// =============================================================================

import { readFile } from 'node:fs/promises';

export const KINDS = ['catalog', 'preowned'];
// Pola z wcześniejszych wersji: zamiast je po cichu ignorować, zgłaszamy błąd z wyjaśnieniem.
const REMOVED_FIELDS = ['alerts', 'pages', 'sweep'];
export const SORT_NEWEST = 'activation_date'; // Zalando: ?order=activation_date = sortuj od najnowszych

const ZALANDO_HOST = /(^|\.)zalando\.[a-z]{2,3}(\.[a-z]{2})?$/i;

/**
 * Waliduje pojedynczy wpis z watchlisty i uzupełnia wartości domyślne.
 * @param {object} raw
 * @param {number} index
 */
export function normalizeWatch(raw, index) {
  const where = `watches[${index}]`;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`${where}: oczekiwano obiektu`);
  }

  let url;
  try {
    url = new URL(raw.url);
  } catch {
    throw new Error(`${where}: pole "url" nie jest poprawnym adresem`);
  }
  if (url.protocol !== 'https:' || !ZALANDO_HOST.test(url.hostname)) {
    throw new Error(`${where}: "url" musi być adresem https na domenie zalando.*`);
  }
  url.hash = '';

  // Do każdego adresu dopisujemy sortowanie od najnowszych (chyba że adres ma już własne "order"
  // albo wpis ma "autoSort": false). Nowości szukamy od początku listy, więc kolejność ma znaczenie.
  const autoSort = raw.autoSort ?? true;
  if (typeof autoSort !== 'boolean') {
    throw new Error(`${where}: "autoSort" musi być true albo false`);
  }
  if (autoSort && !url.searchParams.has('order')) {
    url.searchParams.set('order', SORT_NEWEST);
  }

  const kind = raw.kind ?? 'catalog';
  if (!KINDS.includes(kind)) {
    throw new Error(`${where}: "kind" musi być jednym z: ${KINDS.join(', ')}`);
  }

  for (const field of REMOVED_FIELDS) {
    if (field in raw) {
      throw new Error(
        `${where}: pole "${field}" nie jest już obsługiwane (obniżki cen zostały usunięte, a lista jest przeglądana `
        + 'automatycznie, aż do znanych produktów) — usuń je z watchlist.json',
      );
    }
  }

  const match = raw.match ?? null;
  if (match !== null && (typeof match !== 'string' || !match.trim())) {
    throw new Error(`${where}: "match" musi być niepustym tekstem`);
  }

  const exclude = raw.exclude ?? [];
  if (!Array.isArray(exclude) || exclude.some((e) => typeof e !== 'string' || !e.trim())) {
    throw new Error(`${where}: "exclude" musi być tablicą niepustych tekstów`);
  }

  const label = typeof raw.label === 'string' && raw.label.trim()
    ? raw.label.trim()
    : decodeURIComponent(url.pathname).replace(/^\/|\/$/g, '') || url.hostname;

  return {
    label,
    url: url.href,
    kind,
    match: match ? match.trim() : null,
    exclude: exclude.map((e) => e.trim()),
  };
}

/**
 * Wczytuje watchlistę z pliku JSON.
 * @param {string} filePath
 */
export async function loadWatchlist(filePath) {
  let parsed;
  try {
    parsed = JSON.parse(await readFile(filePath, 'utf8'));
  } catch (err) {
    throw new Error(`Nie udało się wczytać ${filePath}: ${err.message}`);
  }

  if (!parsed || !Array.isArray(parsed.watches) || parsed.watches.length === 0) {
    throw new Error('watchlist.json musi zawierać niepustą tablicę "watches"');
  }

  const watches = parsed.watches.map((w, i) => normalizeWatch(w, i));

  const seen = new Set();
  for (const w of watches) {
    if (seen.has(w.url)) throw new Error(`Zduplikowany url w watchliście: ${w.url}`);
    seen.add(w.url);
  }
  return watches;
}

/**
 * Buduje adres strony n listingu (parametr ?p=n; strona 1 bez parametru).
 * @param {string} baseUrl
 * @param {number} page
 */
export function pageUrl(baseUrl, page) {
  if (page <= 1) return baseUrl;
  const u = new URL(baseUrl);
  u.searchParams.set('p', String(page));
  return u.href;
}
