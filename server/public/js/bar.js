import { Chime } from './chime.js';
import { watchAppUpdates } from './app-update.js';
import { accentFromImage, applyTheme } from './color.js';
import { icons } from './icons.js';
import { loadStaffState, staffEvents, toast } from './staff.js';
import { maybeTour } from './tour.js';
import { api, elapsedLabel, esc, holdReloadWhile, reloadOnNewVersion, serverNow, shopIdFromPath, syncClock } from './util.js';

const LONG_PRESS_MS = 500;
const MOVE_CANCEL_PX = 10;
const STATUS_LABEL = { preparing: 'بيتحضّر', ready: 'جاهز', out_for_delivery: 'في الطريق' };
const LATE_CHIME_KEY = 'sp:late-chime';
const NEW_MS = 60_000;

const $ = (id) => document.getElementById(id);
const shopId = shopIdFromPath(location.pathname);
const base = `/api/bar/${encodeURIComponent(shopId)}`;
const chime = new Chime();
const orders = new Map();
const fresh = new Set();
let sheetOrderId = null;
let lateAfterMs = 10 * 60_000;
const lateAlerted = new Set();

const lateChimeOn = () => {
  try {
    return localStorage.getItem(LATE_CHIME_KEY) === '1';
  } catch {
    return false;
  }
};
// What the receipt says: "2-1008" from a POS with several terminals, else the number.
const receiptNo = (o) => o.ref ?? String(o.number);
const isLate = (o, now = serverNow()) => o.status === 'preparing' && now - o.createdAt > lateAfterMs;

// ---------- render ----------

function sorted() {
  return [...orders.values()].sort((a, b) => a.createdAt - b.createdAt);
}

// Loyalty reward attached to the order and not handed over yet.
const hasReward = (o) => Boolean(o.reward && !o.reward.redeemed);

// Delivery (owner setting): the branch's drivers, for «خرج للتوصيل».
let deliveryOn = false;
let drivers = [];
const isDelivery = (o) => o.type === 'delivery';

// The message the delivery customer gets on WhatsApp, with the order's own link.
const waUrl = (o) => `https://wa.me/${o.customer.wa}?text=${encodeURIComponent(
  `أهلًا، طلبك رقم ${receiptNo(o)} من ${o.shopName} بيتحضّر. تابعه من هنا، وهيجيلك تنبيه أول ما يخرج مع المندوب:\n${o.link}`,
)}`;

// The stamp card on one product (owner setting; null = a stamp with every order).
let stampProduct = null;
const asksProduct = (o) => Boolean(stampProduct && o.card);

/** At handover: does the order have the card's product? true / false, null = not handed over. */
function askProduct(o) {
  const sheet = $('stamp-sheet');
  $('stamp-title').textContent = `رقم ${receiptNo(o)} فيه ${stampProduct}؟`;
  sheet.querySelector('[data-stamp="yes"]').textContent = `أيوه، فيه ${stampProduct} (ياخد ختم)`;
  sheet.querySelector('[data-stamp="no"]').textContent = 'لأ، مفيهوش';
  return new Promise((resolve) => {
    const done = (value) => {
      sheet.hidden = true;
      sheet.onclick = null;
      document.removeEventListener('keydown', onKey);
      resolve(value);
    };
    const onKey = (e) => {
      if (e.key === 'Escape') done(null);
    };
    sheet.onclick = (e) => {
      if (e.target === sheet) return done(null);
      const b = e.target.closest('[data-stamp]');
      if (b) done(b.dataset.stamp === 'back' ? null : b.dataset.stamp === 'yes');
      return undefined;
    };
    document.addEventListener('keydown', onKey);
    sheet.hidden = false;
    sheet.querySelector('[data-stamp="yes"]').focus();
  });
}

const pickedToast = (o, updated, product) => {
  if (hasReward(o)) return `رقم ${receiptNo(updated)} اتسلّم. المكافأة متسلّمتش، هتفضل لطلبه الجاي`;
  return product ? `رقم ${receiptNo(updated)} اتسلّم، وخد ختم` : `رقم ${receiptNo(updated)} اتسلّم`;
};

