import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { up as accounts } from '../../../../database/migrations/001_create_accounts.mjs';
import { up as roles } from '../../../../database/migrations/002_add_account_roles.mjs';
import { up as administration } from '../../../../database/migrations/003_add_administration.mjs';
import { up as stripeMode } from '../../migrations/011_harden_ticketing_checkout.mjs';
import { up as addEventEndTimes } from '../../migrations/013_add_event_end_times.mjs';
import { up as useTicketingUuids } from '../../migrations/016_use_ticketing_uuids.mjs';

const migration = new URL('../../migrations/010_create_ticketing.mjs', import.meta.url);
const model = new URL('../../models/TicketingStore.mjs', import.meta.url);
const start = Date.parse('2035-09-01T10:00:00Z');
const eventFields = { title: 'Opening Night', venue: 'Theatre', startsAt: '2035-09-01T20:00', mode: 'numbered', capacity: '2', seatsPerRow: '2', price: '0', currency: 'PHP' };

async function fixture(t) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec('PRAGMA foreign_keys = ON');
  accounts(db); roles(db); administration(db);
  const { up } = await import(migration);
  const { ticketingData } = await import(model);
  up(db); up(db); stripeMode(db); stripeMode(db); addEventEndTimes(db); addEventEndTimes(db);
  const user = db.prepare('INSERT INTO users(id, name, email, hash, role, created_at, verified_at) VALUES (?, ?, ?, ?, ?, ?, ?)');
  for (const [id, name, role] of [['admin', 'Administrator', 'admin'], ['alice', 'Alice Nguyen', 'member'], ['bob', 'Bob Tan', 'member'], ['staff', 'Gate Staff', 'member']]) {
    user.run(id, name, `${id}@example.test`, 'test-only', role, start, start);
  }
  let now = start;
  const transaction = work => {
    db.exec('BEGIN IMMEDIATE');
    try { const result = work(); db.exec('COMMIT'); return result; }
    catch (error) { db.exec('ROLLBACK'); throw error; }
  };
  transaction(() => { useTicketingUuids(db); useTicketingUuids(db); });
  const store = ticketingData(db, () => now, transaction);
  return { store, db, advance: ms => { now += ms; }, create: overrides => store.createEvent('admin', { ...eventFields, ...overrides }) };
}

test('active seat holds block competing bookings and expired seats can be reserved again', async t => {
  const { store, create, advance } = await fixture(t);
  const event = create();
  assert.match(event.id, /^[0-9a-f-]{36}$/);
  const hold = store.reserve('alice', event.id, { seats: 'A1' });
  assert.equal(hold.state, 'held');
  assert.equal(store.event(event.id).available, 1);
  assert.throws(() => store.reserve('bob', event.id, { seats: 'A1' }), { status: 409 });
  assert.throws(() => store.reserve('alice', event.id, { seats: 'A2' }), { status: 409 });
  advance(10 * 60_000);
  assert.equal(store.order('alice', hold.id).state, 'expired');
  assert.equal(store.event(event.id).available, 2);
  assert.equal(store.reserve('bob', event.id, { seats: 'A1' }).state, 'held');
});

test('paid catalog, seat availability, and reservations close 31 minutes before the event', async t => {
  const { store, create, advance } = await fixture(t);
  const startsAt = '2035-09-01T10:32';
  const paid = create({ startsAt, price: '500' }), free = create({ startsAt });
  advance(60_000 - 1);
  assert.deepEqual(store.events().map(event => event.id), [paid.id, free.id]);
  assert.equal(store.event(paid.id).open, true);
  assert.equal(store.event(paid.id).available, 2);
  const held = store.reserve('alice', paid.id, { seats: 'A1' });
  advance(1);
  assert.deepEqual(store.events().map(event => event.id), [free.id]);
  const closed = store.event(paid.id);
  assert.equal(closed.open, false);
  assert.equal(closed.available, 0);
  assert.ok(closed.seats.every(seat => !seat.available));
  assert.throws(() => store.reserve('bob', paid.id, { seats: 'A2' }), { status: 409, message: /sales.*closed/i });
  assert.throws(() => store.beginCheckout('alice', held.id), { status: 409, message: /checkout.*closed/i });
  assert.equal(store.event(free.id).open, true);
  advance(30 * 60_000);
  const freeHold = store.reserve('bob', free.id, { seats: 'A1' });
  assert.equal(freeHold.expiresAt - freeHold.createdAt, 10 * 60_000);
  store.claimFree('bob', freeHold.id);
  assert.equal(store.order('bob', freeHold.id).state, 'paid');
});

