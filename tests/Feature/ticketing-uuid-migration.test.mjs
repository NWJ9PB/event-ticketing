import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { openAccounts } from '../../../../app/Models/AccountStore.mjs';
import { up as createAccounts } from '../../../../database/migrations/001_create_accounts.mjs';
import { up as addRoles } from '../../../../database/migrations/002_add_account_roles.mjs';
import { freshDatabase } from '../../../../tests/Support/fresh-database.mjs';
import { up as createTicketing } from '../../migrations/010_create_ticketing.mjs';
import { up as hardenCheckout } from '../../migrations/011_harden_ticketing_checkout.mjs';
import { up as addEventEndTimes } from '../../migrations/013_add_event_end_times.mjs';
import { up as useTicketingUuids } from '../../migrations/016_use_ticketing_uuids.mjs';

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const now = Date.parse('2035-09-01T10:00:00Z');
const startsAt = now - 600_000, endsAt = now + 3_600_000;
const code = 'ET1-abcdefghijklmnopqrstuv';

function seedLegacy(filename) {
  const db = new DatabaseSync(filename);
  const admin = randomUUID(), staff = randomUUID(), buyer = randomUUID();
  const issued = randomUUID(), ticket = randomUUID(), pending = randomUUID(), heldTicket = randomUUID();
  const checkoutUntil = now / 1000 + 600;
  try {
    db.exec('PRAGMA foreign_keys = ON');
    createAccounts(db); addRoles(db); createTicketing(db); hardenCheckout(db); addEventEndTimes(db);
    const user = db.prepare('INSERT INTO users(id, name, email, hash, role, created_at, verified_at) VALUES (?, ?, ?, ?, ?, ?, ?)');
    user.run(admin, 'Organizer', 'admin@example.test', 'test-only', 'admin', now, now);
    user.run(staff, 'Gate Staff', 'staff@example.test', 'test-only', 'member', now, now);
    user.run(buyer, 'Buyer', 'buyer@example.test', 'test-only', 'member', now, now);
    db.prepare(`INSERT INTO ticket_events(id, title, venue, starts_at, ends_at, capacity, seats_per_row, price, currency, wallet_class)
      VALUES (41, 'Opening Night', 'Hall', ?, ?, 2, 2, 500, 'MYR', '123.opening')`).run(startsAt, endsAt);
    db.exec(`INSERT INTO ticket_gates(id, event_id, label) VALUES (4, 41, 'Main Gate'), (90, 41, 'Side Gate');
      INSERT INTO ticketing_stripe_mode(id, mode) VALUES (1, 'test');`);
    db.prepare('INSERT INTO ticket_gate_staff(gate_id, user_id) VALUES (4, ?)').run(staff);
    const order = db.prepare(`INSERT INTO ticket_orders(id, event_id, buyer_id, buyer_name, state, created_at, expires_at, quantity, amount, currency,
      checkout_until, checkout_session, checkout_url, checkout_first_create) VALUES (?, 41, ?, 'Buyer', ?, ?, ?, 1, 500, 'MYR', ?, ?, ?, 1)`);
    order.run(issued, buyer, 'paid', startsAt, now, checkoutUntil, 'cs_test_issued', null);
    order.run(pending, buyer, 'checkout', startsAt, now, checkoutUntil, 'cs_test_pending', 'https://checkout.stripe.com/c/pay/fixture');
    db.prepare(`INSERT INTO event_tickets(id, order_id, seat, code, admitted_gate, admitted_at)
      VALUES (?, ?, 'A1', ?, 4, ?), (?, ?, 'A2', NULL, NULL, NULL)`).run(ticket, issued, code, startsAt, heldTicket, pending);
    db.prepare(`INSERT INTO ticket_gate_scans(id, gate_id, operator_id, operator_name, ticket_id, outcome, scanned_at)
      VALUES (8, 4, ?, 'Gate Staff', ?, 'admitted', ?), (27, 4, ?, 'Gate Staff', NULL, 'invalid', ?)`).run(staff, ticket, startsAt, staff, now);
  } finally { db.close(); }
  return { admin, staff, buyer, issued, ticket, pending, heldTicket, checkoutUntil };
}