// A tile: what it is now (a pill) and how long, the number big, and one line under it, which
// says what the next tap does or what the order is (a takeaway receipt, a delivery).
function tileHtml(o) {
  const late = isLate(o);
  const icon = o.status === 'ready' ? icons.bell(14) : o.status === 'out_for_delivery' ? icons.scooter(14) : icons.clock(14);
  const rings = o.status === 'ready' && o.notifyCount > 1 ? ` ×${o.notifyCount}` : '';
  const isNew = fresh.has(o.id);
  // «جديد» for its first minute, so a cashier looking up sees what just came in.
  const recent = serverNow() - o.createdAt < NEW_MS;
  let label = late ? 'متأخر' : STATUS_LABEL[o.status];
  if (o.status === 'ready') label = `جاهز${rings}`;
  else if (o.status === 'preparing' && recent && !late) label = 'جديد';
  else if (isDelivery(o) && o.status === 'preparing' && !late) label = 'توصيل';
  let hint = o.status === 'ready' ? 'دوسة = استلم' : 'دوسة = جاهز';
  if (o.status === 'out_for_delivery') hint = o.driver ? `مع ${o.driver.name} · في الطريق` : 'في الطريق';
  else if (o.receipt) hint = `تيكاواي · فاتورة ${o.receipt}`;
  else if (isDelivery(o) && o.status === 'preparing') hint = 'دوسة = اختار المندوب';
  const gift = hasReward(o);
  return `
    <button class="tile${isNew ? ' is-new' : ''}${late ? ' is-late' : ''}" role="listitem" type="button"
            data-id="${esc(o.id)}" data-status="${esc(o.status)}"${recent && o.status === 'preparing' && !late ? ' data-recent="true"' : ''}${isDelivery(o) ? ' data-delivery="true"' : ''}
            aria-label="طلب ${esc(receiptNo(o))}${o.receipt ? `، فاتورة ${esc(o.receipt)}` : ''}، ${esc(label)}${gift ? '، عليه مكافأة' : ''}">
      <span class="tile-foot">
        <span class="tile-status">${icon}<span class="tile-label">${esc(label)}${o.status === 'ready' ? '<span class="tile-ringing"> · بيرن</span>' : ''}</span></span>
        <span class="tile-time">${esc(elapsedLabel(o.createdAt))}</span>
      </span>
      <span class="tile-num num">${esc(receiptNo(o))}</span>
      <span class="tile-hint">${gift ? `<span class="tile-gift" title="عليه مكافأة">${icons.gift(14)}</span>` : ''}<span class="tile-label">${esc(hint)}</span></span>
      ${isDelivery(o) && o.customer ? `<span class="tile-type num" dir="ltr">${esc(o.customer.phone)}</span>` : ''}
    </button>`;
}

// One chime per order when it crosses the late threshold (only if this screen opted in).
function checkLate() {
  for (const o of orders.values()) {
    if (isLate(o) && !lateAlerted.has(o.id)) {
      lateAlerted.add(o.id);
      if (lateChimeOn()) chime.play('order');
    }
  }
}

// While a finger is on a tile the grid is not drawn again (the tile would be swapped under it
// and the tap lost); the latest state is drawn as soon as it lifts.
let gridHeld = false;
let gridStale = false;
const HOLD_MAX_MS = 3000;

function holdGrid() {
  gridHeld = true;
}

function releaseGrid() {
  gridHeld = false;
  if (gridStale) renderGrid();
}

function renderGrid() {
  if (gridHeld) {
    gridStale = true;
    return;
  }
  gridStale = false;
  const list = sorted();
  checkLate();
  $('grid').innerHTML = list.map(tileHtml).join('');
  $('empty').hidden = list.length > 0;
  const ready = list.filter((o) => o.status === 'ready').length;
  const onTheWay = list.filter((o) => o.status === 'out_for_delivery').length;
  $('board-meta').textContent = list.length
    ? `${list.length} طلب مفتوح، منهم ${ready} جاهز${onTheWay ? ` و${onTheWay} في الطريق` : ''}`
    : '';
  fresh.clear();
}

function upsert(o) {
  // Two screens on one branch: an older view (a late reply, a late event) never wins.
  const known = orders.get(o.id);
  if (known && (o.rev ?? 0) < (known.rev ?? 0)) return;
  if (o.status === 'preparing' || o.status === 'ready' || o.status === 'out_for_delivery') orders.set(o.id, o);
  else orders.delete(o.id);
  if (sheetOrderId === o.id) closeSheet();
  renderGrid();
}

// ---------- the count: next and last number, + and − ----------

let lastCounter = null;
function renderCounter(counter) {
  if (!counter) return;
  lastCounter = counter;
  $('count-next').textContent = String(counter.next ?? '—');
  $('count-last').textContent = counter.last == null ? 'لسه مفيش' : String(counter.last);
  $('count-last').classList.toggle('is-none', counter.last == null);
  $('count-minus').disabled = counter.last == null;
  $('count-waiting').hidden = !counter.waiting;
  $('count-waiting').textContent = counter.waiting
    ? `${manualMode ? 'فواتير' : 'أرقام من السيستم'} مستنية سكان: ${counter.waiting}` : '';
}

// ---------- takeaway numbers typed by the cashier ----------

let manualMode = false;

function setModes(shop) {
  stampProduct = shop.loyalty?.product ?? null;
  deliveryOn = Boolean(shop.delivery);
  $('new-delivery').hidden = !deliveryOn;
  $('delivery-help').hidden = !deliveryOn;
  manualMode = Boolean(shop.manualNumbers);
  $('manual').hidden = !manualMode;
  $('manual-help').hidden = !manualMode;
  // Typed receipts make the orders here; «طلب جديد» would skip the receipt.
  $('new-order').hidden = !shop.orderQr || manualMode;
  if (shop.printAgent) askPrinterSetup();
}

