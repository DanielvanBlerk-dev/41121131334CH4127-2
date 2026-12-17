'use strict';

/* ─── BROWSER COMPATIBILITY BANNER ───────────────────────────────────────────
 *
 * Shows when the gallery fails to load — catches any browser that blocks
 * the fetch() call (e.g. some in-app browsers).
 * Only triggers if artworks is empty after the API call completes.
 */

function showIABBanner() {
  if (document.getElementById('iab-banner')) return;

  var ua         = navigator.userAgent || '';
  var isAndroid  = /android/i.test(ua);
  var currentUrl = window.location.href;

  var banner = document.createElement('div');
  banner.id        = 'iab-banner';
  banner.className = 'iab-banner';
  banner.setAttribute('role', 'alert');

  var message = document.createElement('p');
  message.className   = 'iab-banner-msg';
  message.textContent = 'Paintings are not displaying in this browser. For the full experience, please open this page in Chrome or Safari.';

  var btnRow = document.createElement('div');
  btnRow.className = 'iab-banner-btns';

  if (isAndroid) {
    var intentUrl = 'intent://' + currentUrl.replace(/^https?:\/\//, '') + '#Intent;scheme=https;package=com.android.chrome;end';
    var openBtn   = document.createElement('a');
    openBtn.className   = 'iab-banner-btn iab-banner-btn-primary';
    openBtn.textContent = 'Open in Chrome';
    openBtn.href        = intentUrl;
    btnRow.appendChild(openBtn);
  } else {
    var copyBtn = document.createElement('button');
    copyBtn.className   = 'iab-banner-btn iab-banner-btn-primary';
    copyBtn.textContent = 'Copy link — open in Safari';
    copyBtn.addEventListener('click', function() {
      try {
        navigator.clipboard.writeText(currentUrl).then(function() {
          copyBtn.textContent = 'Copied! Now paste in Safari';
        });
      } catch (e) {
        copyBtn.textContent = currentUrl;
      }
    });
    btnRow.appendChild(copyBtn);
  }

  var dismissBtn = document.createElement('button');
  dismissBtn.className   = 'iab-banner-btn iab-banner-btn-dismiss';
  dismissBtn.textContent = 'Dismiss';
  dismissBtn.addEventListener('click', function() { banner.style.display = 'none'; });
  btnRow.appendChild(dismissBtn);

  banner.appendChild(message);
  banner.appendChild(btnRow);

  var body = document.body || document.documentElement;
  body.insertBefore(banner, body.firstChild);
}

// Banner only shows when gallery actually fails to load.
// showIABBanner() is called from loadArtworks() if artworks is empty.

/* ─── SESSION ─────────────────────────────────────────────────────────────── */
const SESSION_KEY = 'atelier_admin_token';

function getToken()   { try { return sessionStorage.getItem(SESSION_KEY); } catch { return null; } }
function setToken(t)  { try { sessionStorage.setItem(SESSION_KEY, t); }    catch {} }
function clearToken() { try { sessionStorage.removeItem(SESSION_KEY); }    catch {} }
function isLoggedIn() { return !!getToken(); }

/* ─── STATE ───────────────────────────────────────────────────────────────── */
let artworks        = [];
let cart            = [];
let isAdmin         = false;
let pendingDeleteId = null;
let newImgDataArray = [];
let squareCard      = null;
let squarePayments  = null;
let selectedPostage = null;        // AusPost quote — { name, price, quoteId } | null
let selectedGelatoPostage = null;  // Gelato print-shipping quote — { name, price, quoteId } | null
let artistPhoto     = null;
// Active site-wide free-shipping offer from /api/get-artworks (null if none).
let freeShippingRule = null;

// Grouped-listing (Gelato size variants) state — maps printGroupId -> the
// artwork id of whichever size pill is currently "active" for that card.
let activeVariantByGroup = {};

/* ─── TASK 4 STATE — admin editing, reordering, collections ───────────────── */
let editingId        = null;   // artwork id currently being edited in the add/edit panel, or null when adding
let newCollections    = [];    // working list of collection-name chips for the add/edit panel
let existingImages    = [];    // (edit mode) image URLs currently on the record, minus any removed this session
let removedImageUrls  = [];    // (edit mode) URLs staged for removal, sent as removeImageUrls on save
let pendingGelatoPreviewUrl = null; // staged Gelato product preview image — set by clicking an "Import from
                                     // Gelato" result, sent as gelatoPreviewUrl on save so the server can
                                     // download it and use it as this listing's own photo (see paintings.js)

// Public gallery collection filter — null means "All".
let activeCollectionFilter = null;

// Lightbox state
let lightboxImages = [];
let lightboxIndex  = 0;
let lightboxTitle  = '';

/* ─── HELPER ──────────────────────────────────────────────────────────────── */
function el(id) {
  const element = document.getElementById(id);
  if (!element) console.warn('Element not found:', id);
  return element;
}

/**
 * Formats a byte count as a short human-readable string (e.g. "1.1 MB",
 * "340 KB"). Used to show admins the before/after effect of upload-time
 * image compression — see _imageCompress.js and the Image Settings panel.
 */
function formatBytes(bytes) {
  if (!Number.isFinite(bytes)) return '';
  if (bytes < 1024) return bytes + ' B';
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB';
  return (bytes / (1024 * 1024)).toFixed(1) + ' MB';
}

/**
 * Approximate USD conversion shown beside AUD prices. USD_PER_AUD is a fixed
 * display-only rate (about 0.70 as of early Oct 2026) — customers are still
 * charged in AUD; update this one number whenever the rate drifts noticeably.
 */
const USD_PER_AUD = 0.695;

function usdApprox(aud) {
  const n = Number(aud);
  if (!Number.isFinite(n)) return '';
  return '\u2248 US$' + Math.round(n * USD_PER_AUD).toLocaleString();
}

/** A small "≈ US$123" span to sit beside an AUD price. */
function usdSpan(aud) {
  const span = document.createElement('span');
  span.className = 'price-usd';
  span.textContent = usdApprox(aud);
  return span;
}

/* ─── EVENT TRACKING ──────────────────────────────────────────────────────── */
/**
 * Fire-and-forget funnel counter (see api/track.js). Skipped entirely for a
 * signed-in admin so Michael's own clicking doesn't inflate the totals, and
 * wrapped so a tracking failure can never affect the shop.
 * Events: listing_click, size_select, add_to_cart, shipping_calc, checkout_start
 * ('purchase_confirmed' is recorded server-side in create-payment.js).
 */
/* Funnel events go to the shared tracker in nav.js (window.abartTrack),
   which batches them with the visitor's anonymous id and traffic source.
   idOrIds: the listing id, or a list of ids (a cart, or a multi-size card). */
function trackEvent(event, idOrIds) {
  try {
    if (isAdmin) return;
    if (typeof window.abartTrack === 'function') window.abartTrack(event, idOrIds);
  } catch { /* never let tracking break the page */ }
}

/* A listing counts as seen once per visit, when at least half its card has
   been on screen for a second. A multi-size card counts for every size. */
const LISTING_SEEN_KEY = 'abart_seen';
let listingSeenObserver = null;
const listingSeenTimers = new WeakMap();
function seenCards() { try { return new Set(JSON.parse(sessionStorage.getItem(LISTING_SEEN_KEY) || '[]')); } catch { return new Set(); } }
function observeListingViews() {
  if (isAdmin || !('IntersectionObserver' in window)) return;
  if (!listingSeenObserver) {
    listingSeenObserver = new IntersectionObserver(entries => {
      entries.forEach(entry => {
        const card = entry.target;
        if (entry.isIntersecting) {
          if (listingSeenTimers.has(card)) return;
          listingSeenTimers.set(card, setTimeout(() => {
            listingSeenTimers.delete(card);
            listingSeenObserver.unobserve(card);
            const seen = seenCards();
            if (seen.has(card.id)) return;
            seen.add(card.id);
            try { sessionStorage.setItem(LISTING_SEEN_KEY, JSON.stringify([...seen])); } catch {}
            const ids = (card.dataset.ids || '').split(',').map(Number).filter(Number.isFinite);
            if (ids.length) trackEvent('listing_view', ids);
          }, 1000));
        } else if (listingSeenTimers.has(card)) {
          clearTimeout(listingSeenTimers.get(card)); listingSeenTimers.delete(card);
        }
      });
    }, { threshold: 0.5 });
  }
  const seen = seenCards();
  document.querySelectorAll('#gallery-grid .artwork-card').forEach(card => {
    if (!seen.has(card.id)) listingSeenObserver.observe(card);
  });
}

/* ─── API HELPERS ─────────────────────────────────────────────────────────── */
async function apiFetch(path, options = {}) {
  const token = getToken();
  const headers = {
    'Content-Type':     'application/json',
    'X-Requested-With': 'XMLHttpRequest',
    ...(options.headers || {}),
  };
  if (token) headers['Authorization'] = 'Bearer ' + token;

  const res = await fetch(path, { ...options, headers });
  if (!res.ok) {
    let errMsg = res.statusText || 'Request failed';
    try {
      const err = await res.json();
      errMsg = err.error || err.message || errMsg;
    } catch {
      if (res.status === 413) {
        errMsg = 'This image is too large (over 4MB). Please resize it and try again.';
      }
    }
    throw Object.assign(new Error(errMsg), { status: res.status });
  }
  return res.json();
}

/* ─── LIMITED-TIME OFFER LABELS ───────────────────────────────────────────── */
/**
 * True while an offer's end date (YYYY-MM-DD) hasn't passed. The date runs to
 * the end of that day in Queensland (UTC+10, no daylight saving), wherever
 * the visitor is.
 */
function offerIsLive(ends) {
  if (!ends) return false;
  const endsAt = Date.parse(ends + 'T23:59:59.999+10:00');
  return Number.isFinite(endsAt) && Date.now() <= endsAt;
}

/**
 * The label to show on a card. Prefers the selected size's own offer, then
 * any other size in the group, so a print run deadline only needs entering
 * on one size of a grouped listing.
 */
function liveOfferLabel(art, group) {
  const match = [art, ...group].find(a => a.offerLabel && offerIsLive(a.offerEnds));
  return match ? match.offerLabel : null;
}

/* ─── GALLERY ─────────────────────────────────────────────────────────────── */
async function loadArtworks() {
  try {
    const data  = await apiFetch('/api/get-artworks');
    artworks    = Array.isArray(data.artworks) ? data.artworks : [];
    artistPhoto = data.artistPhoto || null;
    freeShippingRule = data.freeShippingRule || null;
    renderArtistPhoto();
    // Site banner (nav.js). Never allowed to affect the gallery.
    try { if (typeof renderSiteBanner === 'function') renderSiteBanner(data.banner || null); }
    catch (err) { console.warn('Banner render failed:', err); }
  } catch (e) {
    console.error('Failed to load artworks:', e);
    if (artworks.length === 0) artworks = [];
    artistPhoto = artistPhoto || null;
  }

  // Gallery-failure detection — show banner if nothing loaded
  if (artworks.length === 0) {
    showIABBanner();
  }
}

/* ─── ARTIST PHOTO ────────────────────────────────────────────────────────── */
function renderArtistPhoto() {
  try {
    const wrap     = el('about-photo');
    const label    = el('about-photo-label');
    if (!wrap) return;
    const existing = wrap.querySelector('img');
    if (existing) existing.remove();

    if (artistPhoto) {
      const img = document.createElement('img');
      img.src = artistPhoto;
      img.alt = 'Michael van Blerk — artist';
      wrap.appendChild(img);
      if (label) label.style.display = 'none';
    } else {
      if (label) label.style.display = '';
    }
  } catch (e) {
    console.error('renderArtistPhoto failed:', e);
  }
}

async function handleArtistPhotoUpload(e) {
  const file = e.target.files[0];
  if (!file) return;
  const btn = el('artist-photo-upload-btn');
  btn.textContent = 'Uploading…'; btn.disabled = true;
  const reader = new FileReader();
  reader.onload = async ev => {
    try {
      const data = await apiFetch('/api/update-artist-photo', {
        method: 'POST',
        body:   JSON.stringify({ imgData: ev.target.result }),
      });
      artistPhoto = data.imgUrl || ev.target.result;
      renderArtistPhoto();
      const noteEl = el('artist-photo-compression-note');
      if (typeof data.originalBytes === 'number' && typeof data.finalBytes === 'number' && data.originalBytes > 0) {
        const pct = Math.round((1 - data.finalBytes / data.originalBytes) * 100);
        noteEl.textContent = formatBytes(data.originalBytes) + ' → ' + formatBytes(data.finalBytes) +
          (pct > 0 ? ' (' + pct + '% smaller)' : '');
      } else if (noteEl) {
        noteEl.textContent = '';
      }
    } catch (err) {
      alert('Failed to upload photo. Please try again.');
      console.error(err);
    } finally {
      btn.textContent = 'Change photo'; btn.disabled = false;
      el('artist-photo-file').value = '';
    }
  };
  reader.readAsDataURL(file);
}

async function removeArtistPhoto() {
  if (!confirm('Remove the artist photo?')) return;
  try {
    await apiFetch('/api/update-artist-photo', { method: 'DELETE', body: JSON.stringify({}) });
    artistPhoto = null;
    renderArtistPhoto();
  } catch (err) {
    alert('Failed to remove photo. Please try again.');
    console.error(err);
  }
}

/* ─── GALLERY GROUPING (Gelato size variants) ─────────────────────────────── */

/**
 * Groups the artworks array by printGroupId. Items sharing a non-null
 * printGroupId are combined into one entry (an array of variant records,
 * ordered as they appear in `artworks`); every other item (printGroupId
 * null/absent) is emitted as its own single-item group, so the gallery
 * renderer only ever deals with one shape. Fully backwards compatible —
 * records without printGroupId render exactly as they always have.
 */
function groupArtworksByPrintGroup(items) {
  const groups = [];
  const byGroupId = {};
  items.forEach(art => {
    if (art && art.printGroupId) {
      let group = byGroupId[art.printGroupId];
      if (!group) { group = []; byGroupId[art.printGroupId] = group; groups.push(group); }
      group.push(art);
    } else if (art) {
      groups.push([art]);
    }
  });
  return groups;
}

/**
 * Returns the "active" artwork record for a group of size variants — the
 * one whose size pill is currently selected (tracked in
 * activeVariantByGroup, keyed by printGroupId). Falls back to the first
 * variant in the group if nothing has been chosen yet.
 */
function getActiveVariant(group) {
  if (group.length === 1) return group[0];
  const groupId  = group[0].printGroupId;
  const activeId = activeVariantByGroup[groupId];
  return group.find(a => a.id === activeId) || group[0];
}

/* ─── GALLERY CARDS ───────────────────────────────────────────────────────── */

/**
 * Builds a single gallery card for a group of one or more artwork
 * records (a group of >1 is a Gelato print offered in multiple sizes,
 * sharing one printGroupId — see groupArtworksByPrintGroup above).
 * The card's own DOM node is built once here; renderCardContent() (below)
 * fills in the content and is re-callable so a size-pill click can update
 * the card in place without re-rendering the whole gallery.
 */
function buildCard(group) {
  try {
    const first = group[0];
    const card = document.createElement('div');
    card.className = 'artwork-card';
    card.id = 'card-' + (first.printGroupId ? 'group-' + first.printGroupId : first.id);

    // data-ids lists every artwork id represented by this card (more
    // than one only for a grouped Gelato listing) — read back by
    // persistGalleryOrder() so a drag reorders a whole group together.
    card.dataset.ids = group.map(a => a.id).join(',');

    // Drag-and-drop reordering — admin only. Wired once here (not in
    // renderCardContent, which can re-run on a size-pill click) so a
    // card never accumulates duplicate listeners across re-renders.
    if (isAdmin) {
      card.draggable = true;
      card.addEventListener('dragstart', () => { card.classList.add('dragging'); });
      card.addEventListener('dragend', async () => {
        card.classList.remove('dragging');
        const gridEl = card.parentElement;
        if (gridEl) await persistGalleryOrder(gridEl);
      });
    }

    renderCardContent(card, group);
    return card;
  } catch (e) {
    console.error('buildCard failed for artwork group:', group && group[0] && group[0].id, e);
    return null;
  }
}

/**
 * Fills (or refills) a card's content from the group's currently active
 * variant. Called once when the card is first built, and again — on just
 * that card, not the whole gallery — whenever a size pill is clicked.
 *
 * Oversized paintings:
 *   - Show a gold "Contact Artist" link instead of the add-to-cart button
 *   - Cannot be added to the cart
 *   - CAN still be marked sold by the admin (e.g. once a freight sale is
 *     arranged manually) — the sold overlay and admin toggle behave the
 *     same as standard paintings.
 */
function renderCardContent(card, group) {
  const art = getActiveVariant(group);
  card.innerHTML = '';

  const imgWrap = document.createElement('div');
  imgWrap.className = 'artwork-img';

  // Prefer the small gallery-grid thumbnail over the full-size image —
  // the grid renders every card at a few hundred pixels wide, so serving
  // the full lightbox-sized image here was the actual driver of Vercel
  // Blob "Data Transfer" on a normal page view (see _imageCompress.js).
  // Falls back to the full image for a photo that has no thumbnail yet
  // (pre-existing, not yet backfilled — see the Image Settings panel's
  // "Regenerate thumbnails" button). openLightbox() below deliberately
  // reads art.images directly, never thumbnails, so the lightbox always
  // shows full resolution regardless of what the grid displays.
  const heroUrl = (art.thumbnails && art.thumbnails[0])
    ? art.thumbnails[0]
    : (art.images && art.images.length > 0 ? art.images[0] : null);
  if (heroUrl) {
    const img = document.createElement('img');
    img.src = heroUrl; img.alt = art.title || '';
    img.loading = 'lazy';
    img.onerror = () => { img.style.display = 'none'; };
    imgWrap.appendChild(img);
  } else if (art.svg) {
    imgWrap.innerHTML = art.svg;
  }

  if (heroUrl) imgWrap.addEventListener('click', () => { trackEvent('listing_click', art.id); openLightbox(art); });

  if (art.images && art.images.length > 1) {
    const badge = document.createElement('span');
    badge.className   = 'artwork-img-count';
    badge.textContent = art.images.length + ' photos';
    imgWrap.appendChild(badge);
  }

  // Sold overlay — applies to all paintings, including oversized/freight ones
  if (art.sold) {
    const overlay = document.createElement('div');
    overlay.className = 'sold-overlay'; overlay.textContent = 'Sold';
    imgWrap.appendChild(overlay);
  }

  const labelRow = document.createElement('div'); labelRow.className = 'artwork-label';
  const titleEl  = document.createElement('span'); titleEl.className  = 'artwork-title'; titleEl.textContent = art.title || 'Untitled';
  const priceEl  = document.createElement('span'); priceEl.className  = 'artwork-price'; priceEl.textContent = 'AUD $' + (art.price || 0).toLocaleString(); priceEl.appendChild(usdSpan(art.price || 0));
  labelRow.appendChild(titleEl); labelRow.appendChild(priceEl);

  const mediumEl = document.createElement('div'); mediumEl.className = 'artwork-medium'; mediumEl.textContent = art.medium || '';

  card.appendChild(imgWrap); card.appendChild(labelRow); card.appendChild(mediumEl);

  const offerLabel = liveOfferLabel(art, group);
  if (offerLabel) {
    const offerEl = document.createElement('div');
    offerEl.className = 'artwork-offer';
    offerEl.textContent = offerLabel;
    card.appendChild(offerEl);
  }

  if (shipsFree(art) && !art.sold) {
    const freeEl = document.createElement('div');
    freeEl.className = 'artwork-offer';
    freeEl.textContent = 'Free shipping';
    card.appendChild(freeEl);
  }

  // Remaining-stock note — Original Print listings only, and only while
  // still available (once sold out the "Sold" overlay/button already say
  // enough, per art.sold — driven by stockSold/stockLimit server-side).
  if (art.source === 'original-print' && !art.sold && typeof art.stockLimit === 'number') {
    const remaining = Math.max(0, art.stockLimit - (art.stockSold || 0));
    const stockEl = document.createElement('div');
    stockEl.className = 'artwork-stock';
    stockEl.textContent = remaining + ' of ' + art.stockLimit + ' remaining';
    card.appendChild(stockEl);
  }

  // ── Size picker — only for grouped (multi-variant) Gelato listings ─────
  if (group.length > 1) {
    const picker = document.createElement('div');
    picker.className = 'size-picker';
    group.forEach(variant => {
      const pill = document.createElement('button');
      pill.type = 'button';
      pill.className = 'size-pill' + (variant.id === art.id ? ' active' : '');
      pill.textContent = variant.variantLabel || 'Option';
      pill.addEventListener('click', () => {
        trackEvent('size_select', variant.id);
        activeVariantByGroup[variant.printGroupId] = variant.id;
        renderCardContent(card, group);
      });
      picker.appendChild(pill);
    });
    card.appendChild(picker);
  }

  // ── Action button — differs for oversized vs standard ────────────────
  let actionEl;
  if (art.oversized) {
    if (art.sold) {
      // Sold oversized painting — show a disabled state, no link to contact
      actionEl = document.createElement('button');
      actionEl.className   = 'contact-artist-btn';
      actionEl.disabled    = true;
      actionEl.textContent = 'Sold';
    } else {
      actionEl = document.createElement('a');
      actionEl.className   = 'contact-artist-btn';
      actionEl.href        = '#contact';
      actionEl.textContent = 'Contact Artist — freight quote required';
      actionEl.addEventListener('click', () => {
        setEnquiryType('shipping');
        el('contact-painting').value = art.title || '';
      });
    }
  } else {
    // Standard flow — used for both original paintings and Gelato prints.
    // "Add to selection" on a grouped card adds whichever variant is
    // currently active; from here on the cart treats it as an ordinary
    // single artwork (Decision 2, Part 5.1) — no size-aware cart logic.
    actionEl = document.createElement('button');
    actionEl.className   = 'add-btn' + (inCart(art.id) ? ' added' : '');
    actionEl.disabled    = art.sold || inCart(art.id);
    actionEl.textContent = art.sold ? 'Sold' : inCart(art.id) ? 'In your selection' : '+ Add to selection';
    actionEl.addEventListener('click', () => addToCart(art.id));
  }

  // ── Admin controls ───────────────────────────────────────────────────
  const adminCtrl = document.createElement('div');
  adminCtrl.className = 'admin-controls' + (isAdmin ? ' visible' : '');

  const soldBtn = document.createElement('button');
  soldBtn.className = 'admin-ctrl-btn sold-toggle';
  soldBtn.textContent = art.sold ? 'Mark available' : 'Mark sold';
  // Sold toggle is always enabled — oversized paintings can be marked
  // sold by the admin once a freight sale is arranged manually, and
  // Gelato prints can be manually discontinued the same way (Decision 4,
  // Part 5.1) even though a purchase never auto-marks them sold.
  soldBtn.addEventListener('click', () => toggleSold(art.id));

  const editBtn = document.createElement('button');
  editBtn.className = 'admin-ctrl-btn edit-btn'; editBtn.textContent = 'Edit';
  // Edits whichever variant is currently active on this card — for a
  // grouped listing, click that size's pill first to edit a different one.
  editBtn.addEventListener('click', () => openEditPanel(art));

  const delBtn = document.createElement('button');
  delBtn.className = 'admin-ctrl-btn del'; delBtn.textContent = 'Delete';
  delBtn.addEventListener('click', () => confirmDelete(art.id, art.title));

  adminCtrl.appendChild(editBtn); adminCtrl.appendChild(soldBtn); adminCtrl.appendChild(delBtn);

  card.appendChild(actionEl); card.appendChild(adminCtrl);
}

function populateGrid(gridEl, groups) {
  if (!gridEl) return;
  gridEl.innerHTML = '';
  if (!groups || groups.length === 0) {
    const empty = document.createElement('p');
    empty.className = 'gallery-empty'; empty.textContent = 'No works in this collection yet.';
    gridEl.appendChild(empty); return;
  }
  const frag = document.createDocumentFragment();
  let built = 0;
  groups.forEach(group => {
    const card = buildCard(group);
    if (card) { frag.appendChild(card); built++; }
  });
  if (built === 0) {
    const empty = document.createElement('p');
    empty.className = 'gallery-empty'; empty.textContent = 'No works in this collection yet.';
    gridEl.appendChild(empty);
  } else {
    gridEl.appendChild(frag);
  }
}

/**
 * Sorts a category's artworks by their `order` field ascending, falling
 * back to `id` (a creation timestamp) for any record that predates the
 * order field — which sorts it exactly where it already renders today,
 * so no migration is needed for existing listings. Group position for a
 * multi-variant Gelato card is decided by whichever of its variants sorts
 * earliest, since grouping (below) runs over this already-sorted array.
 */
function sortByOrder(items) {
  // Tie-break (equal order values, e.g. legacy per-category indexes before the
  // first reorder in the unified gallery): seascapes first, then by id.
  return [...items].sort((a, b) =>
    ((a.order ?? a.id ?? 0) - (b.order ?? b.id ?? 0)) ||
    ((a.category === 'figurative') - (b.category === 'figurative')) ||
    ((a.id ?? 0) - (b.id ?? 0)));
}

/**
 * Applies the active collection filter (if any) for one category. A
 * grouped card is kept if ANY of its variants carry the active
 * collection, so filtering happens on the flat item list before grouping.
 */
function filterByActiveCollection(items) {
  const active = activeCollectionFilter;
  if (!active) return items;
  return items.filter(a => Array.isArray(a.collections) && a.collections.includes(active));
}

/**
 * Renders the "All" + one-pill-per-collection filter bar above a
 * category's gallery grid, computed from whatever collection names
 * actually appear among that category's CURRENT listings (not filtered —
 * the bar itself always shows every available option). Hides the whole
 * bar when no listing in the category has a collection assigned.
 */
function renderCollectionsFilterBar(items) {
  const barEl = el('collections-filter');
  if (!barEl) return;

  const names = new Set();
  items.forEach(a => (a.collections || []).forEach(c => names.add(c)));

  if (names.size === 0) {
    barEl.classList.add('hidden');
    barEl.innerHTML = '';
    activeCollectionFilter = null;
    return;
  }

  // If the previously active filter no longer exists (e.g. the last painting
  // carrying it was edited/deleted), fall back to "All".
  if (activeCollectionFilter && !names.has(activeCollectionFilter)) {
    activeCollectionFilter = null;
  }

  barEl.classList.remove('hidden');
  barEl.innerHTML = '';

  const active = activeCollectionFilter;
  const makePill = (label, value) => {
    const pill = document.createElement('button');
    pill.type = 'button';
    pill.className = 'collection-pill' + (active === value ? ' active' : '');
    pill.textContent = label;
    pill.addEventListener('click', () => {
      activeCollectionFilter = value;
      renderGallery();
    });
    return pill;
  };

  barEl.appendChild(makePill('All', null));
  Array.from(names).sort((a, b) => a.localeCompare(b)).forEach(name => barEl.appendChild(makePill(name, name)));
}

function renderGallery() {
  try {
    const all   = artworks.filter(Boolean);
    renderCollectionsFilterBar(all);
    const shown = sortByOrder(filterByActiveCollection(all));
    populateGrid(el('gallery-grid'), groupArtworksByPrintGroup(shown));
    observeListingViews();
  } catch (e) {
    console.error('renderGallery failed:', e);
  }
}

function inCart(id) { return cart.some(i => i.id === id); }

/**
 * Inspects the cart and returns which fulfilment domains it contains —
 * 'auspost' for standard/oversized-original items shipped by Michael,
 * 'gelato' for Gelato print-on-demand items. Used to decide which of the
 * two postage UI blocks to show, and to validate that a postage
 * selection exists for each domain before allowing payment.
 */
function getCartSources() {
  const sources = new Set();
  cart.forEach(a => { if (a && !shipsFreeInCart(a)) sources.add(a.source === 'gelato' ? 'gelato' : 'auspost'); });
  return sources;
}

/**
 * True for a listing Michael marked "Free shipping". Mirrors the server
 * rule in create-payment.js: it needs no postage quote to any destination,
 * so getCartSources() leaves it out and checkout never asks to quote it.
 */
function shipsFree(a) {
  return !!a && a.freeShipping === true && a.source !== 'gelato' && !a.oversized;
}

/* ── Site-wide free-shipping offer (admin setting, api/_freeShipping.js) ──
   Mirrors ruleIsActive() / ruleQualifies() there. The server makes the
   final call at payment; this only decides what the cart and checkout show. */
function offerIsActive(rule) {
  if (!rule) return false;
  const now = Date.now();
  if (rule.startDate && now < Date.parse(rule.startDate + 'T00:00:00+10:00')) return false;
  if (rule.endDate && now > Date.parse(rule.endDate + 'T23:59:59.999+10:00')) return false;
  return true;
}

/** How far the cart is from the offer: { qualifies, moreTotal, moreItems }. */
function offerProgress() {
  const rule = freeShippingRule;
  if (!offerIsActive(rule)) return null;
  const subtotal  = cart.reduce((s, a) => s + a.price, 0);
  const itemCount = new Set(cart.map(a => a.id)).size;
  const hasTotal = typeof rule.minTotal === 'number', hasItems = typeof rule.minItems === 'number';
  const qualifies = (!hasTotal && !hasItems) ||
    (hasTotal && subtotal >= rule.minTotal) || (hasItems && itemCount >= rule.minItems);
  return {
    qualifies,
    moreTotal: hasTotal ? Math.max(0, rule.minTotal - subtotal) : null,
    moreItems: hasItems ? Math.max(0, rule.minItems - itemCount) : null,
  };
}

/** True when this order's destination and contents earn the offer. */
function offerAppliesToCart(countryCode) {
  const p = offerProgress();
  if (!p || !p.qualifies) return false;
  return freeShippingRule.scope === 'worldwide' || countryCode === 'AU';
}

/** Whether an item in the cart ships free: its own tick box, or the offer. */
function shipsFreeInCart(a) {
  if (!a || a.source === 'gelato' || a.oversized) return false;
  return a.freeShipping === true || offerAppliesToCart(getSelectedCountry().code);
}

/** The cart's progress line, e.g. "Add AUD $40 more for free shipping". */
function renderCartOfferLine() {
  const line = el('cart-free-shipping');
  if (!line) return;
  const p = offerProgress();
  // Hide when there's no offer, or the cart only holds items the offer never
  // covers (Gelato prints), so the line can't promise something untrue.
  const covered = a => a.source !== 'gelato' && !a.oversized;
  if (!p || (cart.length > 0 && !cart.some(covered))) { line.classList.add('hidden'); return; }
  const where = freeShippingRule.scope === 'worldwide' ? '' : ' within Australia';
  let text;
  if (p.qualifies) {
    text = cart.length > 0 ? 'Your order ships free' + where + '.' : 'Free shipping on every order' + where + '.';
  } else {
    const parts = [];
    if (p.moreTotal !== null) parts.push('AUD $' + (p.moreTotal % 1 ? p.moreTotal.toFixed(2) : p.moreTotal.toLocaleString()) + ' more');
    if (p.moreItems !== null) parts.push(p.moreItems + ' more item' + (p.moreItems === 1 ? '' : 's'));
    text = 'Add ' + parts.join(' or ') + ' for free shipping' + where + '.';
  }
  line.textContent = text;
  line.classList.toggle('qualified', p.qualifies && cart.length > 0);
  line.classList.remove('hidden');
}

/* ─── DRAG-AND-DROP REORDERING (admin only) ───────────────────────────────── */

/**
 * Finds which card in a grid the dragged card should be placed next to,
 * given the pointer's current position — by nearest card center, since
 * the gallery is a wrapping 2D grid rather than a single column (the
 * usual "closest by Y" drag-reorder trick only works for 1D lists).
 * Returns { element, after } — after=true means insert following that
 * card, after=false means insert before it.
 */
function getDragAfterElement(container, x, y) {
  const cards = [...container.querySelectorAll('.artwork-card:not(.dragging)')];
  let closest = { distance: Infinity, element: null, after: false };
  cards.forEach(card => {
    const box = card.getBoundingClientRect();
    const cx  = box.left + box.width / 2;
    const cy  = box.top  + box.height / 2;
    const dist = Math.hypot(x - cx, y - cy);
    if (dist < closest.distance) closest = { distance: dist, element: card, after: x > cx };
  });
  return closest;
}

/**
 * Live-reorders the DOM while a card is being dragged across the grid —
 * called from the grid's own dragover listener (wired once at boot, see
 * the DOMContentLoaded handler below). The actual save to the server
 * happens once, on that card's dragend (see buildCard).
 */
function handleGalleryDragOver(e, gridEl) {
  const dragging = gridEl.querySelector('.artwork-card.dragging');
  if (!dragging) return;
  e.preventDefault();
  const { element: target, after } = getDragAfterElement(gridEl, e.clientX, e.clientY);
  if (!target || target === dragging) return;
  if (after) target.after(dragging); else target.before(dragging);
}

/**
 * Reads the grid's current DOM order and saves it via
 * PATCH /api/paintings { action: 'reorder' }. Each card can represent a
 * group of Gelato size variants (see buildCard's data-ids attribute) —
 * every id in a group is sent in sequence at that card's position, so
 * the whole group moves together and keeps sorting as one unit.
 */
async function persistGalleryOrder(gridEl) {
  const ids = [];
  gridEl.querySelectorAll('.artwork-card').forEach(card => {
    (card.dataset.ids || '').split(',').filter(Boolean).forEach(idStr => ids.push(Number(idStr)));
  });
  if (ids.length === 0) return;
  try {
    await apiFetch('/api/paintings', { method: 'PATCH', body: JSON.stringify({ action: 'reorder', order: ids }) });
    await loadArtworks();
    renderGallery();
  } catch (e) {
    console.error('Reorder failed:', e);
    alert('Could not save the new order. Please try again.');
    await loadArtworks();
    renderGallery(); // revert the DOM to whatever the server actually has
  }
}

/* ─── LIGHTBOX ────────────────────────────────────────────────────────────── */
function openLightbox(art, startIdx = 0) {
  try {
    if (!art.images || art.images.length === 0) return;
    lightboxImages = art.images;
    lightboxIndex  = startIdx;
    lightboxTitle  = art.title;

    const dotsEl = el('lightbox-dots');
    dotsEl.innerHTML = '';
    art.images.forEach((_, i) => {
      const dot = document.createElement('button');
      dot.className = 'lightbox-dot' + (i === startIdx ? ' active' : '');
      dot.setAttribute('aria-label', 'Image ' + (i + 1));
      dot.addEventListener('click', () => showLightboxImage(i));
      dotsEl.appendChild(dot);
    });

    const hasMult = art.images.length > 1;
    el('lightbox-prev').classList.toggle('hidden', !hasMult);
    el('lightbox-next').classList.toggle('hidden', !hasMult);
    el('lightbox-title').textContent = art.title;
    el('lightbox-img').src = art.images[startIdx];
    el('lightbox-img').alt = art.title;
    updateLightboxCounter();
    updateLightboxNavButtons();
    el('lightbox-overlay').classList.add('open');
    document.body.style.overflow = 'hidden';
  } catch (e) {
    console.error('openLightbox failed:', e);
  }
}

function closeLightbox() {
  try {
    el('lightbox-overlay').classList.remove('open');
    document.body.style.overflow = '';
    setTimeout(() => {
      const img = el('lightbox-img');
      if (img) img.src = '';
      lightboxImages = [];
    }, 250);
  } catch (e) { console.error('closeLightbox failed:', e); }
}

function showLightboxImage(idx) {
  if (idx < 0 || idx >= lightboxImages.length) return;
  lightboxIndex = idx;
  const imgEl = el('lightbox-img');
  imgEl.classList.add('fading');
  setTimeout(() => {
    imgEl.src = lightboxImages[idx];
    imgEl.alt = lightboxTitle + ' — image ' + (idx + 1);
    imgEl.classList.remove('fading');
  }, 180);
  updateLightboxCounter();
  updateLightboxDots();
  updateLightboxNavButtons();
}

function lightboxNext() { if (lightboxIndex < lightboxImages.length - 1) showLightboxImage(lightboxIndex + 1); }
function lightboxPrev() { if (lightboxIndex > 0) showLightboxImage(lightboxIndex - 1); }

function updateLightboxCounter() {
  const total = lightboxImages.length;
  el('lightbox-counter').textContent = total > 1 ? (lightboxIndex + 1) + ' of ' + total : '';
}
function updateLightboxDots() {
  el('lightbox-dots').querySelectorAll('.lightbox-dot')
    .forEach((dot, i) => dot.classList.toggle('active', i === lightboxIndex));
}
function updateLightboxNavButtons() {
  el('lightbox-prev').disabled = lightboxIndex === 0;
  el('lightbox-next').disabled = lightboxIndex === lightboxImages.length - 1;
}

/* ─── ADMIN AUTH ──────────────────────────────────────────────────────────── */
function openLogin() {
  el('admin-pw').value = ''; el('login-error').textContent = '';
  el('login-overlay').classList.add('open');
  setTimeout(() => el('admin-pw').focus(), 200);
}
function closeLogin() {
  el('login-overlay').classList.remove('open');
  el('admin-pw').type = 'password'; el('pw-toggle-btn').textContent = 'Show';
}

async function attemptLogin() {
  const pw = el('admin-pw').value; const btnEl = el('login-btn');
  if (!pw) { el('login-error').textContent = 'Please enter your password.'; return; }
  btnEl.disabled = true; btnEl.textContent = 'Signing in…';
  try {
    const data = await apiFetch('/api/login', { method: 'POST', body: JSON.stringify({ password: pw }) });
    setToken(data.token); isAdmin = true; closeLogin(); activateAdminMode();
  } catch (e) {
    const msg =
      e.status === 401 ? 'Incorrect password.' :
      e.status === 403 ? 'Login blocked. Ensure ALLOWED_ORIGIN is set in Vercel.' :
      e.status === 429 ? (e.message || 'Too many attempts. Please wait before trying again.') :
      'Login failed. Please try again.';
    el('login-error').textContent = msg;
    el('admin-pw').value = '';
    setTimeout(() => el('admin-pw').focus(), 50);
  } finally { btnEl.disabled = false; btnEl.textContent = 'Sign in'; }
}

async function adminLogout() {
  try { await apiFetch('/api/logout', { method: 'POST', body: JSON.stringify({}) }); }
  catch (e) { console.error('Server logout failed:', e); }
  clearToken(); isAdmin = false;
  el('admin-bar').classList.remove('visible');
  el('admin-nav-link').classList.remove('active');
  el('about-photo-admin').classList.remove('visible');
  el('orders-panel').classList.remove('open');
  document.body.style.overflow = '';
  renderGallery();
}

function activateAdminMode() {
  isAdmin = true;
  el('admin-bar').classList.add('visible');
  el('admin-nav-link').classList.add('active');
  el('about-photo-admin').classList.add('visible');
  renderGallery();
}

/* ─── ADMIN ACTIONS ───────────────────────────────────────────────────────── */
async function toggleSold(id) {
  try {
    await apiFetch('/api/paintings', { method: 'PATCH', body: JSON.stringify({ id }) });
    await loadArtworks(); renderGallery(); updateCartUI();
  } catch (e) { console.error('toggleSold failed:', e); alert('Could not update status. Please try again.'); }
}

function confirmDelete(id, title) {
  pendingDeleteId = id;
  el('confirm-sub').textContent = '"' + title + '" will be removed from your gallery permanently.';
  el('confirm-overlay').classList.add('open');
}
function closeConfirm() { el('confirm-overlay').classList.remove('open'); }

async function executeDeletion() {
  if (!pendingDeleteId) return;
  const id = pendingDeleteId; pendingDeleteId = null;
  el('confirm-overlay').classList.remove('open');
  try {
    await apiFetch('/api/paintings', { method: 'DELETE', body: JSON.stringify({ id }) });
    cart = cart.filter(i => i.id !== id);
    await loadArtworks(); renderGallery(); updateCartUI();
  } catch (e) { console.error('delete failed:', e); alert('Could not delete painting. Please try again.'); }
}

/* ─── ADD PAINTING ────────────────────────────────────────────────────────── */
function renderImgStrip() {
  const strip   = el('img-strip');
  const addWrap = el('img-strip-add');
  if (!strip || !addWrap) return;
  strip.innerHTML = '';

  newImgDataArray.forEach((dataUri, i) => {
    const tile = document.createElement('div'); tile.className = 'img-strip-thumb';
    const img  = document.createElement('img'); img.src = dataUri; img.alt = 'Image ' + (i + 1);
    tile.appendChild(img);
    const removeBtn = document.createElement('button');
    removeBtn.className = 'img-strip-remove'; removeBtn.textContent = '×';
    removeBtn.setAttribute('aria-label', 'Remove image ' + (i + 1));
    removeBtn.addEventListener('click', () => { newImgDataArray.splice(i, 1); renderImgStrip(); });
    tile.appendChild(removeBtn);
    strip.appendChild(tile);
  });

  addWrap.style.display = newImgDataArray.length >= 10 ? 'none' : '';
}

/**
 * Renders the "current photos" strip shown only in edit mode
 * (existingImages, populated by openEditPanel) — separate from
 * renderImgStrip()'s NEW-photo previews above, since removing an
 * already-uploaded image (staged into removedImageUrls) and adding a new
 * one are different operations sent to different endpoints on save.
 */
function renderExistingImgStrip() {
  const strip = el('existing-img-strip');
  if (!strip) return;
  strip.innerHTML = '';

  existingImages.forEach((url, i) => {
    const tile = document.createElement('div'); tile.className = 'img-strip-thumb';
    const img  = document.createElement('img'); img.src = url; img.alt = 'Existing image ' + (i + 1);
    img.onerror = () => { img.style.display = 'none'; };
    tile.appendChild(img);
    const removeBtn = document.createElement('button');
    removeBtn.className = 'img-strip-remove'; removeBtn.textContent = '×';
    removeBtn.setAttribute('aria-label', 'Remove existing image ' + (i + 1));
    removeBtn.addEventListener('click', () => {
      removedImageUrls.push(url);
      existingImages.splice(i, 1);
      renderExistingImgStrip();
    });
    tile.appendChild(removeBtn);
    strip.appendChild(tile);
  });
}

/**
 * Renders the collections chip row from the working newCollections[]
 * array, each with its own remove (×) — the same tile-plus-remove-button
 * pattern already used for the image strips above.
 */
function renderCollectionsChips() {
  const wrap = el('collections-chips');
  if (!wrap) return;
  wrap.innerHTML = '';

  newCollections.forEach((name, i) => {
    const chip = document.createElement('span'); chip.className = 'collection-chip';
    const label = document.createElement('span'); label.textContent = name;
    const removeBtn = document.createElement('button');
    removeBtn.type = 'button'; removeBtn.className = 'collection-chip-remove'; removeBtn.textContent = '×';
    removeBtn.setAttribute('aria-label', 'Remove collection ' + name);
    removeBtn.addEventListener('click', () => { newCollections.splice(i, 1); renderCollectionsChips(); });
    chip.appendChild(label); chip.appendChild(removeBtn);
    wrap.appendChild(chip);
  });
}

/** Adds whatever's typed in #new-collection-input as a chip (Enter or the Add button). */
function addCollectionFromInput() {
  const input = el('new-collection-input');
  const errEl = el('add-error');
  const name  = input.value.trim();
  if (!name) return;
  if (name.length > 40) { errEl.textContent = 'Collection names must be 40 characters or fewer.'; return; }
  if (newCollections.length >= 20) { errEl.textContent = 'A painting can belong to at most 20 collections.'; return; }
  if (!newCollections.includes(name)) newCollections.push(name);
  input.value = '';
  errEl.textContent = '';
  renderCollectionsChips();
}

/**
 * Reads which "Listing type" radio is currently selected and returns its
 * value: 'original' | 'oversized' | 'gelato' | 'original-print'. Defaults
 * to 'original' if for some reason nothing is checked.
 */
function getSelectedListingType() {
  const checked = document.querySelector('input[name="listing-type"]:checked');
  return checked ? checked.value : 'original';
}

/**
 * Shows/hides the shipping-dimensions block, the Gelato-only field group,
 * and the Original-Print-only field group based on the selected listing
 * type. Generalises/replaces the old updateOversizedToggle() —
 * #shipping-dimensions is shown for "Original" AND "Original Print" (both
 * ship via AusPost the same way), hidden for "Oversized" and "Gelato
 * print".
 */
function updateListingTypeToggle() {
  const type          = getSelectedListingType();
  const dimensions    = el('shipping-dimensions');
  const gelato        = el('gelato-fields');
  const originalPrint = el('original-print-fields');
  if (dimensions)    dimensions.classList.toggle('hidden', type !== 'original' && type !== 'original-print');
  if (gelato)        gelato.classList.toggle('hidden', type !== 'gelato');
  if (originalPrint) originalPrint.classList.toggle('hidden', type !== 'original-print');
}

function openAddPanel() {
  editingId = null;
  el('add-panel-title').textContent     = 'Add a painting';
  el('save-painting-btn').textContent   = 'Save painting to gallery';
  el('existing-images-section').classList.add('hidden');
  existingImages = []; removedImageUrls = [];
  el('existing-img-strip').innerHTML = '';

  el('add-panel').classList.add('open');
  document.body.style.overflow = 'hidden';

  ['new-title', 'new-medium', 'new-price',
   'new-weight', 'new-length', 'new-width', 'new-height',
   'new-gelato-uid', 'new-print-group', 'new-variant-label',
   'new-stock-limit', 'new-op-print-group', 'new-op-variant-label',
   'new-offer-label', 'new-offer-ends'].forEach(id => {
    const field = el(id);
    if (field) field.value = '';
  });
  el('new-category').value    = 'seascape';
  el('new-sold').checked      = false;
  el('new-free-shipping').checked = false;
  el('offer-status-note').textContent = 'The label disappears by itself after this date. The listing stays on sale.';
  el('listing-type-original').checked = true;
  el('add-error').textContent = '';
  el('gelato-import-message').textContent = '';
  el('gelato-import-results').innerHTML   = '';
  el('original-print-sold-note').textContent = '';
  el('image-compression-note').textContent = '';
  pendingGelatoPreviewUrl = null;

  updateListingTypeToggle();

  newCollections = [];
  renderCollectionsChips();
  el('new-collection-input').value = '';

  newImgDataArray = []; renderImgStrip(); el('img-file').value = '';
}

/**
 * Opens the same add-panel markup in "edit" mode, pre-filled from an
 * existing artwork record — the most natural place to start Task 4 per
 * the project summary, since paintings.js's PUT handler already existed
 * and just needed a UI that calls it. `art` is the currently active
 * variant of whichever card's Edit button was clicked (see
 * renderCardContent) — editing a different size variant of a grouped
 * listing means selecting its size pill first.
 */
function openEditPanel(art) {
  editingId = art.id;
  el('add-panel-title').textContent   = 'Edit painting';
  el('save-painting-btn').textContent = 'Save changes';

  el('add-panel').classList.add('open');
  document.body.style.overflow = 'hidden';

  el('new-title').value    = art.title  || '';
  el('new-medium').value   = art.medium || '';
  el('new-price').value    = art.price != null ? art.price : '';
  el('new-category').value = art.category === 'figurative' ? 'figurative' : 'seascape';
  el('new-sold').checked   = !!art.sold;
  el('new-free-shipping').checked = art.freeShipping === true;
  el('add-error').textContent = '';
  el('new-offer-label').value = art.offerLabel || '';
  el('new-offer-ends').value  = art.offerEnds  || '';
  el('offer-status-note').textContent = (art.offerLabel && !offerIsLive(art.offerEnds))
    ? 'This label has expired and is hidden from visitors. Set a new date to show it again, or clear both fields.'
    : 'The label disappears by itself after this date. The listing stays on sale.';

  const type = art.source === 'gelato' ? 'gelato'
             : art.source === 'original-print' ? 'original-print'
             : (art.oversized ? 'oversized' : 'original');
  el('listing-type-' + type).checked = true;

  if (art.shipping) {
    el('new-weight').value = art.shipping.weight ?? '';
    el('new-length').value = art.shipping.length ?? '';
    el('new-width').value  = art.shipping.width  ?? '';
    el('new-height').value = art.shipping.height ?? '';
  } else {
    ['new-weight', 'new-length', 'new-width', 'new-height'].forEach(id => { el(id).value = ''; });
  }

  el('new-gelato-uid').value    = art.gelatoProductUid || '';
  el('new-print-group').value   = art.printGroupId     || '';
  el('new-variant-label').value = art.variantLabel     || '';
  el('gelato-import-message').textContent = '';
  el('gelato-import-results').innerHTML   = '';
  pendingGelatoPreviewUrl = null;

  // Original Print listings have their own Print group / Size label
  // fields (same mechanism, different inputs — see saveNewPainting).
  el('new-op-print-group').value   = art.printGroupId || '';
  el('new-op-variant-label').value = art.variantLabel || '';

  el('new-stock-limit').value = art.stockLimit != null ? art.stockLimit : '';
  el('original-print-sold-note').textContent =
    art.source === 'original-print' ? ((art.stockSold || 0) + ' of ' + (art.stockLimit != null ? art.stockLimit : '?') + ' sold so far.') : '';
  el('image-compression-note').textContent = '';

  updateListingTypeToggle();

  newCollections = Array.isArray(art.collections) ? [...art.collections] : [];
  renderCollectionsChips();
  el('new-collection-input').value = '';

  existingImages   = Array.isArray(art.images) && art.images.length > 0
    ? [...art.images]
    : (art.imgUrl ? [art.imgUrl] : []);
  removedImageUrls = [];
  renderExistingImgStrip();
  el('existing-images-section').classList.remove('hidden');

  newImgDataArray = []; renderImgStrip(); el('img-file').value = '';
}

function closeAddPanel() {
  el('add-panel').classList.remove('open');
  document.body.style.overflow = '';
  editingId = null;
  pendingGelatoPreviewUrl = null;
  el('image-compression-note').textContent = '';
}

function handleImgUpload(e) {
  const files = Array.from(e.target.files); if (!files.length) return;
  const remaining = 10 - newImgDataArray.length;
  const toLoad    = files.slice(0, remaining);
  el('add-error').textContent = files.length > remaining
    ? 'Maximum 10 images per painting — ' + (files.length - remaining) + ' file(s) were not added.'
    : '';
  let loaded = 0;
  toLoad.forEach(file => {
    const reader = new FileReader();
    reader.onload = ev => {
      newImgDataArray.push(ev.target.result); loaded++;
      if (loaded === toLoad.length) renderImgStrip();
    };
    reader.readAsDataURL(file);
  });
  e.target.value = '';
}

/**
 * Fetches Michael's connected Gelato store's product/variant list
 * (GET /api/paintings, admin-only) and renders it as a clickable list so
 * he can fill the Product UID field without copy-pasting it manually.
 *
 * Each result also shows a thumbnail when Gelato has a preview image for
 * that product — clicking a result stages that image (in
 * pendingGelatoPreviewUrl) alongside filling the UID/title fields, so
 * saving the listing (add OR edit) has the server import that photo as
 * the listing's own image (see paintings.js's gelatoPreviewUrl handling).
 * A product with no preview image just fills the UID/title as before —
 * manual photo upload remains available either way.
 *
 * If Gelato isn't configured (no GELATO_STORE_ID), the endpoint responds
 * with success: false and a message — per the graceful-degradation design
 * (Part 5.2), this is shown inline as normal, expected text, not an error
 * state. Manual Product UID entry always remains available regardless.
 */
async function importFromGelato() {
  const btn      = el('gelato-import-btn');
  const msgEl    = el('gelato-import-message');
  const resultsEl = el('gelato-import-results');
  if (!btn || !msgEl || !resultsEl) return;

  btn.disabled = true; btn.textContent = 'Importing…';
  msgEl.textContent = '';
  resultsEl.innerHTML = '';

  try {
    const data = await apiFetch('/api/paintings');

    if (data.success === false) {
      msgEl.textContent = data.error || 'Gelato import is not available right now — enter the Product UID manually.';
      return;
    }

    const products = Array.isArray(data.products) ? data.products : [];
    if (products.length === 0) {
      msgEl.textContent = 'No Gelato products found for this store.';
      return;
    }

    const frag = document.createDocumentFragment();
    products.forEach(p => {
      const item = document.createElement('button');
      item.type = 'button';
      item.className = 'gelato-import-item';

      if (p.previewUrl) {
        const thumb = document.createElement('img');
        thumb.className = 'gelato-import-item-thumb';
        thumb.src = p.previewUrl;
        thumb.alt = '';
        thumb.onerror = () => { thumb.style.display = 'none'; };
        item.appendChild(thumb);
      }

      const titleSpan = document.createElement('span');
      titleSpan.className = 'gelato-import-item-title';
      titleSpan.textContent = [p.productTitle, p.variantTitle].filter(Boolean).join(' — ') || 'Untitled product';
      const uidSpan = document.createElement('span');
      uidSpan.className = 'gelato-import-item-uid';
      uidSpan.textContent = p.productUid || '';
      item.appendChild(titleSpan); item.appendChild(uidSpan);

      item.addEventListener('click', () => {
        el('new-gelato-uid').value = p.productUid || '';
        const titleField = el('new-title');
        if (titleField && !titleField.value.trim()) {
          titleField.value = [p.productTitle, p.variantTitle].filter(Boolean).join(' — ');
        }

        pendingGelatoPreviewUrl = p.previewUrl || null;
        resultsEl.querySelectorAll('.gelato-import-item.selected').forEach(el2 => el2.classList.remove('selected'));
        item.classList.add('selected');
        msgEl.textContent = pendingGelatoPreviewUrl
          ? '✓ Selected — this product’s photo will be imported as the listing’s image when you save.'
          : '✓ Selected — Gelato has no preview photo for this product; upload one manually below.';
      });
      frag.appendChild(item);
    });
    resultsEl.appendChild(frag);

  } catch (e) {
    msgEl.textContent = e.message || 'Could not fetch Gelato products. Please try again, or enter the Product UID manually.';
  } finally {
    btn.disabled = false; btn.textContent = 'Import from Gelato';
  }
}

/**
 * Handles both the Add and Edit flows — the same panel, form fields, and
 * validation are shared; only the request (POST vs PUT) and a few
 * edit-only fields (id, removeImageUrls) differ. editingId (set by
 * openEditPanel, cleared by openAddPanel/closeAddPanel) is what tells
 * this function which mode it's in.
 */
async function saveNewPainting() {
  const isEdit      = editingId !== null;
  const title       = el('new-title').value.trim();
  const medium      = el('new-medium').value.trim();
  const priceRaw    = el('new-price').value;
  const category    = el('new-category').value;
  const sold        = el('new-sold').checked;
  const listingType     = getSelectedListingType(); // 'original' | 'oversized' | 'gelato' | 'original-print'
  const oversized       = listingType === 'oversized';
  const isGelato        = listingType === 'gelato';
  const isOriginalPrint = listingType === 'original-print';
  const errEl       = el('add-error');
  const btn         = el('save-painting-btn');
  const savedLabel  = isEdit ? 'Save changes' : 'Save painting to gallery';

  if (!title)  { errEl.textContent = 'Please enter a title.'; return; }
  if (!medium) { errEl.textContent = 'Please enter the medium and dimensions.'; return; }
  const price = parseInt(priceRaw, 10);
  if (!priceRaw || isNaN(price) || price < 0) { errEl.textContent = 'Please enter a valid price.'; return; }

  // Print group / Size label — the mechanism that combines multiple
  // listings (Gelato print sizes, or Original Print run sizes) into one
  // gallery card with a size picker (see paintings.js's groupingFields
  // and script.js's groupArtworksByPrintGroup). Gelato and Original
  // Print each have their own input pair in the panel, since they're
  // never shown at the same time, but both feed the same body fields.
  let gelatoProductUid;
  let printGroupId = null, variantLabel = null;
  if (isGelato) {
    gelatoProductUid = el('new-gelato-uid').value.trim();
    printGroupId     = el('new-print-group').value.trim() || null;
    variantLabel     = el('new-variant-label').value.trim() || null;
    if (!gelatoProductUid) { errEl.textContent = 'Please enter or import a Gelato Product UID.'; return; }
  } else if (isOriginalPrint) {
    printGroupId = el('new-op-print-group').value.trim() || null;
    variantLabel = el('new-op-variant-label').value.trim() || null;
  }

  let stockLimit;
  if (isOriginalPrint) {
    stockLimit = parseInt(el('new-stock-limit').value, 10);
    if (!Number.isFinite(stockLimit) || stockLimit < 1) { errEl.textContent = 'Please enter a stock quantity of 1 or more.'; return; }
  }

  let weight, length, width, height;
  if (!oversized && !isGelato) {
    weight = parseFloat(el('new-weight').value);
    length = parseFloat(el('new-length').value);
    width  = parseFloat(el('new-width').value);
    height = parseFloat(el('new-height').value);
    if (isNaN(weight) || weight <= 0) { errEl.textContent = 'Please enter the packed weight in kg.'; return; }
    if (isNaN(length) || length <= 0) { errEl.textContent = 'Please enter the packed length in cm.'; return; }
    if (isNaN(width)  || width  <= 0) { errEl.textContent = 'Please enter the packed width in cm.'; return; }
    if (isNaN(height) || height <= 0) { errEl.textContent = 'Please enter the packed height in cm.'; return; }
  }

  const offerLabel = el('new-offer-label').value.trim();
  const offerEnds  = el('new-offer-ends').value;
  if (offerLabel && !offerEnds) { errEl.textContent = 'Please choose the last day to show the label.'; return; }
  if (offerEnds && !offerLabel) { errEl.textContent = 'Please enter the label text, or clear the date.'; return; }
  if (hasHtml(offerLabel))      { errEl.textContent = 'The label cannot contain < or >.'; return; }

  errEl.textContent = '';
  btn.disabled = true; btn.textContent = 'Saving…';

  const body = {
    title, medium, price, category, sold, oversized,
    // Only sent as true for listing types that show the tick box; the
    // server applies the same rule (paintings.js shipsFree).
    freeShipping: !oversized && !isGelato && el('new-free-shipping').checked,
    offerLabel: offerLabel || null,
    offerEnds:  offerEnds  || null,
    source: isGelato ? 'gelato' : isOriginalPrint ? 'original-print' : 'original',
    collections: newCollections,
  };
  if (isGelato) {
    body.gelatoProductUid = gelatoProductUid;
    body.printGroupId     = printGroupId;
    body.variantLabel     = variantLabel;
    // If a result from "Import from Gelato" was clicked, its preview image
    // (if any) rides along here — the server downloads it and uses it as
    // this listing's photo (see paintings.js). Harmless to omit: a listing
    // with no staged import just keeps whatever photos it already has, or
    // none, same as before this feature existed.
    if (pendingGelatoPreviewUrl) body.gelatoPreviewUrl = pendingGelatoPreviewUrl;
    // Weight/length/width/height are intentionally omitted — Gelato
    // handles its own print shipping regardless of size (Part 5.3).
  } else if (!oversized) {
    body.weight = weight; body.length = length; body.width = width; body.height = height;
    // Original Print ships via AusPost exactly like a standard Original,
    // so it takes the same dimensions branch above — plus its own stock
    // quantity and Print group / Size label below.
    if (isOriginalPrint) {
      body.stockLimit   = stockLimit;
      body.printGroupId = printGroupId;
      body.variantLabel = variantLabel;
    }
  }

  let targetId;
  let imageImportWarning = null;
  try {
    if (isEdit) {
      body.id              = editingId;
      body.removeImageUrls = removedImageUrls;
      const data = await apiFetch('/api/paintings', { method: 'PUT', body: JSON.stringify(body) });
      targetId = editingId;
      imageImportWarning = data.imageImportWarning || null;
    } else {
      const data = await apiFetch('/api/paintings', { method: 'POST', body: JSON.stringify(body) });
      targetId = data.id;
      imageImportWarning = data.imageImportWarning || null;
    }
  } catch (e) {
    errEl.textContent = e.message || 'Failed to save painting. Please try again.';
    btn.disabled = false; btn.textContent = savedLabel; return;
  }

  const total = newImgDataArray.length;
  const failedImages = [];
  let totalOriginalBytes = 0, totalFinalBytes = 0, compressedCount = 0;
  for (let i = 0; i < total; i++) {
    btn.textContent = 'Uploading image ' + (i + 1) + ' of ' + total + '…';
    try {
      const data = await apiFetch('/api/upload-image', {
        method: 'POST',
        body:   JSON.stringify({ artworkId: targetId, imgData: newImgDataArray[i], index: i }),
      });
      if (typeof data.originalBytes === 'number' && typeof data.finalBytes === 'number') {
        totalOriginalBytes += data.originalBytes;
        totalFinalBytes    += data.finalBytes;
        compressedCount++;
      }
    } catch (e) {
      failedImages.push({ index: i + 1, reason: e.message || 'Unknown error' });
      console.error('Image ' + (i + 1) + ' upload failed:', e);
    }
  }

  await loadArtworks();
  renderGallery();
  pendingGelatoPreviewUrl = null; // consumed (attempted) either way

  // Before/after summary from upload-time compression (see
  // _imageCompress.js and the Image Settings panel) — purely
  // informational, shown separately from any error/warning text.
  const noteEl = el('image-compression-note');
  if (compressedCount > 0 && totalOriginalBytes > 0) {
    const pct = Math.round((1 - totalFinalBytes / totalOriginalBytes) * 100);
    noteEl.textContent = 'Images optimised: ' + formatBytes(totalOriginalBytes) + ' → ' + formatBytes(totalFinalBytes) +
      (pct > 0 ? ' (' + pct + '% smaller)' : '');
  } else {
    noteEl.textContent = '';
  }

  const warnings = [];
  if (imageImportWarning) warnings.push('Gelato photo import: ' + imageImportWarning);
  if (failedImages.length > 0) {
    const failList = failedImages.map(f => 'Image ' + f.index + ': ' + f.reason).join('\n');
    warnings.push(failedImages.length + ' image(s) failed to upload:\n' + failList);
  }

  if (warnings.length === 0) {
    // Brief pause so the admin actually sees the compression summary (and
    // the "Save painting" -> done transition) before the panel closes,
    // rather than it flashing and disappearing immediately.
    btn.textContent = 'Saved ✓';
    setTimeout(() => {
      closeAddPanel();
      if (!isEdit) {
        setTimeout(() => {
          const card = document.getElementById('card-' + targetId);
          if (card) card.scrollIntoView({ behavior: 'smooth', block: 'center' });
        }, 200);
      }
    }, noteEl.textContent ? 1200 : 0);
  } else {
    errEl.textContent =
      (isEdit ? 'Changes saved, but:\n' : 'Painting saved, but:\n') + warnings.join('\n') + '\n' +
      (isEdit ? 'You can try again from the edit panel.' : 'You can edit the painting to add photos.');
    btn.disabled = false; btn.textContent = savedLabel;
  }
}

/* ─── CART ────────────────────────────────────────────────────────────────── */
function addToCart(id) {
  const art = artworks.find(a => a.id === id);
  if (!art || art.sold || art.oversized || inCart(id)) return;
  trackEvent('add_to_cart', id);
  cart.push(art); updateCartUI(); renderGallery(); openCart();
}
function removeFromCart(id) {
  cart = cart.filter(i => i.id !== id);
  updateCartUI(); renderGallery();
}

/* The cart lives in memory, so it's saved by id for the tab's session to
   survive moving between the shop and the policy pages. Restored listings are
   looked up fresh, so anything since sold or removed simply drops out, and the
   server re-checks everything at payment regardless. */
const CART_KEY = 'atelier_cart_ids';
function saveCart() {
  try { sessionStorage.setItem(CART_KEY, JSON.stringify(cart.map(i => i.id))); } catch {}
}
function restoreCart() {
  try {
    const ids = JSON.parse(sessionStorage.getItem(CART_KEY) || '[]');
    if (!Array.isArray(ids)) return;
    cart = artworks.filter(a => ids.includes(a.id) && !a.sold && !a.oversized);
  } catch {}
}

function updateCartUI() {
  saveCart();
  try { renderCartOfferLine(); } catch (e) { console.warn('offer line failed:', e); }
  try {
    const count = cart.length;
    el('cart-count').textContent = count;
    el('checkout-btn').disabled  = count === 0;
    const total = cart.reduce((s, i) => s + i.price, 0);
    el('cart-total').textContent = 'AUD $' + total.toLocaleString();
    el('cart-total').appendChild(usdSpan(total));

    const itemsEl = el('cart-items');
    const emptyEl = el('cart-empty');

    if (count === 0) {
      itemsEl.innerHTML = ''; itemsEl.appendChild(emptyEl);
      emptyEl.style.display = 'block'; return;
    }

    emptyEl.style.display = 'none';
    const frag = document.createDocumentFragment();
    frag.appendChild(emptyEl);

    cart.forEach(art => {
      const item  = document.createElement('div'); item.className = 'cart-item';
      const thumb = document.createElement('div'); thumb.className = 'cart-item-thumb';
      const heroUrl = (art.thumbnails && art.thumbnails[0])
        ? art.thumbnails[0]
        : (art.images && art.images.length > 0 ? art.images[0] : null);
      if (heroUrl) {
        const img = document.createElement('img'); img.src = heroUrl; img.alt = art.title;
        img.onerror = () => { img.style.display = 'none'; };
        thumb.appendChild(img);
      } else if (art.svg) { thumb.innerHTML = art.svg; }

      const info      = document.createElement('div');
      const nameEl    = document.createElement('div'); nameEl.className = 'cart-item-name'; nameEl.textContent = art.title;
      const metaEl    = document.createElement('div'); metaEl.className = 'cart-item-meta'; metaEl.textContent = art.medium;
      const removeBtn = document.createElement('button'); removeBtn.className = 'remove-item'; removeBtn.textContent = 'Remove';
      removeBtn.addEventListener('click', () => removeFromCart(art.id));
      info.appendChild(nameEl); info.appendChild(metaEl);
      if (shipsFree(art)) {
        const freeEl = document.createElement('div'); freeEl.className = 'artwork-offer'; freeEl.textContent = 'Free shipping';
        info.appendChild(freeEl);
      }
      info.appendChild(removeBtn);

      const priceEl = document.createElement('div'); priceEl.className = 'cart-item-price';
      priceEl.textContent = 'AUD $' + art.price.toLocaleString(); priceEl.appendChild(usdSpan(art.price));

      item.appendChild(thumb); item.appendChild(info); item.appendChild(priceEl);
      frag.appendChild(item);
    });

    itemsEl.innerHTML = ''; itemsEl.appendChild(frag);
  } catch (e) { console.error('updateCartUI failed:', e); }
}

function openCart() {
  el('cart-overlay').classList.add('open');
  el('cart-panel').classList.add('open');
  document.body.style.overflow = 'hidden';
}
function closeCart() {
  el('cart-overlay').classList.remove('open');
  el('cart-panel').classList.remove('open');
  document.body.style.overflow = '';
}
function toggleCart() {
  if (el('cart-panel').classList.contains('open')) closeCart(); else openCart();
}

/* ─── CHECKOUT ────────────────────────────────────────────────────────────── */

/**
 * Appends one postage line to the order summary — used twice below, once
 * for the AusPost slot and once for the Gelato slot, so a mixed cart
 * shows exactly what's being charged for each fulfilment path (Decision 1,
 * Part 5.1) rather than one merged "Postage" line. Only rendered for a
 * domain the cart actually needs (per getCartSources()).
 */
function appendPostageLine(summaryEl, quote, pendingLabel) {
  const row   = document.createElement('div'); row.className = 'order-line';
  const label = document.createElement('span');
  label.textContent = quote ? quote.name : pendingLabel;
  if (!quote) label.style.color = 'var(--gold)';
  const price = document.createElement('span');
  price.textContent = quote ? 'AUD $' + quote.price.toFixed(2) : '—';
  if (quote) price.appendChild(usdSpan(quote.price));
  row.appendChild(label); row.appendChild(price);
  summaryEl.appendChild(row);
}

function buildOrderSummary() {
  const artworkTotal = cart.reduce((s, i) => s + i.price, 0);
  const sources       = getCartSources();
  const postageTotal  = (sources.has('auspost') && selectedPostage ? selectedPostage.price : 0) +
                        (sources.has('gelato')  && selectedGelatoPostage ? selectedGelatoPostage.price : 0);
  const grandTotal    = artworkTotal + postageTotal;
  const summaryEl     = el('order-summary');
  summaryEl.innerHTML = '';

  cart.forEach(a => {
    const row = document.createElement('div'); row.className = 'order-line';
    const nameSpan = document.createElement('span');
    const em = document.createElement('em'); em.textContent = a.title;
    nameSpan.appendChild(em);
    const priceSpan = document.createElement('span'); priceSpan.textContent = 'AUD $' + a.price.toLocaleString(); priceSpan.appendChild(usdSpan(a.price));
    row.appendChild(nameSpan); row.appendChild(priceSpan);
    summaryEl.appendChild(row);
  });

  if (sources.has('auspost')) appendPostageLine(summaryEl, selectedPostage, 'Standard Postage (select below)');
  if (sources.has('gelato'))  appendPostageLine(summaryEl, selectedGelatoPostage, 'Print Shipping (select below)');

  const freeCount = cart.filter(shipsFreeInCart).length;
  if (freeCount > 0) {
    const row = document.createElement('div'); row.className = 'order-line';
    const label = document.createElement('span');
    label.textContent = freeCount === cart.length
      ? 'Shipping'
      : 'Free shipping on ' + freeCount + ' item' + (freeCount === 1 ? '' : 's');
    const price = document.createElement('span'); price.textContent = 'Free';
    row.appendChild(label); row.appendChild(price);
    summaryEl.appendChild(row);
  }

  const totalRow = document.createElement('div'); totalRow.className = 'order-line total';
  totalRow.innerHTML = '<strong>Total</strong><strong>AUD $' + grandTotal.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 }) + '<span class="price-usd">' + usdApprox(grandTotal) + '</span></strong>';
  summaryEl.appendChild(totalRow);
  syncWalletTotal();
}

