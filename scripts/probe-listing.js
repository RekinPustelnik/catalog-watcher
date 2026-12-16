// =============================================================================
// probe-listing.js — diagnostyka listingu Zalando
//
// Pokazuje, ile produktów faktycznie jest w HTML-u strony listy i gdzie siedzą (kafelki w DOM,
// blob hydratacji, inne miejsca), oraz szuka śladów doładowywania reszty (GraphQL, kursory,
// paginacja). Służy do wyjaśnienia, dlaczego bot widzi 24 produkty na stronie, gdy przeglądarka
// pokazuje ich więcej.
//
// Użycie:
//   node scripts/probe-listing.js [fragment etykiety lub URL] [plik-raportu]
//   np. node scripts/probe-listing.js Guess probe-output/listing-report.txt
// =============================================================================

import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as cheerio from 'cheerio';

import { loadWatchlist, pageUrl } from '../src/config.js';
import { fetchHtml, getClient } from '../src/http.js';
import { parseListing, matchProductId, parseHydrationObjects, parseDomTiles, collectBlobProducts } from '../src/parser.js';
import { findProductCardTemplate, fetchProductCard } from '../src/graphql.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const collapse = (text) => String(text ?? '').replace(/[\s ]+/g, ' ').trim();
const clip = (text, max) => {
  const t = collapse(text);
  return t.length > max ? `${t.slice(0, max)}…` : t;
};

const ID_RE = /(?<![A-Za-z0-9])([A-Za-z0-9]{9}-[A-Za-z0-9]{3})(?![A-Za-z0-9-])/g;
const DATA_KEYWORDS = [
  'graphql', 'persistedQuery', 'operationName', 'sha256Hash', 'hasNextPage', 'endCursor', 'nextPage',
  'totalCount', 'totalPages', 'pageSize', 'numberOfPages', 'productCount', 'articlesCount', 'itemsPerPage',
  'infinite', 'loadMore', 'lazy',
];

/** Wyciąga ID produktów w stylu Zalando (np. zir047f7l-001) z dowolnego tekstu, bez rozróżniania wielkości liter. */
function idsIn(text) {
  const ids = new Set();
  for (const m of text.matchAll(ID_RE)) {
    const id = m[1].toLowerCase();
    if (/\d/.test(id)) ids.add(id);
  }
  return ids;
}

function context(text, needle, radius = 110) {
  const pos = text.indexOf(needle);
  if (pos === -1) return null;
  return clip(text.slice(Math.max(0, pos - radius), pos + needle.length + radius), radius * 2 + needle.length + 4);
}

/**
 * Analizuje HTML jednej strony listy i zwraca linie raportu oraz zbiór ID z linków do produktów.
 * @returns {{ lines: string[], hrefIds: Set<string> }}
 */
