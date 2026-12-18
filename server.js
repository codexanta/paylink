const express = require('express');
const crypto = require('crypto');
const path = require('path');
const admin = require('firebase-admin');
const { rateLimit } = require('express-rate-limit');
const app = express();
if(!process.env.TOKEN_SECRET || process.env.TOKEN_SECRET.length<32)throw Error('Set TOKEN_SECRET (32+ chars)');

/* Render-এ থাকায় প্রতিটি client-এর আলাদা IP বোঝার জন্য বাধ্যতামূলক (না হলে সব request একই IP ধরা হয়) */
app.set('trust proxy', 1);
app.disable('x-powered-by');

/* Security headers — clickjacking, MIME-sniffing, injection ইত্যাদি রোধ */
app.use((req,res,next)=>{
  res.set('Referrer-Policy','no-referrer');
  res.set('Cache-Control','no-store');
  res.set('X-Content-Type-Options','nosniff');
  res.set('X-Frame-Options','DENY');
  res.set('Content-Security-Policy',"frame-ancestors 'none'; base-uri 'self'; object-src 'none'; form-action 'self'");
  res.set('Permissions-Policy','camera=(), microphone=(), geolocation=()');
  res.set('Strict-Transport-Security','max-age=31536000; includeSubDomains');
  next();
});

app.use(express.json());
app.use(express.urlencoded({ extended: true }));

/* ------------------------------------------------------------------
   CORS — একই ডোমেইন থেকে সার্ভ হচ্ছে, তাই normally লাগবে না।
   ভবিষ্যতে frontend আলাদা ডোমেইনে রাখলে ALLOWED_ORIGINS দিন।
------------------------------------------------------------------ */
const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS || '')
  .split(',').map(s => s.trim()).filter(Boolean);

app.use((req, res, next) => {
  const origin = req.headers.origin;
  if (origin && ALLOWED_ORIGINS.includes(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,PATCH,OPTIONS');
    res.setHeader('Access-Control-Allow-Headers',
      'Content-Type,X-API-Key,X-License-Key,Authorization');
  }
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});

/* ------------------------------------------------------------------
   পুরনো লিংক backward compatibility:
   InfinityFree era এর /api.php/v1/go বা /api/v1/go লিংকেও কাজ করবে
   (শুধু /api বা /api.php পরে / বা ? বা শেষ থাকলে — /apiary ইত্যাদি ছোঁবে না)
------------------------------------------------------------------ */
app.use((req, res, next) => {
  req.url = req.url.replace(/^\/api(?:\.php)?(?=\/|$|\?)/, '');
  if (req.url === '' || req.url.startsWith('?')) req.url = '/' + req.url;
  next();
});

/* ------------------------------------------------------------------
   Rate limiting — brute-force / spam / DoS রোধ।
   RATE_LIMIT=off দিলে বন্ধ (শুধু টেস্টের জন্য)।
   RATE_LIMIT_MAX দিলে সব route-এর limit ওই নম্বরে override হবে।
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
    handler: (req, res) => res.status(429).json({
      ok: false,
      error: 'অনেক বেশি request পাঠানো হয়েছে। কিছুক্ষণ পর আবার চেষ্টা করুন।'
    })
  });
}
app.use(rl(300)); // সাধারণ সীমা — সব request (static সহ)

/* ------------------------------------------------------------------
   Firebase Admin SDK — security rules bypass করে।
   Service account: Render env var FIREBASE_SERVICE_ACCOUNT (JSON string)
   বা GOOGLE_APPLICATION_CREDENTIALS (secret file path)
   বা প্রজেক্ট ফোল্ডারে serviceAccountKey.json
------------------------------------------------------------------ */
if (!admin.apps.length) {
  let credential;
  if (process.env.FIREBASE_SERVICE_ACCOUNT) {
    credential = admin.credential.cert(JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT));
  } else if (process.env.GOOGLE_APPLICATION_CREDENTIALS) {
    credential = admin.credential.applicationDefault();
  } else {
    try {
      credential = admin.credential.cert(require('./serviceAccountKey.json'));
    } catch (e) {
      console.error('❌ Firebase service account পাওয়া যাচ্ছে না!');
      console.error('   Render → Environment → FIREBASE_SERVICE_ACCOUNT = (serviceAccountKey.json এর পুরো কনটেন্ট)');
      console.error('   অথবা GOOGLE_APPLICATION_CREDENTIALS = (secret file path) দিন।');
      process.exit(1);
    }
  }
  admin.initializeApp({
    credential,
    databaseURL: process.env.RTDB_URL || 'https://fifa-score-e40b2-default-rtdb.firebaseio.com'
  });
}

