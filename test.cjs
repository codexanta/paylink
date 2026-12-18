const assert = require('node:assert/strict');

const key = 'pk_test_1234567890abcdef';
const data = {
  paylink: {
    users: {
      a: { name: 'Sample', pkKey: key, bkashNumber: '01700000000', skipTrx: true, template: 'bkash_v1' }
    },
    apikeys: { [key]: { userId: 'a' } },
    payments: {},
    txns: { a: {} },
    templates: { classic: '<html>classic</html>', bkash_v1: '<html>bkash</html>' }
  }
};

function ref(path) {
  const parts = path.split('/');
  const last = parts.pop();
  const obj = parts.reduce((current, part) => current[part] ??= {}, data);
  return {
    once: async () => ({ val: () => structuredClone(obj[last]) }),
    set: async value => { obj[last] = value; },
    orderByChild: () => ({
      equalTo: value => ({
        once: async () => ({
          val: () => Object.fromEntries(Object.entries(obj[last] || {}).filter(([, payment]) => payment && payment.userId === value))
        })
      })
    }),
    transaction: async fn => {
      const value = fn(obj[last] ?? null);
      if (value !== undefined) obj[last] = value;
      return { committed: value !== undefined, snapshot: { exists: () => !!value } };
    }
  };
}

require.cache[require.resolve('firebase-admin')] = {
  loaded: true,
  exports: { apps: [{}], database: () => ({ ref }) }
};
process.env.TOKEN_SECRET = 't'.repeat(48);
process.env.RATE_LIMIT = 'off';

