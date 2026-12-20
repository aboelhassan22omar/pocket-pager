// «فكّر العميل بيك»: the loyalty card near the branch («انت قريب») and after two weeks away
// («بقالنا كتير»), on Apple Wallet and Google Wallet.

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { after, before, describe, test } from 'node:test';
import { hashPin } from '../src/auth.js';
import { openControl } from '../src/control.js';
import { MISS_TEXT, NEAR_TEXT, nudgeOf, runNudges } from '../src/nudge.js';
import { createTenants } from '../src/tenants.js';
import { passJson } from '../src/wallet/index.js';
import { classJson, createGoogleWallet, objectJson, signJwt } from '../src/wallet/google.js';
import { client, startServer, testIdentity } from './helpers.js';

const SUPER_PASSWORD = 'super-secret-pass';
const PASS_TYPE = 'pass.cc.aurexis.pager.test';
const ZAMALEK = { lat: 30.0609, lng: 31.2192 };
const DAY = 24 * 3600 * 1000;
// 13:00 in Cairo: inside the daytime window.
const NOON = Date.parse('2026-12-20T11:00:00Z');

const SHOP = {
  name: 'كافيه بوكيت', accent_color: '#ff6a13', loyalty_every: 5, loyalty_reward_text: 'مشروب ببلاش', loyalty_product: null,
  ff_loyalty: 1, nudge: 1, near_text: null, miss_text: null, miss_days: 14, lat: ZAMALEK.lat, lng: ZAMALEK.lng,
};
const jwtPart = (jwt, i) => JSON.parse(Buffer.from(jwt.split('.')[i], 'base64url').toString());

function unzip(buf) {
  const files = {};
  let at = 0;
  while (buf.readUInt32LE(at) === 0x04034b50) {
    const size = buf.readUInt32LE(at + 18);
    const nameLen = buf.readUInt16LE(at + 26);
    const name = buf.subarray(at + 30, at + 30 + nameLen).toString('utf8');
    const start = at + 30 + nameLen + buf.readUInt16LE(at + 28);
    files[name] = zlib.inflateRawSync(buf.subarray(start, start + size));
    at = start + size;
  }
  return files;
}

