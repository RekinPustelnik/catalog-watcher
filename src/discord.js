// =============================================================================
// discord.js — powiadomienia przez webhook Discorda
// =============================================================================

export const MAX_ALERTS_PER_WATCH = 20;
const EMBEDS_PER_MESSAGE = 10; // limit Discorda
const MAX_RATE_LIMIT_RETRIES = 3;

const WEBHOOK_HOSTS = new Set(['discord.com', 'discordapp.com', 'canary.discord.com', 'ptb.discord.com']);
const COLORS = { new: 0x2ecc71, price_drop: 0xe67e22 };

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

  if (item.price != null) {
    if (alert.type === 'price_drop' && alert.oldPrice) {
      const pct = Math.round((1 - item.price / alert.oldPrice) * 100);
      fields.push({
        name: 'Cena',
        value: `~~${formatPln(alert.oldPrice)}~~ → **${formatPln(item.price)}** (−${pct}%)`,
        inline: true,
      });
    } else {
      fields.push({ name: 'Cena', value: `**${formatPln(item.price)}**`, inline: true });
    }
  }
  if (item.size) fields.push({ name: 'Rozmiar', value: truncate(item.size, 100), inline: true });

  const embed = {
    title: truncate(`${alert.type === 'new' ? '🆕' : '📉'} ${item.name}`, 256),
    color: COLORS[alert.type] ?? COLORS.new,
    footer: { text: truncate(watch.label, 200) },
  };
  if (item.description) embed.description = truncate(item.description, 300);
  if (fields.length) embed.fields = fields;
  if (item.url) embed.url = item.url;
  if (item.image) embed.thumbnail = { url: item.image };
  return embed;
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
  const nNew = alerts.filter((a) => a.type === 'new').length;
  const nDrop = alerts.filter((a) => a.type === 'price_drop').length;
  const parts = [];
  if (nNew) parts.push(`nowe: ${nNew}`);
  if (nDrop) parts.push(`obniżki: ${nDrop}`);
  let text = `**${watch.label}** — ${parts.join(', ')}`;
  if (shown < alerts.length) text += ` (pokazano ${shown} z ${alerts.length}, resztę zobaczysz w katalogu)`;
  return truncate(text, 1900);
}

/**
 * Wysyła alerty (po maks. 10 embedów w wiadomości, maks. MAX_ALERTS_PER_WATCH na wpis).
 * Alerty ponad limit są streszczone w nagłówku i liczone jako dostarczone,
 * jeśli udała się pierwsza wiadomość.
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

  for (let i = 0; i < visible.length; i += EMBEDS_PER_MESSAGE) {
    const batch = visible.slice(i, i + EMBEDS_PER_MESSAGE);
    const payload = {
      username: 'Catalog Watcher',
      allowed_mentions: { parse: [] },
      embeds: batch.map((alert) => buildEmbed(alert, watch)),
    };
    if (i === 0) payload.content = headline(watch, alerts, visible.length);

    try {
      await postJson(webhookUrl, payload, ctx);
      sent.push(...batch);
      if (i === 0) firstBatchOk = true;
    } catch (err) {
      failed.push(...batch);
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
