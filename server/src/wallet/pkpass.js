// An Apple Wallet pass file (.pkpass): a zip of pass.json, its images, manifest.json (SHA-1 of
// every file) and signature (a detached PKCS #7 signature of the manifest, made with the Pass
// Type ID certificate and chained to Apple's WWDR intermediate).

import crypto from 'node:crypto';
import zlib from 'node:zlib';
import forge from 'node-forge';

/** The signing identity, from PEM text: { cert, key, wwdr }. Throws when one does not parse. */
export function loadSigner({ certPem, keyPem, keyPassword = '', wwdrPem }) {
  const cert = forge.pki.certificateFromPem(certPem);
  const key = keyPassword ? forge.pki.decryptRsaPrivateKey(keyPem, keyPassword) : forge.pki.privateKeyFromPem(keyPem);
  if (!key) throw new Error('the pass key does not open (wrong password?)');
  const wwdr = forge.pki.certificateFromPem(wwdrPem);
  return { cert, key, wwdr };
}

export function signManifest(manifest, { cert, key, wwdr }) {
  const p7 = forge.pkcs7.createSignedData();
  p7.content = forge.util.createBuffer(manifest.toString('binary'));
  p7.addCertificate(cert);
  p7.addCertificate(wwdr);
  p7.addSigner({
    key,
    certificate: cert,
    digestAlgorithm: forge.pki.oids.sha256,
    authenticatedAttributes: [
      { type: forge.pki.oids.contentType, value: forge.pki.oids.data },
      { type: forge.pki.oids.messageDigest },
      { type: forge.pki.oids.signingTime, value: new Date() },
    ],
  });
  p7.sign({ detached: true });
  return Buffer.from(forge.asn1.toDer(p7.toAsn1()).getBytes(), 'binary');
}

/** files: { 'pass.json': Buffer, 'icon.png': Buffer, ... } → the .pkpass bytes. */
export function buildPkpass(files, signer) {
  const all = { ...files };
  const manifest = Buffer.from(JSON.stringify(Object.fromEntries(
    Object.entries(all).map(([name, data]) => [name, crypto.createHash('sha1').update(data).digest('hex')]),
  )));
  all['manifest.json'] = manifest;
  all.signature = signManifest(manifest, signer);
  return zip(all);
}

// ---- a small zip writer (deflate, no zip64: a pass is a few hundred KB) ----

function dosTime(date) {
  const time = (date.getHours() << 11) | (date.getMinutes() << 5) | Math.floor(date.getSeconds() / 2);
  const day = ((date.getFullYear() - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate();
  return { time, day };
}

export function zip(files, now = new Date()) {
  const { time, day } = dosTime(now);
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const [name, raw] of Object.entries(files)) {
    const data = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
    const packed = zlib.deflateRawSync(data);
    const crc = zlib.crc32(data);
    const fileName = Buffer.from(name, 'utf8');
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6); // UTF-8 names
    local.writeUInt16LE(8, 8); // deflate
    local.writeUInt16LE(time, 10);
    local.writeUInt16LE(day, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(packed.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(fileName.length, 26);
    locals.push(local, fileName, packed);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(8, 10);
    central.writeUInt16LE(time, 12);
    central.writeUInt16LE(day, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(packed.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(fileName.length, 28);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, fileName);
    offset += local.length + fileName.length + packed.length;
  }
  const centralSize = centrals.reduce((n, b) => n + b.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(Object.keys(files).length, 8);
  end.writeUInt16LE(Object.keys(files).length, 10);
  end.writeUInt32LE(centralSize, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, ...centrals, end]);
}
