# PayLink — Developer API Documentation

PayLink একটি payment-link gateway: আপনার সাইট থেকে লিংক তৈরি করুন → ক্রেতা বিকাশ/নগদে টাকা পাঠাবে → SMS Reader App থেকে অটো যাচাই → আপনার সাইটে token সহ ফেরত → আপনার সার্ভার token validate করে পণ্য ছাড়বে।

সব endpoint **একই origin**-এ আছে (frontend + backend একসাথে)। কোনো proxy বা CORS কনফিগার করতে হবে না।

---

## ১. Base URL

```
https://YOUR-APP.onrender.com
```

সব request-এ **HTTPS** ব্যবহার করুন। পুরনো লিংক হিসেবে `/api.php/v1/...` বা `/api/v1/...` পাথও এখনো কাজ করে (backward compatible)।

---

## ২. Authentication — API Key

প্রতিটি মার্চেন্টের একটি secret API Key থাকে (`pk_live_...` / `pk_test_...`), যা **মার্চেন্ট ড্যাশবোর্ড → অ্যাপ সংযোগ** সেকশনে পাওয়া যায়।

**প্রথাগত (নিরাপদ) পদ্ধতি — header:**

```http
X-API-Key: pk_live_xxxxxxxxxxxxxxxx
```

**বিকল্প (backward compatible) — query param:**

```
GET /v1/history?key=pk_live_xxxxxxxxxxxxxxxx
```

> ⚠️ **সম্ভব হলে সবসময় header ব্যবহার করুন।** URL-এ key পাঠালে সার্ভার access log, browser history ও Referer header-এ যেতে পারে।
> কোনো key চুরি হলে ড্যাশবোর্ডে **"রিজেনারেট"** বাটন চেপে নতুন key নিন — পুরনো key সঙ্গে সঙ্গে বাতিল হয়। **রিজেনারেট করলে অ্যাপে নতুন key বসাতে হবে।**

---

## ৩. Rate Limits

| Endpoint | সীমা (প্রতি IP) |
| --- | --- |
| `GET|POST /v1/go` | ৬০ / মিনিট |
| `POST /v1/payments` | ৬০ / মিনিট |
| `POST /checkout/:id/live_check` | ৯০ / মিনিট |
| `POST /checkout/:id/cancel` | ৩০ / মিনিট |
| `POST /v1/webhook_sms` | ৬০ / মিনিট |
| `GET /v1/history` | ৩০ / মিনিট |
| `POST /v1/validate_token` | ১২০ / মিনিট |
| `POST /v1/reset_device` | ১০ / মিনিট |
| বাকি সব (static সহ) | ৩০০ / মিনিট |

সীমা ছাড়ালে:

```json
HTTP 429
{ "ok": false, "error": "অনেক বেশি request পাঠানো হয়েছে। কিছুক্ষণ পর আবার চেষ্টা করুন।" }
```

---

## ৪. Endpoints

### 4.1 Health Check

```http
GET /health
```

```json
{ "ok": true, "status": "PayLink Engine Active" }
```

---

### 4.2 পেমেন্ট লিংক তৈরি (Go Link)

```http
GET|POST /v1/go
Auth: API key
```

**Parameters** (query অথবা JSON/form body — দুটোই চলবে):

| Parameter | Type | বাধ্যতামূলী | বর্ণনা |
| --- | --- | --- | --- |
| `key` / `X-API-Key` | string | ✅ | মার্চেন্ট API key |
| `amount` | number | ✅ | ১ – ১,০০,০০০ (দুই দশমিক পর্যন্ত) |
| `order_id` | string | ❌ | আপনার order ID (সর্বোচ্চ ১০০ অক্ষর); না দিলে auto-generate |
| `success_url` | string | ❌ | পেমেন্ট সফল হলে যে URL-এ ক্রেতা যাবে — **শুধু `https://`**, embedded username/password নেই। ড্যাশবোর্ডে "অনুমোদিত ডোমেইন" সেট থাকলে ওই domain-এর বাইরের URL গ্রহণ করা হবে না; অবৈধ/অননুমোদিত URL সরাসরি বাতিল হবে |

**সফল হলে:** `302 Redirect` → `/checkout পেজ` (`/pay.html?p=pay_xxxx`)

**ব্যর্থ হলে:** JSON error (`400` / `401` / `429`)

```bash
curl -i -H "X-API-Key: pk_live_xxx" \
  "https://YOUR-APP.onrender.com/v1/go?amount=150&order_id=ORD_451&success_url=https://mysite.com/thanks"
```

