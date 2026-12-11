export function up(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS ticket_events (
      id INTEGER PRIMARY KEY,
      title TEXT NOT NULL,
      venue TEXT NOT NULL,
      starts_at INTEGER NOT NULL,
      capacity INTEGER NOT NULL CHECK(capacity BETWEEN 1 AND 50000),
      seats_per_row INTEGER NOT NULL CHECK(seats_per_row BETWEEN 0 AND 50),
      price INTEGER NOT NULL CHECK(price BETWEEN 0 AND 10000000),
      currency TEXT NOT NULL,
      wallet_class TEXT
    ) STRICT;
    CREATE TABLE IF NOT EXISTS ticket_gates (
      id INTEGER PRIMARY KEY,
      event_id INTEGER NOT NULL REFERENCES ticket_events(id),
      label TEXT NOT NULL COLLATE NOCASE,
      UNIQUE(event_id, label)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS ticket_gate_staff (
      gate_id INTEGER NOT NULL REFERENCES ticket_gates(id),
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      PRIMARY KEY(gate_id, user_id)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS ticket_orders (
      id TEXT PRIMARY KEY NOT NULL,
      event_id INTEGER NOT NULL REFERENCES ticket_events(id),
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
      checkout_url TEXT
    ) STRICT;
    CREATE INDEX IF NOT EXISTS ticket_orders_event ON ticket_orders(event_id, state, expires_at);
    CREATE INDEX IF NOT EXISTS ticket_orders_buyer ON ticket_orders(buyer_id, created_at DESC);
    CREATE TABLE IF NOT EXISTS event_tickets (
      id TEXT PRIMARY KEY NOT NULL,
      order_id TEXT NOT NULL REFERENCES ticket_orders(id),
      seat TEXT,
      code TEXT UNIQUE,
      admitted_at INTEGER,
      admitted_gate INTEGER REFERENCES ticket_gates(id)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS event_tickets_order ON event_tickets(order_id);
    CREATE TABLE IF NOT EXISTS ticket_gate_scans (
      id INTEGER PRIMARY KEY,
      gate_id INTEGER NOT NULL REFERENCES ticket_gates(id),
      operator_id TEXT REFERENCES users(id) ON DELETE SET NULL,
      operator_name TEXT NOT NULL,
      ticket_id TEXT REFERENCES event_tickets(id),
      outcome TEXT NOT NULL CHECK(outcome IN ('admitted', 'duplicate', 'wrong-event', 'invalid')),
      scanned_at INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS ticket_scans_gate ON ticket_gate_scans(gate_id, id DESC);
  `);
}
