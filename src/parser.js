// =============================================================================
// parser.js — wyciąganie produktów z HTML listingu Zalando
//
// Dwie strategie, które łączymy:
//   1. DOM  — kafelki: linki do produktów (/...-je711n07e-o11.html) + tekst kafelka
//             (cena, rozmiar w pre-owned, zdjęcie). To "to, co widzi użytkownik".
//   2. BLOB — dane hydratacji (runtime['hydratePartial'] / __hydrationDataConsume),
//             z których wyciągamy obiekty wyglądające na produkt (name + sku/urlKey).
//
// Lista produktów pochodzi z DOM (jeśli coś znaleziono), a blob uzupełnia braki.
// Struktura bloba na listingu nie była weryfikowana na żywej stronie — dlatego
// tryb --debug (src/debug.js) wypisuje jej kształt.
// =============================================================================

import * as cheerio from 'cheerio';

// Kod artykułu Zalando: 9 znaków, myślnik, 3 znaki (np. je711n07e-o11, zir047f7l-001).
const ID_IN_TEXT = /(?<=[-/]|^)([a-z0-9]{9}-[a-z0-9]{3})(?:\.html)?(?:[?#].*)?$/i;
const PRODUCT_HREF = /(?<=[-/])([a-z0-9]{9}-[a-z0-9]{3})\.html(?:[?#].*)?$/i;

const HYDRATION_MARKERS = ["runtime['hydratePartial'](", 'window.__hydrationDataConsume('];

// Kwota z walutą: "159,00 zł", "1 299,00 zł", "199 zł", "159,00 | zł".
const AMOUNT_RE = /(\d{1,3}(?:[\s .]\d{3})+|\d+)(?:,(\d{1,2}))?\s*(?:\|\s*)?(?:zł|pln)/gi;
const LOWEST_30D_RE = /30\s*dni|najniższ|lowest/i;

const SKIP_TAGS = new Set(['script', 'style', 'noscript', 'svg']);

// ── Pomocnicze ───────────────────────────────────────────────────────────────

/** Zwraca kod artykułu (lowercase) z linku/slugu/SKU albo null. */
export function matchProductId(str, { requireHtml = false } = {}) {
  if (typeof str !== 'string') return null;
  const m = str.match(requireHtml ? PRODUCT_HREF : ID_IN_TEXT);
  if (!m) return null;
  const id = m[1].toLowerCase();
  return /\d/.test(id) ? id : null; // prawdziwe kody zawsze mają cyfrę — odsiewa słowa
}

function collapse(text) {
  return String(text ?? '').replace(/[\s ]+/g, ' ').trim();
}

/** Małe litery bez polskich znaków (sluggi w adresach Zalando są bez diakrytyków). */
export function foldText(text) {
  return String(text ?? '')
    .toLowerCase()
    .replace(/ł/g, 'l')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '');
}

function toAmount(intPart, decPart) {
  const digits = intPart.replace(/[\s .]/g, '');
  const dec = (decPart ?? '0').padEnd(2, '0');
  return Number(`${digits}.${dec}`);
}

/** Wszystkie kwoty w tekście wraz z kontekstem (45 znaków przed kwotą). */
export function amountsInText(text) {
  const out = [];
  const src = String(text ?? '');
  for (const m of src.matchAll(AMOUNT_RE)) {
    const amount = toAmount(m[1], m[2]);
    if (Number.isFinite(amount) && amount > 0) {
      out.push({ amount, context: src.slice(Math.max(0, m.index - 45), m.index).toLowerCase() });
    }
  }
  return out;
}

/**
 * Aktualna cena z tekstu kafelka: pomija "najniższa cena z 30 dni…",
 * z reszty bierze najniższą kwotę (cena promocyjna < cena regularna).
 * @returns {number|null}
 */
export function currentPriceFromText(text) {
  const candidates = amountsInText(text).filter((a) => !LOWEST_30D_RE.test(a.context));
  if (candidates.length === 0) return null;
  return Math.min(...candidates.map((a) => a.amount));
}

/** Wyciąga balansowany obiekt JSON zaczynający się w startIdx. */
function extractBalancedJson(str, startIdx) {
  if (startIdx < 0 || str[startIdx] !== '{') return null;
  let depth = 0;
  let inString = false;
  let escape = false;
  for (let i = startIdx; i < str.length; i++) {
    const ch = str[i];
    if (inString) {
      if (escape) escape = false;
      else if (ch === '\\') escape = true;
      else if (ch === '"') inString = false;
    } else if (ch === '"') {
      inString = true;
    } else if (ch === '{') {
      depth++;
    } else if (ch === '}') {
      depth--;
      if (depth === 0) return str.slice(startIdx, i + 1);
    }
  }
  return null;
}

function slugToName(url) {
  try {
    const slug = new URL(url).pathname.split('/').pop().replace(/\.html$/i, '');
    const words = collapse(slug.replace(/-[a-z0-9]{9}-[a-z0-9]{3}$/i, '').replace(/-/g, ' '))
      .replace(/\bpre owned\b/i, 'pre-owned');
    return words.replace(/(^|\s)(\S)/g, (_, space, ch) => space + ch.toUpperCase());
  } catch {
    return '';
  }
}

function httpsOrNull(candidate, baseUrl) {
  if (typeof candidate !== 'string' || !candidate.trim()) return null;
  try {
    const u = new URL(candidate.trim(), baseUrl);
    return u.protocol === 'https:' ? u.href : null;
  } catch {
    return null;
  }
}

function cleanProductUrl(href, baseUrl) {
  try {
    const u = new URL(href, baseUrl);
    if (!/(^|\.)zalando\./i.test(u.hostname)) return null;
    u.search = '';
    u.hash = '';
    return u.href;
  } catch {
    return null;
  }
}

// ── Strategia 1: DOM ─────────────────────────────────────────────────────────

function textParts(node, parts = []) {
  if (!node) return parts;
  if (node.type === 'text') {
    const t = collapse(node.data);
    if (t) parts.push(t);
  } else if (node.type === 'tag' && !SKIP_TAGS.has(node.name)) {
    for (const child of node.children ?? []) textParts(child, parts);
  }
  return parts;
}

function productIdsUnder($, el) {
  const ids = new Set();
  $(el).find('a[href]').each((_, a) => {
    const id = matchProductId($(a).attr('href'), { requireHtml: true });
    if (id) ids.add(id);
  });
  return ids;
}

/** Idzie w górę od linku, dopóki kontener zawiera dokładnie jeden produkt. */
function findTileContainer($, linkEl) {
  let best = linkEl;
  let el = linkEl;
  for (let depth = 0; depth < 8; depth++) {
    const parent = el.parent;
    if (!parent || parent.type !== 'tag' || ['body', 'html', 'main'].includes(parent.name)) break;
    if (productIdsUnder($, parent).size !== 1) break;
    if (textParts(parent).join(' ').length > 700) break; // kontener za duży na pojedynczy kafelek
    best = parent;
    el = parent;
  }
  return best;
}

function firstImage($, container, baseUrl) {
  const img = $(container).find('img').first();
  if (!img.length) return null;
  const srcset = (img.attr('srcset') || img.attr('data-srcset') || '').split(',')[0]?.trim().split(/\s+/)[0];
  return (
    httpsOrNull(img.attr('src'), baseUrl) ||
    httpsOrNull(img.attr('data-src'), baseUrl) ||
    httpsOrNull(srcset, baseUrl)
  );
}

export function parseDomTiles($, baseUrl) {
  const tiles = new Map();

  $('a[href]').each((_, a) => {
    const href = $(a).attr('href');
    const id = matchProductId(href, { requireHtml: true });
    if (!id || tiles.has(id)) return;

    const url = cleanProductUrl(href, baseUrl);
    if (!url) return;

    const container = findTileContainer($, a);
    const parts = textParts(container);
    const text = parts.join(' | ');

    const nameCandidates = [
      $(a).attr('aria-label'),
      $(a).attr('title'),
      $(container).find('img[alt]').first().attr('alt'),
      collapse($(a).text()),
    ].map(collapse);
    // Na kafelkach Zalando alt zdjęcia to długi opis wyglądu ("Modelka ma na sobie…"), a nie nazwa.
    // Nazwą jest więc czytelny slug z adresu produktu, a opis zdjęcia idzie do osobnego pola.
    const alt = nameCandidates.find((n) => n.length >= 3) || '';
    const name = slugToName(url) || alt || id;
    const description = alt && alt.toLowerCase() !== name.toLowerCase() ? alt : null;

    const sizeMatch = text.match(/rozmiar:?\s*(?:\|\s*)?([^|]{1,15})/i);
    const size = sizeMatch ? sizeMatch[1].trim().replace(/[.,;:]+$/, '') || null : null;

    tiles.set(id, {
      id,
      name: name.slice(0, 200),
      description: description ? description.slice(0, 300) : null,
      url,
      price: currentPriceFromText(text),
      size,
      image: firstImage($, container, baseUrl),
    });
  });

  return tiles;
}

// ── ID wszystkich produktów strony (także tych bez szczegółów) ───────────────
//
// Zalando renderuje w HTML pełne dane (nazwa, cena, link) tylko dla pierwszych ~24 produktów strony,
// a reszty (do 84) doładowuje przeglądarka po przewinięciu. W HTML jest jednak lista ID całej strony:
// {"node":{"__typename":"Product","id":"ern:product::ZIR0472RN-001",...}}.

const CONNECTION_ID_RE = /"node":\{"__typename":"Product","id":"ern:product::([A-Za-z0-9]{9}-[A-Za-z0-9]{3})"/g;

function connectionIds(html) {
  const ids = [];
  const seen = new Set();
  for (const m of html.matchAll(CONNECTION_ID_RE)) {
    const id = m[1].toLowerCase();
    if (!seen.has(id)) {
      seen.add(id);
      ids.push(id);
    }
  }
  return ids;
}

// ── Strategia 2: blob hydratacji ─────────────────────────────────────────────

export function parseHydrationObjects($) {
  const objects = [];
  let markers = 0;

  $('script').each((_, el) => {
    const content = $(el).html();
    if (!content) return;
    for (const marker of HYDRATION_MARKERS) {
      let pos = 0;
      while ((pos = content.indexOf(marker, pos)) !== -1) {
        markers++;
        const afterMarker = pos + marker.length;
        pos = afterMarker;
        const braceStart = content.indexOf('{', afterMarker);
        if (braceStart === -1 || braceStart - afterMarker > 20) continue;
        const json = extractBalancedJson(content, braceStart);
        if (!json) continue;
        try {
          objects.push(JSON.parse(json));
        } catch {
          // fragment nie jest czystym JSON-em
        }
      }
    }
  });

  return { objects, markers };
}

/** Przechodzi po obiekcie w kolejności występowania (bez rekurencji). */
function* walk(root) {
  const stack = [root];
  const seen = new WeakSet();
  while (stack.length) {
    const cur = stack.pop();
    if (!cur || typeof cur !== 'object' || seen.has(cur)) continue;
    seen.add(cur);
    yield cur;
    const children = Array.isArray(cur) ? cur : Object.values(cur);
    for (let i = children.length - 1; i >= 0; i--) {
      if (children[i] && typeof children[i] === 'object') stack.push(children[i]);
    }
  }
}

function priceFromBlob(o) {
  const found = [];
  const visit = (value, path, depth) => {
    if (depth > 4 || value == null) return;
    if (typeof value === 'string') {
      for (const a of amountsInText(value)) found.push({ amount: a.amount, path });
    } else if (typeof value === 'object') {
      for (const [k, v] of Object.entries(value)) visit(v, `${path}.${k}`, depth + 1);
    }
  };
  for (const key of ['price', 'displayPrice', 'pricing']) visit(o[key], key, 0);

  const usable = found.filter((f) => !/lowest|30|previous|strike|before/i.test(f.path));
  const promo = usable.filter((f) => /promo|current|sale|special|final|discount/i.test(f.path));
  const pool = promo.length ? promo : usable;
  return pool.length ? Math.min(...pool.map((f) => f.amount)) : null;
}

/** Cena z pola displayPrice karty produktu: aktualna (też promocyjna) kwota w zł. */
function priceFromDisplayPrice(dp) {
  if (!dp || typeof dp !== 'object') return null;
  const current = Number(dp.trackingCurrentAmount);
  if (Number.isFinite(current) && current > 0) return current;
  for (const key of ['promotional', 'original']) {
    const cents = Number(dp[key]?.amount);
    if (Number.isFinite(cents) && cents > 0) return cents / 100; // kwoty w groszach
  }
  return null;
}

function blobCandidate(o, baseUrl) {
  if (typeof o.name !== 'string' || !o.name.trim()) return null;

  let id = null;
  for (const key of ['sku', 'urlKey', 'url', 'uri', 'href', 'productUrl', 'link']) {
    id = matchProductId(o[key]);
    if (id) break;
  }
  if (!id) return null;

  const brand = typeof o.brand === 'string' ? o.brand : o.brand?.name;
  const baseName = collapse(o.name);
  const name = brand && !baseName.toLowerCase().startsWith(String(brand).toLowerCase())
    ? `${collapse(brand)} - ${baseName}`
    : baseName;

  let url = null;
  if (typeof o.urlKey === 'string' && o.urlKey) {
    url = cleanProductUrl(`/${o.urlKey.replace(/^\/|\.html$/g, '')}.html`, baseUrl);
  }
  if (!url) {
    for (const key of ['url', 'uri', 'href', 'productUrl', 'link']) {
      if (typeof o[key] === 'string' && matchProductId(o[key])) {
        url = cleanProductUrl(o[key], baseUrl);
        if (url) break;
      }
    }
  }

  // Pre-owned ma jeden wariant ("simples": [{ size }]) — to rozmiar sztuki.
  const simple = Array.isArray(o.simples) && o.simples.length === 1 ? o.simples[0]?.size : null;
  const rawSize = typeof o.size === 'string' ? o.size : simple;
  const size = typeof rawSize === 'string' && rawSize.trim() ? rawSize.trim() : null;
  const photo = Array.isArray(o.gallery) ? o.gallery[0]?.galleryMedium : null;
  const image = httpsOrNull(o.imageUrl ?? o.image ?? photo?.uri, baseUrl);
  const description = typeof photo?.alternativeText === 'string' ? collapse(photo.alternativeText) : null;

  return {
    id,
    name: name.slice(0, 200),
    description,
    url,
    price: priceFromDisplayPrice(o.displayPrice) ?? priceFromBlob(o),
    size,
    image,
  };
}

export function collectBlobProducts(objects, baseUrl) {
  const products = new Map();
  for (const root of objects) {
    for (const node of walk(root)) {
      if (Array.isArray(node)) continue;
      const cand = blobCandidate(node, baseUrl);
      if (!cand) continue;
      const prev = products.get(cand.id);
      if (!prev) {
        products.set(cand.id, cand);
      } else {
        for (const [k, v] of Object.entries(cand)) {
          if (prev[k] == null && v != null) prev[k] = v; // uzupełnij braki z kolejnych, częściowych zapytań
        }
      }
    }
  }
  return products;
}

/** Zarys struktury hydratacji do trybu --debug. */
function hydrationOutline(objects) {
  const first = objects[0];
  if (!first || typeof first !== 'object') return null;
  const cache = first.cache ?? first.graphqlCache;
  const cacheKeys = cache && typeof cache === 'object' ? Object.keys(cache) : [];
  const firstEntry = cacheKeys.length ? cache[cacheKeys[0]] : null;
  return {
    topLevelKeys: Object.keys(first).slice(0, 12),
    cacheEntries: cacheKeys.length,
    firstCacheKey: cacheKeys[0] ?? null,
    firstEntryKeys: firstEntry && typeof firstEntry === 'object' ? Object.keys(firstEntry).slice(0, 12) : null,
    firstEntryDataKeys: firstEntry?.data && typeof firstEntry.data === 'object' ? Object.keys(firstEntry.data).slice(0, 12) : null,
  };
}

// ── Złączenie ────────────────────────────────────────────────────────────────

function mergeItem(dom, blob) {
  return {
    id: dom.id,
    name: dom.name || blob?.name || dom.id,
    description: dom.description ?? blob?.description ?? null,
    url: dom.url || blob?.url || null,
    price: dom.price ?? blob?.price ?? null,
    size: dom.size ?? blob?.size ?? null,
    image: dom.image ?? blob?.image ?? null,
  };
}

/**
 * Filtry wpisu: "match" (URL produktu musi zawierać tekst) i "exclude" (odrzuca produkty, których NAZWA
 * ze sluga w adresie zawiera podany fragment; celowo nie sprawdzamy opisu zdjęcia, bo wspomina o dodatkach).
 * @returns {{ items: object[], excluded: number }}
 */
export function applyFilters(items, options = {}) {
  let out = items;
  if (options.match) {
    const needle = options.match.toLowerCase();
    out = out.filter((it) => (it.url ?? '').toLowerCase().includes(needle));
  }
  let excluded = 0;
  const needles = (options.exclude ?? []).map(foldText).filter(Boolean);
  if (needles.length > 0) {
    const before = out.length;
    out = out.filter((it) => {
      const haystack = foldText(`${it.name} ${it.url ?? ''}`);
      return !needles.some((needle) => haystack.includes(needle));
    });
    excluded = before - out.length;
  }
  return { items: out, excluded };
}

/**
 * Parsuje HTML listingu.
 * @param {string} html
 * @param {string} baseUrl
 * @param {{ match?: string|null }} [options] — opcjonalny filtr: URL produktu musi zawierać ten tekst
 * @returns {{ items: object[], found: number, undetailedIds: string[], allIds: string[], filteredIds: string[],
 *   source: 'dom'|'dom+blob'|'blob'|'none', stats: object }}
 */
export function parseListing(html, baseUrl, options = {}) {
  const $ = cheerio.load(html);
  const dom = parseDomTiles($, baseUrl);
  const hydration = parseHydrationObjects($);
  const blob = collectBlobProducts(hydration.objects, baseUrl);

  let items;
  let source;
  if (dom.size > 0) {
    source = blob.size > 0 ? 'dom+blob' : 'dom';
    items = [...dom.values()].map((d) => mergeItem(d, blob.get(d.id)));
  } else if (blob.size > 0) {
    source = 'blob';
    items = [...blob.values()];
  } else {
    source = 'none';
    items = [];
  }

  const found = items.length; // ile produktów ze szczegółami było na stronie przed filtrami

  // Produkty z listy strony, dla których HTML nie ma szczegółów (doładowuje je dopiero przeglądarka).
  const detailed = new Set(items.map((it) => it.id));
  const listedIds = connectionIds(html);
  const undetailedIds = listedIds.filter((id) => !detailed.has(id));
  // Wszystkie ID ze strony (w kolejności listy: najnowsze pierwsze), także te z samym ID.
  const allIds = [...new Set([...listedIds, ...items.map((it) => it.id)])];

  const filtered = applyFilters(items, options);
  const kept = new Set(filtered.items.map((it) => it.id));
  // Widoczne produkty odrzucone przez "match"/"exclude": znamy je, ale nie alarmujemy.
  const filteredIds = items.filter((it) => !kept.has(it.id)).map((it) => it.id);
  items = filtered.items;
  const excluded = filtered.excluded;

  return {
    items,
    found,
    undetailedIds,
    allIds,
    filteredIds,
    source,
    stats: {
      excluded,
      listedIds: listedIds.length,
      title: collapse($('title').first().text()),
      htmlLength: html.length,
      domTiles: dom.size,
      blobProducts: blob.size,
      hydrationMarkers: hydration.markers,
      hydrationObjects: hydration.objects.length,
      hydrationOutline: hydrationOutline(hydration.objects),
      blobSample: blob.size ? [...blob.values()].slice(0, 2) : [],
    },
  };
}