const db = admin.database();
const PAY_TTL = 300000;          // পেমেন্ট ইনভয়েস ৫ মিনিট
const FIVE_MIN = 5 * 60 * 1000;  // SMS ম্যাচিং উইন্ডো
const SMS_FUTURE_TOLERANCE = 30000;

/* ---------------- Firebase helpers (error log সহ) ---------------- */
async function fbGet(path, strict = false) {
  try {
    const s = await db.ref(`paylink${path}`).once('value');
    return s.val() || {};
  } catch (e) {
    console.error('[fbGet]', path, e.message);
    // A failed security-policy lookup must not be mistaken for an empty allowlist.
    return strict ? null : {};
  }
}
async function fbSet(path, data) {
  try { await db.ref(`paylink${path}`).set(data); return true; }
  catch (e) { console.error('[fbSet]', path, e.message); return false; }
}
async function fbUpdate(path, data) {
  try { await db.ref(`paylink${path}`).update(data); return true; }
  catch (e) { console.error('[fbUpdate]', path, e.message); return false; }
}

/* ---------------- HMAC token (validate_token এর জন্য) ---------------- */
function signToken(userId, pid, amount, trx, nonce) {
  const secretKey = process.env.TOKEN_SECRET + userId;
  return crypto.createHmac('sha256', secretKey)
    .update(`${pid}|${amount}|${trx}|${nonce}`).digest('hex') + '_' + nonce;
}
function signCancelToken(pid, userId) {
  return crypto.createHmac('sha256', process.env.TOKEN_SECRET)
    .update(`cancel|${pid}|${userId || ''}`).digest('hex');
}
function safeEqual(a, b) {
  const ba = Buffer.from(String(a)), bb = Buffer.from(String(b));
  return ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
}
function cryptoHash(str) {
  return crypto.createHash('md5').update(str).digest('hex');
}

/* ---------------- SMS/টাকার amount পার্সিং ---------------- */
function parseAmount(message) {
  // bKash: "Tk 150.00" / Nagad: "BDT 150" / কিছু অ্যাপ: "৳150"
  const m = String(message).match(
    /(?:Tk\.?|টাকা|amount|BDT|৳)[\s.:]*([0-9,]+(?:\.[0-9]{1,2})?)/ui);
  return m ? parseFloat(m[1].replace(/,/g, '')) : 0;
}
function parseTrx(message) {
  const m = String(message).match(/(?:TrxID|TxnID|Trx ID|Trx ID)[\s.:]*([A-Z0-9]{8,12})/ui);
  return m ? m[1].toUpperCase() : ('SMS_' + Math.random().toString(36).substring(2, 10));
}
// অ্যান্ড্রয়েড অ্যাপ seconds বা milliseconds-এ timestamp পাঠায়।
// Missing/invalid timestamp কখনো Date.now() বানানো হবে না — তা old-SMS bypass-এর রাস্তা.
function normalizeTs(v) {
  if (v === undefined || v === null || v === '') return 0;
  if (typeof v === 'string' && !/^\d+(?:\.\d+)?$/.test(v.trim())) {
    const parsed = Date.parse(v);
    return Number.isFinite(parsed) ? parsed : 0;
  }
  let ts = Number(v);
  if (!Number.isFinite(ts) || ts <= 0) return 0;
  if (ts < 1e12) ts *= 1000;   // seconds → ms
  return ts;
}
function paymentCreatedAt(pay) {
  // Older invoices may use created_at and/or seconds instead of createdAt/ms.
  return normalizeTs(pay && (pay.createdAt || pay.created_at));
}
function paymentExpiresAt(pay) {
  // Keep legacy expiry values usable, but never invent an expiry when absent.
  return normalizeTs(pay && (pay.expiresAt || pay.expires_at));
}
function smsTimestampError(ts, now = Date.now()) {
  if (!ts) return 'Valid SMS timestamp required';
  if (ts < now - FIVE_MIN) return 'SMS is older than 5 minutes';
  if (ts > now + SMS_FUTURE_TOLERANCE) return 'Invalid SMS timestamp';
  return '';
}

