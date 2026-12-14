/* Shared by every page: the mobile menu, plus sending old links to the
   front page's former Commissions section on to its own page. */
(function () {
  if (location.hash === '#commissions') {
    location.replace('/commissions');
    return;
  }

  var toggle = document.getElementById('nav-toggle');
  var links = document.getElementById('nav-links');
  if (!toggle || !links) return;

  function setOpen(open) {
    links.classList.toggle('open', open);
    toggle.setAttribute('aria-expanded', open ? 'true' : 'false');
    toggle.textContent = open ? 'Close' : 'Menu';
  }

  toggle.addEventListener('click', function () {
    setOpen(!links.classList.contains('open'));
  });
  links.addEventListener('click', function (e) {
    if (e.target.closest('a')) setOpen(false);
  });
  document.addEventListener('keydown', function (e) {
    if (e.key === 'Escape') setOpen(false);
  });
})();

/* Visitor analytics (api/_analytics.js), on every page.
   - An anonymous random visitor id lives in localStorage (nothing personal).
   - The traffic source is worked out once per visit from utm_source, ad
     click ids, the referring site or the in-app browser.
   - Events are queued and sent in small batches; each page load counts one
     page view. window.abartTrack(event, idOrIds) adds an event.
   - Nothing is sent while the owner is signed in, or from automated browsers. */
(function () {
  var ADMIN_KEY = 'atelier_admin_token';
  function isAdmin() { try { return !!sessionStorage.getItem(ADMIN_KEY); } catch (e) { return false; } }
  function newId() {
    if (window.crypto && crypto.randomUUID) return crypto.randomUUID();
    return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, function (c) {
      var r = Math.random() * 16 | 0; return (c === 'x' ? r : (r & 0x3 | 0x8)).toString(16);
    });
  }
  function visitorId() {
    try {
      var v = localStorage.getItem('abart_vid');
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v || '')) { v = newId(); localStorage.setItem('abart_vid', v); }
      return v;
    } catch (e) { return window.__abartVid || (window.__abartVid = newId()); }
  }
  window.abartVisitorId = visitorId;

  function classify() {
    var q = new URLSearchParams(location.search);
    var utm = (q.get('utm_source') || '').toLowerCase();
    if (/facebook|^fb$|messenger/.test(utm)) return 'facebook';
    if (/instagram|^ig$/.test(utm)) return 'instagram';
    if (/google/.test(utm)) return 'google';
    if (q.get('fbclid')) return 'facebook';
    if (q.get('igshid')) return 'instagram';
    if (q.get('gclid')) return 'google';
    var ref = '';
    try { ref = document.referrer ? new URL(document.referrer).hostname.toLowerCase() : ''; } catch (e) {}
    if (ref && ref.replace(/^www\./, '') === location.hostname.replace(/^www\./, '')) ref = '';
    if (/(^|\.)facebook\.com$|(^|\.)fb\.(com|me)$|messenger\.com$/.test(ref)) return 'facebook';
    if (/(^|\.)instagram\.com$/.test(ref)) return 'instagram';
    if (/(^|\.)google\./.test(ref)) return 'google';
    if (ref) return 'other';
    var ua = navigator.userAgent || '';
    if (/Instagram/i.test(ua)) return 'instagram';
    if (/FBAN|FBAV|FB_IAB|Messenger/i.test(ua)) return 'facebook';
    if (utm) return 'other';
    return 'direct';
  }
  function source() {
    try {
      var s = sessionStorage.getItem('abart_src');
      if (!s) { s = classify(); sessionStorage.setItem('abart_src', s); }
      return s;
    } catch (e) { return classify(); }
  }

  var queue = [], pageViewPending = true, timer = null;
  function flush() {
    timer = null;
    if (isAdmin() || navigator.webdriver) { queue = []; pageViewPending = false; return; }
    if (!queue.length && !pageViewPending) return;
    var body = { action: 'events', visitorId: visitorId(), events: queue.splice(0, 60) };
    if (pageViewPending) { body.pageView = true; body.source = source(); pageViewPending = false; }
    try {
      fetch('/api/track', {
        method: 'POST', keepalive: true,
        headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'XMLHttpRequest' },
        body: JSON.stringify(body)
      }).catch(function () {});
    } catch (e) {}
    if (queue.length) schedule(500);
  }
  function schedule(ms) { if (!timer) timer = setTimeout(flush, ms); }

  window.abartTrack = function (e, idOrIds) {
    try {
      if (isAdmin()) return;
      var ev = { e: e };
      if (Array.isArray(idOrIds)) ev.ids = idOrIds.map(Number);
      else if (idOrIds != null) ev.id = Number(idOrIds);
      queue.push(ev);
      schedule(2000);
    } catch (err) {}
  };

  source();          // remember where this visit came from
  schedule(1500);    // this page view
  document.addEventListener('visibilitychange', function () {
    if (document.visibilityState === 'hidden') { clearTimeout(timer); flush(); }
  });
})();

