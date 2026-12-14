import crypto from 'crypto';
import { Redis } from '@upstash/redis';
import { sendEmail } from './_sendEmail.js';

const redis = new Redis({
  url:   process.env.UPSTASH_REDIS_REST_URL,
  token: process.env.UPSTASH_REDIS_REST_TOKEN,
});

/**
 * Abandoned-checkout capture.
 *
 * Checkout's first step saves the buyer's name and email (and later their
 * address) under checkout:<id>, where <id> is a random id the browser keeps
 * for that checkout. The first save books a one-off QStash callback 90
 * minutes later. When it arrives, a checkout that was neither paid nor
 * touched in the meantime is emailed to Michael; one still in progress is
 * re-booked for the rest of its 90 minutes. create-payment.js marks the
 * record paid, so a completed order never triggers an email.
 *
 * Environment (Vercel): QSTASH_TOKEN, QSTASH_CURRENT_SIGNING_KEY,
 * QSTASH_NEXT_SIGNING_KEY, optional QSTASH_URL (region endpoint). Without
 * them checkouts are still saved, but no abandoned-cart email is sent.
 *
 * Records expire after 7 days. Prices and titles come from Redis, never from
 * the browser.
 */

export const ABANDON_AFTER_MIN = 90;
const RECORD_TTL_SECONDS = 7 * 24 * 60 * 60;
const SITE_URL = 'https://www.airliebeachart.com';
const ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const FIELDS = {
  firstName: 100, lastName: 100, email: 254, phone: 20,
  address: 300, city: 100, state: 100, postcode: 12, country: 100,
};

const LABELS = {
  firstName: 'first name', lastName: 'last name', email: 'email', phone: 'phone number',
  address: 'street address', city: 'city', state: 'state', postcode: 'postcode', country: 'country',
};

export function isCheckoutId(id) { return typeof id === 'string' && ID_RE.test(id); }
const key = id => `checkout:${id}`;

function escapeHtml(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function cleanText(value, max) {
  if (value == null) return '';
  if (typeof value !== 'string') return null;
  const t = value.trim();
  if (t.length > max || /[<>]/.test(t)) return null;
  return t;
}

export function validEmail(s) { return typeof s === 'string' && s.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s); }

async function readRecord(id) {
  const raw = await redis.get(key(id));
  if (!raw) return null;
  return typeof raw === 'string' ? JSON.parse(raw) : raw;
}

async function writeRecord(id, record) {
  await redis.set(key(id), JSON.stringify(record), { ex: RECORD_TTL_SECONDS });
}

/** Listing ids → { id, title, size, price } from the live catalogue. */
async function resolveItems(ids) {
  if (!Array.isArray(ids)) return [];
  const wanted = [...new Set(ids.map(Number).filter(Number.isFinite))].slice(0, 20);
  const artworks = (await redis.get('artworks')) || [];
  return wanted
    .map(id => artworks.find(a => Number(a.id) === id))
    .filter(Boolean)
    .map(a => ({ id: a.id, title: a.title, size: a.variantLabel || '', price: a.price }));
}

/* ── QStash ────────────────────────────────────────────────────────────── */

function callbackUrl(id) { return `${SITE_URL}/api/track?abandon=${id}`; }

