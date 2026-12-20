// Shared helpers. Must stay import-safe in Node (no DOM access at module top level).

export const SPLASH_MIN_MS = 1100;

const ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

export function esc(value) {
  return String(value ?? '').replace(/[&<>"']/g, (c) => ESCAPES[c]);
}

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export class ApiError extends Error {
  constructor(status, message, data) {
    super(message);
    this.status = status;
    this.data = data;
  }
}

export async function api(path, { method = 'GET', body, raw, contentType, headers = {} } = {}) {
  const init = { method, headers: { ...headers }, credentials: 'same-origin' };
  if (raw !== undefined) {
    init.body = raw;
    init.headers['content-type'] = contentType;
  } else if (body !== undefined || method !== 'GET') {
    init.body = JSON.stringify(body ?? {});
    init.headers['content-type'] = 'application/json';
  }
  let res;
  try {
    res = await fetch(path, init);
  } catch {
    throw new ApiError(0, 'مفيش اتصال بالإنترنت. جرّب تاني');
  }
  noteBuild(res.headers.get('x-build'));
  const data = (res.headers.get('content-type') ?? '').includes('json') ? await res.json() : null;
  if (res.status === 402 && data?.code === STOPPED_CODE && showStopped(data.error)) {
    // The page is over: nothing that called the server goes on (no error toasts, no retries).
    return new Promise(() => {});
  }
  if (!res.ok) throw new ApiError(res.status, data?.error ?? 'حصلت مشكلة. جرّب تاني', data);
  return data;
}

// ---------- a stopped branch ----------
// The server answers anything about a stopped branch (or brand) with this code and the reason
// in words (src/plans.js): «التجربة المجانية خلصت», «الاشتراك خلص» or «الخدمة متوقفة». Every
// page then shows that message alone, full screen, and nothing else.

export const STOPPED_CODE = 'branch_stopped';
const STOPPED_TEXT = 'الخدمة متوقفة';
// The super may give the branch more days, a payment or a restart: the screen checks again now and then.
const STOPPED_RECHECK_MS = 10 * 60_000;

/** Replaces the whole page with the message. True once it's on screen. */
export function showStopped(message = STOPPED_TEXT, doc = globalThis.document) {
  if (!doc?.body) return false;
  if (doc.body.classList.contains('stopped-page')) return true;
  for (const media of doc.querySelectorAll('audio, video')) media.pause();
  const main = doc.createElement('main');
  main.className = 'stopped-screen';
  main.setAttribute('role', 'alert');
  const mark = doc.createElement('img');
  mark.className = 'stopped-screen-mark';
  mark.src = '/img/brand/app-tile.svg';
  mark.alt = '';
  const title = doc.createElement('h1');
  title.textContent = message || STOPPED_TEXT;
  main.append(mark, title);
  doc.body.className = 'stopped-page';
  doc.body.replaceChildren(main);
  doc.title = title.textContent;
  if (doc === globalThis.document) setTimeout(() => globalThis.location.reload(), STOPPED_RECHECK_MS);
  return true;
}

// ---------- a new version on the server: staff pages reload themselves ----------
// Every reply carries the server's build. A page that opted in reloads once the build changes,
// at a moment it loses nothing: no form or sheet open, nothing being typed, nothing unsent.

let autoReload = false;
let seenBuild = null;
let reloading = false;
const holds = [];

/** Staff pages (cashier, customer screen, owner, super) take new versions by themselves. */
export function reloadOnNewVersion() {
  autoReload = true;
}

/** The page says when a reload now would lose something (a tap not sent yet). */
export function holdReloadWhile(fn) {
  holds.push(fn);
}

/** Something on the page would be lost by a reload or an app update right now. */
export function pageBusy(doc = globalThis.document) {
  if (!doc) return false;
  const el = doc.activeElement;
  if (el && /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName) && el.value) return true;
  const shown = (m) => (m.checkVisibility ? m.checkVisibility() : m.offsetParent !== null);
  if ([...doc.querySelectorAll('[aria-modal="true"]')].some(shown)) return true;
  return holds.some((fn) => {
    try {
      return fn();
    } catch {
      return false;
    }
  });
}

export function noteBuild(build) {
  if (!build) return;
  if (seenBuild == null) {
    seenBuild = build;
    return;
  }
  if (build === seenBuild || !autoReload || reloading || typeof location === 'undefined') return;
  reloading = true;
  const attempt = () => {
    if (pageBusy()) setTimeout(attempt, 5000);
    else location.reload();
  };
  attempt();
}

export function shopIdFromPath(pathname) {
  return decodeURIComponent(pathname.split('/')[2] ?? '');
}

/** Running inside the brand's cashier app (cookie set by /app/<brand>/start). */
export function isCashierApp(doc = globalThis.document) {
  return Boolean(doc) && /(^|;\s*)sp_app=/.test(doc.cookie ?? '');
}

/**
 * Light mode (glass.css [data-lite]): no live blur, nothing that animates forever. On in the
 * cashier apps (a PC that shows the screen all day) and on weak devices (4 cores or fewer, or
 * 4 GB of memory or less; never on an iPhone or iPad). `?lite=0` / `?lite=1` forces it, for a look on any device.
 */
export function wantsLite(doc = globalThis.document, nav = globalThis.navigator) {
  const forced = new URLSearchParams(globalThis.location?.search ?? '').get('lite');
  if (forced === '0' || forced === '1') return forced === '1';
  if (isCashierApp(doc)) return true;
  // iPhones and iPads draw the glass smoothly, and Safari may report fewer cores than it has.
  if (nav && isIOS(nav)) return false;
  const cores = nav?.hardwareConcurrency ?? 8;
  const memory = nav?.deviceMemory ?? 8;
  return cores <= 4 || memory <= 4;
}

if (globalThis.document?.documentElement && wantsLite()) globalThis.document.documentElement.dataset.lite = '';

export function isIOS(nav) {
  return /iP(hone|ad|od)/.test(nav.userAgent) || (nav.platform === 'MacIntel' && nav.maxTouchPoints > 1);
}

// The device's clock can be minutes off (a cashier PC never synced, a phone set by hand): every
// "how long ago" and "late" counts on the server's clock, learnt from its replies.
let clockOffset = 0;
export const serverNow = () => Date.now() + clockOffset;
export function syncClock(serverTime) {
  if (Number.isFinite(serverTime)) clockOffset = serverTime - Date.now();
}

export function minutesSince(ts, now = serverNow()) {
  return Math.max(0, Math.floor((now - ts) / 60000));
}

export function elapsedLabel(ts, now = serverNow()) {
  const m = minutesSince(ts, now);
  if (m < 1) return 'دلوقتي';
  if (m < 60) return `من ${m} د`;
  return `من ${Math.floor(m / 60)} س ${m % 60} د`;
}

export function base64UrlToBytes(value) {
  const pad = '='.repeat((4 - (value.length % 4)) % 4);
  const bin = atob((value + pad).replace(/-/g, '+').replace(/_/g, '/'));
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}