function parseHttpsUrl(value) {
  if (typeof value !== 'string' || !value.trim()) return null;
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || !url.hostname || url.username || url.password) return null;
    return url;
  } catch { return null; }
}
function normalizedAllowedDomain(value) {
  if (value === undefined || value === null || value === '') return '';
  try {
    const raw = String(value);
    const domainUrl = new URL(raw.includes('://') ? raw : 'https://' + raw);
    if (domainUrl.protocol !== 'https:' || !domainUrl.hostname || domainUrl.username || domainUrl.password) return null;
    return domainUrl.hostname.toLowerCase();
  } catch { return null; }
}
function isAllowedReturnUrl(value, allowedDomain) {
  const url = parseHttpsUrl(value);
  const allowed = normalizedAllowedDomain(allowedDomain);
  if (!url || allowed === null) return false;
  // An empty allowlist preserves the existing merchant API behaviour. When a
  // merchant configures a domain lock, every return URL must match it exactly.
  return !allowed || url.hostname.toLowerCase() === allowed;
}
function paymentReturnUrl(pay, user) {
  if (user === null) return '';
  const candidate = pay.return_url || pay.successUrl || (user && user.successUrl) || '';
  const allowedDomain = user && user.allowedDomain !== undefined
    ? user.allowedDomain : pay.allowedDomain;
  if (!isAllowedReturnUrl(candidate, allowedDomain)) return '';
  return parseHttpsUrl(candidate).toString();
}

/* ---------------- পেমেন্ট paid মার্ক করা (live_check ও autoMatch দুটোই ব্যবহার করে) ---------------- */
async function markPaid(pid, pay, txn, userId, txnKey) {
  const finalTrx = txn.trxId || txn.trx_id ||
    ('AUTO_' + Math.random().toString(36).substring(2, 10));

  

  const nonce = crypto.randomBytes(16).toString('hex');
  const secureSig = signToken(userId, pid, parseFloat(pay.amount), finalTrx, nonce);

  let retUrl = '';
  const user = pay.userId ? await fbGet(`/users/${pay.userId}`, true) : {};
  const allowedDomain = user && user.allowedDomain !== undefined
    ? user.allowedDomain : pay.allowedDomain;
  const returnUrl = user !== null && isAllowedReturnUrl(pay.successUrl, allowedDomain)
    ? parseHttpsUrl(pay.successUrl) : null;
  if (returnUrl) {
    returnUrl.searchParams.set('payment_id', pid);
    returnUrl.searchParams.set('order_id', pay.orderId || pay.order_id || '');
    returnUrl.searchParams.set('amount', String(pay.amount));
    returnUrl.searchParams.set('trx_id', finalTrx);
    returnUrl.searchParams.set('status', 'paid');
    returnUrl.searchParams.set('token', secureSig);
    retUrl = returnUrl.toString();
  }

  try{
    const result=await db.ref('paylink').transaction(root=>{
      if(root===null)return;
      const p=root.payments?.[pid], t=root.txns?.[userId]?.[txnKey];
      const expiresAt=paymentExpiresAt(p), txnTrx=t&&(t.trxId||t.trx_id);
      if(!p||!t||t.isUsed||p.status!=='pending'||p.userId!==userId||!expiresAt||expiresAt<=Date.now()||Number(t.amount)!==Number(p.amount)||txnTrx!==finalTrx)return;
      const createdAt=paymentCreatedAt(p), ts=normalizeTs(t&&t.timestamp);
      if(!createdAt)return;
      // Commit-এর সময়ও আবার যাচাই — old/future SMS বা expired invoice paid হবে না.
      if(!ts||ts<createdAt-1000||ts>Date.now()+SMS_FUTURE_TOLERANCE||Date.now()-ts>FIVE_MIN||ts>expiresAt)return;
      t.isUsed=true;Object.assign(p,{status:'paid',trxId:finalTrx,token:secureSig,return_url:retUrl});return root;
    });if(!result.committed||!result.snapshot.exists())return {status:'pending'};
  }catch{return {status:'pending'}}
  return {
    status: 'paid', amount: pay.amount,
    trx_id: finalTrx, token: secureSig, return_url: retUrl
  };
}