/** Books a one-off callback `minutes` from now. Never throws. */
export async function scheduleCheck(id, minutes = ABANDON_AFTER_MIN) {
  const token = process.env.QSTASH_TOKEN;
  if (!token) { console.warn('QSTASH_TOKEN not set: abandoned-cart check not scheduled'); return false; }
  const base = (process.env.QSTASH_URL || 'https://qstash.upstash.io').replace(/\/$/, '');
  try {
    const res = await fetch(`${base}/v2/publish/${callbackUrl(id)}`, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${token}`,
        'Upstash-Delay': `${Math.max(1, Math.ceil(minutes))}m`,
        'Upstash-Method': 'POST',
        'Upstash-Retries': '3',
      },
    });
    if (!res.ok) { console.error('QStash publish failed:', res.status, await res.text().catch(() => '')); return false; }
    return true;
  } catch (err) {
    console.error('QStash publish error:', err.message);
    return false;
  }
}

const b64url = buf => Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

/**
 * Checks the Upstash-Signature JWT on a QStash callback: HS256 with the
 * current or next signing key, issuer Upstash, sent to exactly this URL,
 * in date, and carrying the hash of the (empty) body we expect.
 */
export function verifyQStash(signature, id, rawBody = '') {
  if (typeof signature !== 'string') return false;
  const parts = signature.split('.');
  if (parts.length !== 3) return false;
  const keys = [process.env.QSTASH_CURRENT_SIGNING_KEY, process.env.QSTASH_NEXT_SIGNING_KEY].filter(Boolean);
  const signed = `${parts[0]}.${parts[1]}`;
  const ok = keys.some(k => {
    const expected = Buffer.from(b64url(crypto.createHmac('sha256', k).update(signed).digest()));
    const given = Buffer.from(parts[2].replace(/=+$/, ''));
    return expected.length === given.length && crypto.timingSafeEqual(expected, given);
  });
  if (!ok) return false;
  let claims;
  try { claims = JSON.parse(Buffer.from(parts[1].replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8')); }
  catch { return false; }
  const now = Math.floor(Date.now() / 1000);
  if (claims.iss !== 'Upstash') return false;
  if (claims.sub !== callbackUrl(id)) return false;
  if (typeof claims.exp === 'number' && now > claims.exp + 60) return false;
  if (typeof claims.nbf === 'number' && now < claims.nbf - 60) return false;
  const bodyHash = b64url(crypto.createHash('sha256').update(rawBody).digest());
  if (typeof claims.body !== 'string' || claims.body.replace(/=+$/, '') !== bodyHash) return false;
  return true;
}

/* ── Saving ────────────────────────────────────────────────────────────── */

/**
 * Saves or updates one checkout. Returns { ok, error?, isNew, newsletterNew }.
 * Only fields that were sent are changed, so the address step doesn't wipe
 * the details step.
 */
export async function saveCheckout(id, input) {
  if (!isCheckoutId(id)) return { ok: false, error: 'Invalid checkout.' };
  const existing = await readRecord(id);
  if (existing && existing.status === 'paid') return { ok: true, isNew: false, newsletterNew: false };

  const record = existing || { id, createdAt: Date.now(), status: 'open', newsletter: false };
  for (const [field, max] of Object.entries(FIELDS)) {
    if (!(field in input)) continue;
    const v = cleanText(input[field], max);
    if (v === null) return { ok: false, error: `Please check your ${LABELS[field]}.` };
    record[field] = v;
  }
  if (!validEmail(record.email)) return { ok: false, error: 'Please enter a valid email address.' };
  if (!record.firstName) return { ok: false, error: 'Please enter your first name.' };

  if ('items' in input) record.items = await resolveItems(input.items);
  const newsletterNew = input.newsletter === true && !record.newsletter;
  if (input.newsletter === true) record.newsletter = true;
  record.updatedAt = Date.now();
  if (record.status === 'emailed') record.status = 'open';   // came back after the email

  await writeRecord(id, record);
  return { ok: true, isNew: !existing, newsletterNew, record };
}

/** Called by create-payment.js after a successful charge. Never throws. */
export async function markCheckoutPaid(id, orderId) {
  try {
    if (!isCheckoutId(id)) return;
    const record = await readRecord(id);
    if (!record) return;
    record.status = 'paid'; record.orderId = orderId; record.paidAt = Date.now();
    await writeRecord(id, record);
  } catch (err) { console.warn('markCheckoutPaid failed:', err.message); }
}

/* ── The 90-minute check ───────────────────────────────────────────────── */

/** Returns what happened: 'missing' | 'paid' | 'already-emailed' | 'rescheduled' | 'emailed' | 'email-failed'. */
export async function runAbandonCheck(id, now = Date.now()) {
  const record = await readRecord(id);
  if (!record) return 'missing';
  if (record.status === 'paid') return 'paid';
  if (record.emailedAt && record.emailedAt >= (record.updatedAt || 0)) return 'already-emailed';

  const idleMin = (now - (record.updatedAt || record.createdAt)) / 60000;
  if (idleMin < ABANDON_AFTER_MIN - 5) {
    await scheduleCheck(id, ABANDON_AFTER_MIN - idleMin);
    return 'rescheduled';
  }
  const sent = await sendAbandonedCartEmail(record);
  if (!sent) return 'email-failed';
  record.status = 'emailed'; record.emailedAt = now;
  await writeRecord(id, record);
  return 'emailed';
}

function qldTime(ms) {
  return new Date(ms).toLocaleString('en-AU', {
    timeZone: 'Australia/Brisbane', weekday: 'short', day: 'numeric', month: 'short',
    year: 'numeric', hour: 'numeric', minute: '2-digit',
  });
}

export function abandonedCartEmailHtml(r) {
  const row = (label, value, shade) => value
    ? `<tr${shade ? ' style="background:#f9f6f1;"' : ''}><td style="padding:6px 12px;width:110px;color:#7a7368;font-size:11px;letter-spacing:0.08em;text-transform:uppercase;">${label}</td><td style="padding:6px 12px;">${value}</td></tr>`
    : '';
  const name  = escapeHtml([r.firstName, r.lastName].filter(Boolean).join(' '));
  const email = escapeHtml(r.email);
  const addressLines = [r.address, [r.city, r.state, r.postcode].filter(Boolean).join(' '), r.country]
    .filter(Boolean).map(escapeHtml).join('<br>');
  const items = Array.isArray(r.items) ? r.items : [];
  const total = items.reduce((s, i) => s + (Number(i.price) || 0), 0);
  const itemRows = items.map(i => `
        <tr>
          <td style="padding:8px 12px;border-bottom:1px solid #ede9e1;"><em>${escapeHtml(i.title)}</em>${i.size ? `<br><span style="font-size:11px;color:#7a7368;">${escapeHtml(i.size)}</span>` : ''}</td>
          <td style="padding:8px 12px;border-bottom:1px solid #ede9e1;text-align:right;">AUD $${Number(i.price).toLocaleString()}</td>
        </tr>`).join('');

  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;padding:0;background:#f9f6f1;font-family:'Courier New',monospace;font-size:13px;color:#1a1612;">
  <div style="max-width:580px;margin:40px auto;background:#fff;border:1px solid rgba(26,22,18,0.12);">
    <div style="background:#1a1612;padding:24px 32px;">
      <p style="margin:0;font-family:Georgia,serif;font-size:22px;font-weight:300;color:#f9f6f1;letter-spacing:0.1em;text-transform:uppercase;">Airlie Beach Art</p>
      <p style="margin:6px 0 0;font-size:11px;color:#b8965a;letter-spacing:0.15em;text-transform:uppercase;">Unfinished checkout</p>
    </div>
    <div style="padding:32px;">
      <p style="margin:0 0 20px;line-height:1.7;">${name || 'A visitor'} started checkout but didn't pay. Last activity: <strong>${escapeHtml(qldTime(r.updatedAt || r.createdAt))}</strong> (Queensland time).</p>

      <p style="margin:0 0 12px;font-size:10px;letter-spacing:0.18em;text-transform:uppercase;color:#b8965a;border-bottom:1px solid #ede9e1;padding-bottom:8px;">Customer</p>
      <table style="width:100%;border-collapse:collapse;margin-bottom:24px;">
        ${row('Name', name, false)}
        ${row('Email', `<a href="mailto:${email}" style="color:#1a1612;">${email}</a>`, true)}
        ${row('Phone', escapeHtml(r.phone), false)}
        ${row('Address', addressLines, true)}
        ${row('Mailing list', r.newsletter ? 'Yes, opted in' : 'No', false)}
      </table>

      <p style="margin:0 0 12px;font-size:10px;letter-spacing:0.18em;text-transform:uppercase;color:#b8965a;border-bottom:1px solid #ede9e1;padding-bottom:8px;">In their cart</p>
      <table style="width:100%;border-collapse:collapse;margin-bottom:8px;">${itemRows || '<tr><td style="padding:8px 12px;color:#7a7368;">(cart was empty)</td></tr>'}
        <tr><td style="padding:10px 12px;"><strong>Total (before postage)</strong></td><td style="padding:10px 12px;text-align:right;"><strong>AUD $${total.toLocaleString()}</strong></td></tr>
      </table>

      <p style="margin:24px 0 0;font-size:11px;color:#7a7368;line-height:1.7;">Only reply if it suits: this buyer hasn't asked to be contacted${r.newsletter ? ', though they did join your mailing list' : ''}.</p>
    </div>
  </div>
</body></html>`;
}

export async function sendAbandonedCartEmail(record) {
  // Same fallback as the other notification emails in _sendEmail.js.
  const adminEmail = process.env.ADMIN_EMAIL || 'michael.p.vanblerk@gmail.com';
  const who = [record.firstName, record.lastName].filter(Boolean).join(' ') || 'A visitor';
  return sendEmail({ to: adminEmail, subject: `Unfinished checkout: ${who}`, html: abandonedCartEmailHtml(record) });
}
