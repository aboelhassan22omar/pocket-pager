import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { after, before, describe, test } from 'node:test';
import forge from 'node-forge';
import { hashPin } from '../src/auth.js';
import { buildPkpass, loadSigner, zip } from '../src/wallet/pkpass.js';
import { passJson } from '../src/wallet/index.js';
import { client, startServer } from './helpers.js';

const SUPER_PASSWORD = 'super-secret-pass';
const PASS_TYPE = 'pass.cc.aurexis.pager.test';

// A stand-in for Apple's WWDR intermediate and a Pass Type ID certificate it signed.
function testIdentity() {
  const make = (cn, issuer, issuerKey, keys) => {
    const cert = forge.pki.createCertificate();
    cert.publicKey = keys.publicKey;
    cert.serialNumber = crypto.randomBytes(8).toString('hex');
    cert.validity.notBefore = new Date(Date.now() - 86_400_000);
    cert.validity.notAfter = new Date(Date.now() + 86_400_000);
    cert.setSubject([{ name: 'commonName', value: cn }]);
    cert.setIssuer(issuer ?? [{ name: 'commonName', value: cn }]);
    cert.sign(issuerKey ?? keys.privateKey, forge.md.sha256.create());
    return cert;
  };
  const caKeys = forge.pki.rsa.generateKeyPair(2048);
  const ca = make('Test WWDR', null, null, caKeys);
  const passKeys = forge.pki.rsa.generateKeyPair(2048);
  const pass = make(`Pass Type ID: ${PASS_TYPE}`, ca.subject.attributes, caKeys.privateKey, passKeys);
  return {
    certPem: forge.pki.certificateToPem(pass),
    keyPem: forge.pki.privateKeyToPem(passKeys.privateKey),
    wwdrPem: forge.pki.certificateToPem(ca),
  };
}

/** Reads back our own zip: { name: Buffer }. */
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

const SHOP = { name: 'كافيه بوكيت', accent_color: '#ff6a13', loyalty_every: 5, loyalty_reward_text: 'مشروب ببلاش', loyalty_product: null };

describe('Apple Wallet card file', () => {
  const id = testIdentity();

  test('zip round-trips, with its CRCs', () => {
    const files = unzip(zip({ 'a.txt': Buffer.from('hello'), 'b/ج.json': Buffer.from('{"x":1}') }));
    assert.equal(files['a.txt'].toString(), 'hello');
    assert.equal(files['b/ج.json'].toString(), '{"x":1}');
  });

  test('the card says the points, the gift and how many gifts wait, in the café colours', () => {
    const json = passJson({ shop: SHOP, card: { stamps: 3, rewards: 1 }, serial: 's1', authToken: 't'.repeat(43), passTypeId: PASS_TYPE, teamId: 'TEAM', webServiceURL: 'https://x/wallet' });
    assert.equal(json.storeCard.primaryFields[0].value, '3 من 5');
    assert.equal(json.storeCard.secondaryFields[0].value, 'مشروب ببلاش');
    assert.equal(json.storeCard.auxiliaryFields[0].value, 1);
    assert.match(json.storeCard.primaryFields[0].changeMessage, /%@/, 'the iPhone tells the customer when a point lands');
    assert.match(json.backgroundColor, /^rgb\(\d+, \d+, \d+\)$/);
    assert.equal(json.serialNumber, 's1');
    assert.equal(json.sharingProhibited, true);
    const per = passJson({ shop: { ...SHOP, loyalty_product: 'لاتيه' }, card: { stamps: 0, rewards: 0 }, serial: 's', authToken: 'x', passTypeId: 'p', teamId: 't', webServiceURL: 'u' });
    assert.match(per.storeCard.secondaryFields[0].label, /5 لاتيه/);
  });

  test('a signed pass: every file in the manifest, and a PKCS #7 signature with both certificates', () => {
    const signer = loadSigner(id);
    const pass = buildPkpass({ 'pass.json': Buffer.from('{"a":1}'), 'icon.png': Buffer.from('png') }, signer);
    const files = unzip(pass);
    const manifest = JSON.parse(files['manifest.json']);
    for (const name of ['pass.json', 'icon.png']) {
      assert.equal(manifest[name], crypto.createHash('sha1').update(files[name]).digest('hex'));
    }
    const p7 = forge.pkcs7.messageFromAsn1(forge.asn1.fromDer(forge.util.createBuffer(files.signature.toString('binary'))));
    assert.equal(p7.certificates.length, 2);
    // The signed digest is the manifest's, and the signature opens with the pass certificate.
    const digest = crypto.createHash('sha256').update(files['manifest.json']).digest('binary');
    const attrs = p7.rawCapture.authenticatedAttributes;
    const md = attrs.find((a) => forge.asn1.derToOid(a.value[0].value) === forge.pki.oids.messageDigest);
    assert.equal(md.value[1].value[0].value, digest);
    const set = forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.SET, true, attrs);
    const signed = forge.md.sha256.create().update(forge.asn1.toDer(set).getBytes());
    assert.ok(forge.pki.certificateFromPem(id.certPem).publicKey.verify(signed.digest().getBytes(), p7.rawCapture.signature));
  });
});