async function findByKey(key) {
  if(typeof key!=='string'|| !/^[a-zA-Z0-9_-]{8,128}$/.test(key))return null;
  const map = await fbGet(`/apikeys/${key}`);
  if (map && map.userId) {
    const u = await fbGet(`/users/${map.userId}`);
    if (u && u.pkKey===key) return Object.assign({}, u, { id: map.userId });
  }
  return null;
}

/* ==================================================================
   API ROUTES
================================================================== */

/* ---------------- Health Check ---------------- */
app.get(['/', '/health'], (req, res, next) => {
  // "/" টা static index.html serve করবে (নিচে), শুধু /health JSON দেবে
  if (req.path === '/health') return res.json({ ok: true, status: 'PayLink Engine Active' });
  next();
});

/* ---------------- 1. Payment creation ---------------- */
async function createPayment(user, input, defaultOrderId = '') {
  input = input || {};
  const amount = Number(input.amount);
  if (!Number.isFinite(amount) || amount < 1 || amount > 100000 || Number(amount.toFixed(2)) !== amount) {
    return { status: 400, error: 'Invalid amount' };
  }

  let orderId = input.order_id ?? defaultOrderId ?? '';
  if (typeof orderId === 'number') orderId = String(orderId);
  if (typeof orderId !== 'string' || !orderId.trim()) orderId = 'ord_' + Math.random().toString(36).substring(2, 8);
  orderId = orderId.trim();
  if (orderId.length > 100) return { status: 400, error: 'Invalid order_id (সর্বোচ্চ ১০০ অক্ষর)' };

  let successUrl = input.success_url ?? user.successUrl ?? '';
  if (typeof successUrl !== 'string') successUrl = '';
  if (successUrl.length > 500) return { status: 400, error: 'Invalid success_url' };

  const requestedTemplate = String(user.template || 'classic');
  const safeTemplate = /^[a-zA-Z0-9_-]{1,50}$/.test(requestedTemplate) ? requestedTemplate : 'classic';
  const pid = 'pay_' + crypto.randomBytes(16).toString('hex');
  const now = Date.now();
  const payData = {
    id: pid,
    payment_id: pid,
    userId: user.id,
    merchant_name: String(user.name || 'Shop').slice(0, 120),
    merchantLogo: String(user.merchantLogo || '').slice(0, 500),
    template: safeTemplate,
    bkashNumber: String(user.bkashNumber || ''),
    skipTrx: user.skipTrx === true,
    orderId,
    amount,
    successUrl,
    status: 'pending',
    createdAt: now,
    expiresAt: now + PAY_TTL
  };

  if (!/^01[3-9]\d{8}$/.test(payData.bkashNumber)) return { status: 400, error: 'Invalid wallet' };
  if (payData.successUrl && !isAllowedReturnUrl(payData.successUrl, user.allowedDomain)) {
    return { status: 400, error: 'Invalid return URL' };
  }
  if (!await fbSet(`/payments/${pid}`, payData)) return { status: 503, error: 'Database error' };
  return { pid, payData };
}

app.all(['/v1/go', '/go'], rl(60), async (req, res) => {
  const body = req.body || {};
  const apiKey = req.headers['x-api-key'] || req.query.key || body.key || '';
  const user = await findByKey(apiKey);
  if (!user) return res.status(401).json({ ok: false, error: 'Invalid API key' });
  const result = await createPayment(user, {
    amount: req.query.amount ?? body.amount,
    order_id: req.query.order_id ?? body.order_id,
    success_url: req.query.success_url ?? body.success_url
  });
  if (result.error) return res.status(result.status).json({ ok: false, error: result.error });

  // Keep the go-link redirect same-origin. Environment variables must never
  // turn this endpoint into an arbitrary external redirect.
  res.writeHead(302, { Location: `/pay.html?p=${encodeURIComponent(result.pid)}` });
  res.end();
});

/* Dashboard test links use this JSON endpoint instead of writing RTDB directly. */
app.post('/v1/payments', rl(60), async (req, res) => {
  const body = req.body || {};
  const user = await findByKey(req.headers['x-api-key'] || body.api_key || '');
  if (!user) return res.status(401).json({ ok: false, error: 'Invalid API key' });
  const result = await createPayment(user, {
    amount: body.amount,
    order_id: body.order_id || `TEST_${Date.now()}`,
    success_url: body.success_url
  });
  if (result.error) return res.status(result.status).json({ ok: false, error: result.error });
  res.status(201).json({
    ok: true,
    payment_id: result.pid,
    checkout_url: `/pay.html?p=${encodeURIComponent(result.pid)}`
  });
});

