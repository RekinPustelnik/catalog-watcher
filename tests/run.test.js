import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { run, MAX_CRAWL_PAGES } from '../src/index.js';
import { fetchHtml } from '../src/http.js';
import { loadWatchlist, normalizeWatch } from '../src/config.js';
import { tile, listingHtml, PREOWNED, silentLog, fakeFetch, connectionScript, cardTemplateScript } from './helpers.js';

const WEBHOOK = 'https://discord.com/api/webhooks/123/secret-token';
const PREOWNED_URL = 'https://www.zalando.pl/kobiety-obuwie-pre-owned/jeffrey-campbell/';
const KEY = `${PREOWNED_URL}?order=activation_date`; // adres po normalizacji (dopisane sortowanie)

async function setup(watches = [{ label: 'JC pre-owned', url: PREOWNED_URL, kind: 'preowned' }]) {
  const dir = await mkdtemp(path.join(tmpdir(), 'cw-'));
  const watchlistPath = path.join(dir, 'watchlist.json');
  const statePath = path.join(dir, 'state.json');
  await writeFile(watchlistPath, JSON.stringify({ watches }));
  return { dir, watchlistPath, statePath };
}

function discordRecorder() {
  const calls = [];
  const fn = async (url, init) => {
    calls.push(JSON.parse(init.body));
    return { status: 204, ok: true, headers: { get: () => null }, json: async () => ({}) };
  };
  fn.calls = calls;
  return fn;
}

function opts(paths, html, extra = {}) {
  const discordFetch = discordRecorder();
  const page = fakeFetch(Array.isArray(html) ? html : [html]);
  return {
    ...paths, webhookUrl: WEBHOOK, log: silentLog,
    sleep: async () => {}, delayMs: () => 0,
    fetchHtml: (url) => fetchHtml(url, { fetchImpl: page, retryDelayMs: 0 }),
    discordFetch, ...extra,
    _page: page, _discord: discordFetch,
  };
}

const readState = async (p) => JSON.parse(await readFile(p, 'utf8'));

test('pełny przebieg: zasiew → bez zmian → nowy produkt (zmiana ceny bez alertu) → bez duplikatów', async () => {
  const paths = await setup();
  try {
    // 1) zasiew
    const o1 = opts(paths, listingHtml([PREOWNED.a, PREOWNED.b]));
    await run(o1);
    assert.equal(o1._discord.calls.length, 0, 'zasiew nie wysyła alertów');
    const s1 = await readState(paths.statePath);
    assert.equal(Object.keys(s1.watches[KEY].items).length, 2);

    // 2) bez zmian
    const before = await readFile(paths.statePath, 'utf8');
    const o2 = opts(paths, listingHtml([PREOWNED.a, PREOWNED.b]));
    await run(o2);
    assert.equal(o2._discord.calls.length, 0);
    assert.equal(await readFile(paths.statePath, 'utf8'), before, 'state.json bez zmian');

    // 3) nowy produkt (c) + znany produkt (a) tańszy: tylko c daje alert, cena idzie do Discorda
    const cheaperA = tile({ slug: 'jeffrey-campbell-pre-owned-botki', id: 'zir047f7l-001', name: 'Botki', price: '150,00', size: '38' });
    const o3 = opts(paths, listingHtml([PREOWNED.c, cheaperA, PREOWNED.b]));
    const summary = await run(o3);
    assert.equal(summary[0].alerts, 1);
    assert.equal(o3._discord.calls.length, 1);
    const embeds = o3._discord.calls[0].embeds;
    assert.equal(embeds.length, 1);
    assert.match(embeds[0].title, /🆕/);
    assert.match(embeds[0].title, /Kozaki/);
    assert.match(embeds[0].fields.find((f) => f.name === 'Cena').value, /320/);
    assert.deepEqual(Object.keys((await readState(paths.statePath)).watches[KEY].items['zir047f7l-001']), ['name', 'firstSeen', 'lastSeen']);

    // 4) ten sam stan ponownie — żadnych duplikatów
    const o4 = opts(paths, listingHtml([PREOWNED.c, cheaperA, PREOWNED.b]));
    await run(o4);
    assert.equal(o4._discord.calls.length, 0);
  } finally {
    await rm(paths.dir, { recursive: true, force: true });
  }
});