// The POS link through the receipt printer, on the Windows cashier app: the app sets the printer
// up by itself (Windows asks the cashier one «نعم»), once per PC; nothing to run by hand.
let printerAsked = false;
async function askPrinterSetup() {
  if (printerAsked || !window.ipc?.postMessage) return;
  printerAsked = true;
  try {
    const { url } = await api(`${base}/printer-setup`);
    if (url) window.ipc.postMessage(`printer:${url}`);
  } catch {
    printerAsked = false; // offline: next time the shop comes in
  }
}

async function addReceipt(e) {
  e.preventDefault();
  const input = $('manual-receipt');
  const receipt = input.value.trim();
  if (!receipt) return input.focus();
  const button = $('manual').querySelector('button');
  button.disabled = true;
  try {
    const res = await api(`${base}/receipts`, { method: 'POST', body: { receipt } });
    liveCounter(res.counter);
    if (res.order) upsert(res.order);
    input.value = '';
    toast(res.repeated
      ? `فاتورة ${res.receipt} متسجلة قبل كده، رقمها ${res.number}`
      : `فاتورة ${res.receipt}: رقم التيكاواي ${res.number}`);
  } catch (err) {
    toast(err.message, 'error');
  } finally {
    button.disabled = false;
    input.focus();
  }
  return undefined;
}

// A typed receipt cancelled: the number in the field, «الغي الفاتورة», then the same button
// again to confirm (no browser dialog: the apps don't all show one).
let cancelArmed = null;
async function cancelReceipt() {
  const input = $('manual-receipt');
  const button = $('manual-cancel');
  const receipt = input.value.trim();
  if (!receipt) {
    toast('اكتب رقم الفاتورة اللي عايز تلغيها الأول', 'error');
    return input.focus();
  }
  if (cancelArmed?.receipt !== receipt) {
    clearTimeout(cancelArmed?.timer);
    button.textContent = `متأكد؟ الغي ${receipt}`;
    button.classList.add('btn-danger');
    cancelArmed = {
      receipt,
      timer: setTimeout(() => {
        cancelArmed = null;
        button.textContent = 'الغي الفاتورة';
        button.classList.remove('btn-danger');
      }, 4000),
    };
    return undefined;
  }
  clearTimeout(cancelArmed.timer);
  cancelArmed = null;
  button.textContent = 'الغي الفاتورة';
  button.classList.remove('btn-danger');
  try {
    const res = await api(`${base}/receipts/cancel`, { method: 'POST', body: { receipt } });
    liveCounter(res.counter);
    if (res.order) upsert(res.order);
    input.value = '';
    toast(`فاتورة ${res.receipt} اتلغت (رقم ${res.number})`);
  } catch (err) {
    toast(err.message, 'error');
  }
  return undefined;
}

// ---------- delivery ----------

function openDeliverySheet() {
  const sheet = $('delivery-sheet');
  $('delivery-form').hidden = false;
  $('delivery-done').hidden = true;
  $('delivery-error').hidden = true;
  $('delivery-phone').value = '';
  sheet.hidden = false;
  $('delivery-phone').focus();
}

async function createDelivery(e) {
  e.preventDefault();
  const button = $('delivery-form').querySelector('[type=submit]');
  button.disabled = true;
  $('delivery-error').hidden = true;
  try {
    const order = await api(`${base}/orders`, { method: 'POST', body: { type: 'delivery', phone: $('delivery-phone').value } });
    upsert(order);
    $('delivery-form').hidden = true;
    $('delivery-done').hidden = false;
    $('delivery-done-text').textContent = `طلب رقم ${receiptNo(order)} اتعمل. ابعت للعميل لينك المتابعة على واتساب.`;
    const wa = $('delivery-wa');
    wa.href = waUrl(order);
    wa.innerHTML = `${icons.chat(20)}<span>ابعت اللينك على واتساب</span>`;
    wa.focus();
  } catch (err) {
    $('delivery-error').textContent = err.message;
    $('delivery-error').hidden = false;
    $('delivery-phone').focus();
  } finally {
    button.disabled = false;
  }
}

/** «خرج للتوصيل»: pick the driver; with a one-product stamp card, the cashier is asked too. */
function openDispatch(id) {
  const o = orders.get(id);
  if (!o) return;
  const sheet = $('dispatch-sheet');
  const go = $('dispatch-go');
  const select = $('dispatch-driver');
  $('dispatch-title').textContent = `رقم ${receiptNo(o)} خرج للتوصيل`;
  $('dispatch-error').hidden = true;
  $('dispatch-field').hidden = !drivers.length;
  $('dispatch-sub').textContent = drivers.length
    ? 'اختار المندوب اللي خارج بالطلب. العميل هيشوف اسمه ويقدر يكلّمه لحد ما يوصل.'
    : 'مفيش مناديب للفرع ده. صاحب البراند يضيفهم من «المناديب» في لوحته.';
  select.innerHTML = drivers.map((d) => `<option value="${d.id}">${esc(d.name)}</option>`).join('');
  go.hidden = !drivers.length;
  go.innerHTML = `${icons.scooter(20)}<span>خرج للتوصيل</span>`;
  go.onclick = async () => {
    const driverId = Number(select.value);
    const driver = drivers.find((d) => d.id === driverId);
    sheet.hidden = true;
    let product;
    if (asksProduct(o)) {
      product = await askProduct(o);
      if (product === null) return;
    }
    const updated = await act(id, 'dispatch', { driverId, ...(product ? { product: true } : {}) });
    if (updated) toast(`رقم ${receiptNo(updated)} خرج مع ${driver?.name ?? 'المندوب'}${product ? '، والعميل خد ختم' : ''}`);
  };
  sheet.hidden = false;
  (drivers.length ? select : sheet.querySelector('[data-close]')).focus();
}

