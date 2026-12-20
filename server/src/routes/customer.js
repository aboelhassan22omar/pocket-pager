import { ALARM_SID_RE } from '../alarm.js';
import { nudgeOf } from '../nudge.js';
import { newSerial } from '../wallet/index.js';
import { HttpError } from '../errors.js';
import { parsePoint } from '../trip.js';
import { ringView } from '../ring.js';
import { channels } from '../bus.js';
import {
  DEVICE_CLAIMS, hashDevice, loyaltyEnabled, loyaltyView, newDeviceToken, readDeviceToken, setDeviceCookie,
} from '../loyalty.js';
import { stoppedError, stopReason } from '../plans.js';
import { PAUSED_TEXT } from './bar.js';
import { createRateLimiter } from '../ratelimit.js';
import { openSse } from '../sse.js';
import { CLOSED_STATUSES, FEEDBACK_WINDOW_MS, OPEN_STATUSES } from '../store.js';
import { branchTz, dayIn, safeEqual } from '../util.js';
import { publicShop, reviewEnabled, reviewUrl } from '../views.js';

const MAX_SUBSCRIPTIONS = 5;
const B64URL_RE = /^[A-Za-z0-9_-]+={0,2}$/;
const HEX_TOKEN_RE = /^[0-9a-f]{64,512}$/;
const CLIENT_ID_RE = /^[A-Za-z0-9_-]{16,64}$/;
// A receipt number: "41", or "2-1008" from a POS with several terminals.
const PICK_RE = /^\d{1,6}(-\d{1,6})?$/;

function decodedLength(value) {
  return typeof value === 'string' && value.length <= 256 && B64URL_RE.test(value)
    ? Buffer.from(value, 'base64url').length
    : -1;
}

function hostAllowed(host, patterns) {
  return patterns.some((p) => (p.startsWith('*.') ? host.endsWith(p.slice(1)) : host === p));
}

export function validateWebPush(payload, pushHosts) {
  const endpoint = payload?.endpoint;
  let url;
  try {
    url = typeof endpoint === 'string' && endpoint.length <= 2048 ? new URL(endpoint) : null;
  } catch {
    url = null;
  }
  if (!url || url.protocol !== 'https:') throw new HttpError(400, 'اشتراك التنبيهات مش صالح', { field: 'endpoint' });
  if (!hostAllowed(url.hostname.toLowerCase(), pushHosts)) {
    throw new HttpError(400, 'خدمة التنبيهات دي مش مدعومة', { field: 'endpoint' });
  }
  const { p256dh, auth } = payload.keys ?? {};
  if (decodedLength(p256dh) !== 65 || decodedLength(auth) !== 16) {
    throw new HttpError(400, 'مفاتيح التنبيهات مش صالحة', { field: 'keys' });
  }
  return { endpoint: url.href, keys: { p256dh, auth } };
}

export function validateLiveActivity(payload) {
  const token = typeof payload?.token === 'string' ? payload.token.toLowerCase() : '';
  if (!HEX_TOKEN_RE.test(token)) throw new HttpError(400, 'توكن الـ Live Activity مش صالح', { field: 'token' });
  const app = payload.app === 'app' ? 'app' : 'clip';
  return { token, app };
}

