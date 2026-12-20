// Apple Wallet signing key, on any computer with Node (no Mac, no openssl):
//   node server/scripts/wallet-cert.js request <folder>          → wallet-key.pem + wallet.csr
//   node server/scripts/wallet-cert.js convert <folder> pass.cer  → wallet-cert.pem
// The .csr is uploaded at developer.apple.com (Pass Type ID > Create Certificate); Apple gives
// back pass.cer. wallet-key.pem and wallet-cert.pem then go into the GitHub secrets
// WALLET_KEY_PEM and WALLET_CERT_PEM (workflow "Wallet config"). Keep wallet-key.pem private.

import fs from 'node:fs';
import path from 'node:path';
import forge from 'node-forge';

const [command, folder, cerFile] = process.argv.slice(2);
const fail = (msg) => {
  console.error(msg);
  process.exit(1);
};
if (!folder) fail('usage: wallet-cert.js request <folder> | convert <folder> <pass.cer>');
fs.mkdirSync(folder, { recursive: true });
const keyFile = path.join(folder, 'wallet-key.pem');

if (command === 'request') {
  if (fs.existsSync(keyFile)) fail(`${keyFile} is already there: use it, or move it away to make a new one`);
  const keys = forge.pki.rsa.generateKeyPair(2048);
  const csr = forge.pki.createCertificationRequest();
  csr.publicKey = keys.publicKey;
  csr.setSubject([{ name: 'commonName', value: 'Pocket Pager Wallet' }, { name: 'countryName', value: 'EG' }]);
  csr.sign(keys.privateKey, forge.md.sha256.create());
  fs.writeFileSync(keyFile, forge.pki.privateKeyToPem(keys.privateKey), { mode: 0o600 });
  fs.writeFileSync(path.join(folder, 'wallet.csr'), forge.pki.certificationRequestToPem(csr));
  console.log(`Made ${keyFile} (private: keep it) and ${path.join(folder, 'wallet.csr')} (upload this one to Apple).`);
} else if (command === 'convert') {
  if (!cerFile) fail('usage: wallet-cert.js convert <folder> <pass.cer>');
  const der = fs.readFileSync(cerFile);
  const cert = forge.pki.certificateFromAsn1(forge.asn1.fromDer(forge.util.createBuffer(der.toString('binary'))));
  const key = forge.pki.privateKeyFromPem(fs.readFileSync(keyFile, 'utf8'));
  if (cert.publicKey.n.compareTo(key.n) !== 0) fail('this pass.cer was not made from this wallet-key.pem (upload the wallet.csr made with it)');
  fs.writeFileSync(path.join(folder, 'wallet-cert.pem'), forge.pki.certificateToPem(cert));
  const cn = cert.subject.getField('CN')?.value ?? '';
  const uid = cert.subject.getField({ type: '0.9.2342.19200300.100.1.1' })?.value ?? '';
  console.log(`Made ${path.join(folder, 'wallet-cert.pem')}: ${cn} ${uid}, valid until ${cert.validity.notAfter.toISOString().slice(0, 10)}.`);
} else {
  fail('usage: wallet-cert.js request <folder> | convert <folder> <pass.cer>');
}