/* In-app browser hint — a slim bar at the bottom of the screen, shown once
   per visitor, only inside Messenger, Facebook or Instagram. It suggests
   opening the site in the phone's own browser (where Google Pay / Apple Pay
   open properly) but never moves anyone. Matches only those apps' clear
   markers, so a wrong match costs at most one closable bar. */
window.inAppBrowserInfo = function () {
  var ua = navigator.userAgent || '';
  var os = /Android/i.test(ua) ? 'android' : (/iPhone|iPad|iPod/i.test(ua) ? 'ios' : null);
  if (!os) return null;
  var app = /Orca-Android|MessengerForiOS|MessengerLite/i.test(ua) ? 'Messenger'
          : /Instagram/i.test(ua) ? 'Instagram'
          : /FBAN|FBAV|FB_IAB/i.test(ua) ? 'Facebook'
          : null;
  return app ? { app: app, os: os } : null;
};

(function () {
  var info = window.inAppBrowserInfo();
  if (!info) return;
  var KEY = 'inapp_hint_seen';
  try { if (localStorage.getItem(KEY)) return; } catch (e) { /* storage blocked: still show once per page */ }

  function anyModalOpen() {
    return !!document.querySelector('.newsletter-overlay.open, .modal-overlay.open, .cart-panel.open, .login-overlay.open');
  }

  function show() {
    if (anyModalOpen()) { setTimeout(show, 3000); return; }
    try { localStorage.setItem(KEY, '1'); } catch (e) {}

    var bar = document.createElement('div');
    bar.className = 'inapp-hint';
    bar.setAttribute('role', 'status');
    var text = document.createElement('p');
    text.className = 'inapp-hint-text';
    text.textContent = info.os === 'android'
      ? 'Viewing in ' + info.app + '? Payments like Google Pay work best in Chrome. Tap ⋮ then Open in Chrome.'
      : 'Viewing in ' + info.app + '? Payments like Apple Pay work best in Safari. Tap ··· then open in Safari.';
    var close = document.createElement('button');
    close.type = 'button';
    close.className = 'inapp-hint-close';
    close.setAttribute('aria-label', 'Close');
    close.textContent = '✕';
    close.addEventListener('click', function () { bar.parentNode && bar.parentNode.removeChild(bar); });
    bar.appendChild(text);
    bar.appendChild(close);
    document.body.appendChild(bar);
  }

  setTimeout(show, 2000);
})();

/* Site banner — the announcement Michael edits from the admin bar (see
   api/_banner.js). Same look and place as the October Night Sea banner:
   between the featured painting and the gallery on the front page, under
   the page heading elsewhere. The front page gets the banner with the
   gallery data (script.js calls renderSiteBanner); other pages fetch it
   here. All text goes in with textContent, never as HTML. */