```php
<?php
$key = 'pk_live_xxx'; // সার্ভার-সাইডে রাখুন, কখনো commit করবেন না
$url = 'https://YOUR-APP.onrender.com/v1/go?' . http_build_query([
  'amount'     => 150,
  'order_id'   => 'ORD_451',
  'success_url'=> 'https://mysite.com/thanks',
]);
header('Location: ' . $url, true, 302); // ক্রেতাকে সরাসরি পাঠান
```

```js
// Node.js — সার্ভার থেকে customer-কে redirect করুন
const goUrl = `${BASE}/v1/go?amount=150&order_id=ORD_451` +
  `&success_url=${encodeURIComponent('https://mysite.com/thanks')}`;
// header দিয়ে করলে:
const r = await fetch(goUrl, { headers: { 'X-API-Key': process.env.PAYLINK_KEY } });
// r.headers.get('location') → customer-কে সেই URL-এ redirect করুন
```

---

### 4.2.1 JSON Payment Creation (Dashboard Test Link)

```http
POST /v1/payments
Content-Type: application/json
X-API-Key: pk_live_xxxxxxxxxxxxxxxx
```

```json
{ "amount": 150, "order_id": "TEST_1730000000000" }
```

`amount` এবং `order_id` `GET /v1/go`-এর নিয়ম মেনে চলে। ঐচ্ছিক `success_url` একই HTTPS/domain validation অনুসরণ করে। সফল হলে `201 Created` response:

```json
{ "ok": true, "payment_id": "pay_ab12...", "checkout_url": "/pay.html?p=pay_ab12..." }
```

মার্চেন্ট ড্যাশবোর্ড এই endpoint ব্যবহার করে; browser থেকে সরাসরি `/payments` RTDB write করে না।

---

### 4.3 Checkout Info (সার্ভার বা ক্লায়েন্ট — কোনো auth নেই)

```http
GET /checkout/:payment_id
```

```json
{
  "payment_id": "pay_ab12...",
  "order_id": "ORD_451",
  "amount": 150,
  "status": "pending",
  "merchant_name": "My Shop",
  "template": "classic",
  "merchant_logo": "",
  "bkash_number": "017XXXXXXXX",
  "skipTrx": true,
  "expires_at": 1730000000000,
  "return_url": "https://mysite.com/thanks",
  "cancel_token": "hmac_for_checkout_cancel"
}
```

`status`: `pending` | `paid` | `expired` | `canceled`. `template` key safe local renderer নির্বাচন করে (`classic` / `bkash_v1`).

---

### 4.4 পেমেন্ট স্ট্যাটাস চেক / যাচাই (Live Check)

```http
POST /checkout/:payment_id/live_check
Content-Type: application/json
```

ক্রেতার ব্রাউজার প্রতিকিছু সেকেন্ডে এটি call করে (PayLink checkout page নিজেই করে)। আপনার সাইট থেকেও করতে পারেন।

**Body (একটি):**

| Field | কখন দিন |
| --- | --- |
| `trx_id` | ক্রেতা যে TrxID দিয়েছে (সাধারণত বাধ্যতামূলক) |
| `sender_number` | শুধু তখন, যখন মার্চেন্ট "TrxID স্কিপ" চালু রেখেছেন — প্রেরকের নম্বর (`01XXXXXXXXX`) |

`skipTrx` `true` না হলে (missing বা `false` সহ) sender-only match গ্রহণ করা হয় না; TrxID দিতে হবে।

**Response:**

```json
{ "status": "pending", "message": "SMS মেলানো হচ্ছে..." }
```

```json
{ "status": "expired" }
```

```json
{ "status": "canceled" }
```

```json
{
  "status": "paid",
  "amount": 150,
  "trx_id": "ABC1234567",
  "token": "hmac_hex_nonce",
  "return_url": "https://mysite.com/thanks?payment_id=...&amount=150&trx_id=...&status=paid&token=..."
}
```

> `paid` অবস্থায় `return_url`-এ যুক্ত হয়: `payment_id`, `order_id`, `amount`, `trx_id`, `status=paid`, `token`।
> **শুধু `status=paid` দেখে পণ্য ছাড়বেন না — অবশ্যই `validate_token` দিয়ে token যাচাই করুন (নিচে 4.7)।**

---

### 4.5 SMS Webhook (Android SMS Reader App-এর জন্য)

```http
POST /v1/webhook_sms
Content-Type: application/json
Auth: api_key (body-তে)
```

> এটি আপনার **build করা APK** নিজেই call করে। নতুন APK বানাতে হলে contract একই থাকবে।

**Body:**