export function analyzeListingPage(html, url, { knownCount = null } = {}) {
  const $ = cheerio.load(html);
  const lines = [];
  const add = (...l) => lines.push(...l);

  const parsed = parseListing(html, url);
  const hrefIds = new Set();
  $('a[href]').each((_, el) => {
    const id = matchProductId($(el).attr('href'));
    if (id) hrefIds.add(id.toLowerCase());
  });
  const allIds = idsIn(html);
  const extraIds = [...allIds].filter((id) => !hrefIds.has(id));

  add(`title: ${collapse($('title').first().text())}`);
  add(`długość HTML: ${html.length}`);
  add(`produkty z parsera: ${parsed.items.length} (źródło: ${parsed.source}; kafelki DOM: ${parsed.stats.domTiles}; blob: ${parsed.stats.blobProducts})`);
  add(`<article>: ${$('article').length}, <li>: ${$('li').length}, <a href*=".html">: ${$('a[href*=".html"]').length}, <img>: ${$('img').length}, img loading=lazy: ${$('img[loading="lazy"]').length}`);
  add(`unikalne ID produktów w linkach <a>: ${hrefIds.size}`);
  add(`unikalne ID wszędzie w HTML (linki, JSON, obrazki…): ${allIds.size}; poza linkami <a>: ${extraIds.length}`);
  for (const id of extraIds.slice(0, 4)) add(`   ID spoza linków: ${id} → ${context(html, id) ?? context(html, id.toUpperCase())}`);

  add('', 'hydratacja:', `   markery: ${parsed.stats.hydrationMarkers}, obiekty: ${parsed.stats.hydrationObjects}`);
  add(`   zarys: ${JSON.stringify(parsed.stats.hydrationOutline)}`);

  // Duże skrypty i ile ID zawierają.
  const scripts = [];
  $('script').each((_, el) => {
    const content = $(el).html() ?? '';
    if (content.length < 3000) return;
    const keywords = DATA_KEYWORDS.filter((k) => content.includes(k));
    scripts.push({
      id: $(el).attr('id') || '-',
      type: $(el).attr('type') || 'js',
      length: content.length,
      ids: idsIn(content).size,
      keywords,
      head: clip(content, 110),
    });
  });
  scripts.sort((a, b) => b.ids - a.ids || b.length - a.length);
  add('', `duże skrypty (≥3000 znaków): ${scripts.length}`);
  for (const s of scripts.slice(0, 10)) {
    add(`   • id=${s.id} type=${s.type} długość=${s.length} ID-produktów=${s.ids} słowa=[${s.keywords.join(',')}]`, `     ${s.head}`);
  }

  // Słowa kluczowe paginacji/doładowywania — po 2 konteksty.
  add('', 'słowa kluczowe (po max 2 konteksty):');
  const needles = [...DATA_KEYWORDS];
  if (knownCount) needles.push(String(knownCount));
  for (const needle of needles) {
    let from = 0;
    let shown = 0;
    let total = 0;
    while (true) {
      const pos = html.indexOf(needle, from);
      if (pos === -1) break;
      total++;
      if (shown < 2) {
        add(`   "${needle}": ${clip(html.slice(Math.max(0, pos - 100), pos + needle.length + 140), 260)}`);
        shown++;
      }
      from = pos + needle.length;
    }
    if (total > 2) add(`   "${needle}": (łącznie ${total}×)`);
  }

  // Adresy wyglądające na API.
  const urls = new Set();
  for (const raw of html.match(/https?:(?:\\?\/){2}[^"'\s<>]+/g) ?? []) {
    const u = raw.replace(/\\\//g, '/').replace(/\\+$/, '');
    if (/graphql|\/api\/|\/_|catalog|article/i.test(u) && !/\.(png|jpe?g|webp|gif|svg|css|woff2?|ico|js)(\?|$)/i.test(u)) urls.add(u);
  }
  add('', `adresy wyglądające na API: ${urls.size}`);
  for (const u of [...urls].slice(0, 12)) add(`   • ${clip(u, 220)}`);

  return { lines, hrefIds };
}

/** Zarys zapytań GraphQL z hydratacji i próba powtórzenia ich zapytaniem POST (czy da się dociągnąć dane produktów). */
async function graphqlSection(html, pageUrl1, { replay = true, post = null } = {}) {
  const $ = cheerio.load(html);
  const { objects } = parseHydrationObjects($);
  const out = ['', '---------- GraphQL z hydratacji ----------'];
  const entries = [];
  for (const [oi, obj] of objects.entries()) {
    const cache = obj?.cache ?? obj?.graphqlCache;
    if (!cache || typeof cache !== 'object') continue;
    for (const [rawKey, value] of Object.entries(cache)) {
      let key = null;
      try { key = JSON.parse(rawKey); } catch { /* klucz nie jest JSON-em */ }
      const json = JSON.stringify(value ?? null);
      entries.push({ oi, rawKey, key, products: (json.match(/"__typename":"Product"/g) ?? []).length, named: (json.match(/"__typename":"Product"[^}]*"name":/g) ?? []).length, size: json.length, valueKeys: value && typeof value === 'object' ? Object.keys(value).slice(0, 6) : [] });
    }
  }
  out.push(`wpisów cache: ${entries.length} (obiektów hydratacji: ${objects.length})`);
  for (const e of entries) {
    out.push(`• obj${e.oi} id=${String(e.key?.id ?? '?').slice(0, 12)} produkty=${e.products} zNazwą=${e.named} rozmiar=${e.size} klucze=[${e.valueKeys.join(',')}]`);
    out.push(`    variables: ${clip(JSON.stringify(e.key?.variables ?? e.rawKey), 520)}`);
  }

  if (!replay) return out;
  const origin = new URL(pageUrl1).origin;
  const candidates = entries.filter((e) => e.key?.id && e.products > 0).sort((a, b) => b.products - a.products).slice(0, 2);
  out.push('', `próba powtórzenia zapytań (${candidates.length}):`);
  for (const e of candidates) {
    for (const endpoint of [`${origin}/api/graphql/`]) {
      try {
        const res = await post(endpoint, e.rawKey, pageUrl1);
        const text = await res.text();
        out.push(`• POST ${endpoint} id=${e.key.id.slice(0, 12)} → HTTP ${res.status}, ${text.length} znaków, produktów w odpowiedzi: ${(text.match(/"__typename":"Product"/g) ?? []).length}`);
        out.push(`    ${clip(text, 420)}`);
      } catch (err) {
        out.push(`• POST ${endpoint} id=${e.key.id.slice(0, 12)} → błąd: ${err.message}`);
      }
    }
  }
  return out;
}

/** Ścieżki w odpowiedzi JSON, które wyglądają na ceny (do ustalenia, gdzie Zalando trzyma cenę produktu). */
function pricePaths(text) {
  let json;
  try { json = JSON.parse(text); } catch { return ['    (odpowiedź nie jest JSON-em)']; }
  const lines = [];
  const seen = new Set();
  const visit = (value, path, depth) => {
    if (depth > 9 || value == null || lines.length >= 45) return;
    if (typeof value === 'object') {
      for (const [k, v] of Object.entries(value)) visit(v, `${path}.${k}`, depth + 1);
      return;
    }
    const generic = path.replace(/\.\d+/g, '[]');
    const interesting = /price|amount|money|discount|original|sale|promo|zł|pln|currency|flag/i.test(path) || (typeof value === 'string' && /zł|pln/i.test(value));
    if (!interesting) return;
    const key = `${generic}=${String(value).slice(0, 40)}`;
    if (seen.has(key)) return;
    seen.add(key);
    lines.push(`    ${path} = ${clip(String(value), 90)}`);
  };
  visit(json, '$', 0);
  const product = json?.data?.product ?? {};
  const top = Object.keys(product);
  const extra = ['simples', 'condition', 'brand', 'displayPrice', 'presentation'].map((k) => `    ${k}: ${clip(JSON.stringify(product[k]), k === 'simples' ? 900 : 350)}`);
  return [`    pola produktu: ${top.join(',')}`, ...extra, ...(lines.length ? lines : ['    (brak pól wyglądających na cenę)'])];
}

/** Czy zapytanie o kartę produktu działa dla ukrytych ID i czy cena z niego zgadza się z ceną z kafelka. */
async function cardSection(html, pageUrl1, { fetchCard = fetchProductCard } = {}) {
  const out = ['', '---------- Karty produktów przez GraphQL ----------'];
  const template = findProductCardTemplate(html);
  if (!template) {
    out.push('brak szablonu zapytania o kartę produktu w hydratacji');
    return out;
  }
  out.push(`szablon: id=${template.id.slice(0, 12)}…, zmienne: ${clip(JSON.stringify(template.variables), 400)}`);

  // Zgodność cen: kafelek DOM kontra blob z hydratacji (czy porównania cen będą spójne).
  const $ = cheerio.load(html);
  const dom = parseDomTiles($, pageUrl1);
  const blob = collectBlobProducts(parseHydrationObjects($).objects, pageUrl1);
  let same = 0;
  const diffs = [];
  for (const [id, d] of dom) {
    const b = blob.get(id);
    if (!b) continue;
    if (d.price === b.price) same++;
    else diffs.push(`${id}: DOM=${d.price} blob=${b.price}`);
  }
  out.push(`ceny DOM vs blob: zgodne ${same}, różne ${diffs.length}${diffs.length ? ` — ${diffs.slice(0, 6).join('; ')}` : ''}`);

  const parsed = parseListing(html, pageUrl1);
  const hidden = parsed.undetailedIds.slice(0, 3);
  const visible = [...dom.keys()].slice(0, 1);
  for (const [label, ids] of [['ukryty', hidden], ['widoczny', visible]]) {
    for (const id of ids) {
      const res = await fetchCard({ template, productId: id, baseUrl: pageUrl1, referer: pageUrl1 });
      const domPrice = dom.get(id)?.price;
      out.push(`• ${label} ${id}: ${res.ok ? 'OK' : `BŁĄD ${res.error}`}${res.status ? ` (HTTP ${res.status}` + `, ${res.text?.length ?? 0} znaków)` : ''}`);
      if (res.ok) out.push(`    sparsowane: ${JSON.stringify({ ...res.item, image: res.item.image ? '…' : null })}${label === 'widoczny' ? ` | cena z kafelka: ${domPrice}` : ''}`);
      out.push(`    surowa odpowiedź: ${clip(res.text ?? '', 200)}`);
      if (res.text && (label === 'widoczny' || id === hidden[0])) out.push(...pricePaths(res.text));
      await sleep(600);
    }
  }
  return out;
}

function defaultPost(endpoint, body, referer) {
  const origin = new URL(endpoint).origin;
  return getClient('chrome').fetch(endpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      'Accept-Language': 'pl-PL,pl;q=0.9,en-US;q=0.8,en;q=0.7',
      Origin: origin,
      Referer: referer,
    },
    body,
  });
}

