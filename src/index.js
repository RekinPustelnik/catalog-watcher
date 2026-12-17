// =============================================================================
// index.js — orkiestracja: watchlist → pobranie listingu → diff ze stanem → Discord
//
// Użycie:
//   node src/index.js              normalny run (alerty + zapis state.json)
//   node src/index.js --dry-run    pokazuje, co by wysłał; nic nie wysyła ani nie zapisuje
//   node src/index.js --debug      zapisuje HTML do debug/ i wypisuje strukturę danych;
//                                  nic nie wysyła ani nie zapisuje
//
// Kody wyjścia: 0 = ok (także gdy Zalando zablokowało pobranie — stan zostaje nietknięty),
//               1 = błąd konfiguracji / uszkodzony stan / nieprawidłowy webhook.
// =============================================================================

import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { loadWatchlist, pageUrl } from './config.js';
import { fetchHtml } from './http.js';
import { parseListing } from './parser.js';
import { findProductCardTemplate } from './graphql.js';
import { fetchDetails } from './details.js';
import {
  loadState, saveState, serializeState, diffWatch, knownIds, revertFailedDeliveries, markFailure, hoursSince,
} from './state.js';
import { validateWebhookUrl, sendAlerts, sendNotice, formatPln } from './discord.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_FAILURE_ALERT_HOURS = 6;
// Ile stron listy przeglądamy najwyżej w jednym runie, szukając znanego produktu (zwykle wystarcza pierwsza).
export const MAX_CRAWL_PAGES = 5;

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const defaultDelayMs = () => 2000 + Math.random() * 3000;
const defaultDetailDelayMs = () => 400 + Math.random() * 500;

function slugify(text) {
  return text.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'watch';
}

/**
 * Pobiera listing od pierwszej strony i szuka nowych produktów.
 *
 *  - Porównujemy ID wszystkich produktów strony (84, z czego tylko ~24 ma szczegóły w HTML) ze stanem.
 *  - Jeśli na stronie nie ma ani jednego znanego produktu, wszystkie są nowe i idziemy na następną stronę
 *    (do MAX_CRAWL_PAGES). Pierwszy run (zasiew) bierze tylko pierwszą stronę.
 *  - Nowe produkty bez szczegółów w HTML dociągamy po ID zapytaniem GraphQL o kartę produktu.
 */