function updateOrderSummary() { buildOrderSummary(); }

/**
 * Shows/hides the "Print Shipping" (Gelato) postage block based on
 * whether the cart currently contains a Gelato item. Called whenever
 * checkout opens and whenever the destination country changes.
 */
function updateGelatoPostageVisibility() {
  const section = el('gelato-postage-section');
  if (section) section.classList.toggle('hidden', !getCartSources().has('gelato'));
}

async function openCheckout() {
  trackEvent('checkout_start', cart.map(a => a.id));
  closeCart(); document.body.style.overflow = 'hidden';
  buildOrderSummary();
  el('checkout-modal').classList.add('open');
  el('checkout-body').style.display = 'block';
  el('success-state').style.display = 'none';
  updateGelatoPostageVisibility();
  updatePostageSectionForCountry();
  updateInAppPayHint();
  // Back within the same visit after finishing step 1 (and the page still
  // has their details): go straight to step 2, and refresh the saved cart.
  const resume = checkoutState().detailsDone && fieldVal('first-name') && validEmail(fieldVal('email'));
  if (resume) scheduleAddressCapture();
  await showCheckoutStep(resume ? 2 : 1);
}

/* ─── TWO-STEP CHECKOUT + ABANDONED-CART CAPTURE ──────────────────────────── */
/* Step 1 asks for name and email only and saves them (POST /api/track
   { action: 'checkout' }, api/_checkoutCapture.js); step 2 is the address,
   postage and payment. The address is saved as it's typed. If payment never
   happens, Michael is emailed 90 minutes after the last activity. The id and
   step live in sessionStorage, so they last for this visit only. */
