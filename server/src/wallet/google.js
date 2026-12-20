// Google Wallet loyalty card («كارت الولاء» on Android): the same card as Apple Wallet's, kept
// by Google (developers.google.com/wallet/retail/loyalty-cards). Off (null) until the issuer
// id and its service account key are configured (GOOGLE_WALLET_ISSUER_ID, GOOGLE_WALLET_KEY_PATH).
// - One class per branch: its name, colour, logo, and its place (Google's «Nearby» alert).
// - One object per (branch, device), the same serial as the Apple card; the customer's page
//   opens Google's «Save» link, and later changes go to Google, which updates the phone.
// - «بقالنا كتير»: a message on the card, with a notification.

import crypto from 'node:crypto';
import fs from 'node:fs';
import { brandTheme } from '../../public/js/color.js';
import { loyaltyEnabled } from '../loyalty.js';
import { nudgeOf } from '../nudge.js';
import { logoUrl } from '../views.js';

const API = 'https://walletobjects.googleapis.com/walletobjects/v1';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const SCOPE = 'https://www.googleapis.com/auth/wallet_object.issuer';
const SAVE_URL = 'https://pay.google.com/gp/v/save/';
const DEFAULT_ACCENT = '#ff6a13';

const b64url = (v) => Buffer.from(typeof v === 'string' ? v : JSON.stringify(v)).toString('base64url');

/** An RS256 JWT signed with the service account's key. */
export function signJwt(claims, privateKey) {
  const head = b64url({ alg: 'RS256', typ: 'JWT' });
  const body = b64url(claims);
  const sig = crypto.sign('RSA-SHA256', Buffer.from(`${head}.${body}`), privateKey).toString('base64url');
  return `${head}.${body}.${sig}`;
}

/** Google's ids: issuer id, a dot, then letters, digits, '.', '_' or '-'. */
const idPart = (s) => String(s).replace(/[^A-Za-z0-9._-]/g, '_');
export const classIdOf = (issuerId, branchId) => `${issuerId}.branch_${idPart(branchId)}`;
export const objectIdOf = (issuerId, serial) => `${issuerId}.card_${idPart(serial)}`;

/** The branch's class. Pure: tested on its own. */
export function classJson({ issuerId, branchId, shop, publicUrl }) {
  const theme = brandTheme(shop.accent_color || DEFAULT_ACCENT);
  const logo = logoUrl(shop);
  const nudge = nudgeOf(shop);
  return {
    id: classIdOf(issuerId, branchId),
    issuerName: shop.name,
    programName: `كارت الولاء: ${shop.name}`,
    programLogo: { sourceUri: { uri: `${publicUrl}${logo ?? '/img/brand/apple-touch-icon-180.png'}` } },
    hexBackgroundColor: theme['--bg'],
    reviewStatus: 'UNDER_REVIEW',
    multipleDevicesAndHoldersAllowedStatus: 'ONE_USER_ALL_DEVICES',
    // Google's «Nearby» alert on the phone (the customer allows Google Wallet the location).
    merchantLocations: nudge?.place ? [{ latitude: nudge.place.lat, longitude: nudge.place.lng }] : [],
  };
}

/** One customer's card. Pure: tested on its own. */
export function objectJson({ issuerId, branchId, serial, shop, card }) {
  const every = shop.loyalty_every;
  const per = shop.loyalty_product ? `${every} ${shop.loyalty_product}` : `${every} طلبات`;
  return {
    id: objectIdOf(issuerId, serial),
    classId: classIdOf(issuerId, branchId),
    state: 'ACTIVE',
    loyaltyPoints: { label: 'نقطك', balance: { string: `${card.stamps} من ${every}` } },
    secondaryLoyaltyPoints: { label: 'هدايا مستنياك', balance: { int: card.rewards } },
    textModulesData: [
      { id: 'reward', header: `الهدية كل ${per}`, body: shop.loyalty_reward_text || 'هدية' },
      { id: 'how', header: 'إزاي بتجمع', body: `كل طلب بتستلمه من ${shop.name} بنقطة. لما تكمّل ${every}، الهدية بتظهر على طلبك الجاي وبتاخدها من الكاشير.` },
    ],
  };
}

