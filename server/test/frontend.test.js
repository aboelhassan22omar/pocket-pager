import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import {
  BG, brandTheme, contrast, extractAccent, hexToRgb, hslToRgb, MONO_COLOR, readableAccent, rgbToHex, rgbToHsl,
} from '../public/js/color.js';
import { reviewHtml } from '../public/js/review.js';
import { parseQrSvg } from '../public/js/qr-build.js';
import { arc, tripProgress } from '../public/js/delivery-map.js';
import QRCode from 'qrcode';
import { mountPoweredBy, AUREXIS_URL, AUREXIS_MARK } from '../public/js/powered.js';
import { shareMeta } from '../src/views.js';
import {
  api, ApiError, elapsedLabel, esc, isCashierApp, serverNow, showStopped, SPLASH_MIN_MS, syncClock,
} from '../public/js/util.js';
import { etaText } from '../public/js/queue-text.js';

const root = fileURLToPath(new URL('..', import.meta.url));
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
const PAGES = [
  'public/s.html', 'public/bar.html', 'public/qr.html', 'public/settings.html', 'public/index.html',
  'public/super.html', 'public/brand.html', 'public/privacy.html',
];

// Tiny DOM stand-in, enough for powered.js. `own`: one of Pocket Pager's own pages (<html class="pp">).
function fakeDocument({ own = false } = {}) {
  const byId = new Map();
  const make = (tag) => {
    const el = {
      tag,
      children: [],
      attrs: {},
      listeners: {},
      hidden: false,
      setAttribute(k, v) {
        this.attrs[k] = v;
      },
      append(...kids) {
        for (const k of kids) {
          this.children.push(k);
          if (k.id) byId.set(k.id, k);
        }
      },
      addEventListener(type, fn) {
        this.listeners[type] = fn;
      },
    };
    return el;
  };
  return {
    body: make('body'),
    documentElement: { classList: { contains: (c) => own && c === 'pp' } },
    createElement: make,
    getElementById: (id) => byId.get(id) ?? null,
  };
}

describe('pages', () => {
  for (const page of PAGES) {
    test(`${page} is Arabic RTL`, () => {
      assert.match(read(page), /<html lang="ar" dir="rtl"( class="pp")?( data-bs-theme="dark")?( data-look="glass")?>/);
    });

    test(`${page} mounts Powered by AUREXIS`, () => {
      assert.match(read(page), /<script type="module" src="\/js\/powered\.js"><\/script>/);
    });

    test(`${page} has no inline scripts (CSP script-src 'self')`, () => {
      assert.doesNotMatch(read(page), /<script(?![^>]*\bsrc=)[^>]*>/);
    });
  }

  test('customer page keeps the Apple meta placeholder for the server', () => {
    assert.ok(read('public/s.html').includes('<!--APPLE_META-->'));
  });
});

describe('cashier app pages (private label)', () => {
  for (const page of ['public/app.html', 'public/setup.html']) {
    test(`${page}: Arabic RTL, no inline scripts, brand only (no Powered by, no Pocket Pager)`, () => {
      const html = read(page);
      assert.match(html, /<html lang="ar" dir="rtl">/);
      assert.doesNotMatch(html, /<script(?![^>]*\bsrc=)[^>]*>/);
      assert.doesNotMatch(html, /powered\.js|Smart Pager|Pocket Pager|Aurexis|AUREXIS/i);
    });
  }

  test('the app cookie is how pages know they run inside the cashier app', () => {
    assert.equal(isCashierApp({ cookie: 'a=1; sp_app=android' }), true);
    assert.equal(isCashierApp({ cookie: 'sp_app=windows' }), true);
    assert.equal(isCashierApp({ cookie: 'xsp_app=1' }), false);
    assert.equal(isCashierApp({ cookie: '' }), false);
    assert.equal(isCashierApp(undefined), false);
  });
});

describe('Powered by', () => {
  test('a café\u2019s page: "Powered by Aurexis", then the Aurexis mark (self-hosted), linking to aurexis.cc, once', () => {
    const doc = fakeDocument();
    const footer = mountPoweredBy(doc);
    assert.equal(footer.id, 'powered-by');
    assert.equal(footer.className, 'powered-by');
    const link = footer.children[0];
    assert.equal(link.href, AUREXIS_URL);
    assert.equal(AUREXIS_URL, 'https://aurexis.cc/');
    const [label, brand, logo] = link.children;
    assert.equal(label.textContent, 'Powered by');
    assert.equal(logo.src, AUREXIS_MARK);
    assert.equal(AUREXIS_MARK, '/img/brand/aurexis-mark.svg');
    assert.equal(logo.alt, '');
    assert.equal(brand.textContent, 'Aurexis');
    assert.ok(fs.existsSync(path.join(root, 'public', AUREXIS_MARK)), 'the mark is served');
    assert.equal(mountPoweredBy(doc), footer, 'idempotent');
    assert.equal(doc.body.children.length, 1);
  });

  test('Pocket Pager\u2019s own pages close with "Powered by Aurexis" only (not "Powered by Pocket Pager")', () => {
    const footer = mountPoweredBy(fakeDocument({ own: true }));
    assert.equal(footer.className, 'powered-by is-own');
    const [label, brand, logo] = footer.children[0].children;
    assert.equal(`${label.textContent} ${brand.textContent}`, 'Powered by Aurexis');
    assert.equal(logo.src, AUREXIS_MARK, 'the mark after the name, as on a café\u2019s pages');
  });

  test('hides the logo when it fails to load', () => {
    const doc = fakeDocument();
    const logo = mountPoweredBy(doc).children[0].children[2];
    assert.equal(logo.hidden, false);
    logo.listeners.error();
    assert.equal(logo.hidden, true);
  });

  test('footer is fixed above everything, including the splash and ready screen', () => {
    const css = read('public/css/base.css');
    const block = css.slice(css.indexOf('.powered-by {'), css.indexOf('}', css.indexOf('.powered-by {')));
    assert.match(block, /position: fixed/);
    assert.match(block, /bottom: 0/);
    const z = Number(block.match(/z-index: (\d+)/)[1]);
    const customer = read('public/css/customer.css');
    for (const m of customer.matchAll(/z-index: (\d+)/g)) assert.ok(z > Number(m[1]));
  });
});