test('blokada (403) nie kasuje stanu i nie wysyła fałszywych alertów', async () => {
  const paths = await setup();
  try {
    await run(opts(paths, listingHtml([PREOWNED.a, PREOWNED.b])));
    const seeded = await readState(paths.statePath);

    const blocked = opts(paths, { status: 403, body: '<title>Access Denied</title>' });
    const summary = await run(blocked);
    assert.equal(summary[0].status, 'blocked');
    assert.equal(blocked._discord.calls.length, 0);

    const after = await readState(paths.statePath);
    assert.deepEqual(after.watches[KEY].items, seeded.watches[KEY].items);
    assert.ok(after.watches[KEY].failingSince);

    // po odblokowaniu: te same produkty → zero alertów, a failingSince znika
    const ok = opts(paths, listingHtml([PREOWNED.a, PREOWNED.b]));
    await run(ok);
    assert.equal(ok._discord.calls.length, 0);
    assert.equal((await readState(paths.statePath)).watches[KEY].failingSince, undefined);
  } finally {
    await rm(paths.dir, { recursive: true, force: true });
  }
});

test('strona 200 z challenge Akamai jest traktowana jak blokada', async () => {
  const paths = await setup();
  try {
    const o = opts(paths, '<html><head><title>Just a moment...</title></head><body>challenge-platform</body></html>');
    const summary = await run(o);
    assert.equal(summary[0].status, 'blocked');
  } finally {
    await rm(paths.dir, { recursive: true, force: true });
  }
});

test('strona bez produktów (zmiana układu) to błąd, a nie "wszystko zniknęło"', async () => {
  const paths = await setup();
  try {
    await run(opts(paths, listingHtml([PREOWNED.a, PREOWNED.b])));
    const o = opts(paths, '<html><head><title>Coś innego</title></head><body>brak kafelków</body></html>');
    const summary = await run(o);
    assert.equal(summary[0].status, 'error');
    assert.equal(Object.keys((await readState(paths.statePath)).watches[KEY].items).length, 2);
  } finally {
    await rm(paths.dir, { recursive: true, force: true });
  }
});

test('ostrzeżenie o awarii po przekroczeniu progu — tylko raz; komunikat o powrocie po naprawie', async () => {
  const paths = await setup();
  try {
    let clock = new Date('2026-12-13T10:00:00Z');
    const now = () => clock;
    await run(opts(paths, listingHtml([PREOWNED.a]), { now }));

    const blockedBody = { status: 403, body: '' };
    const r1 = opts(paths, blockedBody, { now });
    await run(r1); // początek awarii
    assert.equal(r1._discord.calls.length, 0);

    clock = new Date('2026-12-13T17:00:00Z'); // +7 h
    const r2 = opts(paths, blockedBody, { now });
    await run(r2);
    assert.equal(r2._discord.calls.length, 1);
    assert.match(r2._discord.calls[0].content, /nie mogę pobrać/);

    clock = new Date('2026-12-13T18:00:00Z');
    const r3 = opts(paths, blockedBody, { now });
    await run(r3);
    assert.equal(r3._discord.calls.length, 0, 'ostrzeżenie tylko raz');

    clock = new Date('2026-12-13T19:00:00Z');
    const r4 = opts(paths, listingHtml([PREOWNED.a]), { now });
    await run(r4);
    assert.equal(r4._discord.calls.length, 1);
    assert.match(r4._discord.calls[0].content, /znów działa/);
  } finally {
    await rm(paths.dir, { recursive: true, force: true });
  }
});

