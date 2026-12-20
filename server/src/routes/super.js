import crypto from 'node:crypto';
import { passwordFields, pinFields, PIN_RE, verifyPin } from '../auth.js';
import fs from 'node:fs';
import { superOverview } from '../aggregate.js';
import { appKeyOf, appView, brandAppDir, iconFile } from '../apps.js';
import { channels } from '../bus.js';
import { isDemo } from '../demo.js';
import { cleanEmail, cleanPhone } from '../contact.js';
import { backupStatus, runBackup } from '../backup.js';
import { HttpError } from '../errors.js';
import { DAY_MS, effectivePlan, FEATURES, planView } from '../plans.js';
import { branchUrls, provisionBrand, provisionBranch } from '../provision.js';
import { cleanPrinterConfig, printerCommands, printerConfig } from '../printer.js';
import { createRateLimiter } from '../ratelimit.js';
import {
  requireJson, requireSuper, setStaffSession, setSuperSession, SUPER_COOKIE, superEnabled,
} from '../sessions.js';
import { isTimeZone, randomId } from '../util.js';
import { barShop, publicOrder } from '../views.js';
import { brandChannel } from '../bus.js';
import { slugify } from '../../public/js/slug.js';
import { SHOP_ID_RE } from '../store.js';
import { accountPhone, cleanPersonName } from './account.js';
import { PIN_TAKEN_TEXT, sniffImage, staffPinTaken } from './bar.js';

export const USERNAME_RE = /^[A-Za-z0-9._-]{3,32}$/;
const bad = (field, message) => new HttpError(400, message, { field });

export function checkPassword(value, field = 'password') {
  if (typeof value !== 'string' || value.length < 8 || value.length > 128) {
    throw bad(field, 'كلمة السر لازم تكون 8 حروف على الأقل');
  }
  return value;
}

export function cleanBranchName(value) {
  const name = typeof value === 'string' ? value.trim() : '';
  if (name.length < 1 || name.length > 60) throw bad('name', 'الاسم مطلوب (لحد 60 حرف)');
  return name;
}

function parseDay(value, field) {
  const at = typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) ? Date.parse(`${value}T00:00:00Z`) : NaN;
  if (!Number.isFinite(at)) throw bad(field, 'التاريخ لازم يكون بالشكل 2026-01-31');
  return at;
}

