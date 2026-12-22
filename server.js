const express = require('express');
const crypto = require('crypto');
const dns = require('dns').promises;
const net = require('net');
const path = require('path');
const admin = require('firebase-admin');
const { rateLimit } = require('express-rate-limit');

const app = express();

/* ------------------------------------------------------------------
   Token secret:
   - Production: set TOKEN_SECRET (32+ random chars) in environment.
   - Local/preview fallback: ephemeral random secret in memory (never hardcoded).
------------------------------------------------------------------ */
const HAS_FIREBASE_ENV = Boolean(
  process.env.FIREBASE_SERVICE_ACCOUNT ||
  process.env.GOOGLE_APPLICATION_CREDENTIALS
);
let TOKEN_SECRET = process.env.TOKEN_SECRET || '';
if (TOKEN_SECRET.length < 32) {
  if (HAS_FIREBASE_ENV && process.env.NODE_ENV === 'production') {
    throw new Error('Set TOKEN_SECRET (32+ chars) in production environment');
  }
  TOKEN_SECRET = crypto.randomBytes(32).toString('hex');
  if (require.main === module) {
    console.warn('⚠️ TOKEN_SECRET not set (32+ chars). Using an ephemeral in-memory secret for this session.');
  }
}

/* Render / reverse proxy support */
app.set('trust proxy', 1);
app.disable('x-powered-by');

/* Security headers */
const ALLOW_IFRAME =
  process.env.ALLOW_IFRAME === 'true' ||
  (process.env.ALLOW_IFRAME !== 'false' && Boolean(process.env.APP_URL && process.env.APP_URL.includes('.run.app')));

app.use((req, res, next) => {
  res.set('Referrer-Policy', 'no-referrer');
  res.set('Cache-Control', 'no-store');
  res.set('X-Content-Type-Options', 'nosniff');
  if (!ALLOW_IFRAME) {
    res.set('X-Frame-Options', 'DENY');
    res.set(
      'Content-Security-Policy',
      "frame-ancestors 'none'; base-uri 'self'; object-src 'none'; form-action 'self'"
    );
  } else {
    res.set(
      'Content-Security-Policy',
      "base-uri 'self'; object-src 'none'; form-action 'self'"
    );
  }
  res.set('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  res.set('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  next();
});

app.use(express.json({ limit: '100kb' }));
app.use(express.urlencoded({ extended: true, limit: '100kb' }));

/* Clean JSON body-parser error handling */
app.use((err, req, res, next) => {
  if (err && err.type === 'entity.parse.failed') {
    return res.status(400).json({ ok: false, error: 'Invalid JSON payload' });
  }
  if (err && err.type === 'entity.too.large') {
    return res.status(413).json({ ok: false, error: 'Payload too large' });
  }
  next(err);
});

/* ------------------------------------------------------------------
   CORS (only for explicitly configured origins)
------------------------------------------------------------------ */
const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS || '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);

app.use((req, res, next) => {
  const origin = req.headers.origin;
  if (origin && ALLOWED_ORIGINS.includes(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,PATCH,OPTIONS');
    res.setHeader(
      'Access-Control-Allow-Headers',
      'Content-Type,X-API-Key,X-License-Key,Authorization'
    );
  }
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});

/* ------------------------------------------------------------------
   Legacy path rewrite (/api/... and /api.php/...)
------------------------------------------------------------------ */
app.use((req, res, next) => {
  req.url = req.url.replace(/^\/api(?:\.php)?(?=\/|$|\?)/, '');
  if (req.url === '' || req.url.startsWith('?')) req.url = '/' + req.url;
  next();
});

/* ------------------------------------------------------------------
   Rate limiting
------------------------------------------------------------------ */
const RL_ON = process.env.RATE_LIMIT !== 'off';
const RL_MAX_OVERRIDE = Number(process.env.RATE_LIMIT_MAX) || 0;
function rl(max, windowMs = 60000) {
  if (!RL_ON) return (req, res, next) => next();
  return rateLimit({
    windowMs,
    limit: RL_MAX_OVERRIDE || max,
    standardHeaders: true,
    legacyHeaders: false,
    handler: (req, res) =>
      res.status(429).json({
        ok: false,
        error: 'অনেক বেশি request পাঠানো হয়েছে। কিছুক্ষণ পর আবার চেষ্টা করুন।',
      }),
  });
}
app.use(rl(400));

/* ------------------------------------------------------------------
   Local RTDB-compatible fallback store (used when Firebase credentials
   are not configured in preview/local dev).
------------------------------------------------------------------ */
const SANDBOX_API_KEY = 'pk_test_demo_paylink_sandbox_2026';
const SANDBOX_MERCHANT_ID = 'sandbox_merchant';
const SANDBOX_WEBHOOK_SENTINEL = 'sandbox://merchant-wallet';

function createMemoryDatabase(seed) {
  const store = structuredClone(seed || {});

  function getParts(p) {
    return String(p || '')
      .split('/')
      .filter(Boolean);
  }

  function readAt(p) {
    const parts = getParts(p);
    let cur = store;
    for (const k of parts) {
      if (cur == null || typeof cur !== 'object' || !(k in cur)) return undefined;
      cur = cur[k];
    }
    return cur === undefined ? undefined : structuredClone(cur);
  }

  function writeAt(p, val) {
    const parts = getParts(p);
    if (!parts.length) return;
    let cur = store;
    for (let i = 0; i < parts.length - 1; i++) {
      const k = parts[i];
      if (cur[k] == null || typeof cur[k] !== 'object') cur[k] = {};
      cur = cur[k];
    }
    const last = parts[parts.length - 1];
    if (val === null || val === undefined) {
      delete cur[last];
    } else {
      cur[last] = structuredClone(val);
    }
  }

  function ref(p) {
    return {
      once: async () => {
        const val = readAt(p);
        return {
          exists: () => val !== undefined && val !== null,
          val: () => (val === undefined ? null : val),
        };
      },
      set: async (data) => {
        writeAt(p, data);
      },
      update: async (patch) => {
        if (!patch || typeof patch !== 'object') return;
        const cur = readAt(p);
        const base = cur && typeof cur === 'object' ? cur : {};
        for (const [k, v] of Object.entries(patch)) {
          if (k.includes('/')) {
            writeAt(`${p}/${k}`, v);
          } else if (v === null || v === undefined) {
            delete base[k];
          } else {
            base[k] = structuredClone(v);
          }
        }
        writeAt(p, base);
      },
      orderByChild: (field) => ({
        equalTo: (value) => ({
          once: async () => {
            const container = readAt(p) || {};
            const matched = {};
            if (container && typeof container === 'object') {
              for (const [k, item] of Object.entries(container)) {
                if (item && typeof item === 'object' && item[field] === value) {
                  matched[k] = item;
                }
              }
            }
            return {
              exists: () => Object.keys(matched).length > 0,
              val: () => (Object.keys(matched).length ? matched : null),
            };
          },
        }),
      }),
      transaction: async (updater) => {
        const cur = readAt(p);
        const next = updater(cur === undefined ? null : cur);
        if (next === undefined) {
          return {
            committed: false,
            snapshot: {
              exists: () => cur !== undefined && cur !== null,
              val: () => (cur === undefined ? null : cur),
            },
          };
        }
        writeAt(p, next);
        return {
          committed: true,
          snapshot: {
            exists: () => next !== undefined && next !== null,
            val: () => (next === undefined ? null : next),
          },
        };
      },
    };
  }

  return { ref, _store: store };
}

/* ------------------------------------------------------------------
   Firebase Admin SDK initialization (with graceful local fallback)
------------------------------------------------------------------ */
let db;
let IS_LOCAL_FALLBACK = false;

const existingApps =
  typeof admin.getApps === 'function'
    ? admin.getApps()
    : Array.isArray(admin.apps)
      ? admin.apps
      : [];

const getDbInstance = (appInstance) => {
  if (typeof admin.database === 'function') return admin.database();
  const { getDatabase } = require('firebase-admin/database');
  return appInstance ? getDatabase(appInstance) : getDatabase();
};

const certFn =
  typeof admin.cert === 'function'
    ? admin.cert
    : admin.credential && typeof admin.credential.cert === 'function'
      ? admin.credential.cert
      : null;

const appDefaultFn =
  typeof admin.applicationDefault === 'function'
    ? admin.applicationDefault
    : admin.credential && typeof admin.credential.applicationDefault === 'function'
      ? admin.credential.applicationDefault
      : null;

if (existingApps.length > 0) {
  db = getDbInstance(existingApps[0]);
} else {
  let credential = null;
  if (process.env.FIREBASE_SERVICE_ACCOUNT && certFn) {
    credential = certFn(JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT));
  } else if (process.env.GOOGLE_APPLICATION_CREDENTIALS && appDefaultFn) {
    credential = appDefaultFn();
  } else if (certFn) {
    try {
      credential = certFn(require('./serviceAccountKey.json'));
    } catch {
      credential = null;
    }
  }

  if (credential && typeof admin.initializeApp === 'function') {
    const fbApp = admin.initializeApp({
      credential,
      databaseURL:
        process.env.RTDB_URL || 'https://fifa-score-e40b2-default-rtdb.firebaseio.com',
    });
    db = getDbInstance(fbApp);
  } else {
    IS_LOCAL_FALLBACK = true;
    const memSeed = {
      paylink: {
        users: {
          [SANDBOX_MERCHANT_ID]: {
            id: SANDBOX_MERCHANT_ID,
            name: 'PayLink Demo Store',
            email: 'demo@paylink.local',
            bkashNumber: '01700000000',
            pkKey: SANDBOX_API_KEY,
            merchantLogo: '',
            successUrl: '',
            allowedDomain: '',
            webhookUrl: SANDBOX_WEBHOOK_SENTINEL,
            template: 'bkash_v1',
            skipTrx: false,
            deviceId: '',
          },
        },
        apikeys: {
          [SANDBOX_API_KEY]: { userId: SANDBOX_MERCHANT_ID },
        },
        payments: {},
        txns: {},
        usedTrx: {},
        usedTrxGlobal: {},
        usedSms: {},
      },
    };
    db = createMemoryDatabase(memSeed);
    if (require.main === module) {
      console.warn(
        'ℹ️ Running PayLink in local sandbox store mode (no Firebase credentials configured).'
      );
      console.warn('   Open /demo to test live auto-check, duplicate TrxID blocking, and webhook wallet crediting.');
    }
  }
}

const SANDBOX_MODE =
  IS_LOCAL_FALLBACK || process.env.ENABLE_SANDBOX === 'true';

/* Simulated merchant wallet state (used ONLY by sandbox://merchant-wallet) */
const sandboxWallet = {
  users: {
    user_1001: { id: 'user_1001', name: 'রহিম আহমেদ (Demo User)', balance: 0 },
    user_1002: { id: 'user_1002', name: 'করিম ইসলাম (Demo User)', balance: 250 },
  },
  creditedPayments: new Set(),
  creditedTrxIds: new Set(),
  webhookLogs: [],
};

const PAY_TTL = 5 * 60 * 1000; // 5 minutes invoice TTL
const FIVE_MIN = 5 * 60 * 1000; // 5 minutes SMS matching window
const CLOCK_SKEW_BEFORE_MS = 60 * 1000; // Allow up to 60s phone clock drift behind server
const CLOCK_SKEW_AFTER_MS = 120 * 1000; // Allow up to 2m phone clock drift ahead of server

/* ------------------------------------------------------------------
   In-process mutex (prevents race bursts inside same Node process)
------------------------------------------------------------------ */
const activeLocks = new Map();
async function withLocks(keys, fn) {
  const unique = [...new Set(keys)].sort();
  const acquired = [];
  try {
    for (const k of unique) {
      while (activeLocks.has(k)) {
        await activeLocks.get(k);
      }
      let release;
      const promise = new Promise((res) => {
        release = res;
      });
      activeLocks.set(k, promise);
      acquired.push({ key: k, release });
    }
    return await fn();
  } finally {
    for (const item of acquired.reverse()) {
      activeLocks.delete(item.key);
      item.release();
    }
  }
}

/* ------------------------------------------------------------------
   Database helpers
------------------------------------------------------------------ */
async function fbGet(p) {
  try {
    const s = await db.ref(`paylink${p}`).once('value');
    return s.val() || {};
  } catch (e) {
    console.error('[fbGet]', p, e.message);
    return {};
  }
}

async function fbGetRaw(p) {
  try {
    const s = await db.ref(`paylink${p}`).once('value');
    const v = s.val();
    return v === undefined ? null : v;
  } catch (e) {
    console.error('[fbGetRaw]', p, e.message);
    return null;
  }
}

async function fbSet(p, data) {
  try {
    await db.ref(`paylink${p}`).set(data);
    return true;
  } catch (e) {
    console.error('[fbSet]', p, e.message);
    return false;
  }
}

async function fbUpdate(p, data) {
  try {
    const r = db.ref(`paylink${p}`);
    if (typeof r.update === 'function') {
      await r.update(data);
    } else {
      const cur = (await fbGet(p)) || {};
      await r.set(Object.assign({}, cur, data));
    }
    return true;
  } catch (e) {
    console.error('[fbUpdate]', p, e.message);
    return false;
  }
}

async function runExistingTransaction(ref, updateFn) {
  let unsubscribe = null;
  const hasRealtimeCache =
    ref &&
    typeof ref.on === 'function' &&
    typeof ref.off === 'function' &&
    typeof ref.once === 'function';
  if (hasRealtimeCache) {
    const noop = () => {};
    try {
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, 4000);
        if (typeof timer.unref === 'function') timer.unref();
        ref.on('value', noop, noop);
        unsubscribe = () => ref.off('value', noop);
        ref.once(
          'value',
          () => {
            clearTimeout(timer);
            resolve();
          },
          () => {
            clearTimeout(timer);
            resolve();
          }
        );
      });
    } catch {
      if (unsubscribe) {
        try {
          unsubscribe();
        } catch {}
        unsubscribe = null;
      }
    }
  }
  try {
    return await ref.transaction(updateFn);
  } finally {
    if (unsubscribe) {
      try {
        unsubscribe();
      } catch {}
    }
  }
}