test('nieudana wysyłka na Discord nie "zjada" alertu — następny run ponawia', async () => {
  const paths = await setup();
  try {
    await run(opts(paths, listingHtml([PREOWNED.a])));
    const failingDiscord = async () => ({ status: 500, ok: false, headers: { get: () => null }, json: async () => ({}) });
    await run(opts(paths, listingHtml([PREOWNED.b, PREOWNED.a]), { discordFetch: failingDiscord }));

    const retry = opts(paths, listingHtml([PREOWNED.b, PREOWNED.a]));
    await run(retry);
    assert.equal(retry._discord.calls.length, 1);
    assert.equal(retry._discord.calls[0].embeds.length, 1);
    assert.match(retry._discord.calls[0].embeds[0].title, /Sandaly/);
  } finally {
    await rm(paths.dir, { recursive: true, force: true });
  }
});

test('dry-run i debug nic nie zapisują ani nie wysyłają', async () => {
  const paths = await setup();
  try {
    await run(opts(paths, listingHtml([PREOWNED.a])));
    const before = await readFile(paths.statePath, 'utf8');

    const dry = opts(paths, listingHtml([PREOWNED.a, PREOWNED.b]), { dryRun: true });
    await run(dry);
    assert.equal(dry._discord.calls.length, 0);
    assert.equal(await readFile(paths.statePath, 'utf8'), before);

    const dbg = opts(paths, listingHtml([PREOWNED.a, PREOWNED.b]), { debug: true, debugDir: path.join(paths.dir, 'debug') });
    await run(dbg);
    assert.equal(dbg._discord.calls.length, 0);
    assert.equal(await readFile(paths.statePath, 'utf8'), before);
    assert.match(await readFile(path.join(paths.dir, 'debug', '01-jc-pre-owned-p1.html'), 'utf8'), /Jeffrey Campbell/);
  } finally {
    await rm(paths.dir, { recursive: true, force: true });
  }
});

test('brak webhooka w normalnym runie to błąd; nieprawidłowy webhook też', async () => {
  const paths = await setup();
  try {
    await assert.rejects(run(opts(paths, '', { webhookUrl: undefined })), /DISCORD_WEBHOOK_URL/);
    await assert.rejects(run(opts(paths, '', { webhookUrl: 'https://evil.example/x' })), /webhook Discorda/);
  } finally {
    await rm(paths.dir, { recursive: true, force: true });
  }
});

test('config: walidacja wpisów watchlisty', async () => {
  assert.throws(() => normalizeWatch({ url: 'https://example.com/x' }, 0), /zalando/);
  assert.throws(() => normalizeWatch({ url: 'http://www.zalando.pl/x/' }, 0), /https/);
  assert.throws(() => normalizeWatch({ url: PREOWNED_URL, kind: 'zly' }, 0), /kind/);

  const w = normalizeWatch({ url: PREOWNED_URL }, 0);
  assert.equal(w.kind, 'catalog');
  assert.equal(w.label, 'kobiety-obuwie-pre-owned/jeffrey-campbell');

  const paths = await setup([{ url: PREOWNED_URL }, { url: PREOWNED_URL }]);
  try {
    await assert.rejects(loadWatchlist(paths.watchlistPath), /Zduplikowany/);
  } finally {
    await rm(paths.dir, { recursive: true, force: true });
  }
});

test('watchlist.json z repo jest poprawny', async () => {
  const watches = await loadWatchlist(new URL('../watchlist.json', import.meta.url).pathname);
  assert.ok(watches.length >= 1);
});

test('config: sortowanie od najnowszych jest dopisywane do każdego adresu', () => {
  const urlOf = (raw) => normalizeWatch(raw, 0).url;

  // brak parametrów i istniejące filtry
  assert.equal(urlOf({ url: PREOWNED_URL }), KEY);
  assert.equal(
    urlOf({ url: 'https://www.zalando.pl/kobiety/esotiq/?cat=1' }),
    'https://www.zalando.pl/kobiety/esotiq/?cat=1&order=activation_date',
  );

  // własne "order" w adresie jest respektowane
  assert.equal(urlOf({ url: `${PREOWNED_URL}?order=sale` }), `${PREOWNED_URL}?order=sale`);
  assert.equal(urlOf({ url: KEY }), KEY);

  // wyłączenie i walidacja
  assert.equal(urlOf({ url: PREOWNED_URL, autoSort: false }), PREOWNED_URL);
  assert.throws(() => normalizeWatch({ url: PREOWNED_URL, autoSort: 'tak' }, 0), /autoSort/);
});

