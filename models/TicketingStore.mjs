import { randomBytes, randomUUID } from 'node:crypto';
import { HttpError } from '../../../packages/wire-node/src/index.mjs';

const holdTime = 10 * 60_000;
const paidCheckoutLeadTime = 31 * 60_000;
const limit = 8;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
export const currencies = Object.freeze(['PHP', 'MYR', 'USD', 'EUR', 'SGD', 'GBP']);
export const walletClassPattern = /^\d+\.[A-Za-z0-9_.-]{1,100}$/;
const salesClose = (startsAt, amount) => `(${startsAt} - CASE WHEN ${amount} > 0 THEN ${paidCheckoutLeadTime} ELSE 0 END)`;
const eventSalesClose = salesClose('starts_at', 'price');
const orderSalesClose = salesClose('e.starts_at', 'o.amount');
const effectiveHoldExpiry = `(CASE WHEN o.amount > 0 THEN min(o.expires_at, ${orderSalesClose}) ELSE o.expires_at END)`;
const orderFields = `o.id, o.event_id AS eventId, o.buyer_id AS buyerId, o.buyer_name AS name, o.state, o.created_at AS createdAt,
  CASE WHEN o.state = 'held' THEN ${effectiveHoldExpiry} ELSE o.expires_at END AS expiresAt,
  o.quantity, o.amount, o.currency, o.checkout_until AS checkoutUntil, o.checkout_session AS checkoutSession,
  o.checkout_url AS checkoutUrl, e.title, e.venue, e.starts_at AS startsAt, ${orderSalesClose} AS salesCloseAt`;
const scheduleFields = 'id, title, venue, starts_at AS startsAt, ends_at AS endsAt';
const eventFields = `${scheduleFields}, capacity, seats_per_row AS seatsPerRow, price, currency, wallet_class AS walletClass,
  ${eventSalesClose} AS salesCloseAt`;
const active = `(o.state IN ('paid', 'checkout') OR (o.state = 'held' AND ${effectiveHoldExpiry} > ?))`;
const holdExpiry = (expiresAt, salesCloseAt, amount) => amount > 0 ? Math.min(expiresAt, salesCloseAt) : expiresAt;

function integer(value, label, min, max) {
  const raw = String(value ?? '');
  const n = Number(raw);
  if (!/^\d{1,16}$/.test(raw) || !Number.isSafeInteger(n) || n < min || n > max) throw new HttpError(422, `${label} must be between ${min} and ${max}.`);
  return n;
}

function text(value, label, max) {
  const clean = typeof value === 'string' ? value.trim() : '';
  if (!clean || clean.length > max || /[\u0000-\u001f\u007f]/.test(clean)) throw new HttpError(422, `Enter ${label} (up to ${max} characters).`);
  return clean;
}

function eventTime(value) {
  const raw = String(value ?? '');
  const at = /^\d{4}-\d\d-\d\dT\d\d:\d\d$/.test(raw) ? Date.parse(`${raw}:00Z`) : NaN;
  if (!Number.isFinite(at) || new Date(at).toISOString().slice(0, 16) !== raw) throw new HttpError(422, 'Enter a valid event date and time in UTC.');
  return at;
}

function eventEnd(value, startsAt) {
  if (value == null || value === '') return null;
  const end = eventTime(value);
  if (end <= startsAt) throw new HttpError(422, 'The event must end after it starts.');
  return end;
}

function rowName(i) {
  let label = '';
  for (i++; i > 0; i = Math.floor((i - 1) / 26)) label = String.fromCharCode(65 + (i - 1) % 26) + label;
  return label;
}

function seatLabels({ seatsPerRow, capacity }) {
  return seatsPerRow ? Array.from({ length: capacity }, (_, i) => `${rowName(Math.floor(i / seatsPerRow))}${i % seatsPerRow + 1}`) : [];
}

function seatsFor(event, fields) {
  if (!event.seatsPerRow) return Array(integer(fields.quantity, 'Quantity', 1, limit)).fill(null);
  const seats = String(fields.seats ?? '').trim().toUpperCase().split(/[\s,]+/);
  const valid = new Set(seatLabels(event));
  if (seats.length > limit || new Set(seats).size !== seats.length || seats.some(label => !valid.has(label))) {
    throw new HttpError(422, `Select 1–${limit} distinct numbered seats.`);
  }
  return seats;
}

