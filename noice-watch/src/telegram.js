'use strict';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const MAX_BATCH_CHARS = 3800;

function escapeHtml(text) {
  return String(text || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function redactToken(text, token) {
  const s = String(text || '');
  if (!token) return s;
  return s.split(token).join('[REDACTED]');
}

function sanitizeUrl(url) {
  const s = String(url || '');
  if (!/^https?:\/\//i.test(s)) return '';
  return s.replace(/"/g, '%22');
}

function formatCompactItem(deal, index = null) {
  const rawName = String(deal.name || 'Item').slice(0, 180);
  const pack = deal.pack ? String(deal.pack).trim() : '';
  const showPack = pack && !rawName.toLowerCase().includes(pack.toLowerCase());
  const title = showPack ? `${escapeHtml(rawName)} (${escapeHtml(pack)})` : escapeHtml(rawName);

  const directUrl =
    sanitizeUrl(deal.itemLink) ||
    sanitizeUrl(deal.searchLink) ||
    `https://www.swiggy.com/instamart/search?custom_back=true&query=${encodeURIComponent(rawName)}`;

  let deltaLine = '';
  if (deal.alertType === 'PRICE_DROP' && deal.prevDiscount !== null && deal.prevDiscount !== undefined) {
    const prevPricePart = deal.prevPrice !== null && deal.prevPrice !== undefined ? `₹${deal.prevPrice} / ` : '';
    deltaLine = ` 📉 <i>was ${prevPricePart}${deal.prevDiscount}% OFF</i>`;
  } else if (deal.alertType === 'DISCOUNT_CHANGE' && deal.prevDiscount !== null && deal.prevDiscount !== undefined) {
    const prevPricePart = deal.prevPrice !== null && deal.prevPrice !== undefined ? `₹${deal.prevPrice} / ` : '';
    deltaLine = ` 🔄 <i>was ${prevPricePart}${deal.prevDiscount}% OFF</i>`;
  }

  const num = index !== null ? `${index}. ` : '• ';
  const subTag = deal.subCategory ? ` <i>[${escapeHtml(deal.subCategory)}]</i>` : '';

  return (
    `${num}<b>${title}</b>${subTag}\n` +
    `MRP: ₹${deal.mrp} | Price: ₹${deal.price} | <b>${deal.discount}% OFF</b>${deltaLine}\n` +
    `<a href="${directUrl}">Click here</a>`
  );
}

function buildAlertBatches(deals, options = {}) {
  if (!deals || deals.length === 0) return [];

  const title = options.headerTitle || '✨ The NOICE Store';
  const timeTag = options.timeString ? ` • ${escapeHtml(options.timeString)}` : '';
  const minTag = options.minDiscount ? ` • ≥${options.minDiscount}%` : '';
  const headerTag = `<b>[${escapeHtml(title)} • ${deals.length} Found${minTag}${timeTag}]</b>\n\n`;

  const batches = [];
  let currentText = headerTag;
  let currentKeys = [];

  for (let i = 0; i < deals.length; i++) {
    const deal = deals[i];
    const itemText = formatCompactItem(deal, i + 1) + '\n\n';

    if (currentKeys.length > 0 && (currentText + itemText).length > MAX_BATCH_CHARS) {
      batches.push({ text: currentText.trim(), keys: currentKeys });
      currentText = itemText;
      currentKeys = [deal.canonicalKey];
    } else {
      currentText += itemText;
      currentKeys.push(deal.canonicalKey);
    }
  }

  if (currentKeys.length > 0) {
    batches.push({ text: currentText.trim(), keys: currentKeys });
  }

  return batches;
}

async function sendMessageWithRetry(
  { token, chatId, fetchImpl = fetch, sleepImpl = sleep, maxRetries = 2 },
  text
) {
  const url = `https://api.telegram.org/bot${token}/sendMessage`;
  const payload = JSON.stringify({
    chat_id: chatId,
    text,
    parse_mode: 'HTML',
    disable_web_page_preview: true
  });

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      const res = await fetchImpl(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: payload,
        signal: AbortSignal.timeout(15000)
      });

      const body = await res.json().catch(() => null);

      if (res.ok && body?.ok !== false) {
        return { ok: true, status: res.status };
      }

      if (res.status === 429 && attempt < maxRetries) {
        const retryAfterSec = Math.min(60, Math.max(1, Number(body?.parameters?.retry_after) || 5));
        console.warn(`[Telegram] Rate limited (429). Waiting ${retryAfterSec}s before retry...`);
        await sleepImpl(retryAfterSec * 1000);
        continue;
      }

      if (res.status >= 500 && attempt < maxRetries) {
        const waitMs = 1500 * Math.pow(2, attempt);
        console.warn(`[Telegram] Server error (${res.status}). Retrying in ${waitMs}ms...`);
        await sleepImpl(waitMs);
        continue;
      }

      const desc = redactToken(body?.description || `HTTP ${res.status}`, token);
      return { ok: false, status: res.status, error: desc };
    } catch (err) {
      if (attempt < maxRetries) {
        const waitMs = 1500 * Math.pow(2, attempt);
        await sleepImpl(waitMs);
        continue;
      }
      return { ok: false, status: 0, error: redactToken(err?.message || String(err), token) };
    }
  }

  return { ok: false, status: 0, error: 'Exhausted retries' };
}

async function sendBatchAlerts(telegramCfg, deals, options = {}) {
  const batches = buildAlertBatches(deals, options);
  const committedKeys = [];
  const failedKeys = [];
  let messagesSent = 0;
  let messagesFailed = 0;
  const sleepImpl = options.sleepImpl || sleep;

  for (let i = 0; i < batches.length; i++) {
    const batch = batches[i];
    const res = await sendMessageWithRetry(
      {
        token: telegramCfg.token,
        chatId: telegramCfg.chatId,
        fetchImpl: options.fetchImpl || fetch,
        sleepImpl
      },
      batch.text
    );

    if (res.ok) {
      messagesSent++;
      committedKeys.push(...batch.keys);
    } else {
      messagesFailed++;
      failedKeys.push(...batch.keys);
      console.error(`[Telegram] Failed to send batch ${i + 1}/${batches.length}: ${res.error}`);
    }

    if (i < batches.length - 1) {
      await sleepImpl(1000);
    }
  }

  return {
    committedKeys,
    failedKeys,
    messagesSent,
    messagesFailed,
    totalBatches: batches.length
  };
}

async function sendAdminNotice(telegramCfg, text, options = {}) {
  if (!telegramCfg?.token || !telegramCfg?.chatId) return { ok: false, error: 'Missing Telegram credentials' };
  return sendMessageWithRetry(
    {
      token: telegramCfg.token,
      chatId: telegramCfg.chatId,
      fetchImpl: options.fetchImpl || fetch,
      sleepImpl: options.sleepImpl || sleep
    },
    text
  );
}

module.exports = {
  escapeHtml,
  redactToken,
  formatCompactItem,
  buildAlertBatches,
  sendMessageWithRetry,
  sendBatchAlerts,
  sendAdminNotice
};