function bindDeliverySheets() {
  $('new-delivery').innerHTML = `${icons.scooter(20)}<span>توصيل جديد</span>`;
  $('new-delivery').addEventListener('click', openDeliverySheet);
  $('delivery-form').addEventListener('submit', createDelivery);
  for (const id of ['delivery-sheet', 'dispatch-sheet']) {
    const sheet = $(id);
    sheet.addEventListener('click', (e) => {
      if (e.target === sheet || e.target.closest('[data-close]')) sheet.hidden = true;
      // WhatsApp opened: the sheet's job is done.
      if (e.target.closest('#delivery-wa')) setTimeout(() => { sheet.hidden = true; }, 300);
    });
  }
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    $('delivery-sheet').hidden = true;
    $('dispatch-sheet').hidden = true;
  });
}

// Order QR mode: the order exists now; the customer screen shows its QR.
async function newOrder() {
  const button = $('new-order');
  button.disabled = true;
  try {
    const order = await api(`${base}/orders`, { method: 'POST', body: {} });
    upsert(order);
    toast(`طلب رقم ${order.number}: الكود بتاعه ظاهر على شاشة العميل`);
  } catch (err) {
    toast(err.message, 'error');
  } finally {
    button.disabled = false;
  }
}

// Two screens pressing + together: the live count from the server (an event) is newer than a
// reply that arrives after it, so that reply only shows when no event came in meanwhile.
let counterEvents = 0;
const liveCounter = (counter) => {
  counterEvents++;
  renderCounter(counter);
};

async function adjustCount(delta) {
  const seen = counterEvents;
  try {
    const counter = await api(`${base}/counter`, { method: 'POST', body: { delta } });
    if (counterEvents === seen) renderCounter(counter);
    toast(delta > 0 ? `عدّينا رقم ${counter.last}. الجاي ${counter.next}` : `رجعنا رقم. الجاي ${counter.next}`);
  } catch (err) {
    if (isOffline(err)) {
      enqueue({ kind: 'counter', delta });
      const next = Math.max(1, (Number($('count-next').textContent) || 1) + delta);
      renderCounter({ next, last: next > 1 ? next - 1 : null });
      return;
    }
    toast(err.message, 'error');
    if (err.status === 409) refreshState();
  }
}

// ---------- no connection: taps are kept and sent when it is back ----------

const QUEUE_KEY = `sp:queue:${shopId}`;
const isOffline = (err) => err.status === 0;
let queue = [];
let flushing = false;

try {
  const saved = JSON.parse(localStorage.getItem(QUEUE_KEY) ?? '[]');
  // Only well-formed taps (a damaged entry would block the whole queue).
  queue = Array.isArray(saved) ? saved.filter((x) => x && typeof x === 'object' && typeof x.kind === 'string') : [];
} catch {
  queue = [];
}

function saveQueue() {
  try {
    localStorage.setItem(QUEUE_KEY, JSON.stringify(queue));
  } catch {
    /* private mode: the queue still lives in memory */
  }
  const n = queue.length;
  $('offline').hidden = !n;
  $('offline').textContent = n
    ? `مفيش اتصال بالسيرفر. ${n === 1 ? 'فيه دوسة محفوظة' : n === 2 ? 'فيه دوستين محفوظين' : `فيه ${n} دوسات محفوظة`}، وهيتبعتوا أول ما الاتصال يرجع. العملاء مش هيترن عليهم لحد ساعتها.`
    : '';
}

function enqueue(item) {
  const rid = Array.from(crypto.getRandomValues(new Uint8Array(12)), (b) => b.toString(16).padStart(2, '0')).join('');
  queue.push({ ...item, rid });
  saveQueue();
  toast('اتسجّل على الجهاز، وهيتبعت أول ما الاتصال يرجع');
}

// In order, one at a time. "Already done" (404/409) counts as sent; no connection stops here.
async function flushQueue() {
  if (flushing || !queue.length) return;
  flushing = true;
  try {
    while (queue.length) {
      const item = queue[0];
      try {
        if (item.kind === 'status') {
          await api(`${base}/orders/${encodeURIComponent(item.id)}/status`, { method: 'POST', body: { status: item.status, ...(item.from ? { from: item.from } : {}), ...(item.product ? { product: true } : {}) } });
        } else if (item.kind === 'dispatch') {
          await api(`${base}/orders/${encodeURIComponent(item.id)}/dispatch`, {
            method: 'POST', body: { driverId: item.driverId, ...(item.from ? { from: item.from } : {}), ...(item.product ? { product: true } : {}) },
          });
        } else {
          await api(`${base}/counter`, { method: 'POST', body: { delta: item.delta }, headers: { 'x-request-id': item.rid } });
        }
      } catch (err) {
        if (isOffline(err)) return;
      }
      queue.shift();
      saveQueue();
    }
    toast('الاتصال رجع، وكل الدوسات اتبعتت');
  } finally {
    flushing = false;
    if (!queue.length) refreshState();
  }
}