(function () {
  var PATH = location.pathname.replace(/\.html$/, '').replace(/\/+$/, '');
  var PAGE = (PATH === '' || PATH === '/index') ? 'home' : PATH.replace(/^\//, '');

  // Extra Google Fonts, loaded only when a banner uses them. The two site
  // fonts are already on every page.
  var EXTRA_FONTS = {
    'playfair':    'Playfair+Display:ital,wght@0,400;1,400',
    'lora':        'Lora:ital,wght@0,400;1,400',
    'montserrat':  'Montserrat:wght@300;400;500',
    'great-vibes': 'Great+Vibes'
  };
  var FONT_KEYS = ['cormorant', 'dm-mono', 'playfair', 'lora', 'montserrat', 'great-vibes'];

  function loadFonts(keys) {
    var families = [];
    keys.forEach(function (k) {
      if (EXTRA_FONTS[k] && families.indexOf(EXTRA_FONTS[k]) === -1) families.push(EXTRA_FONTS[k]);
    });
    if (!families.length) return;
    var href = 'https://fonts.googleapis.com/css2?family=' + families.join('&family=') + '&display=swap';
    if (document.querySelector('link[data-banner-fonts="' + href + '"]')) return;
    var link = document.createElement('link');
    link.rel = 'stylesheet'; link.href = href; link.setAttribute('data-banner-fonts', href);
    document.head.appendChild(link);
  }

  function part(tag, className, text, font) {
    var node = document.createElement(tag);
    node.className = className + ' banner-font-' + (FONT_KEYS.indexOf(font) === -1 ? 'dm-mono' : font);
    node.textContent = text;
    return node;
  }

  window.renderSiteBanner = function (banner) {
    var old = document.getElementById('site-banner');
    if (old) old.parentNode.removeChild(old);
    if (!banner || !banner.enabled || !Array.isArray(banner.pages) || banner.pages.indexOf(PAGE) === -1) return;

    var fonts = banner.fonts || {};
    var section = document.createElement('section');
    section.className = 'announcement-banner';
    section.id = 'site-banner';
    section.setAttribute('aria-label', 'Announcement');
    var inner = document.createElement('div');
    inner.className = 'announcement-inner banner-align-' +
      (['left', 'center', 'right'].indexOf(banner.align) === -1 ? 'center' : banner.align);

    if (banner.headline) inner.appendChild(part('p', 'announcement-headline', banner.headline, fonts.headline));
    if (banner.body)     inner.appendChild(part('p', 'announcement-body', banner.body, fonts.body));
    if (banner.note)     inner.appendChild(part('p', 'announcement-note', banner.note, fonts.note));
    // No backslashes: browsers read "/\x.com" as "//x.com", another site.
    if (banner.buttonLabel && /^(\/(?!\/)|#|https:\/\/)[^\\\s]*$/.test(banner.buttonLink || '')) {
      var a = part('a', 'announcement-cta', banner.buttonLabel, fonts.button);
      a.href = banner.buttonLink;
      if (/^https:\/\//.test(banner.buttonLink)) { a.target = '_blank'; a.rel = 'noopener'; }
      inner.appendChild(a);
    }
    if (!inner.childNodes.length) return;
    section.appendChild(inner);

    loadFonts([fonts.headline, fonts.body, fonts.note, fonts.button]);

    var anchor = PAGE === 'home'
      ? document.getElementById('gallery')
      : document.querySelector('.policy-hero');
    if (!anchor) return;
    if (PAGE === 'home') anchor.parentNode.insertBefore(section, anchor);
    else anchor.parentNode.insertBefore(section, anchor.nextSibling);
  };

  // The front page renders it from the gallery data instead (script.js).
  if (PAGE === 'home') return;
  fetch('/api/get-artworks?only=banner', { headers: { 'X-Requested-With': 'XMLHttpRequest' } })
    .then(function (r) { return r.ok ? r.json() : null; })
    .then(function (data) { if (data) window.renderSiteBanner(data.banner); })
    .catch(function () { /* no banner is fine */ });
})();