/* ---------------- 2. Checkout Info ---------------- */
app.get('/checkout/:id', async (req, res) => {
  const pid=req.params.id;if(!/^[\w-]{1,90}$/.test(pid))return res.sendStatus(400);
  const pay = await fbGet(`/payments/${pid}`);
  if (!pay || !pay.id) return res.status(404).json({ error: 'Payment not found' });

  const user = pay.userId ? await fbGet(`/users/${pay.userId}`, true) : {};
  const returnUrl = paymentReturnUrl(pay, user);

  res.json({
    payment_id: pay.id || pid,
    order_id: pay.orderId || '',
    amount: pay.amount,
    status: pay.status || 'pending',
    merchant_name: pay.merchant_name || user?.name || 'Shop',
    template: pay.template || 'classic', merchant_logo: pay.merchantLogo || user?.merchantLogo || '',
    bkash_number: pay.bkashNumber || user?.bkashNumber || '',
    skipTrx: pay.skipTrx === true,
    expires_at: paymentExpiresAt(pay),
    return_url: returnUrl,
    // Checkout page-এর cancel button শুধু এই signed token দিয়ে server-side cancel করতে পারবে.
    cancel_token: signCancelToken(pay.id || pid, pay.userId || '')
  });
});

/* Checkout-এর cancel action — সরাসরি Firebase write নয়, server-side transaction। */
app.post('/checkout/:id/cancel', rl(30), async (req, res) => {
  const pid = req.params.id;
  if (!/^[\w-]{1,90}$/.test(pid)) return res.status(400).json({ ok: false, error: 'Invalid payment_id' });
  const pay = await fbGet(`/payments/${pid}`);
  if (!pay || !pay.id) return res.status(404).json({ ok: false, error: 'Payment not found' });
  if (pay.status === 'paid') return res.status(409).json({ ok: false, error: 'Paid payment cannot be canceled' });

  const token = String((req.body && req.body.token) || req.query.token || '');
  const expected = signCancelToken(pid, pay.userId || '');
  if (!token || !safeEqual(token, expected)) return res.status(403).json({ ok: false, error: 'Invalid cancel token' });
  if (pay.status === 'canceled') return res.json({ ok: true, status: 'canceled' });

  try {
    const result = await db.ref(`paylink/payments/${pid}`).transaction(current => {
      if (!current || current.status === 'paid') return;
      if (current.status !== 'pending' && current.status !== 'canceled') return;
      return Object.assign({}, current, { status: 'canceled', canceledAt: Date.now() });
    });
    if (!result.committed) return res.status(409).json({ ok: false, error: 'Payment state changed' });
  } catch (e) {
    console.error('[cancel]', e.message);
    return res.sendStatus(503);
  }
  res.json({ ok: true, status: 'canceled' });
});

/* ---------------- 3. Live Matching Engine (৫ মিনিট SMS expiry) ---------------- */
app.all('/checkout/:id/live_check', rl(90), async (req, res) => {
  const pid=req.params.id;if(!/^[\w-]{1,90}$/.test(pid))return res.sendStatus(400);
  const pay = await fbGet(`/payments/${pid}`);
  if (!pay || !pay.id) return res.status(404).json({ error: 'ইনভয়েস পাওয়া যায়নি!' });

  if (pay.status === 'paid') {
    const user = pay.userId ? await fbGet(`/users/${pay.userId}`, true) : {};
    return res.json({
      status: 'paid', amount: pay.amount, trx_id: pay.trxId,
      token: pay.token, return_url: paymentReturnUrl(pay, user)
    });
  }
  if (pay.status === 'canceled') return res.json({ status: 'canceled' });
  if (pay.status && pay.status !== 'pending') return res.json({ status: pay.status });

  const userId = pay.userId || '';
  const requiredAmount = parseFloat(pay.amount);
  const body = req.body || {};
  const senderFilter = String(body.sender_number || req.query.sender_number || '')
    .replace(/[^0-9]/g, '').slice(-11);

  const createdAt = paymentCreatedAt(pay), expiresAt = paymentExpiresAt(pay);
  if(!createdAt||!expiresAt||Date.now()>=expiresAt)return res.json({status:'expired'});
  const trx=String(body.trx_id||req.query.trx_id||'').trim().toUpperCase();
  const merchantTxns=(await fbGet(`/txns/${userId}`))||{};
  for(const [key,row] of Object.entries(merchantTxns)){
    const rowTrx=row&&(row.trxId||row.trx_id);
    if(!row||row.isUsed||!rowTrx||Number(row.amount)!==requiredAmount)continue;
    const ts=normalizeTs(row.timestamp);
    if(!ts||ts<createdAt-1000||ts>Date.now()+SMS_FUTURE_TOLERANCE||Date.now()-ts>FIVE_MIN||ts>expiresAt)continue;
    if(trx?trx!==rowTrx:(pay.skipTrx!==true||!/^01[3-9]\d{8}$/.test(senderFilter)||senderFilter!==row.sender))continue;
    const result = await markPaid(pid, pay, row, userId, key);
    return res.json(result);
  }

  res.json({ status: 'pending', message: 'SMS মেলানো হচ্ছে...' });
});