describe('what the card carries', () => {
  const base = { card: { stamps: 1, rewards: 0 }, serial: 's1', authToken: 't', passTypeId: PASS_TYPE, teamId: 'T', webServiceURL: 'u' };

  test('off, or no stamp card: nothing', () => {
    assert.equal(nudgeOf({ ...SHOP, nudge: 0 }), null);
    assert.equal(nudgeOf({ ...SHOP, ff_loyalty: 0 }), null);
    assert.deepEqual(nudgeOf(SHOP), { near: NEAR_TEXT, miss: MISS_TEXT, days: 14, place: ZAMALEK });
    assert.equal(nudgeOf({ ...SHOP, lat: null, lng: null }).place, null, 'no place: no «انت قريب»');
  });

  test('Apple: the branch\'s place with its lock-screen line; the away message once sent, said as a notification', () => {
    const plain = passJson({ ...base, shop: SHOP });
    assert.equal(plain.locations, undefined, 'no nudge given: no place');
    assert.ok(!plain.storeCard.backFields.some((f) => f.key === 'news'));

    const near = passJson({ ...base, shop: { ...SHOP, near_text: 'عدّي علينا' }, nudge: nudgeOf({ ...SHOP, near_text: 'عدّي علينا' }) });
    assert.deepEqual(near.locations, [{ latitude: ZAMALEK.lat, longitude: ZAMALEK.lng, relevantText: 'عدّي علينا' }]);
    assert.ok(!near.storeCard.backFields.some((f) => f.key === 'news'), 'nothing sent yet');

    const at = (ms) => passJson({ ...base, shop: SHOP, nudge: nudgeOf(SHOP), nudgedAt: ms }).storeCard.backFields.find((f) => f.key === 'news');
    const first = at(NOON);
    assert.equal(first.changeMessage, MISS_TEXT, 'Wallet says the owner\'s words');
    assert.ok(first.value.startsWith(MISS_TEXT));
    assert.notEqual(at(NOON + 14 * DAY).value, first.value, 'a later one changes the field, so Wallet says it again');
  });

  test('Google: the class carries the place (Google\'s «Nearby»); the card its points', () => {
    const cls = classJson({ issuerId: '338', branchId: 'cafe-a', shop: SHOP, publicUrl: 'https://p.test' });
    assert.equal(cls.id, '338.branch_cafe-a');
    assert.deepEqual(cls.merchantLocations, [{ latitude: ZAMALEK.lat, longitude: ZAMALEK.lng }]);
    assert.equal(cls.programLogo.sourceUri.uri, 'https://p.test/img/brand/apple-touch-icon-180.png');
    assert.match(cls.hexBackgroundColor, /^#[0-9a-f]{6}$/i);
    assert.deepEqual(classJson({ issuerId: '338', branchId: 'cafe-a', shop: { ...SHOP, nudge: 0 }, publicUrl: '' }).merchantLocations, []);
    const obj = objectJson({ issuerId: '338', branchId: 'cafe-a', serial: 'ab-c_d', shop: SHOP, card: { stamps: 3, rewards: 1 } });
    assert.equal(obj.id, '338.card_ab-c_d');
    assert.equal(obj.classId, cls.id);
    assert.equal(obj.loyaltyPoints.balance.string, '3 من 5');
    assert.equal(obj.secondaryLoyaltyPoints.balance.int, 1);
  });

  test('Google\'s JWT is RS256, signed with the service account key', () => {
    const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    const jwt = signJwt({ a: 1 }, privateKey.export({ type: 'pkcs8', format: 'pem' }));
    const [h, b, s] = jwt.split('.');
    assert.deepEqual(jwtPart(jwt, 0), { alg: 'RS256', typ: 'JWT' });
    assert.ok(crypto.verify('RSA-SHA256', Buffer.from(`${h}.${b}`), publicKey, Buffer.from(s, 'base64url')));
  });
});

describe('Google Wallet, against a stand-in for Google', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gwallet-'));
  const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const keyPath = path.join(dir, 'key.json');
  fs.writeFileSync(keyPath, JSON.stringify({ client_email: 'wallet@p.iam.gserviceaccount.com', private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }) }));
  after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const pass = { serial: 'ser1', branch_id: 'cafe-a', device_hash: 'h1', google_at: null };
  const control = {
    ensureWalletPass: () => pass,
    markGoogleWallet: () => {
      pass.google_at = 1;
    },
  };
  const tenants = { get: () => ({ store: { getShop: () => SHOP, loyaltyCard: () => ({ stamps: 2, rewards: 0 }) } }) };
  const calls = [];
  let classExists = false;
  const fetchImpl = async (url, init) => {
    calls.push({ url, method: init.method, body: init.body ? (init.method === 'POST' && url.includes('oauth2') ? init.body : JSON.parse(init.body)) : null });
    const json = (status, data = {}) => ({ ok: status < 300, status, json: async () => data });
    if (url.includes('oauth2')) return json(200, { access_token: 'tok', expires_in: 3600 });
    if (url.includes('/loyaltyClass/') && init.method === 'PUT') return json(classExists ? 200 : 404);
    if (url.endsWith('/loyaltyClass')) {
      classExists = true;
      return json(200);
    }
    return json(200);
  };
  const google = createGoogleWallet({
    config: { publicUrl: 'https://p.test', google: { wallet: { issuerId: '338', keyPath } } },
    control, tenants, log: { warn: () => {} }, fetchImpl,
  });

  test('off without an issuer or key', () => {
    assert.equal(createGoogleWallet({ config: { google: { wallet: {} } }, control, tenants, log: { warn: () => {} } }), null);
  });

  test('the Save link: the class goes to Google first (made when missing), the card rides in the signed link', async () => {
    const url = await google.saveUrl('cafe-a', 'h1', () => 'ser1');
    assert.ok(url.startsWith('https://pay.google.com/gp/v/save/'));
    const claims = jwtPart(url.slice('https://pay.google.com/gp/v/save/'.length), 1);
    assert.equal(claims.aud, 'google');
    assert.equal(claims.typ, 'savetowallet');
    assert.deepEqual(claims.origins, ['https://p.test']);
    assert.equal(claims.payload.loyaltyObjects[0].id, '338.card_ser1');
    assert.equal(claims.payload.loyaltyObjects[0].loyaltyPoints.balance.string, '2 من 5');
    assert.deepEqual(calls.filter((c) => !c.url.includes('oauth2')).map((c) => c.method), ['PUT', 'POST'], 'update failed (404): inserted');
    assert.equal(pass.google_at, 1, 'remembered: its updates go to Google');
    calls.length = 0;
    await google.saveUrl('cafe-a', 'h1', () => 'ser1');
    assert.equal(calls.length, 0, 'the class did not change: not sent again');
  });

  test('a point updates the card at Google; «بقالنا كتير» is a message with a notification', async () => {
    await google.updateCard('cafe-a', pass);
    const put = calls.at(-1);
    assert.equal(put.method, 'PUT');
    assert.match(put.url, /\/loyaltyObject\/338\.card_ser1$/);
    await google.message('cafe-a', pass, MISS_TEXT);
    const msg = calls.at(-1);
    assert.match(msg.url, /\/loyaltyObject\/338\.card_ser1\/addMessage$/);
    assert.equal(msg.body.message.messageType, 'TEXT_AND_NOTIFY');
    assert.equal(msg.body.message.body, MISS_TEXT);
    assert.equal(msg.body.message.header, SHOP.name);
  });
});

