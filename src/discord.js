// =============================================================================
// discord.js — powiadomienia przez webhook Discorda
// =============================================================================

// Bezpiecznik, a nie realne ograniczenie: jeden przebieg zwraca najwyżej ok. 200 nowych produktów
// (MAX_CRAWL_PAGES × 84 na stronę, szczegóły ukrytych ID ograniczone osobnym limitem).
export const MAX_ALERTS_PER_WATCH = 250;
const EMBEDS_PER_MESSAGE = 10; // limit Discorda
const MAX_EMBED_CHARS_PER_MESSAGE = 5500; // limit Discorda: 6000 znaków w embedach jednej wiadomości
const PAUSE_BETWEEN_MESSAGES_MS = 700; // webhooki mają limit ok. 5 żądań / 2 s
const MAX_RATE_LIMIT_RETRIES = 3;

const WEBHOOK_HOSTS = new Set(['discord.com', 'discordapp.com', 'canary.discord.com', 'ptb.discord.com']);
const NEW_COLOR = 0x2ecc71;

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Sprawdza, że adres to webhook Discorda. Komunikaty błędów nie zawierają adresu
 * (zawiera token).
 */
export function validateWebhookUrl(raw) {
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new Error('DISCORD_WEBHOOK_URL nie jest poprawnym adresem URL');
  }
  if (url.protocol !== 'https:' || !WEBHOOK_HOSTS.has(url.hostname) || !url.pathname.startsWith('/api/webhooks/')) {
    throw new Error('DISCORD_WEBHOOK_URL musi wskazywać na webhook Discorda (https://discord.com/api/webhooks/...)');
  }
  return url.href;
}

export function formatPln(amount) {
  return new Intl.NumberFormat('pl-PL', { style: 'currency', currency: 'PLN' }).format(amount);
}

const truncate = (text, max) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

export function buildEmbed(alert, watch) {
  const { item } = alert;
  const fields = [];

  if (item.price != null) fields.push({ name: 'Cena', value: `**${formatPln(item.price)}**`, inline: true });
  if (item.size) fields.push({ name: 'Rozmiar', value: truncate(item.size, 100), inline: true });

  const embed = {
    title: truncate(`🆕 ${item.name}`, 256),
    color: NEW_COLOR,
    footer: { text: truncate(watch.label, 200) },
  };
  if (item.description) embed.description = truncate(item.description, 300);
  if (fields.length) embed.fields = fields;
  if (item.url) embed.url = item.url;
  if (item.image) embed.thumbnail = { url: item.image };
  return embed;
}

/** Liczba znaków, którą Discord wlicza do limitu 6000 na wiadomość. */
export function embedLength(embed) {
  let n = (embed.title?.length ?? 0) + (embed.description?.length ?? 0) + (embed.footer?.text?.length ?? 0);
  for (const f of embed.fields ?? []) n += f.name.length + f.value.length;
  return n;
}

/** Dzieli embedy na wiadomości: do 10 sztuk i do 5500 znaków łącznie. */
function chunkEmbeds(entries) {
  const chunks = [];
  let current = [];
  let chars = 0;
  for (const entry of entries) {
    const len = embedLength(entry.embed);
    if (current.length && (current.length >= EMBEDS_PER_MESSAGE || chars + len > MAX_EMBED_CHARS_PER_MESSAGE)) {
      chunks.push(current);
      current = [];
      chars = 0;
    }
    current.push(entry);
    chars += len;
  }
  if (current.length) chunks.push(current);
  return chunks;
}

async function postJson(webhookUrl, payload, { fetchImpl, sleep }) {
  for (let attempt = 0; attempt <= MAX_RATE_LIMIT_RETRIES; attempt++) {
    const response = await fetchImpl(webhookUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });

    if (response.status === 429 && attempt < MAX_RATE_LIMIT_RETRIES) {
      let retryAfter = Number(response.headers?.get?.('retry-after'));
      try {
        const body = await response.json();
        if (Number.isFinite(body?.retry_after)) retryAfter = body.retry_after;
      } catch {
        // brak treści — zostaje nagłówek
      }
      const waitMs = Math.min(Math.max(Number.isFinite(retryAfter) ? retryAfter : 2, 0.5), 30) * 1000;
      await sleep(waitMs);
      continue;
    }

    if (!response.ok) throw new Error(`Discord odpowiedział HTTP ${response.status}`);
    return;
  }
}

function headline(watch, alerts, shown) {
  let text = `**${watch.label}** — nowe: ${alerts.length}`;
  if (shown < alerts.length) text += ` (pokazano ${shown} z ${alerts.length}, resztę zobaczysz w katalogu)`;
  return truncate(text, 1900);
}

/**
 * Wysyła wszystkie alerty (wiadomości po maks. 10 embedów i 5500 znaków, z krótką przerwą
 * między wiadomościami). Ponad MAX_ALERTS_PER_WATCH (bezpiecznik) nadmiar jest streszczony
 * w nagłówku i liczony jako dostarczony, jeśli udała się pierwsza wiadomość.
 *
 * @returns {Promise<{ sent: object[], failed: object[] }>}
 */
export async function sendAlerts(webhookUrl, watch, alerts, options = {}) {
  const ctx = { fetchImpl: options.fetchImpl ?? globalThis.fetch, sleep: options.sleep ?? defaultSleep };
  const log = options.log ?? console;

  const visible = alerts.slice(0, MAX_ALERTS_PER_WATCH);
  const overflow = alerts.slice(MAX_ALERTS_PER_WATCH);
  const sent = [];
  const failed = [];
  let firstBatchOk = false;

  const chunks = chunkEmbeds(visible.map((alert) => ({ alert, embed: buildEmbed(alert, watch) })));

  for (let i = 0; i < chunks.length; i++) {
    const batch = chunks[i];
    const payload = {
      username: 'Catalog Watcher',
      allowed_mentions: { parse: [] },
      embeds: batch.map((entry) => entry.embed),
    };
    if (i === 0) payload.content = headline(watch, alerts, visible.length);
    if (i > 0) await ctx.sleep(PAUSE_BETWEEN_MESSAGES_MS);

    try {
      await postJson(webhookUrl, payload, ctx);
      sent.push(...batch.map((entry) => entry.alert));
      if (i === 0) firstBatchOk = true;
    } catch (err) {
      failed.push(...batch.map((entry) => entry.alert));
      log.error(`  ✗ Nie udało się wysłać alertów na Discord: ${err.message}`);
    }
  }

  if (firstBatchOk) sent.push(...overflow);
  else failed.push(...overflow);

  return { sent, failed };
}

/** Pojedyncza wiadomość tekstowa (np. ostrzeżenie o awarii). Zwraca true przy sukcesie. */
export async function sendNotice(webhookUrl, text, options = {}) {
  const ctx = { fetchImpl: options.fetchImpl ?? globalThis.fetch, sleep: options.sleep ?? defaultSleep };
  const log = options.log ?? console;
  try {
    await postJson(webhookUrl, {
      username: 'Catalog Watcher',
      allowed_mentions: { parse: [] },
      content: truncate(text, 1900),
    }, ctx);
    return true;
  } catch (err) {
    log.error(`  ✗ Nie udało się wysłać wiadomości na Discord: ${err.message}`);
    return false;
  }
}
