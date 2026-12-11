import assert from 'node:assert/strict';
import test from 'node:test';
import Stripe from 'stripe';
import { openAccounts } from '../../../../app/Models/AccountStore.mjs';
import { freshDatabase } from '../../../../tests/Support/fresh-database.mjs';
import { stripeCheckout } from '../../integrations/StripeCheckout.mjs';

const start = Date.parse('2035-09-01T10:00:00Z');
const origin = 'http://localhost';
const webhookSecret = 'whsec_recovery_fixture';
const stripeConfig = { secretKey: ['sk', 'test', 'fixture'].join('_'), webhookSecret };

function watchStripe(t, respond) {
  const requests = [];
  const transport = Object.getPrototypeOf(Stripe.createNodeHttpClient());
  t.mock.method(transport, 'makeRequest', async (host, _port, path, method, headers, body) => {
    const request = { host, path, method, key: headers['Idempotency-Key'], fields: new URLSearchParams(body) };
    requests.push(request);
    return respond(request, requests.length);
  });
  return requests;
}

function response(status, value, headers = {}) {
  const result = new Stripe.HttpClientResponse(status, { 'request-id': 'req_fixture', ...headers });
  result.toJSON = async () => structuredClone(value);
  return result;
}

const rejection = (status = 400, type = 'invalid_request_error', code, headers) => response(status, { error: { type, code, message: 'Fixture rejection' } }, headers);
const transportError = code => Object.assign(new Error('Fixture transport failure'), { code });

function fixture(t, filename = ':memory:') {
  let now = start;
  const clock = () => now, accounts = openAccounts({ filename, now: clock });
  t.after(() => accounts.close());
  const { ticketing: store } = accounts;
  store.bindStripeMode('test');
  function user(name) {
    const account = accounts.register({ name, email: `${name}@example.test`, hash: 'test-only' });
    accounts.verifyEmail(accounts.issueToken(account.id, 'verify'), account.id);
    return account;
  }
  const organizer = user('organizer');
  accounts.grantAdmin(organizer.id, organizer.email);
  const alice = user('alice').id, bob = user('bob').id;
  const create = overrides => store.createEvent(organizer.id, { title: 'Paid Event', venue: 'Hall', startsAt: '2035-09-01T20:00',
    mode: 'numbered', capacity: '1', seatsPerRow: '1', price: '15000', currency: 'PHP', ...overrides });
  return { store, payments: stripeCheckout(stripeConfig), create, alice, bob, clock, advance: ms => { now += ms; } };
}

function sessionFor(order, fields = {}) {
  return { id: `cs_test_${order.id}`, status: 'open', mode: 'payment', payment_status: 'unpaid', livemode: false,
    amount_total: order.amount, currency: order.currency.toLowerCase(), client_reference_id: order.id,
    metadata: { baseplateOrder: order.id }, expires_at: order.checkoutUntil, url: 'https://checkout.stripe.com/c/pay/fixture', ...fields };
}

function signedSession(payments, session) {
  const payload = JSON.stringify({ type: `checkout.session.${session.status === 'expired' ? 'expired' : 'completed'}`, livemode: false, data: { object: session } });
  return payments.event(Buffer.from(payload), Stripe.webhooks.generateTestHeaderString({ payload, secret: webhookSecret }));
}

test('a definitive first Stripe create rejection releases the held seat', async t => {
  let denied;
  const requests = watchStripe(t, () => denied);
  const { store, create, alice, bob, payments } = fixture(t);
  for (const status of [400, 404, 401, 403]) {
    denied = rejection(status);
    const event = create(), held = store.reserve(alice, event.id, { seats: 'A1' });
    await assert.rejects(payments.start(store, alice, held.id, origin), { status: 502 });
    assert.equal(store.order(alice, held.id).state, 'cancelled', `Stripe ${status}`);
    assert.equal(store.reserve(bob, event.id, { seats: 'A1' }).state, 'held');
  }
  assert.equal(requests.length, 4);
  assert.ok(requests.every(({ host, path, method }) => host === 'api.stripe.com' && path === '/v1/checkout/sessions' && method === 'POST'));
});

test('Stripe does not silently retry Checkout creation on a closed socket', async t => {
  const requests = watchStripe(t, (_request, attempt) => {
    if (attempt === 1) throw transportError('ECONNRESET');
    return rejection();
  });
  const { store, create, alice, bob, payments } = fixture(t);
  const event = create(), held = store.reserve(alice, event.id, { seats: 'A1' });
  await assert.rejects(payments.start(store, alice, held.id, origin), { status: 502, message: /stays locked/ });
  assert.equal(requests.length, 1);
  assert.throws(() => store.reserve(bob, event.id, { seats: 'A1' }), { status: 409 });
});

test('a Stripe client with an opaque transport is not evidence of a sole attempt', async t => {
  const requests = watchStripe(t, (_request, attempt) => {
    if (attempt === 1) throw transportError('EPIPE');
    return rejection();
  });
  const { store, create, alice } = fixture(t);
  const payments = stripeCheckout(stripeConfig, new Stripe(stripeConfig.secretKey));
  const held = store.reserve(alice, create().id, { seats: 'A1' });
  await assert.rejects(payments.start(store, alice, held.id, origin), { status: 502, message: /stays locked/ });
  assert.equal(requests.length, 2);
  assert.equal(store.order(alice, held.id).state, 'checkout');
});