| Field | Type | বাধ্যতামূলী | সীমা |
| --- | --- | --- | --- |
| `api_key` | string | ✅ | মার্চেন্ট API key |
| `device_id` | string | ✅ | প্রথম SMS-এ device bind হয়; পরে অন্য device থেকে এলে `403` |
| `sender` | string | ✅ | ≤ ৩০ অক্ষর |
| `message` | string | ✅ | ≤ ৩০০০ অক্ষর — অঙ্ক + TrxID + ক্রেডিট শব্দ (`received` / `cash in` / `পেয়েছেন` / `প্রাপ্ত`) থাকতে হবে |
| `timestamp` | number | ✅ | ms অথবা seconds — দুটোই চলবে; missing/invalid, ৫ মিনিটের বেশি পুরনো বা বেশি future timestamp reject হবে |
| `mode` | string | ❌ | ≤ ২০ অক্ষর |
| `sms_id` | string | ❌ | ≤ ১০০ অক্ষর — duplicate SMS রোধে |

**Responses:**

```json
{ "ok": true, "message": "SMS successfully stored to Firebase", "parsed_amount": 150 }   // 200
{ "error": "Unsupported credit SMS" }                                                    // 400
{ "ok": false, "error": "Invalid API Key!" }                                             // 403
{ "ok": false, "error": "Security Alert: Unauthorized Device ID!" }                      // 403
{ "ok": false, "error": "Empty message body" }                                           // 400 (সীমা ছাড়ালেও)
{ "ok": false, "error": "Valid SMS timestamp required" }                                 // 400 — timestamp নেই/ভুল
{ "ok": false, "error": "SMS is older than 5 minutes" }                                  // 400 — পুরনো SMS store হবে না
{ "ok": false, "error": "Invalid SMS timestamp" }                                        // 400 — বেশি future timestamp
```

> **৫ মিনিটের নিরাপত্তা:** webhook-এ timestamp validation device binding বা database write-এর আগে হয়। `live_check` ও paid transaction-এর সময়েও SMS age/invoice expiry আবার যাচাই হয়। APK-কে `timestamp` (seconds বা ms) অবশ্যই পাঠাতে হবে.

### 4.5.1 Checkout Cancel

```http
POST /checkout/:id/cancel
Content-Type: application/json

{ "token": "checkout-response-theke-pawa-cancel_token" }
```

Checkout response-এর `cancel_token` দিয়ে pending invoice server-side transaction-এ cancel হয়। Paid invoice cancel করা যায় না; direct Firebase write করা হয় না.

**ডিভাইস বাইন্ডিং ও রিসেট:** নতুন ফোনে যোগাতে হলে ড্যাশবোর্ড থেকে API key রিজেনারেট করুন, অথবা সার্ভার থেকে:

```http
POST /v1/reset_device        (Auth: API key)
→ { "ok": true, "message": "Device binding cleared. ..." }
```

তারপর পরবর্তী SMS থেকে নতুন device bind হবে।

---

### 4.6 পেমেন্ট হিস্টরি

```http
GET /v1/history
Auth: API key
```

```json
{
  "ok": true,
  "merchant": "My Shop",
  "total_payments": 3,
  "history": [
    { "payment_id": "pay_x", "order_id": "ORD_451", "amount": 150, "status": "paid", "trx_id": "ABC1234567", "created_at": 1730000000000 }
  ]
}
```

`history` নতুন থেকে পুরনো ক্রমে (নতুন প্রথমে)। শুধু এই মার্চেন্টের নিজের payment ফিরে।

---

### 4.7 Token Validation (সবচেয়ে গুরুত্বপূর্ণ)

পেমেন্ট সফল হলে PayLink একটি **HMAC-SHA256 signed token** দেয়। আপনার সার্ভার (success page বা IPN listener) অবশ্যই এটি validate করবে:

```http
POST /v1/validate_token
Content-Type: application/json
```

```json
{ "payment_id": "pay_xxx", "token": "তোমার পাওয়া token" }
```

GET query-তেও চলবে: `/v1/validate_token?payment_id=...&token=...`

**Response:**

```json
{ "ok": true, "valid": true, "payment_id": "pay_xxx", "amount": 150, "trx_id": "ABC1234567", "status": "paid" }
```

```json
{ "ok": true, "valid": false, "status": "pending" }
```

**সফল হলে যা যা মিলিয়ে নিন:**

1. `valid === true`
2. `amount ===` আপনার order-এর টাকা
3. `payment_id ===` যেটা আপনি পাঠিয়েছিলেন
4. (চাইলে) `trx_id` আপনার হিসাবে মিলিয়ে দেখুন

