// Apple Wallet: the customer's own loyalty card file, and Apple's PassKit web service
// (developer.apple.com/documentation/walletpasses/adding-a-web-service-to-update-passes):
// iPhones register for a card's updates, ask what changed, and fetch the new card.

import { HttpError } from '../errors.js';
import { hashDevice, loyaltyEnabled, readDeviceToken } from '../loyalty.js';

const ID_RE = /^[A-Za-z0-9._-]{1,128}$/;
const TOKEN_RE = /^[A-Za-z0-9]{32,200}$/;
const PKPASS = 'application/vnd.apple.pkpass';

export default async function walletRoutes(app, { config, control, tenants, wallet }) {
  // Wallet's DELETE has no body; a JSON content type on it must not turn it away (this plugin's
  // routes only).
  app.addHook('onRequest', async (req) => {
    if (req.method === 'DELETE' && !Number(req.headers['content-length'] ?? 0)) delete req.headers['content-type'];
  });

  // The card of this phone at this branch: the page opens it, and Safari shows Apple's Add sheet.
  app.get('/api/b/:branch/wallet.pkpass', async (req, reply) => {
    const ctx = tenants.get(req.params.branch);
    if (!wallet || !ctx || !loyaltyEnabled(ctx.store.getShop() ?? {})) throw new HttpError(404, 'مش موجود');
    const token = readDeviceToken(req, ctx.branch.id);
    const hash = token ? hashDevice(config, ctx.branch.id, token) : null;
    // Only a phone that took a number here has a card (no rows for made-up tokens).
    if (!hash || !ctx.store.hasLoyaltyDevice(hash)) throw new HttpError(404, 'مفيش كارت للموبايل ده لسه');
    const { data } = wallet.cardFor(ctx.branch.id, hash);
    if (!data) throw new HttpError(404, 'مش موجود');
    return reply.type(PKPASS).header('cache-control', 'no-store')
      .header('content-disposition', 'attachment; filename="loyalty.pkpass"').send(data);
  });

  const ours = (req) => {
    const { deviceId, passTypeId, serial } = req.params;
    if (!wallet || passTypeId !== wallet.passTypeId) throw new HttpError(404, 'مش موجود');
    if ((deviceId != null && !ID_RE.test(deviceId)) || (serial != null && !ID_RE.test(serial))) throw new HttpError(400, 'bad id');
  };
  const authorized = (req) => {
    const pass = control.walletPassBySerial(req.params.serial);
    if (!pass || !wallet.isAuthorized(pass.serial, req.headers.authorization)) throw new HttpError(401, 'unauthorized');
    return pass;
  };

  app.post('/wallet/v1/devices/:deviceId/registrations/:passTypeId/:serial', async (req, reply) => {
    ours(req);
    const pass = authorized(req);
    const pushToken = String(req.body?.pushToken ?? '');
    if (!TOKEN_RE.test(pushToken)) throw new HttpError(400, 'pushToken');
    const fresh = control.registerWalletDevice(req.params.deviceId, pass.serial, pushToken);
    return reply.code(fresh ? 201 : 200).send({});
  });

  app.delete('/wallet/v1/devices/:deviceId/registrations/:passTypeId/:serial', async (req) => {
    ours(req);
    const pass = authorized(req);
    control.unregisterWalletDevice(req.params.deviceId, pass.serial);
    return {};
  });

  app.get('/wallet/v1/devices/:deviceId/registrations/:passTypeId', async (req, reply) => {
    ours(req);
    const since = Number(req.query.passesUpdatedSince ?? 0) || 0;
    const rows = control.walletSerialsOfDevice(req.params.deviceId, since);
    if (!rows.length) return reply.code(204).send();
    return { serialNumbers: rows.map((r) => r.serial), lastUpdated: String(Math.max(...rows.map((r) => r.updated_at))) };
  });

  app.get('/wallet/v1/passes/:passTypeId/:serial', async (req, reply) => {
    ours(req);
    const pass = authorized(req);
    const modified = new Date(Math.floor(pass.updated_at / 1000) * 1000);
    const since = Date.parse(req.headers['if-modified-since'] ?? '');
    if (Number.isFinite(since) && since >= modified.getTime()) return reply.code(304).send();
    const data = wallet.render(pass);
    if (!data) throw new HttpError(404, 'مش موجود');
    return reply.type(PKPASS).header('last-modified', modified.toUTCString()).header('cache-control', 'no-cache').send(data);
  });

  // Wallet reports its own errors here (a bad signature, a field it can't read).
  app.post('/wallet/v1/log', async (req) => {
    const logs = Array.isArray(req.body?.logs) ? req.body.logs.slice(0, 10).map((l) => String(l).slice(0, 300)) : [];
    if (logs.length) req.log.warn({ logs }, 'Apple Wallet log');
    return {};
  });
}
