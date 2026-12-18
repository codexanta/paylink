# PayLink — Render Free পরীক্ষামূলক বিল্ড (v3.1 — Hardened)

Express + Firebase Admin SDK। একটাই সার্ভিস, একটাই ডোমেইন — frontend + backend একসাথে। এই ভার্সনে **rate limiting, security headers, API key rotation, tightened Firebase rules ও developer API docs** যোগ করা আছে।

## 📁 ফাইল তালিকা

```
├── server.js            ← API + static file serving (+ rate limit + security headers)
├── package.json         ← express, express-rate-limit, firebase-admin
├── render.yaml          ← Render Blueprint (free plan)
├── .env.example         ← env var template
├── firebase-rules.json  ← Firebase Console-এ paste করার নতুন rules
├── SECURITY.md, LICENSE (MIT), test.cjs, test-security.cjs
├── docs/API.md          ← Developer API documentation
└── public/
    ├── index.html       ← landing page
    ├── docs.html        ← API docs (সাইটে /docs.html)
    ├── merchant.html    ← merchant dashboard (login/register/settings)
    ├── pay.html         ← checkout page
    ├── demo.html, panel.css, config.js, 404.html, robots.txt
```

## ⚠️ Deploy করার আগে ১টা জিনিস অবশ্যই করুন

**Firebase Console → Authentication → Settings → Authorized domains** এ আপনার Render URL (`your-app.onrender.com`) যোগ করুন। **না করলে লগইন/রেজিস্ট্রেশন কাজ করবে না।**

## Deploy (Render Free)

1. **ZIP খুলে সব ফাইল GitHub রিপোজিটরির root-এ দিন।** `serviceAccountKey.json` বা `.env` কখনো commit করবেন না (`.gitignore` আছে)।
2. **Service account key:** Firebase Console → ⚙️ Project Settings → **Service accounts** → **Generate new private key** → JSON
3. **Render → New → Blueprint** (repo-র `render.yaml` ধরবে) অথবা **Web Service**:
   - Build: `npm ci --omit=dev` · Start: `npm start` · Health: `/health`
4. **Render → Environment:**
   - `FIREBASE_SERVICE_ACCOUNT` = serviceAccountKey.json এর পুরো কনটেন্ট এক লাইনে (`\n` escape হুবহু রাখুন)
   - `TOKEN_SECRET` = Blueprint নিজে তৈরি করবে (৩২+ অক্ষর) — নাহলে নিজে random দিন
   - ঐচ্ছিক: `RTDB_URL`, `SITE_URL`, `ALLOWED_ORIGINS`, `RATE_LIMIT=off` (শুধু লোকাল টেস্টে)
5. **Firebase rules:** `firebase-rules.json` → Firebase Console → Realtime Database → Rules → `paylink` অংশ paste → **Publish** (পুরনো rules-এর অন্য অংশ মুছবেন না; parent-এ public read/write থাকবে না)
6. **RTDB URL এক জায়গায়:** `public/merchant.html`-এর `firebaseConfig`, `public/config.js` (প্রয়োজনে) এবং Render-এর `RTDB_URL` — সব একই Firebase project-এর হতে হবে। ডিফল্ট project: `fifa-score-e40b2` (নিজের project ব্যবহার করলে সব জায়গায় বদলান)।
7. Firebase Authentication-এ **Email/Password** চালু করুন + **Email enumeration protection** ও প্রয়োজনমতো **email verification** নিশ্চিত করুন (ড্যাশবোর্ডে যাচাই banner দেখায়)।

## ✅ Deploy-এর পর যাচাই (Post-deploy checklist)

```bash
# ১. Health
curl https://YOUR-APP.onrender.com/health
# → {"ok":true,"status":"PayLink Engine Active"}

# ২. Security headers আছে কিনা
curl -sI https://YOUR-APP.onrender.com/ | grep -iE "x-content-type|x-frame|content-security|strict-transport"
# → চারটেই থাকা উচিত

# ৩. Auth বাধা
curl -s https://YOUR-APP.onrender.com/v1/history
# → {"ok":false,"error":"Invalid API key"} (401)

# ৪. Invalid amount reject
curl -s "https://YOUR-APP.onrender.com/v1/go?key=pk_test_x&amount=-1"
# → {"ok":false,"error":"Invalid amount"} (400)

# ৫. Legacy path চলছে
curl -s -o /dev/null -w "%{http_code}" https://YOUR-APP.onrender.com/api.php/health
# → 200
```