```php
<?php
$ch = curl_init('https://YOUR-APP.onrender.com/v1/validate_token');
curl_setopt_array($ch, [
  CURLOPT_POST => true,
  CURLOPT_HTTPHEADER => ['Content-Type: application/json'],
  CURLOPT_POSTFIELDS => json_encode(['payment_id' => $_GET['payment_id'], 'token' => $_GET['token']]),
  CURLOPT_RETURNTRANSFER => true,
]);
$r = json_decode(curl_exec($ch), true);
if ($r['valid'] && $r['amount'] == 150 && $r['payment_id'] === $expectedPid) {
  // ✅ পেমেন্ট প্রমাণিত — পণ্য ছাড়ুন
} else {
  // ❌ বাতিল করুন
}
```

```js
// Node.js IPN/success handler
const r = await fetch(`${BASE}/v1/validate_token`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ payment_id, token }),
});
const d = await r.json();
if (d.valid && d.amount === order.amount && d.payment_id === order.id) deliver();
```

> **IPN:** ড্যাশবোর্ডে IPN URL সেট করলেও PayLink সেখানে নিজে থেকে request পাঠায় না — আপনার সার্ভার `success_url`-এ এসে `validate_token` call করুন, অথবা নিজের cron দিয়ে `validate_token` poll করুন। কখনো শুধু redirect parameter-এর উপর নির্ভর করবেন না।

---

### 4.8 Error Codes সারসংক্ষেপ

| Status | অর্থ |
| --- | --- |
| `400` | ভুল parameter (amount, wallet number, order_id, SMS format ইত্যাদি) |
| `401` | API key ভুল/মেলেনি |
| `403` | API key ঠিক কিন্তু device_id বা payload অনুমোদিত নয় |
| `404` | payment_id পাওয়া যায়নি |
| `429` | Rate limit — পরে আবার চেষ্টা করুন |
| `503` | সাময়িক সমস্যা (database) — retry করুন |

---

## ৫. পূর্ণ Integration Flow

```
১. আপনার সাইট (সার্ভার)  →  GET /v1/go (key + amount + order_id + success_url)
২. PayLink                 →  302 → checkout পেজ (ক্রেতা দেখে)
৩. ক্রেতা                  →  আপনার বিকাশ/নগদ নম্বরে টাকা পাঠায়
৪. আপনার APK              →  POST /v1/webhook_sms (SMS সার্ভারে)
৫. ক্রেতার ব্রাউজার         →  POST /checkout/:id/live_check → paid + token
৬. ক্রেতা                  →  success_url?payment_id=...&token=...
৭. আপনার সার্ভার          →  POST /v1/validate_token → valid:true → পণ্য ছাড়
```

---

## ৬. Developer-দের নিরাপত্তা নিয়ম

1. API key **সার্ভার-সাইডে** রাখুন (env var) — client-side JS-এ নয়, commit-এ নয়।
2. সম্ভব হলে সবসময় `X-API-Key` header ব্যবহার করুন।
3. `status=paid` দেখেই বিশ্বাস করবেন না — **সবসময় `validate_token`** + `amount` match।
4. `success_url` কখনো http দেবেন না (https বাধ্যতামূলক) এবং ড্যাশবোর্ডে **অনুমোদিত ডোমেইন** সেট করুন।
5. Key চুরি হলে অবিলম্বে **রিজেনারেট** করুন।
6. একই অঙ্কের একাধিক অর্ডার হলে ক্রেতার TrxID বাধ্যতামূলক রাখুন (TrxID skip শুধু নিরাপদ পরিস্থিতিতে)।
7. **SMS কখনো ব্যাংকের প্রমাণ নয়** — বড় মূল্যের পণ্যে official provider verification রাখুন।
8. নিজের polling ও validate call-এ নিজেও reasonable delay রাখুন (rate limit ছাড়তে নয়)।

---

## ৭. Self-host / Render Deploy (সংক্ষেপে)

বিস্তারণ নিয়ম README.md-তে। মূল বিষয়গুলো:

- **Env vars:** `TOKEN_SECRET` (৩২+ অক্ষর, বাধ্যতামূলক), `FIREBASE_SERVICE_ACCOUNT`, ঐচ্ছিক `RTDB_URL`, `ALLOWED_ORIGINS`, `RATE_LIMIT=off` (শুধু টেস্টে)
- `/v1/go` সবসময় একই-origin `/pay.html?p=...` checkout-এ redirect করে; external redirect environment variable ব্যবহার করা হয় না
- **Firebase rules:** `firebase-rules.json`-এর `paylink` অংশ Console-এ publish করুন
- **Firebase Auth → Authorized domains:** আপনার Render hostname যোগ করুন
- Health check: `GET /health`

সব নিরাপত্তা সুবিধা (rate limit, security headers, HMAC token, device binding, rules) এই zip-এ চালু অবস্থায় আছে — আলাদা কিছু যোগ করতে হবে না।

---

MIT License © 2026 pintuisvibe-cpu
