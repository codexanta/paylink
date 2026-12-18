const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const merchant = fs.readFileSync('public/merchant.html', 'utf8');
const demo = fs.readFileSync('public/demo.html', 'utf8');
const index = fs.readFileSync('public/index.html', 'utf8');
const privacy = fs.readFileSync('public/privacy.html', 'utf8');
const terms = fs.readFileSync('public/terms.html', 'utf8');
const pay = fs.readFileSync('public/pay.html', 'utf8');
const bkash = fs.readFileSync('public/bkashv1.html', 'utf8');
const merchantScript = [...merchant.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(match => match[1])[0];
const payScript = pay.match(/<script>([\s\S]*?)<\/script>/)[1];
const bkashScript = bkash.match(/<script>([\s\S]*?)<\/script>/)[1];

function merchantContext({ authenticated = true, keepLoadDash = false } = {}) {
  const elements = new Map();
  function element(id) {
    if (!elements.has(id)) elements.set(id, {
      id, value: '', textContent: '', innerText: '', innerHTML: '', hidden: false,
      checked: false, disabled: false, style: {}, options: [], children: [],
      classList: { toggle() {}, add() {}, remove() {} },
      addEventListener() {}, setAttribute() {}, focus() {}, select() {}, remove() {},
      appendChild(child) {
        this.children.push(child);
        if (this.id === 'selTemplate') this.options.push(child);
        return child;
      },
      replaceChildren(...children) { this.children = children; this.options = []; }
    });
    return elements.get(id);
  }
  const url = new URL('https://pay.test/merchant/dashboard');
  const location = {
    pathname: url.pathname, hash: '', origin: url.origin, href: url.href,
    replace(next) {
      const nextUrl = new URL(next, this.origin);
      this.pathname = nextUrl.pathname; this.hash = nextUrl.hash; this.href = nextUrl.href;
    }
  };
  const context = {
    console, URL, URLSearchParams, location,
    history: {
      replaceState(_a, _b, next) { location.replace(next); },
      pushState(...args) { this.replaceState(...args); }
    },
    document: {
      readyState: 'loading', getElementById: element, createElement: element,
      addEventListener() {}, querySelector: () => element('query'), querySelectorAll: () => [],
      body: { appendChild() {} }
    },
    window: {
      PL_CONFIG: {
        templatePages: { classic: '/pay.html', bkash_v1: '/bkashv1.html', bkashv1: '/bkashv1.html' },
        directBase: '', apiBase: ''
      },
      fbAuth: {
        currentUser: authenticated ? { uid: 'u', emailVerified: true, getIdToken: async () => 'token' } : null,
        authStateReady: async () => {}
      },
      addEventListener() {}
    },
    localStorage: { removeItem() {}, setItem() {} },
    sessionStorage: { getItem() { return null; } }, navigator: {},
    fetch: async () => { throw new Error('unexpected network request'); },
    setTimeout, clearTimeout, alert() {}, confirm() { return true; }
  };
  vm.createContext(context);
  vm.runInContext(merchantScript, context);
  if (!keepLoadDash) context.loadDash = async () => { context.dashLoaded = (context.dashLoaded || 0) + 1; };
  return { context, element, location };
}

function checkoutContext(skipTrx, includeSkip = true, options = {}) {
  const elements = new Map();
  const element = id => {
    if (!elements.has(id)) elements.set(id, {
      id, value: '', textContent: '', hidden: false, style: {},
      classList: { toggle() {}, add() {}, remove() {} },
      addEventListener() {}, focus() {}, removeAttribute() {}
    });
    return elements.get(id);
  };
  const location = { search: '?p=pay_test', origin: 'https://pay.test', replace(next) { this.replaced = next; } };
  const checkout = Object.assign({
    payment_id: 'pay_test', template: 'bkash_v1', status: 'pending',
    expires_at: Date.now() + 300000, amount: 100, merchant_name: 'Shop',
    bkash_number: '01700000000', order_id: 'ORDER', merchant_logo: ''
  }, options.checkout || {});
  if (includeSkip) checkout.skipTrx = skipTrx;
  const context = {
    console, URL, URLSearchParams, location,
    document: { getElementById: element },
    window: { PL_CONFIG: { templatePages: options.templatePages || { classic: '/pay.html', bkash_v1: '/bkashv1.html' } } },
    fetch: async () => ({ ok: true, json: async () => structuredClone(checkout) }),
    setTimeout, clearTimeout
  };
  vm.createContext(context);
  vm.runInContext(payScript, context);
  return { context, element, location };
}

function bkashContext(skipTrx, includeSkip = true) {
  const elements = new Map();
  const element = id => {
    if (!elements.has(id)) elements.set(id, {
      id, value: '', textContent: '', hidden: false, style: {},
      classList: { toggle() {}, add() {}, remove() {} }
    });
    return elements.get(id);
  };
  const location = { search: '?p=pay_test', replace(next) { this.replaced = next; } };
  const checkout = {
    payment_id: 'pay_test', template: 'bkash_v1', status: 'pending',
    expires_at: Date.now() + 300000, amount: 100, merchant_name: 'Shop',
    bkash_number: '01700000000', order_id: 'ORDER', merchant_logo: ''
  };
  if (includeSkip) checkout.skipTrx = skipTrx;
  const context = {
    console, URL, URLSearchParams, location,
    document: { getElementById: element, querySelectorAll: () => [] },
    window: {}, fetch: async () => ({ ok: true, json: async () => structuredClone(checkout) }),
    setInterval, clearInterval, confirm: () => true, navigator: {}
  };
  vm.createContext(context);
  vm.runInContext(bkashScript, context);
  return { context, element, location };
}

async function settle() {
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
}

function checkTabs(file) {
  const html = fs.readFileSync(file, 'utf8');
  const script = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)]
    .map(match => match[1]).find(source => source.includes('function tab'));
  assert.ok(script, `${file}: tab helper missing`);
  const buttons = Array.from({ length: 6 }, (_, i) => ({
    textContent: `Tab ${i}`, classList: { toggle() {} }
  }));
  const headings = Array.from({ length: 5 }, () => ({ hidden: false, nextElementSibling: { hidden: false } }));
  const stats = { hidden: true };
  const heading = { textContent: '' };
  const context = {
    document: {
      querySelectorAll(selector) {
        if (selector === 'aside button') return buttons;
        if (selector === '#v-app h2') return headings;
        return [];
      },
      querySelector(selector) { return selector === '.stats' ? stats : null; },
      getElementById(id) { return id === 'heading' ? heading : null; }
    },
    window: { scrollTo() {} }
  };
  vm.createContext(context);
  vm.runInContext(script, context);
  assert.equal(stats.hidden, false, `${file}: tab 0 must show stats`);
  assert.ok(headings.every(item => item.hidden && item.nextElementSibling.hidden), `${file}: tab 0 must hide sections`);
  context.tab(5);
  assert.equal(stats.hidden, true);
  assert.equal(headings[0].hidden, false);
  assert.equal(heading.textContent, 'Tab 5');
  context.tab();
  assert.equal(stats.hidden, false, `${file}: omitted tab must default to tab 0`);
  assert.ok(headings.every(item => item.hidden));
}

