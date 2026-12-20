// Apple Wallet loyalty card («كارت الولاء»): one pass per (branch, device), redrawn whenever its
// points change and pushed to the iPhones that hold it (Apple's PassKit web service, see
// routes/wallet.js). Off (null) until the Pass Type ID certificate is configured.

import crypto from 'node:crypto';
import fs from 'node:fs';
import http2 from 'node:http2';
import path from 'node:path';
import { brandTheme, hexToRgb } from '../../public/js/color.js';
import { deriveKey } from '../cookies.js';
import { loyaltyEnabled } from '../loyalty.js';
import { nudgeOf } from '../nudge.js';
import { PUBLIC_DIR } from '../paths.js';
import { buildPkpass, loadSigner } from './pkpass.js';

const APNS = 'https://api.push.apple.com'; // Wallet pushes always go to production
const DEFAULT_ACCENT = '#ff6a13';
const ICON = path.join(PUBLIC_DIR, 'img/brand/apple-touch-icon-180.png');

const rgb = (hex) => `rgb(${hexToRgb(hex).join(', ')})`;
export const newSerial = () => crypto.randomBytes(16).toString('base64url');

/** «20 ديسمبر»: when the card's message went out (it must change for Wallet to say it again). */
const dayOf = (ms, tz) => new Intl.DateTimeFormat('ar-EG', { timeZone: tz, day: 'numeric', month: 'long' }).format(ms);

/**
 * What the card says, from the branch and the device's points. Pure: tested on its own.
 * `nudge` (nudgeOf): near the branch the card shows on the lock screen with its line; after
 * `nudgedAt` the back carries the «بقالنا كتير» message, and Wallet says it as a notification.
 */
export function passJson({ shop, card, serial, authToken, passTypeId, teamId, webServiceURL, nudge = null, nudgedAt = null, tz = 'Africa/Cairo' }) {
  const theme = brandTheme(shop.accent_color || DEFAULT_ACCENT);
  const every = shop.loyalty_every;
  const per = shop.loyalty_product ? `${every} ${shop.loyalty_product}` : `${every} طلبات`;
  const news = nudge && nudgedAt
    ? [{ key: 'news', label: `رسالة من ${shop.name}`, value: `${nudge.miss}\n${dayOf(nudgedAt, tz)}`, changeMessage: nudge.miss }]
    : [];
  return {
    formatVersion: 1,
    passTypeIdentifier: passTypeId,
    teamIdentifier: teamId,
    serialNumber: serial,
    organizationName: shop.name,
    description: `كارت الولاء: ${shop.name}`,
    logoText: shop.name,
    backgroundColor: rgb(theme['--bg']),
    foregroundColor: rgb(theme['--text']),
    labelColor: rgb(theme['--accent']),
    sharingProhibited: true,
    ...(nudge?.place ? { locations: [{ latitude: nudge.place.lat, longitude: nudge.place.lng, relevantText: nudge.near }] } : {}),
    webServiceURL,
    authenticationToken: authToken,
    storeCard: {
      primaryFields: [{ key: 'points', label: 'نقطك', value: `${card.stamps} من ${every}`, changeMessage: 'نقطك بقت %@' }],
      secondaryFields: [{ key: 'reward', label: `الهدية كل ${per}`, value: shop.loyalty_reward_text || 'هدية' }],
      auxiliaryFields: [{ key: 'rewards', label: 'هدايا مستنياك', value: card.rewards, changeMessage: 'عندك %@ هدية مستنياك في الكاشير' }],
      backFields: [
        ...news,
        { key: 'how', label: 'إزاي بتجمع', value: `كل طلب بتستلمه من ${shop.name} بنقطة. لما تكمّل ${every}، الهدية بتظهر على طلبك الجاي وبتاخدها من الكاشير.` },
        { key: 'update', label: 'الكارت', value: 'بيتحدّث لوحده مع كل نقطة. مش محتاج تعمل حاجة.' },
      ],
    },
  };
}