test('opening a legacy ticketing database replaces numeric identities without changing issued or pending tickets', async t => {
  const { filename, cleanup } = await freshDatabase();
  t.after(cleanup);
  const { admin, staff, buyer, issued, ticket, pending, heldTicket, checkoutUntil } = seedLegacy(filename);
  let eventId, gateId, scanIds;
  const accounts = openAccounts({ filename, now: () => now });
  try {
    const store = accounts.ticketing;
    const [{ id, gates: [main, side], booked, walletClass }] = store.manage(admin);
    eventId = id; gateId = main.id;
    assert.equal(typeof eventId, 'string', 'the legacy event now has a UUID');
    assert.match(eventId, uuid);
    assert.match(gateId, uuid);
    assert.match(side.id, uuid);
    assert.notEqual(gateId, side.id);
    assert.equal(main.eventId, eventId);
    assert.equal(store.publicSchedule().current[0].endsAt, endsAt);
    assert.equal(store.publicSchedule().current[0].id, eventId);
    assert.equal(walletClass, '123.opening');
    assert.equal(booked, 2);
    assert.equal(store.order(buyer, issued).eventId, eventId);
    assert.equal(store.ticket(buyer, ticket).code, code);
    assert.equal(store.order(buyer, pending).checkoutSession, 'cs_test_pending');
    assert.equal(store.order(buyer, pending).checkoutUrl, 'https://checkout.stripe.com/c/pay/fixture');
    assert.equal(store.order(buyer, pending).tickets[0].id, heldTicket);
    assert.equal(store.gateList(staff)[0].id, gateId);
    const { admitted, scans } = store.gateFeed(staff, gateId);
    scanIds = scans.map(scan => scan.id);
    for (const id of scanIds) assert.match(id, uuid);
    assert.equal(new Set(scanIds).size, 2);
    assert.equal(admitted, 1);
    assert.deepEqual(scans.map(scan => scan.outcome), ['invalid', 'admitted']);
    assert.equal(scans[1].entryGate, 'Main Gate');
    assert.throws(() => store.event('41'), { status: 404 });
    assert.throws(() => store.gateFeed(staff, '4'), { status: 404 });
  } finally { accounts.close(); }

  const reopened = openAccounts({ filename, now: () => now });
  try {
    const store = reopened.ticketing;
    assert.equal(store.manage(admin)[0].id, eventId);
    assert.deepEqual(store.gateFeed(staff, gateId).scans.map(scan => scan.id), scanIds);
    const duplicate = store.scan(admin, store.manage(admin)[0].gates[1].id, code);
    assert.match(duplicate.id, uuid);
    assert.equal(duplicate.outcome, 'duplicate');
    assert.equal(duplicate.entryGate, 'Main Gate');
    store.bindStripeMode('test');
    assert.equal(store.applyCheckout({ id: 'cs_test_pending', client_reference_id: pending, metadata: { baseplateOrder: pending },
      mode: 'payment', amount_total: 500, currency: 'myr', expires_at: checkoutUntil, status: 'complete', payment_status: 'paid' }), true);
    assert.equal(store.ticket(buyer, heldTicket).eventId, eventId);
  } finally { reopened.close(); }

  const db = new DatabaseSync(filename, { readOnly: true });
  try {
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
    assert.equal(db.prepare('SELECT typeof(event_id) AS type FROM ticket_orders WHERE id = ?').get(issued).type, 'text');
    assert.equal(db.prepare('SELECT admitted_gate FROM event_tickets WHERE id = ?').get(ticket).admitted_gate, gateId);
  } finally { db.close(); }
});

test('migration 016 upgrades populated ticketing without DatabaseSync.function', async t => {
  const { filename, cleanup } = await freshDatabase();
  t.after(cleanup);
  const { ticket } = seedLegacy(filename);
  const db = new DatabaseSync(filename);
  try {
    Object.defineProperty(db, 'function', { value: undefined });
    db.exec(`
      PRAGMA foreign_keys = ON;
      INSERT INTO ticket_events(id, title, venue, starts_at, capacity, seats_per_row, price, currency)
        SELECT -9223372036854775808, 'Early Event', venue, starts_at, capacity, seats_per_row, price, currency
        FROM ticket_events WHERE id = 41;
      INSERT INTO ticket_gates(id, event_id, label) VALUES (9007199254740993, -9223372036854775808, 'Large ID Gate');
      INSERT INTO ticket_gate_scans(id, gate_id, operator_name, outcome, scanned_at)
        SELECT 9007199254740995, 9007199254740993, operator_name, outcome, scanned_at
        FROM ticket_gate_scans WHERE id = 27;
      BEGIN IMMEDIATE;
    `);
    useTicketingUuids(db);
    db.exec('COMMIT');

    const gate = db.prepare(`SELECT g.id FROM ticket_gates g JOIN ticket_events e ON e.id = g.event_id
      WHERE g.rowid = 9007199254740993 AND e.rowid = -9223372036854775808`).get();
    assert.match(gate?.id ?? '', uuid);
    const scans = db.prepare(`SELECT CAST(sequence AS TEXT) AS cursor, id, gate_id, ticket_id
      FROM ticket_gate_scans ORDER BY sequence`).all();
    assert.deepEqual(scans.map(scan => scan.cursor), ['8', '27', '9007199254740995']);
    assert.equal(scans[0].ticket_id, ticket);
    assert.equal(scans[2].gate_id, gate.id);
    assert.match(scans[2].id, uuid);
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
  } finally { db.close(); }
});
