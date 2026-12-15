// =============================================================================
// http.js — pobieranie HTML (Impit: emulacja TLS/HTTP2 przeglądarki) + detekcja blokad
// Oparte o scraper.js z repo size-checker.
// =============================================================================

import { Impit } from 'impit';

const TIMEOUT_MS = 30_000;
const MAX_FETCH_ATTEMPTS = 3;
const BROWSER_PROFILES = ['chrome', 'firefox'];
const BLOCKED_STATUS_CODES = new Set([401, 403, 406, 429, 503]);

const FALLBACK_USER_AGENTS = [
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36',
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:135.0) Gecko/20100101 Firefox/135.0',
];

/**
 * Prosty cookie jar per domena, zgodny z Impit.
 * Trzyma ciasteczka sesyjne Akamai osobno dla każdego profilu przeglądarki.
 */
export function createCookieJar() {
  const store = new Map();

  const matchesDomain = (hostname, cookieDomain) =>
    hostname === cookieDomain || hostname.endsWith('.' + cookieDomain);

  return {
    setCookie(rawCookie, url) {
      if (!rawCookie || !url) return;
      let host;
      try {
        host = new URL(url).hostname.toLowerCase();
      } catch {
        return;
      }

      const segments = rawCookie.split(';').map((s) => s.trim()).filter(Boolean);
      const eqIdx = segments[0]?.indexOf('=') ?? -1;
      if (eqIdx <= 0) return;

      const name = segments[0].slice(0, eqIdx).trim();
      const value = segments[0].slice(eqIdx + 1).trim();

      let domain = host;
      let expired = value === '';
      for (const attr of segments.slice(1)) {
        const [rawKey, ...rawVal] = attr.split('=');
        const key = rawKey.toLowerCase();
        const attrVal = rawVal.join('=').trim();
        if (key === 'domain' && attrVal) {
          const cleanDomain = attrVal.replace(/^\./, '').toLowerCase();
          if (matchesDomain(host, cleanDomain)) domain = cleanDomain;
        } else if (key === 'max-age' && Number(attrVal) <= 0) {
          expired = true;
        }
      }

      if (!store.has(domain)) store.set(domain, new Map());
      if (expired) store.get(domain).delete(name);
      else store.get(domain).set(name, value);
    },

    getCookieString(url) {
      let host;
      try {
        host = new URL(url).hostname.toLowerCase();
      } catch {
        return '';
      }

      const pairs = [];
      for (const [domain, cookies] of store.entries()) {
        if (matchesDomain(host, domain)) {
          for (const [name, value] of cookies.entries()) pairs.push(`${name}=${value}`);
        }
      }
      return pairs.join('; ');
    },
  };
}

const clients = new Map();

function getHttpClient(profile) {
  if (clients.has(profile)) return clients.get(profile);

  let client;
  try {
    const cookieJar = createCookieJar();
    const impit = new Impit({
      browser: profile,
      cookieJar,
      timeout: TIMEOUT_MS,
      followRedirects: true,
    });
    client = { profile, cookieJar, fetch: (url, init) => impit.fetch(url, init) };
  } catch {
    // Natywne bindingi Impit niedostępne — zwykły fetch (znacznie częściej blokowany).
    const ua = profile === 'firefox' ? FALLBACK_USER_AGENTS[1] : FALLBACK_USER_AGENTS[0];
    client = {
      profile,
      cookieJar: null,
      fetch: (url, init) => globalThis.fetch(url, {
        ...init,
        headers: { 'User-Agent': ua, ...(init?.headers || {}) },
        signal: AbortSignal.timeout(TIMEOUT_MS),
        redirect: 'follow',
      }),
    };
  }

  clients.set(profile, client);
  return client;
}

/** Klient HTTP (impit z cookie jar) dla narzędzi diagnostycznych, które potrzebują własnych zapytań. */
export function getClient(profile = 'chrome') {
  return getHttpClient(profile);
}

function buildRequestHeaders(url) {
  const origin = new URL(url).origin;
  return {
    'Accept-Language': 'pl-PL,pl;q=0.9,en-US;q=0.8,en;q=0.7',
    'Referer': origin + '/',
  };
}