test('uncertain Stripe creates survive a later rejection and release only on signed expiry', async t => {
  let next;
  const requests = watchStripe(t, () => {
    const error = next;
    next = undefined;
    return error ? error() : rejection();
  });
  const { store, create, alice, bob, payments, advance, clock } = fixture(t);
  for (const cause of [
    () => { throw transportError('ETIMEDOUT'); },
    () => { throw transportError('ECONNREFUSED'); },
    () => rejection(500, 'api_error'),
    () => rejection(429, 'invalid_request_error', 'rate_limit'),
    () => rejection(400, 'idempotency_error'),
    () => rejection(400, 'invalid_request_error', 'idempotency_key_in_use'),
    () => rejection(400, 'invalid_request_error', 'lock_timeout'),
    () => rejection(400, 'invalid_request_error', 'parameter_invalid_integer', { 'stripe-should-retry': 'true' }),
  ]) {
    next = cause;
    const event = create(), held = store.reserve(alice, event.id, { seats: 'A1' });
    const attemptsBefore = requests.length;
    const locked = { status: 502, message: /stays locked/ };
    await assert.rejects(payments.start(store, alice, held.id, origin), locked);
    assert.equal(requests.length, attemptsBefore + 1);
    advance(46 * 60_000);
    const pending = store.order(alice, held.id);
    assert.equal(pending.state, 'checkout');
    assert.ok(clock() > pending.checkoutUntil * 1000);
    assert.throws(() => store.reserve(bob, event.id, { seats: 'A1' }), { status: 409 });
    await assert.rejects(payments.start(store, alice, held.id, origin), locked);
    assert.deepEqual(requests.slice(attemptsBefore).map(({ key }) => key), Array(2).fill(`baseplate-ticket-${held.id}`));
    assert.equal(store.order(alice, held.id).state, 'checkout');
    assert.equal(store.applyCheckout(signedSession(payments, sessionFor(pending, { status: 'expired' }))), true);
    assert.equal(store.reserve(bob, event.id, { seats: 'A1' }).state, 'held');
  }
});

test('a second SQLite connection invalidates first rejection release while both creates are in flight', { timeout: 5000 }, async t => {
  const { filename, cleanup } = await freshDatabase();
  const { store, create, alice, bob, payments, clock } = fixture(t, filename);
  const other = openAccounts({ filename, now: clock });
  t.after(async () => { other.close(); await cleanup(); });
  let observed, rejectFirst;
  const firstRequest = new Promise(resolve => { observed = resolve; });
  const firstResponse = new Promise(resolve => { rejectFirst = () => resolve(rejection()); });
  const requests = watchStripe(t, (_request, attempt) => {
    if (attempt === 1) { observed(); return firstResponse; }
    return rejection();
  });
  const event = create(), held = store.reserve(alice, event.id, { seats: 'A1' });
  const locked = { status: 502, message: /stays locked/ };
  const first = assert.rejects(payments.start(store, alice, held.id, origin), locked);
  try {
    await firstRequest;
    await assert.rejects(payments.start(other.ticketing, alice, held.id, origin), locked);
  } finally {
    rejectFirst();
    await first;
  }
  assert.deepEqual(requests.map(({ key }) => key), Array(2).fill(`baseplate-ticket-${held.id}`));
  assert.equal(other.ticketing.order(alice, held.id).state, 'checkout');
  assert.throws(() => other.ticketing.reserve(bob, event.id, { seats: 'A1' }), { status: 409 });
});

test('a definitive Stripe retrieval rejection cannot release an attached session', async t => {
  const { store, create, alice, bob, payments } = fixture(t);
  const event = create(), held = store.reserve(alice, event.id, { seats: 'A1' });
  const requests = watchStripe(t, ({ method }) => method === 'POST' ? response(200, sessionFor(store.order(alice, held.id))) : rejection(404));
  await payments.start(store, alice, held.id, origin);
  await assert.rejects(payments.start(store, alice, held.id, origin), { status: 502, message: /stays locked/ });
  assert.deepEqual(requests.map(({ method }) => method), ['POST', 'GET']);
  assert.equal(store.order(alice, held.id).checkoutSession, `cs_test_${held.id}`);
  assert.throws(() => store.reserve(bob, event.id, { seats: 'A1' }), { status: 409 });
});

test('the sales cutoff blocks retries that could create a session but still allows provider status refresh', async t => {
  const { store, create, alice, payments, advance } = fixture(t);
  const startsAt = '2035-09-01T10:42';
  const uncertain = store.reserve(alice, create({ startsAt }).id, { seats: 'A1' });
  const attached = store.reserve(alice, create({ startsAt }).id, { seats: 'A1' });
  const requests = watchStripe(t, ({ method, fields }, index) => {
    if (index === 1) throw transportError('ETIMEDOUT');
    if (method === 'POST') return response(200, sessionFor(store.order(alice, fields.get('client_reference_id'))));
    return response(200, sessionFor(store.order(alice, attached.id), { status: 'expired' }));
  });
  await assert.rejects(payments.start(store, alice, uncertain.id, origin), { status: 502, message: /stays locked/ });
  await payments.start(store, alice, attached.id, origin);
  assert.equal(Number(requests[1].fields.get('expires_at')) * 1000, attached.startsAt);
  advance(11 * 60_000);
  await assert.rejects(payments.start(store, alice, uncertain.id, origin), { status: 409, message: /closed/ });
  assert.equal(store.order(alice, uncertain.id).state, 'checkout');
  await payments.start(store, alice, attached.id, origin);
  assert.equal(store.order(alice, attached.id).state, 'expired');
  assert.deepEqual(requests.map(({ method }) => method), ['POST', 'POST', 'GET']);
});