import fs from 'node:fs';
import Fastify from 'fastify';
import fastifyCookie from '@fastify/cookie';
import fastifyStatic from '@fastify/static';
import { buildId } from './build.js';
import { AUDIO_TYPES, RING_FILE_MAX_BYTES } from './ring.js';
import { openStorage } from './bootstrap.js';
import { createBus, createScreens } from './bus.js';
import { HttpError } from './errors.js';
import { createAlarms } from './alarm.js';
import { createNotifier } from './notify/index.js';
import walletRoutes from './routes/wallet.js';
import { createWallet } from './wallet/index.js';
import { createGoogleWallet } from './wallet/google.js';
import { createWallets } from './wallet/wallets.js';
import { runNudges } from './nudge.js';
import { PUBLIC_DIR } from './paths.js';
import { ensureSecrets } from './secrets.js';
import { createService } from './service.js';
import { scheduleBackups } from './backup.js';
import { runWeeklySummaries } from './summary.js';
import { createPackages } from './native/packages.js';
import { purgeSandboxes, topUpDemo } from './demo.js';
import { mailScreenAlerts } from './alerts.js';
import { createOwnerAlerts } from './owner-alerts.js';
import { ensureReview } from './review.js';
import accountRoutes from './routes/account.js';
import adminRoutes from './routes/admin.js';
import appRoutes from './routes/app.js';
import barRoutes from './routes/bar.js';
import brandRoutes from './routes/brand.js';
import customerRoutes from './routes/customer.js';
import demoRoutes from './routes/demo.js';
import pageRoutes from './routes/pages.js';
import posRoutes from './routes/pos.js';
import superRoutes from './routes/super.js';

export const LOGO_MAX_BYTES = 2 * 1024 * 1024;
export const LOGO_TYPES = ['image/png', 'image/jpeg', 'image/webp'];

const CSP = [
  "default-src 'self'",
  // tiles.openfreemap.org: the delivery map's free tiles (OpenStreetMap data, no key).
  "img-src 'self' data: blob: https://aurexis.cc https://tiles.openfreemap.org",
  "style-src 'self'",
  "font-src 'self'",
  // 'self': the customer's alarm stream (src/alarm.js).
  "media-src 'self'",
  "script-src 'self'",
  "connect-src 'self' https://tiles.openfreemap.org",
  "worker-src 'self'",
  // 'self': the demo page (/demo) shows the customer, cashier and owner pages in frames.
  "frame-ancestors 'self'",
  "base-uri 'none'",
  "form-action 'self'",
].join('; ');