async function scrapeWatch(watch, prev, ctx) {
  const seeding = !prev?.seededAt;
  const known = knownIds(prev, ctx.now);

  const details = new Map(); // id → produkt ze szczegółami (po filtrach), z HTML lub z zapytania o kartę
  const seenIds = new Set();
  const allIds = []; // wszystkie ID z przeglądanych stron, w kolejności listy
  const hiddenIds = new Set(); // ID bez szczegółów w HTML
  const filteredIds = new Set(); // widoczne produkty odrzucone przez "match"/"exclude"
  const pageStats = [];
  let cardTemplate = null;
  let cardUrl = null;
  let pagesFetched = 0;
  let capped = false;

  for (let page = 1; ; page++) {
    if (page > 1) await ctx.sleep(ctx.delayMs());

    const url = pageUrl(watch.url, page);
    const res = await ctx.fetchHtml(url);
    if (!res.ok) {
      if (page === 1) return { ok: false, blocked: res.blocked, error: res.error, pageStats };
      ctx.log.warn(`  ⚠ Strona ${page} nie została pobrana (${res.error}) — używam wyników z wcześniejszych stron`);
      break;
    }

    if (ctx.debugDir) {
      await mkdir(ctx.debugDir, { recursive: true });
      await writeFile(path.join(ctx.debugDir, `${ctx.slug}-p${page}.html`), res.html, 'utf8');
    }

    const parsed = parseListing(res.html, url, { match: watch.match, exclude: watch.exclude });
    pageStats.push({ page, url, source: parsed.source, items: parsed.items.length, ids: parsed.allIds.length, ...parsed.stats });

    // Pusta strona = brak jakichkolwiek produktów (same odfiltrowane to normalna sytuacja).
    if (parsed.allIds.length === 0) {
      if (page === 1) {
        return {
          ok: false,
          blocked: false,
          error: `nie znaleziono produktów na stronie (tytuł: "${parsed.stats.title}")`,
          pageStats,
        };
      }
      break;
    }

    const fresh = parsed.allIds.filter((id) => !seenIds.has(id));
    if (fresh.length === 0 && page > 1) {
      ctx.log.warn(`  ⚠ Strona ${page} nie zawiera nowych produktów (parametr ?p= może nie działać) — przerywam`);
      break;
    }
    for (const id of fresh) {
      seenIds.add(id);
      allIds.push(id);
    }
    for (const item of parsed.items) if (!details.has(item.id)) details.set(item.id, item);
    for (const id of parsed.undetailedIds) hiddenIds.add(id);
    for (const id of parsed.filteredIds) filteredIds.add(id);
    pagesFetched = page;

    if (!seeding && !cardTemplate && parsed.undetailedIds.some((id) => !known.has(id))) {
      cardTemplate = findProductCardTemplate(res.html);
      cardUrl = url;
    }

    if (seeding) break; // zasiew: tylko pierwsza strona, wszystko zapisujemy po cichu
    if (parsed.allIds.some((id) => known.has(id))) break; // jest znany produkt → nowsze są wyżej
    if (page >= MAX_CRAWL_PAGES) {
      capped = true;
      break;
    }
  }

  // Nowe produkty bez szczegółów (nieznane, a nie dostały ich z HTML żadnej strony): dociągamy po ID.
  const pendingIds = seeding ? [] : allIds.filter((id) => hiddenIds.has(id) && !details.has(id) && !known.has(id));
  let fetchedInfo = { fetched: 0, failedIds: [], notTriedIds: [], aborted: false, noTemplate: false };
  let detailFilteredIds = [];
  if (pendingIds.length > 0) {
    if (!cardTemplate) {
      fetchedInfo = { ...fetchedInfo, failedIds: pendingIds, noTemplate: true };
    } else {
      const det = await fetchDetails({
        ids: pendingIds,
        template: cardTemplate,
        baseUrl: cardUrl,
        referer: cardUrl,
        filters: { match: watch.match, exclude: watch.exclude },
        sleep: ctx.sleep,
        delayMs: ctx.detailDelayMs,
        log: ctx.log,
        fetchCard: ctx.fetchCard,
      });
      for (const item of det.items) details.set(item.id, item);
      detailFilteredIds = det.filteredIds;
      fetchedInfo = {
        fetched: det.items.length + det.filteredIds.length,
        failedIds: det.failedIds,
        notTriedIds: det.notTriedIds,
        aborted: det.aborted,
        noTemplate: false,
      };
    }
  }

  // Produkty bez szczegółów, których nie udało się dociągnąć, zostają "nowe" (następny run spróbuje ponownie).
  const unresolved = new Set([...fetchedInfo.failedIds, ...fetchedInfo.notTriedIds]);
  const rank = new Map(allIds.map((id, i) => [id, i]));
  const items = [...details.values()].sort((a, b) => rank.get(a.id) - rank.get(b.id));
  const idOnlyIds = allIds.filter((id) => !details.has(id) && !unresolved.has(id));

  return {
    ok: true,
    items,
    idOnlyIds,
    listed: allIds.length,
    hidden: hiddenIds.size,
    filtered: filteredIds.size + detailFilteredIds.length,
    fetched: fetchedInfo.fetched,
    unresolved: [...unresolved],
    aborted: fetchedInfo.aborted,
    noTemplate: fetchedInfo.noTemplate,
    pagesFetched,
    capped,
    seeding,
    pageStats,
  };
}

function describeAlert(alert) {
  const { item } = alert;
  const price = item.price != null ? formatPln(item.price) : 'brak ceny';
  const size = item.size ? `, rozmiar ${item.size}` : '';
  return `🆕 ${item.name} — ${price}${size}\n     ${item.url ?? ''}`;
}

/**
 * Jeden przebieg dla całej watchlisty.
 * Opcje pozwalają podmienić zależności w testach.
 */
