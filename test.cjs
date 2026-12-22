const assert = require('node:assert/strict');
const key = 'pk_test_1234567890abcdef';
const key2 = 'pk_test_fedcba0987654321';

const data = {
  paylink: {
    users: {
      a: {
        name: 'Sample Shop',
        pkKey: key,
        bkashNumber: '01700000000',
        allowedDomain: 'https://www.myshop.com/',
        webhookUrl: 'sandbox://merchant-wallet',
        skipTrx: false,
      },
      b: {
        name: 'Second Shop',
        pkKey: key2,
        bkashNumber: '01800000000',
        skipTrx: true,
      },
    },
    apikeys: {
      [key]: { userId: 'a' },
      [key2]: { userId: 'b' },
    },
    payments: {},
    txns: {},
    usedTrx: {},
    usedTrxGlobal: {},
    usedSms: {},
  },
};

function getParts(p) {
  return String(p || '').split('/').filter(Boolean);
}
function readAt(p) {
  let cur = data;
  for (const k of getParts(p)) {
    if (cur == null || typeof cur !== 'object' || !(k in cur)) return undefined;
    cur = cur[k];
  }
  return cur === undefined ? undefined : structuredClone(cur);
}
function writeAt(p, val) {
  const parts = getParts(p);
  let cur = data;
  for (let i = 0; i < parts.length - 1; i++) {
    const k = parts[i];
    if (cur[k] == null || typeof cur[k] !== 'object') cur[k] = {};
    cur = cur[k];
  }
  const last = parts[parts.length - 1];
  if (val === null || val === undefined) delete cur[last];
  else cur[last] = structuredClone(val);
}

function ref(p) {
  return {
    once: async () => {
      const v = readAt(p);
      return { exists: () => v !== undefined && v !== null, val: () => (v === undefined ? null : v) };
    },
    set: async (x) => writeAt(p, x),
    update: async (patch) => {
      const cur = readAt(p) || {};
      for (const [k, v] of Object.entries(patch || {})) {
        if (v === null || v === undefined) delete cur[k];
        else cur[k] = structuredClone(v);
      }
      writeAt(p, cur);
    },
    orderByChild: (field) => ({
      equalTo: (v) => ({
        once: async () => {
          const all = readAt(p) || {};
          const out = Object.fromEntries(
            Object.entries(all).filter(([, row]) => row && row[field] === v)
          );
          return { val: () => out };
        },
      }),
    }),
    transaction: async (fn) => {
      const cur = readAt(p);
      const next = fn(cur === undefined ? null : cur);
      if (next !== undefined) writeAt(p, next);
      return {
        committed: next !== undefined,
        snapshot: {
          exists: () => (next !== undefined ? next !== null : cur !== undefined && cur !== null),
          val: () => (next !== undefined ? next : cur === undefined ? null : cur),
        },
      };
    },
  };
}

require.cache[require.resolve('firebase-admin')] = {
  loaded: true,
  exports: { apps: [{}], database: () => ({ ref }) },
};

process.env.TOKEN_SECRET = 't'.repeat(48);
process.env.RATE_LIMIT = 'off';
process.env.ENABLE_SANDBOX = 'true';
process.env.DISABLE_WEBHOOK_RETRY = 'true';

