import crypto from 'crypto';

/**
 * Itemised Square orders for website sales.
 *
 * Before charging, create-payment.js asks this file to:
 *   1. find the buyer in Square's Customer directory by email, or add them;
 *   2. create a Square order with one line per artwork (title, size, price),
 *      postage as its own line, a shipment fulfilment holding the buyer's
 *      name, email, phone and delivery address, and the website order
 *      number as its reference;
 * then the payment is created against that order, so Square's dashboard
 * shows the full sale instead of "Custom amount".
 *
 * Every step is best effort: if Square refuses the customer or the order,
 * the payment still goes ahead exactly as before, so a Square hiccup can
 * never stop a sale. The order total is checked against the server's own
 * total before it is used, because Square rejects a payment that doesn't
 * match its order.
 */

const SQUARE_API = 'https://connect.squareup.com/v2';
const SQUARE_VERSION = '2024-10-17';

async function square(path, { method = 'POST', body } = {}) {
  const res = await fetch(`${SQUARE_API}${path}`, {
    method,
    headers: {
      'Square-Version': SQUARE_VERSION,
      'Content-Type':   'application/json',
      'Authorization':  `Bearer ${process.env.SQUARE_ACCESS_TOKEN}`,
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  return { ok: res.ok, data };
}

const squareErr = data => (data && data.errors && data.errors[0] && `${data.errors[0].code}: ${data.errors[0].field || ''}`) || 'unknown';

/** Website order number, e.g. ABA-261217-4821 (Queensland date + 4 random digits). */
export function makeOrderNumber(now = Date.now()) {
  const d = new Date(now + 10 * 3600 * 1000).toISOString().slice(2, 10).replace(/-/g, '');
  return `ABA-${d}-${String(crypto.randomInt(0, 10000)).padStart(4, '0')}`;
}

/** "0400 000 000" -> "+61400000000" for Australia; other numbers just lose spaces. */
export function squarePhone(phone, countryCode) {
  const p = String(phone || '').replace(/[\s()-]/g, '');
  if (!p) return '';
  if (p.startsWith('+')) return p;
  if (countryCode === 'AU' && /^0\d{9}$/.test(p)) return '+61' + p.slice(1);
  return p;
}

function squareAddress(a) {
  const out = {
    address_line_1: a.address || undefined,
    locality: a.city || undefined,
    administrative_district_level_1: a.state || undefined,
    postal_code: a.postcode || undefined,
    country: a.countryCode || undefined,
  };
  Object.keys(out).forEach(k => out[k] === undefined && delete out[k]);
  return out;
}

/** Returns a Square customer id, or null. Never throws. */
export async function findOrCreateCustomer(buyer) {
  try {
    const found = await square('/customers/search', {
      body: { limit: 1, query: { filter: { email_address: { exact: buyer.email } } } },
    });
    const existing = found.ok && found.data.customers && found.data.customers[0];
    if (existing) return existing.id;

    const base = {
      idempotency_key: crypto.randomUUID(),
      given_name: buyer.firstName,
      family_name: buyer.lastName,
      email_address: buyer.email,
      address: squareAddress(buyer),
      note: 'Added by airliebeachart.com',
    };
    const phone = squarePhone(buyer.phone, buyer.countryCode);
    let created = await square('/customers', { body: phone ? { ...base, phone_number: phone } : base });
    // Square is strict about phone formats; try again without it rather than lose the customer.
    if (!created.ok && phone) created = await square('/customers', { body: { ...base, idempotency_key: crypto.randomUUID() } });
    if (!created.ok) { console.warn('Square customer not created:', squareErr(created.data)); return null; }
    return created.data.customer.id;
  } catch (err) {
    console.warn('Square customer lookup failed:', err.message);
    return null;
  }
}

/** Builds the CreateOrder body. Exported for testing. */
export function buildOrderBody({ orderNumber, locationId, currency, items, postageLines, buyer, customerId }) {
  const money = cents => ({ amount: cents, currency });
  const lineItems = items.map(a => {
    const sizeMissing = a.variantLabel && !String(a.title).includes(a.variantLabel);
    return {
      name: sizeMissing ? `${a.title} (${a.variantLabel})` : a.title,
      quantity: '1',
      base_price_money: money(Math.round(a.price * 100)),
      note: a.source === 'original-print' ? 'Limited-edition print'
          : a.source === 'gelato' ? 'Print (Gelato)'
          : 'Original painting',
    };
  });
  postageLines.forEach(p => lineItems.push({
    name: `Postage: ${p.name}`,
    quantity: '1',
    base_price_money: money(Math.round(p.price * 100)),
  }));

  const recipient = {
    display_name: [buyer.firstName, buyer.lastName].filter(Boolean).join(' '),
    email_address: buyer.email,
    address: squareAddress(buyer),
  };
  const phone = squarePhone(buyer.phone, buyer.countryCode);
  if (phone) recipient.phone_number = phone;
  if (customerId) recipient.customer_id = customerId;

  const order = {
    location_id: locationId,
    reference_id: orderNumber,
    source: { name: 'airliebeachart.com' },
    line_items: lineItems,
    fulfillments: [{ type: 'SHIPMENT', state: 'PROPOSED', shipment_details: { recipient } }],
  };
  if (customerId) order.customer_id = customerId;
  return { idempotency_key: crypto.randomUUID(), order };
}

/**
 * Creates the order. Returns { id, version } only when Square's total equals
 * expectedCents; otherwise cancels it and returns null. Never throws.
 */
export async function createSquareOrder(opts, expectedCents) {
  try {
    let { ok, data } = await square('/orders', { body: buildOrderBody(opts) });
    // A phone number Square won't accept shouldn't cost the whole order.
    if (!ok && opts.buyer.phone) ({ ok, data } = await square('/orders', { body: buildOrderBody({ ...opts, buyer: { ...opts.buyer, phone: '' } }) }));
    if (!ok) { console.warn('Square order not created:', squareErr(data)); return null; }
    const order = data.order;
    const total = order && order.total_money && order.total_money.amount;
    if (total !== expectedCents) {
      console.warn(`Square order total ${total} does not match charge ${expectedCents}; paying without it`);
      await cancelSquareOrder(order.id, order.version, opts.locationId);
      return null;
    }
    return { id: order.id, version: order.version };
  } catch (err) {
    console.warn('Square order failed:', err.message);
    return null;
  }
}

/** Cancels an unpaid order (e.g. the card was declined). Never throws. */
export async function cancelSquareOrder(orderId, version, locationId) {
  if (!orderId) return;
  try {
    const { ok, data } = await square(`/orders/${orderId}`, {
      method: 'PUT',
      body: { idempotency_key: crypto.randomUUID(), order: { location_id: locationId, version, state: 'CANCELED' } },
    });
    if (!ok) console.warn('Square order not cancelled:', squareErr(data));
  } catch (err) {
    console.warn('Square order cancel failed:', err.message);
  }
}

/**
 * Admin "Check Square" (paintings.js GET ?action=square-check). Read-only:
 * nothing is created in Square.
 *   1. The location the site charges to exists, is active, and uses AUD.
 *   2. The site's key can search the Customer directory.
 *   3. Square accepts a sample itemised order (CalculateOrder works the
 *      totals out without saving anything), and its total equals what the
 *      site would charge. A difference, usually tax Square adds, is the
 *      main reason a real sale would fall back to "Custom amount".
 * Returns [{ check, ok, detail }].
 */
export async function runSquareCheck({ locationId, sampleItem }) {
  const results = [];
  const add = (check, ok, detail) => results.push({ check, ok, detail });

  try {
    const { ok, data } = await square(`/locations/${locationId}`, { method: 'GET' });
    const loc = data.location;
    if (!ok || !loc) add('Square location', false, `Square refused: ${squareErr(data)}`);
    else add('Square location', loc.status === 'ACTIVE' && loc.currency === 'AUD',
      `${loc.name || 'Location'}: ${loc.status}, ${loc.currency}, ${loc.country}`);
  } catch (err) { add('Square location', false, err.message); }

  try {
    const { ok, data } = await square('/customers/search', {
      body: { limit: 1, query: { filter: { email_address: { exact: 'square-check@airliebeachart.com' } } } },
    });
    add('Customer directory', ok, ok ? 'The site can look up customers.' : `Square refused: ${squareErr(data)}`);
  } catch (err) { add('Customer directory', false, err.message); }

  try {
    const postage = { name: 'Parcel Post', price: 11.7 };
    const expected = Math.round(sampleItem.price * 100) + Math.round(postage.price * 100);
    const { order } = buildOrderBody({
      orderNumber: makeOrderNumber(), locationId, currency: 'AUD',
      items: [sampleItem], postageLines: [postage],
      buyer: { firstName: 'Square', lastName: 'Check', email: 'square-check@airliebeachart.com', phone: '0400000000',
               address: '1 Test St', city: 'Airlie Beach', state: 'QLD', postcode: '4802', countryCode: 'AU' },
    });
    const { ok, data } = await square('/orders/calculate', { body: { order } });
    if (!ok) add('Itemised order', false, `Square refused the sample order: ${squareErr(data)}`);
    else {
      const total = data.order.total_money && data.order.total_money.amount;
      const tax = (data.order.total_tax_money && data.order.total_tax_money.amount) || 0;
      add('Itemised order', total === expected,
        total === expected
          ? `Sample order (${sampleItem.title} + Parcel Post) totals AUD $${(total / 100).toFixed(2)}, matching the charge.`
          : `Square's total AUD $${(total / 100).toFixed(2)} differs from the charge AUD $${(expected / 100).toFixed(2)}` +
            (tax ? ` (Square added $${(tax / 100).toFixed(2)} tax)` : '') + '. Sales would show as "Custom amount".');
    }
  } catch (err) { add('Itemised order', false, err.message); }

  return results;
}
