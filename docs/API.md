# PayLink API Documentation (v3.2 — Fixed & Hardened)

## ১. প্রধান পরিবর্তনসমূহ (Bug Fixes)
1. **ডুপ্লিকেট TrxID সম্পূর্ণ ব্লক:** Global + Per-merchant atomic lock (`usedTrxGlobal` ও `usedTrx`) এবং SHA-256 হ্যাশিং। একই TrxID দিয়ে কখনোই দ্বিতীয় পেমেন্ট সফল হবে না।
2. **লাইভ অটো-চেক পেমেন্ট পেজ:** `/pay/{payment_id}` প্রতি ১.৫ সেকেন্ডে অটোমেটিক SMS যাচাই করে, মেয়াদ কাউন্টডাউন দেখায় এবং সফল হলে অটো-রিডাইরেক্ট করে।
3. **সইকৃত Webhook / IPN ডেলিভারি:** পেমেন্ট সফল হলেই PayLink নিজে থেকেই মার্চেন্টের `webhookUrl`-এ `X-PayLink-Signature` (HMAC-SHA256) সহ `POST` পাঠায় এবং ব্যর্থ হলে স্বয়ংক্রিয়ভাবে retry করে।

## ২. মূল Endpoints

- `GET /health` — সার্ভার ও মোড চেক
- `GET|POST /v1/go` — পেমেন্ট তৈরি (`key`/`X-API-Key`, `amount`, `order_id`, `customer_id`, `success_url`, `webhook_url`, ঐচ্ছিক `format=json`)
- `GET /checkout/:id` — চেকআউট তথ্য
- `POST /checkout/:id/live_check` — লাইভ যাচাই (`trx_id` অথবা `sender_number`) — `pending` | `paid` | `already_used` | `expired`
- `POST /v1/webhook_sms` — অ্যান্ড্রয়েড SMS Reader App থেকে SMS গ্রহণ (bKash, Nagad, Rocket, Upay — ইংরেজি ও বাংলা; outgoing/debit SMS স্বয়ংক্রিয়ভাবে বাতিল)
- `GET /v1/history` — মার্চেন্ট পেমেন্ট হিস্ট্রি ও `total_paid_amount`
- `GET /v1/payment/:id` — নির্দিষ্ট পেমেন্টের বিস্তারিত ও IPN ডেলিভারি স্ট্যাটাস
- `POST /v1/validate_token` — HMAC টোকেন যাচাই
- `GET /v1/webhook_secret` — আপনার মার্চেন্ট `webhook_secret` পান (`X-PayLink-Signature` যাচাইয়ের জন্য)
- `POST /v1/webhook/retry` — ব্যর্থ ওয়েবহুক পুনরায় পাঠান (`{ "payment_id": "pay_..." }`)
- `POST /v1/webhook/test` — টেস্ট সইকৃত IPN পাঠান
- `POST /v1/reset_device` — SMS অ্যাপের ডিভাইস বাইন্ডিং রিসেট করুন

## ৩. মার্চেন্ট ওয়েবসাইটে ইউজারের ওয়ালেটে টাকা যোগ করার উদাহরণ

### PHP (`ipn_listener.php`)
```php
<?php
$secret = getenv('PAYLINK_WEBHOOK_SECRET'); // ড্যাশবোর্ড -> অ্যাপ সংযোগ থেকে নিন
$raw = file_get_contents('php://input');
$ts = $_SERVER['HTTP_X_PAYLINK_TIMESTAMP'] ?? '';
$sig = $_SERVER['HTTP_X_PAYLINK_SIGNATURE'] ?? '';

$expected = 'sha256=' . hash_hmac('sha256', $ts . '.' . $raw, $secret);
if (!hash_equals($expected, $sig)) {
  http_response_code(401);
  exit('Invalid signature');
}

$data = json_decode($raw, true);
if (($data['event'] ?? '') !== 'payment.paid' || ($data['status'] ?? '') !== 'paid') {
  http_response_code(200);
  exit('Ignored');
}

// আপনার ডাটাবেজে payment_id ও trx_id দুটোই UNIQUE রাখুন (idempotent credit)
$paymentId = $data['payment_id'];
$trxId = $data['trx_id'];
$customerId = $data['customer_id'];
$amount = (float)$data['amount'];

// উদাহরণ: DB transaction-এ চেক করুন আগে credit হয়েছে কি না, না হলে wallet += $amount
http_response_code(200);
echo json_encode(['ok' => true]);
```

### Node.js (Express)
```js
const crypto = require('crypto');

app.post('/paylink-ipn', express.raw({ type: 'application/json' }), async (req, res) => {
  const secret = process.env.PAYLINK_WEBHOOK_SECRET;
  const ts = req.get('X-PayLink-Timestamp') || '';
  const sig = req.get('X-PayLink-Signature') || '';
  const expected = 'sha256=' + crypto.createHmac('sha256', secret)
    .update(`${ts}.${req.body.toString('utf8')}`).digest('hex');

  if (sig.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) {
    return res.status(401).json({ ok: false });
  }

  const event = JSON.parse(req.body.toString('utf8'));
  if (event.event === 'payment.paid' && event.status === 'paid') {
    // Check uniqueness of event.payment_id and event.trx_id in your DB, then credit event.customer_id wallet
  }
  res.json({ ok: true });
});
```

## ৪. Firebase Realtime Database Rules
`firebase-rules.json`-এর সম্পূর্ণ `paylink` অংশ Firebase Console → Realtime Database → Rules-এ Publish করুন। নতুন `usedTrx`, `usedTrxGlobal`, ও `usedSms` নোডগুলো client থেকে সম্পূর্ণ লক করা আছে (শুধু সার্ভারের Firebase Admin SDK লিখতে পারবে)।

## ৫. যেকোনো AI দিয়ে ওয়েবসাইটে PayLink যুক্ত করার প্রম্পট
`/docs` পেজটি খুলে **"📋 প্রম্পট কপি করুন"** বাটনে ক্লিক করুন — আপনার লাইভ ডোমেইনসহ সম্পূর্ণ প্রম্পট কপি হয়ে যাবে। সেই প্রম্পট যেকোনো AI-কে দিলে সে পেমেন্ট তৈরি, HMAC-স্বাক্ষরিত IPN ওয়েবহুক, ইডেমপোটেন্ট ইউজার ওয়ালেট ক্রেডিট, `/v1/validate_token` রিটার্ন ভেরিফিকেশন এবং PayLink ড্যাশবোর্ডের সঠিক সেটিংস চেকলিস্ট তৈরি করে দেবে।