async function expirePaymentIfPending(pid) {
  try {
    const txRes = await runExistingTransaction(db.ref(`paylink/payments/${pid}`), (old) => {
      if (!old || old.status !== 'pending') return undefined;
      if (old.expiresAt && Date.now() <= old.expiresAt) return undefined;
      return Object.assign({}, old, { status: 'expired' });
    });
    if (txRes.committed) return 'expired';
    const cur = txRes.snapshot && typeof txRes.snapshot.val === 'function'
      ? txRes.snapshot.val()
      : null;
    return (cur && cur.status) || 'expired';
  } catch (e) {
    console.error('[expirePaymentIfPending]', pid, e.message);
    return 'expired';
  }
}

async function lockSenderIfUnset(pid, sender) {
  try {
    const txRes = await runExistingTransaction(db.ref(`paylink/payments/${pid}`), (old) => {
      if (!old || old.status !== 'pending') return undefined;
      if (old.lockedSender) return undefined;
      return Object.assign({}, old, { lockedSender: sender });
    });
    const cur = txRes.snapshot && typeof txRes.snapshot.val === 'function'
      ? txRes.snapshot.val()
      : null;
    if (cur && cur.lockedSender) return cur.lockedSender;
    return txRes.committed ? sender : '';
  } catch (e) {
    console.error('[lockSenderIfUnset]', pid, e.message);
    return '';
  }
}

/* ------------------------------------------------------------------
   Crypto, signing, normalization & validation helpers
------------------------------------------------------------------ */
function sha256Hex(str) {
  return crypto.createHash('sha256').update(String(str)).digest('hex');
}

function signToken(userId, pid, amount, trx, nonce) {
  const secretKey = `${TOKEN_SECRET}|${userId}`;
  const normalizedAmt = formatAmount(amount);
  return (
    crypto
      .createHmac('sha256', secretKey)
      .update(`${pid}|${normalizedAmt}|${trx}|${nonce}`)
      .digest('hex') +
    '_' +
    nonce
  );
}

/* Legacy fallback check for tokens signed with the previous format */
function signTokenLegacy(userId, pid, amount, trx, nonce) {
  const secretKey = TOKEN_SECRET + userId;
  return (
    crypto
      .createHmac('sha256', secretKey)
      .update(`${pid}|${parseFloat(amount)}|${trx}|${nonce}`)
      .digest('hex') +
    '_' +
    nonce
  );
}

function getWebhookSecret(userId) {
  return (
    'whsec_' +
    crypto
      .createHmac('sha256', TOKEN_SECRET)
      .update(`webhook_secret:${userId}`)
      .digest('hex')
      .slice(0, 40)
  );
}

function signWebhookPayload(userId, timestamp, rawBody) {
  const secret = getWebhookSecret(userId);
  return (
    'sha256=' +
    crypto
      .createHmac('sha256', secret)
      .update(`${timestamp}.${rawBody}`)
      .digest('hex')
  );
}

function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  return ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
}

function toPaisa(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return NaN;
  return Math.round(n * 100);
}

function formatAmount(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return '0';
  return Number.isInteger(n) ? String(n) : n.toFixed(2);
}

function normalizeTrxId(raw) {
  if (typeof raw !== 'string' && typeof raw !== 'number') return '';
  const cleaned = String(raw)
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9_-]/g, '');
  if (cleaned.length < 6 || cleaned.length > 24) return '';
  if (cleaned.startsWith('SMS_') || cleaned.startsWith('AUTO_')) return '';
  return cleaned;
}

function normalizePhone(raw) {
  const digits = toEnglishDigits(raw).replace(/\D/g, '');
  if (!digits) return '';
  const last11 = digits.slice(-11);
  return /^01[3-9]\d{8}$/.test(last11) ? last11 : '';
}

function normalizeDomain(raw) {
  if (typeof raw !== 'string') return '';
  let v = raw.trim().toLowerCase();
  if (!v) return '';
  try {
    if (v.includes('://')) {
      v = new URL(v).hostname.toLowerCase();
    } else {
      v = v.split('/')[0].split('?')[0].split('#')[0].split(':')[0];
    }
  } catch {
    v = v.split('/')[0].split('?')[0].split('#')[0].split(':')[0];
  }
  return v.replace(/^\.+|\.+$/g, '').replace(/^www\./, '');
}

function isDomainAllowed(hostname, allowedDomainRaw) {
  const allowed = normalizeDomain(allowedDomainRaw);
  if (!allowed) return true;
  const host = String(hostname || '').toLowerCase().replace(/^www\./, '');
  return host === allowed || host.endsWith('.' + allowed);
}

function bodyObj(req) {
  return req && req.body && typeof req.body === 'object' && !Array.isArray(req.body)
    ? req.body
    : {};
}

function normalizeTs(v) {
  let ts = Number(v || 0);
  if (!Number.isFinite(ts) || ts <= 0) return Date.now();
  if (ts < 1e12) ts = ts * 1000; // seconds -> ms
  return Math.round(ts);
}

/* ------------------------------------------------------------------
   SMS Parsing (bKash, Nagad, Rocket, Upay — English & Bengali)
------------------------------------------------------------------ */
function toEnglishDigits(str) {
  const map = { '০': '0', '১': '1', '২': '2', '৩': '3', '৪': '4', '৫': '5', '৬': '6', '৭': '7', '৮': '8', '৯': '9' };
  return String(str || '').replace(/[০-৯]/g, (d) => map[d]);
}

function parseAmount(message) {
  // Convert Bengali digits and strip Fee / Balance / Commission / Cashback clauses
  // (both prefix-currency like "Balance Tk 1,500" and suffix-currency like "ব্যালেন্স ১,৫০০ টাকা")
  const normalized = toEnglishDigits(message)
    .replace(
      /(?:fee|balance|bal|comm(?:ission)?|charge|vat|cashback|ব্যালেন্স|ফি|চার্জ|ক্যাশব্যাক)\s*[:.]?\s*(?:tk\.?|bdt|৳|টাকা)?\s*[0-9,]+(?:\.[0-9]{1,2})?\s*(?:টাকা|tk\.?|bdt)?/giu,
      ' '
    )
    .replace(
      /[0-9,]+(?:\.[0-9]{1,2})?\s*(?:টাকা|tk\.?|bdt)\s*(?:ফি|চার্জ|ব্যালেন্স|fee|charge|balance)/giu,
      ' '
    );

  // 1. Prefix currency: "Tk 500.00", "BDT 450", "৳150.00", "Amount: Tk 750.00", "পরিমাণ: 350"
  const prefixPattern =
    /(?:(?:received|cash[\s-]?in|amount|পরিমাণ|প্রাপ্ত)\s*[^0-9]{0,20})?(?:Tk\.?|BDT|৳|amount|পরিমাণ)\s*[:.]?\s*(?:Tk\.?|BDT|৳)?\s*([0-9,]+(?:\.[0-9]{1,2})?)/iu;
  let m = normalized.match(prefixPattern);

  // 2. Bengali suffix currency: "৫০০.০০ টাকা পেয়েছেন", "১,২৫০ টাকা ক্যাশ ইন"
  if (!m) {
    m = normalized.match(/([0-9,]+(?:\.[0-9]{1,2})?)\s*টাকা/u);
  }

  // 3. Fallback prefix "টাকা 500"
  if (!m) {
    m = normalized.match(/টাকা\s*[:.]?\s*৳?\s*([0-9,]+(?:\.[0-9]{1,2})?)/u);
  }

  if (!m) return 0;
  const n = parseFloat(m[1].replace(/,/g, ''));
  return Number.isFinite(n) && n > 0 ? Math.round(n * 100) / 100 : 0;
}

