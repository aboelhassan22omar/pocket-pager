import fs from 'node:fs';
import path from 'node:path';
import QRCode from 'qrcode';
import { pinFields, PIN_RE, verifyPin } from '../auth.js';
import { brandChannel, channels } from '../bus.js';
import { staffCookieName } from '../cookies.js';
import { egyptMobile, localMobile } from '../contact.js';
import { planView, stoppedError, stopReason } from '../plans.js';
import { deviceFromRequest, setStaffSession, verifyStaffSession } from '../sessions.js';
import { HttpError } from '../errors.js';
import { randomId } from '../util.js';
import { DEMO_LOCKED, isDemo } from '../demo.js';
import { isReviewBranch } from '../review.js';
import { createRateLimiter } from '../ratelimit.js';
import { openSse } from '../sse.js';
import { newStaticKey, QR_MODES, SHOP_ID_RE } from '../store.js';
import { appleStatus, barOrder, barShop, orderUrl, qrInfo } from '../views.js';
import { buildId } from '../build.js';
import { branchToday } from '../aggregate.js';
import { printerConfig } from '../printer.js';

const STATUS_TARGETS = ['preparing', 'ready', 'picked', 'cancelled'];
export const PAUSED_TEXT = 'الفرع مقفول مؤقتًا. اسأل الكاشير';
export const MAX_STAFF = 30;

/** Whether a cashier of this branch already uses this PIN (the branch PIN must differ from all). */
export async function staffPinTaken(store, pin) {
  for (const staff of store.listStaff()) if (await verifyPin(pin, staff.pin_hash)) return true;
  return false;
}
export const PIN_TAKEN_TEXT = 'الرقم السري ده مستخدم لكاشير في الفرع، اختار غيره';
const HEX_COLOR_RE = /^#[0-9a-f]{6}$/i;
// g.page/r/…/review, maps.app.goo.gl/…, search.google.com/local/writereview?placeid=…, google.com.eg/…
const GOOGLE_HOST_RE = /(^|\.)(google\.[a-z]{2,3}(\.[a-z]{2})?|g\.page|goo\.gl)$/i;

export function parseGoogleReviewUrl(value) {
  const raw = typeof value === 'string' ? value.trim() : '';
  if (!raw) return null;
  let url;
  try {
    url = new URL(raw);
  } catch {
    url = null;
  }
  if (!url || url.protocol !== 'https:' || raw.length > 500 || !GOOGLE_HOST_RE.test(url.hostname)) {
    throw new HttpError(400, 'لازم يكون رابط تقييم من جوجل ويبدأ بـ https://', { field: 'googleReviewUrl' });
  }
  return url.href;
}
const MEDIA_FILE_RE = /^(logo|promo)-\d+\.(png|jpg|webp)$/;