describe('the card reaches out, end to end (Apple Wallet)', () => {
  const BRAND = 'nudgecafe';
  const BR = 'nudgecafe-a';
  let server;
  let owner;
  let phone;
  let staff;
  let k;
  const certs = fs.mkdtempSync(path.join(os.tmpdir(), 'nudge-certs-'));

  before(async () => {
    const id = testIdentity(PASS_TYPE);
    for (const [name, pem] of [['pass.pem', id.certPem], ['pass.key', id.keyPem], ['wwdr.pem', id.wwdrPem]]) fs.writeFileSync(path.join(certs, name), pem);
    server = await startServer({
      SUPER_PASSWORD_HASH: await hashPin(SUPER_PASSWORD),
      CLAIM_RATE_PER_MIN: '1000',
      APPLE_TEAM_ID: 'TEAMTEST01',
      WALLET_PASS_TYPE_ID: PASS_TYPE,
      WALLET_CERT_PATH: path.join(certs, 'pass.pem'),
      WALLET_KEY_PATH: path.join(certs, 'pass.key'),
      WALLET_WWDR_PATH: path.join(certs, 'wwdr.pem'),
    });
    const su = client(server.url);
    await su.post('/api/super/login', { password: SUPER_PASSWORD });
    await su.post('/api/super/brands', { id: BRAND, name: BRAND });
    await su.post(`/api/super/brands/${BRAND}/branches`, { id: BR, name: 'Nudge A', pin: '1234' });
    await su.post(`/api/super/brands/${BRAND}/owners`, { username: 'nudge.owner', password: 'nudge-owner-pass' });
    // Paid for the year: the branch still works months from now (the job skips stopped ones).
    const day = (ms) => new Date(ms).toISOString().slice(0, 10);
    await su.post(`/api/super/branches/${BR}/payments`, { amountEgp: 100, periodStart: day(Date.now()), periodEnd: day(Date.now() + 365 * DAY) });
    owner = client(server.url);
    await owner.post('/api/brand/login', { username: 'nudge.owner', password: 'nudge-owner-pass' });
    staff = client(server.url);
    await staff.post('/api/bar/login', { shopId: BR, pin: '1234' });
    await staff.post(`/api/bar/${BR}/settings`, { qrMode: 'static' });
    k = new URL((await staff.get(`/api/bar/${BR}/state`)).data.qr.staticUrl).searchParams.get('k');
    phone = client(server.url);
  });
  after(async () => {
    await server?.stop();
    fs.rmSync(certs, { recursive: true, force: true });
  });

  const settings = (body) => owner.post(`/api/brand/${BRAND}/branches/${BR}/settings`, body);
  const branch = async () => (await owner.get(`/api/brand/${BRAND}/overview`)).data.branches.find((b) => b.id === BR);
  const passOf = async (c = phone) => {
    const res = await fetch(`${server.url}/api/b/${BR}/wallet.pkpass`, { headers: { cookie: [...c.jar].map(([n, v]) => `${n}=${v}`).join('; ') } });
    return JSON.parse(unzip(Buffer.from(await res.arrayBuffer()))['pass.json']);
  };

  test('the owner\'s words, checked; it needs the stamp card on', async () => {
    assert.equal((await settings({ nudge: true })).status, 400, 'no stamp card yet');
    assert.equal((await settings({ loyaltyEvery: 2, loyaltyRewardText: 'قهوة ببلاش', features: { loyalty: true } })).status, 200);
    assert.equal((await settings({ nearText: 'x'.repeat(61) })).status, 400);
    assert.equal((await settings({ missDays: 3 })).status, 400);
    assert.equal((await settings({ nudge: true, nearText: 'عدّي علينا', missText: '', missDays: 14, location: ZAMALEK })).status, 200);
    const b = await branch();
    assert.equal(b.nudge, true);
    assert.equal(b.nearText, 'عدّي علينا');
    assert.equal(b.missText, '', 'empty: the default words');
    assert.equal(b.missDays, 14);
  });

  test('the customer\'s card: the branch\'s place with its line; their own switch, off until they say yes', async () => {
    assert.equal((await phone.post(`/api/b/${BR}/loyalty/offers`, { on: true })).status, 404, 'no number taken here yet');
    await phone.post(`/api/b/${BR}/claim`, { k });
    let card = (await phone.get(`/api/b/${BR}/loyalty`)).data;
    assert.deepEqual(card.offers, { on: false });
    assert.equal(card.google, false, 'Google Wallet not configured');
    const pass = await passOf();
    assert.deepEqual(pass.locations, [{ latitude: ZAMALEK.lat, longitude: ZAMALEK.lng, relevantText: 'عدّي علينا' }]);
    assert.deepEqual((await phone.post(`/api/b/${BR}/loyalty/offers`, { on: true })).data, { on: true });
    card = (await phone.get(`/api/b/${BR}/loyalty`)).data;
    assert.deepEqual(card.offers, { on: true });
  });

  test('two weeks away: the card gets «بقالنا كتير» once, then again only after two more weeks', async () => {
    const pass = await passOf();
    const auth = { authorization: `ApplePass ${pass.authenticationToken}`, 'content-type': 'application/json' };
    const reg = await fetch(`${server.url}/wallet/v1/devices/dev1/registrations/${PASS_TYPE}/${pass.serialNumber}`, { method: 'POST', headers: auth, body: JSON.stringify({ pushToken: 'b'.repeat(64) }) });
    assert.equal(reg.status, 201);

    // The job, run on the server's own databases (the server keeps running alongside).
    const control = openControl(path.join(server.dataDir, 'control.db'));
    const tenants = createTenants({ dataDir: server.dataDir, control, config: { tz: 'Africa/Cairo' } });
    const sent = [];
    const send = async (branchId, p, text) => sent.push({ branchId, serial: p.serial, text });
    const run = (now) => runNudges({ control, tenants, config: { tz: 'Africa/Cairo' }, send, now });
    try {
      const now = Date.now();
      assert.equal(await run(now), 0, 'came today: nothing');
      const later = now + 15 * DAY;
      const night = Date.parse(new Date(later).toISOString().slice(0, 10) + 'T21:30:00Z'); // 23:30 Cairo
      assert.equal(await run(night), 0, 'never at night');
      const day = Date.parse(new Date(later).toISOString().slice(0, 10) + 'T10:00:00Z'); // 12:00 Cairo
      assert.equal(await run(day), 1);
      assert.deepEqual(sent, [{ branchId: BR, serial: pass.serialNumber, text: MISS_TEXT }]);
      assert.equal(await run(day + 3600_000), 0, 'not twice');
      assert.equal(await run(day + 15 * DAY), 1, 'still away two weeks later: again');
    } finally {
      tenants.closeAll();
      control.close();
    }

    // Wallet fetches the card: the message is on it, as Wallet's notification.
    const fresh = await fetch(`${server.url}/wallet/v1/passes/${PASS_TYPE}/${pass.serialNumber}`, { headers: auth });
    const news = JSON.parse(unzip(Buffer.from(await fresh.arrayBuffer()))['pass.json']).storeCard.backFields.find((f) => f.key === 'news');
    assert.equal(news.changeMessage, MISS_TEXT);
  });

  test('said no: no message', async () => {
    assert.deepEqual((await phone.post(`/api/b/${BR}/loyalty/offers`, { on: false })).data, { on: false });
    const control = openControl(path.join(server.dataDir, 'control.db'));
    const tenants = createTenants({ dataDir: server.dataDir, control, config: { tz: 'Africa/Cairo' } });
    try {
      const day = Date.parse(new Date(Date.now() + 60 * DAY).toISOString().slice(0, 10) + 'T10:00:00Z');
      assert.equal(await runNudges({ control, tenants, config: { tz: 'Africa/Cairo' }, send: async () => assert.fail('sent'), now: day }), 0);
    } finally {
      tenants.closeAll();
      control.close();
    }
  });
});