const INVALID_TRX_WORDS = new Set([
  'SUCCESSFUL', 'SUCCESS', 'RECEIVED', 'COMPLETE', 'COMPLETED',
  'BALANCE', 'PAYMENT', 'ACCOUNT', 'PENDING', 'EXPIRED', 'INVALID',
  'FAILED', 'CANCELLED', 'MESSAGE', 'SENDER', 'AMOUNT', 'CHARGE',
]);

function parseTrx(message) {
  const text = toEnglishDigits(message);
  // Require an explicit ID label OR short "Trx" followed by punctuation (prevents matching "Trx successful")
  const m = text.match(
    /(?:TrxID|TxnID|TxnId|TxID|Trx\s*ID|Txn\s*ID|Transaction\s*ID|ট্রানজ্যাকশন\s*আইডি)\s*[:.#-]?\s*([A-Z0-9]{6,20})|\bTrx\s*[:#-]\s*([A-Z0-9]{6,20})/iu
  );
  const candidate = normalizeTrxId(m ? (m[1] || m[2]) : '');
  if (!candidate || INVALID_TRX_WORDS.has(candidate)) return '';
  // Guard against plain English words with no digits when shorter than 8 chars
  if (candidate.length < 8 && !/\d/.test(candidate)) return '';
  return candidate;
}

function isCreditSms(message) {
  const text = String(message || '');
  // Strong debit phrases MUST be checked BEFORE credit phrases so outgoing SMS
  // containing secondary text like "Cashback received" or "request received" never pass!
  const strongDebitRe =
    /(send money\s+(?:tk|bdt|৳|successful|of)|you have sent|cash[\s-]?out\s+(?:tk|bdt|৳|to|of|successful)|cash[\s-]?out\s+from|payment\s+(?:of\s+)?(?:tk|bdt|৳)[^.]*\bto\b|sent\s+(?:tk|bdt|৳|to)|mobile\s+recharge|pay\s+bill|bill\s+pay|bank\s+transfer|পাঠিয়েছেন|ক্যাশ\s*আউট|রিচার্জ|বিল\s*পে|পেমেন্ট\s*সফলভাবে\s*প্রদান)/iu;
  if (strongDebitRe.test(text)) return false;

  // Strong credit phrases (incoming money)
  const creditRe =
    /(you have received|money received|received\s+(?:tk|bdt|৳|payment|a\/c)|cash[\s-]?in\s+.*successful|cash[\s-]?in\s+received|cash[\s-]?in\s+tk|cash[\s-]?in\s+bdt|credited|পেয়েছেন|প্রাপ্ত|ক্যাশ\s*ইন\s*সফল|জমা\s*হয়েছে|প্রাপ্ত\s*টাকা)/iu;
  if (creditRe.test(text)) return true;

  return /(received|cash[\s-]?in|পেয়েছেন|প্রাপ্ত)/iu.test(text);
}

function parseSenderPhone(message, headerSender) {
  const text = toEnglishDigits(message);
  const patterns = [
    /(?:from|sender|uddokta|a\/c|account|প্রেরক|উৎস)\s*[:.#-]?\s*(?:\+?88)?(01[3-9]\d{8})/iu,
    /(?:\+?88)?(01[3-9]\d{8})\s*(?:নং|নম্বর|নাম্বার)?\s*(?:হতে|থেকে)/u,
    /(?:নম্বর|নাম্বার)\s*[:.#-]?\s*(?:\+?88)?(01[3-9]\d{8})/u,
    /\((?:\+?88)?(01[3-9]\d{8})\)/u,
  ];
  for (const re of patterns) {
    const m = text.match(re);
    if (m && m[1]) return m[1];
  }
  return normalizePhone(toEnglishDigits(headerSender));
}

/* ------------------------------------------------------------------
   SSRF protection for outbound webhook URLs
------------------------------------------------------------------ */
function isPrivateIp(ip) {
  if (!ip) return true;
  if (net.isIPv4(ip)) {
    const parts = ip.split('.').map(Number);
    const [a, b] = parts;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true; // link-local / cloud metadata
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
    if (a >= 224) return true; // multicast / reserved
    return false;
  }
  if (net.isIPv6(ip)) {
    const norm = ip.toLowerCase();
    if (norm === '::1' || norm === '::') return true;
    if (norm.startsWith('fc') || norm.startsWith('fd')) return true; // ULA
    if (norm.startsWith('fe80:')) return true; // link-local
    if (norm.startsWith('ff')) return true; // multicast
    if (norm.startsWith('::ffff:')) {
      return isPrivateIp(norm.slice('::ffff:'.length));
    }
    return false;
  }
  return true;
}

async function assertSafeWebhookUrl(rawUrl, allowedDomain) {
  if (rawUrl === SANDBOX_WEBHOOK_SENTINEL && SANDBOX_MODE) {
    return { safe: true, sandbox: true };
  }
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { safe: false, error: 'Invalid webhook URL format' };
  }
  if (parsed.protocol !== 'https:') {
    return { safe: false, error: 'Webhook URL must use https://' };
  }
  if (parsed.username || parsed.password) {
    return { safe: false, error: 'Webhook URL must not contain credentials' };
  }
  const rawHost = parsed.hostname.toLowerCase();
  const host = rawHost.replace(/^\[|\]$/g, '');
  if (
    host === 'localhost' ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host.endsWith('.localhost')
  ) {
    return { safe: false, error: 'Private or local webhook hosts are not allowed' };
  }
  if (allowedDomain && !isDomainAllowed(host, allowedDomain)) {
    return { safe: false, error: 'Webhook URL host does not match allowedDomain' };
  }
  if (net.isIP(host)) {
    if (isPrivateIp(host)) {
      return { safe: false, error: 'Private IP webhook targets are blocked' };
    }
    return { safe: true, url: parsed.toString() };
  }
  try {
    const addrs = await dns.lookup(host, { all: true });
    if (!addrs.length || addrs.some((a) => isPrivateIp(a.address))) {
      return { safe: false, error: 'Webhook host resolves to a restricted IP address' };
    }
  } catch {
    return { safe: false, error: 'Could not resolve webhook hostname' };
  }
  return { safe: true, url: parsed.toString() };
}

/* ------------------------------------------------------------------
   Sandbox in-process merchant wallet receiver (zero outbound HTTP)
------------------------------------------------------------------ */
function processSandboxWebhook(payload, headers) {
  const userId = payload.merchant_id;
  const rawBody = JSON.stringify(payload);
  const expectedSig = signWebhookPayload(userId, headers['X-PayLink-Timestamp'], rawBody);
  const sigValid = safeEqual(expectedSig, headers['X-PayLink-Signature']);

  const customerId = payload.customer_id || 'user_1001';
  if (!sandboxWallet.users[customerId]) {
    sandboxWallet.users[customerId] = {
      id: customerId,
      name: `User ${customerId}`,
      balance: 0,
    };
  }

  let credited = false;
  let note = '';

  if (payload.event === 'payment.test') {
    note = 'Signed test webhook received & verified';
  } else if (!sigValid) {
    note = 'Signature verification failed';
    return { status: 401, body: { ok: false, error: note } };
  } else if (sandboxWallet.creditedPayments.has(payload.payment_id)) {
    note = 'Duplicate payment_id ignored (idempotent)';
  } else if (sandboxWallet.creditedTrxIds.has(payload.trx_id)) {
    note = 'Duplicate trx_id rejected by merchant wallet';
  } else {
    sandboxWallet.creditedPayments.add(payload.payment_id);
    sandboxWallet.creditedTrxIds.add(payload.trx_id);
    sandboxWallet.users[customerId].balance =
      Math.round((sandboxWallet.users[customerId].balance + Number(payload.amount)) * 100) / 100;
    credited = true;
    note = `৳${payload.amount} credited to ${customerId} wallet`;
  }

  sandboxWallet.webhookLogs.unshift({
    delivery_id: headers['X-PayLink-Delivery'],
    event: payload.event,
    payment_id: payload.payment_id,
    order_id: payload.order_id,
    customer_id: customerId,
    amount: payload.amount,
    trx_id: payload.trx_id,
    signature_valid: sigValid,
    credited,
    note,
    received_at: Date.now(),
  });
  if (sandboxWallet.webhookLogs.length > 50) sandboxWallet.webhookLogs.pop();

  return { status: 200, body: { ok: true, credited, note, balance: sandboxWallet.users[customerId].balance } };
}

/* ------------------------------------------------------------------
   Webhook / IPN delivery engine with HMAC signing + automatic retry
------------------------------------------------------------------ */
const webhookRetryTimers = new Set();
const RETRY_DELAYS_MS = [5000, 20000, 60000]; // Up to 4 total attempts

async function sendWebhookOnce(pid, pay, userId, attempt = 1, eventType = 'payment.paid') {
  const targetUrl = pay.webhookUrl || '';
  if (!targetUrl) {
    if (eventType === 'payment.paid') {
      await fbUpdate(`/payments/${pid}`, { webhookStatus: 'none' });
    }
    return { ok: false, skipped: true, status: 0, error: 'No webhook URL configured' };
  }

  const user = (await fbGet(`/users/${userId}`)) || {};
  const safety = await assertSafeWebhookUrl(targetUrl, user.allowedDomain || '');
  if (!safety.safe) {
    if (eventType === 'payment.paid') {
      await fbUpdate(`/payments/${pid}`, {
        webhookStatus: 'failed',
        webhookAttempts: attempt,
        webhookLastCode: 0,
        webhookLastError: String(safety.error || 'Blocked URL').slice(0, 300),
      });
    }
    return { ok: false, status: 0, error: safety.error, retryable: false };
  }

  const deliveryId = 'dlv_' + crypto.randomBytes(12).toString('hex');
  const timestamp = String(Date.now());
  const payload = {
    event: eventType,
    payment_id: pid,
    order_id: pay.orderId || '',
    customer_id: pay.customerId || '',
    amount: Number(pay.amount),
    currency: 'BDT',
    trx_id: pay.trxId || '',
    sender: pay.sender || '',
    status: pay.status || 'paid',
    token: pay.token || '',
    paid_at: pay.paidAt || Date.now(),
    merchant_id: userId,
  };
  const rawBody = JSON.stringify(payload);
  const signature = signWebhookPayload(userId, timestamp, rawBody);
  const headers = {
    'Content-Type': 'application/json',
    'User-Agent': 'PayLink-Webhook/3.2',
    'X-PayLink-Event': eventType,
    'X-PayLink-Delivery': deliveryId,
    'X-PayLink-Timestamp': timestamp,
    'X-PayLink-Signature': signature,
    'Idempotency-Key': pid,
  };

  let httpCode = 0;
  let lastError = '';
  let ok = false;
  let retryable = false;

  try {
    if (safety.sandbox) {
      const r = processSandboxWebhook(payload, headers);
      httpCode = r.status;
      ok = httpCode >= 200 && httpCode < 300;
      if (!ok) lastError = r.body.error || `Sandbox HTTP ${httpCode}`;
    } else {
      const r = await fetch(safety.url, {
        method: 'POST',
        headers,
        body: rawBody,
        redirect: 'error',
        signal: AbortSignal.timeout(8000),
      });
      httpCode = r.status;
      ok = r.ok;
      if (!ok) {
        const text = await r.text().catch(() => '');
        lastError = `HTTP ${httpCode}${text ? ': ' + text.slice(0, 120) : ''}`;
        retryable = httpCode === 408 || httpCode === 429 || httpCode >= 500;
      }
    }
  } catch (e) {
    lastError = e && e.message ? String(e.message).slice(0, 200) : 'Network error';
    retryable = true;
  }

  if (eventType === 'payment.paid') {
    await fbUpdate(`/payments/${pid}`, {
      webhookStatus: ok ? 'sent' : 'failed',
      webhookAttempts: attempt,
      webhookLastCode: httpCode,
      webhookLastError: ok ? '' : lastError.slice(0, 300),
      ...(ok ? { webhookDeliveredAt: Date.now() } : {}),
    });
  }

  return { ok, status: httpCode, error: lastError, retryable, delivery_id: deliveryId, attempts: attempt };
}

function scheduleWebhookDelivery(pid, pay, userId) {
  if (!pay || !pay.webhookUrl) return;
  if (process.env.DISABLE_WEBHOOK_AUTO === 'true') return;

  const runAttempt = async (attempt) => {
    const result = await sendWebhookOnce(pid, pay, userId, attempt, 'payment.paid');
    if (result.ok || result.skipped || !result.retryable) return;
    if (attempt <= RETRY_DELAYS_MS.length && process.env.DISABLE_WEBHOOK_RETRY !== 'true') {
      const delay = RETRY_DELAYS_MS[attempt - 1];
      const timer = setTimeout(() => {
        webhookRetryTimers.delete(timer);
        runAttempt(attempt + 1).catch(() => {});
      }, delay);
      if (typeof timer.unref === 'function') timer.unref();
      webhookRetryTimers.add(timer);
    }
  };

  setImmediate(() => {
    runAttempt(1).catch(() => {});
  });
}

/* ------------------------------------------------------------------
   Atomic markPaid (targeted locks — NEVER locks entire paylink root,
   strict global + per-merchant TrxID uniqueness with full rollback!)
------------------------------------------------------------------ */
async function markPaid(pid, pay, txn, userId, txnKey) {
  const finalTrx = normalizeTrxId(txn && (txn.trxId || txn.trx_id));
  if (!finalTrx) {
    return { status: 'pending', error: 'Invalid TrxID in SMS record' };
  }

  return withLocks([`trx:${finalTrx}`, `pid:${pid}`], async () => {
    const now = Date.now();
    const expectedPaisa = toPaisa(pay.amount);
    const txnPaisa = toPaisa(txn.amount);
    if (!Number.isFinite(expectedPaisa) || expectedPaisa !== txnPaisa) {
      return { status: 'pending' };
    }

    const nonce = crypto.randomBytes(16).toString('hex');
    const secureSig = signToken(userId, pid, pay.amount, finalTrx, nonce);
    const cleanSender = normalizePhone(txn.sender || '');

    let retUrl = /^https:\/\//i.test(pay.successUrl || '') ? pay.successUrl : '';
    if (retUrl) {
      try {
        const u = new URL(retUrl);
        u.searchParams.set('payment_id', pid);
        u.searchParams.set('order_id', pay.orderId || '');
        if (pay.customerId) u.searchParams.set('customer_id', pay.customerId);
        u.searchParams.set('amount', formatAmount(pay.amount));
        u.searchParams.set('trx_id', finalTrx);
        u.searchParams.set('status', 'paid');
        u.searchParams.set('token', secureSig);
        retUrl = u.toString();
      } catch {
        retUrl = '';
      }
    }

    // Track claimed resources so we can cleanly roll back on any failure
    let claimedGlobal = false;
    let claimedMerchantTrx = false;
    let claimedTxnRow = false;

    const globalRef = db.ref(`paylink/usedTrxGlobal/${finalTrx}`);
    const merchantTrxRef = db.ref(`paylink/usedTrx/${userId}/${finalTrx}`);
    const txnRef = db.ref(`paylink/txns/${userId}/${txnKey}`);
    const payRef = db.ref(`paylink/payments/${pid}`);

    const rollback = async () => {
      try {
        if (claimedTxnRow) {
          await txnRef.transaction((old) => {
            if (!old || old.usedByPaymentId !== pid) return undefined;
            return Object.assign({}, old, { isUsed: false, usedByPaymentId: null, usedAt: null });
          });
        }
      } catch (e) {
        console.error('[rollback txn]', e.message);
      }
      try {
        if (claimedMerchantTrx) {
          await merchantTrxRef.transaction((old) => {
            if (!old || old.paymentId !== pid) return undefined;
            return null;
          });
        }
      } catch (e) {
        console.error('[rollback usedTrx]', e.message);
      }
      try {
        if (claimedGlobal) {
          await globalRef.transaction((old) => {
            if (!old || old.paymentId !== pid) return undefined;
            return null;
          });
        }
      } catch (e) {
        console.error('[rollback usedTrxGlobal]', e.message);
      }
    };

    try {
      // 1. Atomic global TrxID lock
      const gRes = await globalRef.transaction((old) => {
        if (old) return undefined; // Already used anywhere!
        return { paymentId: pid, userId, amount: Number(pay.amount), usedAt: now };
      });
      if (!gRes.committed) {
        const existing = await fbGetRaw(`/usedTrxGlobal/${finalTrx}`);
        if (existing && existing.paymentId === pid) {
          const curPay = await fbGet(`/payments/${pid}`);
          if (curPay && curPay.status === 'paid') {
            return {
              status: 'paid',
              amount: curPay.amount,
              order_id: curPay.orderId || '',
              customer_id: curPay.customerId || '',
              trx_id: curPay.trxId,
              sender: curPay.sender || '',
              token: curPay.token,
              paid_at: curPay.paidAt || 0,
              return_url: curPay.return_url || '',
              webhook_status: curPay.webhookStatus || 'none',
            };
          }
        }
        return {
          status: 'already_used',
          message: 'এই TrxID ইতিমধ্যে অন্য একটি পেমেন্টে ব্যবহৃত হয়েছে!',
        };
      }
      claimedGlobal = true;

      // 2. Atomic per-merchant TrxID lock
      const mRes = await merchantTrxRef.transaction((old) => {
        if (old) return undefined;
        return { paymentId: pid, amount: Number(pay.amount), usedAt: now };
      });
      if (!mRes.committed) {
        await rollback();
        return {
          status: 'already_used',
          message: 'এই TrxID ইতিমধ্যে অন্য একটি পেমেন্টে ব্যবহৃত হয়েছে!',
        };
      }
      claimedMerchantTrx = true;

      // 3. Atomic SMS transaction claim
      const tRes = await runExistingTransaction(txnRef, (old) => {
        if (!old || old.isUsed) return undefined;
        if (normalizeTrxId(old.trxId) !== finalTrx) return undefined;
        if (toPaisa(old.amount) !== expectedPaisa) return undefined;
        return Object.assign({}, old, {
          isUsed: true,
          usedByPaymentId: pid,
          usedAt: now,
        });
      });
      if (!tRes.committed) {
        await rollback();
        return {
          status: 'already_used',
          message: 'এই TrxID ইতিমধ্যে অন্য একটি পেমেন্টে ব্যবহৃত হয়েছে!',
        };
      }
      claimedTxnRow = true;

      // 4. Atomic payment invoice mark-as-paid
      let alreadyPaidByOther = null;
      let expiredNow = false;
      const pRes = await runExistingTransaction(payRef, (old) => {
        if (!old) return undefined;
        if (old.status === 'paid') {
          alreadyPaidByOther = old;
          return undefined;
        }
        if (old.status !== 'pending' || old.userId !== userId) return undefined;
        if (!old.expiresAt || Date.now() > old.expiresAt) {
          expiredNow = true;
          return undefined;
        }
        if (toPaisa(old.amount) !== expectedPaisa) return undefined;

        return Object.assign({}, old, {
          status: 'paid',
          trxId: finalTrx,
          sender: cleanSender,
          token: secureSig,
          return_url: retUrl,
          paidAt: now,
          webhookStatus: old.webhookUrl ? 'pending' : 'none',
          webhookAttempts: 0,
        });
      });

      if (!pRes.committed) {
        await rollback();
        if (alreadyPaidByOther) {
          return {
            status: 'paid',
            amount: alreadyPaidByOther.amount,
            order_id: alreadyPaidByOther.orderId || '',
            customer_id: alreadyPaidByOther.customerId || '',
            trx_id: alreadyPaidByOther.trxId,
            sender: alreadyPaidByOther.sender || '',
            token: alreadyPaidByOther.token,
            paid_at: alreadyPaidByOther.paidAt || 0,
            return_url: alreadyPaidByOther.return_url || '',
            webhook_status: alreadyPaidByOther.webhookStatus || 'none',
          };
        }
        if (expiredNow) {
          const latestStatus = await expirePaymentIfPending(pid);
          if (latestStatus === 'paid') {
            const curPay = await fbGet(`/payments/${pid}`);
            if (curPay && curPay.status === 'paid') {
              return {
                status: 'paid',
                amount: curPay.amount,
                order_id: curPay.orderId || '',
                customer_id: curPay.customerId || '',
                trx_id: curPay.trxId,
                sender: curPay.sender || '',
                token: curPay.token,
                paid_at: curPay.paidAt || 0,
                return_url: curPay.return_url || '',
                webhook_status: curPay.webhookStatus || 'none',
              };
            }
          }
          return { status: 'expired' };
        }
        return { status: 'pending' };
      }

      const paidSnapshot = Object.assign({}, pay, {
        status: 'paid',
        trxId: finalTrx,
        sender: cleanSender,
        token: secureSig,
        return_url: retUrl,
        paidAt: now,
        webhookStatus: pay.webhookUrl ? 'pending' : 'none',
      });

      // Automatically dispatch signed IPN/Webhook to merchant server!
      if (paidSnapshot.webhookUrl) {
        scheduleWebhookDelivery(pid, paidSnapshot, userId);
      }

      return {
        status: 'paid',
        amount: paidSnapshot.amount,
        order_id: paidSnapshot.orderId || '',
        customer_id: paidSnapshot.customerId || '',
        trx_id: finalTrx,
        sender: cleanSender,
        token: secureSig,
        paid_at: now,
        return_url: retUrl,
        webhook_status: paidSnapshot.webhookStatus,
      };
    } catch (e) {
      console.error('[markPaid]', pid, e.message);
      await rollback();
      return { status: 'pending' };
    }
  });
}

async function findByKey(key) {
  if (typeof key !== 'string' || !/^[a-zA-Z0-9_-]{8,128}$/.test(key)) return null;
  const map = await fbGet(`/apikeys/${key}`);
  if (map && map.userId) {
    const u = await fbGet(`/users/${map.userId}`);
    if (u && u.pkKey === key) return Object.assign({}, u, { id: map.userId });
  }
  return null;
}

/* ==================================================================
   API ROUTES
================================================================== */

/* ---------------- Health Check ---------------- */
app.get(['/', '/health'], (req, res, next) => {
  if (req.path === '/health') {
    return res.json({
      ok: true,
      status: 'PayLink Engine Active',
      version: '3.2.0',
      mode: IS_LOCAL_FALLBACK ? 'sandbox' : 'firebase',
    });
  }
  next();
});

/* ---------------- 1. /go Link — create payment + redirect ---------------- */
app.all(['/v1/go', '/go'], rl(60), async (req, res) => {
  const b = bodyObj(req);
  const apiKey = req.headers['x-api-key'] || req.query.key || b.key || '';
  const user = await findByKey(apiKey);
  if (!user) return res.status(401).json({ ok: false, error: 'Invalid API key' });

  const amount = Number(req.query.amount ?? b.amount);
  if (!(Number.isFinite(amount) && amount >= 1 && amount <= 100000 && Number(amount.toFixed(2)) === amount)) {
    return res.status(400).json({ ok: false, error: 'Invalid amount (1 - 100000)' });
  }

  const pid = 'pay_' + crypto.randomBytes(16).toString('hex');
  const now = Date.now();

  let orderId = req.query.order_id ?? b.order_id ?? '';
  if (typeof orderId === 'number') orderId = String(orderId);
  if (typeof orderId !== 'string' || !orderId.trim()) {
    orderId = 'ord_' + crypto.randomBytes(4).toString('hex');
  }
  orderId = orderId.trim();
  if (orderId.length > 100) {
    return res.status(400).json({ ok: false, error: 'Invalid order_id (সর্বোচ্চ ১০০ অক্ষর)' });
  }

  let customerId = req.query.customer_id ?? b.customer_id ?? req.query.user_id ?? b.user_id ?? '';
  if (typeof customerId === 'number') customerId = String(customerId);
  if (typeof customerId !== 'string') customerId = '';
  customerId = customerId.trim();
  if (customerId.length > 100) {
    return res.status(400).json({ ok: false, error: 'Invalid customer_id (সর্বোচ্চ ১০০ অক্ষর)' });
  }

  let successUrl = req.query.success_url ?? b.success_url ?? user.successUrl ?? '';
  if (typeof successUrl !== 'string') successUrl = '';
  successUrl = successUrl.trim();
  if (successUrl.length > 500) {
    return res.status(400).json({ ok: false, error: 'Invalid success_url' });
  }

  let webhookUrl = req.query.webhook_url ?? b.webhook_url ?? req.query.ipn_url ?? b.ipn_url ?? user.webhookUrl ?? '';
  if (typeof webhookUrl !== 'string') webhookUrl = '';
  webhookUrl = webhookUrl.trim();
  if (webhookUrl.length > 500) {
    return res.status(400).json({ ok: false, error: 'Invalid webhook_url' });
  }

  const bkashNumber = normalizePhone(user.bkashNumber);
  if (!bkashNumber) {
    return res.status(400).json({ ok: false, error: 'Invalid wallet number configured on merchant' });
  }

  if (successUrl) {
    try {
      const u = new URL(successUrl);
      if (u.protocol !== 'https:' || !isDomainAllowed(u.hostname, user.allowedDomain)) {
        throw new Error('domain');
      }
    } catch {
      return res.status(400).json({ ok: false, error: 'Invalid return URL' });
    }
  }

  if (webhookUrl && !(SANDBOX_MODE && webhookUrl === SANDBOX_WEBHOOK_SENTINEL)) {
    try {
      const wu = new URL(webhookUrl);
      const whHost = wu.hostname.toLowerCase().replace(/^\[|\]$/g, '');
      if (
        wu.protocol !== 'https:' ||
        wu.username ||
        wu.password ||
        whHost === 'localhost' ||
        whHost.endsWith('.local') ||
        whHost.endsWith('.internal') ||
        whHost.endsWith('.localhost') ||
        (net.isIP(whHost) && isPrivateIp(whHost)) ||
        !isDomainAllowed(whHost, user.allowedDomain)
      ) {
        throw new Error('webhook domain');
      }
    } catch {
      return res.status(400).json({ ok: false, error: 'Invalid webhook URL' });
    }
  }

  const payData = {
    id: pid,
    payment_id: pid,
    userId: user.id,
    merchant_name: String(user.name || 'Shop').slice(0, 120),
    merchantLogo: String(user.merchantLogo || '').slice(0, 500),
    template: user.template === 'bkash_v1' ? 'bkash_v1' : 'classic',
    bkashNumber,
    skipTrx: !!user.skipTrx,
    orderId,
    customerId,
    amount,
    successUrl,
    webhookUrl,
    webhookStatus: webhookUrl ? 'pending' : 'none',
    webhookAttempts: 0,
    status: 'pending',
    createdAt: now,
    expiresAt: now + PAY_TTL,
  };

  if (!(await fbSet(`/payments/${pid}`, payData))) return res.sendStatus(503);

  const siteUrl = (process.env.SITE_URL || process.env.RENDER_EXTERNAL_URL || '').replace(/\/$/, '');
  const location = `${siteUrl}/pay/${encodeURIComponent(pid)}`;

  if (req.query.format === 'json' || b.format === 'json') {
    return res.status(201).json({
      ok: true,
      payment_id: pid,
      order_id: orderId,
      amount,
      expires_at: payData.expiresAt,
      checkout_url: location,
    });
  }

  res.writeHead(302, { Location: location });
  res.end();
});

/* ---------------- 2. Checkout Info ---------------- */
app.get('/checkout/:id', rl(180), async (req, res) => {
  const pid = req.params.id;
  if (!/^[\w-]{1,90}$/.test(pid)) return res.sendStatus(400);
  const pay = await fbGet(`/payments/${pid}`);
  if (!pay || !pay.id) return res.status(404).json({ error: 'Payment not found' });

  // Lazily mark expired invoices in DB atomically so concurrent 'paid' updates are never overwritten
  let status = pay.status || 'pending';
  if (status === 'pending' && (!pay.expiresAt || Date.now() > pay.expiresAt)) {
    status = await expirePaymentIfPending(pid);
  }

  const user = pay.userId ? (await fbGet(`/users/${pay.userId}`)) || {} : {};
  res.json({
    payment_id: pay.id || pid,
    order_id: pay.orderId || '',
    customer_id: pay.customerId || '',
    amount: pay.amount,
    status,
    merchant_name: pay.merchant_name || user.name || 'Shop',
    template: pay.template || user.template || 'classic',
    merchant_logo: pay.merchantLogo || user.merchantLogo || '',
    bkash_number: pay.bkashNumber || user.bkashNumber || '',
    skipTrx: !!pay.skipTrx, // Use invoice snapshot (never weaken existing invoice)
    locked_sender: pay.lockedSender || '',
    timer_started: !!pay.timerStarted,
    created_at: pay.createdAt || 0,
    expires_at: pay.expiresAt || 0,
    server_time: Date.now(),
    return_url: status === 'paid' ? (pay.return_url || pay.successUrl || '') : (pay.successUrl || ''),
    ...(status === 'paid'
      ? {
          trx_id: pay.trxId || '',
          token: pay.token || '',
          paid_at: pay.paidAt || 0,
          webhook_status: pay.webhookStatus || 'none',
        }
      : {}),
  });
});

/* ---------------- 2b. One-time Checking Timer Start + Sender Lock ---------------- */
app.post('/checkout/:id/start', rl(60), async (req, res) => {
  const pid = req.params.id;
  if (!/^[\w-]{1,90}$/.test(pid)) return res.sendStatus(400);
  const b = bodyObj(req);

  const pay = await fbGet(`/payments/${pid}`);
  if (!pay || !pay.id) return res.status(404).json({ error: 'ইনভয়েস পাওয়া যায়নি!' });

  const now = Date.now();
  if (pay.status === 'paid') {
    return res.json({
      status: 'paid',
      amount: pay.amount,
      order_id: pay.orderId || '',
      trx_id: pay.trxId || '',
      return_url: pay.return_url || '',
      server_time: now,
    });
  }
  if (!pay.expiresAt || now > pay.expiresAt || pay.status === 'expired') {
    const latest = pay.status !== 'expired' ? await expirePaymentIfPending(pid) : 'expired';
    if (latest === 'paid') {
      const fresh = await fbGet(`/payments/${pid}`);
      if (fresh && fresh.status === 'paid') {
        return res.json({
          status: 'paid',
          amount: fresh.amount,
          order_id: fresh.orderId || '',
          trx_id: fresh.trxId || '',
          return_url: fresh.return_url || '',
          server_time: Date.now(),
        });
      }
    }
    return res.json({ status: 'expired', server_time: Date.now() });
  }

  const cleanSender = normalizePhone(b.sender_number || '');
  let senderMismatch = false;
  const txRes = await runExistingTransaction(db.ref(`paylink/payments/${pid}`), (old) => {
    if (!old || old.status !== 'pending') return undefined;
    const txNow = Date.now();
    if (old.expiresAt && txNow > old.expiresAt) return undefined;
    const next = Object.assign({}, old);
    let changed = false;
    if (!old.timerStarted) {
      next.timerStarted = true;
      next.startedAt = txNow;
      next.expiresAt = txNow + PAY_TTL;
      changed = true;
    }
    if (old.skipTrx && cleanSender) {
      if (old.lockedSender && old.lockedSender !== cleanSender) {
        senderMismatch = true;
        return changed ? next : undefined;
      }
      if (!old.lockedSender) {
        next.lockedSender = cleanSender;
        changed = true;
      }
    }
    return changed ? next : undefined;
  });

  const cur = (txRes.snapshot && typeof txRes.snapshot.val === 'function' ? txRes.snapshot.val() : null) || pay;
  if (senderMismatch || (cur.skipTrx && cur.lockedSender && cleanSender && cur.lockedSender !== cleanSender)) {
    return res.json({
      status: 'sender_locked',
      message: 'এই ইনভয়েসের প্রেরক নম্বর ইতিমধ্যে লক করা আছে এবং পরিবর্তন করা যাবে না।',
      locked_sender: cur.lockedSender || '',
      expires_at: cur.expiresAt || pay.expiresAt,
      timer_started: !!cur.timerStarted,
      server_time: Date.now(),
    });
  }
  if (cur.status === 'paid') {
    return res.json({
      status: 'paid',
      amount: cur.amount,
      order_id: cur.orderId || '',
      trx_id: cur.trxId || '',
      return_url: cur.return_url || '',
      server_time: Date.now(),
    });
  }
  res.json({
    status: cur.status || 'pending',
    expires_at: cur.expiresAt || pay.expiresAt,
    locked_sender: cur.lockedSender || '',
    timer_started: !!cur.timerStarted,
    server_time: Date.now(),
  });
});

/* ---------------- 3. Live Matching Engine (auto-check & duplicate-proof) ---------------- */
app.all('/checkout/:id/live_check', rl(180), async (req, res) => {
  const pid = req.params.id;
  if (!/^[\w-]{1,90}$/.test(pid)) return res.sendStatus(400);
  const b = bodyObj(req);

  const pay = await fbGet(`/payments/${pid}`);
  if (!pay || !pay.id) return res.status(404).json({ error: 'ইনভয়েস পাওয়া যায়নি!' });

  if (pay.status === 'paid') {
    return res.json({
      status: 'paid',
      amount: pay.amount,
      order_id: pay.orderId || '',
      customer_id: pay.customerId || '',
      trx_id: pay.trxId,
      sender: pay.sender || '',
      token: pay.token,
      paid_at: pay.paidAt || 0,
      return_url: pay.return_url || '',
      webhook_status: pay.webhookStatus || 'none',
      server_time: Date.now(),
    });
  }

  if (!pay.expiresAt || Date.now() > pay.expiresAt) {
    const latestStatus = pay.status !== 'expired' ? await expirePaymentIfPending(pid) : 'expired';
    if (latestStatus === 'paid') {
      const freshPay = await fbGet(`/payments/${pid}`);
      if (freshPay && freshPay.status === 'paid') {
        return res.json({
          status: 'paid',
          amount: freshPay.amount,
          order_id: freshPay.orderId || '',
          customer_id: freshPay.customerId || '',
          trx_id: freshPay.trxId,
          sender: freshPay.sender || '',
          token: freshPay.token,
          paid_at: freshPay.paidAt || 0,
          return_url: freshPay.return_url || '',
          webhook_status: freshPay.webhookStatus || 'none',
          server_time: Date.now(),
        });
      }
    }
    return res.json({ status: 'expired', server_time: Date.now() });
  }

  const userId = pay.userId || '';
  const requiredPaisa = toPaisa(pay.amount);

  const rawTrxInput = String(b.trx_id ?? req.query.trx_id ?? '').trim();
  const rawSenderInput = String(b.sender_number ?? req.query.sender_number ?? '').trim();

  let trx = normalizeTrxId(rawTrxInput);
  let senderFilter = normalizePhone(rawSenderInput);

  // If user put a phone number into trx_id field while skipTrx is enabled, handle cleanly
  if (pay.skipTrx && !senderFilter && rawTrxInput) {
    const maybePhone = normalizePhone(rawTrxInput);
    if (maybePhone) {
      senderFilter = maybePhone;
      trx = '';
    }
  }

  // Lock the first sender number on skipTrx invoices so a caller cannot swap or try
  // different numbers on the same invoice to claim someone else's payment.
  if (pay.skipTrx && !trx && senderFilter) {
    const locked = await lockSenderIfUnset(pid, senderFilter);
    if (locked && locked !== senderFilter) {
      return res.json({
        status: 'sender_locked',
        message: 'এই ইনভয়েসের প্রেরক নম্বর ইতিমধ্যে লক করা আছে এবং পরিবর্তন করা যাবে না।',
        locked_sender: locked,
        server_time: Date.now(),
      });
    }
    if (locked) senderFilter = locked;
  } else if (pay.skipTrx && pay.lockedSender && senderFilter && pay.lockedSender !== senderFilter) {
    return res.json({
      status: 'sender_locked',
      message: 'এই ইনভয়েসের প্রেরক নম্বর ইতিমধ্যে লক করা আছে এবং পরিবর্তন করা যাবে না।',
      locked_sender: pay.lockedSender,
      server_time: Date.now(),
    });
  }

  // If user explicitly provided a TrxID that has ALREADY been used on another payment, report clearly
  if (trx) {
    const [globalUsed, merchantUsed] = await Promise.all([
      fbGetRaw(`/usedTrxGlobal/${trx}`),
      fbGetRaw(`/usedTrx/${userId}/${trx}`),
    ]);
    if (
      (globalUsed && globalUsed.paymentId !== pid) ||
      (merchantUsed && merchantUsed.paymentId !== pid)
    ) {
      return res.json({
        status: 'already_used',
        message: 'এই TrxID ইতিমধ্যে অন্য একটি পেমেন্টে ব্যবহৃত হয়েছে!',
        server_time: Date.now(),
      });
    }
  }

  // On the 3-step template (bkash_v1), SMS checking only runs inside the 5-minute
  // window after the user enters the final checking page (POST /checkout/:id/start).
  if (pay.template === 'bkash_v1' && (!pay.timerStarted || !Number(pay.startedAt))) {
    return res.json({
      status: 'pending',
      message: 'চেকিং টাইমার এখনো শুরু হয়নি — প্রথমে নম্বর দিয়ে CONFIRM করুন।',
      expires_at: pay.expiresAt,
      server_time: Date.now(),
    });
  }

  // Wait for input if neither valid TrxID nor valid skipTrx sender is supplied
  if (!trx && !(pay.skipTrx && senderFilter)) {
    return res.json({
      status: 'pending',
      message: pay.skipTrx
        ? 'প্রেরকের নম্বর অথবা TrxID দিয়ে অপেক্ষা করা হচ্ছে...'
        : 'TrxID দিয়ে অপেক্ষা করা হচ্ছে...',
      expires_at: pay.expiresAt,
      server_time: Date.now(),
    });
  }

  const merchantTxns = (await fbGet(`/txns/${userId}`)) || {};
  const sortedTxns = Object.entries(merchantTxns).sort(
    ([, a], [, b]) =>
      (Number(a && a.receivedAt) || normalizeTs(a && a.timestamp)) -
      (Number(b && b.receivedAt) || normalizeTs(b && b.timestamp))
  );
  const now = Date.now();
  const hasStrictTimer = Boolean(pay.timerStarted && Number(pay.startedAt) > 0);
  const timerStartMs = hasStrictTimer ? Number(pay.startedAt) : 0;
  const timerEndMs = Number(pay.expiresAt) || now;

  // If ANY row (including legacy pre-upgrade MD5 records) already consumed this TrxID,
  // block immediately so a replayed row with isUsed:false can never match.
  if (trx) {
    const anyUsed = sortedTxns.some(
      ([, row]) => row && row.isUsed && normalizeTrxId(row.trxId) === trx
    );
    if (anyUsed) {
      return res.json({
        status: 'already_used',
        message: 'এই TrxID ইতিমধ্যে অন্য একটি পেমেন্টে ব্যবহৃত হয়েছে!',
        server_time: now,
      });
    }
  }

  let matchedAlreadyUsed = false;

  for (const [key, row] of sortedTxns) {
    if (!row || !row.trxId) continue;
    const rowTrx = normalizeTrxId(row.trxId);
    if (!rowTrx) continue;

    // If caller submitted this exact TrxID and it is already consumed, tell them clearly
    if (trx && rowTrx === trx && row.isUsed) {
      matchedAlreadyUsed = true;
      continue;
    }

    if (row.isUsed) continue;
    if (toPaisa(row.amount) !== requiredPaisa) continue;

    const rawPhoneTs = Number(row.timestamp);
    const phoneTs = normalizeTs(row.timestamp);
    const serverReceivedAt =
      Number.isFinite(Number(row.receivedAt)) && Number(row.receivedAt) > 0
        ? Number(row.receivedAt)
        : phoneTs;

    if (hasStrictTimer) {
      // Strict 5-minute checking window: ignore ANY SMS that arrived on the server
      // even 1ms before the timer started, or after the timer expired.
      if (serverReceivedAt < timerStartMs || serverReceivedAt > timerEndMs) {
        continue;
      }
      // Also ignore stale offline SMS whose phone timestamp is clearly before the timer started
      if (Number.isFinite(rawPhoneTs) && rawPhoneTs > 0 && phoneTs < timerStartMs - CLOCK_SKEW_BEFORE_MS) {
        continue;
      }
    } else {
      if (
        phoneTs < (pay.createdAt || now) - CLOCK_SKEW_BEFORE_MS ||
        phoneTs > now + CLOCK_SKEW_AFTER_MS ||
        now - phoneTs > FIVE_MIN
      ) {
        continue;
      }
    }

    const rowSender = normalizePhone(row.sender);
    const matched = trx
      ? rowTrx === trx
      : pay.skipTrx && senderFilter && rowSender === senderFilter;
    if (!matched) continue;

    const result = await markPaid(pid, pay, Object.assign({}, row, { trxId: rowTrx, sender: rowSender }), userId, key);
    return res.json(Object.assign({}, result, { server_time: Date.now() }));
  }

  if (matchedAlreadyUsed) {
    return res.json({
      status: 'already_used',
      message: 'এই TrxID ইতিমধ্যে অন্য একটি পেমেন্টে ব্যবহৃত হয়েছে!',
      server_time: Date.now(),
    });
  }

  res.json({
    status: 'pending',
    message: 'SMS মেলানো হচ্ছে...',
    expires_at: pay.expiresAt,
    server_time: Date.now(),
  });
});

/* ---------------- 4. Secure SMS Webhook (Android SMS Reader App) ---------------- */
app.post('/v1/webhook_sms', rl(120), async (req, res) => {
  const body = bodyObj(req);
  const apiKeyInput = body.api_key || req.headers['x-api-key'] || '';
  const deviceIdInput = body.device_id;
  const message = body.message;
  const sender = body.sender;
  const smsId = body.sms_id === undefined || body.sms_id === null ? '' : body.sms_id;

  const user = await findByKey(apiKeyInput);
  if (!user) return res.status(403).json({ ok: false, error: 'Invalid API Key!' });

  if (
    typeof sender !== 'string' ||
    sender.length > 30 ||
    typeof deviceIdInput !== 'string' ||
    !deviceIdInput.trim() ||
    deviceIdInput.length > 200 ||
    typeof message !== 'string' ||
    !message.trim() ||
    message.length > 3000 ||
    (smsId !== '' && (typeof smsId !== 'string' || smsId.length > 100)) ||
    (body.mode !== undefined && (typeof body.mode !== 'string' || body.mode.length > 20))
  ) {
    return res.status(400).json({ ok: false, error: 'Invalid or empty SMS payload' });
  }

  const cleanDeviceId = deviceIdInput.trim();

  // Atomic device binding (prevents first-SMS race condition)
  const devRef = db.ref(`paylink/users/${user.id}/deviceId`);
  const devResult = await devRef.transaction((old) => {
    if (!old) return cleanDeviceId;
    if (old === cleanDeviceId) return undefined;
    return undefined;
  });
  if (!devResult.committed) {
    const currentDevice =
      devResult.snapshot && typeof devResult.snapshot.val === 'function'
        ? devResult.snapshot.val()
        : await fbGetRaw(`/users/${user.id}/deviceId`);
    if (currentDevice && currentDevice !== cleanDeviceId) {
      return res.status(403).json({ ok: false, error: 'Security Alert: Unauthorized Device ID!' });
    }
  }

  if (!isCreditSms(message)) {
    return res.status(400).json({ ok: false, error: 'Unsupported credit SMS' });
  }

  const amt = parseAmount(message);
  const trxId = parseTrx(message);
  if (!amt || !trxId) {
    return res.status(400).json({ ok: false, error: 'Unsupported credit SMS' });
  }

  // sms_id deduplication runs AFTER validation so corrected retries aren't swallowed
  let smsDedupRef = null;
  if (smsId) {
    const smsKey = sha256Hex(smsId);
    smsDedupRef = db.ref(`paylink/usedSms/${user.id}/${smsKey}`);
    const smsDedupRes = await smsDedupRef.transaction((old) =>
      old ? undefined : { receivedAt: Date.now() }
    );
    if (!smsDedupRes.committed) {
      return res.json({ ok: true, duplicate: true, message: 'Duplicate sms_id ignored' });
    }
  }

  const cleanSender = parseSenderPhone(message, sender);
  const txnId = 'txn_' + sha256Hex(trxId);

  // Backward-compatibility check: ignore replayed SMS if a legacy pre-upgrade
  // MD5-keyed txn record already exists in Firebase for this TrxID.
  const legacyTxnId = 'txn_' + crypto.createHash('md5').update(trxId).digest('hex');
  const legacyRow = await fbGetRaw(`/txns/${user.id}/${legacyTxnId}`);
  if (legacyRow) {
    return res.json({
      ok: true,
      duplicate: true,
      trx_id: trxId,
      parsed_amount: amt,
      message: 'Duplicate TrxID SMS ignored (legacy record exists)',
    });
  }

  let committed = false;
  try {
    const tRes = await db.ref(`paylink/txns/${user.id}/${txnId}`).transaction((old) =>
      old
        ? undefined
        : {
            id: txnId,
            sender: cleanSender,
            amount: amt,
            trxId,
            raw_message: message,
            device_id: cleanDeviceId,
            mode: body.mode || 'unknown',
            timestamp: normalizeTs(body.timestamp),
            receivedAt: Date.now(),
            isUsed: false,
          }
    );
    committed = tRes.committed;
  } catch (e) {
    if (smsDedupRef) {
      await smsDedupRef.set(null).catch(() => {});
    }
    console.error('[webhook_sms]', e.message);
    return res.sendStatus(503);
  }

  if (!committed) {
    return res.json({
      ok: true,
      duplicate: true,
      trx_id: trxId,
      parsed_amount: amt,
      message: 'Duplicate TrxID SMS ignored',
    });
  }

  res.json({
    ok: true,
    duplicate: false,
    trx_id: trxId,
    sender: cleanSender,
    parsed_amount: amt,
    message: 'SMS successfully stored to Firebase',
  });
});

/* ---------------- 5. Payment History API ---------------- */
app.get('/v1/history', rl(60), async (req, res) => {
  const apiKey = req.headers['x-api-key'] || req.query.key || '';
  const user = await findByKey(apiKey);
  if (!user) return res.status(401).json({ ok: false, error: 'Invalid API key' });

  let snap;
  try {
    snap = await db
      .ref('paylink/payments')
      .orderByChild('userId')
      .equalTo(user.id)
      .once('value');
  } catch (e) {
    console.error('[history]', e.message);
    return res.status(503).json({ ok: false, error: 'Database error' });
  }
  const allPay = snap.val() || {};
  const merchantPays = [];

  const now = Date.now();
  const expireUpdates = [];

  for (const [pid, pay] of Object.entries(allPay)) {
    if (pay && pay.userId === user.id) {
      const isOverdue = pay.status === 'pending' && (!pay.expiresAt || now > pay.expiresAt);
      if (isOverdue) {
        expireUpdates.push(expirePaymentIfPending(pay.id || pid));
      }
      merchantPays.push({
        payment_id: pay.id || pid,
        order_id: pay.orderId || '',
        customer_id: pay.customerId || '',
        amount: pay.amount,
        status: isOverdue ? 'expired' : pay.status || 'pending',
        trx_id: pay.trxId || null,
        sender: pay.sender || null,
        webhook_status: pay.webhookStatus || 'none',
        webhook_attempts: pay.webhookAttempts || 0,
        webhook_last_code: pay.webhookLastCode || null,
        webhook_last_error: pay.webhookLastError || null,
        paid_at: pay.paidAt || null,
        created_at: pay.createdAt || null,
      });
    }
  }

  if (expireUpdates.length) {
    Promise.allSettled(expireUpdates).catch(() => {});
  }

  merchantPays.sort((a, b) => (b.created_at || 0) - (a.created_at || 0));

  const totalPaidAmount = merchantPays
    .filter((p) => p.status === 'paid')
    .reduce((sum, p) => sum + Number(p.amount || 0), 0);

  const reqLimit = Number(req.query.limit);
  const limit = Number.isFinite(reqLimit) && reqLimit > 0 ? Math.min(Math.floor(reqLimit), 500) : 200;

  res.json({
    ok: true,
    merchant: user.name,
    total_payments: merchantPays.length,
    total_paid_amount: Math.round(totalPaidAmount * 100) / 100,
    history: merchantPays.slice(0, limit),
  });
});

/* ---------------- 5b. Single Payment Details (API key auth) ---------------- */
app.get('/v1/payment/:id', rl(120), async (req, res) => {
  const apiKey = req.headers['x-api-key'] || req.query.key || '';
  const user = await findByKey(apiKey);
  if (!user) return res.status(401).json({ ok: false, error: 'Invalid API key' });

  const pid = req.params.id;
  if (!/^[\w-]{1,90}$/.test(pid)) return res.status(400).json({ ok: false, error: 'Invalid payment_id' });

  const pay = await fbGet(`/payments/${pid}`);
  if (!pay || !pay.id || pay.userId !== user.id) {
    return res.status(404).json({ ok: false, error: 'Payment not found' });
  }

  let status = pay.status || 'pending';
  if (status === 'pending' && (!pay.expiresAt || Date.now() > pay.expiresAt)) {
    status = await expirePaymentIfPending(pid);
  }

  res.json({
    ok: true,
    payment_id: pay.id,
    order_id: pay.orderId || '',
    customer_id: pay.customerId || '',
    amount: pay.amount,
    status,
    trx_id: pay.trxId || null,
    sender: pay.sender || null,
    paid_at: pay.paidAt || null,
    created_at: pay.createdAt || null,
    webhook_status: pay.webhookStatus || 'none',
    webhook_attempts: pay.webhookAttempts || 0,
    webhook_last_code: pay.webhookLastCode || null,
    webhook_last_error: pay.webhookLastError || null,
    webhook_delivered_at: pay.webhookDeliveredAt || null,
  });
});

/* ---------------- 6. Token Validation ---------------- */
app.all(['/v1/validate_token', '/validate_token'], rl(120), async (req, res) => {
  const b = bodyObj(req);
  const pid = req.query.payment_id ?? b.payment_id ?? '';
  const token = req.query.token ?? b.token ?? '';

  if (
    typeof pid !== 'string' ||
    !/^[\w-]{1,90}$/.test(pid) ||
    typeof token !== 'string' ||
    !token ||
    token.length > 200
  ) {
    return res.status(400).json({
      ok: false,
      valid: false,
      error: 'payment_id এবং token দিন',
    });
  }

  const pay = await fbGet(`/payments/${pid}`);
  if (!pay || !pay.id) {
    return res.status(404).json({ ok: false, valid: false, error: 'Payment not found' });
  }
  if (pay.status !== 'paid' || !pay.token) {
    return res.json({ ok: true, valid: false, status: pay.status || 'pending' });
  }

  const idx = token.lastIndexOf('_');
  if (idx <= 0) {
    return res.json({ ok: true, valid: false, status: pay.status });
  }
  const nonce = token.slice(idx + 1);
  const expected = signToken(pay.userId, pid, pay.amount, pay.trxId, nonce);
  const expectedLegacy = signTokenLegacy(pay.userId, pid, pay.amount, pay.trxId, nonce);

  const valid =
    safeEqual(token, pay.token) &&
    (safeEqual(expected, token) || safeEqual(expectedLegacy, token));

  res.json({
    ok: true,
    valid,
    payment_id: pid,
    order_id: pay.orderId || '',
    customer_id: pay.customerId || '',
    amount: pay.amount,
    trx_id: pay.trxId || null,
    sender: pay.sender || null,
    paid_at: pay.paidAt || null,
    status: pay.status,
    webhook_status: pay.webhookStatus || 'none',
  });
});

/* ---------------- 7. Webhook secret / test / retry ---------------- */
app.get('/v1/webhook_secret', rl(30), async (req, res) => {
  const apiKey = req.headers['x-api-key'] || req.query.key || '';
  const user = await findByKey(apiKey);
  if (!user) return res.status(401).json({ ok: false, error: 'Invalid API key' });

  res.json({
    ok: true,
    webhook_secret: getWebhookSecret(user.id),
    webhook_url: user.webhookUrl || '',
    signature_header: 'X-PayLink-Signature',
    algorithm: 'HMAC-SHA256 of "<X-PayLink-Timestamp>.<rawBody>" prefixed with "sha256="',
  });
});

app.post('/v1/webhook/retry', rl(30), async (req, res) => {
  const b = bodyObj(req);
  const apiKey = req.headers['x-api-key'] || req.query.key || b.key || '';
  const user = await findByKey(apiKey);
  if (!user) return res.status(401).json({ ok: false, error: 'Invalid API key' });

  const pid = b.payment_id || req.query.payment_id || '';
  if (typeof pid !== 'string' || !/^[\w-]{1,90}$/.test(pid)) {
    return res.status(400).json({ ok: false, error: 'Invalid payment_id' });
  }

  const pay = await fbGet(`/payments/${pid}`);
  if (!pay || !pay.id || pay.userId !== user.id) {
    return res.status(404).json({ ok: false, error: 'Payment not found' });
  }
  if (pay.status !== 'paid') {
    return res.status(400).json({ ok: false, error: 'Only paid payments can trigger webhooks' });
  }

  const webhookUrl = pay.webhookUrl || user.webhookUrl || '';
  if (!webhookUrl) {
    return res.status(400).json({ ok: false, error: 'No webhook URL configured' });
  }

  const nextAttempt = (Number(pay.webhookAttempts) || 0) + 1;
  const result = await sendWebhookOnce(
    pid,
    Object.assign({}, pay, { webhookUrl }),
    user.id,
    nextAttempt,
    'payment.paid'
  );

  res.json({ ok: result.ok, result });
});

app.post('/v1/webhook/test', rl(20), async (req, res) => {
  const b = bodyObj(req);
  const apiKey = req.headers['x-api-key'] || req.query.key || b.key || '';
  const user = await findByKey(apiKey);
  if (!user) return res.status(401).json({ ok: false, error: 'Invalid API key' });

  const rawWebhook = b.webhook_url ?? user.webhookUrl ?? '';
  const webhookUrl = typeof rawWebhook === 'string' ? rawWebhook.trim() : '';
  if (!webhookUrl) {
    return res.status(400).json({ ok: false, error: 'No webhook URL configured' });
  }

  const result = await sendWebhookOnce(
    'pay_test_' + crypto.randomBytes(6).toString('hex'),
    {
      webhookUrl,
      orderId: 'TEST_ORDER',
      customerId: 'user_1001',
      amount: 1,
      trxId: 'TESTTRX001',
      sender: '01700000000',
      status: 'paid',
      token: 'test_token',
      paidAt: Date.now(),
    },
    user.id,
    1,
    'payment.test'
  );
  res.json({ ok: result.ok, result });
});

/* ---------------- 8. Device binding reset ---------------- */
app.all(['/v1/reset_device', '/reset_device'], rl(10), async (req, res) => {
  const b = bodyObj(req);
  const apiKey = req.headers['x-api-key'] || req.query.key || b.key || '';
  const user = await findByKey(apiKey);
  if (!user) return res.status(401).json({ ok: false, error: 'Invalid API key' });

  if (!(await fbSet(`/users/${user.id}/deviceId`, null))) return res.sendStatus(503);
  res.json({
    ok: true,
    message: 'Device binding cleared. পরবর্তী SMS থেকে নতুন ডিভাইস বাইন্ড হবে।',
  });
});

/* ---------------- 9. Sandbox endpoints (only active in sandbox/local mode) ---------------- */
if (SANDBOX_MODE) {
  app.get('/sandbox/state', rl(120), async (req, res) => {
    const snap = await db
      .ref('paylink/payments')
      .orderByChild('userId')
      .equalTo(SANDBOX_MERCHANT_ID)
      .once('value');
    const pays = Object.values(snap.val() || {})
      .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
      .slice(0, 20);
    const txns = Object.values((await fbGet(`/txns/${SANDBOX_MERCHANT_ID}`)) || {})
      .sort((a, b) => (b.receivedAt || 0) - (a.receivedAt || 0))
      .slice(0, 20);
    const merchant = await fbGet(`/users/${SANDBOX_MERCHANT_ID}`);

    res.json({
      ok: true,
      sandbox: true,
      api_key: merchant.pkKey || SANDBOX_API_KEY,
      bkash_number: merchant.bkashNumber || '01700000000',
      skipTrx: !!merchant.skipTrx,
      wallet_users: Object.values(sandboxWallet.users),
      webhook_logs: sandboxWallet.webhookLogs,
      payments: pays,
      txns,
    });
  });

  app.post('/sandbox/settings', rl(60), async (req, res) => {
    const b = bodyObj(req);
    const patch = {};
    if (typeof b.skipTrx === 'boolean') patch.skipTrx = b.skipTrx;
    if (b.template === 'classic' || b.template === 'bkash_v1') patch.template = b.template;
    if (typeof b.name === 'string' && b.name.trim()) patch.name = b.name.trim().slice(0, 120);
    await fbUpdate(`/users/${SANDBOX_MERCHANT_ID}`, patch);
    res.json({ ok: true, updated: patch });
  });

  app.post('/sandbox/reset', rl(20), async (req, res) => {
    sandboxWallet.users = {
      user_1001: { id: 'user_1001', name: 'রহিম আহমেদ (Demo User)', balance: 0 },
      user_1002: { id: 'user_1002', name: 'করিম ইসলাম (Demo User)', balance: 250 },
    };
    sandboxWallet.creditedPayments.clear();
    sandboxWallet.creditedTrxIds.clear();
    sandboxWallet.webhookLogs = [];
    await fbSet('/payments', {});
    await fbSet('/txns', {});
    await fbSet('/usedTrx', {});
    await fbSet('/usedTrxGlobal', {});
    await fbSet('/usedSms', {});
    await fbSet(`/users/${SANDBOX_MERCHANT_ID}/deviceId`, '');
    res.json({ ok: true });
  });
}

/* ==================================================================
   CLEAN PROFESSIONAL ROUTES + STATIC FILES
================================================================== */
const PUBLIC_DIR = path.join(__dirname, 'public');
const sendPage = (file) => (req, res) => {
  res.setHeader('Cache-Control', 'no-cache');
  res.sendFile(path.join(PUBLIC_DIR, file));
};

app.get(['/login', '/register', '/dashboard', '/merchant'], sendPage('merchant.html'));
app.get('/docs', sendPage('docs.html'));
app.get(['/demo', '/sandbox'], sendPage('demo.html'));
app.get('/pay', sendPage('pay.html'));
app.get('/pay/:id', async (req, res) => {
  const pid = req.params.id;
  if (!/^[\w-]{1,90}$/.test(pid)) {
    return res.status(404).sendFile(path.join(PUBLIC_DIR, '404.html'));
  }
  res.setHeader('Cache-Control', 'no-cache');
  if (req.query.classic !== '1') {
    try {
      const pay = await fbGet(`/payments/${pid}`);
      const user = pay && pay.userId ? await fbGet(`/users/${pay.userId}`) : null;
      const tpl = (pay && pay.template) || (user && user.template) || 'classic';
      if (tpl === 'bkash_v1' || tpl === 'bkashv1') {
        return res.sendFile(path.join(PUBLIC_DIR, 'bkashv1.html'));
      }
    } catch {
      // Fall through to classic checkout page
    }
  }
  res.sendFile(path.join(PUBLIC_DIR, 'pay.html'));
});

app.use(
  express.static(PUBLIC_DIR, {
    extensions: ['html'],
    setHeaders: (res, filePath) => {
      if (filePath.endsWith('.html')) res.setHeader('Cache-Control', 'no-cache');
    },
  })
);

app.use((req, res) => {
  res.status(404).sendFile(path.join(PUBLIC_DIR, '404.html'));
});

/* Background auto-expiry sweeper: flips overdue pending invoices to 'expired' in DB every 60s */
async function expireOverduePayments() {
  try {
    const snap = await db
      .ref('paylink/payments')
      .orderByChild('status')
      .equalTo('pending')
      .once('value');
    const pending = snap.val() || {};
    const now = Date.now();
    for (const [pid, pay] of Object.entries(pending)) {
      if (pay && pay.status === 'pending' && (!pay.expiresAt || now > pay.expiresAt)) {
        await expirePaymentIfPending(pay.id || pid);
      }
    }
  } catch (e) {
    console.error('[expireSweeper]', e.message);
  }
}

const PORT = process.env.PORT || 3000;
if (require.main === module) {
  const sweepTimer = setInterval(() => {
    expireOverduePayments().catch(() => {});
  }, 60 * 1000);
  if (typeof sweepTimer.unref === 'function') sweepTimer.unref();

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`✅ PayLink v3.2 running on http://0.0.0.0:${PORT}`);
  });
}

module.exports = app;