export default async function superRoutes(app, deps) {
  const { config, control, tenants, screens, bus } = deps;
  const loginLimiter = createRateLimiter({ limit: 5 });
  app.addHook('onClose', async () => loginLimiter.close());
  const audit = (req, action, extra = {}) => control.audit({ actor: 'super', action, ip: req.ip, ...extra });

  app.post('/api/super/login', async (req, reply) => {
    if (!superEnabled(config)) throw new HttpError(404, 'مش موجود');
    const limit = loginLimiter.take(`super|${req.ip}`);
    if (!limit.ok) {
      reply.header('retry-after', String(limit.retryAfter));
      throw new HttpError(429, 'محاولات كتير. استنى دقيقة وجرّب تاني');
    }
    if (!(await verifyPin(String(req.body?.password ?? ''), config.superPasswordHash))) {
      audit(req, 'super.login_failed');
      throw new HttpError(401, 'كلمة السر غلط');
    }
    setSuperSession(reply, config);
    audit(req, 'super.login');
    return { ok: true };
  });

  app.post('/api/super/logout', async (_req, reply) => {
    reply.clearCookie(SUPER_COOKIE, { path: '/' });
    return { ok: true };
  });

  await app.register(async (s) => {
    s.addHook('onRequest', async (req) => {
      requireSuper(req, config);
      requireJson(req, req.url.split('?')[0].endsWith('/app-icon') ? ['image/png'] : []);
    });

    // A branch changed (plan, trial, payment, PIN, name, features...): its open screens fetch
    // their state now, not on their next refresh. A brand put in or out of the trash: all of them.
    s.addHook('onResponse', async (req, reply) => {
      if (req.method !== 'POST' || reply.statusCode >= 300) return;
      const ids = req.params?.branch ? [req.params.branch]
        : req.params?.brand && /\/(trash|restore)$/.test(req.url.split('?')[0])
          ? control.branchesOfBrand(req.params.brand).map((b) => b.id) : [];
      for (const id of ids) bus.emit(channels(id).bar, 'state', {});
    });

    function branchCtx(req) {
      const ctx = tenants.resolve(req.params.branch);
      req.audit = { brandId: ctx.branch.brand_id, branchId: ctx.branch.id };
      return ctx;
    }

    s.get('/overview', async () => ({
      ...superOverview(deps), backup: backupStatus(config), billing: pendingBilling(), requests: control.openAccountRequests(),
    }));

    // ---- a new client in one step: brand + first branch + the owner's account ----

    /**
     * The WhatsApp message for the new owner: two links only. Their own page (with how to sign
     * in) and the branch's cashier screen; the QR screen opens from the cashier screen.
     */
    function welcomeMessage({ brandName, owner, password, branchName, pin, urls }) {
      return [
        `أهلًا ${owner.name ?? ''}، حساب ${brandName} على Pocket Pager جاهز.`,
        '',
        '1) لوحة الإدارة (ليك إنت): تتابع منها الفروع والطلبات، وتغيّر أي حاجة.',
        `${config.publicUrl}/login`,
        `الموبايل: ${owner.username}`,
        `كلمة السر: ${password}`,
        '',
        `2) شاشة الكاشير (فرع ${branchName}): افتحها على التابلت أو الكمبيوتر اللي عند الكاشير.`,
        urls.bar,
        `الرقم السري للكاشير: ${pin}`,
        '',
        'من شاشة الكاشير افتح «شاشة الكود»: دي اللي بتتحط قدّام العميل، يمسح الكود بموبايله وياخد رقمه.',
      ].join('\n');
    }

    /** A free link name from the brand's name: "كافيه زد" -> "cafe-zd", then "cafe-zd-2"... */
    function freeBrandId(name) {
      let base = slugify(name, 24);
      if (!SHOP_ID_RE.test(base) || isDemo(base)) base = `brand-${randomId(4).toLowerCase().replace(/[^a-z0-9]/g, '') || 'x'}`;
      for (let i = 1; i < 100; i += 1) {
        const id = i === 1 ? base : `${base.slice(0, 24 - String(i).length - 1)}-${i}`;
        if (!control.getBrand(id) && !control.getBranch(id) && !isDemo(id)) return id;
      }
      throw new HttpError(409, 'مش لاقيين اسم لينك فاضي، اكتبه بإيدك', { field: 'brandId' });
    }

    s.post('/clients', async (req, reply) => {
      const body = req.body ?? {};
      const ownerName = cleanPersonName(body.ownerName, 'ownerName');
      const phone = accountPhone(body.phone);
      const typedId = String(body.brandId ?? '').trim().toLowerCase();
      const brand = provisionBrand(deps, { id: typedId || freeBrandId(String(body.brandName ?? '')), name: body.brandName });
      const branchSlug = String(body.branchSlug ?? '').trim().toLowerCase();
      const branchId = branchSlug ? `${brand.id}-${branchSlug}` : brand.id;
      const pin = /^\d{4,8}$/.test(String(body.pin ?? '')) ? String(body.pin) : String(crypto.randomInt(100000, 1000000));
      let shop;
      try {
        shop = await provisionBranch(deps, { brandId: brand.id, id: branchId, name: body.branchName || 'الفرع الرئيسي', pin });
      } catch (err) {
        control.purgeBrand(brand.id); // nothing half-made
        throw err;
      }
      const username = phone.startsWith('20') ? `0${phone.slice(2)}` : phone;
      const password = body.password ? checkPassword(body.password) : randomId(6);
      const owner = control.createOwner({
        brandId: brand.id, name: ownerName, username, phone, ...(await passwordFields(config.cookieSecret, password)),
      });
      // A request this client sent from /signup is done.
      if (Number(body.requestId)) control.closeAccountRequest(Number(body.requestId));
      audit(req, 'client.create', { brandId: brand.id, branchId: shop.id, detail: { name: brand.name, owner: ownerName } });
      const urls = branchUrls(config, shop.id);
      return reply.code(201).send({
        brandId: brand.id, branchId: shop.id, username, password, pin, urls,
        message: welcomeMessage({ brandName: brand.name, owner, password, branchName: shop.name, pin, urls }),
      });
    });

    // Stop or resume an owner's / manager's account: stopped = signed out at once, can't sign in.
    s.post('/owners/:owner/disable', async (req) => {
      const owner = control.getOwner(Number(req.params.owner));
      if (!owner) throw new HttpError(404, 'الحساب ده مش موجود');
      const disabled = req.body?.disabled !== false;
      control.setOwnerDisabled(owner.id, disabled);
      bus.emit(brandChannel(owner.brand_id), 'changed', {});
      audit(req, disabled ? 'owner.disable' : 'owner.enable', { brandId: owner.brand_id, detail: { username: owner.username } });
      return { ok: true, disabled };
    });

    s.post('/account-requests/:id/close', async (req) => {
      control.closeAccountRequest(Number(req.params.id));
      audit(req, 'account.request_close', { detail: { id: Number(req.params.id) } });
      return { requests: control.openAccountRequests() };
    });

    // ---- subscription requests from the owners' «اشترك» ----

    function pendingBilling() {
      return control.pendingBillingRequests().map((r) => {
        const owner = control.ownersOfBrand(r.brand_id).find((o) => !o.branch_id);
        return {
          id: r.id, brandId: r.brand_id, brandName: control.getBrand(r.brand_id)?.name ?? r.brand_id,
          branches: r.branch_ids.length, months: r.months, amount: r.amount_egp, method: r.method,
          reference: r.reference, createdAt: r.created_at, ownerName: owner?.name ?? owner?.username ?? null, phone: owner?.phone ?? null,
        };
      });
    }

    // The money arrived: every branch of the request is paid for its months, from the end of
    // what it already has (a running trial or paid period is never cut short).
    s.post('/billing/:id/confirm', async (req) => {
      const r = control.getBillingRequest(Number(req.params.id));
      if (!r || r.status !== 'pending') throw new HttpError(404, 'الطلب ده مش موجود أو اتأكد قبل كده');
      const now = Date.now();
      const live = r.branch_ids.map((id) => control.getBranch(id)).filter((br) => br && !br.deleted_at);
      const share = live.length ? Math.floor(r.amount_egp / live.length) : 0;
      for (const br of live) {
        const from = Math.max(now, br.paid_until ?? 0, br.trial_ends_at && br.trial_ends_at > now ? br.trial_ends_at : 0);
        control.recordPayment(br.id, {
          amountEgp: share, periodStart: from, periodEnd: from + r.months * 30 * DAY_MS, note: `اشتراك #${r.id}`, actor: 'super',
        });
      }
      control.decideBillingRequest(r.id, 'paid', 'super');
      audit(req, 'billing.confirm', { brandId: r.brand_id, detail: { id: r.id, amount: r.amount_egp, months: r.months } });
      return { billing: pendingBilling() };
    });

    s.post('/billing/:id/cancel', async (req) => {
      const r = control.getBillingRequest(Number(req.params.id));
      if (!r || r.status !== 'pending') throw new HttpError(404, 'الطلب ده مش موجود أو اتأكد قبل كده');
      control.decideBillingRequest(r.id, 'cancelled', 'super');
      audit(req, 'billing.cancel', { brandId: r.brand_id, detail: { id: r.id } });
      return { billing: pendingBilling() };
    });

    // "Back up now" (the nightly job runs by itself at 03:30).
    s.post('/backup', async (req) => {
      const status = await runBackup({ ...deps, log: req.log });
      audit(req, 'backup.run', { detail: { day: status.day, ok: status.ok } });
      return status;
    });

    s.get('/audit', async (req) => ({ entries: control.auditLog(Math.min(500, Number(req.query.limit) || 100)) }));

    s.post('/brands', async (req, reply) => {
      const brand = provisionBrand(deps, req.body ?? {});
      audit(req, 'brand.create', { brandId: brand.id, detail: { name: brand.name } });
      return reply.code(201).send({ brand });
    });

    s.post('/brands/:brand/branches', async (req, reply) => {
      const body = req.body ?? {};
      const shop = await provisionBranch(deps, { ...body, brandId: req.params.brand });
      audit(req, 'branch.create', { brandId: req.params.brand, branchId: shop.id, detail: { name: shop.name, area: shop.area } });
      return reply.code(201).send({ shop: barShop(shop), urls: branchUrls(config, shop.id) });
    });

    function checkUsername(username) {
      if (typeof username !== 'string' || !USERNAME_RE.test(username)) {
        throw bad('username', 'اسم المستخدم من 3 لـ 32 حرف إنجليزي (كبير أو صغير) أو أرقام أو . _ -');
      }
      return username;
    }

    const ownerResult = (owner, brandId, password) => ({
      owner: { id: owner.id, username: owner.username, email: owner.email ?? null, phone: owner.phone ?? null, brandId },
      password,
      loginUrl: `${config.publicUrl}/brand/${brandId}`,
    });

    // Creates the owner, or resets the password of an existing owner of this brand.
    // Without a password one is generated and returned once.
    s.post('/brands/:brand/owners', async (req, reply) => {
      const brandId = req.params.brand;
      if (!control.getBrand(brandId)) throw new HttpError(404, 'البراند ده مش موجود');
      const { username } = req.body ?? {};
      checkUsername(username);
      const contact = { email: cleanEmail(req.body?.email), phone: cleanPhone(req.body?.phone) };
      const password = req.body?.password ? checkPassword(req.body.password) : randomId(9);
      const fields = await passwordFields(config.cookieSecret, password);
      // The same name in another brand is fine: each brand logs in at its own page.
      const existing = control.ownerInBrand(brandId, username);
      const owner = existing
        ? control.resetOwnerPassword(existing.id, fields)
        : control.createOwner({ brandId, username, ...contact, ...fields });
      audit(req, existing ? 'owner.reset' : 'owner.create', { brandId, detail: { username } });
      return reply.code(existing ? 200 : 201).send(ownerResult(owner, brandId, password));
    });

    // Edit an owner in place: username, password, email, phone. Only a new password signs them out.
    s.post('/brands/:brand/owners/:owner', async (req) => {
      const brandId = req.params.brand;
      const owner = control.getOwner(Number(req.params.owner));
      if (!owner || owner.brand_id !== brandId) throw new HttpError(404, 'الحساب ده مش موجود');
      const body = req.body ?? {};
      let updated = owner;
      if (body.username !== undefined && body.username !== owner.username) {
        const username = checkUsername(body.username);
        const taken = control.ownerInBrand(brandId, username);
        if (taken && taken.id !== owner.id) throw new HttpError(409, 'اسم المستخدم ده مستخدم في البراند ده قبل كده', { field: 'username' });
        updated = control.renameOwner(owner.id, username);
        audit(req, 'owner.rename', { brandId, detail: { from: owner.username, username } });
      }
      if (body.email !== undefined || body.phone !== undefined) {
        updated = control.setOwnerContact(owner.id, {
          email: body.email !== undefined ? cleanEmail(body.email) : owner.email,
          phone: body.phone !== undefined ? cleanPhone(body.phone) : owner.phone,
        });
        audit(req, 'owner.contact', { brandId, detail: { username: updated.username } });
      }
      const password = body.password ? checkPassword(body.password) : null;
      if (password) {
        updated = control.resetOwnerPassword(owner.id, await passwordFields(config.cookieSecret, password));
        audit(req, 'owner.reset', { brandId, detail: { username: updated.username } });
      }
      return ownerResult(updated, brandId, password);
    });

    // ---- start over after a test run ----

    // Every branch of the brand loses its orders, analytics, ratings, stamp cards and POS
    // numbers; the count starts at 1. A backup is taken first, and nothing is wiped if it fails.
    s.post('/brands/:brand/reset-activity', async (req) => {
      const brand = control.getBrand(req.params.brand);
      if (!brand) throw new HttpError(404, 'البراند ده مش موجود');
      if (isDemo(brand.id)) throw new HttpError(403, 'الديمو بيتصفّر لوحده');
      if (req.body?.confirm !== brand.id) throw bad('confirm', `اكتب ${brand.id} عشان تأكد`);
      const backup = await runBackup({ ...deps, log: req.log });
      if (!backup.ok) throw new HttpError(500, 'النسخة الاحتياطية فشلت، فمسحناش حاجة. جرّب تاني');
      const branches = control.branchesOfBrand(brand.id);
      for (const branch of branches) {
        const ctx = tenants.resolve(branch.id);
        const shop = ctx.store.getShop();
        const open = ctx.store.openOrders();
        ctx.store.resetActivity();
        // Every open screen of the branch reloads now; a customer following an order that is
        // gone sees it closed instead of waiting on it.
        bus.emit(channels(branch.id).bar, 'reload', {});
        for (const order of open) {
          const gone = { ...publicOrder({ ...order, status: 'cancelled', closed_at: Date.now() }, shop), queue: null, feedback: null };
          bus.emit(channels(branch.id).order(order.id), 'order', gone);
        }
      }
      audit(req, 'brand.reset_activity', { brandId: brand.id, detail: { branches: branches.length, backupDay: backup.day } });
      return { ok: true, branches: branches.length, backupDay: backup.day };
    });

    // ---- cashier app ----

    function liveBrand(req) {
      const brand = control.getBrand(req.params.brand);
      if (!brand) throw new HttpError(404, 'البراند ده مش موجود');
      return brand;
    }

    s.get('/brands/:brand/app', async (req) => appView(deps, liveBrand(req), { withErrors: true }));

    // The download password (8+ characters; empty = generate one). Turns the download link on.
    s.post('/brands/:brand/app', async (req) => {
      const brand = liveBrand(req);
      const password = req.body?.password ? checkPassword(req.body.password) : randomId(6);
      control.setAppPassword(brand.id, await passwordFields(config.cookieSecret, password));
      appKeyOf(control, brand.id);
      audit(req, 'app.password', { brandId: brand.id });
      return appView(deps, control.getBrand(brand.id), { withErrors: true });
    });

    // App icon: square PNGs the dashboard renders from the logo, ?size=432 (Android) and 256 (Windows).
    s.post('/brands/:brand/app-icon', async (req) => {
      const brand = liveBrand(req);
      const size = Number(req.query.size) === 256 ? 256 : 432;
      if (sniffImage(req.body) !== 'png' || req.body.readUInt32BE(16) !== size || req.body.readUInt32BE(20) !== size) {
        throw bad('icon', `الأيقونة لازم تكون PNG مربعة ${size}×${size}`);
      }
      fs.mkdirSync(brandAppDir(config, brand.id), { recursive: true });
      await fs.promises.writeFile(iconFile(config, brand.id, size), req.body);
      control.setAppIcon(brand.id, Date.now());
      if (size === 432) audit(req, 'app.icon', { brandId: brand.id });
      return { ok: true };
    });

    s.delete('/brands/:brand/app-icon', async (req) => {
      const brand = liveBrand(req);
      for (const size of [432, 256]) await fs.promises.rm(iconFile(config, brand.id, size), { force: true });
      control.setAppIcon(brand.id, null);
      return { ok: true };
    });

    function brandDevice(req) {
      const device = control.getDevice(req.params.device);
      if (!device || device.brand_id !== req.params.brand || device.revoked_at) throw new HttpError(404, 'الجهاز ده مش موجود');
      return device;
    }

    // "Refresh screen": reloads the page on that device through its open bar stream.
    s.post('/brands/:brand/devices/:device/reload', async (req) => {
      const device = brandDevice(req);
      if (!screens.deviceOnline(device.id)) throw new HttpError(409, 'الجهاز ده مش متصل دلوقتي، فمش هيوصله');
      bus.emit(channels(device.branch_id).bar, 'reload', { deviceId: device.id });
      audit(req, 'device.reload', { brandId: device.brand_id, branchId: device.branch_id, detail: { name: device.name } });
      return { ok: true };
    });

    // «شغّل الشرح»: the first-run tour, now, on that device's open screen.
    s.post('/brands/:brand/devices/:device/tour', async (req) => {
      const device = brandDevice(req);
      if (!screens.deviceOnline(device.id)) throw new HttpError(409, 'الجهاز ده مش متصل دلوقتي، فمش هيوصله');
      bus.emit(channels(device.branch_id).bar, 'tour', { deviceId: device.id });
      audit(req, 'device.tour', { brandId: device.brand_id, branchId: device.branch_id, detail: { name: device.name } });
      return { ok: true };
    });

    s.post('/brands/:brand/devices/:device/revoke', async (req) => {
      const device = brandDevice(req);
      control.revokeDevice(device.id);
      audit(req, 'device.revoke', { brandId: device.brand_id, branchId: device.branch_id, detail: { name: device.name } });
      return { ok: true };
    });

    // ---- trash ----

    s.post('/brands/:brand/trash', async (req) => {
      const brand = control.getBrand(req.params.brand);
      if (!brand) throw new HttpError(404, 'البراند ده مش موجود');
      control.trashBrand(brand.id);
      audit(req, 'brand.trash', { brandId: brand.id, detail: { name: brand.name } });
      return { ok: true };
    });

    s.post('/brands/:brand/restore', async (req) => {
      const brand = control.getBrand(req.params.brand);
      if (!brand) throw new HttpError(404, 'البراند ده مش موجود');
      control.restoreBrand(brand.id);
      audit(req, 'brand.restore', { brandId: brand.id, detail: { name: brand.name } });
      return { ok: true };
    });

    // ---- delete for good (only what is already in the trash; a backup is made first) ----

    async function backupFirst(req) {
      const backup = await runBackup({ ...deps, log: req.log });
      if (!backup.ok) throw new HttpError(500, 'النسخة الاحتياطية فشلت، فمسحناش حاجة. جرّب تاني');
      return backup;
    }

    s.post('/brands/:brand/purge', async (req) => {
      const brand = control.getBrand(req.params.brand);
      if (!brand) throw new HttpError(404, 'البراند ده مش موجود');
      if (isDemo(brand.id)) throw new HttpError(403, 'الديمو مبيتمسحش');
      if (!brand.deleted_at) throw new HttpError(409, 'انقل البراند لسلة المهملات الأول');
      if (req.body?.confirm !== brand.id) throw bad('confirm', `اكتب ${brand.id} عشان تأكد`);
      const backup = await backupFirst(req);
      const branches = control.branchesOfBrand(brand.id);
      for (const branch of branches) {
        bus.emit(channels(branch.id).bar, 'reload', {});
        tenants.drop(branch.id, brand.id);
      }
      fs.rmSync(brandAppDir(config, brand.id), { recursive: true, force: true });
      control.purgeBrand(brand.id);
      audit(req, 'brand.purge', { brandId: brand.id, detail: { name: brand.name, branches: branches.length, backupDay: backup.day } });
      return { ok: true, backupDay: backup.day };
    });

    s.post('/branches/:branch/purge', async (req) => {
      const branch = control.getBranch(req.params.branch);
      if (!branch) throw new HttpError(404, 'الفرع ده مش موجود');
      if (!branch.deleted_at) throw new HttpError(409, 'انقل الفرع لسلة المهملات الأول');
      if (control.getBrand(branch.brand_id)?.deleted_at) throw new HttpError(409, 'البراند كله في السلة: امسح البراند نفسه');
      if (req.body?.confirm !== branch.id) throw bad('confirm', `اكتب ${branch.id} عشان تأكد`);
      const backup = await backupFirst(req);
      bus.emit(channels(branch.id).bar, 'reload', {});
      tenants.drop(branch.id, branch.brand_id);
      control.purgeBranch(branch.id);
      audit(req, 'branch.purge', { brandId: branch.brand_id, detail: { name: branch.name, id: branch.id, backupDay: backup.day } });
      return { ok: true, backupDay: backup.day };
    });

    s.post('/branches/:branch/trash', async (req) => {
      const ctx = branchCtx(req);
      control.trashBranch(ctx.branch.id, 'manual');
      audit(req, 'branch.trash', { ...req.audit, detail: { reason: 'manual' } });
      return { ok: true };
    });

    // A branch whose trial ended needs more trial days (or a payment right after), or the
    // hourly job would put it straight back in the trash.
    s.post('/branches/:branch/restore', async (req) => {
      const ctx = branchCtx(req);
      if (control.getBrand(ctx.branch.brand_id)?.deleted_at) {
        throw new HttpError(409, 'البراند نفسه في سلة المهملات. رجّع البراند الأول');
      }
      const days = req.body?.trialDays == null || req.body.trialDays === '' ? 0 : Number(req.body.trialDays);
      if (!Number.isInteger(days) || days < 0 || days > 90) throw bad('trialDays', 'عدد الأيام من 1 لـ 90');
      if (days) control.setTrialEnd(ctx.branch.id, Date.now() + days * DAY_MS);
      const after = effectivePlan({ ...control.getBranch(ctx.branch.id), deleted_at: null });
      if (after.reason === 'trial_ended') {
        throw bad('trialDays', 'التجربة خلصت: اكتب كام يوم تجربة زيادة عشان الفرع يرجع');
      }
      const branch = control.restoreBranch(ctx.branch.id);
      audit(req, 'branch.restore', { ...req.audit, detail: days ? { trialDays: days } : null });
      return { plan: planView(branch) };
    });

    // «شغّل الشرح تاني»: every screen of the branch (cashier, QR, the owner's dashboard) shows the
    // first-run tour again: the open ones now, the others the next time they open.
    s.post('/branches/:branch/tour', async (req) => {
      const ctx = branchCtx(req);
      const shop = ctx.store.updateShop({ tour_rev: (ctx.store.getShop().tour_rev ?? 0) + 1 });
      bus.emit(channels(ctx.branch.id).bar, 'tour', { tourRev: shop.tour_rev });
      audit(req, 'branch.tour', { brandId: ctx.branch.brand_id, branchId: ctx.branch.id });
      return { ok: true, tourRev: shop.tour_rev };
    });

    s.post('/branches/:branch/rename', async (req) => {
      const ctx = branchCtx(req);
      const name = cleanBranchName(req.body?.name);
      ctx.store.updateShop({ name });
      audit(req, 'branch.rename', { ...req.audit, detail: { name } });
      return { ok: true };
    });

    s.post('/branches/:branch/pin', async (req) => {
      const ctx = branchCtx(req);
      const pin = req.body?.pin;
      if (typeof pin !== 'string' || !PIN_RE.test(pin)) throw bad('pin', 'الرقم السري لازم يكون من 4 لـ 8 أرقام');
      if (await staffPinTaken(ctx.store, pin)) throw new HttpError(409, PIN_TAKEN_TEXT, { field: 'pin' });
      ctx.store.updateShop(await pinFields(config.cookieSecret, pin));
      audit(req, 'branch.pin_reset', req.audit);
      return { ok: true };
    });

    // The branch's timezone (empty = the server's). Today's count carries over.
    s.post('/branches/:branch/timezone', async (req) => {
      const ctx = branchCtx(req);
      const tz = typeof req.body?.tz === 'string' ? req.body.tz.trim() : '';
      if (tz && !isTimeZone(tz)) throw bad('tz', 'التوقيت ده مش معروف');
      ctx.store.setDay({ tz: tz || null });
      audit(req, 'branch.timezone', { ...req.audit, detail: { tz: tz || null } });
      return { ok: true };
    });

    // The receipt printer agent: its settings, the commands to install / remove it on the
    // branch's PC, and the last receipt it saw (to fit the number pattern to that POS).
    function printerView(ctx) {
      const shop = ctx.store.getShop();
      const settings = printerConfig(shop);
      return {
        enabled: Boolean(settings),
        pattern: settings?.pattern ?? '', skip: settings?.skip ?? '', cancel: settings?.cancel ?? '', printer: settings?.printer ?? '',
        commands: shop.pos_token ? printerCommands({ server: config.publicUrl, branch: shop.id, token: shop.pos_token }) : null,
        last: shop.print_last ? JSON.parse(shop.print_last) : null,
      };
    }

    s.get('/branches/:branch/printer', async (req) => printerView(branchCtx(req)));

    s.post('/branches/:branch/printer', async (req) => {
      const ctx = branchCtx(req);
      const settings = cleanPrinterConfig(req.body ?? {});
      const shop = ctx.store.getShop();
      // The owner's switches (QR, numbers, order types) stay as they are; the super sets the reading.
      const owner = printerConfig(shop) ?? {};
      const keep = settings && { ...settings, qr: owner.qr ?? true, numbers: owner.numbers ?? false, types: owner.types };
      ctx.store.updateShop({ print_agent: keep ? JSON.stringify(keep) : null, ...(shop.pos_token ? {} : { pos_token: randomId(24) }) });
      audit(req, 'branch.printer', { ...req.audit, detail: { enabled: Boolean(settings) } });
      return printerView(ctx);
    });

    s.post('/branches/:branch/trial', async (req) => {
      const ctx = branchCtx(req);
      const days = Number(req.body?.days);
      if (!Number.isInteger(days) || days < 1 || days > 90) throw bad('days', 'عدد الأيام من 1 لـ 90');
      const from = Math.max(Date.now(), ctx.branch.trial_ends_at ?? 0);
      control.setTrialEnd(ctx.branch.id, from + days * DAY_MS);
      audit(req, 'branch.trial_extend', { ...req.audit, detail: { days } });
      return { plan: planView(control.getBranch(ctx.branch.id)) };
    });

    // Cancel the paid plan: the branch is on a free trial of `days` from today, then stops
    // unless paid. Recorded payments stay in its history.
    s.post('/branches/:branch/restart-trial', async (req) => {
      const ctx = branchCtx(req);
      const days = Number(req.body?.days);
      if (!Number.isInteger(days) || days < 1 || days > 90) throw bad('days', 'عدد الأيام من 1 لـ 90');
      const branch = control.restartTrial(ctx.branch.id, Date.now() + days * DAY_MS);
      audit(req, 'branch.trial_restart', { ...req.audit, detail: { days, paidUntilBefore: ctx.branch.paid_until ?? null } });
      return { plan: planView(branch) };
    });

    s.post('/branches/:branch/payments', async (req) => {
      const ctx = branchCtx(req);
      const body = req.body ?? {};
      const amountEgp = Number(body.amountEgp);
      if (!Number.isInteger(amountEgp) || amountEgp < 0 || amountEgp > 1_000_000) throw bad('amountEgp', 'المبلغ بالجنيه رقم صحيح');
      const periodStart = parseDay(body.periodStart, 'periodStart');
      const periodEnd = parseDay(body.periodEnd, 'periodEnd') + DAY_MS - 1;
      if (periodEnd <= periodStart) throw bad('periodEnd', 'نهاية الفترة لازم تكون بعد بدايتها');
      const note = typeof body.note === 'string' ? body.note.trim().slice(0, 200) || null : null;
      const branch = control.recordPayment(ctx.branch.id, { amountEgp, periodStart, periodEnd, note, actor: 'super' });
      audit(req, 'branch.payment', { ...req.audit, detail: { amountEgp, periodStart: body.periodStart, periodEnd: body.periodEnd } });
      return { plan: planView(branch), payments: control.payments(branch.id) };
    });

    s.post('/branches/:branch/suspend', async (req) => {
      const ctx = branchCtx(req);
      control.setSuspended(ctx.branch.id, true);
      audit(req, 'branch.suspend', req.audit);
      return { plan: planView(control.getBranch(ctx.branch.id)) };
    });

    s.post('/branches/:branch/resume', async (req) => {
      const ctx = branchCtx(req);
      control.setSuspended(ctx.branch.id, false);
      audit(req, 'branch.resume', req.audit);
      return { plan: planView(control.getBranch(ctx.branch.id)) };
    });

    s.post('/branches/:branch/features', async (req) => {
      const ctx = branchCtx(req);
      const { feature, forcedOff } = req.body ?? {};
      if (!FEATURES.includes(feature)) throw bad('feature', 'الخاصية دي مش معروفة');
      const set = new Set(JSON.parse(ctx.branch.forced_off || '[]'));
      if (forcedOff) set.add(feature);
      else set.delete(feature);
      control.setForcedOff(ctx.branch.id, [...set]);
      audit(req, forcedOff ? 'feature.force_off' : 'feature.release', { ...req.audit, detail: { feature } });
      return { forcedOff: [...set].sort() };
    });

    // "Open as branch": a 1h staff session for this branch, always audited.
    s.post('/branches/:branch/impersonate', async (req, reply) => {
      const ctx = branchCtx(req);
      setStaffSession(reply, config, ctx.store.getShop(), { impersonated: true });
      audit(req, 'branch.impersonate', req.audit);
      return { url: `/bar/${ctx.branch.id}` };
    });
  }, { prefix: '/api/super' });
}
