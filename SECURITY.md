# Security Policy

## সমর্থিত সংস্করণ

| সংস্করণ | সমর্থন |
| --- | --- |
| 3.2.x (current) | ✅ |
| < 3.0 (RC/InfinityFree era) | ❌ — আপগ্রেড করুন |

## দুর্বলতা জানানোর নিয়ম

- GitHub **Private vulnerability reporting** ব্যবহার করুন (repo → Security → Report a vulnerability), অথবা
- প্রকাশের **আগে** আমাকে GitHub issue-তে সরাসরি জানান — public issue-তে exploit detail দেবেন না।
- যত দ্রুত সম্ভব সাড়া দেওয়া হবে; confirmed হলে fix + credit দুটোই।

## Scope

**আছে:** server.js, firebase-rules.json, public/*.html এই রিপোতের কোড।

**আছে না (known limitations — এগুলো দুর্বলতা হিসেবে গণ্য হবে না):**

- SMS ভিত্তিক যাচাই মূলত অন্তর্নিহিত trust model — SMS কখনো ব্যাংকের প্রমাণ নয়; বড় মূল্যে official provider verification ব্যবহার করুন।
- APK-কে valid `timestamp` পাঠাতে হবে; missing/old/future SMS reject হয়। timestamp client-supplied হওয়ায় API key/device security বজায় রাখা জরুরি।
- RTDB-এর raw HTML template execute করা হয় না; only safe local renderers (`pay.html`, `bkashv1.html`) ব্যবহার হয়।
- `skipTrx` মোডে শুধু sender number দিয়ে match — একই অঙ্কের ৫ মিনিটের আসল SMS জানা থাকলে ঝুঁকি আছে; TrxID বাধ্যতামূলক রাখুন.
- Render free tier-এ single instance — rate limit in-memory।
- আপনার Firebase project, service account key ও Render env-এর নিরাপত্তা আপনার দায়িত্ব (key কখনো commit করবেন না)।

## নিরাপত্তা সংক্রান্ত প্রশ্ন

`docs/API.md`-এর "Developer নিরাপত্তা নিয়ম" অংশ দেখুন।