test('config: ten sam adres z sortowaniem i bez to duplikat', async () => {
  const paths = await setup([{ url: PREOWNED_URL }, { url: KEY }]);
  try {
    await assert.rejects(loadWatchlist(paths.watchlistPath), /Zduplikowany/);
  } finally {
    await rm(paths.dir, { recursive: true, force: true });
  }
});

test('config: walidacja exclude', () => {
  assert.deepEqual(normalizeWatch({ url: PREOWNED_URL, exclude: [' torebk ', 'torb'] }, 0).exclude, ['torebk', 'torb']);
  assert.deepEqual(normalizeWatch({ url: PREOWNED_URL }, 0).exclude, []);
  assert.throws(() => normalizeWatch({ url: PREOWNED_URL, exclude: 'torebka' }, 0), /exclude/);
  assert.throws(() => normalizeWatch({ url: PREOWNED_URL, exclude: ['ok', ''] }, 0), /exclude/);
});

test('exclude: torebki nie dają alertów (w stanie są tylko jako ID), a strona z samymi torebkami nie jest błędem', async () => {
  const paths = await setup([{ label: 'Guess', url: PREOWNED_URL, kind: 'preowned', exclude: ['torebk'] }]);
  try {
    const dress = tile({ slug: 'guess-sukienka-czarna', id: 'gue003ccc-003', name: 'Sukienka', brand: 'Guess', price: '199,00', size: 'M' });
    const bag = tile({ slug: 'guess-torebka-black', id: 'gue001aaa-001', name: 'Torebka', brand: 'Guess', price: '335,00', size: 'One Size' });
    const newDress = tile({ slug: 'guess-spodnica-biala', id: 'gue006fff-006', name: 'Spódnica', brand: 'Guess', price: '149,00', size: 'M' });

    await run(opts(paths, listingHtml([bag, dress]))); // zasiew
    const seeded = await readState(paths.statePath);
    assert.match(seeded.watches[KEY].items['gue003ccc-003'].name, /Sukienka/);
    assert.deepEqual(seeded.watches[KEY].items['gue001aaa-001'].name, undefined, 'torebka znana tylko z ID');

    const o = opts(paths, listingHtml([bag, newDress, dress]));
    await run(o);
    assert.equal(o._discord.calls.length, 1);
    assert.equal(o._discord.calls[0].embeds.length, 1);
    assert.match(o._discord.calls[0].embeds[0].title, /Spodnica/);

    const onlyBags = opts(paths, listingHtml([bag]));
    const summary = await run(onlyBags);
    assert.equal(summary[0].status, 'ok', 'same torebki to nie awaria pobierania');
    assert.equal(onlyBags._discord.calls.length, 0);
  } finally {
    await rm(paths.dir, { recursive: true, force: true });
  }
});

// ── Nowy przebieg: porównanie ID całej strony, szczegóły po ID, kolejne strony ───────────────

const hiddenCard = (prices = {}) => {
  const calls = [];
  const fn = async ({ productId }) => {
    calls.push(productId);
    return {
      ok: true,
      item: {
        id: productId, name: `Ukryty ${productId}`, price: prices[productId] ?? 120,
        url: `https://www.zalando.pl/ukryty-${productId}.html`, size: 'S', image: null,
      },
    };
  };
  fn.calls = calls;
  return fn;
};
const TPL = cardTemplateScript();
const page1 = (visible, ids, extra = '') => listingHtml(visible, { extraBody: connectionScript(ids) + TPL + extra });
const uniqueTile = (n, name = 'Botki') => tile({
  slug: `jeffrey-campbell-pre-owned-${name.toLowerCase()}`, id: `zir${String(n).padStart(3, '0')}aaa-001`, name, price: '100,00', size: '38',
});

