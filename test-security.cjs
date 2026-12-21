const assert = require('node:assert/strict');
const key = 'pk_test_1234567890abcdef';
const data = {
  paylink: {
    users: { a: { name: 'Sample', pkKey: key, bkashNumber: '01700000000', webhookUrl: 'http://127.0.0.1:9999/hook' } },
    apikeys: { [key]: { userId: 'a' } },
    payments: {},
    txns: {},
    usedTrx: {},
    usedTrxGlobal: {},
  },
};

function ref(p) {
  const parts = p.split('/').filter(Boolean);
  const last = parts.pop();
  const obj = parts.reduce((o, k) => (o[k] ??= {}), data);
  return {
    once: async () => ({ val: () => structuredClone(obj[last]) }),
    set: async (x) => (x === null ? delete obj[last] : (obj[last] = x)),
    update: async (patch) => (obj[last] = Object.assign({}, obj[last], patch)),
    orderByChild: () => ({
      equalTo: (v) => ({
        once: async () => ({
          val: () => Object.fromEntries(Object.entries(obj[last] || {}).filter(([, r]) => r && r.userId === v)),
        }),
      }),
    }),
    transaction: async (fn) => {
      const v = fn(obj[last] ?? null);
      if (v !== undefined) obj[last] = v;
      return { committed: v !== undefined, snapshot: { exists: () => !!v, val: () => v ?? obj[last] ?? null } };
    },
  };
}

require.cache[require.resolve('firebase-admin')] = {
  loaded: true,
  exports: { apps: [{}], database: () => ({ ref }) },
};

process.env.TOKEN_SECRET = 't'.repeat(48);
process.env.RATE_LIMIT = 'off';
process.env.ALLOW_IFRAME = 'false';

const server = require('./server').listen(0, '127.0.0.1', async () => {
  let n = 0;
  try {
    const base = 'http://127.0.0.1:' + server.address().port;
    const call = async (p, init) => {
      const r = await fetch(base + p, init);
      n++;
      return r;
    };

    // Security headers
    let r = await call('/health');
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(r.headers.get('x-frame-options'), 'DENY');
    assert.match(r.headers.get('content-security-policy') || '', /frame-ancestors 'none'/);
    assert.ok(r.headers.get('strict-transport-security'));
    assert.equal(r.headers.get('referrer-policy'), 'no-referrer');
    assert.equal(r.headers.get('x-powered-by'), null);

    // Input validation
    r = await call('/v1/go?key=' + key + '&amount=150&order_id=' + 'x'.repeat(101));
    assert.equal(r.status, 400);
    r = await call('/v1/webhook_sms', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ api_key: key, device_id: 'd1', sender: 'bKash', message: 'x'.repeat(3001) }),
    });
    assert.equal(r.status, 400);
    r = await call('/checkout/bad!pid');
    assert.equal(r.status, 400);

    // SSRF webhook URL rejection on /v1/go & /v1/webhook/test
    r = await call('/v1/go?key=' + key + '&amount=150&webhook_url=' + encodeURIComponent('http://127.0.0.1/steal'));
    assert.equal(r.status, 400);
    r = await call('/v1/webhook/test', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-API-Key': key },
      body: JSON.stringify({ webhook_url: 'https://169.254.169.254/latest/meta-data/' }),
    });
    const ssrfRes = await r.json();
    assert.equal(ssrfRes.ok, false);

    // Legacy path rewrite
    r = await call('/api.php/health');
    assert.equal(r.status, 200);
    r = await call('/api/v1/history');
    assert.equal(r.status, 401);
    r = await call('/apifoo');
    assert.equal(r.status, 404);
    r = await call('/definitely-missing-page');
    assert.equal(r.status, 404);

    server.close();

    // Phase B — rate limit active
    delete require.cache[require.resolve('./server')];
    process.env.RATE_LIMIT = '';
    process.env.RATE_LIMIT_MAX = '5';
    const s2 = require('./server').listen(0, '127.0.0.1', async () => {
      let m = 0;
      try {
        const b2 = 'http://127.0.0.1:' + s2.address().port;
        let last;
        for (let i = 0; i < 6; i++) {
          last = await fetch(b2 + '/health');
          m++;
        }
        assert.equal(last.status, 429);
        const body = await last.json();
        assert.equal(body.ok, false);
        assert.ok(body.error);
        console.log(`${n + m} security checks passed (headers, validation, SSRF block, legacy paths, rate-limit 429)`);
      } catch (e) {
        console.error(e);
        process.exitCode = 1;
      } finally {
        s2.close();
      }
    });
  } catch (e) {
    console.error(e);
    process.exitCode = 1;
    server.close();
  }
});