// ---------- actions ----------

const NEXT_STATUS = { preparing: 'ready', ready: 'picked' };

async function act(id, path, body) {
  // Every change says what this screen saw, so a second screen can't move the order twice.
  const before = orders.get(id);
  const seen = before?.status;
  // The tile moves at the tap, not a round trip later; the server's answer confirms it, and a
  // refusal puts the tile back as it was. Dispatch waits: it needs the driver picked first.
  const instant = path === 'advance' ? NEXT_STATUS[seen] : path === 'status' ? body?.status : null;
  if (before && instant && !isDelivery(before)) upsert({ ...before, status: instant });
  try {
    const updated = await api(`${base}/orders/${encodeURIComponent(id)}/${path}`, { method: 'POST', body: { ...(body ?? {}), ...(seen ? { from: seen } : {}) } });
    upsert(updated);
    return updated;
  } catch (err) {
    // Back to what it was; the cases below then show what the server says or queue the tap.
    if (before && instant && !isDelivery(before) && !isOffline(err)) upsert(before);
    if (err.status === 409 && err.data?.order) {
      upsert(err.data.order);
      toast(err.message);
      return null;
    }
    // Status changes wait for the connection; the screen moves on right away. From the order as
    // it was before the tap: the tile has already moved, so its status is one step ahead.
    const o = before;
    if (isOffline(err) && o && path === 'dispatch') {
      enqueue({ kind: 'dispatch', id, from: seen, driverId: body.driverId, ...(body.product ? { product: true } : {}) });
      const d = drivers.find((x) => x.id === body.driverId);
      upsert({ ...o, status: 'out_for_delivery', driver: d ? { name: d.name } : null });
      return null;
    }
    const status = path === 'advance' ? NEXT_STATUS[o?.status] : body?.status;
    if (isOffline(err) && o && status) {
      enqueue({ kind: 'status', id, status, from: seen, ...(body?.product ? { product: true } : {}) });
      upsert({ ...o, status });
      return null;
    }
    toast(err.message, 'error');
    if (err.status === 404 || err.status === 409) refreshState();
    return null;
  }
}

// A quick double tap would make an order ready and hand it over at once (the customer never
// rings): a second tap on the same tile right after the first is taken as the same tap.
const DOUBLE_TAP_MS = 1200;
const lastTap = new Map(); // order id -> when its tile was last tapped

async function advance(id) {
  const o = orders.get(id);
  if (!o) return;
  const now = Date.now();
  if (now - (lastTap.get(id) ?? 0) < DOUBLE_TAP_MS) return;
  lastTap.set(id, now);
  if (lastTap.size > 200) lastTap.delete(lastTap.keys().next().value);
  // Delivery: the first tap sends it out with a driver, the next one says it arrived.
  if (isDelivery(o)) {
    if (o.status === 'preparing') {
      openDispatch(id);
      return;
    }
    const done = await act(id, 'advance');
    if (done?.status === 'picked') toast(`رقم ${receiptNo(done)} وصل`);
    return;
  }
  let product;
  if (o.status === 'ready' && asksProduct(o)) {
    product = await askProduct(o);
    if (product === null) return;
  }
  const updated = await act(id, 'advance', product ? { product: true } : undefined);
  if (updated?.status === 'ready') toast(`رقم ${receiptNo(updated)} جاهز. بنرن على العميل`);
  if (updated?.status === 'picked') toast(pickedToast(o, updated, product));
}

// ---------- long-press sheet ----------

function openSheet(id) {
  const o = orders.get(id);
  if (!o) return;
  sheetOrderId = id;
  $('sheet-title').textContent = `طلب رقم ${receiptNo(o)}`;
  $('sheet-sub').textContent = `${STATUS_LABEL[o.status]}، ${elapsedLabel(o.createdAt)}`;
  const buttons = $('sheet').querySelectorAll('[data-act]');
  for (const b of buttons) {
    const a = b.dataset.act;
    if (a === 'renotify') {
      b.innerHTML = `${icons.bell()}<span>رنّ على العميل تاني</span>`;
      b.hidden = o.status !== 'ready';
    } else if (a === 'preparing') {
      b.innerHTML = `${icons.undo()}<span>رجّعه للتحضير</span>`;
      b.hidden = o.status !== 'ready' && o.status !== 'out_for_delivery';
    } else if (a === 'dispatch') {
      b.innerHTML = `${icons.scooter()}<span>خرج للتوصيل</span>`;
      b.hidden = !isDelivery(o) || o.status !== 'preparing';
    } else if (a === 'whatsapp') {
      b.innerHTML = `${icons.chat()}<span>ابعت اللينك على واتساب تاني</span>`;
      b.hidden = !isDelivery(o) || !o.customer;
    } else if (a === 'map') {
      // The door the customer put on their map: opens in the phone's or PC's own maps.
      b.innerHTML = `${icons.pin()}<span>مكان العميل على الخريطة</span>`;
      b.hidden = !isDelivery(o) || !o.mapUrl;
    } else if (a === 'picked') {
      b.innerHTML = isDelivery(o) ? `${icons.check()}<span>وصل</span>` : `${icons.bag()}<span>اتسلّم</span>`;
    } else if (a === 'cancelled') {
      b.innerHTML = `${icons.trash()}<span>إلغاء الطلب</span>`;
      b.dataset.confirm = '';
    } else if (a === 'redeem') {
      b.innerHTML = `${icons.gift()}<span>سلّم المكافأة: ${esc(o.reward?.text ?? '')}</span>`;
      b.hidden = !hasReward(o);
    }
  }
  $('sheet').hidden = false;
  $('sheet').querySelector('[data-act="picked"]').focus();
}

