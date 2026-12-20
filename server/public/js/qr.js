import { applyTheme } from './color.js';
import { icons } from './icons.js';
import { showQr } from './qr-build.js';
import { loadStaffState, staffEvents } from './staff.js';
import { maybeTour } from './tour.js';
import { esc, reloadOnNewVersion, shopIdFromPath } from './util.js';
import { keepAwake } from './wakelock.js';

const $ = (id) => document.getElementById(id);
const shopId = shopIdFromPath(location.pathname);
const svgUrl = (kind) => `/api/bar/${encodeURIComponent(shopId)}/qr.svg?kind=${kind}&t=${Date.now()}`;
const orderSvgUrl = (id) => `/api/bar/${encodeURIComponent(shopId)}/qr.svg?order=${encodeURIComponent(id)}`;

let qr = null;
let clockOffset = 0;

// ---------- order QR mode: the screen facing the customer shows each new order's own QR ----------

const ORDER_SHOW_MS = 120_000;
const LEAD = 'امسح الكود بكاميرا الموبايل عشان تاخد رقم طلبك';
let orderMode = false;
let orderShare = true;
// The latest orders still on screen, newest first. Two cashiers can ring orders up seconds
// apart on one customer screen: the earlier QR stays next to the new one, it isn't replaced.
const MAX_SHOWN = 3;
let shown = []; // [{ id, number, ref, timer }]

function dropShown(id) {
  const i = shown.findIndex((s) => s.id === id);
  if (i < 0) return;
  clearTimeout(shown[i].timer);
  shown.splice(i, 1);
  renderShown();
}

function addShown(o) {
  dropShown(o.id);
  const entry = { id: o.id, number: o.number, ref: o.ref ?? null };
  entry.timer = setTimeout(() => dropShown(o.id), ORDER_SHOW_MS);
  shown.unshift(entry);
  while (shown.length > MAX_SHOWN) clearTimeout(shown.pop().timer);
  renderShown();
}

function clearShown() {
  for (const s of shown) clearTimeout(s.timer);
  shown = [];
}

function renderShown() {
  const multi = $('qr-multi');
  if (!shown.length) {
    $('qr-frame').hidden = true;
    $('qr-order').hidden = true;
    multi.hidden = true;
    $('qr-lead').textContent = 'أهلاً بيك! كود طلبك هيظهر هنا أول ما الكاشير يسجّله';
    $('qr-note').textContent = 'امسحه بكاميرا الموبايل، وموبايلك هيرن أول ما طلبك يجهز.';
    return;
  }
  const label = (s) => `طلب رقم ${s.ref ?? s.number}`;
  if (shown.length === 1) {
    multi.hidden = true;
    $('qr-frame').hidden = false;
    showQr($('qr-img'), orderSvgUrl(shown[0].id));
    $('qr-order').hidden = false;
    $('qr-order').textContent = label(shown[0]);
    $('qr-lead').textContent = 'امسح الكود عشان تتابع طلبك، وموبايلك يرن أول ما يجهز';
  } else {
    $('qr-frame').hidden = true;
    $('qr-order').hidden = true;
    multi.hidden = false;
    multi.innerHTML = shown.map((s) => `
      <figure class="qr-mini">
        <figcaption class="num">${esc(label(s))}</figcaption>
        <img data-order="${esc(s.id)}" alt="كود ${esc(label(s))}" width="220" height="220">
      </figure>`).join('');
    // The newest one builds itself; the ones already on screen just show.
    for (const img of multi.querySelectorAll('img[data-order]')) {
      showQr(img, orderSvgUrl(img.dataset.order), { animate: img.dataset.order === shown[0].id && !built.has(shown[0].id) });
    }
    $('qr-lead').textContent = 'كل واحد يمسح الكود اللي عليه رقم طلبه';
  }
  built.add(shown[0].id);
  $('qr-note').textContent = orderShare
    ? 'معاك حد؟ يقدر يمسح نفس الكود ويتابع نفس الطلب.'
    : 'الكود ده لطلبك انت بس.';
}

// Orders whose QR has built itself on screen once (it doesn't build again when the list redraws).
const built = new Set();