const CHECKOUT_STATE_KEY = 'abart_checkout';

function checkoutState() {
  try {
    const s = JSON.parse(sessionStorage.getItem(CHECKOUT_STATE_KEY) || 'null');
    if (s && typeof s.id === 'string') return s;
  } catch {}
  const fresh = { id: (crypto.randomUUID ? crypto.randomUUID() : null), detailsDone: false };
  saveCheckoutState(fresh);
  return fresh;
}
function saveCheckoutState(s) { try { sessionStorage.setItem(CHECKOUT_STATE_KEY, JSON.stringify(s)); } catch {} }
function clearCheckoutState() { try { sessionStorage.removeItem(CHECKOUT_STATE_KEY); } catch {} }

/** Saves checkout fields; never blocks or interrupts the buyer. */
function captureCheckout(fields) {
  const id = checkoutState().id;
  if (!id) return Promise.resolve();
  return fetch('/api/track', {
    method: 'POST', keepalive: true,
    headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'XMLHttpRequest' },
    body: JSON.stringify({ action: 'checkout', checkoutId: id, items: cart.map(a => a.id), ...fields }),
  }).catch(() => {});
}

async function showCheckoutStep(step) {
  el('checkout-step-1').classList.toggle('hidden', step !== 1);
  el('checkout-step-2').classList.toggle('hidden', step !== 2);
  if (step === 2) {
    const line = el('checkout-details-line');
    line.textContent = [fieldVal('first-name'), fieldVal('last-name')].filter(Boolean).join(' ') + ' \u00B7 ' + fieldVal('email');
    const change = document.createElement('button');
    change.type = 'button'; change.textContent = 'Change';
    change.addEventListener('click', () => showCheckoutStep(1));
    line.appendChild(change);
    // Square's card form is attached once step 2 is visible, so it sizes properly.
    if (!squareCard) await initSquare();
  }
  const modal = document.querySelector('#checkout-modal .modal');
  if (modal) modal.scrollTop = 0;
}