function closeSheet() {
  sheetOrderId = null;
  $('sheet').hidden = true;
}

async function onSheetAction(button) {
  const id = sheetOrderId;
  const a = button.dataset.act;
  if (a === 'close' || !id) return closeSheet();
  if (a === 'cancelled' && button.dataset.confirm !== 'armed') {
    button.dataset.confirm = 'armed';
    button.querySelector('span').textContent = 'دوس تاني لتأكيد الإلغاء';
    return undefined;
  }
  closeSheet();
  if (a === 'dispatch') return openDispatch(id);
  if (a === 'whatsapp') {
    const o = orders.get(id);
    if (o?.customer) window.open(waUrl(o), '_blank', 'noopener');
    return undefined;
  }
  if (a === 'map') {
    const o = orders.get(id);
    if (o?.mapUrl) window.open(o.mapUrl, '_blank', 'noopener');
    return undefined;
  }
  if (a === 'renotify') {
    const o = await act(id, 'renotify');
    if (o) toast(`رنّينا على رقم ${receiptNo(o)} تاني`);
  } else if (a === 'redeem') {
    const o = await act(id, 'redeem');
    if (o) toast(`مكافأة رقم ${receiptNo(o)} اتسجّلت`);
  } else if (a === 'picked') {
    const before = orders.get(id);
    let product;
    // Delivery: the stamp was settled when it left.
    if (before && !isDelivery(before) && asksProduct(before)) {
      product = await askProduct(before);
      if (product === null) return undefined;
    }
    const o = await act(id, 'status', { status: a, ...(product ? { product: true } : {}) });
    if (o && before) toast(isDelivery(before) ? `رقم ${receiptNo(o)} وصل` : pickedToast(before, o, product));
  } else {
    const o = await act(id, 'status', { status: a });
    if (o && a === 'cancelled') toast(`طلب ${receiptNo(o)} اتلغى`);
  }
  return undefined;
}

// ---------- tap vs long press ----------

function bindGrid() {
  const grid = $('grid');
  let press = null;

  const clear = () => {
    if (!press) return;
    clearTimeout(press.timer);
    clearTimeout(press.cap);
    press.tile.classList.remove('is-pressing');
    press = null;
    releaseGrid();
  };

  // The tile under the finger, found by its order: the grid may have been drawn again since
  // the finger went down (the reply or event of the order tapped just before).
  const tileAt = (e) => {
    const el = document.elementFromPoint(e.clientX, e.clientY) ?? e.target;
    return el?.closest?.('.tile') ?? null;
  };

  grid.addEventListener('pointerdown', (e) => {
    const tile = e.target.closest('.tile');
    if (!tile || e.button > 0) return;
    clear();
    unlockSound();
    holdGrid();
    tile.classList.add('is-pressing');
    const { id } = tile.dataset;
    press = {
      tile,
      id,
      x: e.clientX,
      y: e.clientY,
      long: false,
      timer: setTimeout(() => {
        if (!press) return;
        press.long = true;
        navigator.vibrate?.(15);
        openSheet(id);
      }, LONG_PRESS_MS),
      // A finger that never says it lifted never holds the grid for long.
      cap: setTimeout(() => clear(), HOLD_MAX_MS),
    };
  });

  grid.addEventListener('pointermove', (e) => {
    if (press && Math.hypot(e.clientX - press.x, e.clientY - press.y) > MOVE_CANCEL_PX) clear();
  });

  grid.addEventListener('pointerup', (e) => {
    if (!press) return;
    const { id, long } = press;
    // Asked before the grid is let go: drawing it again may move the tiles.
    const same = tileAt(e)?.dataset.id === id;
    clear();
    if (!long && same) advance(id);
  });

  // Lifted outside the grid: let go of it.
  window.addEventListener('pointerup', clear);
  window.addEventListener('pointercancel', clear);
  grid.addEventListener('pointercancel', clear);
  grid.addEventListener('contextmenu', (e) => e.preventDefault());

  // Keyboard: Enter/Space advances, Shift+Enter opens the sheet.
  grid.addEventListener('keydown', (e) => {
    const tile = e.target.closest('.tile');
    if (!tile || (e.key !== 'Enter' && e.key !== ' ')) return;
    e.preventDefault();
    if (e.shiftKey) openSheet(tile.dataset.id);
    else advance(tile.dataset.id);
  });
}