const server = require('./server').listen(0, '127.0.0.1', async () => {
  let checks = 0;
  const base = `http://127.0.0.1:${server.address().port}`;

  async function call(path, expected = 200, init = {}) {
    const response = await fetch(base + path, { redirect: 'manual', ...init });
    assert.equal(response.status, expected, `${init.method || 'GET'} ${path}`);
    checks++;
    return response;
  }
  const post = (body, headers = {}) => ({
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body)
  });
  const json = async response => response.json();

  try {
    for (const path of [
      '/', '/health', '/merchant.html', '/merchant/login', '/merchant/register',
      '/merchant/dashboard', '/demo.html', '/pay.html', '/bkashv1.html', '/panel.css', '/config.js',
      '/privacy.html', '/terms.html', '/privacy', '/terms'
    ]) await call(path);
    await call('/v1/history', 401);
    await call('/v1/go?key=' + key + '&amount=-1', 400);

    async function create(amount = 150) {
      const response = await call('/v1/go?key=' + key + '&amount=' + amount + '&success_url=' + encodeURIComponent('https://merchant.test/thanks'), 302);
      const location = new URL(response.headers.get('location'), base);
      assert.equal(location.pathname, '/pay.html');
      return location.searchParams.get('p');
    }

    const id = await create();
    const checkout = await json(await call('/checkout/' + id));
    assert.equal(checkout.template, 'bkash_v1');
    assert.ok(checkout.cancel_token, 'checkout must issue a cancel token');

    const sms = {
      api_key: key,
      device_id: 'demo',
      message: 'You have received Tk 150.00 from 01800000000 TrxID ABC1234567',
      sender: 'bKash',
      timestamp: Date.now()
    };

    // Missing, old and future timestamps are rejected before any device/database write.
    await call('/v1/webhook_sms', 400, post({ ...sms, timestamp: undefined }));
    await call('/v1/webhook_sms', 400, post({ ...sms, timestamp: Date.now() - 5 * 60 * 1000 - 1000 }));
    await call('/v1/webhook_sms', 400, post({ ...sms, timestamp: Date.now() + 60000 }));
    assert.equal(data.paylink.users.a.deviceId, undefined);

    // APK-compatible seconds timestamp is accepted and normalized to milliseconds.
    await call('/v1/webhook_sms', 200, post({ ...sms, timestamp: Math.floor(Date.now() / 1000) }));
    assert.equal(data.paylink.users.a.deviceId, 'demo');
    assert.equal(Object.keys(data.paylink.txns.a).length, 1);

    async function check(paymentId, trx, expected) {
      const result = await json(await call(`/checkout/${paymentId}/live_check`, 200, post({ trx_id: trx })));
      assert.equal(result.status, expected);
      return result;
    }

    await check(id, 'wrong', 'pending');
    const paid = await check(id, 'ABC1234567', 'paid');
    assert.equal((await json(await call('/v1/validate_token', 200, post({ payment_id: id, token: paid.token })))).valid, true);
    const paidCheckout = await json(await call('/checkout/' + id));
    assert.match(paidCheckout.return_url, /[?&]token=/, 'paid checkout must return the signed return URL');

    // A used TrxID cannot pay a second invoice.
    await call('/v1/webhook_sms', 200, post(sms));
    const second = await create();
    await check(second, 'ABC1234567', 'pending');

    // Even if an old row is manually present, matching must reject it.
    const oldKey = 'txn_old_sms';
    data.paylink.txns.a[oldKey] = {
      id: oldKey, sender: '01800000000', amount: 150, trxId: 'OLD12345',
      timestamp: Date.now() - 5 * 60 * 1000 - 1000, isUsed: false
    };
    await check(second, 'OLD12345', 'pending');
    data.paylink.payments[second].expiresAt = 1;
    await check(second, 'OLD12345', 'expired');

    // Cancel is server-side, signed, and cannot be used after payment.
    const third = await create();
    const thirdCheckout = await json(await call('/checkout/' + third));
    await call('/checkout/' + third + '/cancel', 403, post({}));
    await call('/checkout/' + third + '/cancel', 200, post({ token: thirdCheckout.cancel_token }));
    assert.equal((await json(await call('/checkout/' + third))).status, 'canceled');
    await check(third, 'ABC1234567', 'canceled');

    // The dashboard's JSON payment endpoint must use the same server-side creator.
    data.paylink.users.a.skipTrx = false;
    const apiPaymentResponse = await call('/v1/payments', 201, post(
      { amount: 151, order_id: 'API_TEST' }, { 'X-API-Key': key }
    ));
    const apiPayment = await json(apiPaymentResponse);
    assert.equal(apiPayment.ok, true);
    assert.match(apiPayment.checkout_url, /^\/pay\.html\?p=pay_/);
    const apiId = apiPayment.payment_id;
    assert.equal((await json(await call('/checkout/' + apiId))).skipTrx, false);
    data.paylink.users.a.skipTrx = true;

    // false and omitted skipTrx both require a TrxID; sender-only matching stays closed.
    async function senderOnlyPayment(amount, trx, omitSkip) {
      if (omitSkip) delete data.paylink.users.a.skipTrx;
      else data.paylink.users.a.skipTrx = false;
      const response = await call('/v1/payments', 201, post(
        { amount, order_id: `SENDER_${amount}` }, { 'X-API-Key': key }
      ));
      const payment = await json(response);
      const paymentId = payment.payment_id;
      assert.equal((await json(await call('/checkout/' + paymentId))).skipTrx, false);
      data.paylink.txns.a[`txn_${amount}`] = {
        id: `txn_${amount}`, sender: '01800000000', amount, trxId: trx,
        timestamp: Date.now(), isUsed: false
      };
      const senderResult = await json(await call(`/checkout/${paymentId}/live_check`, 200, post({ sender_number: '01800000000' })));
      assert.equal(senderResult.status, 'pending', 'sender-only match must fail closed');
      const trxResult = await json(await call(`/checkout/${paymentId}/live_check`, 200, post({ trx_id: trx })));
      assert.equal(trxResult.status, 'paid');
    }
    await senderOnlyPayment(152, 'FALSE12345', false);
    await senderOnlyPayment(153, 'OMIT12345', true);
    data.paylink.users.a.skipTrx = true;

    // Existing query parameters and fragments survive signed return URL generation.
    const returnUrl = 'https://merchant.test/thanks?foo=bar#receipt';
    const returnResponse = await call('/v1/go?key=' + key + '&amount=154&success_url=' + encodeURIComponent(returnUrl), 302);
    const returnLocation = new URL(returnResponse.headers.get('location'), base);
    const returnId = returnLocation.searchParams.get('p');
    data.paylink.txns.a.txn_return = {
      id: 'txn_return', sender: '01800000000', amount: 154, trxId: 'RETURN123',
      timestamp: Date.now(), isUsed: false
    };
    const returnPaid = await check(returnId, 'RETURN123', 'paid');
    const signedReturn = new URL(returnPaid.return_url);
    assert.equal(signedReturn.searchParams.get('foo'), 'bar');
    assert.equal(signedReturn.hash, '#receipt');
    assert.equal(signedReturn.searchParams.get('payment_id'), returnId);
    assert.ok(signedReturn.searchParams.get('token'));

    // Legacy records use created_at/expires_at in seconds and trx_id in the SMS row.
    const legacyId = 'pay_legacy_test';
    data.paylink.payments[legacyId] = {
      id: legacyId, payment_id: legacyId, userId: 'a', amount: 155,
      status: 'pending', orderId: 'LEGACY', template: 'classic', skipTrx: false,
      created_at: Math.floor((Date.now() - 1000) / 1000),
      expires_at: Math.floor((Date.now() + 300000) / 1000)
    };
    data.paylink.txns.a.txn_legacy = {
      id: 'txn_legacy', sender: '01800000000', amount: 155, trx_id: 'LEGACY123',
      timestamp: Math.floor(Date.now() / 1000), isUsed: false
    };
    const legacyCheckout = await json(await call('/checkout/' + legacyId));
    assert.ok(legacyCheckout.expires_at > Date.now(), 'legacy expiry must be normalized to ms');
    await check(legacyId, 'LEGACY123', 'paid');

    // A merchant-level sms_id deduplicates even when the TrxID changes.
    const dedupSms = {
      ...sms,
      sms_id: 'sms-dedup-1',
      message: 'You have received Tk 156.00 from 01800000000 TrxID DEDUP1234',
      timestamp: Date.now()
    };
    await call('/v1/webhook_sms', 200, post(dedupSms));
    const countAfterDedup = Object.keys(data.paylink.txns.a).length;
    await call('/v1/webhook_sms', 200, post({
      ...dedupSms,
      message: 'You have received Tk 157.00 from 01800000000 TrxID DEDUP5678'
    }));
    assert.equal(Object.keys(data.paylink.txns.a).length, countAfterDedup);
    assert.equal(Object.values(data.paylink.txns.a).some(row => row.trxId === 'DEDUP5678'), false);

    // Return URLs fail closed: only HTTPS URLs without embedded credentials.
    for (const badUrl of [
      'javascript:alert(1)', 'http://merchant.test/thanks',
      'https://user:pass@merchant.test/thanks'
    ]) {
      await call('/v1/go?key=' + key + '&amount=160&success_url=' + encodeURIComponent(badUrl), 400);
    }

    // A configured domain lock rejects external return URLs, while /go always
    // keeps its own redirect on the local checkout origin.
    data.paylink.users.a.allowedDomain = 'merchant.test';
    await call('/v1/go?key=' + key + '&amount=161&success_url=' + encodeURIComponent('https://evil.test/thanks'), 400);
    const previousSiteUrl = process.env.SITE_URL;
    process.env.SITE_URL = 'https://evil.test';
    const lockedResponse = await call('/v1/go?key=' + key + '&amount=162&success_url=' + encodeURIComponent('https://merchant.test/thanks'), 302);
    const lockedLocation = new URL(lockedResponse.headers.get('location'), base);
    assert.equal(lockedLocation.pathname, '/pay.html');
    assert.equal(lockedLocation.origin, new URL(base).origin);
    if (previousSiteUrl === undefined) delete process.env.SITE_URL;
    else process.env.SITE_URL = previousSiteUrl;

    // Paid legacy records cannot expose an invalid stored return URL through
    // either checkout info or the already-paid live_check response.
    const badLegacyId = 'pay_bad_return_legacy';
    data.paylink.payments[badLegacyId] = {
      id: badLegacyId, payment_id: badLegacyId, userId: 'a', amount: 163,
      status: 'paid', successUrl: 'https://evil.test/thanks',
      return_url: 'https://evil.test/thanks?token=old', trxId: 'OLDBAD123', token: 'old'
    };
    const badLegacyCheckout = await json(await call('/checkout/' + badLegacyId));
    assert.equal(badLegacyCheckout.return_url, '');
    const badLegacyLive = await json(await call('/checkout/' + badLegacyId + '/live_check', 200, post({ trx_id: 'OLDBAD123' })));
    assert.equal(badLegacyLive.return_url, '');
    delete data.paylink.users.a.allowedDomain;

    await call('/v1/history?key=' + key);
    console.log(checks + ' HTTP checks passed (routes, templates, SMS window, matching, cancel, compatibility)');
  } catch (error) {
    console.error(error);
    process.exitCode = 1;
  } finally {
    server.close();
  }
});
