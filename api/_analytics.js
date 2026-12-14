import { Redis } from '@upstash/redis';

const redis = new Redis({
  url:   process.env.UPSTASH_REDIS_REST_URL,
  token: process.env.UPSTASH_REDIS_REST_TOKEN,
});

/**
 * Visitor analytics, by day (Queensland time), listing, person and source.
 *
 * Storage, per day D (YYYY-MM-DD):
 *   an:D                  hash of counts. Fields:
 *                           pv                     page views
 *                           src:<source>           page views by traffic source
 *                           <event>                every occurrence of an event
 *                           <event>:<listingId>    the same, per listing
 *   anu:D:<group>         HyperLogLog of anonymous visitor ids, for counting
 *                         people. Groups: visit, src:<source>, <event>,
 *                         <event>:<listingId>. PFCOUNT over several days'
 *                         keys counts each person once across the range.
 *   an:start              first day with data (for "All time").
 *
 * A visitor id is a random id the browser keeps in localStorage; nothing
 * personal is stored. A batch of events is written with one EVAL, which
 * Upstash bills as a single command. Keys expire after 400 days.
 */

export const EVENTS = ['listing_view', 'listing_click', 'size_select', 'add_to_cart', 'checkout_start', 'shipping_calc', 'purchase'];
export const LISTING_EVENTS = new Set(['listing_view', 'listing_click', 'size_select', 'add_to_cart', 'checkout_start', 'purchase']);
const BROWSER_EVENTS = new Set(EVENTS.filter(e => e !== 'purchase'));
export const SOURCES = ['facebook', 'instagram', 'google', 'other', 'direct'];
const TTL_SECONDS = 400 * 24 * 60 * 60;
const ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const MAX_BATCH = 60;

export function isVisitorId(v) { return typeof v === 'string' && ID_RE.test(v); }

/** Today's date in Queensland (UTC+10, no daylight saving). */
export function qldDay(ms = Date.now()) {
  return new Date(ms + 10 * 3600 * 1000).toISOString().slice(0, 10);
}

/**
 * Turns a browser batch into hash fields to increment and HyperLogLog groups
 * to add the visitor to. Unknown events, bad listing ids and unknown sources
 * are dropped, so nothing the browser sends can create arbitrary keys.
 */
export function buildOps({ events = [], pageView = false, source = null }) {
  const fields = [], groups = new Set();
  if (pageView) {
    fields.push('pv'); groups.add('visit');
    if (SOURCES.includes(source)) { fields.push('src:' + source); groups.add('src:' + source); }
  }
  for (const ev of (Array.isArray(events) ? events : []).slice(0, MAX_BATCH)) {
    if (!ev || !BROWSER_EVENTS.has(ev.e)) continue;
    fields.push(ev.e); groups.add(ev.e);
    // One listing (id) or several at once (ids: a checkout's cart, or a
    // card showing several sizes): counted once in the total, once each
    // per listing.
    if (LISTING_EVENTS.has(ev.e)) {
      const ids = Array.isArray(ev.ids) ? ev.ids.slice(0, 20) : [ev.id];
      new Set(ids.filter(id => Number.isSafeInteger(id) && id > 0)).forEach(id => {
        fields.push(`${ev.e}:${id}`); groups.add(`${ev.e}:${id}`);
      });
    }
  }
  return { fields, groups: [...groups] };
}

// KEYS[1] = day hash, KEYS[2..] = HyperLogLog keys, KEYS[last] = an:start
// ARGV[1] = visitor id, ARGV[2] = ttl, ARGV[3] = day, ARGV[4..] = hash fields
const WRITE_SCRIPT = `
local nk = #KEYS
for i = 4, #ARGV do redis.call('HINCRBY', KEYS[1], ARGV[i], 1) end
redis.call('EXPIRE', KEYS[1], ARGV[2])
for k = 2, nk - 1 do
  redis.call('PFADD', KEYS[k], ARGV[1])
  redis.call('EXPIRE', KEYS[k], ARGV[2])
end
redis.call('SETNX', KEYS[nk], ARGV[3])
return 1`;

