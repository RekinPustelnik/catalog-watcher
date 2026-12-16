// =============================================================================
// graphql.js — dociąganie szczegółów produktów, których HTML listy nie zawiera
//
// Zalando renderuje w HTML pełne dane tylko dla ~24 z 84 produktów strony, a resztę dociąga
// przeglądarka zapytaniem GraphQL (jedno na produkt, "PRODUCT_CARD_WITH_HOVER"). Ta sama definicja
// zapytania (persisted query) siedzi w hydratacji strony, więc można je powtórzyć dla ukrytych ID.
// To prywatne API Zalando: każde użycie jest opcjonalne i nie może psuć głównego przebiegu.
// =============================================================================

import * as cheerio from 'cheerio';
import { parseHydrationObjects, collectBlobProducts } from './parser.js';
import { getClient } from './http.js';

const ENDPOINT_PATH = '/api/graphql/';
const CARD_MODULE = 'PRODUCT_CARD_WITH_HOVER';

/**
 * Hydratacja zapisuje tablice jako obiekty z kluczami "0","1",… — serwer GraphQL chce zwykłych tablic.
 * Zamienia takie obiekty z powrotem na tablice (rekurencyjnie).
 */
export function restoreArrays(value) {
  if (Array.isArray(value)) return value.map(restoreArrays);
  if (value && typeof value === 'object') {
    const keys = Object.keys(value);
    const isIndexed = keys.length > 0 && keys.every((k, i) => k === String(i));
    if (isIndexed) return keys.map((k) => restoreArrays(value[k]));
    return Object.fromEntries(keys.map((k) => [k, restoreArrays(value[k])]));
  }
  return value;
}

/** Szuka w hydratacji strony definicji zapytania o kartę produktu: { id, variables } albo null. */
export function findProductCardTemplate(html) {
  const { objects } = parseHydrationObjects(cheerio.load(html));
  for (const obj of objects) {
    const cache = obj?.cache ?? obj?.graphqlCache;
    if (!cache || typeof cache !== 'object') continue;
    for (const rawKey of Object.keys(cache)) {
      let key;
      try {
        key = JSON.parse(rawKey);
      } catch {
        continue;
      }
      const v = key?.variables;
      if (typeof key?.id === 'string' && v?.displayContext?.module === CARD_MODULE && typeof v.id === 'string' && v.id.startsWith('ern:product::')) {
        return { id: key.id, variables: restoreArrays(v) };
      }
    }
  }
  return null;
}

/** Ciało zapytania o kartę konkretnego produktu (id w formacie z listy, np. "zir047f7l-001"). */
export function buildCardRequest(template, productId) {
  return { id: template.id, variables: { ...template.variables, id: `ern:product::${productId.toUpperCase()}` } };
}

/**
 * Wyciąga szczegóły produktu z odpowiedzi GraphQL — tym samym parserem, który czyta kafelki z hydratacji.
 * @returns {object|null} { id, name, url, price, size, image } albo null
 */
export function parseCardResponse(json, productId, baseUrl) {
  const root = json?.data ?? json;
  if (!root || typeof root !== 'object') return null;
  const products = collectBlobProducts([root], baseUrl);
  return products.get(productId.toLowerCase()) ?? null;
}

/**
 * Pobiera kartę jednego produktu.
 * @returns {Promise<{ ok: boolean, item?: object, status?: number, error?: string, text?: string }>}
 */
export async function fetchProductCard({ template, productId, baseUrl, referer, client = getClient('chrome') }) {
  const origin = new URL(baseUrl).origin;
  try {
    const res = await client.fetch(`${origin}${ENDPOINT_PATH}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        'Accept-Language': 'pl-PL,pl;q=0.9,en-US;q=0.8,en;q=0.7',
        Origin: origin,
        Referer: referer ?? `${origin}/`,
      },
      body: JSON.stringify(buildCardRequest(template, productId)),
    });
    const text = await res.text();
    if (res.status !== 200) return { ok: false, status: res.status, error: `HTTP ${res.status}`, text };
    let json;
    try {
      json = JSON.parse(text);
    } catch {
      return { ok: false, status: res.status, error: 'odpowiedź nie jest JSON-em', text };
    }
    const item = parseCardResponse(json, productId, baseUrl);
    if (!item) return { ok: false, status: res.status, error: json?.errors?.[0]?.message ?? 'brak danych produktu w odpowiedzi', text };
    return { ok: true, item, status: res.status, text };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}
