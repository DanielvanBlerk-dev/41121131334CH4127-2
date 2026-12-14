import { Redis } from '@upstash/redis';
import { verifyAdmin } from './_verifyAdmin.js';
import { getIp } from './_rateLimit.js';
import { checkCsrf } from './_csrf.js';
import { checkBodySize } from './_bodyLimit.js';
import { isCheckoutId, verifyQStash, runAbandonCheck, saveCheckout, scheduleCheck } from './_checkoutCapture.js';
import { sendNewsletterSignupEmail } from './_sendEmail.js';
import { buildOps, recordOps, readRange, qldDay, isVisitorId } from './_analytics.js';

const escapeForEmail = s => String(s || '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const redis = new Redis({
  url:   process.env.UPSTASH_REDIS_REST_URL,
  token: process.env.UPSTASH_REDIS_REST_TOKEN,
});

/**
 * /api/track — lightweight funnel event counters.
 *
 *   POST (public) { event } → increments one running total in the Redis hash
 *                             'analytics:events'. Only the five browser-side
 *                             events below are accepted.
 *   GET  (admin)            → returns every total, for the admin Analytics panel.
 *
 * 'purchase_confirmed' is deliberately NOT accepted from the browser — it is
 * incremented server-side inside create-payment.js, only after Square has
 * actually taken the payment, so it can't be inflated by a client.
 *
 * Totals are plain counts of events (not unique visitors) and carry no
 * personal data: no IP, cookie, or identifier is stored — the IP is used only
 * for a short-lived per-minute rate limit counter.
 */
const HASH_KEY = 'analytics:events';

// Order = funnel order, shown top-to-bottom in the admin panel.
const FUNNEL_EVENTS = [
  'listing_click',       // 1 — a listing opened
  'size_select',         // 2 — a print size chosen on a multi-size listing
  'add_to_cart',         // 3 — "Add to selection" clicked
  'shipping_calc',       // 4 — shipping calculated (postcode entered)
  'checkout_start',      // 5 — checkout stage entered
  'purchase_confirmed',  // 6 — payment succeeded (server-side only)
];
const BROWSER_EVENTS = new Set(FUNNEL_EVENTS.filter(e => e !== 'purchase_confirmed'));

const RATE_LIMIT_PER_MIN = 120;