/**
 * Wykrywa strony blokad antybotowych (Akamai, Cloudflare, PerimeterX)
 * po kodzie HTTP lub znacznikach w HTML (również przy HTTP 200).
 * @param {number} status
 * @param {string} [html='']
 * @returns {string|null} powód blokady albo null
 */
export function detectBotBlock(status, html = '') {
  if (BLOCKED_STATUS_CODES.has(status)) return `HTTP ${status}`;
  if (!html) return null;

  const head = html.slice(0, 15000).toLowerCase();
  const titleMatch = head.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const pageTitle = titleMatch ? titleMatch[1].trim() : '';

  const blockedByTitle =
    pageTitle === 'access denied' ||
    pageTitle.includes('attention required') ||
    pageTitle.includes('just a moment') ||
    pageTitle.includes('robot or human') ||
    pageTitle.includes('verify you are human');

  const blockedByBody =
    head.includes("you don't have permission to access") ||
    head.includes('errors.edgesuite.net') ||
    head.includes('sec-if-cpt-container') ||
    head.includes('cf-browser-verification') ||
    head.includes('challenge-platform') ||
    head.includes('_sec/cp_challenge') ||
    head.includes('bm-verify');

  return blockedByTitle || blockedByBody
    ? 'strona blokady antybotowej (Akamai / Cloudflare / challenge)'
    : null;
}

async function warmupOriginCookie(client, url) {
  if (!client.cookieJar) return;
  const origin = new URL(url).origin;
  if (client.cookieJar.getCookieString(url)) return;
  try {
    await client.fetch(origin + '/', { headers: { 'Accept-Language': 'pl-PL,pl;q=0.9,en-US;q=0.8,en;q=0.7' } });
  } catch {
    // best effort
  }
}

/**
 * Pobiera HTML strony, rotując profile przeglądarki między próbami.
 * Blokadę antybotową odróżnia od zwykłego błędu.
 *
 * @param {string} url
 * @param {{ fetchImpl?: Function, maxAttempts?: number, retryDelayMs?: number }} [options]
 * @returns {Promise<{ ok: true, html: string, status: number } | { ok: false, blocked: boolean, error: string }>}
 */
export async function fetchHtml(url, options = {}) {
  const maxAttempts = options.maxAttempts ?? MAX_FETCH_ATTEMPTS;
  const customFetch = options.fetchImpl;
  const retryDelay = () => options.retryDelayMs ?? (1500 + Math.random() * 2000);

  let lastError = '';
  let allBlocked = true;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const profile = BROWSER_PROFILES[(attempt - 1) % BROWSER_PROFILES.length];
    const client = customFetch ? { fetch: customFetch, cookieJar: null } : getHttpClient(profile);

    try {
      const response = await client.fetch(url, { headers: buildRequestHeaders(url) });

      const blockFromStatus = detectBotBlock(response.status);
      if (blockFromStatus) {
        throw Object.assign(new Error(blockFromStatus), { isBlocked: true });
      }

      if (!response.ok) {
        allBlocked = false;
        const err = new Error(`HTTP ${response.status}`);
        if (response.status === 404 || response.status === 410) {
          return { ok: false, blocked: false, error: err.message };
        }
        throw err;
      }

      const html = await response.text();
      const blockFromHtml = detectBotBlock(response.status, html);
      if (blockFromHtml) {
        throw Object.assign(new Error(blockFromHtml), { isBlocked: true });
      }

      return { ok: true, html, status: response.status };
    } catch (err) {
      if (!err.isBlocked) allBlocked = false;
      lastError = err.message;
      console.error(`  ✗ [próba ${attempt}/${maxAttempts}] ${err.message}`);

      if (attempt < maxAttempts) {
        const delay = retryDelay();
        if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));
        if (err.isBlocked && !customFetch) {
          await warmupOriginCookie(getHttpClient(BROWSER_PROFILES[attempt % BROWSER_PROFILES.length]), url);
        }
      }
    }
  }

  return { ok: false, blocked: allBlocked, error: lastError || 'nieznany błąd pobierania' };
}