তারপর ড্যাশবোর্ডে রেজিস্টার → প্রোফাইল সেভ → টেস্ট লিংক → টেস্ট SMS (সতর্কতা: **টেস্ট লিংক sandbox নয়, টাকা পাঠালে আসল ট্রান্সফার হবে**)।

## 🔒 এই ভার্সনে যা যা নিরাপত্তা আছে

- **Rate limiting** (`express-rate-limit`): প্রতিটি sensitive endpoint-এ আলাদা সীমা (৪২৯ ফিরে) — brute-force/spam/DoS রোধ
- **Security headers:** `X-Content-Type-Options`, `X-Frame-Options: DENY`, CSP (`frame-ancestors 'none'`), HSTS, `Permissions-Policy`, `Referrer-Policy: no-referrer`
- **HMAC-SHA256 token** + `crypto.timingSafeEqual` দিয়ে validate — token বানানো/কাটানো যায় না
- **Atomic transaction** দিয়ে paid marking — একটাই SMS একবার ব্যবহার, amount/expiry মিলনা বাধ্যতামূলক
- **Device binding** + API key **রিজেনারেট/রিভোক** বাটন (ড্যাশবোর্ডে)
- **API key header** (`X-API-Key`) সমর্থন — URL-এ key পাঠানো এড়াতে ডকুমেন্টেশনে উৎসাহিত
- **Tightened Firebase rules:** payments-এ শুধু নিজের pending create (`$other: false`), apikeys owner-only delete, txns পুরোপুরি locked
- **Input validation:** amount/wallet/order_id/SMS payload সীমা, successUrl HTTPS + domain whitelist
- Checkout/dashboard পেজ **noindex**, robots.txt দিয়ে API path ব্লক
- `TOKEN_SECRET` ছাড়া সার্ভার চলে না (fail-closed)

## 📖 API ডকুমেন্টেশন

- রিপোতে: [`docs/API.md`](docs/API.md)
- সাইটে: `https://YOUR-APP.onrender.com/docs.html`

Go link, checkout, live_check, SMS webhook (APK contract), history, **validate_token**, reset_device — সব endpoint-এর parameter, response, curl/PHP/JS example ও error code আছে।

## ⚙️ Env Vars

| Env var | বাধ্যতামূলী | ডিফল্ট / নোট |
| --- | --- | --- |
| `TOKEN_SECRET` | ✅ | ৩২+ অক্ষর — না থাকলে সার্ভার চলবে না |
| `FIREBASE_SERVICE_ACCOUNT` | ✅* | service account JSON (এক লাইনে); *অথবা `GOOGLE_APPLICATION_CREDENTIALS` |
| `RTDB_URL` | ❌ | ডিফল্ট `https://fifa-score-e40b2-default-rtdb.firebaseio.com` |
| `SITE_URL` | ❌ | না দিলে `RENDER_EXTERNAL_URL` থেকে |
| `ALLOWED_ORIGINS` | ❌ | same-origin, তাই সাধারণত লাগে না |
| `RATE_LIMIT` | ❌ | `off` দিলে বন্ধ (শুধু টেস্টে) |
| `RATE_LIMIT_MAX` | ❌ | সব route-এর limit এক নম্বরে override |

## 🧪 টেস্ট

```bash
npm ci && npm test        # test.cjs (পূর্ণ API flow) + test-security.cjs (headers, rate limit, validation)
```

## ⚠️ সীমা ও সতর্কতা

- **SMS কখনো ব্যাংকের প্রমাণ নয়।** official provider verification ও merchant-side amount/token validation ছাড়া পণ্য ছাড়বেন না।
- একই নম্বর ও অঙ্কের অর্ডারে **TrxID বাধ্যতামূলক** রাখুন (TrxID skip = শুধু sender number দিয়ে match)।
- Firebase transaction `paylink` subtree পড়ে — বড় স্কেলে হালনাগাদ লাগবে।
- IPN URL সংরক্ষিত হয়, কিন্তু outbound delivery নেই — `validate_token` নিজে call করুন (docs-এ নিয়ম)।
- Render sleep হলে প্রথম request ৩০–৬০ সেকেন্ড — [UptimeRobot](https://uptimerobot.com/) দিয়ে `/health` এ ৫ মিনিটে ping রাখুন।
- পুরনো `/api.php/...` লিংক চললেও নতুন ইন্টিগ্রেশনে `/v1/...` + header key ব্যবহার করুন।

## 📄 License

MIT — বিস্তারণ [`LICENSE`](LICENSE) ও [`SECURITY.md`](SECURITY.md) দেখুন।