async function continueCheckout() {
  const errEl = el('checkout-step1-error');
  const first = fieldVal('first-name'), last = fieldVal('last-name'), email = fieldVal('email');
  const problem = !first ? 'Please enter your first name.'
    : (!email || !validEmail(email)) ? 'Please enter a valid email address.'
    : [first, last, email].some(hasHtml) ? 'Please remove any < or > characters.'
    : '';
  if (problem) { errEl.textContent = problem; errEl.style.display = 'block'; return; }
  errEl.style.display = 'none';

  const state = checkoutState(); state.detailsDone = true; saveCheckoutState(state);
  captureCheckout({ firstName: first, lastName: last, email, newsletter: el('checkout-newsletter').checked });
  await showCheckoutStep(2);
  const phone = el('phone'); if (phone) phone.focus({ preventScroll: true });
}

let addressCaptureTimer = null;
function scheduleAddressCapture() {
  if (!checkoutState().detailsDone) return;
  clearTimeout(addressCaptureTimer);
  addressCaptureTimer = setTimeout(() => {
    captureCheckout({
      firstName: fieldVal('first-name'), lastName: fieldVal('last-name'), email: fieldVal('email'),
      phone: fieldVal('phone'), address: fieldVal('address'), city: fieldVal('city'),
      state: fieldVal('state'), postcode: fieldVal('postcode'), country: getSelectedCountry().name,
    });
  }, 1500);
}

/* One grey line above the payment buttons, only inside Messenger / Facebook /
   Instagram (inAppBrowserInfo is in nav.js). Suggests the phone's browser for
   wallet payments without moving anyone; card payment is unaffected. */
function updateInAppPayHint() {
  const hint = el('inapp-pay-hint');
  if (!hint) return;
  const info = typeof inAppBrowserInfo === 'function' ? inAppBrowserInfo() : null;
  if (!info) { hint.classList.add('hidden'); return; }
  hint.textContent = info.os === 'android'
    ? 'Paying with Google Pay? It opens directly in Chrome. Card payment works here as normal.'
    : 'Paying with Apple Pay? It works in Safari. Card payment works here as normal.';
  hint.classList.remove('hidden');
}
function closeCheckout() {
  el('checkout-modal').classList.remove('open');
  el('postage-result').innerHTML = '';
  el('gelato-postage-result').innerHTML = '';
  selectedPostage = null;
  selectedGelatoPostage = null;
  lastPostageKey = null;
  clearTimeout(autoPostageTimer);
  document.body.style.overflow = '';
}

/* ─── ORDERS PANEL ────────────────────────────────────────────────────────── */
/* Admin "Check Square connection": read-only checks that the site can create
   itemised Square orders (api/_squareOrder.js runSquareCheck). */
async function runSquareCheckFromPanel() {
  const btn = el('square-check-btn'), out = el('square-check-results');
  btn.disabled = true; btn.textContent = 'Checking…'; out.innerHTML = '';
  try {
    const data = await apiFetch('/api/paintings?action=square-check');
    (data.results || []).forEach(r => {
      const row = document.createElement('p'); row.className = 'square-check-row ' + (r.ok ? 'pass' : 'fail');
      const mark = document.createElement('strong'); mark.textContent = (r.ok ? '\u2713 ' : '\u2717 ') + r.check + ': ';
      row.appendChild(mark); row.appendChild(document.createTextNode(r.detail || ''));
      out.appendChild(row);
    });
    const note = document.createElement('p'); note.className = 'square-check-row';
    note.textContent = 'Nothing is created in Square by this check.';
    out.appendChild(note);
  } catch (e) {
    const row = document.createElement('p'); row.className = 'square-check-row fail';
    row.textContent = e.message || 'Could not run the check.'; out.appendChild(row);
  } finally {
    btn.disabled = false; btn.textContent = 'Check Square connection';
  }
}

async function openOrders() {
  el('orders-panel').classList.add('open');
  document.body.style.overflow = 'hidden';
  await renderOrders();
}
function closeOrders() {
  el('orders-panel').classList.remove('open');
  document.body.style.overflow = '';
}

/* ─── SITE BANNER EDITOR (admin) ──────────────────────────────────────────── */
// Keys must match BANNER_FONTS in api/_banner.js.
const BANNER_FONT_OPTIONS = [
  ['cormorant',   'Cormorant Garamond (site headings)'],
  ['dm-mono',     'DM Mono (site text)'],
  ['playfair',    'Playfair Display'],
  ['lora',        'Lora'],
  ['montserrat',  'Montserrat'],
  ['great-vibes', 'Great Vibes (script)'],
];
const BANNER_PARTS = ['headline', 'body', 'note', 'button'];

function fillBannerFontSelects() {
  BANNER_PARTS.forEach(part => {
    const select = el('banner-font-' + part);
    if (!select || select.options.length) return;
    BANNER_FONT_OPTIONS.forEach(([value, label]) => {
      const opt = document.createElement('option'); opt.value = value; opt.textContent = label;
      select.appendChild(opt);
    });
  });
}

function bannerPageBoxes() { return Array.from(document.querySelectorAll('.banner-page')); }
function syncBannerAllPages() {
  el('banner-page-all').checked = bannerPageBoxes().every(b => b.checked);
}

async function openBannerPanel() {
  fillBannerFontSelects();
  el('banner-overlay').classList.add('open');
  el('banner-error').textContent = ''; el('banner-success').textContent = '';
  try {
    const data = await apiFetch('/api/paintings?action=banner');
    const b = data.banner || {};
    el('banner-enabled').checked     = b.enabled === true;
    el('banner-headline').value      = b.headline    || '';
    el('banner-body').value          = b.body        || '';
    el('banner-note').value          = b.note        || '';
    el('banner-button-label').value  = b.buttonLabel || '';
    el('banner-button-link').value   = b.buttonLink  || '';
    BANNER_PARTS.forEach(part => {
      if (b.fonts && b.fonts[part]) el('banner-font-' + part).value = b.fonts[part];
    });
    const align = document.querySelector('input[name="banner-align"][value="' + (b.align || 'center') + '"]');
    if (align) align.checked = true;
    const pages = Array.isArray(b.pages) ? b.pages : ['home'];
    bannerPageBoxes().forEach(box => { box.checked = pages.includes(box.value); });
    syncBannerAllPages();
  } catch (e) {
    el('banner-error').textContent = e.message || 'Could not load the banner.';
  }
}
function closeBannerPanel() { el('banner-overlay').classList.remove('open'); }

