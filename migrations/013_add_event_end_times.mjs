export function up(db) {
  const columns = db.prepare('PRAGMA table_info(ticket_events)').all();
  if (!columns.some(column => column.name === 'ends_at')) {
    db.exec('ALTER TABLE ticket_events ADD COLUMN ends_at INTEGER CHECK(ends_at IS NULL OR ends_at > starts_at)');
  }
  db.exec('CREATE INDEX IF NOT EXISTS ticket_events_schedule ON ticket_events(starts_at, id)');
}
