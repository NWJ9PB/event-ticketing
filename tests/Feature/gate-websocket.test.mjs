import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import test from 'node:test';
import { WebSocket } from 'ws';
import { createStarterApp } from '../../../../bootstrap/app.mjs';
import { openAccounts } from '../../../../app/Models/AccountStore.mjs';
import { freshDatabase } from '../../../../tests/Support/fresh-database.mjs';
import { serve } from '../../../../tests/Support/http.mjs';
import { appModules } from '../../../../modules/index.mjs';

const clock = () => Date.parse('2035-09-01T10:00:00Z');
const events = () => ({ signal: AbortSignal.timeout(6500) });

function login(store, name, admin = false) {
  const user = store.register({ name, email: `${name.toLowerCase()}@example.test`, hash: 'fixture-only' });
  store.verifyEmail(store.issueToken(user.id, 'verify'), user.id);
  if (admin) store.grantAdmin(user.id, user.email);
  return { ...user, token: store.startSession(user.id).token };
}

async function fixture(t, overrides = {}) {
  const { filename, cleanup } = await freshDatabase();
  const store = openAccounts({ filename, now: clock });
  const admin = login(store, 'Admin', true), viewer = login(store, 'Monitor'), buyer = login(store, 'Buyer');
  const event = store.ticketing.createEvent(admin.id, { title: 'Show', venue: 'Venue', startsAt: '2035-09-01T20:00', mode: 'general', capacity: '2', price: '0', currency: 'PHP' });
  const [{ gates: [gate] }] = store.ticketing.manage(admin.id);
  const side = store.ticketing.createGate(admin.id, event.id, 'Side');
  store.ticketing.setGateStaff(admin.id, gate.id, viewer.email, true);
  const hold = store.ticketing.reserve(buyer.id, event.id, { quantity: '1' });
  store.ticketing.claimFree(buyer.id, hold.id);
  const [{ id }] = store.ticketing.order(buyer.id, hold.id).tickets;
  const { code } = store.ticketing.ticket(buyer.id, id);
  const options = { database: filename, clock, sharedRuntime: true, secret: randomBytes(32), ...overrides };
  const apps = [createStarterApp(options), createStarterApp(options)];
  t.after(() => apps.forEach(app => app.closeSockets()));
  const [writer, listener] = await Promise.all(apps.map(app => serve(t, app.handler(), server => server.on('upgrade', app.upgrade))));
  t.after(async () => { apps.forEach(app => app.close()); store.close(); await cleanup(); });
  return { store, writer, listener, admin, viewer, buyer, gate, side, code };
}

const gatePath = ({ eventId, id }) => `/tickets/events/${eventId}/gates/${id}`;

function connect(t, base, gate, token, origin = base) {
  const url = new URL(`${gatePath(gate)}/live`, base);
  url.protocol = 'ws:';
  const socket = new WebSocket(url, { origin, headers: token ? { Cookie: `wire_auth=${token}` } : {}, handshakeTimeout: 5000 });
  socket.on('error', () => {});
  t.after(() => socket.terminate());
  return socket;
}

async function frame(socket) {
  const [data] = await once(socket, 'message', events());
  return JSON.parse(String(data));
}

async function rejection(socket) {
  const [, response] = await once(socket, 'unexpected-response', events());
  response.resume();
  socket.terminate();
  return response.statusCode;
}

async function post(base, token, form, path, data, beforeSubmit) {
  const session = `wire_auth=${token}`;
  const response = await fetch(base + form, { headers: { cookie: session } });
  assert.equal(response.status, 200);
  const nonce = response.headers.getSetCookie().find(value => value.startsWith('wire_form='))?.split(';')[0];
  const csrf = (await response.text()).match(/name="_csrf" value="([^"]+)"/)?.[1];
  assert.ok(nonce && csrf);
  beforeSubmit?.();
  return fetch(base + path, { method: 'POST', redirect: 'manual', headers: { cookie: `${session}; ${nonce}`, origin: base,
    'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' }, body: new URLSearchParams({ ...data, _csrf: csrf }) });
}