describe('Apple Wallet over HTTP', () => {
  const BRAND = 'walletcafe';
  const BR = 'walletcafe-a';
  let server;
  let staff;
  let phone;
  let k;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wallet-certs-'));

  before(async () => {
    const id = testIdentity();
    for (const [name, pem] of [['pass.pem', id.certPem], ['pass.key', id.keyPem], ['wwdr.pem', id.wwdrPem]]) fs.writeFileSync(path.join(dir, name), pem);
    server = await startServer({
      SUPER_PASSWORD_HASH: await hashPin(SUPER_PASSWORD),
      CLAIM_RATE_PER_MIN: '1000',
      APPLE_TEAM_ID: 'TEAMTEST01',
      WALLET_PASS_TYPE_ID: PASS_TYPE,
      WALLET_CERT_PATH: path.join(dir, 'pass.pem'),
      WALLET_KEY_PATH: path.join(dir, 'pass.key'),
      WALLET_WWDR_PATH: path.join(dir, 'wwdr.pem'),
    });
    const su = client(server.url);
    await su.post('/api/super/login', { password: SUPER_PASSWORD });
    await su.post('/api/super/brands', { id: BRAND, name: BRAND });
    await su.post(`/api/super/brands/${BRAND}/branches`, { id: BR, name: 'Wallet A', pin: '1234' });
    await su.post(`/api/super/brands/${BRAND}/owners`, { username: 'wallet.owner', password: 'wallet-owner-pass' });
    const owner = client(server.url);
    await owner.post('/api/brand/login', { username: 'wallet.owner', password: 'wallet-owner-pass' });
    const on = await owner.post(`/api/brand/${BRAND}/branches/${BR}/settings`, { loyaltyEvery: 2, loyaltyRewardText: 'قهوة ببلاش', features: { loyalty: true } });
    assert.equal(on.status, 200, JSON.stringify(on.data));
    staff = client(server.url);
    await staff.post('/api/bar/login', { shopId: BR, pin: '1234' });
    await staff.post(`/api/bar/${BR}/settings`, { qrMode: 'static' });
    k = new URL((await staff.get(`/api/bar/${BR}/state`)).data.qr.staticUrl).searchParams.get('k');
    phone = client(server.url);
  });
  after(async () => {
    await server?.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const card = (c = phone) => fetch(`${server.url}/api/b/${BR}/wallet.pkpass`, { headers: { cookie: [...c.jar].map(([n, v]) => `${n}=${v}`).join('; ') } });

  test('no number taken here: no card, and the page is not told to offer one', async () => {
    assert.equal((await card(client(server.url))).status, 404);
    assert.equal((await phone.get(`/api/b/${BR}/loyalty`)).data.wallet, false);
  });

  test('after a number: the card file, signed, with its update service; a point updates it', async () => {
    const order = (await phone.post(`/api/b/${BR}/claim`, { k })).data;
    assert.equal((await phone.get(`/api/b/${BR}/loyalty`)).data.wallet, true);
    const res = await card();
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'application/vnd.apple.pkpass');
    const files = unzip(Buffer.from(await res.arrayBuffer()));
    const pass = JSON.parse(files['pass.json']);
    assert.equal(pass.passTypeIdentifier, PASS_TYPE);
    assert.equal(pass.teamIdentifier, 'TEAMTEST01');
    assert.equal(pass.webServiceURL, `${server.url}/wallet`);
    assert.equal(pass.storeCard.primaryFields[0].value, '0 من 2');
    assert.ok(files.signature.length > 500 && files['icon.png'].length > 0);

    // Wallet on the iPhone: register, ask what changed, fetch the card.
    const auth = { authorization: `ApplePass ${pass.authenticationToken}`, 'content-type': 'application/json' };
    const reg = `${server.url}/wallet/v1/devices/dev1/registrations/${PASS_TYPE}/${pass.serialNumber}`;
    const token = 'a'.repeat(64);
    assert.equal((await fetch(reg, { method: 'POST', headers: { ...auth, authorization: 'ApplePass wrong' }, body: JSON.stringify({ pushToken: token }) })).status, 401);
    assert.equal((await fetch(reg, { method: 'POST', headers: auth, body: JSON.stringify({ pushToken: token }) })).status, 201);
    assert.equal((await fetch(reg, { method: 'POST', headers: auth, body: JSON.stringify({ pushToken: token }) })).status, 200, 'again: already known');
    const list = await (await fetch(`${server.url}/wallet/v1/devices/dev1/registrations/${PASS_TYPE}`)).json();
    assert.deepEqual(list.serialNumbers, [pass.serialNumber]);
    assert.equal((await fetch(`${server.url}/wallet/v1/devices/dev1/registrations/${PASS_TYPE}?passesUpdatedSince=${list.lastUpdated}`)).status, 204);

    // A point: the card is newer, and it now says 1 of 2.
    await new Promise((r) => setTimeout(r, 5));
    await staff.post(`/api/bar/${BR}/orders/${order.id}/status`, { status: 'picked' });
    const after1 = await fetch(`${server.url}/wallet/v1/devices/dev1/registrations/${PASS_TYPE}?passesUpdatedSince=${list.lastUpdated}`);
    assert.equal(after1.status, 200);
    const fresh = await fetch(`${server.url}/wallet/v1/passes/${PASS_TYPE}/${pass.serialNumber}`, { headers: auth });
    assert.equal(fresh.status, 200);
    assert.equal(JSON.parse(unzip(Buffer.from(await fresh.arrayBuffer()))['pass.json']).storeCard.primaryFields[0].value, '1 من 2');
    assert.equal((await fetch(`${server.url}/wallet/v1/passes/${PASS_TYPE}/${pass.serialNumber}`, { headers: { ...auth, 'if-modified-since': fresh.headers.get('last-modified') } })).status, 304);
    assert.equal((await fetch(`${server.url}/wallet/v1/passes/${PASS_TYPE}/${pass.serialNumber}`)).status, 401, 'no token, no card');
    assert.equal((await fetch(`${server.url}/wallet/v1/passes/pass.other/${pass.serialNumber}`, { headers: auth })).status, 404, 'another pass type');

    // Removed from Wallet: no more updates for that iPhone.
    assert.equal((await fetch(reg, { method: 'DELETE', headers: auth })).status, 200);
    assert.equal((await fetch(`${server.url}/wallet/v1/devices/dev1/registrations/${PASS_TYPE}`)).status, 204);
    assert.equal((await fetch(`${server.url}/wallet/v1/log`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ logs: ['x'] }) })).status, 200);
  });
});

describe('Apple Wallet off', () => {
  let server;
  before(async () => {
    server = await startServer();
  });
  after(() => server?.stop());

  test('no certificate configured: the card file and the service are not there', async () => {
    assert.equal((await fetch(`${server.url}/wallet/v1/passes/${PASS_TYPE}/x`)).status, 404);
    assert.equal((await fetch(`${server.url}/api/b/nobranch/wallet.pkpass`)).status, 404);
  });
});
