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
  const post = body => ({
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });
  const json = async response => response.json();

  try {
    for (const path of [
      '/', '/health', '/merchant.html', '/merchant/login', '/merchant/register',
      '/merchant/dashboard', '/demo.html', '/pay.html', '/bkashv1.html', '/panel.css', '/config.js'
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

    await call('/v1/history?key=' + key);
    console.log(checks + ' HTTP checks passed (routes, templates, SMS window, matching, cancel)');
  } catch (error) {
    console.error(error);
    process.exitCode = 1;
  } finally {
    server.close();
  }
});