const server = require('./server').listen(0, '127.0.0.1', async () => {
  try {
    const base = 'http://127.0.0.1:' + server.address().port;
    let n = 0;

    async function call(path, status = 200, body, headers = {}) {
      const r = await fetch(base + path, {
        redirect: 'manual',
        headers: {
          ...(body ? { 'Content-Type': 'application/json' } : {}),
          ...headers,
        },
        ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}),
      });
      assert.equal(r.status, status, `${path} expected ${status} got ${r.status}`);
      n++;
      return r;
    }

    // 1. Static pages, clean routes & health
    for (const path of ['/', '/health', '/login', '/register', '/dashboard', '/docs', '/demo', '/sandbox', '/merchant.html', '/demo.html', '/pay.html', '/docs.html', '/panel.css', '/config.js']) {
      await call(path);
    }
    await call('/v1/history', 401);
    await call('/v1/go?key=' + key + '&amount=-1', 400);

    // 2. allowedDomain normalization (allows subdomain & www even when stored as https://www.myshop.com/)
    await call(
      '/v1/go?key=' + key + '&amount=10&success_url=' + encodeURIComponent('https://app.myshop.com/thanks'),
      302
    );
    await call(
      '/v1/go?key=' + key + '&amount=10&success_url=' + encodeURIComponent('https://evil.com/thanks'),
      400
    );

    async function create(k = key, amount = 150, extra = '') {
      const r = await call(`/v1/go?key=${k}&amount=${amount}${extra}`, 302);
      const u = new URL(r.headers.get('location'), base);
      const m = u.pathname.match(/^\/pay\/([^/]+)$/);
      assert.ok(m, `Expected clean /pay/:id URL, got ${u.pathname}`);
      await call(u.pathname, 200);
      return decodeURIComponent(m[1]);
    }

    // 3. Full payment flow + webhook wallet credit
    const id1 = await create(key, 150, '&customer_id=user_1001&order_id=ORD_1');
    const info1 = await (await call('/checkout/' + id1)).json();
    assert.equal(info1.skipTrx, false);

    // Test outgoing debit SMS is REJECTED
    await call('/v1/webhook_sms', 400, {
      api_key: key,
      device_id: 'demo_phone',
      message: 'Send Money Tk 150.00 to 01800000000 successful. Fee Tk 5.00. TrxID DEBIT12345',
      sender: 'bKash',
    });

    // Test valid incoming bKash SMS with phone clock 30 seconds behind server
    const sms = {
      api_key: key,
      device_id: 'demo_phone',
      sms_id: 'sms_unique_1',
      message: 'You have received Tk 150.00 from 01800000000 TrxID ABC1234567',
      sender: 'bKash',
      timestamp: Date.now() - 30000,
    };
    const smsRes = await (await call('/v1/webhook_sms', 200, sms)).json();
    assert.equal(smsRes.duplicate, false);

    // Duplicate SMS ignored safely
    const smsDup = await (await call('/v1/webhook_sms', 200, { ...sms, sms_id: 'sms_unique_2' })).json();
    assert.equal(smsDup.duplicate, true);

    async function check(i, body, status) {
      const d = await (await call('/checkout/' + i + '/live_check', 200, body)).json();
      assert.equal(d.status, status, `Expected ${status}, got ${d.status}`);
      return d;
    }

    await check(id1, { trx_id: 'WRONGT123' }, 'pending');
    const paid = await check(id1, { trx_id: 'abc1234567' }, 'paid'); // lowercase normalized!
    assert.equal(paid.trx_id, 'ABC1234567');

    // Token validation strict check
    const valOk = await (await call('/v1/validate_token', 200, { payment_id: id1, token: paid.token })).json();
    assert.equal(valOk.valid, true);
    assert.equal(valOk.customer_id, 'user_1001');

    // Array token rejected cleanly
    await call('/v1/validate_token?payment_id=' + id1 + '&token[]=hack', 400);

    // Wait briefly for setImmediate webhook dispatch to credit sandbox merchant wallet
    await new Promise((r) => setTimeout(r, 150));
    const sb = await (await call('/sandbox/state')).json();
    const u1 = sb.wallet_users.find((u) => u.id === 'user_1001');
    assert.equal(u1.balance, 150, 'Merchant user wallet must be credited automatically via IPN webhook!');
    assert.equal(data.paylink.payments[id1].webhookStatus, 'sent');

    // 4. Duplicate TrxID MUST be blocked on a second payment (same merchant AND after SMS replay!)
    await call('/v1/webhook_sms', 200, sms);
    const id2 = await create(key, 150);
    const dupCheck = await check(id2, { trx_id: 'ABC1234567' }, 'already_used');
    assert.ok(dupCheck.message);

    // 5. Concurrent double-spend race test (two pending payments try claiming same TrxID simultaneously!)
    const idRaceA = await create(key, 200);
    const idRaceB = await create(key, 200);
    await call('/v1/webhook_sms', 200, {
      api_key: key,
      device_id: 'demo_phone',
      message: 'Money Received. Amount: Tk 200.00 Sender: 01911223344 TxnID: NAGAD99887',
      sender: 'NAGAD',
    });
    const [rA, rB] = await Promise.all([
      fetch(base + '/checkout/' + idRaceA + '/live_check', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ trx_id: 'NAGAD99887' }),
      }).then((r) => r.json()),
      fetch(base + '/checkout/' + idRaceB + '/live_check', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ trx_id: 'NAGAD99887' }),
      }).then((r) => r.json()),
    ]);
    n += 2;
    const paidCount = [rA, rB].filter((x) => x.status === 'paid').length;
    assert.equal(paidCount, 1, 'Exactly ONE payment must win the TrxID race!');

    // 6. Expiry updates DB status
    data.paylink.payments[id2].expiresAt = 1;
    await check(id2, { trx_id: 'NEVER1234' }, 'expired');
    assert.equal(data.paylink.payments[id2].status, 'expired');

    // 7. Cross-merchant global TrxID block
    const idOther = await create(key2, 150);
    await call('/v1/webhook_sms', 200, {
      api_key: key2,
      device_id: 'other_phone',
      message: 'Tk 150.00 received from A/C 01755556666-9. TxnId: ABC1234567',
      sender: '16216',
    });
    await check(idOther, { trx_id: 'ABC1234567' }, 'already_used');

    // 8. skipTrx mode with +88 phone number normalization
    const idSkip = await create(key2, 300);
    await call('/v1/webhook_sms', 200, {
      api_key: key2,
      device_id: 'other_phone',
      message: 'Tk 300.00 received from A/C 01755556666-9. TxnId: ROCKET7777',
      sender: '16216',
    });
    await check(idSkip, { sender_number: '+8801755556666' }, 'paid');

    // 9. History & webhook_secret & single payment API
    const hist = await (await call('/v1/history', 200, null, { 'X-API-Key': key })).json();
    assert.ok(hist.total_paid_amount >= 350);
    const single = await (await call('/v1/payment/' + id1, 200, null, { 'X-API-Key': key })).json();
    assert.equal(single.webhook_status, 'sent');
    const sec = await (await call('/v1/webhook_secret', 200, null, { 'X-API-Key': key })).json();
    assert.ok(sec.webhook_secret.startsWith('whsec_'));

    // 10. Unauthorized device binding still rejected
    await call('/v1/webhook_sms', 403, {
      api_key: key,
      device_id: 'evil_phone',
      message: 'You have received Tk 50.00 from 01800000000 TrxID EVIL123456',
      sender: 'bKash',
    });

    // 11. Malformed JSON returns 400 JSON cleanly
    const badJson = await fetch(base + '/v1/webhook_sms', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{bad json',
    });
    assert.equal(badJson.status, 400);
    n++;

    // 12. Regression: Balance/Fee must NOT be parsed as amount; "Trx successful" must NOT parse as TrxID
    await call('/v1/webhook_sms', 400, {
      api_key: key,
      device_id: 'demo_phone',
      sms_id: 'sms_retry_after_bad',
      message: 'Balance Tk 1,200.00. You have received alert. Trx successful.',
      sender: 'bKash',
    });

    // Because sms_id is only locked AFTER validation, reusing it with a valid Bengali SMS succeeds!
    const bnSms = await (await call('/v1/webhook_sms', 200, {
      api_key: key,
      device_id: 'demo_phone',
      sms_id: 'sms_retry_after_bad',
      message: 'আপনি ৳১৫০.০০ পেয়েছেন ০১৮৯৯৮৮৭৭৬৬ থেকে। ব্যালেন্স ৳১,৫০০.০০। TrxID BN99XY1234',
      sender: 'bKash',
    })).json();
    assert.equal(bnSms.parsed_amount, 150);
    assert.equal(bnSms.trx_id, 'BN99XY1234');
    assert.equal(bnSms.sender, '01899887766');

    // 13. Regression: Mobile Recharge / Pay Bill rejected as non-credit SMS
    await call('/v1/webhook_sms', 400, {
      api_key: key,
      device_id: 'demo_phone',
      message: 'Mobile Recharge Tk 50.00 to 01711112222 successful. TrxID RCH1234567',
      sender: 'bKash',
    });
    await call('/v1/webhook_sms', 400, {
      api_key: key,
      device_id: 'demo_phone',
      message: 'Pay Bill Tk 500.00 successful. TrxID BILL123456',
      sender: 'NAGAD',
    });

    // 14. Regression: GET /checkout/:id includes created_at & GET /v1/payment/:id reflects expired status
    assert.ok(info1.created_at > 0);
    const idExp = await create(key, 99);
    data.paylink.payments[idExp].expiresAt = 1;
    const expPay = await (await call('/v1/payment/' + idExp, 200, null, { 'X-API-Key': key })).json();
    assert.equal(expPay.status, 'expired');

    // 15. Regression: private IP webhook_url blocked immediately at /v1/go (including bracketed IPv6!)
    await call(
      '/v1/go?key=' + key + '&amount=10&webhook_url=' + encodeURIComponent('https://10.0.0.1/hook'),
      400
    );
    await call(
      '/v1/go?key=' + key + '&amount=10&webhook_url=' + encodeURIComponent('https://[::1]/hook'),
      400
    );
    await call(
      '/v1/go?key=' + key + '&amount=10&webhook_url=' + encodeURIComponent('https://[::ffff:127.0.0.1]/hook'),
      400
    );

    // 16. Regression: Bengali suffix-currency ("৫০০.০০ টাকা পেয়েছেন") + প্রেরক/উৎস labels
    const bnSuffix = await (await call('/v1/webhook_sms', 200, {
      api_key: key,
      device_id: 'demo_phone',
      message: 'আপনি ০১৭১২৩৪৫৬৭৮ থেকে ৫০০.০০ টাকা পেয়েছেন। ফি ০.০০ টাকা। ব্যালেন্স ১,৫০০.০০ টাকা। TrxID BNSUF12345',
      sender: 'bKash',
    })).json();
    assert.equal(bnSuffix.parsed_amount, 500);
    assert.equal(bnSuffix.sender, '01712345678');

    const bnNagad = await (await call('/v1/webhook_sms', 200, {
      api_key: key,
      device_id: 'demo_phone',
      message: 'টাকা পেয়েছেন। পরিমাণ: ৳৩৫০.০০ প্রেরক: ০১৭৯৯০০১১২২ TxnID: 75NAG123',
      sender: 'NAGAD',
    })).json();
    assert.equal(bnNagad.parsed_amount, 350);
    assert.equal(bnNagad.sender, '01799001122');

    // 17. Regression: Outgoing Cash Out containing "Cashback received" MUST be rejected
    await call('/v1/webhook_sms', 400, {
      api_key: key,
      device_id: 'demo_phone',
      message: 'Cash Out Tk 500.00 to 01712345678 successful. Cashback received Tk 10.00. TrxID CB12345678',
      sender: 'bKash',
    });

    // 18. Regression: success_url with #hash fragment keeps query params BEFORE #hash
    const idHash = await create(
      key,
      500,
      '&success_url=' + encodeURIComponent('https://myshop.com/dashboard#wallet')
    );
    const paidHash = await check(idHash, { trx_id: 'BNSUF12345' }, 'paid');
    const retU = new URL(paidHash.return_url);
    assert.equal(retU.hash, '#wallet');
    assert.equal(retU.searchParams.get('status'), 'paid');
    assert.equal(retU.searchParams.get('payment_id'), idHash);
    assert.ok(retU.searchParams.get('token'));

    // 19. Regression: legacy pending payment with missing expiresAt is marked expired in /v1/history
    const idNoExp = await create(key, 77);
    delete data.paylink.payments[idNoExp].expiresAt;
    const hist2 = await (await call('/v1/history', 200, null, { 'X-API-Key': key })).json();
    const rowNoExp = hist2.history.find((h) => h.payment_id === idNoExp);
    assert.equal(rowNoExp.status, 'expired');

    // 20. Regression: screenshot bKash SMS + pre-upgrade MD5-keyed used record MUST stay blocked on replay
    const legacyKey = 'txn_494bec8a197987aa005ea7eb774144c6'; // md5('9K8L2M1N7P')
    data.paylink.txns.a[legacyKey] = {
      id: legacyKey,
      amount: 300,
      device_id: 'demo_phone',
      isUsed: true,
      mode: 'bkash',
      raw_message: 'You have received Tk 300.00 from 01852271240. Fee Tk 0.00. Balance Tk 15,450.25. TrxID 9K8L2M1N7P at 12/09/2026 15:42',
      sender: '01852271240',
      sms_id: '220df99f974cc7486aa815d06eb4d148f0f648b80740fd21cf2774a44c2e286e',
      timestamp: Date.now(),
      trxId: '9K8L2M1N7P',
    };
    const replayLegacy = await (await call('/v1/webhook_sms', 200, {
      api_key: key,
      device_id: 'demo_phone',
      sms_id: 'new_sms_id_replay_legacy',
      sender: 'bKash',
      mode: 'bkash',
      message: 'You have received Tk 300.00 from 01852271240. Fee Tk 0.00. Balance Tk 15,450.25. TrxID 9K8L2M1N7P at 12/09/2026 15:42',
      timestamp: Date.now(),
    })).json();
    assert.equal(replayLegacy.duplicate, true);
    const idLegacyTry = await create(key, 300);
    await check(idLegacyTry, { trx_id: '9K8L2M1N7P' }, 'already_used');

    // 21. Regression: bkash_v1 strict 5-min window ignores SMS received even 1s before timer start
    const prevTpl = data.paylink.users.a.template;
    const prevSkip = data.paylink.users.a.skipTrx;
    data.paylink.users.a.template = 'bkash_v1';
    data.paylink.users.a.skipTrx = true;
    try {
      const idStrict = await create(key, 250);
      // SMS arrives BEFORE user clicks CONFIRM (before /start)
      const earlyRes = await (await call('/v1/webhook_sms', 200, {
        api_key: key,
        device_id: 'demo_phone',
        sms_id: 'sms_strict_early',
        sender: 'bKash',
        mode: 'bkash',
        message: 'You have received Tk 250.00 from 01755667788 TrxID EARLY12345',
        timestamp: Date.now(),
      })).json();
      assert.equal(earlyRes.duplicate, false);

      // Checking before /start must stay pending (not match early SMS)
      await check(idStrict, { sender_number: '01755667788' }, 'pending');

      // Backdate the early SMS receivedAt by 1s relative to upcoming /start
      await new Promise((r) => setTimeout(r, 20));
      const startRes = await (await call('/checkout/' + idStrict + '/start', 200, {
        sender_number: '01755667788',
      })).json();
      assert.equal(startRes.timer_started, true);
      assert.equal(startRes.locked_sender, '01755667788');
      const startedAt = data.paylink.payments[idStrict].startedAt;
      // Find early txn and make sure receivedAt is strictly 1s before startedAt
      const earlyTxn = Object.values(data.paylink.txns.a).find((t) => t && t.trxId === 'EARLY12345');
      assert.ok(earlyTxn, 'Early SMS must exist in store');
      earlyTxn.receivedAt = startedAt - 1000;
      earlyTxn.timestamp = startedAt - 1000;

      // Even after /start, the SMS from 1 second earlier MUST be ignored!
      await check(idStrict, { sender_number: '01755667788' }, 'pending');
      assert.equal(earlyTxn.isUsed, false);

      // Now a real SMS arrives inside the 5-minute window
      const freshRes = await (await call('/v1/webhook_sms', 200, {
        api_key: key,
        device_id: 'demo_phone',
        sms_id: 'sms_strict_fresh',
        sender: 'bKash',
        mode: 'bkash',
        message: 'You have received Tk 250.00 from 01755667788 TrxID FRESH12345',
        timestamp: Date.now(),
      })).json();
      assert.equal(freshRes.duplicate, false);

      const paidStrict = await check(idStrict, { sender_number: '01755667788' }, 'paid');
      assert.equal(paidStrict.trx_id, 'FRESH12345');
      const freshTxn = Object.values(data.paylink.txns.a).find((t) => t && t.trxId === 'FRESH12345');
      assert.equal(freshTxn.isUsed, true, 'Matched SMS must be marked isUsed=true immediately');
      assert.equal(earlyTxn.isUsed, false, 'Ignored early SMS must stay untouched');
    } finally {
      data.paylink.users.a.template = prevTpl;
      data.paylink.users.a.skipTrx = prevSkip;
    }

    console.log(`${n} functional & bug-fix checks passed!`);
  } catch (e) {
    console.error(e);
    process.exitCode = 1;
  } finally {
    server.close();
  }
});
