const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const merchant = fs.readFileSync('public/merchant.html', 'utf8');
const bkash = fs.readFileSync('public/bkashv1.html', 'utf8');
const pay = fs.readFileSync('public/pay.html', 'utf8');

assert.ok(merchant.includes('onAuthStateChanged'), 'Firebase auth listener must be used');
assert.ok(!merchant.includes('localStorage.setItem("pl_uid"'), 'localStorage must not be an auth source');
assert.ok(merchant.includes('rtdb("/templates")'), 'dashboard must load RTDB templates');
assert.ok(!bkash.includes('firebaseio.com'), 'bKash template must not call RTDB directly');
assert.ok(!bkash.includes('api.php'), 'bKash template must use same-origin API routes');
assert.ok(bkash.includes('data:image/svg+xml;base64,'), 'original bKash logo must be embedded for offline preview');
assert.ok(bkash.includes('alt="bKash"'), 'bKash logo must retain its accessible label');
assert.ok(bkash.includes('onclick="goToStep(2)"'), 'original PAY button navigation must be preserved');
const exposed = bkash.match(/Object\.assign\(window,\s*\{([\s\S]*?)\}\)/);
assert.ok(exposed, 'inline bKash handlers must be exposed');
for (const name of ['goToStep', 'cancelPayment', 'validateNumber', 'startSendingMoney', 'copyNumber', 'manualRecheck', 'returnToMerchant']) {
  assert.ok(exposed[1].includes(name), `missing inline handler: ${name}`);
}
for (const id of ['checkingText', 'formError', 'pollError', 'cancelTitle', 'cancelText', 'step-paid']) {
  assert.ok(bkash.includes(`id="${id}"`), `missing bKash element: ${id}`);
}
assert.ok(pay.includes('templatePages'), 'checkout must use safe template router');

// Evaluate the classic merchant script with a small fake DOM to test URL transitions.
const scripts = [...merchant.matchAll(/<script(?:\s+type="module")?>([\s\S]*?)<\/script>/g)].map(match => match[1]);
const merchantScript = scripts[1];

function makeContext(path, authenticated) {
  const url = new URL(path, 'https://pay.test');
  const location = { pathname: url.pathname, hash: url.hash, origin: 'https://pay.test', href: url.href };
  const elements = new Map();
  function element(id) {
    if (!elements.has(id)) elements.set(id, {
      id, hidden: false, style: {}, textContent: '', innerText: '', value: '',
      classList: { toggle() {} }, replaceChildren() {}, appendChild() {}, options: []
    });
    return elements.get(id);
  }
  const context = {
    console, URL, location,
    history: {
      replaceState(_a, _b, next) {
        const nextUrl = new URL(next, location.origin);
        location.pathname = nextUrl.pathname;
        location.hash = nextUrl.hash;
        location.href = nextUrl.href;
      },
      pushState(...args) { this.replaceState(...args); }
    },
    document: {
      readyState: 'loading', getElementById: element, addEventListener() {}, createElement: element
    },
    window: {
      fbAuth: {
        currentUser: authenticated ? { uid: 'u', emailVerified: true, getIdToken: async () => 'token' } : null,
        authStateReady: async () => {}
      },
      addEventListener() {}
    },
    localStorage: { removeItem() {} }, sessionStorage: { getItem() {} }, navigator: {},
    fetch: async () => { throw new Error('network not used in routing test'); },
    setTimeout, clearTimeout, alert() {}, confirm() { return true; }
  };
  vm.createContext(context);
  vm.runInContext(merchantScript, context);
  context.loadDash = async () => { context.dashLoaded = (context.dashLoaded || 0) + 1; };
  return context;
}

(async () => {
  // The original inline PAY button must reach step 2 through a real window handler.
  const bkashScript = bkash.match(/<script>([\s\S]*?)<\/script>/)[1]
    .replace(/\n  init\(\);\n\}\)\(\);/, '\n})();');
  const bkashElements = {};
  const bkashElement = id => bkashElements[id] || (bkashElements[id] = {
    hidden: false,
    classList: { add() { this.active = true; }, remove() { this.active = false; } }
  });
  const bkashContext = {
    console, URLSearchParams, location: { search: '?p=pay_test' },
    document: { getElementById: bkashElement, querySelectorAll: () => [] },
    window: {}, fetch: async () => { throw new Error('unexpected fetch'); },
    setInterval, clearInterval, confirm: () => true, navigator: {}
  };
  vm.createContext(bkashContext);
  vm.runInContext(bkashScript, bkashContext);
  assert.equal(typeof bkashContext.window.goToStep, 'function');
  bkashContext.window.goToStep(2);
  assert.equal(bkashElements['step-2'].classList.active, true);
  for (const name of ['cancelPayment', 'validateNumber', 'startSendingMoney', 'copyNumber', 'manualRecheck', 'returnToMerchant']) {
    assert.equal(typeof bkashContext.window[name], 'function', name);
  }

  let context = makeContext('/merchant/dashboard#login', false);
  await context.render();
  assert.equal(context.location.pathname, '/merchant/login');
  assert.equal(context.location.hash, '');

  context = makeContext('/merchant/login#register', true);
  await context.render();
  assert.equal(context.location.pathname, '/merchant/dashboard');
  assert.equal(context.location.hash, '');
  assert.equal(context.dashLoaded, 1);

  context = makeContext('/merchant/dashboard#login', true);
  await context.render();
  assert.equal(context.location.pathname, '/merchant/dashboard');
  assert.equal(context.location.hash, '');

  context = makeContext('/merchant.html#register', false);
  await context.render();
  assert.equal(context.location.pathname, '/merchant/register');

  context = makeContext('/merchant.html#app', true);
  await context.render();
  assert.equal(context.location.pathname, '/merchant/dashboard');

  console.log('Frontend checks passed (auth source, dynamic templates, clean routes, bKash PAY navigation)');
})().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