export async function buildApp(config) {
  fs.mkdirSync(config.dataDir, { recursive: true });
  ensureSecrets(config);

  const app = Fastify({
    logger: { level: config.logLevel },
    trustProxy: config.trustProxy,
    bodyLimit: 32 * 1024,
    forceCloseConnections: true,
  });

  const { control, tenants } = openStorage(config, app.log);
  const bus = createBus();
  const screens = createScreens();
  const notifier = createNotifier({ tenants, config, log: app.log });
  const wallet = createWallet({ config, control, tenants, log: app.log });
  const googleWallet = createGoogleWallet({ config, control, tenants, log: app.log });
  const wallets = createWallets({ apple: wallet, google: googleWallet, control });
  const service = createService({ control, tenants, bus, notifier, screens, config, log: app.log, wallet: wallets });
  const packages = createPackages({ config });
  const alarms = createAlarms({ config, control, bus, log: app.log });
  const ownerAlerts = createOwnerAlerts({ control, tenants, screens, config, notifier, bus, log: app.log });
  const ctx = { config, control, tenants, bus, screens, notifier, service, packages, alarms, ownerAlerts, wallet, googleWallet, wallets };

  app.addContentTypeParser(LOGO_TYPES, { parseAs: 'buffer', bodyLimit: LOGO_MAX_BYTES }, (_req, body, done) => {
    done(null, body);
  });
  // The brand's own ring (src/ring.js): checked by its bytes, not by this type.
  app.addContentTypeParser(AUDIO_TYPES, { parseAs: 'buffer', bodyLimit: RING_FILE_MAX_BYTES + 1024 }, (_req, body, done) => {
    done(null, body);
  });

  app.addHook('onSend', async (_req, reply) => {
    reply.header('x-build', buildId());
    reply.header('x-content-type-options', 'nosniff');
    reply.header('referrer-policy', 'same-origin');
    reply.header('content-security-policy', CSP);
    // Location for our own pages only: the delivery map's «استخدم مكاني دلوقتي». Chrome and Edge
    // (Android, Windows) obey this header: with geolocation=() they refuse without even asking
    // (Safari ignores it, so iPhones asked). Camera and microphone stay off.
    reply.header('permissions-policy', 'camera=(), microphone=(), geolocation=(self)');
  });

  // A JSON body is an object: anything else ("x", 1, true, [], null) is turned away here, so no
  // route trips over it. The POS link reads whatever its system sends (routes/pos.js).
  app.addHook('preHandler', async (req) => {
    if (req.body === undefined || req.url.startsWith('/api/pos/')) return;
    if (!String(req.headers['content-type'] ?? '').startsWith('application/json')) return;
    const b = req.body;
    if (b === null || typeof b !== 'object' || Array.isArray(b)) throw new HttpError(400, 'الطلب ده مش مظبوط');
  });

  app.setErrorHandler((err, req, reply) => {
    if (err instanceof HttpError) {
      return reply.code(err.status).send({ error: err.message, ...err.extra });
    }
    const status = err.statusCode ?? 500;
    if (status === 413) return reply.code(413).send({ error: 'الملف أكبر من المسموح (٢ ميجا)' });
    if (status === 415) return reply.code(415).send({ error: 'نوع الملف ده مش مدعوم' });
    if (status < 500) return reply.code(status).send({ error: 'الطلب ده مش مظبوط' });
    req.log.error(err);
    return reply.code(500).send({ error: 'حصلت مشكلة في السيرفر. جرّب تاني' });
  });

  app.setNotFoundHandler((req, reply) => {
    reply.code(404).send({ error: 'مش موجود' });
  });

  // Cookie values are signed in-house with per-branch keys (cookies.js); this only parses/sets.
  await app.register(fastifyCookie);
  await app.register(fastifyStatic, {
    root: PUBLIC_DIR,
    prefix: '/',
    index: false,
    cacheControl: false,
    allowedPath: (pathname) => !pathname.endsWith('.html'),
    // @fastify/static v10 passes the Fastify reply here.
    setHeaders(reply, filePath) {
      const isFont = filePath.endsWith('.woff2');
      reply.header('cache-control', isFont ? 'public, max-age=31536000, immutable' : 'no-cache');
    },
  });

  await app.register(customerRoutes, ctx);
  await app.register(barRoutes, ctx);
  await app.register(adminRoutes, ctx);
  await app.register(superRoutes, ctx);
  await app.register(accountRoutes, ctx);
  await app.register(brandRoutes, ctx);
  await app.register(appRoutes, ctx);
  await app.register(demoRoutes, ctx);
  await app.register(posRoutes, ctx);
  await app.register(walletRoutes, ctx);
  await app.register(pageRoutes, ctx);

  const rotation = setInterval(() => service.rotateDue(), 1000);
  const jobs = setInterval(() => service.runJobs(), config.jobIntervalSeconds * 1000);
  // Stored plan_status is a dashboard cache; requests always recompute the plan.
  const plans = setInterval(() => {
    control.refreshPlanStatuses();
    control.purgeDeviceErrors(Date.now() - 30 * 86_400_000);
    topUpDemo({ tenants, config });
    ensureReview(ctx).catch((err) => app.log.error({ err }, 'review brand failed'));
    // The demo's visitor cafés: gone a day after last use.
    const purged = purgeSandboxes({ control, tenants });
    if (purged) app.log.info({ purged }, 'removed idle demo cafés');
  }, 3600_000);
  const rollups = setInterval(() => service.runRollups(), 300_000);
  const appAlerts = setInterval(() => {
    try {
      ownerAlerts.check();
    } catch (err) {
      app.log.error({ err }, 'owner alerts failed');
    }
  }, config.alertsIntervalSeconds * 1000);
  const alerts = setInterval(() => {
    mailScreenAlerts({ ...ctx, log: app.log }).catch((err) => app.log.error({ err }, 'screen alerts failed'));
  }, 300_000);
  const summaries = setInterval(() => {
    runWeeklySummaries({ config, control, tenants, screens, log: app.log }).catch((err) => app.log.error({ err }, 'weekly summary job failed'));
  }, 3600_000);
  // «بقالنا كتير ما شفناكش» on the loyalty cards (daytime only; see nudge.js).
  const nudges = setInterval(() => {
    if (!wallets) return;
    runNudges({ control, tenants, config, send: wallets.send, log: app.log })
      .catch((err) => app.log.error({ err }, 'loyalty card messages failed'));
  }, 1800_000);
  const stopBackups = scheduleBackups({ config, control, tenants, log: app.log });
  app.addHook('onReady', async () => {
    await ensureReview(ctx).catch((err) => app.log.error({ err }, 'review brand failed'));
    service.runJobs();
    control.refreshPlanStatuses();
  });
  app.addHook('onClose', async () => {
    clearInterval(rotation);
    clearInterval(jobs);
    clearInterval(plans);
    clearInterval(rollups);
    clearInterval(alerts);
    clearInterval(appAlerts);
    clearInterval(summaries);
    clearInterval(nudges);
    stopBackups();
    notifier.close();
    wallet?.close();
    alarms.stop();
    service.close();
    tenants.closeAll();
    control.close();
  });

  return app;
}