// ---------------------------------------------------------------------------
// Pocket Pager identity (brand/pocket-pager-brand)
// ---------------------------------------------------------------------------

const ALL_HTML = fs.readdirSync(path.join(root, 'public')).filter((f) => f.endsWith('.html')).map((f) => `public/${f}`);
const PRIVATE_LABEL = ['public/app.html', 'public/setup.html'];
const PP_OWN = ['public/index.html', 'public/demo.html', 'public/super.html', 'public/privacy.html', 'public/signup.html', 'public/login.html', 'public/welcome.html'];
// PNG: width, height and colour type (2 = RGB, 6 = RGBA) from the IHDR chunk.
const pngInfo = (p) => {
  const b = fs.readFileSync(p);
  return { w: b.readUInt32BE(16), h: b.readUInt32BE(20), alpha: b[25] === 6 || b[25] === 4 };
};

describe('Pocket Pager identity', () => {
  test('every page but the private-label app pages has the favicon and touch icon, and they exist', () => {
    for (const page of ALL_HTML.filter((x) => !PRIVATE_LABEL.includes(x))) {
      const html = read(page);
      assert.match(html, /<link rel="icon" href="\/favicon\.ico" sizes="48x48">/, page);
      assert.match(html, /<link rel="icon" href="\/img\/brand\/favicon\.svg" type="image\/svg\+xml">/, page);
      assert.match(html, /<link rel="apple-touch-icon" href="\/img\/brand\/apple-touch-icon-180\.png">/, page);
    }
    for (const page of PRIVATE_LABEL) assert.doesNotMatch(read(page), /img\/brand|favicon|manifest/, page);
    for (const f of ['favicon.ico', 'img/brand/favicon.svg', 'img/brand/apple-touch-icon-180.png', 'img/brand/og-image-1200x630.png']) {
      assert.ok(fs.existsSync(path.join(root, 'public', f)), f);
    }
  });

  test('the product\u2019s pages wear the brand (class="pp", tokens, manifest); the customer page has no manifest', () => {
    for (const page of PP_OWN) {
      const html = read(page);
      assert.match(html, /<html lang="ar" dir="rtl" class="pp"/, page);
      assert.match(html, /<link rel="manifest" href="\/manifest\.webmanifest">/, page);
      assert.ok(html.indexOf('/css/pp-tokens.css') > html.indexOf('/css/base.css'), `${page}: tokens after base.css`);
      assert.match(html, /<meta name="theme-color" content="#0d1324">/, page);
    }
    // A customer who adds the order page to the iPhone home screen must land on that order.
    assert.doesNotMatch(read('public/s.html'), /manifest/);
    const manifest = JSON.parse(read('public/manifest.webmanifest'));
    assert.equal(manifest.name, 'Pocket Pager');
    assert.equal(manifest.start_url, undefined, 'opens the page it was added from');
    assert.deepEqual(manifest.icons.map((i) => [i.sizes, i.purpose]), [['192x192', 'any'], ['512x512', 'any'], ['512x512', 'maskable']]);
    for (const icon of manifest.icons) {
      const info = pngInfo(path.join(root, 'public', icon.src));
      assert.equal(`${info.w}x${info.h}`, icon.sizes, icon.src);
    }
  });

  test('tokens: the brand file as given, and the default look is navy + orange with ink on orange', () => {
    const tokens = read('public/css/pp-tokens.css');
    assert.match(tokens, /--pp-orange-500: #FF6A13;/);
    assert.match(tokens, /--pp-navy: {3}#0D1324;/);
    assert.match(tokens, /--pp-ink: {4}#1B1206;/);
    const base = read('public/css/base.css');
    const root2 = base.slice(base.indexOf(':root'), base.indexOf('}', base.indexOf(':root')));
    assert.match(root2, /--bg: #0d1324;/);
    assert.match(root2, /--accent: #ff6a13;/);
    assert.match(root2, /--on-accent: #1b1206;/, 'never white on orange');
  });

  test('landing and demo: the tagline, the lockup, and a share preview filled with absolute URLs', () => {
    const landing = read('public/index.html');
    assert.match(landing, /طلبك جاهز في جيبك/);
    assert.match(landing, /<!--SHARE_META-->/);
    assert.match(read('public/demo.html'), /<!--SHARE_META-->/);
    assert.match(read('public/demo.html'), /lockup-on-dark\.svg/);
    const meta = shareMeta({ publicUrl: 'https://pager.example' }, { path: '/demo', title: 'T "x"', description: 'D' });
    assert.match(meta, /<meta property="og:image" content="https:\/\/pager\.example\/img\/brand\/og-image-1200x630\.png">/);
    assert.match(meta, /<meta property="og:url" content="https:\/\/pager\.example\/demo">/);
    assert.match(meta, /<meta name="twitter:card" content="summary_large_image">/);
    assert.match(meta, /content="T &#34;x&#34;"/, 'escaped');
  });

  test('app icons: iOS 1024 with no alpha; the Android template tile 432 opaque, same files the swap replaces', () => {
    const ios = pngInfo(path.join(root, '../ios/Shared/AppSupport/Assets.xcassets/AppIcon.appiconset/AppIcon.png'));
    assert.deepEqual(ios, { w: 1024, h: 1024, alpha: false });
    const contents = JSON.parse(fs.readFileSync(path.join(root, '../ios/Shared/AppSupport/Assets.xcassets/AppIcon.appiconset/Contents.json'), 'utf8'));
    assert.deepEqual(contents.images.map((i) => [i.filename, i.size]), [['AppIcon.png', '1024x1024']]);
    for (const f of ['drawable-nodpi/app_icon.png', 'mipmap-nodpi/ic_launcher.png']) {
      assert.deepEqual(pngInfo(path.join(root, '../apps/android/res', f)), { w: 432, h: 432, alpha: false }, f);
    }
  });
});

describe('splash', () => {
  test('is held for at least 1000ms', () => {
    assert.ok(SPLASH_MIN_MS >= 1000, `SPLASH_MIN_MS = ${SPLASH_MIN_MS}`);
  });

  test('customer page waits for SPLASH_MIN_MS before showing the card', () => {
    const js = read('public/js/customer.js');
    assert.match(js, /import \{[^}]*SPLASH_MIN_MS[^}]*\} from '\.\/util\.js'/);
    assert.match(js, /SPLASH_MIN_MS - \(performance\.now\(\) - startedAt\)/);
  });

  test('iOS splash matches the web (>= 1.0s)', () => {
    const swift = fs.readFileSync(path.join(root, '..', 'ios', 'Shared', 'AppSupport', 'OrderModel.swift'), 'utf8');
    const seconds = Number(swift.match(/splashMinimum: TimeInterval = ([\d.]+)/)[1]);
    assert.ok(seconds >= 1.0, `splashMinimum = ${seconds}`);
  });
});

describe('shop accent from the logo', () => {
  const pixels = (...groups) => {
    const out = [];
    for (const [hex, count, alpha = 255] of groups) {
      const [r, g, b] = hexToRgb(hex);
      for (let i = 0; i < count; i++) out.push(r, g, b, alpha);
    }
    return Uint8ClampedArray.from(out);
  };
  const hueOf = (hex) => rgbToHsl(...hexToRgb(hex))[0];

  test('picks the dominant saturated color', () => {
    const color = extractAccent(pixels(['#1a73e8', 300], ['#ffffff', 600], ['#000000', 200]));
    assert.ok(Math.abs(hueOf(color) - hueOf('#1a73e8')) < 8, color);
  });

  test('a black-and-white logo gets the grey look; only an invisible image gives nothing', () => {
    assert.equal(extractAccent(pixels(['#000000', 300], ['#ffffff', 300], ['#808080', 300])), MONO_COLOR);
    assert.equal(extractAccent(pixels(['#1a73e8', 300, 0])), null);
  });

  test('red and green logos keep their color', () => {
    const red = extractAccent(pixels(['#d93025', 400], ['#ffffff', 600]));
    assert.ok(Math.abs(hueOf(red) - hueOf('#d93025')) < 8, red);
    const green = extractAccent(pixels(['#2e9e44', 500], ['#d93025', 200], ['#7b3fe4', 150]));
    assert.ok(Math.abs(hueOf(green) - hueOf('#2e9e44')) < 8, green);
  });

  test('reads the logos the old rules gave up on', () => {
    const hue = (color, expected) => assert.ok(Math.abs(hueOf(color) - hueOf(expected)) < 8, `${color} vs ${expected}`);
    hue(extractAccent(pixels(['#0b1f4b', 300], ['#ffffff', 700])), '#0b1f4b'); // dark navy
    hue(extractAccent(pixels(['#c9a24b', 30], ['#000000', 970])), '#c9a24b'); // a thin gold line on black
    hue(extractAccent(pixels(['#b5121b', 900], ['#ffffff', 100])), '#b5121b'); // a full red square
    hue(extractAccent(pixels(['#6d4c41', 400], ['#f5f0e6', 600])), '#6d4c41'); // brown on cream paper
  });

  test('every logo color gives a dark, readable page that clearly carries its hue', () => {
    for (let h = 0; h < 360; h += 15) {
      for (const [s, l] of [[0.9, 0.5], [0.6, 0.2], [0.4, 0.75]]) {
        const color = rgbToHex(...hslToRgb(h, s, l));
        const t = brandTheme(color);
        for (const surface of ['--bg', '--surface', '--surface-2']) {
          assert.ok(contrast(t['--text'], t[surface]) >= 7, `text on ${surface} for ${color}`);
          assert.ok(contrast(t['--muted'], t[surface]) >= 4.5, `muted on ${surface} for ${color}`);
          assert.ok(contrast(t['--accent'], t[surface]) >= 3, `accent on ${surface} for ${color}`);
        }
        assert.ok(contrast(t['--accent'], t['--on-accent']) >= 4.5, `button text for ${color}`);
        assert.ok(contrast(t['--danger'], t['--surface-2']) >= 4.5, `cancel text for ${color}`);
        const [bgHue, bgSat] = rgbToHsl(...hexToRgb(t['--bg']));
        const gap = Math.min(Math.abs(bgHue - h), 360 - Math.abs(bgHue - h));
        assert.ok(gap < 12 && bgSat >= 0.25, `background of ${color} carries its hue: ${t['--bg']}`);
      }
    }
    const grey = brandTheme(MONO_COLOR);
    assert.equal(rgbToHsl(...hexToRgb(grey['--bg']))[1], 0, 'a black-and-white logo stays truly neutral');
  });

  test('readableAccent lifts dark colors and picks a legible ink', () => {
    const dark = readableAccent('#0b1f4b');
    assert.ok(contrast(dark.color, BG) >= 3, `${dark.color} vs graphite`);
    const light = readableAccent('#ffd54f');
    assert.equal(light.ink, '#17191d');
    assert.ok(contrast(light.color, light.ink) >= 4.5);
  });

  test('every page of a branch wears its color', () => {
    assert.match(read('public/js/customer.js'), /applyTheme\(document\.documentElement, shop\.theme\)/);
    assert.match(read('public/js/qr.js'), /applyTheme\(document\.documentElement, state\.shop\.theme\)/);
    assert.match(read('public/js/bar.js'), /applyTheme\(document\.documentElement, state\.shop\.theme\)/);
    assert.match(read('public/js/brand.js'), /applyTheme\(document\.documentElement, data\.brand\.theme\)/);
    assert.match(read('public/js/settings.js'), /applyTheme\(document\.documentElement/);
    assert.match(read('public/js/demo.js'), /applyTheme\(document\.documentElement, info\.theme\)/);
  });
});

describe('Google review prompt', () => {
  const GOOGLE = 'https://search.google.com/local/writereview?placeid=ChIJ123';
  const googleLinks = (html) => html.match(/<a [^>]*id="review-link"[^>]*>/g) ?? [];

  test('NO GATING: just the Google button, nothing asked first, opening in a new tab', () => {
    const links = googleLinks(reviewHtml({ googleUrl: GOOGLE }));
    assert.equal(links.length, 1);
    assert.match(links[0], /target="_blank"[^>]*rel="noopener"/);
    assert.ok(links[0].includes(`href="${esc(GOOGLE)}"`));
  });

  test('no stars any more, and nothing without a Google link', () => {
    assert.equal((reviewHtml({ googleUrl: GOOGLE }).match(/data-rating=/g) ?? []).length, 0);
    assert.equal(reviewHtml({}), '');
  });

  test('shows after pickup only and counts the tap', () => {
    const js = read('public/js/customer.js');
    assert.match(js, /order\.status === 'picked' && Boolean\(shop\?\.googleReviewUrl\)/);
    assert.match(js, /sendBeacon\?\.\(`\$\{branchApi\}\/orders\/\$\{encodeURIComponent\(order\.id\)\}\/review-click`/);
    // Rewards never depend on reviews: the review card does not touch loyalty.
    const code = read('public/js/review.js').replace(/^\s*(\/\/|\*).*$/gm, '');
    assert.doesNotMatch(code, /loyal|stamp|reward/i);
  });
});

describe('promo space', () => {
  test('only while preparing, plain text + image, never HTML or links', () => {
    const js = read('public/js/customer.js');
    const body = js.slice(js.indexOf('function renderPromo'), js.indexOf('function render()'));
    assert.match(body, /order\?\.status === 'preparing' \? shop\?\.promo : null/);
    assert.match(body, /p\.textContent = promo\.text/);
    assert.doesNotMatch(body, /innerHTML|createElement\('a'\)|href/);
    assert.match(read('public/s.html'), /id="card-number"[\s\S]*id="card-promo"/, 'below the number');
  });
});

describe('esc()', () => {
  test('escapes HTML special characters', () => {
    assert.equal(esc('<img src=x onerror="alert(1)">'), '&lt;img src=x onerror=&quot;alert(1)&quot;&gt;');
    assert.equal(esc("Tom & Jerry's"), 'Tom &amp; Jerry&#39;s');
  });

  test('handles non-strings', () => {
    assert.equal(esc(null), '');
    assert.equal(esc(undefined), '');
    assert.equal(esc(42), '42');
  });
});

describe('service worker', () => {
  function loadWorker() {
    const handlers = {};
    const shown = [];
    const closed = [];
    const open = new Map();
    const self = {
      addEventListener: (type, fn) => {
        handlers[type] = fn;
      },
      skipWaiting() {},
      clients: { claim: async () => {}, matchAll: async () => [], openWindow: async () => {} },
      location: { origin: 'https://pager.test' },
      registration: {
        async showNotification(title, options) {
          shown.push({ title, options });
          open.set(options.tag, { close: () => closed.push(options.tag) });
        },
        async getNotifications({ tag }) {
          return open.has(tag) ? [open.get(tag)] : [];
        },
      },
    };
    vm.runInNewContext(read('public/sw.js'), { self, URL, console });
    const push = async (data) => {
      let pending;
      handlers.push({ data: { json: () => data }, waitUntil: (p) => (pending = p) });
      await pending;
    };
    return { push, shown, closed };
  }

  const order = { orderId: 'abc123', shopId: 'cafe', shopName: 'Café', number: 7, message: 'm' };

  test('preparing: one silent, sticky notification tagged per order', async () => {
    const sw = loadWorker();
    await sw.push({ ...order, status: 'preparing' });
    const { options } = sw.shown[0];
    assert.equal(options.tag, 'order-abc123');
    assert.equal(options.requireInteraction, true);
    assert.equal(options.silent, true);
    assert.equal(options.renotify, false);
    assert.equal(options.vibrate, undefined);
  });

  test('ready: same tag, renotify with sound and vibration', async () => {
    const sw = loadWorker();
    await sw.push({ ...order, status: 'preparing' });
    await sw.push({ ...order, status: 'ready' });
    const { title, options } = sw.shown[1];
    assert.equal(options.tag, 'order-abc123');
    assert.equal(options.requireInteraction, true);
    assert.equal(options.renotify, true);
    assert.equal(options.silent, false);
    assert.ok(Array.isArray(options.vibrate) && options.vibrate.length > 0);
    assert.match(title, /7/);
    // Posted anew (the quiet one closed first), so Android sounds it.
    assert.deepEqual(sw.closed, ['order-abc123']);
  });

  test('delivery, on its way: posted anew with one sound and a short buzz', async () => {
    const sw = loadWorker();
    await sw.push({ ...order, status: 'preparing' });
    await sw.push({ ...order, status: 'out_for_delivery', message: 'طلبك في الطريق مع أحمد' });
    const { title, options } = sw.shown[1];
    assert.equal(title, 'طلبك رقم 7 في الطريق');
    assert.equal(options.body, 'طلبك في الطريق مع أحمد');
    assert.deepEqual([options.renotify, options.silent], [true, false]);
    assert.deepEqual([...options.vibrate], [300, 150, 300]);
    assert.deepEqual(sw.closed, ['order-abc123']);
  });

  test('picked / expired: the notification is closed', async () => {
    for (const status of ['picked', 'expired', 'cancelled']) {
      const sw = loadWorker();
      await sw.push({ ...order, status: 'ready' });
      await sw.push({ ...order, status });
      assert.equal(sw.shown.length, 1);
      assert.deepEqual(sw.closed, ['order-abc123']);
    }
  });
});

describe('the alarm stream on the customer page', () => {
  test('a tap starts the stream of this order; a tap on the ring acks it and mutes what is on its way; closed stops it', async () => {
    const made = [];
    const posts = [];
    class FakeAudio {
      constructor() {
        this.attrs = {};
        this.paused = true;
        this.muted = false;
        this.readyState = 0;
        this.error = null;
        this.listeners = {};
        made.push(this);
      }
      setAttribute(k, v) { this.attrs[k] = v; }
      getAttribute(k) { return k === 'src' ? this.src ?? null : this.attrs[k]; }
      removeAttribute(k) { if (k === 'src') this.src = undefined; }
      addEventListener(n, fn) { this.listeners[n] = fn; }
      play() { this.paused = false; this.readyState = 4; return Promise.resolve(); }
      pause() { this.paused = true; }
      load() {}
    }
    const session = { metadata: null, handlers: {}, setActionHandler(n, fn) { this.handlers[n] = fn; } };
    globalThis.Audio = FakeAudio;
    globalThis.MediaMetadata = class { constructor(m) { Object.assign(this, m); } };
    Object.defineProperty(globalThis, 'navigator', { value: { mediaSession: session }, configurable: true });
    const realFetch = globalThis.fetch;
    globalThis.fetch = async (url, init) => { posts.push({ url, body: JSON.parse(init.body) }); return new Response('{}'); };
    try {
      const { AlarmStream } = await import('../public/js/lockscreen.js');
      const alarm = new AlarmStream();
      let ready = false;
      alarm.start('/api/b/cafe-a/orders/o1', () => ready);
      assert.equal(made.length, 1);
      assert.match(made[0].src, /^\/api\/b\/cafe-a\/orders\/o1\/alarm\.mp3\?s=[0-9a-f]{24}&ring=0$/);
      assert.equal(alarm.live, true);
      alarm.start('/api/b/cafe-a/orders/o1', () => ready);
      assert.equal(made.length, 1, 'one element, the same stream while it plays');
      assert.ok(session.handlers.pause, 'the lock screen pause button does not stop the alarm');

      alarm.show({ title: 'طلبك رقم 3', text: 'بيتحضر', shopName: 'Café' });
      assert.equal(session.metadata.title, 'طلبك رقم 3');

      alarm.ack();
      await new Promise((r) => setTimeout(r, 0));
      assert.equal(made[0].muted, true, 'the ring already on its way plays muted');
      assert.equal(posts[0].url, '/api/b/cafe-a/orders/o1/alarm/ack');
      assert.match(posts[0].body.s, /^[0-9a-f]{24}$/);
      alarm.unmute();
      assert.equal(made[0].muted, false, 'a new ring is heard');

      alarm.stop();
      assert.equal(made[0].paused, true);
      assert.equal(session.metadata, null);
      ready = true;
      alarm.start('/api/b/cafe-a/orders/o2', () => ready);
      assert.match(made[0].src, /orders\/o2\/alarm\.mp3\?s=\w+&ring=1$/, 'an order already ready rings at once');

      // Ready while off screen: a fresh stream, opened ringing, replaces the late one once it plays.
      const oldSid = made[0].src.match(/s=(\w+)/)[1];
      alarm.ringNow();
      await new Promise((r) => setTimeout(r, 0));
      assert.equal(made.length, 2);
      assert.match(made[1].src, /orders\/o2\/alarm\.mp3\?s=\w+&ring=1$/);
      assert.notEqual(made[1].src.match(/s=(\w+)/)[1], oldSid, 'its own stream id');
      assert.equal(made[0].paused, true, 'the late stream stops');
      assert.equal(made[0].src, undefined);
      assert.equal(alarm.live, true);

      // A browser that refuses to start it: the stream already playing stays.
      FakeAudio.prototype.play = function play() { return Promise.reject(new Error('NotAllowedError')); };
      alarm.ringNow();
      await new Promise((r) => setTimeout(r, 0));
      assert.equal(made.length, 3);
      assert.equal(made[2].src, undefined, 'the refused one is dropped');
      assert.equal(made[1].paused, false, 'the one playing goes on');
    } finally {
      globalThis.fetch = realFetch;
      delete globalThis.Audio;
      delete globalThis.MediaMetadata;
      delete globalThis.navigator;
    }
  });

  test('the customer page: armed at a tap, the page rings on screen and the stream when locked, stopped when closed', () => {
    const js = read('public/js/customer.js');
    assert.match(js, /document\.addEventListener\('click', primeSound, \{ once: true \}\)/);
    assert.match(js, /document\.addEventListener\('touchend', primeSound, \{ once: true \}\)/);
    assert.match(js, /function primeSound\(\) \{\n\s*soundPrimed = true;\n\s*chime\.unlock\(\);\n\s*armAlarm\(\);/, 'a tap unlocks the page chime too');
    assert.match(js, /if \(onScreen\(\) \|\| !alarm\.live\) chime\.play\('ready'\)/);
    assert.match(js, /if \(ringing\) alarm\.setMuted\(document\.visibilityState === 'visible'\)/);
    assert.match(js, /stopRinging\(true\);\n\s*alarm\.ack\(\);/);
    assert.match(js, /releaseAwake\(\);\n\s*alarm\.stop\(\);/);
    assert.match(read('src/app.js'), /"media-src 'self'"/);
    assert.doesNotMatch(read('public/js/lockscreen.js'), /noise|NOISE/, 'no hiss track any more');
  });
});

describe('no tap yet (a shared link, the order QR, a delivery link): a sheet turns the ring on', () => {
  test('shown while the order is prepared and nothing plays; a tap anywhere on it primes the sound', () => {
    const js = read('public/js/customer.js');
    assert.match(js, /const show = gateDue && !soundPrimed && !alarm\.live && order\?\.status === 'preparing';/);
    assert.match(js, /\$\('sound-gate'\)\.addEventListener\('click'/);
    const html = read('public/s.html');
    assert.match(html, /id="sound-gate"[^>]*hidden/);
    assert.match(html, /id="sound-on"[^>]*data-t="sound_button"/);
  });

  test('«فعّل التنبيه» stays orange (and calls) until this page had a tap, even with notifications on from before', () => {
    const js = read('public/js/customer.js');
    assert.match(js, /if \(!pushOn \|\| !soundPrimed \|\| button\.disabled\) return;/);
    assert.doesNotMatch(js.slice(js.indexOf('async function autoSubscribe'), js.indexOf('function markEnabled')), /classList\.add\('is-on'\)/);
    assert.match(read('public/css/customer.css'), /\.enable:not\(\.is-on\):not\(:disabled\) \{\n\s*animation: call/);
  });

  test('a delivery rings when it leaves, until this phone taps; the stream is armed for delivery too', () => {
    const js = read('public/js/customer.js');
    assert.doesNotMatch(js, /if \(order\.type === 'delivery'\) return;/);
    assert.match(js, /if \(order\?\.status === 'out_for_delivery'\) return !store\.get\(outKey\(order\)\);/);
    assert.match(js, /else if \(order\.status === 'out_for_delivery' && ringDue\(\)\) showReady\('out'\);/);
  });
});

describe('«شارك الطلب»', () => {
  test('the order’s own joining link, the share sheet or a copy, hidden when closed, ready or sharing is off', () => {
    const js = read('public/js/customer.js');
    assert.match(js, /\?o=\$\{encodeURIComponent\(order\.id\)\}&j=1/);
    assert.match(js, /navigator\.share\(/);
    assert.match(js, /navigator\.clipboard\.writeText/);
    assert.match(js, /\$\('share'\)\.hidden = closed \|\| order\.status === 'ready' \|\| !shop\?\.orderShare;/);
    assert.match(read('public/s.html'), /id="share"[^>]*hidden/);
  });
});

describe('dashboards on Bootstrap', () => {
  for (const page of ['public/brand.html', 'public/super.html']) {
    test(`${page}: Bootstrap RTL first, our bridge and tokens after it`, () => {
      const html = read(page);
      const order = ['/vendor/bootstrap/bootstrap.rtl.min.css', '/css/bs-bridge.css', '/css/base.css', '/css/admin.css'].map((href) => html.indexOf(`href="${href}"`));
      assert.ok(order.every((i) => i > 0), 'all four stylesheets are linked');
      assert.deepEqual([...order].sort((a, b) => a - b), order, 'in this order');
      assert.match(html, /data-bs-theme="dark"/);
      assert.match(html, /<body data-powered="inline">/, 'Powered by closes the page, never covers it');
    });
  }

  test('the vendored Bootstrap is the RTL build, with its license and no source map link', () => {
    const css = read('public/vendor/bootstrap/bootstrap.rtl.min.css');
    assert.match(css, /Bootstrap {2}v5\.3\.3/);
    assert.doesNotMatch(css, /sourceMappingURL/);
    assert.match(read('public/vendor/bootstrap/LICENSE'), /MIT License/);
  });

  test('owner page: one tab bar for phones, pills for wider screens, a pane per tab', () => {
    const html = read('public/brand.html');
    assert.equal((html.match(/data-tabs/g) ?? []).length, 2);
    for (const pane of ['branches', 'analytics', 'apps', 'account']) assert.match(html, new RegExp(`data-pane="${pane}"`));
  });

  test('inline Powered by: a class, not the fixed bar', () => {
    const doc = fakeDocument();
    doc.body.dataset = { powered: 'inline' };
    const footer = mountPoweredBy(doc);
    assert.equal(footer.className, 'powered-by is-inline');
  });
});

describe('renewal wording (owner cards, cashier settings)', async () => {
  const { renewalInfo } = await import('../public/js/dashboard.js');
  const until = Date.UTC(2026, 11, 1);

  test('trial and paid periods: days left, soon from 7 days', () => {
    assert.deepEqual(
      [renewalInfo({ status: 'trial', until, daysLeft: 4 }).title, renewalInfo({ status: 'trial', until, daysLeft: 4 }).soon],
      ['التجربة المجانية: فاضل 4 أيام', true],
    );
    const paid = renewalInfo({ status: 'active', until, daysLeft: 23 }, { amountEgp: 750 });
    assert.equal(paid.title, 'التجديد: فاضل 23 يوم');
    assert.match(paid.detail, /آخر دفعة 750 جنيه/);
    assert.equal(paid.soon, false);
    assert.equal(renewalInfo({ status: 'active', until, daysLeft: 1 }).title, 'التجديد: فاضل يوم واحد');
    assert.equal(renewalInfo({ status: 'active', until, daysLeft: 0 }).title, 'التجديد: آخر يوم النهارده');
  });

  test('no expiry: nothing to show; late or stopped: always flagged', () => {
    assert.equal(renewalInfo({ status: 'active', until: null, daysLeft: null }), null);
    assert.equal(renewalInfo({ status: 'past_due', until, daysLeft: 2 }).soon, true);
    assert.equal(renewalInfo({ status: 'suspended', reason: 'unpaid', until: null }).title, 'الفرع متوقف');
  });
});

describe('customer texts', async () => {
  const { cleanTexts, setTexts, t, tHtml, TEXT_DEFAULTS } = await import('../public/js/texts.js');
  const { aheadText } = await import('../public/js/queue-text.js');

  test('defaults, the brand wording, and the values filled in', () => {
    setTexts({});
    assert.equal(aheadText(3), 'قدامك 3 طلبات');
    setTexts({ ahead_many: 'فيه {n} قبلك' });
    assert.equal(aheadText(4), 'فيه 4 قبلك');
    assert.equal(t('order_label'), TEXT_DEFAULTS.order_label);
    setTexts({});
  });

  test('HTML: the sentence and the values are escaped, values in strong', () => {
    setTexts({ loyalty_won: '<b>yay</b> {reward}' });
    const esc = (s) => s.replace(/</g, '&lt;');
    assert.equal(tHtml('loyalty_won', { reward: '<x>' }, esc), '&lt;b>yay&lt;/b> <strong>&lt;x></strong>');
    setTexts({});
  });

  test('cleaning: known keys, trimmed, not empty, not the default', () => {
    assert.deepEqual(cleanTexts({ order_label: '  رقمك  ', ready_title: 'طلبك جاهز', x: 'y', note_hint: '' }).texts, { order_label: 'رقمك' });
    assert.equal(cleanTexts({ order_label: 'x'.repeat(161) }).field, 'order_label');
  });
});

describe('a device clock that is off', () => {
  test('ages and waits count on the server’s clock once it is known', () => {
    const real = Date.now();
    // The server says it is 2 hours earlier than this device thinks (a cashier PC set wrong).
    syncClock(real - 2 * 3600_000);
    try {
      assert.ok(Math.abs(serverNow() - (real - 2 * 3600_000)) < 1000);
      const justNow = real - 2 * 3600_000;
      assert.equal(elapsedLabel(justNow), 'دلوقتي', 'a new order is new, not 2 hours old');
      assert.equal(elapsedLabel(justNow - 5 * 60_000), 'من 5 د');
      assert.match(etaText({ lowAt: justNow + 5 * 60_000, highAt: justNow + 8 * 60_000 }), /5.8/);
      syncClock(undefined); // no server time: the last known offset stays
      assert.ok(Math.abs(serverNow() - (real - 2 * 3600_000)) < 1000);
    } finally {
      syncClock(Date.now());
    }
  });
});

describe('stopped branch screen', () => {
  // Just enough DOM for showStopped.
  function trialDoc() {
    const make = (tag) => ({
      tag, children: [], attrs: {}, className: '', textContent: '',
      setAttribute(k, v) { this.attrs[k] = v; },
      append(...els) { this.children.push(...els); },
    });
    const paused = [];
    const body = make('body');
    body.className = 'has-tabbar is-ready';
    body.children = [make('div'), make('section')];
    body.classList = { contains: (c) => body.className.split(' ').includes(c) };
    body.replaceChildren = (...els) => { body.children = els; };
    return {
      body, title: 'الطلبات', paused, createElement: make,
      querySelectorAll: () => [{ pause: () => paused.push(1) }],
    };
  }

  test('the whole page becomes the message alone, and the ring stops', () => {
    const doc = trialDoc();
    assert.equal(showStopped('التجربة المجانية خلصت', doc), true);
    assert.equal(doc.body.className, 'stopped-page');
    assert.equal(doc.body.children.length, 1);
    const [main] = doc.body.children;
    assert.equal(main.attrs.role, 'alert');
    assert.deepEqual(main.children.map((el) => el.tag), ['img', 'h1']);
    assert.equal(main.children[1].textContent, 'التجربة المجانية خلصت');
    assert.equal(doc.title, 'التجربة المجانية خلصت');
    assert.equal(doc.paused.length, 1);
    assert.equal(showStopped('x', doc), true, 'once');
    assert.equal(doc.body.children[0], main);
  });

  test('without a page (Node) api() still throws the 402 with its code', async () => {
    const realFetch = globalThis.fetch;
    globalThis.fetch = async () => new Response(JSON.stringify({ error: 'الاشتراك خلص', code: 'branch_stopped', reason: 'unpaid' }), {
      status: 402, headers: { 'content-type': 'application/json' },
    });
    try {
      await assert.rejects(api('/api/b/x'), (err) => err instanceof ApiError && err.status === 402 && err.data.code === 'branch_stopped');
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  test('every page that talks to the server loads the screen styles', () => {
    for (const page of ['public/s.html', 'public/bar.html', 'public/qr.html', 'public/settings.html', 'public/brand.html']) {
      assert.match(read(page), /\/css\/base\.css/, page);
    }
    assert.match(read('public/css/base.css'), /body\.stopped-page/);
  });
});

describe('self-serve pages', () => {
  test('«اطلب حساب»: every question has its label, and the ones that matter say why', () => {
    const html = read('public/signup.html');
    const questions = html.match(/<div class="q">[\s\S]*?(?=<div class="q">|<p class="form-error")/g);
    assert.equal(questions.length, 5);
    for (const q of questions) assert.match(q, /<label for="f-[a-z-]+">/, q.slice(0, 80));
    assert.equal(questions.filter((q) => /<p class="hint">[^<]{12,}/.test(q)).length, 4);
    assert.doesNotMatch(html, /password|كلمة سر/, 'no account is made here');
  });

  test('link names: suggested from Arabic or English names, typed as small English', async () => {
    const { slugify, cleanTyped, SLUG_RE } = await import('../public/js/slug.js');
    assert.equal(slugify('كافيه زد'), 'cafe-zd');
    assert.equal(slugify('Cafe Z!'), 'cafe-z');
    assert.equal(slugify('مطعم النور'), 'restaurant-alnor');
    for (const name of ['ركن الشاورما ٢', 'Burger & Co', 'ا']) assert.match(slugify(name), SLUG_RE, name);
    assert.equal(cleanTyped('My Cafe__1'), 'my-cafe1');
  });

  test('the landing page starts the sign-up and shows the price', () => {
    const html = read('public/index.html');
    assert.match(html, /href="\/signup"/);
    assert.match(html, /href="\/login"/);
    assert.match(html, /id="calc-n"/);
  });
});

describe('the QR that builds itself on the customer screen', () => {
  test('its dots are exactly the code\'s dark modules, in their places', async () => {
    const url = 'https://pager.aurexis.cc/s/demo?k=abcdefgh12345678&n=nonce-1';
    const svg = await QRCode.toString(url, { type: 'svg', errorCorrectionLevel: 'M', margin: 2, color: { dark: '#111214', light: '#ffffff' } });
    const qr = parseQrSvg(svg);
    const { modules } = QRCode.create(url, { errorCorrectionLevel: 'M' });
    const want = [];
    for (let y = 0; y < modules.size; y++) for (let x = 0; x < modules.size; x++) if (modules.get(y, x)) want.push(`${x + 2},${y + 2}`);
    assert.equal(qr.size, modules.size + 4);
    assert.equal(qr.dark, '#111214');
    assert.deepEqual(qr.modules.map((m) => `${m.x},${m.y}`).sort(), want.sort());
  });

  test('anything else is not taken for a QR', () => {
    assert.equal(parseQrSvg('<svg xmlns="http://www.w3.org/2000/svg"></svg>'), null);
  });
});

describe('the delivery map', () => {
  const from = { lat: 30.0609, lng: 31.2192 };
  const to = { lat: 30.0507, lng: 31.2003 };

  test('the way starts at the branch and ends at the door', () => {
    const path = arc(from, to);
    assert.deepEqual(path[0], [from.lng, from.lat]);
    assert.deepEqual(path.at(-1).map((v) => +v.toFixed(9)), [to.lng, to.lat]);
    assert.equal(path.length, 65);
  });

  test('the driver moves by the clock and waits just short of the door', () => {
    const trip = { leftAt: 1_000_000, minutes: 10 };
    assert.deepEqual(tripProgress(trip, trip.leftAt), { left: 10, progress: 0 });
    assert.deepEqual(tripProgress(trip, trip.leftAt + 5 * 60_000), { left: 5, progress: 0.5 });
    assert.deepEqual(tripProgress(trip, trip.leftAt + 30 * 60_000), { left: 0, progress: 0.97 });
    assert.deepEqual(tripProgress(trip, trip.leftAt - 5000), { left: 10, progress: 0 }, 'a clock a little behind');
  });
});
