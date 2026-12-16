import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { run } from '../src/index.js';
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

test('pełny przebieg: zasiew → bez zmian → nowy produkt + spadek ceny → alerty', async () => {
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

    // 3) nowy produkt (c) + tańszy produkt (a: 189 → 150)
    const cheaperA = tile({ slug: 'jeffrey-campbell-pre-owned-botki', id: 'zir047f7l-001', name: 'Botki', price: '150,00', size: '38' });
    const o3 = opts(paths, listingHtml([PREOWNED.c, cheaperA, PREOWNED.b]));
    const summary = await run(o3);
    assert.equal(summary[0].alerts, 2);
    assert.equal(o3._discord.calls.length, 1);
    const embeds = o3._discord.calls[0].embeds;
    assert.equal(embeds.length, 2);
    assert.match(embeds[0].title, /🆕/);
    assert.match(embeds[0].title, /Kozaki/);
    assert.match(embeds[1].title, /📉/);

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

test('paginacja: pages=2 pobiera drugą stronę z ?p=2 i łączy wyniki', async () => {
  const paths = await setup([{ label: 'JC', url: PREOWNED_URL, kind: 'preowned', pages: 2 }]);
  try {
    const o = opts(paths, [listingHtml([PREOWNED.a]), listingHtml([PREOWNED.b])]);
    await run(o);
    assert.equal(o._page.calls.length, 2);
    assert.equal(o._page.calls[1], `${KEY}&p=2`);
    assert.equal(Object.keys((await readState(paths.statePath)).watches[KEY].items).length, 2);
  } finally {
    await rm(paths.dir, { recursive: true, force: true });
  }
});

test('paginacja: druga strona identyczna z pierwszą przerywa pętlę', async () => {
  const paths = await setup([{ label: 'JC', url: PREOWNED_URL, kind: 'preowned', pages: 3 }]);
  try {
    const same = listingHtml([PREOWNED.a, PREOWNED.b]);
    const o = opts(paths, [same, same]);
    await run(o);
    assert.equal(o._page.calls.length, 2);
  } finally {
    await rm(paths.dir, { recursive: true, force: true });
  }
});

test('paginacja: zwiększenie "pages" w już zasianym wpisie nie wysyła alertów o produktach z nowych stron', async () => {
  const paths = await setup([{ label: 'JC', url: PREOWNED_URL, kind: 'preowned' }]);
  try {
    await run(opts(paths, listingHtml([PREOWNED.a])));
    assert.equal((await readState(paths.statePath)).watches[KEY].pages, undefined);

    await writeFile(paths.watchlistPath, JSON.stringify({ watches: [{ label: 'JC', url: PREOWNED_URL, kind: 'preowned', pages: 2 }] }));
    const o = opts(paths, [listingHtml([PREOWNED.a]), listingHtml([PREOWNED.b, PREOWNED.c])]);
    const summary = await run(o);
    assert.equal(o._discord.calls.length, 0, 'brak alertów przy rozszerzeniu zakresu');
    assert.equal(summary[0].seeded, true);
    const st = (await readState(paths.statePath)).watches[KEY];
    assert.equal(st.pages, 2);
    assert.equal(Object.keys(st.items).length, 3);
  } finally {
    await rm(paths.dir, { recursive: true, force: true });
  }
});

test('paginacja z ukrytymi produktami: przesunięcie listy nie robi fałszywych alertów, a nowy produkt tak', async () => {
  const paths = await setup([{ label: 'JC', url: PREOWNED_URL, kind: 'preowned', pages: 2 }]);
  try {
    // Strona 1: widoczny a, ukryte h1; strona 2: widoczny b, ukryte h2 (każda strona ma swoją listę ID)
    const page1 = listingHtml([PREOWNED.a], { extraBody: connectionScript(['zir047f7l-001', 'hhhhhhhh1-001']) });
    const page2 = listingHtml([PREOWNED.b], { extraBody: connectionScript(['zir047g2m-002', 'hhhhhhhh2-002']) });
    await run(opts(paths, [page1, page2]));
    const s1 = (await readState(paths.statePath)).watches[KEY];
    assert.equal(Object.keys(s1.items).length, 4);

    // Wpada nowy produkt c; lista przesuwa się o 1: h1 jest teraz widoczny na stronie 1, a b ukryty na stronie 2.
    const hVisible = tile({ slug: 'jeffrey-campbell-pre-owned-szpilki', id: 'hhhhhhhh1-001', name: 'Szpilki', price: '210,00', size: '37' });
    const page1b = listingHtml([PREOWNED.c, PREOWNED.a, hVisible], { extraBody: connectionScript(['zir047h9k-003', 'zir047f7l-001', 'hhhhhhhh1-001', 'zzzzzzzz9-009']) });
    const page2b = listingHtml([PREOWNED.b], { extraBody: connectionScript(['zir047g2m-002', 'hhhhhhhh2-002']) });
    const o = opts(paths, [page1b, page2b]);
    const summary = await run(o);
    assert.equal(summary[0].alerts, 1, 'tylko nowy produkt c');
    assert.match(o._discord.calls[0].embeds[0].title, /Kozaki/);
    const s2 = (await readState(paths.statePath)).watches[KEY];
    assert.equal(s2.items['hhhhhhhh1-001'].price, 210);
    assert.ok(s2.items['zzzzzzzz9-009'], 'nowy ukryty produkt zapisany jako znany');
  } finally {
    await rm(paths.dir, { recursive: true, force: true });
  }
});

test('sweep: dociąga szczegóły ukrytych produktów, wykrywa obniżki i nowości, respektuje budżet', async () => {
  const paths = await setup([{ label: 'JC', url: PREOWNED_URL, kind: 'preowned', sweep: 2 }]);
  try {
    const hidden = ['hhhhhhhh1-001', 'hhhhhhhh2-002', 'hhhhhhhh3-003'];
    const prices = { 'hhhhhhhh1-001': 100, 'hhhhhhhh2-002': 200, 'hhhhhhhh3-003': 50 };
    const calls = [];
    const fetchCard = async ({ productId }) => {
      calls.push(productId);
      return { ok: true, item: { id: productId, name: `Ukryty ${productId}`, price: prices[productId], url: `https://www.zalando.pl/ukryty-${productId}.html`, size: 'M', image: null } };
    };
    const body = connectionScript(['zir047f7l-001', ...hidden]) + cardTemplateScript();
    const page = () => listingHtml([PREOWNED.a], { extraBody: body });
    const day = (d) => ({ now: () => new Date(`2026-12-${d}T10:00:00Z`), fetchCard });

    // run 1: zasiew — budżet 2 bierze dwa pierwsze nieznane
    const o1 = opts(paths, page(), day(14));
    await run(o1);
    assert.deepEqual(calls.splice(0), ['hhhhhhhh1-001', 'hhhhhhhh2-002']);
    assert.equal(o1._discord.calls.length, 0);
    let st = (await readState(paths.statePath)).watches[KEY].items;
    assert.equal(st['hhhhhhhh1-001'].price, 100);
    assert.equal('price' in st['hhhhhhhh3-003'], false);

    // run 2 (kolejny dzień): h1 potaniał; kolejka: nieznane/niesprawdzone h3 najpierw, potem najstarszy (h1)
    prices['hhhhhhhh1-001'] = 80;
    const o2 = opts(paths, page(), day(15));
    const summary = await run(o2);
    assert.deepEqual(calls.splice(0), ['hhhhhhhh3-003', 'hhhhhhhh1-001']);
    assert.equal(summary[0].alerts, 1);
    const embed = o2._discord.calls[0].embeds[0];
    assert.match(embed.title, /📉/);
    assert.match(embed.title, /Ukryty hhhhhhhh1-001/);
    st = (await readState(paths.statePath)).watches[KEY].items;
    assert.equal(st['hhhhhhhh1-001'].price, 80);
    assert.equal(st['hhhhhhhh3-003'].price, 50, 'pierwsze szczegóły znanego ID — bez alertu');
    assert.equal(st['hhhhhhhh2-002'].price, 200);
  } finally {
    await rm(paths.dir, { recursive: true, force: true });
  }
});

test('sweep: nowy produkt ukryty na liście dostaje alert "new" ze szczegółami z karty', async () => {
  const paths = await setup([{ label: 'JC', url: PREOWNED_URL, kind: 'preowned', sweep: 5 }]);
  try {
    const fetchCard = async ({ productId }) => ({ ok: true, item: { id: productId, name: 'Nowa sukienka', price: 120, url: `https://www.zalando.pl/nowa-${productId}.html`, size: 'S', image: null } });
    const tpl = cardTemplateScript();
    await run(opts(paths, listingHtml([PREOWNED.a], { extraBody: connectionScript(['zir047f7l-001']) + tpl }), { fetchCard }));

    // 30 nowych na górze: widoczny tylko a, a nowy ukryty n1 (ID nieznane stanowi)
    const o = opts(paths, listingHtml([PREOWNED.a], { extraBody: connectionScript(['zir047f7l-001', 'nnnnnnnn1-001']) + tpl }), { fetchCard });
    const summary = await run(o);
    assert.equal(summary[0].alerts, 1);
    assert.match(o._discord.calls[0].embeds[0].title, /🆕/);
    assert.match(o._discord.calls[0].embeds[0].title, /Nowa sukienka/);
  } finally {
    await rm(paths.dir, { recursive: true, force: true });
  }
});

test('sweep: brak szablonu zapytania w HTML nie psuje runu', async () => {
  const paths = await setup([{ label: 'JC', url: PREOWNED_URL, kind: 'preowned', sweep: 5 }]);
  try {
    const o = opts(paths, listingHtml([PREOWNED.a], { extraBody: connectionScript(['zir047f7l-001', 'hhhhhhhh1-001']) }), { fetchCard: async () => { throw new Error('nie powinno być wywołane'); } });
    const summary = await run(o);
    assert.equal(summary[0].status, 'ok');
  } finally {
    await rm(paths.dir, { recursive: true, force: true });
  }
});

test('config: "sweep" od 0 do 200', () => {
  assert.equal(normalizeWatch({ url: PREOWNED_URL }, 0).sweep, 0);
  assert.equal(normalizeWatch({ url: PREOWNED_URL, sweep: 60 }, 0).sweep, 60);
  assert.throws(() => normalizeWatch({ url: PREOWNED_URL, sweep: 201 }, 0), /od 0 do 200/);
  assert.throws(() => normalizeWatch({ url: PREOWNED_URL, sweep: -1 }, 0), /od 0 do 200/);
});

test('config: "pages" do 20, powyżej błąd', async () => {
  assert.equal(normalizeWatch({ url: PREOWNED_URL, pages: 20 }, 0).pages, 20);
  assert.throws(() => normalizeWatch({ url: PREOWNED_URL, pages: 21 }, 0), /od 1 do 20/);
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
  assert.throws(() => normalizeWatch({ url: PREOWNED_URL, alerts: ['foo'] }, 0), /alerts/);
  assert.throws(() => normalizeWatch({ url: PREOWNED_URL, pages: 99 }, 0), /pages/);

  const w = normalizeWatch({ url: PREOWNED_URL }, 0);
  assert.deepEqual(w.alerts, ['new', 'price_drop']);
  assert.equal(w.kind, 'catalog');
  assert.equal(w.pages, 1);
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

test('luka: pełna strona samych nowości wysyła ostrzeżenie na Discord', async () => {
  const paths = await setup();
  try {
    const page = (from) => listingHtml(Array.from({ length: 24 }, (_, i) => tile({
      slug: 'jeffrey-campbell-pre-owned-botki',
      id: `zir${String(from + i).padStart(3, '0')}aaa-001`,
      name: 'Botki', price: '189,00', size: '38',
    })));

    await run(opts(paths, page(0))); // zasiew

    const same = opts(paths, page(0));
    await run(same);
    assert.equal(same._discord.calls.length, 0, 'znane produkty: bez alertów i bez ostrzeżenia');

    const rolled = opts(paths, page(100));
    const summary = await run(rolled);
    assert.equal(summary[0].gap, true);
    const notice = rolled._discord.calls.find((c) => /nie zmieścić/.test(c.content ?? ''));
    assert.ok(notice, 'ostrzeżenie o luce zostało wysłane');
    assert.match(notice.content, /JC pre-owned/);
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

test('exclude: torebki nie trafiają do alertów ani do stanu, a strona z samymi torebkami nie jest błędem', async () => {
  const paths = await setup([{ label: 'Guess', url: PREOWNED_URL, kind: 'preowned', exclude: ['torebk'] }]);
  try {
    const dress = tile({ slug: 'guess-sukienka-czarna', id: 'gue003ccc-003', name: 'Sukienka', brand: 'Guess', price: '199,00', size: 'M' });
    const bag = tile({ slug: 'guess-torebka-black', id: 'gue001aaa-001', name: 'Torebka', brand: 'Guess', price: '335,00', size: 'One Size' });
    const newDress = tile({ slug: 'guess-spodnica-biala', id: 'gue006fff-006', name: 'Spódnica', brand: 'Guess', price: '149,00', size: 'M' });

    await run(opts(paths, listingHtml([bag, dress]))); // zasiew
    const seeded = await readState(paths.statePath);
    assert.deepEqual(Object.keys(seeded.watches[KEY].items), ['gue003ccc-003']);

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
