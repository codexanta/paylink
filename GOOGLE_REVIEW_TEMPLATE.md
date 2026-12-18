# Google Security Review Template — DRAFT

> **Do not submit this review yet.** The workspace now includes the bKash third-party disclaimer, demo labels, and redirect hardening, but the clean build has not been deployed or validated on the live Render site. Replace every bracketed field with facts that are true on the live site.

## Owner notes (Bengali)

- Site: `https://paylink-e3sp.onrender.com`
- Issue description supplied by the owner: “These pages attempt to trick users into doing something dangerous, such as installing unwanted software or revealing personal information.” Sample URLs: N/A.
- This is a social-engineering/deceptive-content review category, not proof that the site contains malware or that the owner intended deception.
- N/A means Google did not provide sample URLs; it does not mean there is no issue.
- Complete the checklist below, deploy the clean build, test all public pages and third-party resources, and only then request review.
- Do not include passwords, API keys, service-account credentials, or other secrets in the review request.

## Checklist before submitting

- [ ] Deploy the clean build to the live site.
- [ ] Clearly label all demo statistics and demo payment-success messages as non-real/demo data.
- [ ] Clearly state that PayLink is a third-party payment-link tool, not bKash, and that money is sent to the merchant's personal wallet.
- [ ] Remove or fix any misleading payment claims, unknown scripts, ads, popups, redirects, or downloads.
- [ ] Validate merchant success URLs and all redirects against the allowed-domain policy.
- [ ] Review all public pages and third-party resources, including content visible to Googlebot/curl with different user agents or referrers.
- [ ] Test the fixes with curl and Google's URL Inspection tool where available.
- [ ] Add the operator's real business/contact details to the legal pages if applicable.

## Draft message for Google (edit after the fixes are live)

```text
Hello Google Security Review Team,

Site: https://paylink-e3sp.onrender.com
Issue: Social engineering / deceptive content (Sample URLs: N/A)

I have reviewed the site and completed the following changes:
1. [Exact change made — for example, removed or clearly labelled demo transaction data]
2. [Exact change made — for example, clarified that PayLink is not bKash and explained the merchant wallet flow]
3. [Exact change made — for example, removed an unknown third-party script, popup, redirect, or download]
4. [Exact change made — for example, added allowed-domain validation for return URLs]

Pages and resources reviewed:
- [List the affected/public pages and third-party resources reviewed]

Validation performed:
- [List curl/URL Inspection checks, test dates, and results]
- [List the clean deployment date/version]

I request a security review of the site. Please let me know if any further issue remains.

Thank you.
```

## Current truthful status (not a review request)

- The live URL returned HTTP 200 during the audit on 18 December 2026.
- Google's public Safe Browsing page returned “No available data” for the checked domain/URL; this is not a clean-status guarantee.
- The workspace contains demo-data labelling, Bengali Privacy Policy/Terms pages, the bKash third-party disclaimer, and redirect/return-URL hardening with regression tests.
- Those workspace changes have not been deployed to the live Render site; live deployment, page/resource review, and validation remain pending.