(async () => {
  // Dashboard and demo both start on the overview without exposing section content.
  checkTabs('public/merchant.html');
  checkTabs('public/demo.html');

  // Demo navigation and auth forms are deliberate non-live stubs.
  const demoScript = [...demo.matchAll(/<script>([\s\S]*?)<\/script>/g)]
    .map(match => match[1]).find(source => source.includes('function go(name)'));
  const demoLocation = { href: '' };
  const demoContext = { location: demoLocation, alert() {} };
  vm.createContext(demoContext);
  vm.runInContext(demoScript, demoContext);
  let prevented = false;
  assert.equal(demoContext.doLogin({ preventDefault() { prevented = true; } }), false);
  assert.equal(prevented, true);
  prevented = false;
  assert.equal(demoContext.doRegister({ preventDefault() { prevented = true; } }), false);
  assert.equal(prevented, true);
  demoContext.go('login');
  assert.equal(demoLocation.href, '/merchant/login');
  demoContext.go('register');
  assert.equal(demoLocation.href, '/merchant/register');
  demoContext.go('home');
  assert.equal(demoLocation.href, '/');

  // The landing-page dialog uses explicit DOM references, not implicit globals.
  assert.ok(index.includes("document.getElementById('demo').showModal()"));
  assert.ok(index.includes("document.getElementById('result').textContent"));
  assert.ok(!index.includes('demo.showModal()'));
  assert.ok(index.includes('/privacy.html') && index.includes('/terms.html'));
  assert.ok(demo.includes('DEMO ONLY') && demo.includes('No Real Payments'), 'demo page must be clearly labelled');
  assert.ok(bkash.includes('Not affiliated with bKash'), 'bKash-style checkout must disclose third-party status');
  assert.ok(index.includes('ডেমোনস্ট্রেশন ডেটা'), 'landing demo data must be clearly labelled');
  assert.ok(privacy.includes('Firebase') && privacy.includes('SMS'), 'privacy policy must cover service data flows');
  assert.ok(terms.includes('SMS-based matching') && terms.includes('Acceptable use'), 'terms must cover verification and acceptable use');
  for (const legalPage of [privacy, terms]) {
    assert.ok(!/<script[^>]+src=/i.test(legalPage), 'legal pages must not load third-party scripts');
    assert.ok(legalPage.includes('lang="bn"'), 'legal pages must declare Bengali language');
  }

  // A background dashboard refresh cannot overwrite an edited profile field.
  const profile = merchantContext({ keepLoadDash: true });
  const users = {
    u: { name: 'User U', bkashNumber: '01700000000', merchantLogo: 'https://old.test/u.png', template: 'classic', skipTrx: true },
    v: { name: 'User V', bkashNumber: '01800000000', merchantLogo: 'https://old.test/v.png', template: 'classic', skipTrx: false }
  };
  profile.context.rtdb = async path => {
    if (path.startsWith('/users/')) return users[path.slice('/users/'.length)] || {};
    if (path === '/templates') return { classic: '<html></html>', bkash_v1: '<html></html>' };
    return {};
  };
  await profile.context.loadDash();
  assert.equal(profile.element('merchantLogo').value, users.u.merchantLogo);
  profile.element('merchantLogo').value = 'https://draft.test/logo.png';
  profile.context.markProfileDirty('merchantLogo');
  users.u.merchantLogo = 'https://server.test/late.png';
  await profile.context.loadDash();
  assert.equal(profile.element('merchantLogo').value, 'https://draft.test/logo.png');
  profile.context.window.fbAuth.currentUser = { uid: 'v', emailVerified: true, getIdToken: async () => 'token' };
  await profile.context.loadDash();
  assert.equal(profile.element('merchantLogo').value, users.v.merchantLogo, 'account switch leaked a draft');
  assert.equal(profile.element('merchantNameInput').value, 'User V');

  // A save that is still in flight must not clear a newer edit or undo domain normalization.
  const saving = merchantContext();
  const values = {
    merchantNameInput: 'Shop', bkash: '01700000000', merchantLogo: 'https://old.test/logo.png',
    merchantSuccessUrl: 'https://new.test/thanks', merchantDomain: 'https://NEW.test/path',
    merchantWebhook: 'https://new.test/ipn', selTemplate: 'classic'
  };
  for (const [id, value] of Object.entries(values)) saving.element(id).value = value;
  saving.element('skipTrx').checked = false;
  let patchBody = null, patchCalls = 0, finishPatch;
  saving.context.rtdb = (path, method, body) => {
    if (method === 'PATCH') {
      patchCalls++; patchBody = body;
      return new Promise(resolve => { finishPatch = resolve; });
    }
    return Promise.resolve({});
  };
  const savePromise = saving.context.saveShopSettings();
  assert.equal(patchCalls, 1);
  saving.element('merchantLogo').value = 'https://edited-during-save.test/logo.png';
  saving.context.markProfileDirty('merchantLogo');
  finishPatch({});
  await savePromise;
  assert.equal(patchBody.allowedDomain, 'new.test');
  assert.equal(patchBody.skipTrx, false);
  assert.equal(saving.element('merchantDomain').value, 'new.test');
  assert.equal(saving.element('merchantLogo').value, 'https://edited-during-save.test/logo.png');
  saving.context.setProfileValue('merchantLogo', 'https://server.test/refresh.png');
  assert.equal(saving.element('merchantLogo').value, 'https://edited-during-save.test/logo.png');
  const beforeInvalidSave = patchCalls;
  saving.element('merchantDomain').value = 'other.test';
  await saving.context.saveShopSettings();
  assert.equal(patchCalls, beforeInvalidSave, 'mismatched success URL/domain must not PATCH');
  assert.match(saving.element('shopOk').textContent, /ডোমেইন/);

  // Dashboard test payments go through POST /v1/payments with the API key header.
  const testPayment = merchantContext();
  testPayment.element('testAmt').value = '200';
  testPayment.context.rtdb = async () => ({ pkKey: 'pk_test_1234567890', bkashNumber: '01700000000' });
  let paymentRequest;
  testPayment.context.fetch = async (url, options) => {
    paymentRequest = { url, options };
    return { ok: true, json: async () => ({ ok: true, payment_id: 'pay_test' }) };
  };
  await testPayment.context.testPay();
  assert.equal(paymentRequest.url, '/v1/payments');
  assert.equal(paymentRequest.options.method, 'POST');
  assert.equal(paymentRequest.options.headers['X-API-Key'], 'pk_test_1234567890');
  assert.equal(JSON.parse(paymentRequest.options.body).amount, 200);

  // Both checkout renderers fail closed when skipTrx is false or absent.
  for (const includeSkip of [true, false]) {
    const classic = checkoutContext(false, includeSkip);
    await settle();
    assert.equal(classic.location.replaced, undefined, 'false/omitted skipTrx must stay in Classic');
    assert.equal(classic.element('verify').hidden, false);
    const direct = bkashContext(false, includeSkip);
    await settle();
    assert.equal(direct.location.replaced, '/pay.html?p=pay_test&classic=1');
  }
  const enabled = checkoutContext(true);
  await settle();
  assert.equal(enabled.location.replaced, '/bkashv1.html?p=pay_test');

  // A template URL must never become an external redirect.
  const externalTemplate = checkoutContext(true, true, {
    templatePages: { bkash_v1: 'https://evil.test/phish' }
  });
  await settle();
  assert.equal(externalTemplate.location.replaced, undefined);
  assert.match(externalTemplate.element('notice').textContent, /safe local renderer/);

  // Paid checkout never creates a link from a malformed return URL.
  const invalidReturn = checkoutContext(true, true, {
    checkout: { template: 'classic', status: 'paid', return_url: 'javascript:alert(1)' }
  });
  await settle();
  assert.equal(invalidReturn.element('back').hidden, true);
  assert.match(invalidReturn.element('error').textContent, /নিরাপদ নয়/);
  const validReturn = checkoutContext(true, true, {
    checkout: { template: 'classic', status: 'paid', return_url: 'https://merchant.test/thanks?token=ok' }
  });
  await settle();
  assert.equal(validReturn.element('back').hidden, false);
  assert.equal(validReturn.element('back').href, 'https://merchant.test/thanks?token=ok');

  // Local rules deny all client payment writes, even for the invoice owner.
  const rules = JSON.parse(fs.readFileSync('firebase-rules.json', 'utf8'));
  assert.equal(rules.rules.paylink.payments.$pid['.write'], false);

  console.log('Frontend edge checks passed (tabs, demo, drafts, account switch, saves, testPay, TrxID fallback, rules)');
})().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