/* ---------------- 4. Secure App Webhook (SMS Reader App) ---------------- */
app.post('/v1/webhook_sms', rl(60), async (req, res) => {
  const body = req.body || {};
  const apiKeyInput = body.api_key || '';
  const deviceIdInput = body.device_id || '';
  const message = body.message || '';
  const sender = body.sender || '';
  const smsId = body.sms_id || '';

  const user = await findByKey(apiKeyInput);
  if (!user) return res.status(403).json({ ok: false, error: 'Invalid API Key!' });

  if(typeof sender!=='string'||sender.length>30||
     typeof deviceIdInput!=='string'||!deviceIdInput||deviceIdInput.length>200||
     typeof message!=='string'||!message||message.length>3000||
     (smsId!==''&&(typeof smsId!=='string'||smsId.length>100))||
     (body.mode!==undefined&&(typeof body.mode!=='string'||body.mode.length>20)))
    return res.status(400).json({ ok: false, error: 'Empty message body' });

  const amt = parseAmount(message);
  const trxId = parseTrx(message);
  if(!amt||trxId.startsWith('SMS_')||!/(received|cash in|cash-in|পেয়েছেন|প্রাপ্ত)/i.test(message))return res.status(400).json({error:'Unsupported credit SMS'});

  // APK already sends timestamp (seconds বা ms)। Missing/invalid/5-min-old/future SMS reject —
  // device bind বা database write-এর আগে, যাতে invalid request কোনো state change না করে.
  const timestamp = normalizeTs(body.timestamp);
  const timestampError = smsTimestampError(timestamp);
  if (timestampError) return res.status(400).json({ ok: false, error: timestampError });

  // ডিভাইস আইডি বাইন্ডিং (প্রথম valid SMS ডিভাইস বাইন্ড করে)
  const registeredDeviceId = user.deviceId || '';
  if (registeredDeviceId === '') {
    if(!await fbSet(`/users/${user.id}/deviceId`, deviceIdInput))return res.sendStatus(503);
  } else if (registeredDeviceId !== deviceIdInput) {
    return res.status(403).json({ ok: false, error: 'Security Alert: Unauthorized Device ID!' });
  }

  const cleanSender=(message.match(/(?:from|sender)\s*:?\s*(?:\+?88)?(01\d{9})/i)?.[1]||sender.replace(/\D/g,'').slice(-11));
  const txnId='txn_'+cryptoHash(trxId);
  try {
    const result = await db.ref(`paylink/txns/${user.id}`).transaction(current => {
      const txns = current && typeof current === 'object' ? { ...current } : {};
      if (txns[txnId]) return;
      if (smsId && Object.values(txns).some(row => row && row.sms_id === smsId)) return;
      txns[txnId] = {
        id: txnId,
        sender: cleanSender,
        amount: amt,
        trxId: trxId,
        sms_id: smsId || '',
        raw_message: message,
        device_id: deviceIdInput,
        mode: body.mode || 'unknown',
        timestamp,
        isUsed: false
      };
      return txns;
    });
    if (!result.committed) return res.json({ ok: true, message: 'Duplicate SMS already stored', parsed_amount: amt });
  } catch(e) { return res.sendStatus(503); }

  res.json({ ok: true, message: 'SMS successfully stored to Firebase', parsed_amount: amt });
});

