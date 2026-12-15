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
import { fetchHtml } from '../src/http.js';
import { parseListing, matchProductId } from '../src/parser.js';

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

export async function buildReport({ url, fetch = fetchHtml, delayMs = 3000, knownCount = null }) {
  const out = [`RAPORT LISTINGU ${new Date().toISOString()}`, `adres: ${url}`];
  const pages = [];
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
  }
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