/** Records one batch. Never throws; analytics must never break the site. */
export async function recordOps({ fields, groups }, visitorId, day = qldDay()) {
  if (!fields.length) return false;
  const keys = [`an:${day}`, ...groups.map(g => `anu:${day}:${g}`), 'an:start'];
  try {
    await redis.eval(WRITE_SCRIPT, keys, [visitorId, String(TTL_SECONDS), day, ...fields]);
    return true;
  } catch (err) {
    // Fallback if scripting is ever unavailable: the same writes, pipelined.
    console.warn('analytics script failed, using pipeline:', err.message);
    try {
      const p = redis.pipeline();
      fields.forEach(f => p.hincrby(keys[0], f, 1));
      p.expire(keys[0], TTL_SECONDS);
      groups.forEach(g => { p.pfadd(`anu:${day}:${g}`, visitorId); p.expire(`anu:${day}:${g}`, TTL_SECONDS); });
      p.setnx('an:start', day);
      await p.exec();
      return true;
    } catch (err2) {
      console.warn('analytics write failed:', err2.message);
      return false;
    }
  }
}

/** Server-side purchase: one per listing bought, counted by the buyer's visitor id. */
export async function recordPurchase(listingIds, visitorId) {
  const ids = [...new Set((listingIds || []).map(Number).filter(n => Number.isSafeInteger(n) && n > 0))];
  if (!ids.length) return false;
  const fields = ['purchase', ...ids.map(id => `purchase:${id}`)];
  const groups = ['purchase', ...ids.map(id => `purchase:${id}`)];
  return recordOps({ fields, groups }, isVisitorId(visitorId) ? visitorId : `order-${Date.now()}`);
}

/** Every day from `from` to `to` inclusive (YYYY-MM-DD), at most 400. */
export function daysBetween(from, to) {
  const out = [];
  let d = new Date(from + 'T00:00:00Z');
  const end = new Date(to + 'T00:00:00Z');
  while (d <= end && out.length < 400) { out.push(d.toISOString().slice(0, 10)); d = new Date(d.getTime() + 86400000); }
  return out;
}

/**
 * Totals and unique people for a date range. Returns:
 * { from, to, pageViews, visitors, sources: {src: {views, people}},
 *   events: {event: {count, people}}, listings: {id: {event: {count, people}}} }
 */
export async function readRange(from, to) {
  const start = await redis.get('an:start');
  if (!from || (start && from < start)) from = start || to;
  const days = daysBetween(from, to);
  let hashes = [];
  if (days.length) {
    const p = redis.pipeline();              // one HTTP request for every day
    days.forEach(d => p.hgetall(`an:${d}`));
    hashes = await p.exec();
  }

  const sum = {};
  hashes.forEach(h => { if (h) for (const [f, v] of Object.entries(h)) sum[f] = (sum[f] || 0) + (Number(v) || 0); });

  // One PFCOUNT across all days per group that has any data.
  const groups = ['visit', ...Object.keys(sum).filter(f => f !== 'pv')];
  let counts = [];
  if (days.length) {
    const p = redis.pipeline();
    groups.forEach(g => p.pfcount(...days.map(d => `anu:${d}:${g}`)));
    counts = await p.exec();
  }
  const people = Object.fromEntries(groups.map((g, i) => [g, Number(counts[i]) || 0]));

  const result = { from, to, start: start || null, pageViews: sum.pv || 0, visitors: people.visit || 0, sources: {}, events: {}, listings: {} };
  for (const s of SOURCES) result.sources[s] = { views: sum['src:' + s] || 0, people: people['src:' + s] || 0 };
  for (const e of EVENTS) result.events[e] = { count: sum[e] || 0, people: people[e] || 0 };
  for (const f of Object.keys(sum)) {
    const m = /^([a-z_]+):(\d+)$/.exec(f);
    if (!m || !LISTING_EVENTS.has(m[1])) continue;
    const id = m[2];
    (result.listings[id] ||= {})[m[1]] = { count: sum[f], people: people[f] || 0 };
  }
  return result;
}
