// =============================================================================
// config.js — wczytywanie i walidacja watchlist.json
// =============================================================================

import { readFile } from 'node:fs/promises';

export const KINDS = ['catalog', 'preowned'];
export const ALERT_TYPES = ['new', 'price_drop'];
export const MAX_PAGES = 20;
export const MAX_SWEEP = 200;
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
  // albo wpis ma "autoSort": false). Pobieramy tylko pierwszą stronę, więc kolejność ma znaczenie.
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

  const alerts = raw.alerts ?? ['new', 'price_drop'];
  if (!Array.isArray(alerts) || alerts.length === 0 || alerts.some((a) => !ALERT_TYPES.includes(a))) {
    throw new Error(`${where}: "alerts" musi być niepustą tablicą z: ${ALERT_TYPES.join(', ')}`);
  }

  const pages = raw.pages ?? 1;
  if (!Number.isInteger(pages) || pages < 1 || pages > MAX_PAGES) {
    throw new Error(`${where}: "pages" musi być liczbą całkowitą od 1 do ${MAX_PAGES}`);
  }

  // "sweep": ile produktów bez szczegółów w HTML (ukrytych na stronie) dociągnąć w jednym runie, żeby
  // sprawdzić ich cenę. 0 = wyłączone.
  const sweep = raw.sweep ?? 0;
  if (!Number.isInteger(sweep) || sweep < 0 || sweep > MAX_SWEEP) {
    throw new Error(`${where}: "sweep" musi być liczbą całkowitą od 0 do ${MAX_SWEEP}`);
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
    alerts,
    pages,
    sweep,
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