test('paid holds expire at the checkout cutoff instead of running into the blackout', async t => {
  const { store, db, create, advance } = await fixture(t);
  const paid = create({ startsAt: '2035-09-01T10:35', price: '500' });
  const cutoff = paid.startsAt - 31 * 60_000;
  const held = store.reserve('alice', paid.id, { seats: 'A1' });
  assert.equal(held.expiresAt, cutoff);
  assert.equal(db.prepare('SELECT expires_at AS expiresAt FROM ticket_orders WHERE id = ?').get(held.id).expiresAt, cutoff);
  // A hold saved by the prior version must also appear expired and not start a checkout.
  db.prepare('UPDATE ticket_orders SET expires_at = ? WHERE id = ?').run(start + 10 * 60_000, held.id);
  advance(cutoff - start);
  const expired = store.order('alice', held.id);
  assert.equal(expired.state, 'expired');
  assert.equal(expired.expiresAt, cutoff);
  assert.equal(store.manage('admin').find(event => event.id === paid.id).booked, 0);
});

test('a verified gate admit is shared across gates and logs denials without exposing another event', async t => {
  const { store, create } = await fixture(t);
  const event = create();
  const [{ gates: [main] }] = store.manage('admin');
  const balcony = store.createGate('admin', event.id, 'Balcony');
  const other = store.createGate('admin', create({ title: 'Another Event' }).id, 'West');
  const hold = store.reserve('alice', event.id, { seats: 'A1' });
  const [{ id }] = store.order('alice', hold.id).tickets;
  assert.throws(() => store.ticket('alice', id), { status: 404 });
  store.claimFree('alice', hold.id);
  const { code } = store.ticket('alice', id);
  assert.throws(() => store.ticket('bob', id), { status: 404 });
  assert.throws(() => store.scan('bob', main.id, code), { status: 403 });
  store.setGateStaff('admin', main.id, 'staff@example.test', true);
  assert.throws(() => store.scan('staff', balcony.id, code), { status: 403 });
  const wrong = store.scan('admin', other.id, code);
  assert.equal(wrong.outcome, 'wrong-event');
  assert.equal(wrong.name, null);
  const accepted = store.scan('staff', main.id, code);
  assert.match(main.id, /^[0-9a-f-]{36}$/);
  assert.match(accepted.id, /^[0-9a-f-]{36}$/);
  assert.equal(accepted.outcome, 'admitted');
  assert.equal(accepted.name, 'Alice Nguyen');
  assert.equal(accepted.seat, 'A1');
  assert.equal(store.scan('admin', balcony.id, code).outcome, 'duplicate');
  assert.equal(store.scan('staff', main.id, 'unknown').outcome, 'invalid');
  const feed = store.gateFeed('staff', main.id);
  assert.equal(feed.admitted, 1);
  assert.deepEqual(feed.scans.map(row => [row.outcome, row.operator]), [['invalid', 'Gate Staff'], ['admitted', 'Gate Staff']]);
  assert.ok(!JSON.stringify(feed).includes(code));
  store.setGateStaff('admin', main.id, 'staff@example.test', false);
  assert.throws(() => store.gateFeed('staff', main.id), { status: 403 });
});

test('general admission holds and issued tickets both count against venue capacity', async t => {
  const { store, create } = await fixture(t);
  const event = create({ mode: 'general' });
  const first = store.reserve('alice', event.id, { quantity: '1' });
  store.claimFree('alice', first.id);
  assert.throws(() => store.reserve('bob', event.id, { quantity: '2' }), { status: 409 });
  const last = store.reserve('bob', event.id, { quantity: '1' });
  assert.equal(store.event(event.id).available, 0);
  store.cancel('bob', last.id);
  assert.equal(store.event(event.id).available, 1);
});

test('a paid reservation stays locked until Stripe reports a verified settlement or expiration', async t => {
  const { store, create, advance } = await fixture(t);
  const event = create({ price: '15000' });
  const held = store.reserve('alice', event.id, { seats: 'A1' });
  const pending = store.beginCheckout('alice', held.id);
  assert.equal(pending.state, 'checkout');
  assert.equal(store.beginCheckout('alice', held.id).checkoutUntil, pending.checkoutUntil);
  advance(11 * 60_000);
  assert.throws(() => store.reserve('bob', event.id, { seats: 'A1' }), { status: 409 });
  const session = (order, status, paymentStatus) => ({ id: `cs_test_${order.id}`, client_reference_id: order.id,
    metadata: { baseplateOrder: order.id }, mode: 'payment', status, payment_status: paymentStatus,
    amount_total: order.amount, currency: order.currency.toLowerCase(), expires_at: order.checkoutUntil });
  const paid = session(pending, 'complete', 'paid');
  assert.throws(() => store.applyCheckout({ ...paid, amount_total: 1 }), { status: 409 });
  assert.equal(store.order('alice', held.id).state, 'checkout');
  assert.equal(store.applyCheckout(paid), true);
  const [{ id }] = store.order('alice', held.id).tickets;
  const before = store.ticket('alice', id).code;
  assert.equal(store.applyCheckout(paid), true);
  assert.equal(store.ticket('alice', id).code, before);
  const other = store.reserve('bob', event.id, { seats: 'A2' });
  const expiring = store.beginCheckout('bob', other.id);
  assert.equal(store.applyCheckout(session(expiring, 'expired', 'unpaid')), true);
  assert.equal(store.event(event.id).available, 1);
});
