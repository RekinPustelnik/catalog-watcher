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
import { pickSweepIds, sweepDetails } from './sweep.js';
import {
  loadState, saveState, serializeState, diffWatch, revertFailedDeliveries, markFailure, hoursSince,
} from './state.js';
import { validateWebhookUrl, sendAlerts, sendNotice, formatPln } from './discord.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_FAILURE_ALERT_HOURS = 6;

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const defaultDelayMs = () => 2000 + Math.random() * 3000;
const defaultSweepDelayMs = () => 400 + Math.random() * 500;

function slugify(text) {
  return text.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'watch';
}

/**
 * Pobiera i parsuje listing (1..watch.pages stron). Zwraca produkty bez duplikatów.
 */
async function scrapeWatch(watch, ctx) {
  const all = new Map();
  const pageStats = [];
  let excluded = 0;
  let pagesFetched = 0;
  const listedOnly = new Set(); // ID z listy strony bez szczegółów w HTML
  let cardTemplate = null; // definicja zapytania o kartę produktu (tylko gdy wpis ma "sweep")
  let firstUrl = null;

  for (let page = 1; page <= watch.pages; page++) {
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
    pageStats.push({ page, url, source: parsed.source, items: parsed.items.length, ...parsed.stats });

    // Pusta strona to dopiero brak kafelków w ogóle; same odfiltrowane produkty to normalna sytuacja.
    if (parsed.found === 0) {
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

    excluded += parsed.stats.excluded;
    for (const id of parsed.undetailedIds) listedOnly.add(id);
    if (watch.sweep > 0 && !cardTemplate) {
      cardTemplate = findProductCardTemplate(res.html);
      firstUrl = url;
    }
    let added = 0;
    for (const item of parsed.items) {
      if (!all.has(item.id)) {
        all.set(item.id, item);
        added++;
      }
    }
    if (added === 0 && page > 1) {
      ctx.log.warn(`  ⚠ Strona ${page} nie zawiera nowych produktów (parametr ?p= może nie działać) — przerywam paginację`);
      break;
    }
    pagesFetched = page;
  }

  // Produkt bez szczegółów na jednej stronie mógł dostać je na innej (lista przesuwa się między pobraniami).
  const undetailedIds = [...listedOnly].filter((id) => !all.has(id));
  return { ok: true, items: [...all.values()], undetailedIds, excluded, pagesFetched, pageStats, cardTemplate, firstUrl };
}

function describeAlert(alert) {
  const { item } = alert;
  const price = item.price != null ? formatPln(item.price) : 'brak ceny';
  const size = item.size ? `, rozmiar ${item.size}` : '';
  if (alert.type === 'price_drop') {
    return `📉 ${item.name} — ${formatPln(alert.oldPrice)} → ${price}${size}\n     ${item.url ?? ''}`;
  }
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
    sweepDelayMs: defaultSweepDelayMs,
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

    const result = await scrapeWatch(watch, {
      fetchHtml: (url) => o.fetchHtml(url),
      sleep: o.sleep,
      delayMs: o.delayMs,
      debugDir: o.debug ? o.debugDir : null,
      slug: `${String(i + 1).padStart(2, '0')}-${slugify(watch.label)}`,
      log,
    });

    if (o.debug) {
      log.log(JSON.stringify({ watch: watch.label, ok: result.ok, error: result.error ?? null, pages: result.pageStats }, null, 2));
      if (result.ok) {
        for (const item of result.items.slice(0, 5)) log.log(`  • ${JSON.stringify(item)}`);
      }
      summary.push({ label: watch.label, status: result.ok ? 'ok' : 'failed', items: result.items?.length ?? 0 });
      continue;
    }

    const prev = state.watches[watch.url];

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

    // ── Ceny ukrytych produktów (opcjonalnie): dociągamy szczegóły przez GraphQL ───
    let attemptedIds = [];
    let sweepNote = '';
    if (watch.sweep > 0 && result.undetailedIds.length > 0) {
      if (!result.cardTemplate) {
        log.warn('  ⚠ sweep: w HTML nie ma definicji zapytania o kartę produktu — pomijam sprawdzanie ukrytych produktów');
      } else {
        const ids = pickSweepIds(result.undetailedIds, prev?.items ?? {}, watch.sweep);
        const sw = await sweepDetails({
          ids,
          template: result.cardTemplate,
          baseUrl: result.firstUrl,
          referer: result.firstUrl,
          filters: { match: watch.match, exclude: watch.exclude },
          sleep: o.sleep,
          delayMs: o.sweepDelayMs,
          log,
          fetchCard: o.fetchCard,
        });
        const got = new Set(sw.items.map((it) => it.id));
        result.items.push(...sw.items);
        result.undetailedIds = result.undetailedIds.filter((id) => !got.has(id));
        result.excluded += sw.excluded;
        attemptedIds = sw.attemptedIds;
        sweepNote = ` (sprawdzono ukryte: ${sw.attemptedIds.length - sw.failures}/${ids.length}`
          + `${sw.failures ? `, błędów: ${sw.failures}` : ''}${sw.aborted ? ', przerwano po kolejnych błędach' : ''})`;
      }
    }

    // ── Sukces: diff ze stanem ────────────────────────────────────────────────
    const { next, alerts, seeding, widened, gap } = diffWatch(prev, watch, result.items, now, {
      hiddenItems: result.excluded,
      pagesFetched: result.pagesFetched,
      undetailedIds: result.undetailedIds,
      attemptedIds,
    });
    log.log(
      `  ✓ Znaleziono produktów: ${result.items.length}`
      + `${result.undetailedIds.length ? ` (+${result.undetailedIds.length} z samym ID — szczegóły ładuje dopiero przeglądarka)` : ''}${sweepNote}`
      + `${result.excluded ? ` (pominięto przez "exclude": ${result.excluded})` : ''}`
      + `${widened ? ` (zakres rozszerzony do ${result.pagesFetched} stron — zasiewam nowe pozycje, bez alertów)` : seeding ? ' (pierwszy run — zasiewam stan, bez alertów)' : ''}`,
    );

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

    // Wszystkie produkty z pobranej strony są nowe: między runami mogło ich przybyć więcej,
    // niż mieści strona, więc część nowości mogła nas ominąć.
    if (gap) {
      const warning = `wszystkie ${result.items.length} produktów z pobranej strony są nowe, więc część nowości mogła się nie zmieścić na liście`;
      log.warn(`  ⚠ ${warning}`);
      log.log(`::warning title=${watch.label}::${warning}`);
      if (!o.dryRun) {
        await sendNotice(
          webhookUrl,
          `⚠️ **${watch.label}** — ${warning}. Uruchamiaj częściej albo zwiększ w tym wpisie \`"pages"\`.`,
          discordOpts,
        );
      }
    }

    // Koniec awarii: informacja, jeśli wcześniej wysłaliśmy ostrzeżenie.
    if (prev?.failingSince && prev.failureNotified && !readOnly) {
      await sendNotice(webhookUrl, `✅ **${watch.label}** — pobieranie znów działa.`, discordOpts);
    }

    if (!o.dryRun) state.watches[watch.url] = next;
    await persist();
    summary.push({ label: watch.label, status: 'ok', items: result.items.length, alerts: delivered.length, seeded: seeding, gap });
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