export async function buildReport({ url, fetch = fetchHtml, delayMs = 3000, knownCount = null, replay = true, post = defaultPost }) {
  const out = [`RAPORT LISTINGU ${new Date().toISOString()}`, `adres: ${url}`];
  const pages = [];
  let firstHtml = null;
  for (const page of [1, 2]) {
    if (page > 1) await sleep(delayMs);
    const pUrl = pageUrl(url, page);
    out.push('', `========== STRONA ${page}: ${pUrl} ==========`);
    const res = await fetch(pUrl);
    if (!res.ok) {
      out.push(`nie udało się pobrać: ${res.error}${res.blocked ? ' (blokada)' : ''}`);
      break;
    }
    const { lines, hrefIds } = analyzeListingPage(res.html, pUrl, { knownCount });
    out.push(...lines);
    pages.push(hrefIds);
    if (page === 1) firstHtml = res.html;
  }
  if (firstHtml) out.push(...await graphqlSection(firstHtml, pageUrl(url, 1), { replay: false, post }));
  if (firstHtml && replay) out.push(...await cardSection(firstHtml, pageUrl(url, 1)));
  if (pages.length === 2) {
    const overlap = [...pages[1]].filter((id) => pages[0].has(id)).length;
    out.push('', `wspólne ID stron 1 i 2 (linki): ${overlap} z ${pages[1].size}`);
  }
  return out.join('\n') + '\n';
}

async function main() {
  const [, , query = 'Guess', outFile = 'probe-output/listing-report.txt'] = process.argv;
  let url = query;
  if (!/^https?:\/\//.test(query)) {
    const watches = await loadWatchlist(path.join(ROOT, 'watchlist.json'));
    const found = watches.find((w) => w.label.toLowerCase().includes(query.toLowerCase()));
    if (!found) throw new Error(`Brak wpisu w watchliście pasującego do "${query}"`);
    url = found.url;
  }
  const report = await buildReport({ url, knownCount: process.env.PROBE_KNOWN_COUNT || null });
  await mkdir(path.dirname(outFile), { recursive: true });
  await writeFile(outFile, report, 'utf8');
  console.log(report);
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