async function saveBannerFromPanel() {
  const errEl = el('banner-error'), okEl = el('banner-success'), btn = el('banner-save-btn');
  errEl.textContent = ''; okEl.textContent = '';

  const banner = {
    enabled:     el('banner-enabled').checked,
    headline:    el('banner-headline').value.trim(),
    body:        el('banner-body').value.trim(),
    note:        el('banner-note').value.trim(),
    buttonLabel: el('banner-button-label').value.trim(),
    buttonLink:  el('banner-button-link').value.trim(),
    align:       (document.querySelector('input[name="banner-align"]:checked') || {}).value || 'center',
    fonts:       {},
    pages:       bannerPageBoxes().filter(b => b.checked).map(b => b.value),
  };
  BANNER_PARTS.forEach(part => { banner.fonts[part] = el('banner-font-' + part).value; });

  // Same rules as validateBanner() in api/_banner.js, checked here first
  // so the message appears without a round trip.
  const texts = [banner.headline, banner.body, banner.note, banner.buttonLabel, banner.buttonLink];
  if (texts.some(hasHtml)) { errEl.textContent = 'Banner text cannot contain < or >.'; return; }
  if (banner.buttonLabel && !banner.buttonLink) { errEl.textContent = 'Please add where the button links to, or clear the button text.'; return; }
  if (banner.buttonLink && !banner.buttonLabel) { errEl.textContent = 'Please add the button text, or clear the button link.'; return; }
  if (banner.buttonLink && !/^(\/(?!\/)|#|https:\/\/)[^\\\s]*$/.test(banner.buttonLink)) {
    errEl.textContent = 'Button link must start with /, # or https://, with no spaces or backslashes.'; return;
  }
  if (banner.enabled && !banner.headline && !banner.body && !banner.note && !banner.buttonLabel) {
    errEl.textContent = 'Add some banner text before switching it on.'; return;
  }
  if (banner.enabled && banner.pages.length === 0) { errEl.textContent = 'Tick at least one page to show the banner on.'; return; }

  btn.disabled = true; btn.textContent = 'Saving…';
  try {
    const data = await apiFetch('/api/paintings', {
      method: 'PATCH',
      body: JSON.stringify({ action: 'update-banner', banner }),
    });
    okEl.textContent = banner.enabled ? 'Saved. The banner is live.' : 'Saved. The banner is switched off.';
    if (typeof renderSiteBanner === 'function') renderSiteBanner(data.banner && data.banner.enabled ? data.banner : null);
  } catch (e) {
    errEl.textContent = e.message || 'Could not save the banner.';
  } finally {
    btn.disabled = false; btn.textContent = 'Save banner';
  }
}

/* ─── FREE SHIPPING OFFER EDITOR (admin) ──────────────────────────────────── */
/* Plain-English state of a saved offer, using the same Queensland-time days
   as api/_freeShipping.js ruleIsActive(). */
function freeShippingStatusText(rule) {
  if (!rule || !rule.enabled) return 'Currently off.';
  const now = Date.now();
  const fmt = d => new Date(d + 'T00:00:00+10:00').toLocaleDateString('en-AU', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'Australia/Brisbane' });
  if (rule.startDate && now < Date.parse(rule.startDate + 'T00:00:00+10:00')) return 'Scheduled: starts ' + fmt(rule.startDate) + '.';
  if (rule.endDate && now > Date.parse(rule.endDate + 'T23:59:59.999+10:00')) return 'Ended ' + fmt(rule.endDate) + '. Untick or change the dates.';
  return 'Live now' + (rule.endDate ? ', until the end of ' + fmt(rule.endDate) : '') + '.';
}

async function openFreeShippingPanel() {
  el('free-shipping-overlay').classList.add('open');
  el('free-shipping-error').textContent = ''; el('free-shipping-success').textContent = '';
  try {
    const data = await apiFetch('/api/paintings?action=free-shipping');
    const r = data.rule || {};
    el('free-shipping-enabled').checked  = r.enabled === true;
    el('free-shipping-min-total').value  = r.minTotal != null ? r.minTotal : '';
    el('free-shipping-min-items').value  = r.minItems != null ? r.minItems : '';
    el('free-shipping-start').value      = r.startDate || '';
    el('free-shipping-end').value        = r.endDate   || '';
    const scope = document.querySelector('input[name="free-shipping-scope"][value="' + (r.scope === 'worldwide' ? 'worldwide' : 'au') + '"]');
    if (scope) scope.checked = true;
    el('free-shipping-status').textContent = freeShippingStatusText(r);
  } catch (e) {
    el('free-shipping-error').textContent = e.message || 'Could not load the free shipping offer.';
  }
}
function closeFreeShippingPanel() { el('free-shipping-overlay').classList.remove('open'); }

async function saveFreeShippingFromPanel() {
  const errEl = el('free-shipping-error'), okEl = el('free-shipping-success'), btn = el('free-shipping-save-btn');
  errEl.textContent = ''; okEl.textContent = '';
  const rule = {
    enabled:   el('free-shipping-enabled').checked,
    minTotal:  el('free-shipping-min-total').value.trim(),
    minItems:  el('free-shipping-min-items').value.trim(),
    scope:     (document.querySelector('input[name="free-shipping-scope"]:checked') || {}).value || 'au',
    startDate: el('free-shipping-start').value,
    endDate:   el('free-shipping-end').value,
  };
  // Same rules as validateRule() in api/_freeShipping.js, checked here first.
  if (rule.minTotal && !(Number(rule.minTotal) >= 1)) { errEl.textContent = 'Cart total must be 1 or more, or blank.'; return; }
  if (rule.minItems && !(Number.isInteger(Number(rule.minItems)) && Number(rule.minItems) >= 1)) { errEl.textContent = 'Number of items must be a whole number, 1 or more, or blank.'; return; }
  if (rule.startDate && rule.endDate && rule.endDate < rule.startDate) { errEl.textContent = 'The Until date must be on or after the From date.'; return; }

  btn.disabled = true; btn.textContent = 'Saving…';
  try {
    const data = await apiFetch('/api/paintings', {
      method: 'PATCH',
      body: JSON.stringify({ action: 'update-free-shipping', freeShippingRule: rule }),
    });
    el('free-shipping-status').textContent = freeShippingStatusText(data.rule);
    okEl.textContent = 'Saved.';
    await loadArtworks(); updateCartUI();   // refresh the cart's progress line
  } catch (e) {
    errEl.textContent = e.message || 'Could not save the free shipping offer.';
  } finally {
    btn.disabled = false; btn.textContent = 'Save offer';
  }
}

/* ─── IMAGE SETTINGS PANEL ────────────────────────────────────────────────── */
/**
 * Opens the Image Settings modal and loads the admin's current
 * compression settings from the server (see GET /api/paintings
 * ?action=image-settings in paintings.js) so the fields reflect what's
 * actually saved, not stale defaults.
 */
async function openImageSettingsPanel() {
  el('image-settings-overlay').classList.add('open');
  el('image-settings-error').textContent   = '';
  el('image-settings-success').textContent = '';
  try {
    const data = await apiFetch('/api/paintings?action=image-settings');
    const s = data.settings || {};
    el('img-settings-enabled').checked        = s.enabled !== false;
    el('img-settings-max-dimension').value    = s.maxDimension != null ? s.maxDimension : 2400;
    el('img-settings-quality').value          = s.quality != null ? s.quality : 82;
    el('img-settings-thumb-max-dimension').value = s.thumbMaxDimension != null ? s.thumbMaxDimension : 700;
    el('img-settings-thumb-quality').value       = s.thumbQuality != null ? s.thumbQuality : 75;
  } catch (e) {
    el('image-settings-error').textContent = e.message || 'Failed to load image settings.';
  }
  updateBackfillStatus();
}
function closeImageSettingsPanel() {
  el('image-settings-overlay').classList.remove('open');
}

/**
 * Saves the Image Settings form via PATCH /api/paintings
 * { action: 'update-image-settings', ... } — takes effect on the very
 * next upload through any route, no redeploy needed (see
 * _imageSettings.js / _imageCompress.js).
 */
async function saveImageSettingsFromPanel() {
  const errEl  = el('image-settings-error');
  const succEl = el('image-settings-success');
  errEl.textContent = ''; succEl.textContent = '';

  const enabled      = el('img-settings-enabled').checked;
  const maxDimension = parseInt(el('img-settings-max-dimension').value, 10);
  const quality       = parseInt(el('img-settings-quality').value, 10);
  const thumbMaxDimension = parseInt(el('img-settings-thumb-max-dimension').value, 10);
  const thumbQuality      = parseInt(el('img-settings-thumb-quality').value, 10);

  const btn = el('image-settings-save-btn');
  btn.disabled = true; btn.textContent = 'Saving…';
  try {
    await apiFetch('/api/paintings', {
      method: 'PATCH',
      body:   JSON.stringify({ action: 'update-image-settings', enabled, maxDimension, quality, thumbMaxDimension, thumbQuality }),
    });
    succEl.textContent = 'Saved — applies to new uploads from now on.';
  } catch (e) {
    errEl.textContent = e.message || 'Failed to save image settings.';
  } finally {
    btn.disabled = false; btn.textContent = 'Save settings';
  }
}

/**
 * Reports how many of the CURRENTLY LOADED artworks' photos are missing a
 * thumbnail (thumbnails[i] null/absent for a given images[i]) — computed
 * client-side from the same `artworks` array the gallery already renders
 * from, no extra request needed. Drives both the status line and the
 * backfill button's enabled state in the Image Settings panel.
 */
function countMissingThumbnails() {
  let missing = 0;
  artworks.forEach(art => {
    const images = Array.isArray(art.images) ? art.images : [];
    const thumbs = Array.isArray(art.thumbnails) ? art.thumbnails : [];
    images.forEach((url, i) => { if (url && !thumbs[i]) missing++; });
  });
  return missing;
}

function updateBackfillStatus() {
  const statusEl = el('backfill-thumbnails-status');
  const btn      = el('backfill-thumbnails-btn');
  if (!statusEl || !btn) return;
  const missing = countMissingThumbnails();
  statusEl.textContent = missing > 0
    ? missing + ' photo(s) still need a thumbnail generated.'
    : 'All photos have thumbnails.';
  btn.disabled = missing === 0;
}

let backfillRunning = false;

/**
 * Drives PATCH /api/paintings { action: 'backfill-thumbnails' } — see
 * paintings.js for the server side. Loops the batched endpoint (default
 * 8 images per call, kept small so each request stays comfortably under
 * Vercel's serverless execution-time limit) until nothing's left,
 * showing running progress. This is what actually shrinks Blob Data
 * Transfer for the existing catalogue, not just new uploads — the whole
 * reason this button exists (see the project's data-transfer fix).
 */
async function runBackfillThumbnails() {
  if (backfillRunning) return;
  backfillRunning = true;
  const btn      = el('backfill-thumbnails-btn');
  const statusEl = el('backfill-thumbnails-status');
  if (btn) { btn.disabled = true; btn.textContent = 'Working…'; }

  try {
    let remaining      = Infinity;
    let totalProcessed = 0;

    while (remaining > 0) {
      const data = await apiFetch('/api/paintings', {
        method: 'PATCH',
        body:   JSON.stringify({ action: 'backfill-thumbnails', batchSize: 8 }),
      });
      totalProcessed += data.processed || 0;
      remaining        = data.remaining || 0;

      if (statusEl) {
        statusEl.textContent = remaining > 0
          ? 'Generating thumbnails… ' + totalProcessed + ' done, ' + remaining + ' remaining.'
          : 'Done — generated ' + totalProcessed + ' thumbnail(s).';
      }

      // Safety valve: if a batch makes no progress at all while work still
      // remains, every remaining image is failing (e.g. a since-deleted
      // blob) — stop rather than hammering the server in an endless loop.
      // paintings.js leaves a failed image's thumbnail as null, so it's
      // simply retried the next time this button is clicked.
      if ((data.processed || 0) === 0 && remaining > 0) {
        if (statusEl) statusEl.textContent += ' Some images could not be processed — please try again later.';
        break;
      }
    }

    await loadArtworks();
    renderGallery();
  } catch (e) {
    if (statusEl) statusEl.textContent = e.message || 'Backfill failed. Please try again.';
  } finally {
    backfillRunning = false;
    if (btn) btn.textContent = 'Regenerate thumbnails for existing photos';
    updateBackfillStatus();
  }
}

/* ─── ANALYTICS PANEL (admin) ─────────────────────────────────────────────── */
/* ─── ANALYTICS DASHBOARD (admin) ─────────────────────────────────────────── */
/* Reads GET /api/track?from=&to= (api/_analytics.js). "People" counts each
   visitor once per step; "times" counts every occurrence. Steps are in the
   order a buyer meets them. */
const FUNNEL_STEPS = [
  ['listing_view',   'Saw a listing'],
  ['listing_click',  'Tapped a photo'],
  ['size_select',    'Picked a size'],
  ['add_to_cart',    'Added to cart'],
  ['checkout_start', 'Started checkout'],
  ['shipping_calc',  'Got a postage quote'],
  ['purchase',       'Bought'],
];
const LISTING_COLUMNS = [
  ['listing_view', 'Seen'], ['listing_click', 'Taps'], ['size_select', 'Size'],
  ['add_to_cart', 'Cart'], ['checkout_start', 'Checkout'], ['purchase', 'Bought'],
];
const SOURCE_LABELS = { facebook: 'Facebook / Messenger', instagram: 'Instagram', google: 'Google', other: 'Other websites', direct: 'Direct / typed in' };
let analyticsRange = { preset: '30' };