/* ---------------- 5. Payment History API ---------------- */
app.get('/v1/history', rl(30), async (req, res) => {
  const apiKey = req.headers['x-api-key'] || req.query.key || '';
  const user = await findByKey(apiKey);
  if (!user) return res.status(401).json({ ok: false, error: 'Invalid API key' });

  // শুধু এই merchant-এর payments (indexed query — পুরো tree আর পড়তে হবে না)
  let snap;
  try {
    snap = await db.ref('paylink/payments')
      .orderByChild('userId').equalTo(user.id).once('value');
  } catch (e) {
    console.error('[history]', e.message);
    return res.status(503).json({ ok: false, error: 'Database error' });
  }
  const allPay = snap.val() || {};
  const merchantPays = [];

  for (const [pid, pay] of Object.entries(allPay)) {
    if (pay && pay.userId === user.id) {
      merchantPays.push({
        payment_id: pay.id || pid,
        order_id: pay.orderId || '',
        amount: pay.amount,
        status: pay.status || 'pending',
        trx_id: pay.trxId || null,
        created_at: paymentCreatedAt(pay) || null
      });
    }
  }

  res.json({
    ok: true,
    merchant: user.name,
    total_payments: merchantPays.length,
    history: merchantPays.sort((a, b) => (b.created_at || 0) - (a.created_at || 0))
  });
});

/* ---------------- 6. Token Validation ---------------- */
app.all(['/v1/validate_token', '/validate_token'], rl(120), async (req, res) => {
  const pid = req.query.payment_id || (req.body && req.body.payment_id) || '';
  const token = req.query.token || (req.body && req.body.token) || '';
  if(typeof pid!=='string'|| !/^[\w-]{1,90}$/.test(pid)|| !token) {
    return res.status(400).json({ ok: false, valid: false, error: 'payment_id এবং token দিন' });
  }

  const pay = await fbGet(`/payments/${pid}`);
  if (!pay || !pay.id) return res.status(404).json({ ok: false, valid: false, error: 'Payment not found' });
  if (pay.status !== 'paid' || !pay.token) {
    return res.json({ ok: true, valid: false, status: pay.status || 'pending' });
  }

  const nonce = String(token).split('_').pop();
  const expected = signToken(pay.userId, pid, parseFloat(pay.amount), pay.trxId, nonce);

  res.json({
    ok: true,
    valid: safeEqual(expected, token) && safeEqual(token,pay.token),
    payment_id: pid,
    amount: pay.amount,
    trx_id: pay.trxId || null,
    status: pay.status
  });
});

/* ---------------- 7. Device binding reset ---------------- */
app.all(['/v1/reset_device', '/reset_device'], rl(10), async (req, res) => {
  const apiKey = req.headers['x-api-key'] || req.query.key || (req.body && req.body.key) || '';
  const user = await findByKey(apiKey);
  if (!user) return res.status(401).json({ ok: false, error: 'Invalid API key' });

  if(!await fbSet(`/users/${user.id}/deviceId`, null))return res.sendStatus(503);
  res.json({ ok: true, message: 'Device binding cleared. পরবর্তী SMS থেকে নতুন ডিভাইস বাইন্ড হবে।' });
});

/* ==================================================================
   STATIC FILES + clean merchant routes
================================================================== */
// Hash router নয় — /merchant/login, /merchant/register, /merchant/dashboard directly serve হবে.
const merchantFile = path.join(__dirname, 'public', 'merchant.html');
app.get([
  '/merchant', '/merchant/', '/merchant/login', '/merchant/login/',
  '/merchant/register', '/merchant/register/', '/merchant/dashboard', '/merchant/dashboard/'
], (req, res) => res.sendFile(merchantFile));

app.use(express.static(path.join(__dirname, 'public'), {
  extensions: ['html'],
  setHeaders: (res, filePath) => {
    if (filePath.endsWith('.html') || filePath.endsWith('config.js')) res.setHeader('Cache-Control', 'no-cache');
  }
}));

/* অজানা path → 404.html */
app.use((req, res) => {
  res.status(404).sendFile(path.join(__dirname, 'public', '404.html'));
});

const PORT=process.env.PORT||3000;
if(require.main===module)app.listen(PORT,'0.0.0.0');module.exports=app;