export function sniffImage(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return null;
  if (buf[0] === 0x89 && buf.toString('ascii', 1, 4) === 'PNG') return 'png';
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpg';
  if (buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') return 'webp';
  return null;
}

const invalid = (field, message) => new HttpError(400, message, { field });
// A receipt number as the cashier types it: "27", or "2-1008"; Arabic digits are fine.
const RECEIPT_RE = /^\d{1,6}(-\d{1,6})?$/;
const latinDigits = (s) => s.replace(/[\u0660-\u0669\u06f0-\u06f9]/g, (d) => String(d.charCodeAt(0) & 0xf));

function text(body, key, field, max) {
  const value = typeof body[key] === 'string' ? body[key].trim() : '';
  if (value.length < 1 || value.length > max) throw invalid(field, `الحقل ده لازم يكون من 1 لـ ${max} حرف`);
  return value;
}

function integer(body, key, min, max) {
  const value = Number(body[key]);
  if (!Number.isInteger(value) || value < min || value > max) throw invalid(key, `لازم رقم صحيح من ${min} لـ ${max}`);
  return value;
}

export default async function barRoutes(app, deps) {
  const { config, control, tenants, bus, notifier, service, screens } = deps;
  // The cashier's view of an order (a delivery's customer mobile and link included).
  const barView = (order, shop) => barOrder(order, shop, config);
  const driverView = (d) => ({ id: d.id, name: d.name, phone: localMobile(d.phone) });
  const loginLimiter = createRateLimiter({ limit: config.loginRatePerMin });
  app.addHook('onClose', async () => loginLimiter.close());

  // Staff cookie: signed with a key derived for this branch only (sessions.js).
  const announcementsFor = (branchId) => control.announcementsForBranch(branchId);
  const branchFailLimiter = createRateLimiter({ limit: 100, windowMs: 3600_000 });
  app.addHook('onClose', async () => branchFailLimiter.close());
  const setSession = (reply, shop, staff = null) => setStaffSession(reply, config, shop, { staff });

  function requireBar(req) {
    const ctx = tenants.resolve(req.params.shop);
    const shop = ctx.store.getShop();
    // An app session ends the moment its device is unlinked (or moved to another branch).
    const deviceLinked = (id) => {
      const device = control.getDevice(id);
      return Boolean(device) && !device.revoked_at && device.branch_id === shop.id;
    };
    const staffPinHash = (id) => ctx.store.getStaff(Number(id))?.pin_hash ?? null;
    const session = verifyStaffSession(req, config, shop, { deviceLinked, staffPinHash });
    if (!session) throw new HttpError(401, 'سجّل دخول الأول');
    req.ctx = ctx;
    req.shop = shop;
    // A cashier with their own PIN runs the orders; the branch's settings stay with the branch PIN.
    req.staff = session.st ? ctx.store.getStaff(Number(session.st)) : null;
  }

  // Order ids are looked up in this branch's database only.
  function shopOrder(req) {
    const order = req.ctx.store.getOrder(req.params.id);
    if (!order) throw new HttpError(404, 'الطلب ده مش موجود');
    return order;
  }

  app.post('/api/bar/login', async (req, reply) => {
    const { shopId, pin } = req.body ?? {};
    const limit = loginLimiter.take(`${shopId}|${req.ip}`);
    if (!limit.ok) {
      reply.header('retry-after', String(limit.retryAfter));
      throw new HttpError(429, 'محاولات كتير. استنى دقيقة وجرّب تاني');
    }
    const store = SHOP_ID_RE.test(String(shopId ?? '')) ? tenants.get(shopId)?.store : null;
    const shop = store?.getShop();
    if (!shop) throw new HttpError(401, 'الرقم السري غلط');
    const typed = String(pin ?? '');
    if (await verifyPin(typed, shop.pin_hash)) {
      setSession(reply, shop);
      return { ok: true };
    }
    // A cashier's own PIN.
    for (const staff of store.listStaff().slice(0, MAX_STAFF)) {
      if (await verifyPin(typed, staff.pin_hash)) {
        setSession(reply, shop, staff);
        return { ok: true, staff: staff.name };
      }
    }
    // Wrong PINs are also counted per branch, from every address together: guessing one of a
    // branch's PINs from many addresses stops too.
    const branchWide = branchFailLimiter.take(`fail|${shopId}`);
    if (!branchWide.ok) {
      reply.header('retry-after', String(branchWide.retryAfter));
      throw new HttpError(429, 'محاولات غلط كتير على الفرع ده. استنى شوية وجرّب تاني');
    }
    throw new HttpError(401, 'الرقم السري غلط');
  });

  app.post('/api/bar/:shop/logout', async (req, reply) => {
    // Only a real branch id becomes a cookie name (a stray character would crash the reply).
    if (SHOP_ID_RE.test(req.params.shop)) reply.clearCookie(staffCookieName(req.params.shop), { path: '/' });
    return { ok: true };
  });

  await app.register(async (bar) => {
    bar.addHook('onRequest', async (req) => {
      requireBar(req);
      // A stopped branch (trial over, unpaid, stopped by hand): the cashier screen, its
      // settings and its QR screen show only why.
      const stopped = stopReason(req.ctx.branch);
      if (stopped) throw stoppedError(stopped);
      const isLogo = req.routeOptions.url?.endsWith('/logo');
      // A cashier's own PIN: orders yes; the branch's settings, logo and POS link no.
      const settingsRoute = ['/settings', '/logo', '/pos/rotate', '/qr/rotate-key'].some((p) => req.routeOptions.url?.endsWith(p));
      const posLink = req.routeOptions.url?.endsWith('/pos');
      if (req.staff && ((req.method !== 'GET' && settingsRoute) || posLink)) {
        throw new HttpError(403, 'الإعدادات بالرقم السري بتاع الفرع بس');
      }
      // Every visitor shares the demo café (and App Review the review café): settings stay as they are.
      const locked = ['/settings', '/pos/rotate'].some((path) => req.routeOptions.url?.endsWith(path));
      if (req.method !== 'GET' && (isDemo(req.shop.id) || isReviewBranch(req.shop.id)) && (isLogo || locked)) {
        throw new HttpError(403, DEMO_LOCKED);
      }
      if (req.method === 'POST' && !isLogo && !(req.headers['content-type'] ?? '').startsWith('application/json')) {
        throw new HttpError(415, 'نوع الطلب مش مدعوم');
      }
    });

    bar.get('/state', async (req) => {
      const shop = req.shop;
      return {
        shop: barShop(shop),
        // Delivery: the branch's drivers, for «خرج للتوصيل». Also with delivery just turned off:
        // the delivery orders still open must be able to leave.
        drivers: req.ctx.store.listDrivers().map(driverView),
        orders: req.ctx.store.openOrders().map((o) => barView(o, shop)),
        qr: qrInfo(shop, config),
        apple: appleStatus(config, notifier.apnsReady),
        plan: planView(req.ctx.branch),
        counter: req.ctx.store.counter(),
        // «النهارده» under the counter: orders, middle prep time, late.
        today: branchToday({ config }, req.ctx, shop),
        // Who is signed in: a cashier with their own PIN, or the branch PIN (null).
        staff: req.staff ? { name: req.staff.name } : null,
        announcements: announcementsFor(req.ctx.branch.id),
        serverNow: Date.now(),
      };
    });

    // The owner's message to this branch: read once, by anyone on its cashier screen.
    bar.post('/announcements/:id/read', async (req) => {
      const id = Number(req.params.id);
      if (!announcementsFor(req.ctx.branch.id).some((a) => a.id === id)) throw new HttpError(404, 'الرسالة دي مش موجودة');
      control.markAnnouncementRead(id, req.ctx.branch.id, req.staff?.name ?? null);
      bus.emit(channels(req.ctx.branch.id).bar, 'announcements', announcementsFor(req.ctx.branch.id));
      return { ok: true };
    });

    bar.get('/events', async (req, reply) => {
      const sse = openSse(req, reply);
      sse.send('hello', { serverNow: Date.now(), build: buildId() });
      const branchId = req.ctx.branch.id;
      const channel = channels(branchId).bar;
      // A linked cashier app: "online now" on the dashboards while this stream is open.
      const device = deviceFromRequest(req, deps);
      const appDevice = device?.branch_id === branchId ? device.id : null;
      // "reload" with a device is for that device (the super's "refresh screen"); without one
      // (the super reset the brand's data) for every screen of the branch.
      const listener = (event, data) => {
        // Access is checked on every event, not only when the stream opened: a removed cashier,
        // an unlinked device or a changed PIN stops receiving at once.
        try {
          requireBar(req);
        } catch {
          sse.close();
          return;
        }
        if (event === 'reload' || event === 'tour') {
          if (!data.deviceId || (appDevice && data.deviceId === appDevice)) sse.send(event, event === 'tour' ? { tourRev: data.tourRev ?? null } : {});
        } else {
          sse.send(event, data);
        }
      };
      bus.on(channel, listener);
      const kind = req.query.screen === 'qr' ? 'qr' : 'bar';
      screens.add(branchId, kind);
      bus.emit(brandChannel(req.ctx.branch.brand_id), 'changed', { branchId });
      if (appDevice) {
        screens.addDevice(appDevice);
        control.touchDevice(appDevice);
      }
      sse.onClose(() => {
        bus.off(channel, listener);
        screens.remove(branchId, kind);
        bus.emit(brandChannel(req.ctx.branch.brand_id), 'changed', { branchId });
        if (appDevice) {
          screens.removeDevice(appDevice);
          control.touchDevice(appDevice);
        }
      });
    });

    bar.get('/qr.svg', async (req, reply) => {
      const shop = req.shop;
      const kind = req.query.kind === 'static' ? 'static' : 'dynamic';
      const info = qrInfo(shop, config);
      // ?order=<id>: that order's own QR (order QR mode), only while it is open.
      const order = typeof req.query.order === 'string' ? req.ctx.store.getOrder(req.query.order) : null;
      if (req.query.order && (!order || !['preparing', 'ready'].includes(order.status))) throw new HttpError(404, 'الطلب ده خلص');
      const url = order ? orderUrl(config, shop.id, order.id) : kind === 'static' ? info.staticUrl : info.dynamicUrl;
      if (!url) throw new HttpError(409, 'نوع الكود ده مش مفعّل للمحل');
      const svg = await QRCode.toString(url, {
        type: 'svg',
        errorCorrectionLevel: 'M',
        margin: 2,
        color: { dark: '#111214', light: '#ffffff' },
      });
      reply.type('image/svg+xml; charset=utf-8').header('cache-control', 'no-store');
      if (req.query.download) {
        reply.header('content-disposition', `attachment; filename="${shop.id}-qr-${kind}.svg"`);
      }
      return svg;
    });

    // +1 / -1 on the count: an order outside the pager (delivery), or a mistake.
    // Order QR mode: the cashier rings an order up; the customer screen shows its QR.
    // { type: 'delivery', phone }: a delivery order for that mobile (the link goes on WhatsApp).
    bar.post('/orders', async (req) => {
      if (req.shop.paused) throw new HttpError(409, PAUSED_TEXT);
      const delivery = req.body?.type === 'delivery';
      if (delivery && !req.shop.delivery) throw new HttpError(409, 'التوصيل مش متفعّل للفرع ده');
      if (!delivery && !req.shop.order_qr) throw new HttpError(409, 'كود لكل طلب مش متفعّل للفرع ده');
      const { order, shop } = delivery
        ? service.createDelivery(req.ctx, egyptMobile(req.body?.phone, 'phone'))
        : service.createOrder(req.ctx);
      return barView(order, shop);
    });

    // «خرج للتوصيل»: the order leaves with one of this branch's drivers.
    bar.post('/orders/:id/dispatch', async (req) => {
      const order = shopOrder(req);
      sameAsSeen(req, order);
      const driver = req.ctx.store.getDriver(Number(req.body?.driverId));
      if (!driver) throw invalid('driverId', 'اختار مندوب من القايمة');
      return barView(service.dispatch(req.ctx, req.shop, order, driver, { product: req.body?.product === true }), req.shop);
    });

    // Takeaway numbers typed by the cashier: the receipt's number in, the takeaway number out.
    bar.post('/receipts', async (req) => {
      if (req.shop.paused) throw new HttpError(409, PAUSED_TEXT);
      if (!req.shop.manual_numbers) throw new HttpError(409, 'أرقام التيكاواي اليدوي مش متفعّلة للفرع ده');
      const receipt = latinDigits(String(req.body?.receipt ?? '').trim());
      if (!RECEIPT_RE.test(receipt)) throw invalid('receipt', 'اكتب رقم الفاتورة بالأرقام بس');
      return service.manualReceipt(req.ctx, receipt);
    });

    // The printer link's installer for this branch, for the cashier app on Windows to run on its
    // own (Windows asks the cashier once). Null while the owner hasn't switched the link on.
    bar.get('/printer-setup', async (req) => {
      const shop = req.ctx.store.getShop();
      if (!printerConfig(shop) || !shop.pos_token) return { url: null };
      return { url: `${config.publicUrl}/api/pos/${shop.id}/${shop.pos_token}/printer.ps1?quiet=1` };
    });

    // A typed receipt cancelled (at the POS, or typed by mistake).
    bar.post('/receipts/cancel', async (req) => {
      const receipt = latinDigits(String(req.body?.receipt ?? '').trim());
      if (!RECEIPT_RE.test(receipt)) throw invalid('receipt', 'اكتب رقم الفاتورة بالأرقام بس');
      return service.cancelManualReceipt(req.ctx, receipt);
    });

    bar.post('/counter', async (req) => {
      const delta = req.body?.delta;
      if (delta !== 1 && delta !== -1) throw invalid('delta', 'لازم 1 أو -1');
      // Sent again by the offline queue when the first reply was lost: applied once.
      const requestId = /^[A-Za-z0-9_-]{8,64}$/.test(req.headers['x-request-id'] ?? '') ? req.headers['x-request-id'] : null;
      return service.adjustCounter(req.ctx, delta, requestId);
    });

    // The link this branch pastes into its POS (created the first time it is asked for).
    const posView = (shop) => ({
      url: `${config.publicUrl}/api/pos/${shop.id}/${shop.pos_token}`,
      // For a POS that prints a QR with the order number in it: {order} is that number.
      receiptUrl: `${config.publicUrl}/r/${shop.id}/${shop.static_key}/{order}`,
      last: shop.pos_last_event ? JSON.parse(shop.pos_last_event) : null,
    });

    bar.get('/pos', async (req) => posView(req.shop.pos_token ? req.shop : req.ctx.store.updateShop({ pos_token: randomId(24) })));

    // The old link stops working right away.
    bar.post('/pos/rotate', async (req) => posView(req.ctx.store.updateShop({ pos_token: randomId(24), pos_last_event: null })));

    // `from`: the status the cashier saw when tapping. Another screen already moved the order:
    // nothing happens, and the screen gets the order as it is now.
    function sameAsSeen(req, order) {
      const from = req.body?.from;
      if (from != null && from !== order.status) {
        throw new HttpError(409, `رقم ${order.ref ?? order.number} اتغيّر من شاشة تانية`, { order: barView(order, req.shop) });
      }
    }

    bar.post('/orders/:id/advance', async (req) => {
      const order = shopOrder(req);
      sameAsSeen(req, order);
      return barView(service.advance(req.ctx, req.shop, order, { product: req.body?.product === true }), req.shop);
    });

    bar.post('/orders/:id/status', async (req) => {
      const status = req.body?.status;
      if (!STATUS_TARGETS.includes(status)) throw invalid('status', 'الحالة دي مش معروفة');
      const order = shopOrder(req);
      sameAsSeen(req, order);
      return barView(service.setStatus(req.ctx, req.shop, order, status, { product: req.body?.product === true }), req.shop);
    });

    bar.post('/orders/:id/renotify', async (req) => barView(service.renotify(req.ctx, req.shop, shopOrder(req)), req.shop));

    // Loyalty: staff confirm they gave the customer the reward attached to this order.
    bar.post('/orders/:id/redeem', async (req) => barView(service.redeem(req.ctx, req.shop, shopOrder(req)), req.shop));

    bar.post('/settings', async (req, reply) => {
      const body = req.body ?? {};
      const shop = req.shop;
      const fields = {};

      if ('preparingMessage' in body) fields.preparing_message = text(body, 'preparingMessage', 'preparingMessage', 140);
      if ('readyMessage' in body) fields.ready_message = text(body, 'readyMessage', 'readyMessage', 140);
      if ('qrMode' in body) {
        if (!QR_MODES.includes(body.qrMode)) throw invalid('qrMode', 'نوع الكود ده مش معروف');
        fields.qr_mode = body.qrMode;
      }
      if ('maxNumber' in body) fields.max_number = integer(body, 'maxNumber', 10, 9999);
      if ('expireHours' in body) fields.expire_hours = integer(body, 'expireHours', 1, 24);
      if ('lateAfterMinutes' in body) fields.late_after_minutes = integer(body, 'lateAfterMinutes', 1, 120);
      if ('accentColor' in body) {
        const v = body.accentColor;
        if (v === null || v === '') fields.accent_color = null;
        else if (typeof v === 'string' && HEX_COLOR_RE.test(v)) fields.accent_color = v.toLowerCase();
        else throw invalid('accentColor', 'اللون ده مش مظبوط');
        fields.theme_version = 1;
      }
      if (body.rotateStaticKey === true) fields.static_key = newStaticKey();
      if ('newPin' in body) {
        if (typeof body.newPin !== 'string' || !PIN_RE.test(body.newPin)) {
          throw invalid('newPin', 'الرقم السري لازم يكون من 4 لـ 8 أرقام');
        }
        if (!(await verifyPin(String(body.currentPin ?? ''), shop.pin_hash))) {
          throw new HttpError(403, 'الرقم السري الحالي غلط', { field: 'currentPin' });
        }
        if (await staffPinTaken(req.ctx.store, body.newPin)) throw new HttpError(409, PIN_TAKEN_TEXT, { field: 'newPin' });
        Object.assign(fields, await pinFields(config.cookieSecret, body.newPin));
      }
      if ('posOnly' in body) fields.pos_only = body.posOnly === true ? 1 : 0;
      let day = null;
      if ('dayStartHour' in body) day = { dayStartHour: integer(body, 'dayStartHour', 0, 12) };
      if (!Object.keys(fields).length && !day) throw invalid(null, 'مفيش تغييرات تتحفظ');
      if (day) req.ctx.store.setDay(day);
      if (!Object.keys(fields).length) {
        const updated = req.ctx.store.getShop();
        service.publishShop(req.ctx, updated);
        bus.emit(channels(req.ctx.branch.id).bar, 'counter', req.ctx.store.counter());
        return { shop: barShop(updated), qr: qrInfo(updated, config) };
      }

      const updated = req.ctx.store.updateShop(fields);
      if (fields.pin_hash) setSession(reply, updated);
      service.publishShop(req.ctx, updated);
      if (fields.qr_mode || fields.static_key) service.publishNonce(req.ctx, updated);
      return { shop: barShop(updated), qr: qrInfo(updated, config) };
    });

    bar.post('/logo', async (req) => {
      const ext = sniffImage(req.body);
      if (!ext) throw new HttpError(400, 'الصورة لازم تكون PNG أو JPG أو WEBP', { field: 'logo' });
      const { shop, ctx } = req;
      const file = `logo-${Date.now()}.${ext}`;
      await fs.promises.writeFile(path.join(ctx.mediaDir, file), req.body);
      if (shop.logo) await fs.promises.rm(path.join(ctx.mediaDir, shop.logo), { force: true });
      const updated = ctx.store.updateShop({ logo: file });
      service.publishShop(ctx, updated);
      return { shop: barShop(updated) };
    });

    bar.delete('/logo', async (req) => {
      const { shop, ctx } = req;
      if (shop.logo) await fs.promises.rm(path.join(ctx.mediaDir, shop.logo), { force: true });
      const updated = ctx.store.updateShop({ logo: null });
      service.publishShop(ctx, updated);
      return { shop: barShop(updated) };
    });
  }, { prefix: '/api/bar/:shop' });

  // Media is served only from the requested branch's own folder.
  app.get('/media/b/:branch/:file', async (req, reply) => {
    const { file } = req.params;
    const ctx = tenants.get(req.params.branch);
    if (!ctx || !MEDIA_FILE_RE.test(file)) throw new HttpError(404, 'مش موجود');
    const full = path.join(ctx.mediaDir, file);
    if (!full.startsWith(ctx.mediaDir + path.sep)) throw new HttpError(404, 'مش موجود');
    let data;
    try {
      data = await fs.promises.readFile(full);
    } catch {
      throw new HttpError(404, 'مش موجود');
    }
    const ext = path.extname(file).slice(1);
    reply.type(ext === 'jpg' ? 'image/jpeg' : `image/${ext}`);
    reply.header('cache-control', 'public, max-age=31536000, immutable');
    return data;
  });
}
