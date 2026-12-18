# PayLink — v3.2 (Secure merchant + checkout build)

Express + Firebase Admin SDK দিয়ে frontend ও backend একই সার্ভিসে চলে। এই ভার্সনে merchant authentication-এর clean URL, RTDB-based template list, safe bKash checkout, signed checkout cancel এবং strict ৫ মিনিটের SMS window যোগ করা হয়েছে.

## প্রধান পরিবর্তন

- **Login/register/dashboard URL:** `/merchant/login`, `/merchant/register`, `/merchant/dashboard`। পুরনো `merchant.html#login`, `#register`, `#app` লিংক clean URL-এ convert হয়; login/register-এর পর address bar-এ `#login` বা `#register` থাকে না.
- **Firebase Auth source of truth:** localStorage-এর uid দিয়ে authentication decision হয় না। `onAuthStateChanged` + `authStateReady()` দিয়ে view/render নিয়ন্ত্রণ হয়.
- **Dynamic templates:** dashboard `paylink/templates` RTDB folder থেকে template key/load করে dropdown বানায়.
- **Safe checkout rendering:** RTDB-এর raw HTML script সরাসরি execute করা হয় না.
  - `classic` → `public/pay.html`
  - `bkash_v1` → `public/bkashv1.html`
  - নতুন RTDB template key যোগ করলে সেটির safe local renderer-ও repo-তে যোগ করতে হবে; না থাকলে Classic fallback হবে.
- **৫ মিনিটের SMS security:** webhook-এ valid timestamp mandatory। Missing/invalid, ৫ মিনিটের বেশি পুরনো বা বেশি future timestamp device binding/database write-এর আগেই reject হয়। Matching ও paid transaction-এ আবার age/expiry যাচাই হয়.
- **Checkout cancel:** `bkashv1.html` সরাসরি RTDB-তে write করে না; signed `cancel_token` দিয়ে server-side transaction-এ cancel হয়.
- **Dashboard test links:** `POST /v1/payments` + `X-API-Key` ব্যবহার করে server-side payment তৈরি হয়; browser থেকে সরাসরি payment RTDB write হয় না.
- **Privacy & terms:** `/privacy.html` ও `/terms.html` বাংলা policy pages; landing, merchant auth ও docs থেকে linked.
- **Transparency & redirect safety:** bKash-style checkout-এ third-party/not-affiliated notice, clear demo labels, same-origin template/go redirects, এবং strict HTTPS/domain-locked return-URL validation.
- Existing rate limiting, security headers, HMAC token, device binding ও Firebase rules hardening রাখা হয়েছে.

## ফাইল তালিকা

```
├── server.js                 ← API + static serving + clean merchant routes
├── package.json              ← express, express-rate-limit, firebase-admin
├── render.yaml               ← Render Blueprint
├── .env.example              ← environment variable template (no secrets)
├── .gitignore
├── firebase-rules.json       ← Firebase Console-এ publish করার rules
├── public/
│   ├── index.html            ← landing page
│   ├── merchant.html         ← Firebase Auth + merchant dashboard
│   ├── pay.html              ← safe Classic checkout / template router
│   ├── bkashv1.html          ← safe bKash 3-step checkout
│   ├── config.js             ← public Firebase web config + RTDB URL
│   ├── demo.html, panel.css, docs.html, 404.html, robots.txt
│   ├── privacy.html, terms.html       ← বাংলা privacy policy ও service terms
├── docs/API.md               ← developer API contract
├── GOOGLE_REVIEW_TEMPLATE.md ← Google review draft (submit only after fixes are live)
├── test.cjs                  ← API flow + routing + SMS window + cancel tests
├── test-security.cjs         ← headers, validation, legacy paths, rate limit
├── test-frontend.cjs         ← auth source, dynamic template and clean-route checks
└── test-frontend-edge.cjs    ← tabs, demo, draft/save, account switch and TrxID fallback checks
```

## Deploy করার আগে

1. ZIP-এর সব ফাইল GitHub/repository root-এ রাখুন। `serviceAccountKey.json` বা `.env` commit করবেন না.
2. Firebase Console → Project Settings → Service accounts → Generate new private key থেকে JSON নিন.
3. Render → Environment:
   - `FIREBASE_SERVICE_ACCOUNT` = service account JSON (এক লাইনে)
   - `TOKEN_SECRET` = ৩২+ অক্ষরের random secret
   - `RTDB_URL` = `https://YOUR-PROJECT-default-rtdb.firebaseio.com`
4. `public/config.js`-এ Firebase web config ও RTDB URL আপনার project-এর সাথে মিল করুন; `server.js`-এর `RTDB_URL` ও একই project হতে হবে.
5. Firebase Console → Authentication → Settings → Authorized domains-এ আপনার domain যোগ করুন.
6. Firebase Realtime Database → Rules → `firebase-rules.json` publish করুন. `paylink/templates`-এর read authenticated; admin UID placeholder নিজের UID দিয়ে বদলাতে হবে যদি template edit করতে চান.
7. Firebase Authentication → Email/Password enable করুন.

## Merchant routes

```
/merchant/login       ← login
/merchant/register    ← registration
/merchant/dashboard   ← authenticated dashboard
```

Server এই paths-এ `merchant.html` serve করে; browser History API দিয়ে view বদলায়. Legacy hash links পরিষ্কার করা হয়.

## SMS webhook contract

APK-কে নিচের fields পাঠাতে হবে:

```json
{
  "api_key": "pk_live_...",
  "device_id": "device-id",
  "sender": "bKash",
  "message": "Cash In Tk 1,000.00 from 01XXXXXXXXX ... TrxID ABC12345678",
  "timestamp": 1730000000000,
  "mode": "bkash"
}
```

`timestamp` seconds বা milliseconds হতে পারে। এটি **mandatory**. ৫ মিনিটের বেশি পুরনো SMS store/match কোনোটাই হবে না.

## Checkout cancel

Checkout response-এ `cancel_token` থাকে. bKash page:

```http
POST /checkout/:id/cancel
Content-Type: application/json

{ "token": "CANCEL_TOKEN" }
```

Paid invoice cancel করা যায় না. Direct client-side Firebase payment write নেই.

## Local test

```bash
npm ci
npm test
```

Tests mock Firebase Admin ব্যবহার করে; real payment বা real SMS পাঠায় না.

## নিরাপত্তা সতর্কতা

- SMS ব্যাংকের official proof নয়; বড় মূল্যে official provider verification ব্যবহার করুন.
- payment id ও API key secret হিসেবে রাখুন.
- `TOKEN_SECRET` ছাড়া server fail-closedভাবে শুরু হয় না.
- Render free service sleep করলে প্রথম request ধীর হতে পারে; `/health` monitor করুন.

## License

MIT — বিস্তারিত `LICENSE` ও `SECURITY.md` দেখুন.
