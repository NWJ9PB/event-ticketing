export function up(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS ticketing_stripe_mode (
      id INTEGER PRIMARY KEY CHECK(id = 1),
      mode TEXT NOT NULL CHECK(mode IN ('test', 'live'))
    ) STRICT;
  `);
  if (!db.prepare('PRAGMA table_info(ticket_orders)').all().some(column => column.name === 'checkout_first_create')) {
    // Existing checkouts have no reliable attempt history and are never eligible for local release.
    db.exec('ALTER TABLE ticket_orders ADD COLUMN checkout_first_create INTEGER NOT NULL DEFAULT 0 CHECK(checkout_first_create IN (0, 1))');
  }
}