// ---------- sound ----------

// Always on, no button: the chime starts right away where the browser allows it (the cashier
// app, or after typing the PIN), and otherwise on the first touch or key anywhere on the page.
function unlockSound() {
  if (chime.unlocked) return;
  chime.unlock();
}

function keepSoundOn() {
  unlockSound();
  const events = ['pointerdown', 'keydown', 'touchend'];
  const onGesture = () => {
    unlockSound();
    if (chime.unlocked) for (const e of events) document.removeEventListener(e, onGesture, true);
  };
  for (const e of events) document.addEventListener(e, onGesture, true);
}

// ---------- boot ----------

async function refreshState() {
  // Taps still waiting to be sent would be undone by the server's older view.
  if (queue.length) return;
  try {
    const state = await api(`${base}/state`);
    applyState(state);
  } catch (err) {
    if (err.status === 401) location.reload();
  }
}

const PLAN_MESSAGE = {
  past_due: (p) => `الاشتراك متأخر. الخدمة هتتوقف بعد ${p.daysLeft} يوم لو ما اتجددتش.`,
  trial: (p) => `فترة تجريبية: فاضل ${p.daysLeft} يوم.`,
};

function renderPlan(plan) {
  const banner = $('plan-banner');
  const message = plan && PLAN_MESSAGE[plan.status];
  banner.hidden = !message;
  if (message) {
    banner.dataset.plan = plan.status;
    banner.textContent = message(plan);
  }
}

// Branches whose logo was uploaded before colors could be read from any logo: done once, here,
// because reading the image takes a browser. A branch that chose the default stays on it.
let themeChecked = false;
function readLogoColorOnce(shop) {
  if (themeChecked || !shop.logoUrl || shop.accentColor || shop.themeVersion) return;
  themeChecked = true;
  const img = new Image();
  img.addEventListener('load', async () => {
    const color = accentFromImage(img);
    if (!color) return;
    const res = await api(`${base}/settings`, { method: 'POST', body: { accentColor: color } }).catch(() => null);
    if (res) applyTheme(document.documentElement, res.shop.theme);
  });
  img.src = shop.logoUrl;
}

// ---------- the owner's messages, the branch paused, who is signed in ----------

let announcements = [];
function renderAnnouncements(list) {
  announcements = list ?? [];
  const box = $('announce');
  const first = announcements[0];
  box.hidden = !first;
  if (!first) return;
  const more = announcements.length > 1 ? `<span class="announce-more">${announcements.length - 1} رسالة كمان</span>` : '';
  box.innerHTML = `<div class="announce-text"><strong>رسالة من الإدارة</strong><p>${esc(first.text)}</p>${more}</div>
    <button class="btn btn-primary" type="button" data-read="${first.id}">تمام، قريتها</button>`;
}

/** «النهارده» under the counter: hidden until the day's first order. */
function renderToday(today) {
  const box = $('today-bar');
  box.hidden = !today?.orders;
  if (box.hidden) return;
  $('today-orders').textContent = String(today.orders);
  $('today-prep').textContent = today.prepMinutes == null ? '—' : String(today.prepMinutes);
  $('today-prep-unit').hidden = today.prepMinutes == null;
  $('today-late').textContent = String(today.late);
  $('today-late').classList.toggle('is-alert', today.late > 0);
}

function renderPaused(shop) {
  $('paused-banner').hidden = !shop.paused;
}

function applyState(state) {
  syncClock(state.serverNow);
  applyTheme(document.documentElement, state.shop.theme);
  readLogoColorOnce(state.shop);
  renderPlan(state.plan);
  renderPaused(state.shop);
  renderAnnouncements(state.announcements);
  $('staff-name').hidden = !state.staff;
  $('staff-name').textContent = state.staff ? state.staff.name : '';
  renderCounter(state.counter);
  renderToday(state.today);
  lateAfterMs = (state.shop.lateAfterMinutes ?? 10) * 60_000;
  drivers = state.drivers ?? [];
  setModes(state.shop);
  $('shop-name').textContent = state.shop.name;
  document.title = `الطلبات — ${state.shop.name}`;
  orders.clear();
  for (const o of state.orders) orders.set(o.id, o);
  renderGrid();
}