test('shared scan journal pushes a committed remote scan to an authorized socket', async t => {
  const { writer, listener, admin, viewer, gate, code } = await fixture(t);
  const socket = connect(t, listener, gate, viewer.token);
  assert.deepEqual(await frame(socket), { type: 'snapshot', admitted: 0, scan: null });
  const other = connect(t, listener, gate, admin.token);
  assert.equal((await frame(other)).admitted, 0);
  const updates = Promise.all([frame(socket), frame(other)]);
  const path = gatePath(gate);
  const response = await post(writer, admin.token, `${path}/scanner`, `${path}/scan`, { code });
  assert.equal(response.status, 200);
  const saved = await response.json();
  for (const snapshot of await updates) {
    assert.equal(snapshot.type, 'snapshot');
    assert.equal(snapshot.admitted, 1);
    assert.equal(snapshot.scan.outcome, 'admitted');
    assert.match(snapshot.scan.id, /^[0-9a-f-]{36}$/);
    assert.equal(snapshot.scan.id, saved.id);
    assert.equal(snapshot.scan.name, 'Buyer');
    assert.ok(!JSON.stringify(snapshot).includes(code));
  }
});

test('a denied upgrade closes the socket after flushing its HTTP response', t => {
  const app = createStarterApp();
  t.after(() => app.close());
  const socket = new EventEmitter();
  let response, flushed;
  socket.destroyed = false;
  socket.end = (body, complete) => { response = body; flushed = complete; };
  socket.destroy = () => { socket.destroyed = true; socket.emit('close'); };
  app.upgrade({ method: 'GET', url: `${gatePath({ eventId: randomUUID(), id: randomUUID() })}/live`, socket: { remoteAddress: '127.0.0.1' },
    headers: { host: '127.0.0.1:3000', origin: 'http://127.0.0.1:3000' } }, socket, Buffer.alloc(0));
  assert.match(response, /^HTTP\/1\.1 401 Unauthorized/);
  assert.equal(socket.destroyed, false);
  flushed?.();
  assert.equal(socket.destroyed, true, 'the server disposes of the socket after its denial is flushed');
});

test('a transient publish failure lets a monitor reconnect to the committed standalone scan', async t => {
  let remaining = -1;
  let observed = false;
  const moduleRegistry = { ...appModules, view(flags) {
    if (remaining === 0) { remaining = -1; throw new Error('Fixture: transient lookup failed'); }
    if (remaining > 0) remaining--;
    return appModules.view(flags);
  } };
  const { listener, admin, viewer, gate, code } = await fixture(t, { sharedRuntime: false, moduleRegistry, onError() { observed = true; } });
  const socket = connect(t, listener, gate, viewer.token);
  assert.equal((await frame(socket)).admitted, 0);
  const closed = once(socket, 'close', events());
  const path = gatePath(gate);
  const response = await post(listener, admin.token, `${path}/scanner`, `${path}/scan`, { code }, () => { remaining = 1; });
  assert.equal(response.status, 200);
  const saved = await response.json();
  await closed;
  assert.equal(observed, true);
  const recovered = await frame(connect(t, listener, gate, viewer.token));
  assert.equal(recovered.admitted, 1);
  assert.equal(recovered.scan.id, saved.id);
});

test('WebSocket upgrades require the same origin, a session, and access to that gate', async t => {
  const { listener, gate, side, buyer, viewer, admin, store } = await fixture(t);
  assert.equal(await rejection(connect(t, listener, gate)), 401);
  assert.equal(await rejection(connect(t, listener, gate, viewer.token, 'https://unrelated.example.test')), 403);
  assert.equal(await rejection(connect(t, listener, gate, viewer.token, null)), 403);
  assert.equal(await rejection(connect(t, listener, gate, buyer.token)), 403);
  assert.equal(await rejection(connect(t, listener, side, viewer.token)), 403);
  assert.equal(await rejection(connect(t, listener, { ...gate, eventId: randomUUID() }, viewer.token)), 404);
  store.admin.forSession(store.session(admin.token).id).setModule(appModules, 'event-ticketing', false);
  assert.equal(await rejection(connect(t, listener, gate, viewer.token)), 404);
});

test('revoking a gate assignment closes the existing monitor socket', async t => {
  const { listener, gate, viewer, admin } = await fixture(t);
  const socket = connect(t, listener, gate, viewer.token);
  await frame(socket);
  const closed = once(socket, 'close', events());
  const path = `/admin/ticketing/events/${gate.eventId}/gates/${gate.id}/staff`;
  const response = await post(listener, admin.token, path, path, { action: 'revoke', email: viewer.email });
  assert.equal(response.status, 303);
  assert.equal((await closed)[0], 1008);
  assert.equal(await rejection(connect(t, listener, gate, viewer.token)), 403);
});