function render(state) {
  qr = state.qr;
  clockOffset = qr.serverNow - Date.now();
  applyTheme(document.documentElement, state.shop.theme);
  const logo = $('qr-logo');
  logo.hidden = !state.shop.logoUrl;
  if (state.shop.logoUrl && logo.dataset.src !== state.shop.logoUrl) {
    logo.dataset.src = state.shop.logoUrl;
    logo.innerHTML = '';
    const img = new Image(84, 84);
    img.alt = '';
    img.src = state.shop.logoUrl;
    img.addEventListener('error', () => {
      logo.hidden = true;
    });
    logo.append(img);
  }
  $('shop-name').textContent = state.shop.name;
  $('print-shop').textContent = state.shop.name;
  document.title = `الكود — ${state.shop.name}`;

  orderMode = Boolean(state.shop.orderQr);
  orderShare = state.shop.orderShare !== false;
  if (orderMode) {
    $('countdown').hidden = true;
    $('print').hidden = true;
    renderShown();
    return;
  }
  clearShown();
  $('qr-multi').hidden = true;
  $('qr-frame').hidden = false;
  $('qr-order').hidden = true;
  $('qr-lead').textContent = LEAD;

  const dynamic = qr.mode !== 'static';
  const printable = qr.mode !== 'dynamic';
  showQr($('qr-img'), svgUrl(dynamic ? 'dynamic' : 'static'));
  $('countdown').hidden = !dynamic;

  $('print').hidden = !printable;
  if (printable) $('print-img').src = svgUrl('static');

  $('qr-note').textContent = {
    dynamic: 'الكود بيتغير بعد كل عميل وكل شوية، عشان محدش يستخدم صورة قديمة منه.',
    static: 'ده الكود الثابت. اطبعه وحطه على الكاونتر.',
    both: 'الكود اللي على الشاشة بيتغير. والكود المطبوع شغّال كمان.',
  }[qr.mode];
}

function tick() {
  if (qr && qr.mode !== 'static' && !orderMode) {
    const left = Math.max(0, qr.expiresAt - (Date.now() + clockOffset));
    const ratio = Math.min(1, left / (qr.rotateSeconds * 1000));
    $('countdown-bar').style.transform = `scaleX(${ratio})`;
    $('countdown-text').textContent = `الكود هيتغير بعد ${Math.ceil(left / 1000)} ثانية`;
  }
  requestAnimationFrame(tick);
}

// The first-run tour of this screen (js/tour.js), for whoever sets it up in front of customers.
const TOUR = [
  { el: '#qr-frame', title: 'الكود اللي العميل بيمسحه', text: 'خلّي الشاشة دي قدّام العميل، على تابلت أو شاشة. يمسح الكود بكاميرا موبايله وياخد رقمه، من غير أي تطبيق.' },
  { el: '#qr-multi', title: 'كود لكل طلب', text: 'كل طلب الكاشير بيضربه بيظهر كوده هنا، والعميل يمسح الكود بتاعه هو.' },
  { el: '#countdown', title: 'الكود بيتغيّر لوحده', text: 'كل شوية بيطلع كود جديد، عشان محدش ياخد رقم وهو مش في المحل. سيب الشاشة مفتوحة وخلاص.' },
  { el: '#print', title: 'اطبع الكود الثابت', text: 'لو عايز تحط الكود على الترابيزات أو على الكاشير، اطبعه من هنا.' },
  { el: '#back', title: 'رجوع للطلبات', text: 'من هنا ترجع لشاشة الكاشير. الشاشة دي بتفضل صاحية طول ما هي مفتوحة.' },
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
  $('back').href = `/bar/${encodeURIComponent(shopId)}`;
  $('back').innerHTML = icons.back(22);
  $('print').innerHTML = `${icons.print()}<span>اطبع الكود الثابت</span>`;
  $('print').addEventListener('click', () => window.print());
  render(state);
  requestAnimationFrame(tick);
  maybeTour('qr', TOUR, { rev: state.shop?.tourRev ?? 0, delay: 1200 });

  keepAwake();
  document.addEventListener('pointerdown', () => keepAwake(), { once: true });

  const reload = async () => {
    try {
      render(await loadStaffState(shopId, $('login-root')));
    } catch {
      /* next event retries */
    }
  };

  staffEvents(
    shopId,
    {
      nonce: (info) => {
        const modeChanged = qr && info.mode !== qr.mode;
        qr = info;
        clockOffset = info.serverNow - Date.now();
        if (orderMode) return;
        if (modeChanged) reload();
        else if (info.mode !== 'static') showQr($('qr-img'), svgUrl('dynamic'));
        if (info.mode !== 'dynamic') $('print-img').src = svgUrl('static');
      },
      'order-qr': (o) => {
        if (orderMode) addShown(o);
      },
      // The order on screen was cancelled: back to the welcome.
      order: ({ order }) => {
        if (orderMode && order && ['cancelled', 'expired'].includes(order.status)) dropShown(order.id);
      },
      shop: reload,
      state: reload,
    },
    (online) => {
      if (online) reload();
    },
    { screen: 'qr' },
  );
}

boot();