export default async function handler(req, res) {
  if (req.method === 'GET') {
    const admin = await verifyAdmin(req);
    if (!admin) return res.status(401).json({ error: 'Unauthorized' });
    try {
      const raw = (await redis.hgetall(HASH_KEY)) || {};
      const totals = {};
      FUNNEL_EVENTS.forEach(e => { totals[e] = Number(raw[e]) || 0; });
      // New analytics (_analytics.js) for ?from=YYYY-MM-DD&to=YYYY-MM-DD;
      // no from means all time. `totals` are the old running counters.
      const isDay = v => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v);
      const to   = isDay(req.query?.to) ? req.query.to : qldDay();
      const from = isDay(req.query?.from) ? req.query.from : null;
      const analytics = await readRange(from, to);
      return res.status(200).json({ success: true, totals, analytics });
    } catch (err) {
      console.error('track GET failed:', err);
      return res.status(500).json({ error: 'Could not load analytics.' });
    }
  }

  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  // ── QStash callback: the 90-minute abandoned-checkout check ───────────
  // POST /api/track?abandon=<checkoutId>, empty body, signed by QStash
  // (see _checkoutCapture.js). Comes from Upstash, not the site, so it is
  // authenticated by its signature instead of the CSRF check.
  if (req.query?.abandon) {
    const id = String(req.query.abandon);
    if (!isCheckoutId(id) || !verifyQStash(req.headers['upstash-signature'], id, '')) {
      return res.status(401).json({ error: 'Unauthorized' });
    }
    try {
      const outcome = await runAbandonCheck(id);
      // A failed email returns 500 so QStash retries it.
      return res.status(outcome === 'email-failed' ? 500 : 200).json({ outcome });
    } catch (err) {
      console.error('abandon check failed:', err.message);
      return res.status(500).json({ error: 'Check failed.' });
    }
  }

  const size = checkBodySize(req, '4kb');
  if (!size.ok) return res.status(413).json({ error: size.error });

  const csrf = checkCsrf(req);
  if (!csrf.ok) return res.status(403).json({ error: 'Forbidden' });

  // ── Checkout capture: details saved as the buyer goes ─────────────────
  // Body: { action: 'checkout', checkoutId, firstName, lastName, email,
  // newsletter, phone, address, city, state, postcode, country, items: [ids] }.
  if (req.body?.action === 'checkout') {
    const body = req.body;
    try {
      const rlKey = `checkout-rl:${getIp(req)}:${Math.floor(Date.now() / 60000)}`;
      const hits  = await redis.incr(rlKey);
      if (hits === 1) await redis.expire(rlKey, 90);
      if (hits > 30) return res.status(429).json({ error: 'Too many requests.' });

      const input = {};
      ['firstName', 'lastName', 'email', 'phone', 'address', 'city', 'state', 'postcode', 'country', 'items', 'newsletter']
        .forEach(f => { if (f in body) input[f] = body[f]; });
      const saved = await saveCheckout(body.checkoutId, input);
      if (!saved.ok) return res.status(400).json({ success: false, error: saved.error });
      if (saved.isNew) await scheduleCheck(body.checkoutId);
      if (saved.newsletterNew) {
        try {
          const name = [saved.record.firstName, saved.record.lastName].filter(Boolean).join(' ');
          await sendNewsletterSignupEmail({ name: escapeForEmail(name), email: escapeForEmail(saved.record.email), source: 'checkout' });
        } catch (e) { console.warn('checkout newsletter email failed:', e.message); }
      }
      return res.status(200).json({ success: true });
    } catch (err) {
      console.error('checkout capture failed:', err.message);
      // Never block the buyer: checkout carries on even if saving fails.
      return res.status(200).json({ success: false });
    }
  }

  // ── Analytics batch (_analytics.js) ───────────────────────────────────
  // Body: { action: 'events', visitorId, pageView?, source?, events: [{ e, id? }] }
  if (req.body?.action === 'events') {
    const { visitorId, pageView, source, events } = req.body;
    if (!isVisitorId(visitorId)) return res.status(400).json({ error: 'Bad visitor.' });
    try {
      const rlKey = `track-rl:${getIp(req)}:${Math.floor(Date.now() / 60000)}`;
      const hits  = await redis.incr(rlKey);
      if (hits === 1) await redis.expire(rlKey, 90);
      if (hits > RATE_LIMIT_PER_MIN) return res.status(429).json({ error: 'Too many events.' });
      const ops = buildOps({ events, pageView: pageView === true, source });
      const ok = await recordOps(ops, visitorId);
      return res.status(200).json({ success: ok });
    } catch (err) {
      console.error('analytics batch failed:', err.message);
      return res.status(200).json({ success: false });
    }
  }

  const { event } = req.body || {};
  if (typeof event !== 'string' || !BROWSER_EVENTS.has(event)) {
    return res.status(400).json({ error: 'Unknown event.' });
  }

  try {
    const rlKey = `track-rl:${getIp(req)}:${Math.floor(Date.now() / 60000)}`;
    const hits  = await redis.incr(rlKey);
    if (hits === 1) await redis.expire(rlKey, 90);
    if (hits > RATE_LIMIT_PER_MIN) return res.status(429).json({ error: 'Too many events.' });

    await redis.hincrby(HASH_KEY, event, 1);
    return res.status(200).json({ success: true });
  } catch (err) {
    // Tracking must never break the site — fail quietly.
    console.error('track POST failed:', err);
    return res.status(200).json({ success: false });
  }
}
