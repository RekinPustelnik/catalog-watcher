import test from 'node:test';
import assert from 'node:assert/strict';
import { parseListing, matchProductId, currentPriceFromText } from '../src/parser.js';
import { tile, listingHtml, PREOWNED, connectionScript } from './helpers.js';

const BASE = 'https://www.zalando.pl/kobiety-obuwie-pre-owned/jeffrey-campbell/';

test('matchProductId wyciąga kod artykułu z linku i SKU', () => {
  assert.equal(matchProductId('/jeffrey-campbell-botki-zir047f7l-001.html', { requireHtml: true }), 'zir047f7l-001');
  assert.equal(matchProductId('https://www.zalando.pl/x-je711n07e-o11.html?size=38', { requireHtml: true }), 'je711n07e-o11');
  assert.equal(matchProductId('JE711N07E-O11'), 'je711n07e-o11');
  assert.equal(matchProductId('/kobiety-obuwie-pre-owned/jeffrey-campbell/', { requireHtml: true }), null);
  assert.equal(matchProductId('/jeffrey-campbell/', { requireHtml: true }), null);
  assert.equal(matchProductId(undefined), null);
});

test('currentPriceFromText pomija najniższą cenę z 30 dni i bierze cenę promocyjną', () => {
  assert.equal(currentPriceFromText('Rozmiar | 38 | 249,00 zł | 189,00 zł | Najniższa cena z ostatnich 30 dni: 199,00 zł'), 189);
  assert.equal(currentPriceFromText('1 299,00 zł'), 1299);
  assert.equal(currentPriceFromText('159,00 | zł'), 159);
  assert.equal(currentPriceFromText('199 zł'), 199);
  assert.equal(currentPriceFromText('Brak ceny'), null);
});

test('parseListing: kafelki pre-owned — id, nazwa, cena, rozmiar, zdjęcie, link', () => {
  const html = listingHtml(Object.values(PREOWNED));
  const { items, source } = parseListing(html, BASE);

  assert.equal(source, 'dom');
  assert.equal(items.length, 3);

  const botki = items.find((i) => i.id === 'zir047f7l-001');
  assert.equal(botki.price, 189);
  assert.equal(botki.size, '38');
  assert.equal(botki.url, 'https://www.zalando.pl/jeffrey-campbell-pre-owned-botki-zir047f7l-001.html');
  assert.equal(botki.image, 'https://img01.ztat.net/article/zir047f7l-001.jpg');
  assert.match(botki.name, /Botki/);

  const sandaly = items.find((i) => i.id === 'zir047g2m-002');
  assert.equal(sandaly.price, 1299);
  assert.equal(sandaly.size, '39 1/3');
});

test('parseListing: ten sam produkt linkowany dwa razy to jeden kafelek; nie miesza kafelków', () => {
  const { items } = parseListing(listingHtml(Object.values(PREOWNED)), BASE);
  assert.deepEqual(items.map((i) => i.id), ['zir047f7l-001', 'zir047g2m-002', 'zir047h9k-003']);
  assert.equal(items.find((i) => i.id === 'zir047h9k-003').price, 320); // cena sąsiada nie przecieka
});

test('parseListing: katalog bez rozmiarów', () => {
  const html = listingHtml([
    tile({ slug: 'jeffrey-campbell-kozaki-na-platformie', id: 'je711n07e-o11', name: 'Kozaki na platformie', price: '499,00' }),
  ]);
  const { items } = parseListing(html, 'https://www.zalando.pl/jeffrey-campbell/');
  assert.equal(items.length, 1);
  assert.equal(items[0].size, null);
  assert.equal(items[0].price, 499);
});

test('parseListing: linki nawigacyjne bez kodu artykułu są ignorowane', () => {
  const { items, source } = parseListing(listingHtml([]), BASE);
  assert.equal(items.length, 0);
  assert.equal(source, 'none');
});

test('parseListing: uzupełnia braki z bloku hydratacji', () => {
  const blob = {
    cache: {
      q1: { data: { product: { sku: 'ZIR047F7L-001', name: 'Botki', brand: { name: 'Jeffrey Campbell' }, urlKey: 'jeffrey-campbell-pre-owned-botki-zir047f7l-001' } } },
    },
  };
  const html = listingHtml(
    [tile({ slug: 'jeffrey-campbell-pre-owned-botki', id: 'zir047f7l-001', name: 'Botki', price: '189,00', img: false })],
    { extraBody: `<script>window.__hydrationDataConsume(${JSON.stringify(blob)});</script>` },
  );
  const { items, source, stats } = parseListing(html, BASE);
  assert.equal(source, 'dom+blob');
  assert.equal(stats.blobProducts, 1);
  assert.equal(items.length, 1);
  assert.equal(items[0].price, 189);
});

