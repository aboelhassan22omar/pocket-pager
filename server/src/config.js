import path from 'node:path';

const str = (value, fallback) => (value === undefined || value === '' ? fallback : value);
// A payment detail with Aurexis's own number as the default; "off" hides it.
const payDetail = (value, fallback) => (value === 'off' ? '' : str(value, fallback));

function int(value, fallback, min, max) {
  const n = Number.parseInt(value, 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

// Push services the server is allowed to POST to (prevents SSRF through /api/subscribe).
export const DEFAULT_PUSH_HOSTS = [
  'fcm.googleapis.com',
  '*.googleapis.com',
  '*.push.services.mozilla.com',
  '*.push.apple.com',
  '*.notify.windows.com',
];

// Off-site backups: on only when all five BACKUP_S3_* values are set.
function backupS3(env) {
  const s3 = {
    endpoint: str(env.BACKUP_S3_ENDPOINT, ''),
    bucket: str(env.BACKUP_S3_BUCKET, ''),
    region: str(env.BACKUP_S3_REGION, ''),
    accessKeyId: str(env.BACKUP_S3_ACCESS_KEY_ID, ''),
    secretAccessKey: str(env.BACKUP_S3_SECRET_ACCESS_KEY, ''),
  };
  if (Object.values(s3).some((v) => !v)) return null;
  // The product's old name, kept: the existing backups live under it (set BACKUP_S3_PREFIX to move).
  const prefix = str(env.BACKUP_S3_PREFIX, 'smart-pager').replace(/^\/+|\/+$/g, '');
  return { ...s3, prefix: prefix ? `${prefix}/` : '' };
}

export function loadConfig(env = process.env) {
  const port = int(env.PORT, 3000, 0, 65535);
  const publicUrl = str(env.PUBLIC_URL, `http://localhost:${port}`).replace(/\/+$/, '');
  return {
    port,
    host: str(env.HOST, '0.0.0.0'),
    dataDir: path.resolve(str(env.DATA_DIR, './data')),
    // Cashier app templates (built by CI from apps/), see src/native/packages.js
    nativeDir: path.resolve(str(env.NATIVE_DIR, './native')),
    publicUrl,
    secureCookies: publicUrl.startsWith('https://'),
    tz: str(env.TZ, 'Africa/Cairo'),
    trustProxy: str(env.TRUST_PROXY, 'loopback,linklocal,uniquelocal'),
    logLevel: str(env.LOG_LEVEL, 'info'),
    nonceRotateSeconds: int(env.NONCE_ROTATE_SECONDS, 60, 5, 3600),
    claimRatePerMin: int(env.CLAIM_RATE_PER_MIN, 6, 1, 100000),
    claimIpRatePerMin: int(env.CLAIM_IP_RATE_PER_MIN, 120, 1, 100000),
    // A ready order nobody picked up rings again after these many seconds (like a pager).
    readyRepeatSeconds: String(env.READY_REPEAT_SECONDS ?? '45,90,150')
      .split(',').map(Number).filter((n) => Number.isInteger(n) && n > 0 && n <= 3600).slice(0, 10),
    // Where "cashier screen closed in busy hours" alerts go (needs SMTP_HOST too).
    alertEmail: str(env.ALERT_EMAIL, ''),
    loginRatePerMin: int(env.LOGIN_RATE_PER_MIN, 5, 1, 100000),
    jobIntervalSeconds: int(env.JOB_INTERVAL_SECONDS, 60, 1, 3600),
    jobBatch: int(env.JOB_BATCH, 100, 1, 100000),
    tenantDbCache: int(env.TENANT_DB_CACHE, 200, 1, 100000),
    adminToken: str(env.ADMIN_TOKEN, ''),
    // scrypt hash (node src/cli.js hash-password) for /super; empty = super dashboard disabled
    superPasswordHash: str(env.SUPER_PASSWORD_HASH, ''),
    trialDays: int(env.TRIAL_DAYS, 3, 0, 365),
    // Self-serve sign-up at /signup (SIGNUP=off turns it off) and where subscriptions are paid.
    // The owner's «اشترك» shows the ones that are set (PAY_*=off hides one). WhatsApp is also
    // where «نسيت كلمة السر؟» leads.
    // Accounts are made by Aurexis (/super); /signup only sends a request. SIGNUP=on brings the
    // self-serve sign-up back.
    signup: env.SIGNUP === 'on',
    // The App Store review account (brand review-cafe), made and kept by the server.
    reviewAccount: env.REVIEW_ACCOUNT !== 'off',
    // How often the apps' alerts are checked (plans ending, cashier screens closed).
    alertsIntervalSeconds: int(env.ALERTS_INTERVAL_SECONDS, 300, 1, 86400),
    reviewPassword: str(env.REVIEW_PASSWORD, 'PocketReview1'),
    storeLinks: {
      ios: str(env.APP_STORE_URL, 'https://apps.apple.com/app/id6826356075'),
      android: str(env.PLAY_STORE_URL, 'https://play.google.com/store/apps/details?id=cc.aurexis.pocketpager'),
    },
    signupRatePerHour: int(env.SIGNUP_RATE_PER_HOUR, 10, 1, 100000),
    pay: {
      instapay: payDetail(env.PAY_INSTAPAY, '01024066401'),
      wallet: payDetail(env.PAY_WALLET, '01024066401'),
      whatsapp: payDetail(env.PAY_WHATSAPP, '01043833456'),
    },
    // Optional weekly owner summary. Off unless SMTP_HOST is set.
    smtp: {
      host: str(env.SMTP_HOST, ''),
      port: int(env.SMTP_PORT, 587, 1, 65535),
      tls: ['implicit', 'starttls', 'none'].includes(env.SMTP_TLS) ? env.SMTP_TLS
        : int(env.SMTP_PORT, 587, 1, 65535) === 465 ? 'implicit' : 'starttls',
      user: str(env.SMTP_USER, ''),
      pass: str(env.SMTP_PASS, ''),
      from: str(env.SMTP_FROM, 'Pocket Pager <no-reply@aurexis.cc>'),
    },
    backupS3: backupS3(env),
    cookieSecret: str(env.COOKIE_SECRET, ''),
    pushHosts: str(env.PUSH_ENDPOINT_HOSTS, DEFAULT_PUSH_HOSTS.join(','))
      .split(',')
      .map((h) => h.trim().toLowerCase())
      .filter(Boolean),
    vapid: {
      publicKey: str(env.VAPID_PUBLIC_KEY, ''),
      privateKey: str(env.VAPID_PRIVATE_KEY, ''),
      subject: str(env.VAPID_SUBJECT, 'mailto:hello@aurexis.cc'),
    },
    apple: {
      teamId: str(env.APPLE_TEAM_ID, ''),
      // Old team after an App Store transfer: builds already installed still carry its prefix.
      previousTeamId: str(env.APPLE_PREVIOUS_TEAM_ID, ''),
      appId: str(env.APPLE_APP_ID, ''),
      appBundleId: str(env.APPLE_APP_BUNDLE_ID, 'cc.aurexis.pager'),
      clipBundleId: str(env.APPLE_CLIP_BUNDLE_ID, 'cc.aurexis.pager.Clip'),
      keyId: str(env.APNS_KEY_ID, ''),
      keyPath: str(env.APNS_KEY_PATH, ''),
      env: env.APNS_ENV === 'sandbox' ? 'sandbox' : 'production',
      // Apple Wallet loyalty card: the Pass Type ID, its certificate and key (PEM), Apple's
      // WWDR G4 intermediate (PEM). Any one missing = Wallet cards off.
      wallet: {
        passTypeId: str(env.WALLET_PASS_TYPE_ID, ''),
        certPath: str(env.WALLET_CERT_PATH, ''),
        keyPath: str(env.WALLET_KEY_PATH, ''),
        keyPassword: str(env.WALLET_KEY_PASSWORD, ''),
        wwdrPath: str(env.WALLET_WWDR_PATH, ''),
      },
    },
    // Google Wallet loyalty card (Android): the issuer id from the Google Pay & Wallet Console
    // and a service account key (JSON) allowed on that issuer. Either missing = off.
    google: {
      wallet: {
        issuerId: str(env.GOOGLE_WALLET_ISSUER_ID, ''),
        keyPath: str(env.GOOGLE_WALLET_KEY_PATH, ''),
      },
    },
  };
}
