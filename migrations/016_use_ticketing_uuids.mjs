import { randomUUID } from 'node:crypto';

function copyUuidRows(db, legacyTable, insertSql) {
  const batchSize = 256;
  // Read rowids as text so they never pass through a JavaScript number.
  const selectIds = `SELECT CAST(id AS TEXT) AS legacyId FROM ${legacyTable}`;
  const first = db.prepare(`${selectIds} ORDER BY id LIMIT ?`);
  const next = db.prepare(`${selectIds} WHERE id > ? ORDER BY id LIMIT ?`);
  const insert = db.prepare(insertSql);
  let rows = first.all(batchSize);
  while (rows.length) {
    // all() executes the INSERT without converting lastInsertRowid to a JavaScript number.
    for (const { legacyId } of rows) insert.all(randomUUID(), legacyId);
    rows = next.all(rows.at(-1).legacyId, batchSize);
  }
}

export function up(db) {
  const id = db.prepare('PRAGMA table_info(ticket_events)').all().find(column => column.name === 'id');
  if (id.type === 'TEXT') return;

  // The migration runner supplies one transaction with foreign keys enabled. Keep legacy
  // event and gate IDs as temporary rowid mappings, and preserve the scan journal's order.
  db.exec(`
    ALTER TABLE ticket_events RENAME TO ticket_events_numeric;
    ALTER TABLE ticket_gates RENAME TO ticket_gates_numeric;
    ALTER TABLE ticket_gate_staff RENAME TO ticket_gate_staff_numeric;
    ALTER TABLE ticket_orders RENAME TO ticket_orders_numeric;
    ALTER TABLE event_tickets RENAME TO event_tickets_numeric;
    ALTER TABLE ticket_gate_scans RENAME TO ticket_gate_scans_numeric;

    CREATE TABLE ticket_events (
      id TEXT PRIMARY KEY NOT NULL,
      title TEXT NOT NULL,
      venue TEXT NOT NULL,
      starts_at INTEGER NOT NULL,
      capacity INTEGER NOT NULL CHECK(capacity BETWEEN 1 AND 50000),
      seats_per_row INTEGER NOT NULL CHECK(seats_per_row BETWEEN 0 AND 50),
      price INTEGER NOT NULL CHECK(price BETWEEN 0 AND 10000000),
      currency TEXT NOT NULL,
      wallet_class TEXT,
      ends_at INTEGER CHECK(ends_at IS NULL OR ends_at > starts_at)
    ) STRICT;
    CREATE TABLE ticket_gates (
      id TEXT PRIMARY KEY NOT NULL,
      event_id TEXT NOT NULL REFERENCES ticket_events(id),
      label TEXT NOT NULL COLLATE NOCASE,
      UNIQUE(event_id, label)
    ) STRICT;
    CREATE TABLE ticket_gate_staff (
      gate_id TEXT NOT NULL REFERENCES ticket_gates(id),
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      PRIMARY KEY(gate_id, user_id)
    ) STRICT;
    CREATE TABLE ticket_orders (
      id TEXT PRIMARY KEY NOT NULL,
      event_id TEXT NOT NULL REFERENCES ticket_events(id),
      buyer_id TEXT REFERENCES users(id) ON DELETE SET NULL,
      buyer_name TEXT NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('held', 'checkout', 'paid', 'expired', 'cancelled')),
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      quantity INTEGER NOT NULL CHECK(quantity BETWEEN 1 AND 8),
      amount INTEGER NOT NULL CHECK(amount >= 0),
      currency TEXT NOT NULL,
      checkout_until INTEGER,
      checkout_session TEXT UNIQUE,
      checkout_url TEXT,
      checkout_first_create INTEGER NOT NULL DEFAULT 0 CHECK(checkout_first_create IN (0, 1))
    ) STRICT;
    CREATE TABLE event_tickets (
      id TEXT PRIMARY KEY NOT NULL,
      order_id TEXT NOT NULL REFERENCES ticket_orders(id),
      seat TEXT,
      code TEXT UNIQUE,
      admitted_at INTEGER,
      admitted_gate TEXT REFERENCES ticket_gates(id)
    ) STRICT;
    CREATE TABLE ticket_gate_scans (
      sequence INTEGER PRIMARY KEY AUTOINCREMENT,
      id TEXT NOT NULL UNIQUE,
      gate_id TEXT NOT NULL REFERENCES ticket_gates(id),
      operator_id TEXT REFERENCES users(id) ON DELETE SET NULL,
      operator_name TEXT NOT NULL,
      ticket_id TEXT REFERENCES event_tickets(id),
      outcome TEXT NOT NULL CHECK(outcome IN ('admitted', 'duplicate', 'wrong-event', 'invalid')),
      scanned_at INTEGER NOT NULL
    ) STRICT;
  `);

  copyUuidRows(db, 'ticket_events_numeric', `
    INSERT INTO ticket_events(rowid, id, title, venue, starts_at, capacity, seats_per_row, price, currency, wallet_class, ends_at)
      SELECT id, ?, title, venue, starts_at, capacity, seats_per_row, price, currency, wallet_class, ends_at
      FROM ticket_events_numeric WHERE id = ?;
  `);
  copyUuidRows(db, 'ticket_gates_numeric', `
    INSERT INTO ticket_gates(rowid, id, event_id, label)
      SELECT g.id, ?, e.id, g.label
      FROM ticket_gates_numeric g LEFT JOIN ticket_events e ON e.rowid = g.event_id WHERE g.id = ?;
  `);
  db.exec(`
    INSERT INTO ticket_gate_staff(gate_id, user_id)
      SELECT g.id, s.user_id FROM ticket_gate_staff_numeric s LEFT JOIN ticket_gates g ON g.rowid = s.gate_id;
    INSERT INTO ticket_orders(rowid, id, event_id, buyer_id, buyer_name, state, created_at, expires_at, quantity, amount, currency,
        checkout_until, checkout_session, checkout_url, checkout_first_create)
      SELECT o.rowid, o.id, e.id, o.buyer_id, o.buyer_name, o.state, o.created_at, o.expires_at, o.quantity, o.amount, o.currency,
        o.checkout_until, o.checkout_session, o.checkout_url, o.checkout_first_create
      FROM ticket_orders_numeric o LEFT JOIN ticket_events e ON e.rowid = o.event_id;
    INSERT INTO event_tickets(rowid, id, order_id, seat, code, admitted_at, admitted_gate)
      SELECT t.rowid, t.id, t.order_id, t.seat, t.code, t.admitted_at, coalesce(g.id, t.admitted_gate)
      FROM event_tickets_numeric t LEFT JOIN ticket_gates g ON g.rowid = t.admitted_gate;
  `);
  copyUuidRows(db, 'ticket_gate_scans_numeric', `
    INSERT INTO ticket_gate_scans(sequence, id, gate_id, operator_id, operator_name, ticket_id, outcome, scanned_at)
      SELECT s.id, ?, g.id, s.operator_id, s.operator_name, s.ticket_id, s.outcome, s.scanned_at
      FROM ticket_gate_scans_numeric s LEFT JOIN ticket_gates g ON g.rowid = s.gate_id WHERE s.id = ?;
  `);
  db.exec(`
    DROP TABLE ticket_gate_scans_numeric;
    DROP TABLE event_tickets_numeric;
    DROP TABLE ticket_gate_staff_numeric;
    DROP TABLE ticket_orders_numeric;
    DROP TABLE ticket_gates_numeric;
    DROP TABLE ticket_events_numeric;

    CREATE INDEX ticket_events_schedule ON ticket_events(starts_at);
    CREATE INDEX ticket_orders_event ON ticket_orders(event_id, state, expires_at);
    CREATE INDEX ticket_orders_buyer ON ticket_orders(buyer_id, created_at DESC);
    CREATE INDEX event_tickets_order ON event_tickets(order_id);
    CREATE INDEX ticket_scans_gate ON ticket_gate_scans(gate_id, sequence DESC);
  `);
}