test('zasiew: tylko pierwsza strona, wszystkie ID (także ukryte) zapisane po cichu, bez zapytań o karty', async () => {
  const paths = await setup();
  try {
    const fetchCard = hiddenCard();
    const o = opts(paths, [page1([PREOWNED.a], ['zir047f7l-001', 'hhhhhhhh1-001', 'hhhhhhhh2-002']), listingHtml([PREOWNED.b])], { fetchCard });
    const summary = await run(o);
    assert.equal(o._page.calls.length, 1, 'zasiew nie przechodzi na kolejne strony');
    assert.equal(fetchCard.calls.length, 0);
    assert.equal(o._discord.calls.length, 0);
    assert.equal(summary[0].seeded, true);
    const items = (await readState(paths.statePath)).watches[KEY].items;
    assert.deepEqual(Object.keys(items).sort(), ['hhhhhhhh1-001', 'hhhhhhhh2-002', 'zir047f7l-001']);
    assert.equal(items['hhhhhhhh1-001'].name, undefined);
    assert.match(items['zir047f7l-001'].name, /Botki/);
  } finally {
    await rm(paths.dir, { recursive: true, force: true });
  }
});

test('znany produkt na pierwszej stronie: nie pobieramy kolejnych stron ani kart znanych ID', async () => {
  const paths = await setup();
  try {
    const fetchCard = hiddenCard();
    const ids = ['zir047f7l-001', 'hhhhhhhh1-001'];
    await run(opts(paths, page1([PREOWNED.a], ids), { fetchCard }));
    const o = opts(paths, [page1([PREOWNED.a], ids), listingHtml([PREOWNED.b])], { fetchCard });
    const summary = await run(o);
    assert.equal(o._page.calls.length, 1);
    assert.equal(fetchCard.calls.length, 0);
    assert.equal(summary[0].alerts, 0);
  } finally {
    await rm(paths.dir, { recursive: true, force: true });
  }
});

test('nowy ukryty produkt: szczegóły (nazwa, cena) dociągane po ID, alert z ceną, a drugi run go nie powtarza', async () => {
  const paths = await setup();
  try {
    const fetchCard = hiddenCard({ 'nnnnnnnn1-001': 249 });
    await run(opts(paths, page1([PREOWNED.a], ['zir047f7l-001', 'hhhhhhhh1-001']), { fetchCard }));

    const ids = ['zir047f7l-001', 'nnnnnnnn1-001', 'hhhhhhhh1-001'];
    const o = opts(paths, page1([PREOWNED.a], ids), { fetchCard });
    const summary = await run(o);
    assert.deepEqual(fetchCard.calls, ['nnnnnnnn1-001'], 'tylko nowe ID, nie znany hhhhhhhh1-001');
    assert.equal(summary[0].alerts, 1);
    const embed = o._discord.calls[0].embeds[0];
    assert.match(embed.title, /🆕 Ukryty nnnnnnnn1-001/);
    assert.match(embed.fields.find((f) => f.name === 'Cena').value, /249/);
    assert.equal((await readState(paths.statePath)).watches[KEY].items['nnnnnnnn1-001'].name, 'Ukryty nnnnnnnn1-001');

    const again = opts(paths, page1([PREOWNED.a], ids), { fetchCard });
    await run(again);
    assert.equal(again._discord.calls.length, 0);
    assert.equal(fetchCard.calls.length, 1);
  } finally {
    await rm(paths.dir, { recursive: true, force: true });
  }
});

test('nowe widoczne i nowe ukryte trafiają do jednego powiadomienia, w kolejności listy', async () => {
  const paths = await setup();
  try {
    const fetchCard = hiddenCard();
    await run(opts(paths, page1([PREOWNED.a], ['zir047f7l-001']), { fetchCard }));
    // lista: ukryty n1, widoczny c (nowy), znany a
    const o = opts(paths, page1([PREOWNED.c, PREOWNED.a], ['nnnnnnnn1-001', 'zir047h9k-003', 'zir047f7l-001']), { fetchCard });
    await run(o);
    const titles = o._discord.calls[0].embeds.map((e) => e.title);
    assert.equal(titles.length, 2);
    assert.match(titles[0], /Ukryty nnnnnnnn1-001/);
    assert.match(titles[1], /Kozaki/);
  } finally {
    await rm(paths.dir, { recursive: true, force: true });
  }
});

