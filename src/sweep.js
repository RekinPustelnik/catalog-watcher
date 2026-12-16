// =============================================================================
// sweep.js — kolejka sprawdzania cen produktów, których HTML listy nie zawiera
//
// Co run dociągamy szczegóły (przez zapytanie GraphQL o kartę produktu) dla ograniczonej liczby
// ukrytych produktów: najpierw nieznanych (mogą być nowościami), potem tych, których cenę widzieliśmy
// najdawniej. Dzięki temu cała lista jest obejmowana po kilku dniach, a pojedynczy run robi tylko
// kilkadziesiąt zapytań.
// =============================================================================

import { fetchProductCard } from './graphql.js';
import { applyFilters } from './parser.js';

/**
 * @param {string[]} ids        ID ukrytych produktów z tego runu
 * @param {object} prevItems    produkty ze stanu (id → { pricedAt?, … })
 * @param {number} budget
 */
export function pickSweepIds(ids, prevItems, budget) {
  const unknown = ids.filter((id) => !prevItems[id]);
  const known = ids
    .filter((id) => prevItems[id])
    .sort((a, b) => (prevItems[a].pricedAt ?? '').localeCompare(prevItems[b].pricedAt ?? '') || a.localeCompare(b));
  return [...unknown, ...known].slice(0, budget);
}

/**
 * Dociąga szczegóły podanych produktów. Nigdy nie rzuca; po kilku porażkach z rzędu przerywa
 * (prawdopodobna blokada), a reszta zostaje na następny run.
 * @returns {Promise<{ items: object[], attemptedIds: string[], failures: number, aborted: boolean, excluded: number }>}
 */
export async function sweepDetails({
  ids, template, baseUrl, referer, filters = {}, sleep, delayMs, log = console,
  fetchCard = fetchProductCard, maxConsecutiveFailures = 3,
}) {
  const fetched = [];
  const attemptedIds = [];
  let failures = 0;
  let consecutive = 0;
  let aborted = false;

  for (const id of ids) {
    const res = await fetchCard({ template, productId: id, baseUrl, referer });
    attemptedIds.push(id);
    if (res.ok) {
      fetched.push(res.item);
      consecutive = 0;
    } else {
      failures++;
      consecutive++;
      log.warn(`  ⚠ Szczegóły ${id}: ${res.error}`);
      if (consecutive >= maxConsecutiveFailures) {
        aborted = true;
        break;
      }
    }
    await sleep(delayMs());
  }

  // Te same filtry co dla produktów z HTML; odfiltrowane zostają na liście "bez szczegółów".
  const { items, excluded } = applyFilters(fetched, filters);
  return { items, attemptedIds, failures, aborted, excluded };
}
