// Pomocnicze: sztuczny HTML listingu w stylu Zalando (kafelki jako <article> z linkiem).

export function tile({ slug, id, brand = 'Jeffrey Campbell', name, price, regular, lowest30, size, label, img = true }) {
  const href = `/${slug}-${id}.html`;
  return `
  <article>
    <a href="${href}" aria-label="${brand} - ${name}">
      ${img ? `<img src="https://img01.ztat.net/article/${id}.jpg" alt="${brand} - ${name}">` : ''}
    </a>
    <div>
      ${label ? `<span>${label}</span>` : ''}
      <span>${brand}</span>
      <h3><a href="${href}">${name}</a></h3>
      ${size ? `<span>Rozmiar</span><span>${size}</span>` : ''}
      ${regular ? `<span>${regular} zł</span>` : ''}
      <span>${price} zł</span>
      ${lowest30 ? `<span>Najniższa cena z ostatnich 30 dni: ${lowest30} zł</span>` : ''}
    </div>
  </article>`;
}

export function listingHtml(tiles, { extraHead = '', extraBody = '', title = 'Jeffrey Campbell | Zalando' } = {}) {
  return `<!doctype html><html><head><title>${title}</title>${extraHead}</head>
  <body><header><a href="/kobiety/">Kobiety</a></header><main><section>${tiles.join('\n')}</section></main>${extraBody}</body></html>`;
}

export const PREOWNED = {
  a: tile({ slug: 'jeffrey-campbell-pre-owned-botki', id: 'zir047f7l-001', name: 'Botki', price: '189,00', regular: '249,00', lowest30: '199,00', size: '38', label: 'Pre-owned' }),
  b: tile({ slug: 'jeffrey-campbell-pre-owned-sandaly', id: 'zir047g2m-002', name: 'Sandały', price: '1 299,00', size: '39 1/3', label: 'Pre-owned' }),
  c: tile({ slug: 'jeffrey-campbell-pre-owned-kozaki', id: 'zir047h9k-003', name: 'Kozaki', price: '320,00', size: '36', label: 'Pre-owned' }),
};

export const silentLog = { log() {}, warn() {}, error() {} };

/** Fałszywy fetch dla fetchHtml: zwraca kolejne odpowiedzi z kolejki. */
export function fakeFetch(responses) {
  const queue = [...responses];
  const calls = [];
  const fn = async (url) => {
    calls.push(url);
    const next = queue.length > 1 ? queue.shift() : queue[0];
    const { status = 200, body = '' } = typeof next === 'string' ? { body: next } : next;
    return { status, ok: status >= 200 && status < 300, statusText: '', text: async () => body };
  };
  fn.calls = calls;
  return fn;
}

/** Skrypt z listą ID całej strony (jak w hydratacji Zalando): pełne dane ma tylko część produktów. */
export function connectionScript(ids) {
  const edges = ids.map((id) => `{"node":{"__typename":"Product","id":"ern:product::${id.toUpperCase()}","reason":null,"visibility":null}}`);
  return `<script id="re-ph-test">require(["x"], function(r){ r.hydratePartial({"edges":[${edges.join(',')}],"totalCount":${ids.length}}) })</script>`;
}

/** Definicja zapytania o kartę produktu w hydratacji (tak jak na stronie Zalando). */
export function cardTemplateScript() {
  const key = JSON.stringify({
    id: 'abc123def456',
    variables: {
      displayContext: { module: 'PRODUCT_CARD_WITH_HOVER' },
      id: 'ern:product::ZIR047N09-001',
      moduleInput: { module: 'PRODUCT_CARD_WITH_HOVER', selectedSizes: { 0: '38' } },
      version: 1,
    },
  });
  return `<script>window.__hydrationDataConsume(${JSON.stringify({ cache: { [key]: { data: {} } } })})</script>`;
}
