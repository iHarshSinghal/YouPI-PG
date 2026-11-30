import crypto from 'node:crypto';

/**
 * Merchant apps whose "money received" notifications carry no bank reference (UTR). For these the
 * notification itself is the only evidence, so a stable synthetic reference is derived from it.
 * Keep this list to exact package ids that are also on the notification allowlist.
 */
export const REFERENCELESS_NOTIFICATION_PACKAGES = Object.freeze(['com.paytm.business']);

const AMOUNT_MARKER = /(?:₹|\brs\.?|\binr\b)\s*\d/i;
const RECEIVED = /\breceived\b/i;
// Anything that is not a plain completed credit.
const NOT_A_CREDIT = /\b(?:request(?:ed|s)?|failed|failure|unsuccessful|refund(?:ed)?|revers(?:ed|al)|declin(?:ed|e)|pending|cancel(?:led|ed)?)\b/i;
// Paytm for Business prints the payment time: "Received on 30 Nov 2026 10:07 PM".
const RECEIVED_ON = /\breceived on\s+(\d{1,2}\s+[A-Za-z]{3,9}\s+\d{4}\s+\d{1,2}:\d{2}\s*[AP]M)\b/i;

function collapse(value) {
  return String(value || '').replace(/\s+/g, ' ').trim();
}

/**
 * Builds the evidence text and, for reference-less merchant apps, a synthetic reference.
 *
 * The reference is NOT a bank reference. It only identifies this one notification so that a
 * re-posted or updated copy of it cannot be attributed to a second payment session:
 *   PTMB-<24 hex of sha256(device | package | normalised text | time)>
 * The time component is the payment time printed in the notification when present, otherwise the
 * notification post time rounded to the minute, so two real payments of the same amount from the
 * same payer at different times get different references.
 *
 * @param {{ packageName?: string, title?: string, text?: string, deviceId?: string, postTime?: number|string, observedAt?: number|string|Date }} input
 * @returns {{ rawText: string, syntheticReference: string | null }}
 */
export function buildAndroidNotificationEvidence(input = {}) {
  const title = collapse(input.title);
  const text = collapse(input.text);
  const rawText = title && text && !text.toLowerCase().includes(title.toLowerCase())
    ? `${title}\n${text}`
    : (text || title);

  const pkg = String(input.packageName || '').trim().toLowerCase();
  if (!REFERENCELESS_NOTIFICATION_PACKAGES.includes(pkg)) {
    return { rawText, syntheticReference: null };
  }
  if (!RECEIVED.test(rawText) || !AMOUNT_MARKER.test(rawText) || NOT_A_CREDIT.test(rawText)) {
    return { rawText, syntheticReference: null };
  }

  const paidOn = rawText.match(RECEIVED_ON);
  let timePart;
  if (paidOn) {
    timePart = `on:${collapse(paidOn[1]).toLowerCase()}`;
  } else {
    const at = Number(input.postTime) || (input.observedAt instanceof Date ? input.observedAt.getTime() : Number(input.observedAt));
    if (!Number.isFinite(at) || at <= 0) {
      // No stable time at all: refuse to invent a reference.
      return { rawText, syntheticReference: null };
    }
    timePart = `at:${Math.floor(at / 60000)}`;
  }

  const digest = crypto
    .createHash('sha256')
    .update(['paytm-business', String(input.deviceId || ''), pkg, rawText.toLowerCase(), timePart].join('|'))
    .digest('hex')
    .slice(0, 24)
    .toUpperCase();
  return { rawText, syntheticReference: `PTMB-${digest}` };
}