export async function run(options = {}) {
  const o = {
    watchlistPath: path.join(ROOT, 'watchlist.json'),
    statePath: path.join(ROOT, 'state.json'),
    debugDir: path.join(ROOT, 'debug'),
    webhookUrl: process.env.DISCORD_WEBHOOK_URL,
    dryRun: false,
    debug: false,
    failureAlertHours: DEFAULT_FAILURE_ALERT_HOURS,
    log: console,
    sleep: defaultSleep,
    delayMs: defaultDelayMs,
    detailDelayMs: defaultDetailDelayMs,
    fetchCard: undefined,
    now: () => new Date(),
    fetchHtml,
    discordFetch: undefined,
    ...options,
  };
  const { log } = o;
  const readOnly = o.dryRun || o.debug;

  let webhookUrl = null;
  if (!readOnly) {
    if (!o.webhookUrl) throw new Error('Brak DISCORD_WEBHOOK_URL (ustaw secret w repo albo użyj --dry-run)');
    webhookUrl = validateWebhookUrl(o.webhookUrl);
  }

  const watches = await loadWatchlist(o.watchlistPath);
  const { state, text: originalText } = await loadState(o.statePath);
  const discordOpts = { fetchImpl: o.discordFetch, sleep: o.sleep, log };

  const summary = [];
  let lastSerialized = originalText;

  const persist = async () => {
    if (readOnly) return;
    const serialized = serializeState(state);
    if (serialized !== lastSerialized) {
      await saveState(o.statePath, state);
      lastSerialized = serialized;
    }
  };

  for (let i = 0; i < watches.length; i++) {
    const watch = watches[i];
    const now = o.now();
    if (i > 0) await o.sleep(o.delayMs());

    log.log(`\n▶ ${watch.label} [${watch.kind}]\n  ${watch.url}`);

    const prev = state.watches[watch.url];
    const result = await scrapeWatch(watch, prev, {
      fetchHtml: (url) => o.fetchHtml(url),
      fetchCard: o.fetchCard,
      sleep: o.sleep,
      delayMs: o.delayMs,
      detailDelayMs: o.detailDelayMs,
      now,
      debugDir: o.debug ? o.debugDir : null,
      slug: `${String(i + 1).padStart(2, '0')}-${slugify(watch.label)}`,
      log,
    });

    if (o.debug) {
      log.log(JSON.stringify({ watch: watch.label, ok: result.ok, error: result.error ?? null, pages: result.pageStats }, null, 2));
      if (result.ok) {
        for (const item of result.items.slice(0, 5)) log.log(`  • ${JSON.stringify(item)}`);
      }
      summary.push({ label: watch.label, status: result.ok ? 'ok' : 'failed', items: result.listed ?? 0 });
      continue;
    }

    // ── Porażka: stan zostaje, alarmujemy dopiero po dłuższej awarii ──────────
    if (!result.ok) {
      const kind = result.blocked ? 'zablokowane przez Zalando' : 'błąd';
      log.warn(`  ⚠ Pominięto (${kind}): ${result.error}`);
      log.log(`::warning title=${watch.label}::${kind}: ${result.error}`);

      const failed = markFailure(prev, watch, now);
      if (!failed.failureNotified && hoursSince(failed.failingSince, now) >= o.failureAlertHours) {
        const hours = Math.floor(hoursSince(failed.failingSince, now));
        if (o.dryRun) {
          log.log(`  [dry-run] wysłałbym ostrzeżenie o awarii (${hours} h)`);
        } else {
          const ok = await sendNotice(
            webhookUrl,
            `⚠️ **${watch.label}** — od ok. ${hours} h nie mogę pobrać listy (${kind}: ${result.error}). `
            + 'Dotychczasowy stan jest zachowany, alerty wrócą po odblokowaniu.',
            discordOpts,
          );
          if (ok) failed.failureNotified = true;
        }
      }
      if (!o.dryRun) state.watches[watch.url] = failed;
      await persist();
      summary.push({ label: watch.label, status: result.blocked ? 'blocked' : 'error', items: 0 });
      continue;
    }

    // ── Sukces: diff ze stanem ────────────────────────────────────────────────
    const { next, alerts, seeding } = diffWatch(prev, watch, result.items, now, { idOnlyIds: result.idOnlyIds });
    log.log(
      `  ✓ Produktów na liście: ${result.listed}`
      + ` (ze szczegółami: ${result.items.length}${result.hidden ? `, tylko ID: ${result.hidden}` : ''})`
      + `${result.pagesFetched > 1 ? `, przejrzano stron: ${result.pagesFetched}` : ''}`
      + `${result.fetched ? `, dociągnięto szczegóły po ID: ${result.fetched}` : ''}`
      + `${result.filtered ? `, pominięto przez filtry: ${result.filtered}` : ''}`
      + `${seeding ? ' (pierwszy run — zasiewam stan, bez alertów)' : ''}`,
    );

    if (result.unresolved.length > 0) {
      const why = result.noTemplate
        ? 'w HTML nie ma definicji zapytania o kartę produktu'
        : result.aborted ? 'przerwano po kolejnych błędach' : 'nie udało się lub limit na run';
      const warning = `nie dociągnięto szczegółów ${result.unresolved.length} nowych produktów (${why}) — spróbuję przy następnym runie`;
      log.warn(`  ⚠ ${warning}`);
      log.log(`::warning title=${watch.label}::${warning}`);
    }

    let delivered = alerts;
    if (alerts.length > 0) {
      if (o.dryRun) {
        log.log(`  [dry-run] alerty (${alerts.length}):`);
        for (const alert of alerts) log.log(`   ${describeAlert(alert)}`);
      } else {
        const { sent, failed } = await sendAlerts(webhookUrl, watch, alerts, discordOpts);
        delivered = sent;
        if (failed.length > 0) revertFailedDeliveries(next, failed);
        log.log(`  ✓ Wysłano alertów: ${sent.length}${failed.length ? `, nieudanych: ${failed.length} (ponowię przy następnym runie)` : ''}`);
      }
    } else if (!seeding) {
      log.log('  ✓ Bez zmian');
    }

    // Nawet po MAX_CRAWL_PAGES stronach nie trafiliśmy na znany produkt: nowości było więcej,
    // niż przeglądamy w jednym runie, więc starsze mogły nas ominąć.
    if (result.capped) {
      const warning = `na ${result.pagesFetched} przejrzanych stronach nie ma żadnego znanego produktu, więc część nowości mogła zostać pominięta`;
      log.warn(`  ⚠ ${warning}`);
      log.log(`::warning title=${watch.label}::${warning}`);
      if (!o.dryRun) {
        await sendNotice(webhookUrl, `⚠️ **${watch.label}** — ${warning}. Uruchamiaj częściej.`, discordOpts);
      }
    }

    // Koniec awarii: informacja, jeśli wcześniej wysłaliśmy ostrzeżenie.
    if (prev?.failingSince && prev.failureNotified && !readOnly) {
      await sendNotice(webhookUrl, `✅ **${watch.label}** — pobieranie znów działa.`, discordOpts);
    }

    if (!o.dryRun) state.watches[watch.url] = next;
    await persist();
    summary.push({ label: watch.label, status: 'ok', items: result.listed, alerts: delivered.length, seeded: seeding, capped: result.capped });
  }

  return summary;
}

// ── CLI ──────────────────────────────────────────────────────────────────────

async function main() {
  const args = new Set(process.argv.slice(2));
  const known = new Set(['--dry-run', '--debug']);
  for (const arg of args) {
    if (!known.has(arg)) {
      console.error(`Nieznany argument: ${arg}\nDostępne: --dry-run, --debug`);
      process.exit(1);
    }
  }

  try {
    const summary = await run({ dryRun: args.has('--dry-run'), debug: args.has('--debug') });
    console.log('\nPodsumowanie:');
    for (const s of summary) {
      console.log(`  - ${s.label}: ${s.status}, produktów: ${s.items}${s.alerts != null ? `, alertów: ${s.alerts}` : ''}${s.seeded ? ' (zasiew)' : ''}`);
    }
  } catch (err) {
    console.error(`\n✗ ${err.message}`);
    process.exit(1);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
