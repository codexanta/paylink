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

  console.log('Frontend checks passed (auth source, dynamic templates, clean routes)');
})().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