export function createGoogleWallet({ config, control, tenants, log, fetchImpl = fetch }) {
  const g = config.google?.wallet ?? {};
  if (!g.issuerId || !g.keyPath) return null;
  let account;
  try {
    account = JSON.parse(fs.readFileSync(g.keyPath, 'utf8'));
    if (!account.client_email || !account.private_key) throw new Error('not a service account key');
  } catch (err) {
    log.warn({ err: err.message }, 'Google Wallet key could not be loaded; Google Wallet cards are off');
    return null;
  }
  const issuerId = g.issuerId;

  let token = null;
  async function accessToken() {
    if (token && token.until > Date.now() + 60_000) return token.value;
    const now = Math.floor(Date.now() / 1000);
    const assertion = signJwt({ iss: account.client_email, scope: SCOPE, aud: TOKEN_URL, iat: now, exp: now + 3600 }, account.private_key);
    const res = await fetchImpl(TOKEN_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion }).toString(),
    });
    if (!res.ok) throw new Error(`Google token ${res.status}`);
    const data = await res.json();
    token = { value: data.access_token, until: Date.now() + (Number(data.expires_in) || 3600) * 1000 };
    return token.value;
  }

  async function call(method, path, body) {
    const res = await fetchImpl(`${API}${path}`, {
      method,
      headers: { authorization: `Bearer ${await accessToken()}`, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return res;
  }

  const shopOf = (branchId) => {
    const ctx = tenants.get(branchId);
    const shop = ctx?.store.getShop();
    return shop && loyaltyEnabled(shop) ? { ctx, shop } : null;
  };

  // The class as last sent, per branch: sent again only when it changed.
  const sentClass = new Map();
  async function ensureClass(branchId, shop) {
    const body = classJson({ issuerId, branchId, shop, publicUrl: config.publicUrl });
    const key = JSON.stringify(body);
    if (sentClass.get(branchId) === key) return;
    let res = await call('PUT', `/loyaltyClass/${encodeURIComponent(body.id)}`, body);
    if (res.status === 404) res = await call('POST', '/loyaltyClass', body);
    if (!res.ok) throw new Error(`Google class ${res.status}`);
    sentClass.set(branchId, key);
  }

  /** Google's «Save» link for this device's card at this branch, or null. */
  async function saveUrl(branchId, deviceHash, newSerial) {
    const found = shopOf(branchId);
    if (!found) return null;
    await ensureClass(branchId, found.shop);
    const pass = control.ensureWalletPass(branchId, deviceHash, newSerial());
    control.markGoogleWallet(pass.serial);
    const object = objectJson({ issuerId, branchId, serial: pass.serial, shop: found.shop, card: found.ctx.store.loyaltyCard(deviceHash) });
    const jwt = signJwt({
      iss: account.client_email,
      aud: 'google',
      typ: 'savetowallet',
      iat: Math.floor(Date.now() / 1000),
      origins: [config.publicUrl],
      payload: { loyaltyObjects: [object] },
    }, account.private_key);
    return `${SAVE_URL}${jwt}`;
  }

  /** The card's points changed: Google updates the phone. 404 = the customer never saved it. */
  async function updateCard(branchId, pass) {
    const found = shopOf(branchId);
    if (!found || !pass?.google_at) return;
    const object = objectJson({ issuerId, branchId, serial: pass.serial, shop: found.shop, card: found.ctx.store.loyaltyCard(pass.device_hash) });
    const res = await call('PUT', `/loyaltyObject/${encodeURIComponent(object.id)}`, object);
    if (!res.ok && res.status !== 404) throw new Error(`Google card ${res.status}`);
  }

  /** «بقالنا كتير ما شفناكش»: a message on the card, with a notification. */
  async function message(branchId, pass, text) {
    const found = shopOf(branchId);
    if (!found || !pass?.google_at) return;
    const id = objectIdOf(issuerId, pass.serial);
    const res = await call('POST', `/loyaltyObject/${encodeURIComponent(id)}/addMessage`, {
      message: { id: `miss_${Date.now()}`, header: found.shop.name, body: text, messageType: 'TEXT_AND_NOTIFY' },
    });
    if (!res.ok && res.status !== 404) throw new Error(`Google message ${res.status}`);
  }

  const quiet = (what) => (err) => log.warn({ err: err.message }, `Google Wallet ${what} failed`);
  return {
    saveUrl,
    updateCard: (branchId, pass) => updateCard(branchId, pass).catch(quiet('update')),
    message,
    /** The branch's name, place or words changed: its class goes to Google again. */
    branchChanged: (branchId) => {
      const found = shopOf(branchId);
      if (found) ensureClass(branchId, found.shop).catch(quiet('class'));
    },
  };
}