export default async function customerRoutes(app, { config, control, tenants, bus, notifier, service, screens, alarms, wallet, googleWallet }) {
  // The QR a POS prints on each receipt: /r/<branch>/<static key>/<receipt number>. Opens that
  // receipt's order: the one already open (another phone scanned it), or a new one with the
  // receipt's number.
  // Receipts are opened one at a time by people, never in bulk.
  const receiptLimiter = createRateLimiter({ limit: 20 });
  app.addHook('onClose', async () => receiptLimiter.close());
  app.get('/r/:branch/:key/:receipt', async (req, reply) => {
    const { branch, key, receipt } = req.params;
    const limit = receiptLimiter.take(`r|${branch}|${req.ip}`);
    if (!limit.ok) {
      reply.header('retry-after', String(limit.retryAfter));
      return reply.code(429).type('text/plain; charset=utf-8').send('محاولات كتير. استنى دقيقة وامسح الكود تاني');
    }
    const ctx = tenants.get(branch);
    const shop = ctx?.store.getShop();
    if (!shop || !safeEqual(key, shop.static_key) || !PICK_RE.test(receipt)) {
      return reply.code(404).type('text/plain; charset=utf-8').send('الكود ده مش شغال. امسح الكود اللي عند الكاشير');
    }
    const open = ctx.store.openOrderByReceipt(receipt);
    const to = open ? `/s/${shop.id}?o=${open.id}&j=1` : `/s/${shop.id}?k=${encodeURIComponent(key)}&r=${encodeURIComponent(receipt)}`;
    return reply.header('cache-control', 'no-store').redirect(to);
  });

  // Per phone (the page's own id), plus a much higher cap per IP: on mobile data in Egypt many
  // phones share one IP, so an IP-only limit turned away real customers at rush hour.
  const claimLimiter = createRateLimiter({ limit: config.claimRatePerMin });
  const claimIpLimiter = createRateLimiter({ limit: config.claimIpRatePerMin });
  const deviceLimiter = createRateLimiter(DEVICE_CLAIMS);
  // The static key is printed on the counter and on receipts: claims made with it (no live nonce)
  // are capped per address, so nobody can drain a branch's numbers from afar.
  const staticLimiter = createRateLimiter({ limit: 40, windowMs: 10 * 60_000 });
  const receiptClaimLimiter = createRateLimiter({ limit: 20 });
  app.addHook('onClose', async () => {
    claimLimiter.close();
    claimIpLimiter.close();
    deviceLimiter.close();
  });

  app.get('/health', async () => ({ ok: control.ping() }));

  app.get('/api/vapid-key', async () => ({ key: config.vapid.publicKey }));

  // Everything a customer does is scoped to one branch: the branch is resolved once,
  // and order ids are only looked up in that branch's own database.
  await app.register(async (b) => {
    b.addHook('onRequest', async (req) => {
      req.ctx = tenants.resolve(req.params.branch);
      // A stopped branch: the customer page shows only why (open orders included).
      const stopped = stopReason(req.ctx.branch);
      if (stopped) throw stoppedError(stopped);
    });

    function loadOrder(req, id) {
      const order = req.ctx.store.getOrder(id);
      if (!order) throw new HttpError(404, 'الطلب ده مش موجود');
      return { order, shop: req.ctx.store.getShop() };
    }

    b.get('/', async (req) => ({
      ...publicShop(req.ctx.store.getShop(), { today: dayIn(branchTz(req.ctx.branch, config)) }),
      // The brand's own wording of the page (only what it changed; see public/js/texts.js).
      texts: control.brandTexts(req.ctx.branch.brand_id),
      // The ring the brand chose for its customers.
      ring: ringView(req.ctx.branch.brand_id, control.brandRing(req.ctx.branch.brand_id)),
    }));

    b.post('/claim', async (req, reply) => {
      const clientId = req.headers['x-client-id'];
      const perClient = CLIENT_ID_RE.test(clientId ?? '') ? `c|${clientId}` : `ip|${req.ip}`;
      const limit = [claimLimiter.take(`${req.ctx.branch.id}|${perClient}`), claimIpLimiter.take(`${req.ctx.branch.id}|${req.ip}`)]
        .find((l) => !l.ok) ?? { ok: true };
      if (!limit.ok) {
        reply.header('retry-after', String(limit.retryAfter));
        throw new HttpError(429, 'محاولات كتير. استنى دقيقة وجرّب تاني');
      }
      // Paused by its owner: no new numbers until it opens again.
      if (req.ctx.store.getShop().paused) throw new HttpError(409, PAUSED_TEXT, { code: 'paused' });
      const { n, k, pick, canPick, receipt } = req.body ?? {};
      const guard = receipt != null ? receiptClaimLimiter.take(`rc|${req.ctx.branch.id}|${req.ip}`)
        : k && !n ? staticLimiter.take(`sk|${req.ctx.branch.id}|${req.ip}`) : { ok: true };
      if (!guard.ok) {
        reply.header('retry-after', String(guard.retryAfter));
        throw new HttpError(429, 'محاولات كتير. استنى شوية وجرّب تاني');
      }
      if (pick != null && pick !== 'new' && !PICK_RE.test(String(pick))) throw new HttpError(400, 'الرقم ده مش مظبوط', { field: 'pick' });
      if (receipt != null && !PICK_RE.test(String(receipt))) throw new HttpError(400, 'رقم الفاتورة مش مظبوط', { field: 'receipt' });
      // A receipt someone already scanned: this phone follows the same order.
      const sameReceipt = receipt != null && safeEqual(String(k ?? ''), req.ctx.store.getShop()?.static_key ?? '')
        ? req.ctx.store.openOrderByReceipt(String(receipt)) : null;
      if (sameReceipt) return service.customerView(req.ctx, sameReceipt, req.ctx.store.getShop());
      const branchId = req.ctx.branch.id;

      // Loyalty on: the order is tied to this device (token created on its first claim).
      let device = null;
      if (loyaltyEnabled(req.ctx.store.getShop() ?? {})) {
        const token = readDeviceToken(req, branchId) ?? newDeviceToken();
        device = { token, hash: hashDevice(config, branchId, token) };
        const perDevice = deviceLimiter.take(`dev|${branchId}|${device.hash}`);
        if (!perDevice.ok) {
          reply.header('retry-after', String(perDevice.retryAfter));
          throw new HttpError(429, 'طلبات كتير من الموبايل ده. استنى شوية وجرّب تاني');
        }
      }

      const claimed = service.claim(req.ctx, { n, k, pick, receipt: receipt == null ? null : String(receipt) }, { deviceHash: device?.hash, canPick: canPick === true });
      // Several numbers from the POS are waiting: the customer picks the one on their receipt.
      if (claimed.choose) return { choose: claimed.choose };
      const { order, shop } = claimed;
      // This phone holds the order now: from here it is found by its receipt only, not by number.
      if (CLIENT_ID_RE.test(clientId ?? '')) req.ctx.store.joinOrder(order, clientId, { share: true });
      const view = service.customerView(req.ctx, order, shop);
      if (!device) return view;
      setDeviceCookie(reply, config, branchId, device.token);
      return { ...view, deviceToken: device.token };
    });

    // The device's stamp card for this branch ({enabled:false} when loyalty is off).
    b.get('/loyalty', async (req) => {
      const shop = req.ctx.store.getShop();
      if (!loyaltyEnabled(shop)) return { enabled: false };
      const token = readDeviceToken(req, req.ctx.branch.id);
      const hash = token ? hashDevice(config, req.ctx.branch.id, token) : null;
      // wallet / google: an Apple or Google Wallet card can be offered to this phone (only once
      // it has taken a number). offers: the branch's card messages are on, and whether this
      // phone said yes to «بقالنا كتير».
      const known = Boolean(hash && req.ctx.store.hasLoyaltyDevice(hash));
      return {
        enabled: true,
        ...loyaltyView(shop, req.ctx.store.loyaltyCard(hash)),
        wallet: Boolean(wallet && known),
        google: Boolean(googleWallet && known),
        offers: nudgeOf(shop) && known ? { on: Boolean(req.ctx.store.offersOf(hash)) } : null,
      };
    });

    /** The phone known here by its device token, else 404. */
    const knownDevice = (req) => {
      const token = readDeviceToken(req, req.ctx.branch.id);
      const hash = token ? hashDevice(config, req.ctx.branch.id, token) : null;
      if (!hash || !req.ctx.store.hasLoyaltyDevice(hash)) throw new HttpError(404, 'مفيش كارت للموبايل ده لسه');
      return hash;
    };

    // Yes or no to the card's «بقالنا كتير ما شفناكش» (the customer's own switch).
    b.post('/loyalty/offers', async (req) => {
      if (!loyaltyEnabled(req.ctx.store.getShop())) throw new HttpError(404, 'مش موجود');
      const on = req.body?.on === true;
      req.ctx.store.setOffers(knownDevice(req), on);
      return { on };
    });

    // Google Wallet's «Save» link for this phone's card (Android).
    b.get('/google-wallet', async (req) => {
      if (!googleWallet || !loyaltyEnabled(req.ctx.store.getShop())) throw new HttpError(404, 'مش موجود');
      const url = await googleWallet.saveUrl(req.ctx.branch.id, knownDevice(req), newSerial).catch((err) => {
        req.log.warn({ err: err.message }, 'Google Wallet link failed');
        throw new HttpError(503, 'Google Wallet مش متاح دلوقتي. جرّب تاني بعد شوية');
      });
      if (!url) throw new HttpError(404, 'مش موجود');
      return { url };
    });

    // A phone opened this order from its own QR (order QR mode, or the receipt). The first
    // phone is remembered; with sharing off, another one is turned away. Loyalty: the first
    // phone with a device token gets the stamp.
    b.post('/orders/:id/join', async (req, reply) => {
      const { order, shop } = loadOrder(req, req.params.id);
      const clientId = CLIENT_ID_RE.test(req.headers['x-client-id'] ?? '') ? req.headers['x-client-id'] : null;
      const share = shop.order_share == null ? true : Boolean(shop.order_share);
      if (!req.ctx.store.joinOrder(order, clientId, { share })) {
        throw new HttpError(409, 'الطلب ده مفتوح على موبايل تاني. اسأل الكاشير');
      }
      if (loyaltyEnabled(shop) && OPEN_STATUSES.includes(order.status)) {
        const token = readDeviceToken(req, req.ctx.branch.id) ?? newDeviceToken();
        req.ctx.store.attachDeviceIfFree(order.id, hashDevice(config, req.ctx.branch.id, token));
        setDeviceCookie(reply, config, req.ctx.branch.id, token);
      }
      return service.customerView(req.ctx, req.ctx.store.getOrder(order.id), shop);
    });

    // The alarm as a live MP3 stream: silent while the order is prepared, the brand's ring when
    // it is ready, until this phone acks. Plays on with the screen locked (src/alarm.js).
    b.get('/orders/:id/alarm.mp3', async (req, reply) => {
      const { order } = loadOrder(req, req.params.id);
      const sid = String(req.query.s ?? '');
      if (!ALARM_SID_RE.test(sid)) throw new HttpError(400, 'stream id');
      if (CLOSED_STATUSES.includes(order.status)) throw new HttpError(410, 'الطلب ده خلص');
      const opened = alarms.open({
        req, reply, branchId: req.ctx.branch.id, brandId: req.ctx.branch.brand_id, order, sid, ring: req.query.ring === '1', ip: req.ip,
      });
      if (!opened) throw new HttpError(429, 'busy');
      return reply;
    });

    b.post('/orders/:id/alarm/ack', async (req) => {
      const { order } = loadOrder(req, req.params.id);
      const sid = String(req.body?.s ?? '');
      if (!ALARM_SID_RE.test(sid)) throw new HttpError(400, 'stream id');
      return { ok: alarms.ack(order.id, sid) };
    });

    b.get('/orders/:id', async (req) => {
      const { order, shop } = loadOrder(req, req.params.id);
      return service.customerView(req.ctx, order, shop);
    });

    b.get('/orders/:id/events', async (req, reply) => {
      const { order, shop } = loadOrder(req, req.params.id);
      const sse = openSse(req, reply);
      sse.send('order', service.customerView(req.ctx, order, shop));
      const channel = channels(req.ctx.branch.id).order(order.id);
      const listener = (event, data) => sse.send(event, data);
      bus.on(channel, listener);
      const branchId = req.ctx.branch.id;
      screens.addCustomer(branchId);
      sse.onClose(() => {
        bus.off(channel, listener);
        screens.removeCustomer(branchId);
      });
    });

    // The delivery map: the customer's door, set on their order page until the order leaves.
    b.post('/orders/:id/location', async (req) => {
      const { order, shop } = loadOrder(req, req.params.id);
      const point = req.body?.clear === true ? null : parsePoint(req.body);
      const updated = service.setDestination(req.ctx, shop, order, point);
      return service.customerView(req.ctx, updated, shop);
    });

    // Sent (via sendBeacon) when a customer taps "rate us on Google" after pickup.
    b.post('/orders/:id/review-click', async (req) => {
      const { order, shop } = loadOrder(req, req.params.id);
      if (order.status !== 'picked' || !reviewEnabled(shop) || !reviewUrl(shop)) {
        throw new HttpError(409, 'التقييم مش متاح للطلب ده');
      }
      return { ok: true, counted: req.ctx.store.recordReviewClick(order) };
    });

    // Internal stars + optional comment after pickup. Never gates the Google button.
    b.post('/orders/:id/feedback', async (req, reply) => {
      const { order, shop } = loadOrder(req, req.params.id);
      if (!reviewEnabled(shop)) throw new HttpError(404, 'التقييم مش متاح في الفرع ده');
      if (order.status !== 'picked' || Date.now() - order.closed_at > FEEDBACK_WINDOW_MS) {
        throw new HttpError(409, 'التقييم مش متاح للطلب ده');
      }
      const rating = Number(req.body?.rating);
      if (!Number.isInteger(rating) || rating < 1 || rating > 5) {
        throw new HttpError(400, 'اختار من 1 لـ 5 نجوم', { field: 'rating' });
      }
      const raw = typeof req.body?.comment === 'string' ? req.body.comment.trim() : '';
      if (raw.length > 500) throw new HttpError(400, 'التعليق لحد 500 حرف', { field: 'comment' });
      if (!req.ctx.store.addFeedback(order.id, { rating, comment: raw || null })) {
        throw new HttpError(409, 'رأيك وصلنا قبل كده، شكراً');
      }
      return reply.code(201).send({ ok: true });
    });

    // «رسالة للإدارة»: one message per order, while it is open or up to 48 h after pickup.
    b.post('/orders/:id/note', async (req, reply) => {
      const { order, shop } = loadOrder(req, req.params.id);
      if (!shop.message_box) throw new HttpError(404, 'الرسايل مش متاحة في الفرع ده');
      const late = order.closed_at && Date.now() - order.closed_at > FEEDBACK_WINDOW_MS;
      if (['cancelled', 'expired'].includes(order.status) || late) throw new HttpError(409, 'الرسايل مش متاحة للطلب ده');
      const text = typeof req.body?.text === 'string' ? req.body.text.trim() : '';
      if (!text) throw new HttpError(400, 'اكتب رسالتك الأول', { field: 'text' });
      if (text.length > 500) throw new HttpError(400, 'الرسالة لحد 500 حرف', { field: 'text' });
      if (!req.ctx.store.addMessage(order.id, text)) throw new HttpError(409, 'رسالتك وصلت قبل كده، شكراً');
      return reply.code(201).send({ ok: true });
    });

    b.post('/subscribe', async (req) => {
      const { orderId, kind, payload } = req.body ?? {};
      const { order, shop } = loadOrder(req, orderId);
      if (!OPEN_STATUSES.includes(order.status)) throw new HttpError(409, 'الطلب ده اتقفل خلاص');

      let normalized;
      if (kind === 'webpush') normalized = validateWebPush(payload, config.pushHosts);
      else if (kind === 'live_activity') normalized = validateLiveActivity(payload);
      else throw new HttpError(400, 'نوع الاشتراك مش معروف', { field: 'kind' });

      const { store } = req.ctx;
      if (store.countSubscriptions(order.id) >= MAX_SUBSCRIPTIONS) {
        throw new HttpError(429, 'اشتراكات كتير على الطلب ده');
      }
      const sub = store.addSubscription(order.id, kind, normalized);
      if (sub) notifier.subscribed(sub, order, shop);
      return { ok: true };
    });
  }, { prefix: '/api/b/:branch' });
}
