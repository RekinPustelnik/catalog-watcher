// =============================================================================
// details.js — dociąganie szczegółów nowych produktów, których HTML listy nie zawiera
//
// Zalando w HTML podaje pełne dane tylko dla ~24 z 84 produktów strony; resztę ma wyłącznie jako ID.
// Dla ID, których jeszcze nie znamy, powtarzamy zapytanie GraphQL o kartę produktu (graphql.js),
// żeby alert miał nazwę, cenę, rozmiar i zdjęcie.
// =============================================================================

import { fetchProductCard } from './graphql.js';
import { applyFilters } from './parser.js';

export const MAX_DETAILS_PER_RUN = 60;
const MAX_CONSECUTIVE_FAILURES = 3;

/**
 * Dociąga szczegóły podanych produktów (w podanej kolejności). Nigdy nie rzuca. Po kilku porażkach
 * z rzędu przerywa (prawdopodobna blokada); nieudane i nieodpytane ID wracają do wywołującego i NIE
 * powinny trafić do stanu, żeby następny run spróbował ich ponownie.
 *
 * @returns {Promise<{ items: object[], filteredIds: string[], failedIds: string[], notTriedIds: string[], aborted: boolean }>}
 */
export async function fetchDetails({
  ids, template, baseUrl, referer, filters = {}, cap = MAX_DETAILS_PER_RUN, sleep, delayMs,
  log = console, fetchCard = fetchProductCard,
}) {
  const fetched = [];
  const failedIds = [];
  const todo = ids.slice(0, cap);
  const notTriedIds = ids.slice(cap);
  let consecutive = 0;
  let aborted = false;

  for (let i = 0; i < todo.length; i++) {
    const id = todo[i];
    const res = await fetchCard({ template, productId: id, baseUrl, referer });
    if (res.ok) {
      fetched.push(res.item);
      consecutive = 0;
    } else {
      failedIds.push(id);
      consecutive++;
      log.warn(`  ⚠ Szczegóły ${id}: ${res.error}`);
      if (consecutive >= MAX_CONSECUTIVE_FAILURES) {
        aborted = true;
        notTriedIds.unshift(...todo.slice(i + 1));
        break;
      }
    }
    if (i < todo.length - 1) await sleep(delayMs());
  }

  // Te same filtry co dla produktów z HTML; odfiltrowane są znane, ale bez alertu.
  const { items } = applyFilters(fetched, filters);
  const kept = new Set(items.map((it) => it.id));
  const filteredIds = fetched.filter((it) => !kept.has(it.id)).map((it) => it.id);
  return { items, filteredIds, failedIds, notTriedIds, aborted };
}
