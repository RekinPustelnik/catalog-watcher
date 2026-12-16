import test from 'node:test';
import assert from 'node:assert/strict';
import { restoreArrays, findProductCardTemplate, buildCardRequest, parseCardResponse, fetchProductCard } from '../src/graphql.js';
import { listingHtml, PREOWNED } from './helpers.js';

const BASE = 'https://www.zalando.pl/kobiety-obuwie-pre-owned/jeffrey-campbell/';

const CARD_KEY = JSON.stringify({
  id: 'abc123def456',
  variables: {
    displayContext: { module: 'PRODUCT_CARD_WITH_HOVER' },
    id: 'ern:product::ZIR047N09-001',
    moduleInput: { module: 'PRODUCT_CARD_WITH_HOVER', selectedSizes: { 0: '31', 1: 'M' } },
    version: 1,
  },
});
const hydration = (cache) => `<script>window.__hydrationDataConsume(${JSON.stringify({ cache })})</script>`;

test('restoreArrays: obiekty z kluczami 0..n-1 wracają do tablic, reszta bez zmian', () => {
  assert.deepEqual(restoreArrays({ a: { 0: 'x', 1: 'y' }, b: { 1: 'x' }, c: {}, d: [{ 0: 1 }], e: 5 }), {
    a: ['x', 'y'], b: { 1: 'x' }, c: {}, d: [[1]], e: 5,
  });
});

test('findProductCardTemplate: znajduje zapytanie o kartę produktu i naprawia tablice', () => {
  const html = listingHtml([PREOWNED.a], { extraBody: hydration({ [CARD_KEY]: { data: {} } }) });
  const tpl = findProductCardTemplate(html);
  assert.equal(tpl.id, 'abc123def456');
  assert.deepEqual(tpl.variables.moduleInput.selectedSizes, ['31', 'M']);
  assert.equal(findProductCardTemplate(listingHtml([PREOWNED.a])), null);
});

test('buildCardRequest podstawia ID produktu w formacie ern', () => {
  const tpl = { id: 'abc', variables: { id: 'ern:product::OLD', version: 1 } };
  assert.deepEqual(buildCardRequest(tpl, 'zir047f7l-001'), { id: 'abc', variables: { id: 'ern:product::ZIR047F7L-001', version: 1 } });
});

test('parseCardResponse czyta nazwę, cenę i link z odpowiedzi tym samym parserem co hydratacja', () => {
  const json = { data: { product: { __typename: 'Product', id: 'ern:product::ZIR047N09-001', sku: 'ZIR047N09-001', name: 'Sukienka', brand: { name: 'Guess' }, urlKey: 'guess-sukienka-zir047n09-001', price: { current: { formatted: '96,00 zł' } } } } };
  const item = parseCardResponse(json, 'zir047n09-001', 'https://www.zalando.pl/');
  assert.equal(item.id, 'zir047n09-001');
  assert.equal(item.price, 96);
  assert.match(item.name, /Guess - Sukienka/);
  assert.equal(item.url, 'https://www.zalando.pl/guess-sukienka-zir047n09-001.html');
  assert.equal(parseCardResponse({ data: { x: 1 } }, 'zir047n09-001', 'https://www.zalando.pl/'), null);
});

test('fetchProductCard: wysyła POST z ciałem zapytania i zwraca sparsowany produkt; błędy nie rzucają', async () => {
  const calls = [];
  const body = JSON.stringify({ data: { product: { __typename: 'Product', sku: 'ZIR047N09-001', name: 'Sukienka', urlKey: 'x-zir047n09-001', price: { current: '96,00 zł' } } } });
  const client = { fetch: async (url, init) => { calls.push({ url, init }); return { status: 200, text: async () => body }; } };
  const tpl = { id: 'abc', variables: { id: 'ern:product::OLD' } };
  const res = await fetchProductCard({ template: tpl, productId: 'zir047n09-001', baseUrl: BASE, client });
  assert.equal(res.ok, true);
  assert.equal(calls[0].url, 'https://www.zalando.pl/api/graphql/');
  assert.equal(calls[0].init.method, 'POST');
  assert.equal(JSON.parse(calls[0].init.body).variables.id, 'ern:product::ZIR047N09-001');

  const blocked = await fetchProductCard({ template: tpl, productId: 'zir047n09-001', baseUrl: BASE, client: { fetch: async () => ({ status: 403, text: async () => 'denied' }) } });
  assert.deepEqual([blocked.ok, blocked.error], [false, 'HTTP 403']);
  const boom = await fetchProductCard({ template: tpl, productId: 'zir047n09-001', baseUrl: BASE, client: { fetch: async () => { throw new Error('sieć'); } } });
  assert.deepEqual([boom.ok, boom.error], [false, 'sieć']);
});

test('parseCardResponse: karta pre-owned z displayPrice, simples i galerią (kształt odpowiedzi Zalando)', () => {
  const product = {
    id: 'ern:product::ZIR03WC64-001', sku: 'ZIR03WC64-001', name: 'Spódnica ołówkowa',
    brand: { id: 'ern:brand::GU1', name: 'Guess' }, condition: { kind: 'PRE_OWNED' },
    simples: [{ size: 'XL', sku: 'ZIR03WC64-0010000001' }],
    displayPrice: { trackingCurrentAmount: 132, trackingDiscountAmount: null, promotional: null, original: { amount: 13200, currency: 'PLN' } },
    gallery: [{ galleryMedium: { uri: 'https://img01.ztat.net/article/x.jpg?imwidth=400', alternativeText: 'Kobieta w czarnej spódnicy' } }],
  };
  const url = 'https://www.zalando.pl/guess-spodnica-olowkowa-black-zir03wc64-001.html';
  const item = parseCardResponse({ data: { product: { ...product, urlKey: 'guess-spodnica-olowkowa-black-zir03wc64-001' } } }, 'zir03wc64-001', 'https://www.zalando.pl/');
  assert.equal(item.price, 132);
  assert.equal(item.size, 'XL');
  assert.equal(item.url, url);
  assert.equal(item.name, 'Guess - Spódnica ołówkowa');
  assert.match(item.image, /^https:\/\/img01\.ztat\.net\//);
  assert.equal(item.description, 'Kobieta w czarnej spódnicy');
});

test('parseCardResponse: cena promocyjna i brak trackingCurrentAmount (kwoty w groszach)', () => {
  const mk = (displayPrice, simples) => ({ data: { product: { sku: 'ZIR03WC64-001', name: 'X', urlKey: 'x-zir03wc64-001', displayPrice, simples } } });
  assert.equal(parseCardResponse(mk({ trackingCurrentAmount: 99.99 }), 'zir03wc64-001', 'https://www.zalando.pl/').price, 99.99);
  assert.equal(parseCardResponse(mk({ promotional: { amount: 8900 }, original: { amount: 13200 } }), 'zir03wc64-001', 'https://www.zalando.pl/').price, 89);
  assert.equal(parseCardResponse(mk({ original: { amount: 13200 } }), 'zir03wc64-001', 'https://www.zalando.pl/').price, 132);
  // kilka wariantów (katalog) → rozmiar nieznany
  assert.equal(parseCardResponse(mk({ trackingCurrentAmount: 10 }, [{ size: 'S' }, { size: 'M' }]), 'zir03wc64-001', 'https://www.zalando.pl/').size, null);
});