function qldToday() { return new Date(Date.now() + 10 * 3600 * 1000).toISOString().slice(0, 10); }
function daysAgo(n) { return new Date(Date.now() + 10 * 3600 * 1000 - n * 86400000).toISOString().slice(0, 10); }
function fmtDay(d) { return new Date(d + 'T00:00:00Z').toLocaleDateString('en-AU', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' }); }

function analyticsQuery() {
  const r = analyticsRange;
  if (r.preset === 'all') return '';
  if (r.preset === 'custom') return '?from=' + r.from + '&to=' + r.to;
  return '?from=' + daysAgo(Number(r.preset) - 1) + '&to=' + qldToday();
}

function renderAnalyticsControls(body) {
  const bar = document.createElement('div'); bar.className = 'analytics-range';
  [['7', '7 days'], ['30', '30 days'], ['90', '90 days'], ['all', 'All time'], ['custom', 'Custom']].forEach(([key, label]) => {
    const b = document.createElement('button'); b.type = 'button'; b.textContent = label;
    b.className = 'analytics-range-btn' + (analyticsRange.preset === key ? ' active' : '');
    b.addEventListener('click', () => {
      if (key === 'custom') analyticsRange = { preset: 'custom', from: analyticsRange.from || daysAgo(29), to: analyticsRange.to || qldToday() };
      else analyticsRange = { preset: key };
      openAnalyticsPanel();
    });
    bar.appendChild(b);
  });
  body.appendChild(bar);
  if (analyticsRange.preset === 'custom') {
    const row = document.createElement('div'); row.className = 'analytics-custom';
    const from = document.createElement('input'); from.type = 'date'; from.value = analyticsRange.from; from.max = qldToday(); from.setAttribute('aria-label', 'From');
    const to   = document.createElement('input'); to.type = 'date';   to.value = analyticsRange.to;     to.max = qldToday();   to.setAttribute('aria-label', 'To');
    const go = document.createElement('button'); go.type = 'button'; go.className = 'analytics-range-btn'; go.textContent = 'Apply';
    go.addEventListener('click', () => {
      if (!from.value || !to.value || to.value < from.value) return;
      analyticsRange = { preset: 'custom', from: from.value, to: to.value }; openAnalyticsPanel();
    });
    row.append(from, document.createTextNode(' to '), to, go);
    body.appendChild(row);
  }
}

function analyticsHeading(body, text) {
  const h = document.createElement('p'); h.className = 'analytics-heading'; h.textContent = text; body.appendChild(h);
}

async function openAnalyticsPanel() {
  el('analytics-overlay').classList.add('open');
  const body = el('analytics-body');
  body.innerHTML = '';
  renderAnalyticsControls(body);
  const loading = document.createElement('p'); loading.className = 'analytics-note'; loading.textContent = 'Loading…';
  body.appendChild(loading);
  try {
    const data = await apiFetch('/api/track' + analyticsQuery());
    const a = data.analytics || {};
    loading.remove();

    const span = document.createElement('p'); span.className = 'analytics-note analytics-span';
    span.textContent = a.from ? fmtDay(a.from) + ' to ' + fmtDay(a.to) : 'No visits recorded yet.';
    body.appendChild(span);

    // Headline numbers
    const stats = document.createElement('div'); stats.className = 'analytics-stats';
    [['Visitors', a.visitors], ['Page views', a.pageViews], ['Bought', (a.events && a.events.purchase || {}).people]].forEach(([label, n]) => {
      const box = document.createElement('div'); box.className = 'analytics-stat';
      const num = document.createElement('span'); num.className = 'analytics-count'; num.textContent = (Number(n) || 0).toLocaleString();
      const lab = document.createElement('span'); lab.className = 'analytics-label'; lab.textContent = label;
      box.append(num, lab); stats.appendChild(box);
    });
    body.appendChild(stats);

    // Funnel
    analyticsHeading(body, 'Funnel (people, with total times)');
    let prev = null;
    FUNNEL_STEPS.forEach(([key, label], i) => {
      const step = (a.events && a.events[key]) || { count: 0, people: 0 };
      const row = document.createElement('div'); row.className = 'analytics-row';
      const name = document.createElement('span'); name.className = 'analytics-label'; name.textContent = (i + 1) + '. ' + label;
      const num  = document.createElement('span'); num.className = 'analytics-count';
      num.textContent = step.people.toLocaleString();
      const times = document.createElement('span'); times.className = 'analytics-times'; times.textContent = step.count.toLocaleString() + ' times';
      num.appendChild(times);
      row.append(name, num);
      if (prev !== null && prev > 0) {
        const pct = document.createElement('span'); pct.className = 'analytics-pct';
        pct.textContent = Math.round((step.people / prev) * 100) + '% of the people in the step before';
        row.appendChild(pct);
      }
      body.appendChild(row);
      prev = step.people;
    });

    // Traffic sources
    analyticsHeading(body, 'Where visitors came from');
    const srcTable = document.createElement('table'); srcTable.className = 'analytics-table';
    srcTable.innerHTML = '<thead><tr><th>Source</th><th>Visitors</th><th>Page views</th></tr></thead>';
    const srcBody = document.createElement('tbody');
    Object.entries(a.sources || {}).sort((x, y) => y[1].people - x[1].people).forEach(([key, v]) => {
      const tr = document.createElement('tr');
      [SOURCE_LABELS[key] || key, v.people.toLocaleString(), v.views.toLocaleString()].forEach(t => { const td = document.createElement('td'); td.textContent = t; tr.appendChild(td); });
      srcBody.appendChild(tr);
    });
    srcTable.appendChild(srcBody); body.appendChild(srcTable);

    // Per listing
    analyticsHeading(body, 'Each listing (people, with total times)');
    const ids = Object.keys(a.listings || {});
    if (!ids.length) {
      const none = document.createElement('p'); none.className = 'analytics-note'; none.textContent = 'No listing activity in this period.'; body.appendChild(none);
    } else {
      const wrap = document.createElement('div'); wrap.className = 'analytics-table-wrap';
      const table = document.createElement('table'); table.className = 'analytics-table analytics-listings';
      const head = document.createElement('tr');
      ['Listing', ...LISTING_COLUMNS.map(c => c[1])].forEach(t => { const th = document.createElement('th'); th.textContent = t; head.appendChild(th); });
      const thead = document.createElement('thead'); thead.appendChild(head); table.appendChild(thead);
      const tbody = document.createElement('tbody');
      const people = (l, k) => (l[k] && l[k].people) || 0;
      ids.sort((x, y) => people(a.listings[y], 'listing_view') - people(a.listings[x], 'listing_view') || people(a.listings[y], 'listing_click') - people(a.listings[x], 'listing_click'))
        .forEach(id => {
          const l = a.listings[id];
          const art = artworks.find(w => String(w.id) === id);
          const tr = document.createElement('tr');
          const name = document.createElement('td');
          name.textContent = art ? art.title : 'Removed listing';
          tr.appendChild(name);
          LISTING_COLUMNS.forEach(([key]) => {
            const td = document.createElement('td');
            const v = l[key];
            if (v && v.count) {
              td.textContent = v.people.toLocaleString();
              const t = document.createElement('span'); t.className = 'analytics-times'; t.textContent = v.count.toLocaleString(); td.appendChild(t);
            } else td.textContent = '–';
            tr.appendChild(td);
          });
          tbody.appendChild(tr);
        });
      table.appendChild(tbody); wrap.appendChild(table); body.appendChild(wrap);
    }

    const note = document.createElement('p'); note.className = 'analytics-note';
    note.textContent = 'People are counted once per step, using an anonymous id kept in their browser, so someone tapping a photo 10 times counts as 1 person. ' +
      '"Seen" means at least half the card was on screen for a second. Your own visits while signed in are not counted. Dates are Queensland time.';
    body.appendChild(note);

    const t = data.totals || {};
    if (Object.values(t).some(Number)) {
      const old = document.createElement('p'); old.className = 'analytics-note';
      old.textContent = 'Older running totals (counted before this dashboard, every event, not people): photo taps ' + (t.listing_click || 0) +
        ', sizes ' + (t.size_select || 0) + ', added to cart ' + (t.add_to_cart || 0) + ', checkouts ' + (t.checkout_start || 0) +
        ', postage quotes ' + (t.shipping_calc || 0) + ', purchases ' + (t.purchase_confirmed || 0) + '.';
      body.appendChild(old);
    }
  } catch (e) {
    loading.textContent = e.message || 'Could not load analytics.';
  }
}
function closeAnalyticsPanel() { el('analytics-overlay').classList.remove('open'); }

async function renderOrders() {
  const body = el('orders-panel-body');
  body.innerHTML = '<div class="orders-loading">Loading orders…</div>';
  try {
    const data   = await apiFetch('/api/get-orders');
    const orders = data.orders || [];
    if (orders.length === 0) { body.innerHTML = '<div class="orders-empty">No orders yet.</div>'; return; }

    const frag = document.createDocumentFragment();
    orders.forEach(order => {
      const card = document.createElement('div'); card.className = 'order-card';
      const head = document.createElement('div'); head.className = 'order-card-head';
      const idEl = document.createElement('span'); idEl.className = 'order-card-id'; idEl.textContent = 'Order ' + (order.orderNumber || order.orderId);
      const dateEl = document.createElement('span'); dateEl.className = 'order-card-date';
      dateEl.textContent = order.ts
        ? new Date(order.ts).toLocaleString('en-AU', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' })
        : '—';
      head.appendChild(idEl); head.appendChild(dateEl);

      const cardBody = document.createElement('div'); cardBody.className = 'order-card-body';
      const worksLabel = document.createElement('div'); worksLabel.className = 'order-section-label'; worksLabel.textContent = 'Works Sold';
      cardBody.appendChild(worksLabel);
      (order.items || []).forEach(item => {
        const row = document.createElement('div'); row.className = 'order-item-row';
        const t = document.createElement('span'); t.className = 'order-item-title'; t.textContent = item.title;
        const p = document.createElement('span'); p.className = 'order-item-price'; p.textContent = 'AUD $' + Number(item.price).toLocaleString();
        row.appendChild(t); row.appendChild(p); cardBody.appendChild(row);
      });

      const postageRow = document.createElement('div'); postageRow.className = 'order-postage-row';
      const pl = document.createElement('span'); pl.textContent = order.postageName || 'Postage';
      const pp = document.createElement('span'); pp.textContent = 'AUD $' + Number(order.postagePrice).toFixed(2);
      postageRow.appendChild(pl); postageRow.appendChild(pp); cardBody.appendChild(postageRow);

      const totalRow = document.createElement('div'); totalRow.className = 'order-total-row';
      const tl = document.createElement('span'); tl.className = 'order-total-label'; tl.textContent = 'Total Charged';
      const ta = document.createElement('span'); ta.className = 'order-total-amount'; ta.textContent = 'AUD $' + Number(order.grandTotal).toFixed(2);
      totalRow.appendChild(tl); totalRow.appendChild(ta); cardBody.appendChild(totalRow);

      const custLabel = document.createElement('div'); custLabel.className = 'order-section-label'; custLabel.textContent = 'Customer';
      cardBody.appendChild(custLabel);
      const custGrid = document.createElement('div'); custGrid.className = 'order-detail-grid';
      const c = order.customer || {};
      [['Name', (c.firstName || '') + ' ' + (c.lastName || '')], ['Email', c.email || '—'], ['Phone', c.phone || '—']].forEach(([key, val]) => {
        const k = document.createElement('span'); k.className = 'order-detail-key'; k.textContent = key;
        const v = document.createElement('span'); v.className = 'order-detail-val';
        if (key === 'Email' && c.email) { const a = document.createElement('a'); a.href = 'mailto:' + c.email; a.textContent = c.email; v.appendChild(a); }
        else v.textContent = val;
        custGrid.appendChild(k); custGrid.appendChild(v);
      });
      cardBody.appendChild(custGrid);

      const shipLabel = document.createElement('div'); shipLabel.className = 'order-section-label'; shipLabel.textContent = 'Ship To';
      cardBody.appendChild(shipLabel);
      const shipGrid = document.createElement('div'); shipGrid.className = 'order-detail-grid';
      const s = order.shipping || {};
      [['Address', s.address || '—'], ['City', s.city || '—'], ['State', s.state || '—'], ['Postcode', s.postcode || '—'], ['Country', s.country || '—']].forEach(([key, val]) => {
        const k = document.createElement('span'); k.className = 'order-detail-key'; k.textContent = key;
        const v = document.createElement('span'); v.className = 'order-detail-val'; v.textContent = val;
        shipGrid.appendChild(k); shipGrid.appendChild(v);
      });
      cardBody.appendChild(shipGrid);

      card.appendChild(head); card.appendChild(cardBody); frag.appendChild(card);
    });

    el('orders-panel-body').innerHTML = '';
    el('orders-panel-body').appendChild(frag);
  } catch (e) {
    el('orders-panel-body').innerHTML = '<div class="orders-empty">Could not load orders. Please try again.</div>';
    console.error('renderOrders error:', e);
  }
}

/* ─── POSTAGE ─────────────────────────────────────────────────────────────── */

/**
 * Returns the currently selected destination country's ISO2 code and
 * display name from the country dropdown. Defaults to AU if not found.
 */
function getSelectedCountry() {
  const select = el('country');
  if (!select) return { code: 'AU', name: 'Australia' };
  const opt = select.options[select.selectedIndex];
  return { code: select.value || 'AU', name: opt ? opt.text : 'Australia' };
}

/**
 * Updates the postage section's intro copy based on the selected
 * destination country. AusPost's international PAC API quotes by
 * country + weight only — no postcode is used or required for
 * international destinations. The domestic postcode itself lives in the
 * shipping address section above (#postcode) — the postage section no
 * longer has its own duplicate postcode field, it just reads that one.
 *
 * Called when the country dropdown changes, and once when checkout opens
 * so the section reflects whatever was already selected.
 */
function preselectCountryFromBrowser() {
  const select = el('country');
  if (!select) return;
  const langs = (navigator.languages && navigator.languages.length) ? navigator.languages : [navigator.language];
  for (const tag of langs) {
    const m = /^[a-z]{2,3}[-_]([A-Za-z]{2})\b/.exec(tag || '');
    if (!m) continue;
    const code = m[1].toUpperCase();
    const opt = Array.from(select.options).find(o => o.value === code && !o.disabled);
    if (opt) {
      select.value = code;
      updatePostageSectionForCountry();
      return;
    }
  }
}

function updatePostageSectionForCountry() {
  const { code, name } = getSelectedCountry();
  const isIntl = code !== 'AU';

  const intro = el('postage-intro');
  if (intro) {
    intro.textContent = (cart.length > 0 && cart.every(shipsFreeInCart))
      ? 'Shipping is free for this order.'
      : isIntl
      ? 'Postage to ' + name + ' is calculated automatically from Australia Post international rates.'
      : 'Shipping options appear automatically once you enter your postcode in the shipping address above.';
  }

  // Clear any previous quotes — the destination has changed
  lastPostageKey = null;
  selectedPostage = null;
  selectedGelatoPostage = null;
  const resultEl = el('postage-result');
  if (resultEl) resultEl.innerHTML = '';
  const gelatoResultEl = el('gelato-postage-result');
  if (gelatoResultEl) gelatoResultEl.innerHTML = '';
  updateGelatoPostageVisibility();
  updateOrderSummary();
  scheduleAutoPostage();   // no-op unless checkout is open with items in the cart
}

/**
 * Renders the AusPost service list into #postage-result — extracted
 * unchanged from the original single-quote implementation so
 * calculatePostage() can call it alongside the Gelato render below.
 */
function renderAusPostServices(data, resultEl, isIntl, countryName, postcode, itemCount, printCount = 0) {
  if (data.services && data.services.length > 0) {
    selectedPostage = null;
    const servicesWrap = document.createElement('div'); servicesWrap.className = 'postage-services';
    const note = document.createElement('p'); note.className = 'postage-note';
    note.textContent = isIntl
      ? 'International postage from Airlie Beach to ' + countryName + (itemCount > 1 ? ' — combined rate for ' + itemCount + ' parcels' : '') + '. Select a service:'
      : (itemCount === 1
          ? 'Postage from Airlie Beach (4802) to ' + postcode + '. Select a service:'
          : 'Postage from Airlie Beach (4802) to ' + postcode + ' — combined rate for ' + itemCount + ' parcels. Select a service:');
    servicesWrap.appendChild(note);

    data.services.forEach((s, i) => {
      const label = document.createElement('label');
      label.className = 'postage-service postage-service-selectable'; label.htmlFor = 'postage-option-' + i;
      const radio = document.createElement('input');
      radio.type = 'radio'; radio.name = 'postage-option'; radio.id = 'postage-option-' + i;
      radio.value = i; radio.className = 'postage-radio';
      radio.addEventListener('change', () => {
        selectedPostage = { name: s.name, price: s.price, quoteId: s.quoteId };
        updateOrderSummary(); el('payment-error').style.display = 'none';
      });
      const nameSpan = document.createElement('span'); nameSpan.className = 'postage-service-name'; nameSpan.textContent = s.name;
      const detailsSpan = document.createElement('span'); detailsSpan.className = 'postage-service-details';
      if (s.deliveryTime) { const d = document.createElement('span'); d.className = 'postage-delivery'; d.textContent = s.deliveryTime; detailsSpan.appendChild(d); }
      const priceSpan = document.createElement('span'); priceSpan.className = 'postage-price'; priceSpan.textContent = 'AUD $' + s.price.toFixed(2); priceSpan.appendChild(usdSpan(s.price));
      detailsSpan.appendChild(priceSpan);
      label.appendChild(radio); label.appendChild(nameSpan); label.appendChild(detailsSpan);
      servicesWrap.appendChild(label);
    });

    // Tick the first option (Parcel Post, or Standard overseas: postage.js
    // lists the standard service first) so buyers needn't choose to pay.
    const firstRadio = servicesWrap.querySelector('.postage-radio');
    if (firstRadio) {
      firstRadio.checked = true;
      const s0 = data.services[0];
      selectedPostage = { name: s0.name, price: s0.price, quoteId: s0.quoteId };
      updateOrderSummary();
    }

    const disclaimer = document.createElement('p'); disclaimer.className = 'postage-disclaimer';
    disclaimer.textContent = isIntl
      ? (getSelectedCountry().code === 'US'
          ? 'Any US import duties and clearance fees are prepaid by Michael when your order ships, so there is nothing extra to pay on delivery. Michael will confirm and dispatch once payment is received.'
          : 'International shipments may be subject to customs duties or import taxes charged by the destination country — these are the responsibility of the buyer and are not included in the price shown. Michael will confirm and dispatch once payment is received.')
      : (itemCount === 1
          ? (printCount > 1
              ? 'Your prints are packed and sent together in one parcel, so you pay postage once. Michael will confirm and dispatch once payment is received.'
              : 'Selected postage will be added to your total. Michael will confirm and dispatch once payment is received.')
          : 'Combined postage for ' + itemCount + ' parcels' + (printCount > 1 ? ', with your prints packed together in one' : '') + '. Each parcel is carefully packaged and dispatched once payment is received.');
    servicesWrap.appendChild(disclaimer);
    resultEl.innerHTML = ''; resultEl.appendChild(servicesWrap);
  } else {
    selectedPostage = null;
    resultEl.innerHTML = '<p class="postage-error">' + (data.message || 'No postage options found. Please <a href="#contact" class="postage-contact-link">contact Michael</a> for a quote.') + '</p>';
  }
}

/**
 * Renders the Gelato print-shipping service list into
 * #gelato-postage-result — same visual pattern and radio-button
 * behaviour as the AusPost list, but with its own radio group name
 * (gelato-postage-option) so a selection in one block never clears a
 * selection in the other, and it updates selectedGelatoPostage instead
 * of selectedPostage.
 */
function renderGelatoServices(data, resultEl) {
  if (data.gelatoServices && data.gelatoServices.length > 0) {
    selectedGelatoPostage = null;
    const servicesWrap = document.createElement('div'); servicesWrap.className = 'postage-services';
    const note = document.createElement('p'); note.className = 'postage-note';
    note.textContent = 'Print shipping via Gelato — select a service:';
    servicesWrap.appendChild(note);

    data.gelatoServices.forEach((s, i) => {
      const label = document.createElement('label');
      label.className = 'postage-service postage-service-selectable'; label.htmlFor = 'gelato-postage-option-' + i;
      const radio = document.createElement('input');
      radio.type = 'radio'; radio.name = 'gelato-postage-option'; radio.id = 'gelato-postage-option-' + i;
      radio.value = i; radio.className = 'postage-radio';
      radio.addEventListener('change', () => {
        selectedGelatoPostage = { name: s.name, price: s.price, quoteId: s.quoteId };
        updateOrderSummary(); el('payment-error').style.display = 'none';
      });
      const nameSpan = document.createElement('span'); nameSpan.className = 'postage-service-name'; nameSpan.textContent = s.name;
      const detailsSpan = document.createElement('span'); detailsSpan.className = 'postage-service-details';
      if (s.deliveryTime) { const d = document.createElement('span'); d.className = 'postage-delivery'; d.textContent = s.deliveryTime; detailsSpan.appendChild(d); }
      const priceSpan = document.createElement('span'); priceSpan.className = 'postage-price'; priceSpan.textContent = 'AUD $' + s.price.toFixed(2); priceSpan.appendChild(usdSpan(s.price));
      detailsSpan.appendChild(priceSpan);
      label.appendChild(radio); label.appendChild(nameSpan); label.appendChild(detailsSpan);
      servicesWrap.appendChild(label);
    });

    const disclaimer = document.createElement('p'); disclaimer.className = 'postage-disclaimer';
    disclaimer.textContent = 'Produced and shipped directly by Gelato from whichever facility is closest to you — a separate parcel from any original paintings in your order.';
    servicesWrap.appendChild(disclaimer);
    resultEl.innerHTML = ''; resultEl.appendChild(servicesWrap);
  } else {
    selectedGelatoPostage = null;
    resultEl.innerHTML = '<p class="postage-error">' + (data.gelatoMessage || 'No print shipping options found. Please <a href="#contact" class="postage-contact-link">contact Michael</a> for a quote.') + '</p>';
  }
}

/**
 * Automatic shipping calculation (Task 9). Shipping is now quoted as soon as
 * the buyer has typed enough — a complete postcode for domestic orders, a
 * chosen country for international ones, plus name/address/city for print
 * (Gelato) items, which Gelato needs to quote. The old Calculate button has
 * been removed; pressing Enter in the postcode field still forces a quote.
 *
 *   postageRequestSeq — only the latest request may render, so a slow reply
 *                        for an older postcode can't overwrite a newer quote.
 *   lastPostageKey     — fingerprint of what was last quoted; identical inputs
 *                        aren't re-quoted, and when the inputs change any
 *                        previously selected quote is cleared immediately so
 *                        a stale quote can never be paid against.
 */
let postageRequestSeq = 0;
let lastPostageKey    = null;
let autoPostageTimer  = null;

function checkoutIsOpen() {
  const m = document.getElementById('checkout-modal');
  return !!(m && m.classList.contains('open'));
}

function currentPostageKey() {
  const { code } = getSelectedCountry();
  const hasGelato = cart.some(a => a.source === 'gelato');
  // International Australia Post quotes are by country + weight only, so the
  // postcode only matters for domestic orders and for print (Gelato) items.
  const postcodeMatters = code === 'AU' || hasGelato;
  const parts = [code, postcodeMatters ? fieldVal('postcode') : '', cart.map(a => a.id).sort().join(',')];
  if (hasGelato) parts.push(fieldVal('first-name'), fieldVal('last-name'), fieldVal('address'), fieldVal('city'), fieldVal('state'));
  return JSON.stringify(parts);
}

function scheduleAutoPostage() {
  if (!checkoutIsOpen() || cart.length === 0) return;

  if (currentPostageKey() !== lastPostageKey) {
    // Inputs changed since the last quote — drop the old quote and options.
    if (selectedPostage || selectedGelatoPostage || lastPostageKey) {
      selectedPostage = null; selectedGelatoPostage = null;
      const r1 = el('postage-result'); if (r1) r1.innerHTML = '';
      const r2 = el('gelato-postage-result'); if (r2) r2.innerHTML = '';
      updateOrderSummary();
    }
  }
  clearTimeout(autoPostageTimer);
  autoPostageTimer = setTimeout(() => { calculatePostage({ auto: true }); }, 600);
}

async function calculatePostage(opts) {
  const auto = !!(opts && opts.auto);
  if (auto && (!checkoutIsOpen() || cart.length === 0)) return;
  const { code: countryCode, name: countryName } = getSelectedCountry();
  const isIntl        = countryCode !== 'AU';
  const resultEl       = el('postage-result');
  const gelatoResultEl = el('gelato-postage-result');

  // Free-shipping items are never quoted; if nothing else needs postage,
  // there's nothing to fetch (the order summary already shows "Free").
  const auspostItems    = cart.filter(a => a.source !== 'gelato' && !shipsFreeInCart(a));
  const gelatoCartItems = cart.filter(a => a.source === 'gelato');
  if (auspostItems.length === 0 && gelatoCartItems.length === 0) {
    resultEl.innerHTML = '';
    return;
  }

  // ── Domestic: postcode required (only when the cart has non-Gelato items) ─
  // Read straight from the shipping-address postcode field (#postcode) —
  // there is no separate postage-only postcode input anymore, so the buyer
  // only ever has to type their postcode once.
  let postcode = '';
  if (auspostItems.length > 0 && !isIntl) {
    postcode = el('postcode').value.trim();
    if (auto && !/^[0-9]{4}$/.test(postcode)) return;   // still typing — stay quiet
    if (!postcode || !/^[0-9]{4}$/.test(postcode)) {
      resultEl.innerHTML = '<p class="postage-error">Please enter a valid 4-digit postcode in your shipping address above.</p>';
      el('postcode').focus();
      return;
    }
  }

  if (auspostItems.length > 0) {
    const itemsMissingDimensions = auspostItems.filter(a => !a.shipping || !a.shipping.weight || a.shipping.weight <= 0);
    if (itemsMissingDimensions.length > 0) {
      const names = itemsMissingDimensions.map(a => '"' + a.title + '"').join(', ');
      resultEl.innerHTML =
        '<p class="postage-error">Shipping dimensions are not set for ' + names + '. ' +
        'Please <a href="#contact" class="postage-contact-link">contact Michael</a> for a postage quote.</p>';
      return;
    }
  }

  // Prints (Original Print listings) are packed and sent together, so
  // postage.js charges them once, at the biggest print's price. Paintings
  // each travel in their own parcel.
  const items = auspostItems.map(a => ({
    weight: a.shipping.weight, length: a.shipping.length,
    width:  a.shipping.width,  height: a.shipping.height,
    isPrint: a.source === 'original-print',
  }));
  const printCount  = items.filter(i => i.isPrint).length;
  const parcelCount = items.length - printCount + (printCount > 0 ? 1 : 0);

  // ── Gelato: build gelatoItems + a recipient from the already-filled
  // checkout form fields (Part 6.2) — no new address fields needed.
  let gelatoItems = [];
  let recipient   = null;
  if (gelatoCartItems.length > 0) {
    gelatoItems = gelatoCartItems.map(a => ({ productUid: a.gelatoProductUid, quantity: 1 }));
    recipient = {
      firstName:    fieldVal('first-name'),
      lastName:     fieldVal('last-name'),
      addressLine1: fieldVal('address'),
      city:         fieldVal('city'),
      postCode:     fieldVal('postcode'),
      state:        fieldVal('state'),
      countryCode,
      email:        fieldVal('email'),
      phone:        fieldVal('phone'),
    };
  }

  // Auto mode: print shipping needs the buyer's name and address first.
  if (auto && gelatoCartItems.length > 0) {
    const need = ['first-name', 'last-name', 'address', 'city', 'postcode'];
    if (need.some(id => !fieldVal(id))) {
      gelatoResultEl.innerHTML = '<p class="postage-loading">Complete your name and address above to see print shipping options.</p>';
      return;
    }
  }
  // Auto mode: don't re-quote identical inputs.
  const quoteKey = currentPostageKey();
  if (auto && quoteKey === lastPostageKey) return;
  lastPostageKey = quoteKey;

  const mySeq = ++postageRequestSeq;
  trackEvent('shipping_calc');
  if (auspostItems.length > 0) {
    const parcelWord = parcelCount === 1 ? 'parcel' : (parcelCount + ' parcels');
    resultEl.innerHTML = '<p class="postage-loading">Fetching ' + (isIntl ? 'international ' : '') + 'rates from Australia Post for ' + parcelWord + '…</p>';
  } else {
    resultEl.innerHTML = '';
  }
  if (gelatoCartItems.length > 0) {
    gelatoResultEl.innerHTML = '<p class="postage-loading">Fetching print shipping rates from Gelato…</p>';
  }

  try {
    const requestBody = {};
    if (auspostItems.length > 0) {
      Object.assign(requestBody, isIntl ? { toCountry: countryCode, items } : { toPostcode: postcode, items });
    }
    if (gelatoItems.length > 0) {
      requestBody.gelatoItems = gelatoItems;
      requestBody.recipient   = recipient;
    }

    const data = await apiFetch('/api/postage', {
      method: 'POST',
      body:   JSON.stringify(requestBody),
    });
    if (mySeq !== postageRequestSeq) return;   // a newer request superseded this one

    if (auspostItems.length > 0) {
      renderAusPostServices(data, resultEl, isIntl, countryName, postcode, parcelCount, printCount);
    }
    if (gelatoCartItems.length > 0) {
      renderGelatoServices(data, gelatoResultEl);
    }
  } catch (e) {
    if (mySeq !== postageRequestSeq) return;
    lastPostageKey = null;   // let the buyer retry the same inputs
    if (auspostItems.length > 0) {
      resultEl.innerHTML = '<p class="postage-error">Could not calculate postage. Please <a href="#contact" class="postage-contact-link">contact Michael</a> for a shipping quote.</p>';
    }
    if (gelatoCartItems.length > 0) {
      gelatoResultEl.innerHTML = '<p class="postage-error">Could not calculate print shipping. Please <a href="#contact" class="postage-contact-link">contact Michael</a> for a shipping quote.</p>';
    }
  } finally {
    /* nothing to reset — shipping now calculates automatically */
  }
}

/* ─── CONTACT FORM ────────────────────────────────────────────────────────── */
// Fills the form's country list from the checkout's, so there's one list to
// maintain. Starts on whatever preselectCountryFromBrowser() chose there.
function initContactCountry() {
  const source = el('country');
  const target = el('contact-country');
  if (!source || !target) return;
  target.innerHTML = source.innerHTML;
  target.value = source.value;
}

// Which optional groups each enquiry type shows. Twin of the per-type rules in
// api/contact.js. Name, email, country and message are on every type.
const ENQUIRY_FIELD_GROUPS = {
  commission: ['contact-commission-fields'],
  shipping:   ['contact-painting-group', 'contact-postcode-group'],
  artwork:    [],
  other:      [],
};
const ALL_ENQUIRY_GROUPS = ['contact-commission-fields', 'contact-painting-group', 'contact-postcode-group'];

function updateEnquiryFields() {
  const type = el('contact-enquiry-type').value;
  el('contact-fields').hidden = !type;
  const groups = ENQUIRY_FIELD_GROUPS[type] || [];
  ALL_ENQUIRY_GROUPS.forEach(function(id) { el(id).hidden = !groups.includes(id); });
  // The structured fields carry these two types, so the message is extra detail.
  const messageOptional = type === 'commission' || type === 'shipping';
  el('contact-message-label').textContent = messageOptional ? 'Message (optional)' : 'Message';
  el('contact-country-label').textContent = type === 'shipping' ? 'Destination country' : 'Country';
  el('contact-form-error').textContent = '';
}

// Lets a link or button open the form on the right type.
function setEnquiryType(type) {
  if (!Object.hasOwn(ENQUIRY_FIELD_GROUPS, type)) return;
  el('contact-enquiry-type').value = type;
  updateEnquiryFields();
}

async function submitContactForm() {
  const errEl  = el('contact-form-error');
  const succEl = el('contact-form-success');
  const btn    = el('contact-form-btn');
  try {
    const enquiryType = el('contact-enquiry-type').value;
    const name     = el('contact-name').value.trim();
    const email    = el('contact-email').value.trim();
    const country  = el('contact-country').value;
    const message  = el('contact-message').value.trim();
    const body = { enquiryType, name, email, country, message };
    errEl.textContent = ''; succEl.textContent = '';
    if (!name)    { errEl.textContent = 'Please enter your name.'; return; }
    if (!email || !validEmail(email)) { errEl.textContent = 'Please enter a valid email address.'; return; }
    if (!country) { errEl.textContent = 'Please choose your country.'; return; }
    if (enquiryType === 'commission') {
      body.subject  = el('contact-subject').value.trim();
      body.size     = el('contact-size').value.trim();
      body.budget   = el('contact-budget').value;
      body.timeline = el('contact-timeline').value;
      if (!body.subject) { errEl.textContent = 'Please enter a subject or reference painting.'; return; }
    } else if (enquiryType === 'shipping') {
      body.painting = el('contact-painting').value.trim();
      body.postcode = el('contact-postcode').value.trim();
      if (!body.painting) { errEl.textContent = 'Please tell us which painting.'; return; }
      // Not every country uses postcodes, so it's only required for Australia.
      if ((country === 'AU' || body.postcode) && !validPostcode(body.postcode, country)) {
        errEl.textContent = 'Please enter a valid postcode.'; return;
      }
    } else if (!message) {
      errEl.textContent = 'Please enter a message.'; return;
    }
    btn.disabled = true; btn.textContent = 'Sending…';
    const data = await apiFetch('/api/contact', { method: 'POST', body: JSON.stringify(body) });
    if (data.fallback) { errEl.innerHTML = data.error + ' — <a href="mailto:michael.p.vanblerk@gmail.com" style="color:#f5a0a0;">michael.p.vanblerk@gmail.com</a>'; return; }
    succEl.textContent = 'Message sent — Michael will be in touch soon.';
    ['contact-name', 'contact-email', 'contact-subject', 'contact-size', 'contact-budget', 'contact-timeline', 'contact-painting', 'contact-postcode', 'contact-message'].forEach(function(id) { el(id).value = ''; });
  } catch (e) {
    errEl.textContent = e.message || 'Message could not be sent. Please email Michael directly.';
  } finally { btn.disabled = false; btn.textContent = 'Send message'; }
}

/* ─── NEWSLETTER SIGNUP POPUP ─────────────────────────────────────────────── */

// localStorage key — once a visitor sees the popup (submits OR dismisses it),
// it never shows again on that device. Using localStorage rather than
// sessionStorage so the dismissal persists across future visits, not just
// the current tab session.
const NEWSLETTER_SEEN_KEY = 'atelier_newsletter_seen';

// Delay before showing the popup to a new visitor, in milliseconds.
// Long enough that it doesn't feel like an ambush the instant the page loads.
const NEWSLETTER_POPUP_DELAY_MS = 4000;

function hasSeenNewsletterPopup() {
  try { return localStorage.getItem(NEWSLETTER_SEEN_KEY) === '1'; }
  catch { return true; } // if localStorage is blocked, err on the side of not nagging
}

function markNewsletterPopupSeen() {
  try { localStorage.setItem(NEWSLETTER_SEEN_KEY, '1'); } catch {}
}

function openNewsletterPopup() {
  const overlay = el('newsletter-overlay');
  if (!overlay) return;
  overlay.classList.add('open');
}

function closeNewsletterPopup() {
  const overlay = el('newsletter-overlay');
  if (overlay) overlay.classList.remove('open');
  markNewsletterPopupSeen();
}

/**
 * Schedules the newsletter popup to appear after a delay, but only for
 * visitors who haven't seen it before (tracked in localStorage) and only
 * once the admin login modal, checkout, or add-painting panel aren't
 * already open (avoids an awkward double-modal situation).
 */
function scheduleNewsletterPopup() {
  if (hasSeenNewsletterPopup()) return;
  if (isAdmin) return; // never show the marketing popup to the site owner

  setTimeout(() => {
    // Don't interrupt if the visitor already has another modal open
    const anyModalOpen = [
      'checkout-modal', 'cart-panel', 'login-overlay', 'add-panel',
      'orders-panel', 'confirm-overlay', 'lightbox-overlay',
    ].some(id => {
      const elToCheck = el(id);
      return elToCheck && (elToCheck.classList.contains('open') || elToCheck.classList.contains('visible'));
    });
    if (anyModalOpen || hasSeenNewsletterPopup()) return;

    openNewsletterPopup();
  }, NEWSLETTER_POPUP_DELAY_MS);
}

async function submitNewsletterSignup() {
  const errEl  = el('newsletter-error');
  const succEl = el('newsletter-success');
  const btn    = el('newsletter-submit-btn');

  const name  = el('newsletter-name').value.trim();
  const email = el('newsletter-email').value.trim();

  errEl.textContent = ''; succEl.textContent = '';

  if (!name)  { errEl.textContent = 'Please enter your name.'; return; }
  if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    errEl.textContent = 'Please enter a valid email address.'; return;
  }

  btn.disabled = true; btn.textContent = 'Joining…';

  try {
    const data = await apiFetch('/api/contact', {
      method: 'POST',
      body:   JSON.stringify({ type: 'newsletter', name, email }),
    });

    if (data.fallback) {
      errEl.textContent = data.error || 'Sign-up could not be completed right now.';
      return;
    }

    succEl.textContent = "You're on the list — thank you!";
    el('newsletter-name').value  = '';
    el('newsletter-email').value = '';
    markNewsletterPopupSeen();

    // Close the popup shortly after showing the success message
    setTimeout(closeNewsletterPopup, 1500);

  } catch (e) {
    errEl.textContent = e.message || 'Sign-up could not be completed. Please try again.';
  } finally {
    btn.disabled = false; btn.textContent = 'Join the mailing list';
  }
}

/* ─── SQUARE ──────────────────────────────────────────────────────────────── */
async function initSquare() {
  if (!window.Square) { showPaymentError('Square failed to load. Check your connection.'); return; }
  try {
    const cfg      = window.SQUARE_CONFIG;
    squarePayments = window.Square.payments(cfg.applicationId, cfg.locationId);
    squareCard     = await squarePayments.card();
    await squareCard.attach('#card-container');
  } catch (e) {
    console.error('Square init error:', e);
    el('card-container').textContent = '⚠️ Payment form could not load. Check your Square credentials in square-config.js.';
  }
  // Wallets are optional extras — they never block or break the card form.
  try { await initWallets(); } catch (e) { console.warn('Wallet init skipped:', e); }
}

/* ─── DIGITAL WALLETS (Apple Pay / Google Pay) ────────────────────────────── */
let walletPaymentRequest = null;
let walletApplePay       = null;
let walletGooglePay      = null;
// Afterpay has its own payment request: it must ask for a delivery contact,
// which Apple Pay and Google Pay shouldn't.
let afterpayPaymentRequest = null;
let walletAfterpay         = null;
const AFTERPAY_MIN = 1, AFTERPAY_MAX = 2000;   // AUD, Square's limits for Australia
const WALLET_LABEL = 'Airlie Beach Art';

/** Artwork total plus whichever postage quotes are selected (same maths as buildOrderSummary). */
function getGrandTotal() {
  const artworkTotal = cart.reduce((s, i) => s + i.price, 0);
  const sources      = getCartSources();
  const postageTotal = (sources.has('auspost') && selectedPostage ? selectedPostage.price : 0) +
                       (sources.has('gelato')  && selectedGelatoPostage ? selectedGelatoPostage.price : 0);
  return artworkTotal + postageTotal;
}

/** Keeps the amount shown on the Apple Pay / Google Pay sheet in step with the order total. */
function syncWalletTotal() {
  if (walletPaymentRequest) {
    try {
      walletPaymentRequest.update({ total: { amount: getGrandTotal().toFixed(2), label: WALLET_LABEL } });
    } catch (e) { console.warn('Wallet total update failed:', e); }
  }
  syncAfterpay();
}

/** The total to give Afterpay, kept inside its range (the button is hidden outside it). */
function afterpayAmount() {
  return Math.min(Math.max(getGrandTotal(), AFTERPAY_MIN), AFTERPAY_MAX).toFixed(2);
}

/** Shows the Afterpay button only when the real total is within $1 to $2,000. */
function syncAfterpay() {
  const btn = el('afterpay-button'), note = el('afterpay-note');
  if (!btn || !note) return;
  const total = getGrandTotal();
  const inRange = total >= AFTERPAY_MIN && total <= AFTERPAY_MAX;
  btn.classList.toggle('hidden', !walletAfterpay || !inRange);
  note.classList.toggle('hidden', !walletAfterpay || inRange);
  if (afterpayPaymentRequest && inRange) {
    try { afterpayPaymentRequest.update({ total: { amount: total.toFixed(2), label: WALLET_LABEL } }); }
    catch (e) { console.warn('Afterpay total update failed:', e); }
  }
}

/**
 * Sets up Apple Pay and Google Pay through Square's Web Payments SDK. Each
 * is only revealed if the SDK reports it's usable on this device/browser
 * (Apple Pay: Safari with a card in Wallet; Google Pay: supported browsers),
 * so everyone else just sees the card form.
 */
async function initWallets() {
  if (!squarePayments) return;
  walletPaymentRequest = squarePayments.paymentRequest({
    countryCode:  'AU',
    currencyCode: 'AUD',
    total: { amount: Math.max(getGrandTotal(), 0.01).toFixed(2), label: WALLET_LABEL },
  });

  let anyWallet = false;

  try {
    walletApplePay = await squarePayments.applePay(walletPaymentRequest);
    const btn = el('apple-pay-button');
    btn.classList.remove('hidden');
    btn.addEventListener('click', e => handleWalletPayment(e, walletApplePay));
    anyWallet = true;
  } catch (e) { walletApplePay = null; console.info('Apple Pay not available:', e && e.message); }

  try {
    walletGooglePay = await squarePayments.googlePay(walletPaymentRequest);
    await walletGooglePay.attach('#google-pay-button', { buttonColor: 'black', buttonType: 'pay', buttonSizeMode: 'fill' });
    const box = el('google-pay-button');
    box.classList.remove('hidden');
    box.addEventListener('click', e => handleWalletPayment(e, walletGooglePay), true);
    anyWallet = true;
  } catch (e) { walletGooglePay = null; console.info('Google Pay not available:', e && e.message); }

  // Afterpay. Square only creates it for an eligible seller and a total
  // inside Afterpay's range, so start from a total that's always in range
  // and show or hide the button by the real total in syncWalletTotal().
  try {
    afterpayPaymentRequest = squarePayments.paymentRequest({
      countryCode:  'AU',
      currencyCode: 'AUD',
      total: { amount: afterpayAmount(), label: WALLET_LABEL },
      requestShippingContact: true,
    });
    // Afterpay asks for a delivery option. Postage is already chosen and in
    // the total, so offer exactly that, at no extra cost.
    afterpayPaymentRequest.addEventListener('afterpay_shippingaddresschanged', () => ({
      shippingOptions: [{
        id: 'site-postage',
        label: 'Postage as chosen at checkout (included)',
        amount: '0.00',
        taxLineItems: [{ label: 'Tax', amount: '0.00' }],
        total: { amount: afterpayAmount(), label: WALLET_LABEL },
      }],
    }));
    afterpayPaymentRequest.addEventListener('afterpay_shippingoptionchanged', () => {});
    walletAfterpay = await squarePayments.afterpayClearpay(afterpayPaymentRequest);
    await walletAfterpay.attach('#afterpay-button');
    el('afterpay-button').addEventListener('click', e => handleWalletPayment(e, walletAfterpay), true);
    anyWallet = true;
  } catch (e) { walletAfterpay = null; afterpayPaymentRequest = null; console.info('Afterpay not available:', e && e.message); }

  if (anyWallet) el('wallet-pay-section').classList.remove('hidden');
  syncWalletTotal();
}

/**
 * Click handler for the Apple Pay / Google Pay buttons. Runs the same form and
 * postage checks as "Complete Purchase" first, then opens the wallet sheet.
 * Everything before tokenize() is synchronous on purpose — Apple Pay requires
 * tokenize() to be called straight from the click.
 */
async function handleWalletPayment(event, method) {
  event.preventDefault();
  el('payment-error').style.display = 'none';
  const fields = preflightCheckout(); if (!fields) return;
  syncWalletTotal();
  try {
    const result = await method.tokenize();
    if (result.status === 'OK') {
      const btn = el('pay-btn'); btn.disabled = true; btn.textContent = 'Processing…';
      await processPayment(result.token, fields);
    } else if (result.status !== 'Cancel') {
      showPaymentError('That payment could not be completed. Please try again, or pay by card.');
    }
  } catch (e) {
    showPaymentError('That payment could not be completed. Please try again, or pay by card.');
  }
}

function showPaymentError(msg) {
  const errEl = el('payment-error'); errEl.textContent = msg; errEl.style.display = 'block';
}

/* ─── FORM HELPERS ────────────────────────────────────────────────────────── */
function fieldVal(id)       { return el(id).value.trim(); }
function hasHtml(str)       { return /[<>]/.test(str); }
function validPhone(str)    { return /^[0-9+\s\-]{6,20}$/.test(str); }

/**
 * Validates a postcode/postal code. Domestic (AU) postcodes must be
 * exactly 4 digits. International postal codes vary hugely in format
 * (alphanumeric, with spaces or hyphens, or absent entirely in a small
 * number of countries) — so for non-AU destinations we accept a lenient
 * format: 2–12 characters, letters/digits/spaces/hyphens only.
 */
function validPostcode(str, countryCode) {
  if (!countryCode || countryCode === 'AU') {
    return /^[0-9]{4,10}$/.test(str);
  }
  return /^[A-Za-z0-9\s\-]{2,12}$/.test(str);
}
function validEmail(str)    { return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(str); }

function validateForm() {
  const { code: countryCode } = getSelectedCountry();
  // Every problem at once: each bad field is outlined, the message lists
  // them, and the first one is scrolled into view.
  document.querySelectorAll('#checkout-body .field-invalid').forEach(n => n.classList.remove('field-invalid'));
  const problems = [];   // [fieldId, plain label, specific message]
  const need = (id, label, ok, msg) => { if (!ok) problems.push([id, label, msg || 'Please enter your ' + label + '.']); };

  [['first-name', 'first name'], ['last-name', 'last name'], ['address', 'street address'], ['city', 'city']].forEach(([id, label]) => {
    const v = fieldVal(id);
    need(id, label, !!v);
    if (v && hasHtml(v)) problems.push([id, label, 'Please remove < or > from your ' + label + '.']);
  });
  const stateVal = fieldVal('state');
  need('state', 'state', countryCode !== 'AU' || !!stateVal);
  if (stateVal && hasHtml(stateVal)) problems.push(['state', 'state', 'Please remove < or > from your state.']);
  const email = fieldVal('email');
  need('email', 'email address', !!email && !hasHtml(email) && validEmail(email), 'Please enter a valid email address.');
  const phone = fieldVal('phone');
  if (phone && !validPhone(phone)) problems.push(['phone', 'phone number', 'Please enter a valid phone number (digits, spaces, + and - only).']);
  const postcode = fieldVal('postcode');
  need('postcode', 'postcode', !!postcode && !hasHtml(postcode) && validPostcode(postcode, countryCode),
       postcode ? 'Please enter a valid postcode for the selected country.' : 'Please enter your postcode.');

  if (problems.length) {
    problems.forEach(([id]) => { const f = el(id); if (f) f.classList.add('field-invalid'); });
    showPaymentError(problems.length === 1
      ? problems[0][2]
      : 'Please check: ' + problems.map(p => p[1]).join(', ') + '.');
    const first = el(problems[0][0]);
    // Name or email problems live on step 1.
    if (first && first.closest('#checkout-step-1') && el('checkout-step-1').classList.contains('hidden')) showCheckoutStep(1);
    if (first) { first.scrollIntoView({ behavior: 'smooth', block: 'center' }); first.focus({ preventScroll: true }); }
    return null;
  }

  const countrySelect = el('country');
  const countryName   = countrySelect ? countrySelect.options[countrySelect.selectedIndex].text : 'Australia';
  return {
    firstName: fieldVal('first-name'), lastName: fieldVal('last-name'),
    email, phone, address: fieldVal('address'), city: fieldVal('city'),
    state: stateVal, postcode, country: countryName,
  };
}

/**
 * Shared pre-payment checks for card and wallet payments: the form is valid
 * and every fulfilment path in the cart has a selected shipping option.
 * Returns the validated fields, or null after showing the problem.
 */
function preflightCheckout() {
  const fields = validateForm(); if (!fields) return null;
  const sources = getCartSources();
  if (sources.has('auspost') && !selectedPostage) {
    showPaymentError('Please enter your postcode and select a shipping option before completing your purchase.'); return null;
  }
  if (sources.has('gelato') && !selectedGelatoPostage) {
    showPaymentError('Please complete your address and select a print shipping option before completing your purchase.'); return null;
  }
  return fields;
}

async function handlePayment() {
  el('payment-error').style.display = 'none';
  const fields = validateForm(); if (!fields) return;

  // Mirrors the server-side check in create-payment.js: block submission
  // if the cart needs a postage selection for a domain (AusPost and/or
  // Gelato) that hasn't been quoted/selected yet, so the buyer finds out
  // immediately rather than only after Square tokenizes their card.
  const sources = getCartSources();
  if (sources.has('auspost') && !selectedPostage) {
    showPaymentError('Please enter your postcode and select a shipping option before completing your purchase.'); return;
  }
  if (sources.has('gelato') && !selectedGelatoPostage) {
    showPaymentError('Please complete your address and select a print shipping option before completing your purchase.'); return;
  }
  if (!squareCard) { showPaymentError('Payment form is not ready. Please try again.'); return; }
  const btn = el('pay-btn'); btn.disabled = true; btn.textContent = 'Processing…';
  try {
    const result = await squareCard.tokenize();
    if (result.status === 'OK') {
      await processPayment(result.token, fields);
    } else {
      const code = result.errors && result.errors[0] ? result.errors[0].code : '';
      showPaymentError(safeCardError(code));
      if (squareCard && squareCard.clear) await squareCard.clear();
      btn.disabled = false; btn.textContent = 'Complete Purchase';
    }
  } catch (e) {
    showPaymentError('An unexpected error occurred. Please try again.');
    btn.disabled = false; btn.textContent = 'Complete Purchase';
  }
}

async function processPayment(sourceId, fields) {
  const recheck = validateForm();
  if (!recheck) { const btn = el('pay-btn'); btn.disabled = false; btn.textContent = 'Complete Purchase'; return; }

  const sources = getCartSources();
  if (sources.has('auspost') && !selectedPostage) {
    showPaymentError('Please select a postage option before completing your purchase.');
    const btn = el('pay-btn'); btn.disabled = false; btn.textContent = 'Complete Purchase'; return;
  }
  if (sources.has('gelato') && !selectedGelatoPostage) {
    showPaymentError('Please select a print shipping option before completing your purchase.');
    const btn = el('pay-btn'); btn.disabled = false; btn.textContent = 'Complete Purchase'; return;
  }

  // One or two quote IDs — create-payment.js (Part 5.4) accepts this
  // array shape, with the old singular postageQuoteId kept server-side
  // only as a backwards-compatible fallback.
  const postageQuoteIds = [];
  if (selectedPostage)       postageQuoteIds.push(selectedPostage.quoteId);
  if (selectedGelatoPostage) postageQuoteIds.push(selectedGelatoPostage.quoteId);

  const { code: countryCode } = getSelectedCountry();

  try {
    const data = await apiFetch('/api/create-payment', {
      method: 'POST',
      body: JSON.stringify({
        sourceId, currency: 'AUD',
        email: recheck.email, firstName: recheck.firstName, lastName: recheck.lastName,
        address: recheck.address, city: recheck.city, state: recheck.state,
        postcode: recheck.postcode, phone: recheck.phone, country: recheck.country,
        countryCode, // ISO2 — required whenever the cart contains a Gelato item
        items: cart.map(a => ({ id: a.id })),
        postageQuoteIds,
        checkoutId: checkoutState().id,
        visitorId: typeof window.abartVisitorId === 'function' ? window.abartVisitorId() : undefined,
      }),
    });
    if (squareCard && squareCard.clear) await squareCard.clear();
    await loadArtworks();
    cart = []; saveCart(); selectedPostage = null; selectedGelatoPostage = null;
    clearCheckoutState();   // next purchase starts a fresh checkout
    updateCartUI(); showSuccess(data.orderNumber || data.orderId);
  } catch (e) {
    const msg = isSafeServerMessage(e.message)
      ? e.message
      : 'Payment could not be processed. Please check your card details and try again.';
    showPaymentError(msg);
    if (squareCard && squareCard.clear) await squareCard.clear();
    const btn = el('pay-btn'); btn.disabled = false; btn.textContent = 'Complete Purchase';
  }
}

function safeCardError(code) {
  const map = {
    'CVV_FAILURE': 'The security code (CVV) you entered is incorrect.',
    'EXPIRATION_FAILURE': 'The card expiry date is invalid or in the past.',
    'INVALID_CARD': 'Your card details appear to be invalid. Please check and try again.',
    'CARD_DECLINED': 'Your card was declined. Please try a different card.',
    'INSUFFICIENT_FUNDS': 'Your card has insufficient funds.',
    'INVALID_EXPIRATION': 'The expiry date you entered is invalid.',
    'PAN_FAILURE': 'The card number you entered appears to be invalid.',
    'GENERIC_DECLINE': 'Your card was declined. Please try a different card.',
  };
  return map[code] || 'Please check your card details and try again.';
}

function isSafeServerMessage(msg) {
  if (!msg || typeof msg !== 'string') return false;
  return ['Too many payment attempts', 'already sold', 'Invalid or incomplete form data',
          'An unexpected error occurred', 'Payment could not be processed', 'Invalid postage',
          'card type isn', 'card was declined', 'enough funds', 'security code', 'card has expired',
          'billing postcode']
    .some(function(s) { return msg.indexOf(s) !== -1; });
}

function showSuccess(orderId) {
  el('checkout-body').style.display = 'none';
  el('success-state').style.display = 'block';
  el('success-order-id').textContent = 'Order ' + orderId;
}

function resetShop() {
  squareCard = null; squarePayments = null;
  el('card-container').innerHTML = '';
  // Drop the wallet objects and their button listeners; initWallets() rebuilds
  // them the next time checkout opens.
  walletPaymentRequest = null; walletApplePay = null; walletGooglePay = null;
  afterpayPaymentRequest = null; walletAfterpay = null;
  const afterpayBtn = el('afterpay-button');
  if (afterpayBtn) { const fresh = afterpayBtn.cloneNode(false); fresh.classList.add('hidden'); afterpayBtn.replaceWith(fresh); }
  const afterpayNote = el('afterpay-note'); if (afterpayNote) afterpayNote.classList.add('hidden');
  const appleBtn = el('apple-pay-button');
  if (appleBtn) { const fresh = appleBtn.cloneNode(true); fresh.classList.add('hidden'); appleBtn.replaceWith(fresh); }
  const googleBtn = el('google-pay-button');
  if (googleBtn) { const fresh = googleBtn.cloneNode(false); fresh.classList.add('hidden'); googleBtn.replaceWith(fresh); }
  const walletSection = el('wallet-pay-section');
  if (walletSection) walletSection.classList.add('hidden');
  renderGallery(); closeCheckout();
}

/* The gallery is built after the page loads and its photos load later still,
   which pushes everything below it down. On arriving at a link like /#contact,
   that would leave the visitor in the middle of the gallery, so the target is
   re-aligned whenever the page height changes, until they start scrolling.
   Reloads and back/forward are left alone so they keep their scroll position. */
function keepHashTargetInView() {
  const navEntry = performance.getEntriesByType('navigation')[0];
  if (navEntry && navEntry.type !== 'navigate') return;
  const target = location.hash.length > 1 && document.getElementById(location.hash.slice(1));
  if (!target || !('ResizeObserver' in window)) return;

  const userEvents = ['wheel', 'touchstart', 'keydown', 'pointerdown'];
  const observer = new ResizeObserver(function() { target.scrollIntoView({ behavior: 'instant', block: 'start' }); });
  const stop = function() {
    observer.disconnect();
    clearTimeout(timer);
    userEvents.forEach(function(name) { window.removeEventListener(name, stop); });
  };
  const timer = setTimeout(stop, 10000);
  userEvents.forEach(function(name) { window.addEventListener(name, stop, { passive: true }); });
  observer.observe(document.body);
}

/* ─── BOOT ────────────────────────────────────────────────────────────────── */
document.addEventListener('DOMContentLoaded', function() {

  const wire = function(id, event, fn) {
    try {
      const element = el(id);
      if (element) element.addEventListener(event, fn);
      else console.warn('Could not wire event — element not found:', id);
    } catch (e) { console.error('Failed to wire event on', id, e); }
  };

  wire('cart-toggle-btn',        'click', toggleCart);
  wire('admin-nav-link',         'click', function(e) { e.preventDefault(); openLogin(); });
  wire('cart-overlay',           'click', closeCart);
  wire('cart-close-btn',         'click', closeCart);
  wire('checkout-btn',           'click', openCheckout);
  wire('checkout-close-btn',     'click', closeCheckout);
  wire('checkout-continue-btn',  'click', continueCheckout);
  ['first-name', 'last-name', 'email', 'phone', 'address', 'city', 'state', 'postcode'].forEach(function(id) { wire(id, 'input', function() { el(id).classList.remove('field-invalid'); }); });
  ['first-name', 'last-name', 'email'].forEach(function(id) { wire(id, 'keydown', function(e) { if (e.key === 'Enter' && !el('checkout-step-1').classList.contains('hidden')) { e.preventDefault(); continueCheckout(); } }); });
  ['phone', 'address', 'city', 'state', 'postcode'].forEach(function(id) { wire(id, 'input', scheduleAddressCapture); });
  wire('country', 'change', scheduleAddressCapture);
  wire('pay-btn',                'click', handlePayment);
  ['postcode', 'first-name', 'last-name', 'address', 'city', 'state'].forEach(function(id) { wire(id, 'input', scheduleAutoPostage); });
  wire('postcode',               'keydown', function(e) { if (e.key === 'Enter') { e.preventDefault(); calculatePostage(); } });
  wire('success-continue-btn',   'click', resetShop);
  wire('login-btn',              'click', attemptLogin);
  wire('login-cancel-btn',       'click', closeLogin);
  wire('admin-pw',               'keydown', function(e) { if (e.key === 'Enter') attemptLogin(); });
  wire('pw-toggle-btn',          'click', function() {
    const input = el('admin-pw'); const btn = el('pw-toggle-btn');
    const show  = input.type === 'password';
    input.type = show ? 'text' : 'password';
    btn.textContent = show ? 'Hide' : 'Show';
    btn.setAttribute('aria-label', show ? 'Hide password' : 'Show password');
  });
  wire('admin-orders-btn',       'click', openOrders);
  wire('admin-add-btn',          'click', openAddPanel);
  wire('admin-logout-btn',       'click', adminLogout);
  wire('orders-close-btn',       'click', closeOrders);
  wire('square-check-btn',       'click', runSquareCheckFromPanel);
  wire('admin-analytics-btn', 'click', openAnalyticsPanel);
  wire('analytics-close-btn', 'click', closeAnalyticsPanel);
  wire('admin-image-settings-btn', 'click', openImageSettingsPanel);
  wire('image-settings-close-btn', 'click', closeImageSettingsPanel);
  wire('image-settings-save-btn',  'click', saveImageSettingsFromPanel);
  // Free shipping offer editor (admin)
  wire('admin-free-shipping-btn', 'click', openFreeShippingPanel);
  wire('free-shipping-close-btn', 'click', closeFreeShippingPanel);
  wire('free-shipping-save-btn',  'click', saveFreeShippingFromPanel);
  // Site banner editor (admin)
  wire('admin-banner-btn', 'click', openBannerPanel);
  wire('banner-close-btn', 'click', closeBannerPanel);
  wire('banner-save-btn',  'click', saveBannerFromPanel);
  wire('banner-page-all',  'change', () => {
    const all = el('banner-page-all').checked;
    bannerPageBoxes().forEach(box => { box.checked = all; });
  });
  bannerPageBoxes().forEach(box => box.addEventListener('change', syncBannerAllPages));
  wire('backfill-thumbnails-btn',  'click', runBackfillThumbnails);
  wire('artist-photo-upload-btn','click', function() { el('artist-photo-file').click(); });
  wire('artist-photo-file',      'change', handleArtistPhotoUpload);
  wire('artist-photo-remove-btn','click', removeArtistPhoto);
  wire('add-panel-close-btn',    'click', closeAddPanel);
  wire('img-strip-add-btn',      'click', function() { el('img-file').click(); });
  wire('img-file',               'change', handleImgUpload);
  wire('save-painting-btn',      'click', saveNewPainting);
  wire('contact-form-btn',       'click', submitContactForm);

  // Newsletter signup popup
  wire('newsletter-close-btn',   'click', closeNewsletterPopup);
  wire('newsletter-dismiss-btn', 'click', closeNewsletterPopup);
  wire('newsletter-submit-btn',  'click', submitNewsletterSignup);
  wire('newsletter-overlay',     'click', function(e) { if (e.target === el('newsletter-overlay')) closeNewsletterPopup(); });
  wire('newsletter-name',        'keydown', function(e) { if (e.key === 'Enter') submitNewsletterSignup(); });
  wire('newsletter-email',       'keydown', function(e) { if (e.key === 'Enter') submitNewsletterSignup(); });
  wire('confirm-cancel-btn',     'click', closeConfirm);
  wire('confirm-delete-btn',     'click', executeDeletion);
  wire('lightbox-close',         'click', closeLightbox);
  wire('lightbox-prev',          'click', lightboxPrev);
  wire('lightbox-next',          'click', lightboxNext);
  wire('lightbox-overlay',       'click', function(e) { if (e.target === el('lightbox-overlay')) closeLightbox(); });

  // Listing type — toggles shipping-dimensions / Gelato-fields / Original-Print-fields visibility (admin panel)
  wire('listing-type-original',       'change', updateListingTypeToggle);
  wire('listing-type-oversized',      'change', updateListingTypeToggle);
  wire('listing-type-gelato',         'change', updateListingTypeToggle);
  wire('listing-type-original-print', 'change', updateListingTypeToggle);
  wire('gelato-import-btn',     'click',  importFromGelato);

  // Collections tag input (add/edit panel)
  wire('collections-add-btn', 'click', addCollectionFromInput);
  wire('new-collection-input', 'keydown', function(e) { if (e.key === 'Enter') { e.preventDefault(); addCollectionFromInput(); } });

  // Drag-and-drop reordering — dragover is wired once on each grid
  // container here; dragstart/dragend are wired per-card in buildCard().
  wire('gallery-grid', 'dragover', function(e) { handleGalleryDragOver(e, el('gallery-grid')); });

  // Country dropdown — toggles postcode field and resets postage quote
  wire('country', 'change', updatePostageSectionForCountry);

  // Pre-select the buyer's country from their browser's language settings
  // (e.g. en-US -> United States). Falls back to Australia, the default, when
  // the browser gives no region or the region isn't in the list.
  try { preselectCountryFromBrowser(); } catch (e) { console.warn('country preselect failed:', e); }
  try { initContactCountry(); } catch (e) { console.warn('contact country list failed:', e); }
  wire('contact-enquiry-type', 'change', updateEnquiryFields);
  // e.g. the Commissions page links to /?enquiry=commission#contact
  try { setEnquiryType(new URLSearchParams(location.search).get('enquiry')); } catch (e) { console.warn('enquiry preselect failed:', e); }

  document.addEventListener('keydown', function(e) {
    try {
      if (!el('lightbox-overlay').classList.contains('open')) return;
      if (e.key === 'Escape')     closeLightbox();
      if (e.key === 'ArrowRight') lightboxNext();
      if (e.key === 'ArrowLeft')  lightboxPrev();
    } catch (err) { console.error('keydown handler failed:', err); }
  });

  try { keepHashTargetInView(); } catch (e) { console.warn('hash target alignment failed:', e); }

  (function() {
    function run() {
      loadArtworks().then(function() {
        restoreCart();
        try { renderGallery(); } catch(e) {
          console.error('renderGallery failed:', e);
          ['gallery-grid'].forEach(function(id) {
            const grid = el(id);
            if (grid) grid.innerHTML = '<p class="gallery-empty">Gallery could not be loaded. Please refresh the page.</p>';
          });
        }
        try { updateCartUI(); } catch(e) { console.error('updateCartUI failed:', e); }
        // The policy pages' Cart link lands here as /#cart
        try { if (location.hash === '#cart' && cart.length > 0) openCart(); } catch(e) { console.error('openCart failed:', e); }
        try { if (isLoggedIn()) activateAdminMode(); } catch(e) { console.error('activateAdminMode failed:', e); }
        try { scheduleNewsletterPopup(); } catch(e) { console.error('scheduleNewsletterPopup failed:', e); }
      }).catch(function(e) {
        console.error('loadArtworks failed:', e);
      });
    }
    try { run(); } catch(e) { console.error('Boot failed:', e); }
  })();
});