test('parseListing: tylko blob (bez kafelków w DOM) też daje produkty', () => {
  const blob = { cache: { q1: { data: { product: { sku: 'ZIR047F7L-001', name: 'Botki', brand: 'Jeffrey Campbell', urlKey: 'botki-zir047f7l-001' } } } } };
  const html = listingHtml([], { extraBody: `<script>runtime['hydratePartial'](${JSON.stringify(blob)});</script>` });
  const { items, source } = parseListing(html, BASE);
  assert.equal(source, 'blob');
  assert.equal(items[0].id, 'zir047f7l-001');
  assert.equal(items[0].name, 'Jeffrey Campbell - Botki');
  assert.equal(items[0].url, 'https://www.zalando.pl/botki-zir047f7l-001.html');
});

test('parseListing: filtr match zawęża listę po URL-u', () => {
  const html = listingHtml([
    tile({ slug: 'jeffrey-campbell-botki', id: 'je711n07e-o11', name: 'Botki', price: '499,00' }),
    tile({ slug: 'inna-marka-botki', id: 'abc12d34e-f56', name: 'Botki', brand: 'Inna', price: '299,00' }),
  ]);
  const { items } = parseListing(html, 'https://www.zalando.pl/x/', { match: 'jeffrey-campbell' });
  assert.deepEqual(items.map((i) => i.id), ['je711n07e-o11']);
});

test('parseListing: nazwa pochodzi ze sluga, a długi opis zdjęcia trafia do description', () => {
  const html = listingHtml([
    `<article>
       <a href="/jeffrey-campbell-pre-owned-botki-zir047f7l-001.html">
         <img src="https://img01.ztat.net/a.jpg" alt="Czarny botek ze skóry o fakturze krokodylej skóry, ze srebrnym łańcuszkiem.">
       </a>
       <span>189,00 zł</span>
     </article>`,
  ]);
  const [item] = parseListing(html, BASE).items;
  assert.equal(item.name, 'Jeffrey Campbell Pre-owned Botki');
  assert.equal(item.description, 'Czarny botek ze skóry o fakturze krokodylej skóry, ze srebrnym łańcuszkiem.');
});

test('parseListing: brak opisu, gdy alt jest taki sam jak nazwa', () => {
  const html = listingHtml([
    `<article><a href="/jeffrey-campbell-botki-je711n07e-o11.html" aria-label="Jeffrey Campbell Botki"></a><span>499,00 zł</span></article>`,
  ]);
  const [item] = parseListing(html, BASE).items;
  assert.equal(item.name, 'Jeffrey Campbell Botki');
  assert.equal(item.description, null);
});

test('parseListing: exclude odrzuca po nazwie (bez polskich znaków i wielkości liter), found liczy wszystko', () => {
  const html = listingHtml([
    tile({ slug: 'guess-torebka-blue', id: 'gue001aaa-001', name: 'Torebka', brand: 'Guess', price: '385,00', size: 'One Size' }),
    tile({ slug: 'guess-torba-na-ramie-black', id: 'gue002bbb-002', name: 'Torba', brand: 'Guess', price: '335,00', size: 'One Size' }),
    tile({ slug: 'guess-sukienka-czarna', id: 'gue003ccc-003', name: 'Sukienka', brand: 'Guess', price: '199,00', size: 'M' }),
  ]);
  const parsed = parseListing(html, 'https://www.zalando.pl/x/', { exclude: ['TOREBK', 'torb'] });
  assert.deepEqual(parsed.items.map((i) => i.id), ['gue003ccc-003']);
  assert.equal(parsed.found, 3);
  assert.equal(parsed.stats.excluded, 2);

  const fold = parseListing(
    listingHtml([tile({ slug: 'guess-kurtka-zolta', id: 'gue004ddd-004', name: 'Kurtka', brand: 'Guess', price: '99,00' })]),
    'https://www.zalando.pl/x/', { exclude: ['żółta'] },
  );
  assert.equal(fold.items.length, 0, 'ż/ó/ł są składane do z/o/l');
});

test('parseListing: opis zdjęcia nie jest brany pod uwagę przy exclude', () => {
  const html = listingHtml([
    `<article><a href="/guess-sukienka-czarna-gue005eee-005.html" aria-label="Modelka w sukience z torebką na ramieniu"></a><span>199,00 zł</span></article>`,
  ]);
  const parsed = parseListing(html, 'https://www.zalando.pl/x/', { exclude: ['torebk'] });
  assert.equal(parsed.items.length, 1, 'sukienka zostaje, mimo że opis zdjęcia wspomina torebkę');
});

test('parseListing: ID z listy strony bez szczegółów trafiają do undetailedIds', () => {
  const html = listingHtml([PREOWNED.a, PREOWNED.b], {
    extraBody: connectionScript(['zir047f7l-001', 'zir047g2m-002', 'zir047x9q-004', 'zir047x9r-005', 'zir047x9q-004']),
  });
  const r = parseListing(html, BASE);
  assert.equal(r.items.length, 2);
  assert.deepEqual(r.undetailedIds, ['zir047x9q-004', 'zir047x9r-005']);
  assert.equal(r.stats.listedIds, 4);
});

test('parseListing: strona bez listy ID ma pusty undetailedIds', () => {
  assert.deepEqual(parseListing(listingHtml([PREOWNED.a]), BASE).undetailedIds, []);
});