test('cała pierwsza strona nowa: przechodzimy na kolejną, aż trafimy na znany produkt', async () => {
  const paths = await setup();
  try {
    await run(opts(paths, listingHtml([PREOWNED.a]))); // zasiew: a znane
    const n1 = uniqueTile(1, 'Szpilki');
    const n2 = uniqueTile(2, 'Mokasyny');
    const n3 = uniqueTile(3, 'Trampki');
    const o = opts(paths, [listingHtml([n1, n2]), listingHtml([n3, PREOWNED.a, PREOWNED.b])]);
    const summary = await run(o);
    assert.equal(o._page.calls.length, 2);
    assert.equal(o._page.calls[1], `${KEY}&p=2`);
    // 3 nowe z góry listy + b, które leży pod znanym a, ale nie było w stanie
    assert.equal(summary[0].alerts, 4);
    const titles = o._discord.calls[0].embeds.map((e) => e.title);
    assert.match(titles[0], /Szpilki/);
    assert.match(titles[1], /Mokasyny/);
    assert.match(titles[2], /Trampki/);
    assert.match(titles[3], /Sandaly|Sandały/);
    assert.equal(Object.keys((await readState(paths.statePath)).watches[KEY].items).length, 5);
  } finally {
    await rm(paths.dir, { recursive: true, force: true });
  }
});

test('limit stron: bez znanego produktu przeglądamy MAX_CRAWL_PAGES stron i ostrzegamy na Discordzie', async () => {
  const paths = await setup();
  try {
    await run(opts(paths, listingHtml([PREOWNED.a]))); // zasiew
    const pages = Array.from({ length: 8 }, (_, i) => listingHtml([uniqueTile(10 + i, 'Buty')]));
    const o = opts(paths, pages);
    const summary = await run(o);
    assert.equal(o._page.calls.length, MAX_CRAWL_PAGES);
    assert.equal(summary[0].capped, true);
    const notice = o._discord.calls.find((c) => /żadnego znanego/.test(c.content ?? ''));
    assert.ok(notice, 'ostrzeżenie o ograniczeniu przeglądania zostało wysłane');
    assert.equal(summary[0].alerts, MAX_CRAWL_PAGES);
  } finally {
    await rm(paths.dir, { recursive: true, force: true });
  }
});

test('strona 2 identyczna z pierwszą (parametr ?p= nie działa) przerywa przeglądanie', async () => {
  const paths = await setup();
  try {
    await run(opts(paths, listingHtml([PREOWNED.a]))); // zasiew
    const same = listingHtml([uniqueTile(1, 'Szpilki'), uniqueTile(2, 'Mokasyny')]);
    const o = opts(paths, [same, same]);
    const summary = await run(o);
    assert.equal(o._page.calls.length, 2);
    assert.equal(summary[0].alerts, 2);
  } finally {
    await rm(paths.dir, { recursive: true, force: true });
  }
});

test('nieudane pobranie szczegółów: ID nie trafia do stanu i wraca jako nowe w następnym runie', async () => {
  const paths = await setup();
  try {
    const okCard = hiddenCard();
    await run(opts(paths, page1([PREOWNED.a], ['zir047f7l-001']), { fetchCard: okCard }));

    const ids = ['zir047f7l-001', 'nnnnnnnn1-001'];
    const failing = async () => ({ ok: false, error: 'HTTP 403' });
    const bad = opts(paths, page1([PREOWNED.a], ids), { fetchCard: failing });
    const summary = await run(bad);
    assert.equal(summary[0].status, 'ok');
    assert.equal(bad._discord.calls.length, 0);
    assert.equal((await readState(paths.statePath)).watches[KEY].items['nnnnnnnn1-001'], undefined);

    const good = opts(paths, page1([PREOWNED.a], ids), { fetchCard: okCard });
    await run(good);
    assert.equal(good._discord.calls.length, 1);
    assert.match(good._discord.calls[0].embeds[0].title, /nnnnnnnn1-001/);
  } finally {
    await rm(paths.dir, { recursive: true, force: true });
  }
});