export function createWallet({ config, control, tenants, log }) {
  const w = config.apple.wallet ?? {};
  if (!w.passTypeId || !w.certPath || !w.keyPath || !w.wwdrPath || !config.apple.teamId) return null;
  let signer;
  try {
    signer = loadSigner({
      certPem: fs.readFileSync(w.certPath, 'utf8'),
      keyPem: fs.readFileSync(w.keyPath, 'utf8'),
      keyPassword: w.keyPassword,
      wwdrPem: fs.readFileSync(w.wwdrPath, 'utf8'),
    });
  } catch (err) {
    log.warn({ err: err.message }, 'Wallet certificate could not be loaded; Apple Wallet cards are off');
    return null;
  }
  const certPem = fs.readFileSync(w.certPath, 'utf8');
  const keyPem = fs.readFileSync(w.keyPath, 'utf8');
  const tokenKey = deriveKey(config.cookieSecret, 'wallet-pass');
  const authTokenOf = (serial) => crypto.createHmac('sha256', tokenKey).update(serial).digest('base64url');
  const icon = fs.readFileSync(ICON);

  function isAuthorized(serial, header) {
    const m = /^ApplePass (\S+)$/.exec(String(header ?? ''));
    if (!m) return false;
    const want = Buffer.from(authTokenOf(serial));
    const got = Buffer.from(m[1]);
    return got.length === want.length && crypto.timingSafeEqual(got, want);
  }

  /** The .pkpass bytes of a card, or null when its branch or loyalty is gone. */
  function render(pass) {
    const ctx = tenants.get(pass.branch_id);
    const shop = ctx?.store.getShop();
    if (!shop || !loyaltyEnabled(shop)) return null;
    const files = {
      'pass.json': Buffer.from(JSON.stringify(passJson({
        shop,
        card: ctx.store.loyaltyCard(pass.device_hash),
        serial: pass.serial,
        authToken: authTokenOf(pass.serial),
        passTypeId: w.passTypeId,
        teamId: config.apple.teamId,
        webServiceURL: `${config.publicUrl}/wallet`,
        nudge: nudgeOf(shop),
        nudgedAt: pass.nudged_at ?? null,
        tz: config.tz,
      }))),
      'icon.png': icon,
      'icon@2x.png': icon,
    };
    if (shop.logo && /\.png$/i.test(shop.logo)) {
      try {
        files['logo.png'] = fs.readFileSync(path.join(ctx.mediaDir, shop.logo));
        files['logo@2x.png'] = files['logo.png'];
      } catch {
        /* no logo file: the name stands alone */
      }
    }
    return buildPkpass(files, signer);
  }

  let session = null;
  function connection() {
    if (session && !session.closed && !session.destroyed) return session;
    session = http2.connect(APNS, { cert: certPem, key: keyPem, passphrase: w.keyPassword || undefined });
    session.on('error', (err) => {
      log.warn({ err: err.message }, 'Wallet push session error');
      session = null;
    });
    session.on('goaway', () => {
      session = null;
    });
    session.unref();
    return session;
  }

  function push(token) {
    return new Promise((resolve) => {
      let req;
      try {
        req = connection().request({ ':method': 'POST', ':path': `/3/device/${token}`, 'apns-topic': w.passTypeId, 'content-type': 'application/json' });
      } catch (err) {
        resolve({ status: 0, reason: err.message });
        return;
      }
      let status = 0;
      req.setTimeout(10_000, () => req.close(http2.constants.NGHTTP2_CANCEL));
      req.on('response', (h) => {
        status = h[':status'];
      });
      req.on('data', () => {});
      req.on('end', () => resolve({ status }));
      req.on('error', (err) => resolve({ status: 0, reason: err.message }));
      req.end('{}');
    });
  }

  /** Tells every iPhone holding the card to fetch it again. */
  async function pushSerial(serial) {
    for (const token of control.walletTokensOfSerial(serial)) {
      const res = await push(token);
      if (res.status === 410) control.dropWalletToken(token);
      else if (res.status !== 200) log.warn({ status: res.status, reason: res.reason }, 'Wallet push failed');
    }
  }

  /** A device's points changed at a branch: its card (if it has one) updates on every iPhone. */
  async function cardChanged(branchId, deviceHash) {
    const serial = control.touchWalletPass(branchId, deviceHash);
    if (serial) await pushSerial(serial);
  }

  return {
    passTypeId: w.passTypeId,
    isAuthorized,
    /** This device's card at this branch (made on first ask). */
    cardFor(branchId, deviceHash) {
      const pass = control.ensureWalletPass(branchId, deviceHash, newSerial());
      return { pass, data: render(pass) };
    },
    render,
    cardChanged: (branchId, deviceHash) => cardChanged(branchId, deviceHash).catch((err) => log.warn({ err: err.message }, 'Wallet update failed')),
    /** The card was already redrawn (touched): its iPhones fetch it again. */
    pushSerial: (serial) => pushSerial(serial).catch((err) => log.warn({ err: err.message }, 'Wallet update failed')),
    close() {
      session?.close();
    },
  };
}