// The first-run tour of this screen (js/tour.js); a step whose control is off is left out.
const TOUR = [
  { el: '.counter-text', title: 'الرقم الجاي', text: 'ده الرقم اللي العميل هياخده لما يعمل سكان للكود. بيزيد لوحده مع كل عميل، ومش محتاج تعمل حاجة.' },
  { el: '#count-plus', title: 'عميل من غير موبايل؟', text: 'دوس + وقوله الرقم بصوتك. ده كمان للديليفري بالتليفون أو أي طلب من غير سكان.' },
  { el: '#count-minus', title: 'دوست بالغلط؟', text: 'دوس − يرجّع الرقم واحد لورا.' },
  { el: '#manual', title: 'رقم فاتورة التيكاواي', text: 'اكتب رقم الفاتورة ودوس «ضيف»، وأول عميل يعمل سكان بعدها بياخد رقمها هو.' },
  { el: '#new-delivery', title: 'توصيل جديد', text: 'اكتب موبايل العميل، ويوصله لينك على واتساب يتابع بيه طلبه لحد باب بيته.' },
  { el: () => (document.querySelector('#grid .tile') ? $('grid') : $('empty')), title: 'هنا الطلبات', text: 'كل عميل يعمل سكان طلبه يظهر هنا. دوسة على الطلب لما يجهز: موبايل العميل يرن. ودوسة تانية لما يستلمه.' },
  { el: '#today-bar', title: 'النهارده', text: 'عدد طلبات النهارده، والطلب بياخد قد إيه لحد ما يجهز، وكام واحد اتأخر.' },
  { el: '#link-qr', title: 'شاشة الكود', text: 'افتحها على تابلت أو شاشة قدّام العميل. الكود بيتغيّر لوحده، والعميل يمسحه بكاميرا موبايله.' },
  { el: '#link-settings', title: 'الإعدادات', text: 'الصوت، والرسايل اللي العميل بيشوفها، ورقم الـ PIN. ولو حاجة وقفت، من هنا.' },
];

async function boot() {
  reloadOnNewVersion();
  let state;
  try {
    state = await loadStaffState(shopId, $('login-root'));
  } catch (err) {
    $('login-root').innerHTML = `<p class="login">${esc(err.message)}</p>`;
    return;
  }
  $('app').hidden = false;
  watchAppUpdates();
  const qrHref = `/qr/${encodeURIComponent(shopId)}`;
  $('link-qr').href = qrHref;
  $('link-qr').innerHTML = `${icons.qr(20)}<span>شاشة الكود</span>`;
  $('link-settings').href = `/settings/${encodeURIComponent(shopId)}`;
  $('link-settings').innerHTML = `${icons.settings(20)}<span>الإعدادات</span>`;
  $('empty-qr').href = qrHref;
  $('empty-icon').innerHTML = icons.bell(28);
  keepSoundOn();
  applyState(state);
  bindGrid();
  $('count-plus').addEventListener('click', () => adjustCount(1));
  $('new-order').addEventListener('click', newOrder);
  bindDeliverySheets();
  $('manual').addEventListener('submit', addReceipt);
  $('manual-cancel').addEventListener('click', cancelReceipt);
  $('count-minus').addEventListener('click', () => adjustCount(-1));
  maybeTour('bar', TOUR, { rev: state.shop?.tourRev ?? 0 });

  $('sheet').addEventListener('click', (e) => {
    if (e.target === $('sheet')) return closeSheet();
    const button = e.target.closest('[data-act]');
    if (button) onSheetAction(button);
    return undefined;
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !$('sheet').hidden) closeSheet();
  });

  $('announce').addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-read]');
    if (!btn) return;
    btn.disabled = true;
    await api(`${base}/announcements/${btn.dataset.read}/read`, { method: 'POST', body: {} }).catch(() => {});
    renderAnnouncements(announcements.filter((a) => String(a.id) !== btn.dataset.read));
  });

  staffEvents(
    shopId,
    {
      counter: liveCounter,
      // The super changed this branch (plan, trial, payment, name...): the state, now.
      state: refreshState,
      order: ({ action, order, counter }) => {
        liveCounter(counter);
        if (action === 'created') {
          fresh.add(order.id);
          chime.play('order');
        }
        upsert(order);
      },
      // The owner changed the branch's drivers.
      drivers: (list) => {
        drivers = list;
      },
      // A message from the owner (or one read on another screen of the branch).
      announcements: (list) => {
        if ((list ?? []).length > announcements.length) chime.play('order');
        renderAnnouncements(list);
      },
      shop: (shop) => {
        $('shop-name').textContent = shop.name;
        applyTheme(document.documentElement, shop.theme);
        lateAfterMs = (shop.lateAfterMinutes ?? 10) * 60_000;
        setModes(shop);
        renderPaused(shop);
        renderCounter(lastCounter);
        renderGrid();
      },
    },
    (online) => {
      $('dot').dataset.online = String(online);
      $('dot').title = online ? 'متصل' : 'مش متصل';
      if (!online) return;
      if (queue.length) flushQueue();
      else refreshState();
    },
  );
  saveQueue();
  flushQueue();
  // A new version waits for taps made offline to be sent first.
  holdReloadWhile(() => queue.length > 0);

  // Late tiles must turn red on time, so the grid re-renders every 15s.
  setInterval(() => {
    renderGrid();
    flushQueue();
  }, 15_000);
  // The count restarts at midnight with no event to announce it.
  setInterval(refreshState, 60_000);
  const lateToggle = $('late-chime');
  lateToggle.checked = lateChimeOn();
  lateToggle.addEventListener('change', () => {
    try {
      localStorage.setItem(LATE_CHIME_KEY, lateToggle.checked ? '1' : '0');
    } catch {
      /* private mode */
    }
    if (lateToggle.checked) unlockSound();
  });
}

boot();