test('brak definicji zapytania o kartę w HTML: run się udaje, nowe ukryte ID zostają nowe', async () => {
  const paths = await setup();
  try {
    await run(opts(paths, listingHtml([PREOWNED.a], { extraBody: connectionScript(['zir047f7l-001']) })));
    const o = opts(paths, listingHtml([PREOWNED.a], { extraBody: connectionScript(['zir047f7l-001', 'nnnnnnnn1-001']) }), {
      fetchCard: async () => { throw new Error('nie powinno być wywołane'); },
    });
    const summary = await run(o);
    assert.equal(summary[0].status, 'ok');
    assert.equal((await readState(paths.statePath)).watches[KEY].items['nnnnnnnn1-001'], undefined);
  } finally {
    await rm(paths.dir, { recursive: true, force: true });
  }
});

test('filtry: nowy ukryty produkt odrzucony przez exclude jest znany (bez alertu i bez ponownego pobierania)', async () => {
  const paths = await setup([{ label: 'Guess', url: PREOWNED_URL, kind: 'preowned', exclude: ['torebk'] }]);
  try {
    const calls = [];
    const fetchCard = async ({ productId }) => {
      calls.push(productId);
      return { ok: true, item: { id: productId, name: 'Torebka', price: 300, url: `https://www.zalando.pl/guess-torebka-${productId}.html`, size: null, image: null } };
    };
    await run(opts(paths, page1([PREOWNED.a], ['zir047f7l-001']), { fetchCard }));
    const ids = ['zir047f7l-001', 'bbbbbbbb1-001'];
    const o = opts(paths, page1([PREOWNED.a], ids), { fetchCard });
    await run(o);
    assert.equal(o._discord.calls.length, 0);
    assert.ok((await readState(paths.statePath)).watches[KEY].items['bbbbbbbb1-001']);
    await run(opts(paths, page1([PREOWNED.a], ids), { fetchCard }));
    assert.deepEqual(calls, ['bbbbbbbb1-001'], 'nie pytamy drugi raz o znaną torebkę');
  } finally {
    await rm(paths.dir, { recursive: true, force: true });
  }
});

test('stan z wcześniejszej wersji (ceny, pages) jest czyszczony bez fałszywych alertów', async () => {
  const paths = await setup();
  try {
    await writeFile(paths.statePath, JSON.stringify({
      version: 1,
      watches: {
        [KEY]: {
          label: 'JC pre-owned', kind: 'preowned', seededAt: '2026-12-10T10:00:00.000Z', pages: 17,
          items: {
            'zir047f7l-001': { name: 'Botki', price: 250, size: '38', firstSeen: '2026-12-10', lastSeen: '2026-12-10', pricedAt: '2026-12-10' },
            'hhhhhhhh1-001': { firstSeen: '2026-12-10', lastSeen: '2026-12-10', pricedAt: '2026-12-10' },
          },
        },
      },
    }));
    const o = opts(paths, page1([PREOWNED.a], ['zir047f7l-001', 'hhhhhhhh1-001']), { now: () => new Date('2026-12-16T10:00:00Z') });
    await run(o);
    assert.equal(o._discord.calls.length, 0);
    const st = (await readState(paths.statePath)).watches[KEY];
    assert.equal(st.pages, undefined);
    assert.deepEqual(Object.keys(st.items['zir047f7l-001']).sort(), ['firstSeen', 'lastSeen', 'name']);
    assert.equal(st.items['zir047f7l-001'].firstSeen, '2026-12-10');
    assert.equal(st.items['zir047f7l-001'].lastSeen, '2026-12-16');
    assert.deepEqual(st.items['hhhhhhhh1-001'], { firstSeen: '2026-12-10', lastSeen: '2026-12-16' });
  } finally {
    await rm(paths.dir, { recursive: true, force: true });
  }
});

test('config: usunięte pola (alerts, pages, sweep) dają czytelny błąd', () => {
  for (const field of ['alerts', 'pages', 'sweep']) {
    assert.throws(
      () => normalizeWatch({ url: PREOWNED_URL, [field]: field === 'alerts' ? ['new'] : 2 }, 0),
      new RegExp(`"${field}" nie jest już obsługiwane`),
    );
  }
});