export function ticketingData(db, now, transaction) {
  const sql = {
    user: db.prepare("SELECT id, name, role FROM users WHERE id = ? AND status = 'active' AND verified_at IS NOT NULL AND invited_at IS NULL"),
    event: db.prepare(`SELECT ${eventFields} FROM ticket_events WHERE id = ?`),
    list: db.prepare(`SELECT ${eventFields} FROM ticket_events WHERE ${eventSalesClose} > ? ORDER BY starts_at, rowid LIMIT 100`),
    currentShows: db.prepare(`SELECT ${scheduleFields} FROM ticket_events WHERE starts_at <= ? AND ends_at > ? ORDER BY starts_at, rowid LIMIT 6`),
    upcomingShows: db.prepare(`SELECT ${scheduleFields} FROM ticket_events WHERE starts_at > ? ORDER BY starts_at, rowid LIMIT 6`),
    manage: db.prepare(`SELECT ${eventFields} FROM ticket_events ORDER BY starts_at DESC, rowid DESC LIMIT 100`),
    create: db.prepare('INSERT INTO ticket_events(id, title, venue, starts_at, capacity, seats_per_row, price, currency, wallet_class, ends_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'),
    setEnd: db.prepare('UPDATE ticket_events SET ends_at = ? WHERE id = ?'),
    gate: db.prepare('INSERT INTO ticket_gates(id, event_id, label) VALUES (?, ?, ?) ON CONFLICT(event_id, label) DO NOTHING RETURNING id, event_id AS eventId, label'),
    gates: db.prepare('SELECT id, event_id AS eventId, label FROM ticket_gates WHERE event_id = ? ORDER BY rowid'),
    gateInfo: db.prepare(`SELECT g.id, g.label, e.id AS eventId, e.title, e.venue, e.starts_at AS startsAt, e.capacity
      FROM ticket_gates g JOIN ticket_events e ON e.id = g.event_id WHERE g.id = ?`),
    accessGates: db.prepare(`SELECT g.id, g.event_id AS eventId, g.label, e.title, e.venue, e.starts_at AS startsAt FROM ticket_gates g
      JOIN ticket_events e ON e.id = g.event_id WHERE ? = 'admin' OR EXISTS (SELECT 1 FROM ticket_gate_staff s WHERE s.gate_id = g.id AND s.user_id = ?)
      ORDER BY e.starts_at DESC, g.rowid LIMIT 100`),
    staff: db.prepare('SELECT u.email, u.name FROM ticket_gate_staff s JOIN users u ON u.id = s.user_id WHERE s.gate_id = ? ORDER BY u.email'),
    assigned: db.prepare('SELECT 1 FROM ticket_gate_staff WHERE gate_id = ? AND user_id = ?'),
    staffUser: db.prepare('SELECT id FROM users WHERE email = ? COLLATE NOCASE'),
    assign: db.prepare('INSERT INTO ticket_gate_staff(gate_id, user_id) VALUES (?, ?) ON CONFLICT DO NOTHING'),
    revoke: db.prepare('DELETE FROM ticket_gate_staff WHERE gate_id = ? AND user_id = ?'),
    occupied: db.prepare(`SELECT t.seat FROM ticket_orders o JOIN event_tickets t ON t.order_id = o.id
      JOIN ticket_events e ON e.id = o.event_id WHERE o.event_id = ? AND ${active}`),
    occupiedCount: db.prepare(`SELECT coalesce(sum(o.quantity), 0) AS taken FROM ticket_orders o JOIN ticket_events e ON e.id = o.event_id
      WHERE o.event_id = ? AND ${active}`),
    holding: db.prepare(`SELECT o.id FROM ticket_orders o JOIN ticket_events e ON e.id = o.event_id WHERE o.event_id = ? AND o.buyer_id = ?
      AND (o.state = 'checkout' OR (o.state = 'held' AND ${effectiveHoldExpiry} > ?)) LIMIT 1`),
    expire: db.prepare("UPDATE ticket_orders SET state = 'expired' WHERE event_id = ? AND state = 'held' AND expires_at <= ?"),
    reserve: db.prepare("INSERT INTO ticket_orders(id, event_id, buyer_id, buyer_name, state, created_at, expires_at, quantity, amount, currency) VALUES (?, ?, ?, ?, 'held', ?, ?, ?, ?, ?)"),
    item: db.prepare('INSERT INTO event_tickets(id, order_id, seat) VALUES (?, ?, ?)'),
    order: db.prepare(`SELECT ${orderFields} FROM ticket_orders o JOIN ticket_events e ON e.id = o.event_id WHERE o.id = ?`),
    orders: db.prepare(`SELECT ${orderFields} FROM ticket_orders o JOIN ticket_events e ON e.id = o.event_id WHERE o.buyer_id = ? ORDER BY o.created_at DESC, o.rowid DESC LIMIT ? OFFSET ?`),
    items: db.prepare('SELECT id, seat, admitted_at AS admittedAt FROM event_tickets WHERE order_id = ? ORDER BY rowid'),
    paid: db.prepare("UPDATE ticket_orders SET state = 'paid', checkout_url = NULL WHERE id = ?"),
    issue: db.prepare('UPDATE event_tickets SET code = ? WHERE id = ? AND code IS NULL'),
    cancel: db.prepare("UPDATE ticket_orders SET state = 'cancelled' WHERE id = ? AND state = 'held'"),
    stripeMode: db.prepare('SELECT mode FROM ticketing_stripe_mode WHERE id = 1'),
    bindStripeMode: db.prepare('INSERT INTO ticketing_stripe_mode(id, mode) VALUES (1, ?)'),
    legacyStripeModes: db.prepare(`SELECT DISTINCT CASE
      WHEN checkout_session GLOB 'cs_test_?*' THEN 'test' WHEN checkout_session GLOB 'cs_live_?*' THEN 'live' ELSE 'unknown' END AS mode
      FROM ticket_orders WHERE checkout_session IS NOT NULL OR state = 'checkout' OR (state = 'paid' AND amount > 0)`),
    beginCheckout: db.prepare("UPDATE ticket_orders SET state = 'checkout', checkout_until = ?, checkout_first_create = 1 WHERE id = ?"),
    retryCheckout: db.prepare('UPDATE ticket_orders SET checkout_first_create = 0 WHERE id = ?'),
    releaseRejectedCheckout: db.prepare(`UPDATE ticket_orders SET state = 'cancelled', checkout_url = NULL
      WHERE id = ? AND buyer_id = ? AND state = 'checkout' AND checkout_until = ? AND checkout_session IS NULL AND checkout_first_create = 1`),
    checkoutSession: db.prepare('UPDATE ticket_orders SET checkout_session = ?, checkout_url = ? WHERE id = ?'),
    checkoutExpired: db.prepare("UPDATE ticket_orders SET state = 'expired', checkout_url = NULL WHERE id = ?"),
    ticket: db.prepare(`SELECT t.id, t.seat, t.code, t.admitted_at AS admittedAt, o.id AS orderId, o.buyer_name AS name,
      e.id AS eventId, e.title, e.venue, e.starts_at AS startsAt, e.wallet_class AS walletClass FROM event_tickets t
      JOIN ticket_orders o ON o.id = t.order_id JOIN ticket_events e ON e.id = o.event_id WHERE t.id = ? AND o.buyer_id = ? AND o.state = 'paid'`),
    matchCode: db.prepare(`SELECT t.id, t.seat, t.admitted_at AS admittedAt, o.event_id AS eventId, o.buyer_name AS name, g.label AS entryGate
      FROM event_tickets t JOIN ticket_orders o ON o.id = t.order_id LEFT JOIN ticket_gates g ON g.id = t.admitted_gate WHERE t.code = ? AND o.state = 'paid'`),
    admit: db.prepare('UPDATE event_tickets SET admitted_at = ?, admitted_gate = ? WHERE id = ? AND admitted_at IS NULL'),
    recordScan: db.prepare('INSERT INTO ticket_gate_scans(id, gate_id, operator_id, operator_name, ticket_id, outcome, scanned_at) VALUES (?, ?, ?, ?, ?, ?, ?)'),
    recent: db.prepare(`SELECT s.id, s.outcome, s.operator_name AS operator, s.scanned_at AS scannedAt, o.buyer_name AS name, t.seat,
      t.admitted_at AS admittedAt, g.label AS entryGate FROM ticket_gate_scans s LEFT JOIN event_tickets t ON t.id = s.ticket_id
      LEFT JOIN ticket_orders o ON o.id = t.order_id LEFT JOIN ticket_gates g ON g.id = t.admitted_gate
      WHERE s.gate_id = ? ORDER BY s.sequence DESC LIMIT 50`),
    admitted: db.prepare("SELECT count(*) AS count FROM ticket_gate_scans WHERE gate_id = ? AND outcome = 'admitted'"),
    monitorCursor: db.prepare('SELECT coalesce(max(sequence), 0) AS value FROM ticket_gate_scans'),
    monitorChanges: db.prepare('SELECT gate_id AS gateId, max(sequence) AS lastSequence FROM ticket_gate_scans WHERE sequence > ? GROUP BY gate_id'),
  };

  function user(id, admin = false) {
    const found = sql.user.get(id ?? '');
    if (!found || (admin && found.role !== 'admin')) throw new HttpError(403, admin ? 'Administrator access required.' : 'A verified account is required.');
    return found;
  }
  function findEvent(id) {
    const event = typeof id === 'string' && uuid.test(id) ? sql.event.get(id) : null;
    if (!event) throw new HttpError(404, 'Event not found.');
    return event;
  }
  function findGate(id, eventId) {
    const gate = typeof id === 'string' && uuid.test(id) ? sql.gateInfo.get(id) : null;
    if (!gate || (eventId !== undefined && gate.eventId !== eventId)) throw new HttpError(404, 'Gate not found.');
    return gate;
  }
  function gateAccess(actor, id, eventId) {
    const operator = user(actor), gate = findGate(id, eventId);
    if (operator.role !== 'admin' && !sql.assigned.get(gate.id, actor)) throw new HttpError(403, 'You are not assigned to this gate.');
    return { gate, operator };
  }
  function owned(id, orderId) {
    user(id);
    const row = sql.order.get(String(orderId ?? ''));
    if (!row || row.buyerId !== id) throw new HttpError(404, 'Order not found.');
    return row;
  }
  function presentOrder(row, at = now()) {
    return { ...row, state: row.state === 'held' && row.expiresAt <= at ? 'expired' : row.state };
  }
  function issue(order) {
    sql.paid.run(order.id);
    for (const item of sql.items.all(order.id)) sql.issue.run(`ET1-${randomBytes(16).toString('base64url')}`, item.id);
  }
  function matchCheckout(order, session) {
    if (typeof session.id !== 'string' || !/^cs_(test|live)_[A-Za-z0-9_-]+$/.test(session.id) ||
        (order.checkoutSession && order.checkoutSession !== session.id) || session.mode !== 'payment' ||
        session.client_reference_id !== order.id || session.metadata?.baseplateOrder !== order.id ||
        session.amount_total !== order.amount || session.currency !== order.currency.toLowerCase() || session.expires_at !== order.checkoutUntil) {
      throw new HttpError(409, 'The payment session did not match the reservation. Contact the event organizer.');
    }
  }

  return {
    bindStripeMode(mode, { initialize = true } = {}) {
      transaction(() => {
        const bound = sql.stripeMode.get();
        if (!bound && !initialize) throw new Error('The main instance must initialize the ticketing payment mode before starting a linked worker.');
        if (bound ? bound.mode !== mode : sql.legacyStripeModes.all().some(row => row.mode !== mode)) {
          throw new Error(`This database cannot be used in Stripe ${mode} mode. Use separate sandbox and live databases or reconcile legacy Stripe orders before upgrading.`);
        }
        if (!bound) sql.bindStripeMode.run(mode);
      }, initialize);
    },
    events: () => sql.list.all(now()),
    publicSchedule() {
      const at = now();
      return transaction(() => ({ current: sql.currentShows.all(at, at), upcoming: sql.upcomingShows.all(at) }), false);
    },
    manage(actor) { user(actor, true); return sql.manage.all().map(row => ({ ...row, gates: sql.gates.all(row.id), booked: sql.occupiedCount.get(row.id, now()).taken })); },
    event(id) {
      const row = findEvent(id), at = now(), open = row.salesCloseAt > at;
      const showAvailability = open || row.price === 0;
      const sold = showAvailability && row.seatsPerRow ? sql.occupied.all(row.id, at) : null;
      const taken = new Set(sold?.map(item => item.seat));
      return { ...row, open, available: showAvailability ? row.capacity - (sold?.length ?? sql.occupiedCount.get(row.id, at).taken) : 0,
        seats: seatLabels(row).map(label => ({ label, available: showAvailability && !taken.has(label) })) };
    },
    createEvent(actor, fields) {
      return transaction(() => {
        user(actor, true);
        const title = text(fields.title, 'an event name', 120), venue = text(fields.venue, 'a venue name', 120);
        const startsAt = eventTime(fields.startsAt);
        if (startsAt <= now()) throw new HttpError(422, 'The event must start in the future.');
        const endsAt = eventEnd(fields.endsAt, startsAt);
        if (!['numbered', 'general'].includes(fields.mode)) throw new HttpError(422, 'Choose a seating mode.');
        const capacity = integer(fields.capacity, 'Capacity', 1, fields.mode === 'numbered' ? 1500 : 50000);
        const seatsPerRow = fields.mode === 'numbered' ? integer(fields.seatsPerRow, 'Seats per row', 1, 50) : 0;
        const price = integer(fields.price, 'Price in minor units', 0, 10_000_000);
        if (!currencies.includes(fields.currency)) throw new HttpError(422, 'Choose a supported currency.');
        const walletClass = String(fields.walletClass ?? '').trim();
        if (walletClass && !walletClassPattern.test(walletClass)) throw new HttpError(422, 'Enter a Google Wallet class ID in issuer.class format.');
        const id = randomUUID();
        sql.create.run(id, title, venue, startsAt, capacity, seatsPerRow, price, fields.currency, walletClass || null, endsAt);
        sql.gate.get(randomUUID(), id, 'Main Gate');
        return findEvent(id);
      });
    },
    setEventEnd(actor, id, value) {
      return transaction(() => {
        user(actor, true);
        const row = findEvent(id);
        sql.setEnd.run(eventEnd(value, row.startsAt), row.id);
      });
    },
    reserve(actor, eventId, fields) {
      return transaction(() => {
        const buyer = user(actor), event = findEvent(eventId), at = now();
        if (event.salesCloseAt <= at) throw new HttpError(409, 'Ticket sales for this event have closed.');
        if (sql.holding.get(event.id, actor, at)) throw new HttpError(409, 'Complete or cancel your existing reservation for this event first.');
        const requested = seatsFor(event, fields);
        if (sql.occupiedCount.get(event.id, at).taken + requested.length > event.capacity) throw new HttpError(409, 'There is not enough capacity left for this reservation.');
        if (event.seatsPerRow) {
          const taken = new Set(sql.occupied.all(event.id, at).map(item => item.seat));
          if (requested.some(seat => taken.has(seat))) throw new HttpError(409, 'One or more of those seats are no longer available.');
        }
        sql.expire.run(event.id, at);
        const id = randomUUID();
        const expiresAt = holdExpiry(at + holdTime, event.salesCloseAt, event.price);
        sql.reserve.run(id, event.id, actor, buyer.name, at, expiresAt, requested.length, requested.length * event.price, event.currency);
        for (const seat of requested) sql.item.run(randomUUID(), id, seat);
        return presentOrder(sql.order.get(id), at);
      });
    },
    order(actor, id) { const row = presentOrder(owned(actor, id)); return { ...row, tickets: sql.items.all(row.id) }; },
    orders(actor, limit = 50, offset = 0) { user(actor); return sql.orders.all(actor, limit, offset).map(row => presentOrder(row)); },
    claimFree(actor, id) {
      return transaction(() => {
        const row = presentOrder(owned(actor, id));
        if (row.state === 'paid' && row.amount === 0) return;
        if (row.amount !== 0 || row.state !== 'held' || row.startsAt <= now()) throw new HttpError(409, 'This reservation cannot be issued as free tickets.');
        issue(row);
      });
    },
    cancel(actor, id) {
      return transaction(() => {
        const row = presentOrder(owned(actor, id));
        if (row.state !== 'held') throw new HttpError(409, 'Only an active seat hold can be cancelled here.');
        sql.cancel.run(row.id);
      });
    },
    beginCheckout(actor, id) {
      return transaction(() => {
        const at = now(), row = presentOrder(owned(actor, id), at);
        if (row.state === 'checkout' && row.checkoutSession) return row;
        if (row.amount > 0 && row.salesCloseAt <= at) {
          throw new HttpError(409, row.state === 'checkout'
            ? 'Online checkout is closed. Your reservation stays locked until its payment status is known.'
            : 'Online checkout is closed within 31 minutes of the event.');
        }
        if (row.state === 'checkout') {
          sql.retryCheckout.run(id);
          return row;
        }
        if (row.state !== 'held' || row.amount <= 0) throw new HttpError(409, 'This reservation cannot start a paid checkout.');
        const until = Math.floor(Math.min(at + 45 * 60_000, row.startsAt) / 1000);
        sql.beginCheckout.run(until, id);
        return { ...sql.order.get(id), firstCreate: true };
      });
    },
    releaseRejectedCheckout(actor, id, until) {
      return transaction(() => sql.releaseRejectedCheckout.run(id, actor, until).changes === 1);
    },
    saveCheckout(actor, id, session, url) {
      transaction(() => {
        const row = owned(actor, id);
        matchCheckout(row, session);
        if (row.state === 'checkout') sql.checkoutSession.run(session.id, url, id);
      });
    },
    applyCheckout(session) {
      return transaction(() => {
        const id = session?.metadata?.baseplateOrder;
        const row = typeof id === 'string' ? sql.order.get(id) : null;
        if (!row?.checkoutUntil) return false;
        matchCheckout(row, session);
        if (session.status === 'complete' && session.payment_status === 'paid') {
          if (row.state === 'paid') return true;
          if (row.state !== 'checkout') throw new HttpError(409, 'Payment arrived after inventory was released; contact the event organizer.');
          sql.checkoutSession.run(session.id, null, id);
          issue(row);
          return true;
        }
        if (session.status === 'expired' && session.payment_status === 'unpaid' && row.state === 'checkout') {
          sql.checkoutSession.run(session.id, null, id);
          sql.checkoutExpired.run(id);
          return true;
        }
        return false;
      });
    },
    ticket(actor, id, orderId) {
      user(actor);
      const result = sql.ticket.get(String(id ?? ''), actor);
      if (!result?.code || (orderId !== undefined && result.orderId !== orderId)) throw new HttpError(404, 'Ticket not found.');
      return result;
    },
    createGate(actor, eventId, label) {
      return transaction(() => {
        user(actor, true);
        const event = findEvent(eventId), row = sql.gate.get(randomUUID(), event.id, text(label, 'a gate name', 60));
        if (!row) throw new HttpError(409, 'A gate already has that name.');
        return row;
      });
    },
    gateList(actor) { return sql.accessGates.all(user(actor).role, actor); },
    gateStaff(actor, id, eventId) { user(actor, true); return sql.staff.all(findGate(id, eventId).id); },
    setGateStaff(actor, id, email, allowed, eventId) {
      return transaction(() => {
        user(actor, true);
        const gate = findGate(id, eventId), member = sql.staffUser.get(text(email, 'an account email', 254));
        if (!member) throw new HttpError(404, 'No account uses that email.');
        if (allowed === true) { user(member.id); sql.assign.run(gate.id, member.id); }
        else if (allowed === false) sql.revoke.run(gate.id, member.id);
        else throw new HttpError(422, 'Choose whether to grant or revoke access.');
      });
    },
    gateFeed(actor, id, eventId) {
      const { gate } = gateAccess(actor, id, eventId);
      return { gate, admitted: sql.admitted.get(gate.id).count, scans: sql.recent.all(gate.id) };
    },
    monitorGate: (actor, id, eventId) => gateAccess(actor, id, eventId).gate,
    gateMonitor(actor, id, eventId) {
      return transaction(() => {
        const { gate } = gateAccess(actor, id, eventId);
        return { gate, admitted: sql.admitted.get(gate.id).count, scan: sql.recent.get(gate.id) ?? null };
      }, false);
    },
    monitorCursor: () => sql.monitorCursor.get().value,
    monitorChanges: after => sql.monitorChanges.all(after),
    scan(actor, gateId, input, eventId) {
      return transaction(() => {
        const { gate, operator } = gateAccess(actor, gateId, eventId), at = now(), code = String(input ?? '').trim();
        const ticket = /^ET1-[A-Za-z0-9_-]{22}$/.test(code) ? sql.matchCode.get(code) : null;
        const valid = ticket?.eventId === gate.eventId ? ticket : null;
        const outcome = !ticket ? 'invalid' : !valid ? 'wrong-event' : sql.admit.run(at, gate.id, valid.id).changes ? 'admitted' : 'duplicate';
        const id = randomUUID();
        sql.recordScan.run(id, gate.id, actor, operator.name, valid?.id ?? null, outcome, at);
        return { id, outcome, name: valid?.name ?? null, seat: valid?.seat ?? null, operator: operator.name, scannedAt: at,
          admittedAt: outcome === 'admitted' ? at : valid?.admittedAt ?? null, entryGate: outcome === 'admitted' ? gate.label : valid?.entryGate ?? null };
      });
    },
  };
}
