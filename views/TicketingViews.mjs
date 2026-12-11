import { html } from '../../../packages/wire-node/src/index.mjs';
import { layout, workspaceName } from '../../../resources/views/layouts/app.mjs';
import { post, submit } from '../../../resources/views/forms.mjs';
import { page } from '../../../app/Http/Middleware/WebSecurity.mjs';
import { currencies } from '../models/TicketingStore.mjs';
import { paths } from '../routes/TicketingPaths.mjs';

const css = html`<link rel="stylesheet" href="${paths.asset('ticketing.css')}">`;
const script = html`<script type="module" src="${paths.asset('ticketing.mjs')}"></script>`;
const decoder = html`<script defer src="${paths.asset('zxing.js')}"></script>`;
const time = value => new Date(value).toISOString().slice(0, 16).replace('T', ' ') + ' UTC';
const money = (minor, currency) => minor ? new Intl.NumberFormat('en', { style: 'currency', currency, currencyDisplay: 'code' }).format(minor / 100) : 'Free';
const statuses = { held: 'Seat hold', checkout: 'Awaiting payment', paid: 'Confirmed', expired: 'Expired', cancelled: 'Cancelled' };
const outcomes = { admitted: 'Admitted', duplicate: 'Already admitted', 'wrong-event': 'Wrong event', invalid: 'Invalid ticket' };
const gatePath = ({ eventId, id }) => paths.gate(eventId, id);
const seatName = seat => seat ? `Seat ${seat}` : 'General admission';

function ticketSidebar(ctx) {
  const { user } = ctx;
  if (user?.emailVerifiedAt == null) return '';
  const { pathname } = ctx.url;
  const within = path => pathname === path || pathname.startsWith(`${path}/`);
  const atGate = within(paths.events) && pathname.includes('/gates/');
  const selected = atGate ? paths.gates : [paths.orders, paths.gates, paths.admin].find(within) ?? paths.catalog;
  const admin = user.role === 'admin';
  const links = [['Events', paths.catalog], ['Orders', paths.orders]];
  if (admin || ctx.auth.ticketing.gateList(user.id).length) links.push(['Gate Operations', paths.gates]);
  if (admin) links.push(['Manage Events', paths.admin]);
  return html`<nav aria-label="Ticket navigation">${links.map(([label, url]) => html`<a class="tab ${selected === url ? 'active' : ''}"
    href="${url}"${selected === url ? html` aria-current="page"` : ''}>${label}</a>`)}</nav>`;
}

function screen(ctx, title, body, { status = 200, assets = '' } = {}) {
  const sidebar = ticketSidebar(ctx);
  const content = sidebar ? html`<div class="settings-grid">${sidebar}<div class="ticket-section">${body}</div></div>` : body;
  return page(ctx.res, status, layout({ context: ctx, title, assets: html`${css}${assets}`, content: html`<div class="ticketing">${content}</div>` }));
}
function intro(title, description, tools = '') {
  return html`<header class="ticket-heading"><p class="eyebrow">EVENT TICKETING</p><h1>${title}</h1><p>${description}</p>${tools ? html`<div class="ticket-actions">${tools}</div>` : ''}</header>`;
}
const link = (href, label, primary = false) => html`<a class="button ${primary ? 'primary' : 'subtle'}" href="${href}">${label}</a>`;
export function catalog(ctx, events) {
  const tools = ctx.user?.emailVerifiedAt != null ? '' : ctx.user ? link('/verify-email', 'Verify email to book') : link('/login', 'Log in to book');
  return screen(ctx, 'Event tickets', html`${intro('Event tickets', 'Find an upcoming event and reserve your place.', tools)}
    ${events.length ? html`<div class="ticket-grid">${events.map(event => html`<article class="ticket-card"><p class="eyebrow">${event.seatsPerRow ? 'NUMBERED SEATING' : 'GENERAL ADMISSION'}</p>
      <h2>${event.title}</h2><p>${event.venue} · ${time(event.startsAt)}</p><p><strong>${money(event.price, event.currency)}</strong> per ticket</p>
      ${link(paths.event(event.id), 'View event', true)}</article>`)}</div>` : html`<p class="ticket-card">No upcoming events are on sale.</p>`}`);
}

export function eventDetail(ctx, event) {
  let booking = html`<p>Sales are closed or there are no places available.</p>`;
  if (event.open && event.available && ctx.user?.emailVerifiedAt == null) booking = link(ctx.user ? '/verify-email' : '/login', ctx.user ? 'Verify email to book' : 'Log in to reserve', true);
  if (event.open && event.available && ctx.user?.emailVerifiedAt != null) {
    booking = post(`${paths.event(event.id)}/reserve`, ctx, html`
      ${event.seatsPerRow ? html`<p>Select up to eight available seats or enter their labels below.</p>
        <div class="ticket-seats" role="group" aria-label="Numbered seats">${event.seats.map(({ label, available }) => html`<button type="button"
          data-seat="${label}" aria-pressed="false"${available ? '' : html` disabled aria-label="${label}, unavailable"`}>${label}</button>`)}</div>
        <label class="field">Seat numbers<input required name="seats" maxlength="80" placeholder="A1, A2" autocomplete="off"></label>` : html`
        <label class="field">Number of tickets<input required type="number" name="quantity" value="1" min="1" max="${Math.min(8, event.available)}"></label>`}
      <div>${submit('Reserve tickets')}</div><small>Reservations hold tickets for up to ten minutes. Paid holds end sooner if sales close.</small>`, 'ticket-form ticket-reserve');
  }
  return screen(ctx, event.title, html`${intro(event.title, `${event.venue} · ${time(event.startsAt)}`, ctx.user?.emailVerifiedAt == null ? link(paths.catalog, 'All events') : '')}
    <section class="ticket-card"><h2>${event.seatsPerRow ? 'Select your seats' : 'General admission'}</h2>
      <p>${event.available} available / ${event.capacity} capacity · ${money(event.price, event.currency)} per ticket</p>${booking}</section>`, { assets: script });
}

export function orderList(ctx, orders) {
  return screen(ctx, 'My ticket orders', html`${intro('My ticket orders', 'Your reservations and issued tickets.')}
    ${orders.length ? html`<div class="ticket-grid">${orders.map(row => html`<article class="ticket-card"><h2>${row.title}</h2><p>${statuses[row.state]} · ${row.quantity} ticket(s)</p>
      <p>${row.venue} · ${time(row.startsAt)}</p>${link(paths.order(row.id), 'Open order')}</article>`)}</div>` : html`<p class="ticket-card">You have not booked any tickets.</p>`}`);
}

export function orderDetail(ctx, row, payments) {
  const path = paths.order(row.id);
  const held = row.state === 'held', pending = row.state === 'checkout';
  const confirm = (label) => post(`${path}/confirm`, ctx, submit(label));
  return screen(ctx, 'Ticket order', html`${intro(row.title, `${row.venue} · ${time(row.startsAt)}`, link(paths.orders, 'My orders'))}
    <section class="ticket-card"><h2>${statuses[row.state]}</h2><p>${row.quantity} ticket(s) · ${money(row.amount, row.currency)}</p>
      ${held ? html`<p>Seat hold expires at ${time(row.expiresAt)}.</p>` : ''}
      ${pending ? html`<p>Tickets are issued only after Stripe verifies payment. Refresh the payment status after checkout.</p>` : ''}
      <ul class="ticket-list">${row.tickets.map(ticket => {
        const pass = paths.pass(row.id, ticket.id);
        return html`<li>${seatName(ticket.seat)} ${row.state === 'paid' ? html` · <a href="${pass}">Open ticket</a> · <a href="${pass}/pdf">Download PDF</a>` : ''}</li>`;
      })}</ul>
      <div class="ticket-actions">${held && row.amount === 0 ? confirm('Confirm free tickets') : ''}
        ${(held || pending) && row.amount > 0 && payments ? html`${row.checkoutUrl ? html`<a class="button primary" href="${row.checkoutUrl}" rel="noreferrer">Open Stripe Checkout</a>` : ''}
          ${confirm(held || !row.checkoutSession ? 'Prepare Stripe Checkout' : 'Refresh payment status')}` : ''}
        ${held ? post(`${path}/cancel`, ctx, html`<button class="button subtle" type="submit">Cancel hold</button>`) : ''}</div>
      ${(held || pending) && row.amount > 0 && !payments ? html`<p>Online checkout is not configured. Contact the event organizer.</p>` : ''}</section>`);
}

export function pass(ctx, ticket, wallet) {
  const path = paths.pass(ticket.orderId, ticket.id);
  const symbol = (format, label) => html`<figure><img src="${path}/barcodes/${format}" alt="${label} for this ticket"><figcaption>${label}</figcaption></figure>`;
  return screen(ctx, 'Event ticket', html`<div class="ticket-actions boarding-actions">
      ${link(`${path}/pdf`, 'Download PDF', true)}${link(paths.order(ticket.orderId), 'Back to order')}
      <button type="button" class="button subtle" data-ticket-print>Print ticket</button>
      ${wallet ? html`<a class="button subtle" href="${wallet}" rel="noreferrer">Add to Google Wallet</a>` : ''}</div>
    <article class="ticket-pass ticket-boarding-pass" aria-labelledby="ticket-title">
      <header class="boarding-header"><div><p class="eyebrow">EVENT ADMISSION</p><strong>${workspaceName(ctx)}</strong></div>
        <p class="boarding-status">${ticket.admittedAt == null ? 'Valid ticket' : 'Already admitted'}</p></header>
      <div class="boarding-body ticket-codes"><div class="boarding-main"><div><p class="eyebrow">EVENT</p><h1 id="ticket-title">${ticket.title}</h1></div>
        <dl class="boarding-fields"><div><dt>Ticket holder</dt><dd>${ticket.name}</dd></div><div><dt>Venue</dt><dd>${ticket.venue}</dd></div>
          <div><dt>Event starts</dt><dd><time datetime="${new Date(ticket.startsAt).toISOString()}">${time(ticket.startsAt)}</time></dd></div>
          <div><dt>Ticket reference</dt><dd>${ticket.id}</dd></div></dl>
        <div class="boarding-linear">${symbol('pdf417', 'PDF417')}${symbol('code128', 'Code 128')}</div>
        <div><p class="eyebrow">MANUAL ENTRY CODE</p><code data-ticket-code>${ticket.code}</code></div></div>
        <aside class="boarding-stub"><div><p class="eyebrow">${ticket.seat ? 'SEAT' : 'ENTRY TYPE'}</p><p class="boarding-seat">${ticket.seat ?? 'General admission'}</p></div>
          ${symbol('qr', 'QR code')}<p>Show any one code at the gate. Each pass admits one person.</p></aside></div></article>`, { assets: script });
}

export function manage(ctx, events, payments, wallet) {
  return screen(ctx, 'Manage events', html`${intro('Manage events', 'Publish events, set venue capacity, and assign gate staff.')}
    <section class="ticket-card"><h2>Create an event</h2><small>${payments ? 'Stripe Checkout is configured.' : 'Stripe is not configured; free tickets are available.'}</small>
      ${post(paths.adminEvents, ctx, html`<div class="ticket-fields">
        <label class="field">Event name<input required name="title" maxlength="120"></label>
        <label class="field">Venue<input required name="venue" maxlength="120"></label>
        <label class="field">Starts at (UTC)<input required type="datetime-local" name="startsAt"></label>
        <label class="field">Ends at (UTC, optional)<input type="datetime-local" name="endsAt"><small>Set this to show the event as in progress on the public site.</small></label>
        <label class="field">Venue capacity<input required type="number" name="capacity" min="1" max="50000"></label>
        <label class="field">Seating<select name="mode"><option value="numbered">Numbered seats</option><option value="general">General admission</option></select></label>
        <label class="field">Seats per row (numbered only)<input type="number" name="seatsPerRow" value="20" min="1" max="50"></label>
        <label class="field">Price in minor units (0 for free)<input required type="number" name="price" min="0" max="10000000" value="0"></label>
        <label class="field">Currency<select name="currency">${currencies.map(currency => html`<option value="${currency}">${currency}</option>`)}</select></label>
        <label class="field">Google Wallet class ID (optional)<input name="walletClass" maxlength="120" placeholder="issuer.class"><small>${wallet ? 'Use an approved Event Ticket Class for this event.' : 'No Wallet issuer is configured.'}</small></label></div>
        <div>${submit('Publish event')}</div>`, 'ticket-form')}</section>
    <div class="ticket-grid">${events.map(event => html`<article class="ticket-card"><h2><a href="${paths.event(event.id)}">${event.title}</a></h2>
      <p>${event.venue} · ${time(event.startsAt)}</p><p><strong>${event.booked} / ${event.capacity}</strong> held or sold</p>
      ${post(`${paths.adminEvent(event.id)}/end`, ctx, html`<label class="field">Show end (UTC)<input type="datetime-local" name="endsAt"
        value="${event.endsAt == null ? '' : new Date(event.endsAt).toISOString().slice(0, 16)}"></label><div>${submit('Save show end')}</div>`, 'ticket-form')}
      <ul class="ticket-list">${event.gates.map(gate => html`<li><strong>${gate.label}</strong> · <a href="${gatePath(gate)}/scanner">Scan</a> ·
        <a href="${paths.adminGate(event.id, gate.id)}/staff">Staff</a></li>`)}</ul>
      ${post(`${paths.adminEvent(event.id)}/gates`, ctx, html`<label class="field">New gate name<input required name="label" maxlength="60"></label><div>${submit('Add gate')}</div>`, 'ticket-form')}</article>`)}</div>`);
}

export function gateList(ctx, gates) {
  return screen(ctx, 'Gate operations', html`${intro('Gate operations', 'Open a scanner on your phone or a live display in another browser.')}
    ${gates.length ? html`<div class="ticket-grid">${gates.map(gate => html`<article class="ticket-card"><p class="eyebrow">${gate.title}</p><h2>${gate.label}</h2>
      <p>${gate.venue} · ${time(gate.startsAt)}</p><div class="ticket-actions">${link(`${gatePath(gate)}/scanner`, 'Scanner', true)}${link(`${gatePath(gate)}/display`, 'Live display')}</div></article>`)}</div>` : html`<p class="ticket-card">You are not assigned to a gate.</p>`}`);
}

export function gateStaff(ctx, gate, staff) {
  const path = `${paths.adminGate(gate.eventId, gate.id)}/staff`;
  return screen(ctx, 'Gate staff', html`${intro(`${gate.label} staff`, gate.title, link(paths.admin, 'Manage events'))}<section class="ticket-card">
    <h2>Grant gate access</h2><p>Staff can scan tickets and open the live display for this gate. They do not get administrator access.</p>
    ${post(path, ctx, html`<label class="field">Verified account email<input required type="email" name="email" maxlength="254"></label>
      <input type="hidden" name="action" value="grant"><div>${submit('Grant access')}</div>`, 'ticket-form')}
    <h2>Assigned staff</h2>${staff.length ? html`<ul class="ticket-list">${staff.map(person => html`<li><strong>${person.name}</strong> · ${person.email}
      ${post(path, ctx, html`<input type="hidden" name="email" value="${person.email}"><input type="hidden" name="action" value="revoke">
        <button type="submit" class="button subtle">Revoke</button>`)}</li>`)}</ul>` : html`<p>Only administrators can access this gate.</p>`}</section>`);
}

function scanDetail(scan) {
  if (!scan?.id) return '';
  if (scan.outcome === 'duplicate') return `${seatName(scan.seat)} · First entry: ${scan.entryGate} at ${time(scan.admittedAt)}`;
  if (scan.outcome === 'admitted') return `${seatName(scan.seat)} · ${time(scan.scannedAt)}`;
  return scan.outcome === 'wrong-event' ? 'This ticket is for a different event.' : 'No issued ticket matches the code.';
}
function scanResult(scan) {
  return html`<section class="ticket-result" role="status" data-scan-result="${scan?.outcome ?? 'waiting'}"><p class="eyebrow" data-scan-outcome>${outcomes[scan?.outcome] ?? 'Waiting for a scan'}</p>
    <p class="ticket-scan-name" data-scan-name>${scan?.name ?? ''}</p><p data-scan-detail>${scanDetail(scan)}</p></section>`;
}

export function scanner(ctx, { gate, admitted, scans }, result = scans[0]) {
  const path = gatePath(gate);
  return screen(ctx, 'Gate scanner', html`${intro(gate.label, `${gate.title} · ${gate.venue}`, html`${link(paths.gates, 'All gates')}
    <a class="button subtle" href="${path}/display" target="_blank" rel="noopener">Open second display</a>`)}
    <div class="ticket-gate" data-gate-scanner="${path}/feed">
      <section class="ticket-card"><h2>Scan a ticket</h2><p>Scan QR, PDF417, or Code 128 with the camera or a hardware reader.</p>
        <label class="field ticket-format">Barcode format<select data-scan-format><option value="auto">Auto — all formats</option>
          <option value="qr">QR code</option><option value="pdf417">PDF417</option><option value="code128">Code 128 (linear barcode)</option></select></label>
        <div class="ticket-actions"><button class="button primary" type="button" data-camera-start>Start camera</button>
        <button class="button subtle" type="button" data-camera-stop hidden>Stop camera</button></div>
        <video class="ticket-camera" data-camera-video autoplay muted playsinline hidden></video><p data-camera-status role="status"></p>
        <label class="field">Scan a saved ticket image<input type="file" accept="image/*" data-ticket-image></label>
        ${post(`${path}/scan`, ctx, html`<label class="field">Ticket code<input required name="code" maxlength="100" autocomplete="off" autocapitalize="off" spellcheck="false"></label>
          <div>${submit('Check in')}</div>`, 'ticket-form ticket-scan-form')}</section>${scanResult(result)}</div>
    <section class="ticket-card"><h2>Recent scans</h2><p><strong data-gate-admitted>${admitted}</strong> admitted at this gate. Showing the most recent 50 attempts.</p>
      <p data-gate-empty${scans.length ? html` hidden` : ''}>No scans recorded.</p>
      <div class="ticket-table"${scans.length ? '' : html` hidden`}><table><thead><tr><th>Time (UTC)</th><th>Result</th><th>Registered name</th><th>Seat</th><th>Operator</th></tr></thead>
        <tbody data-gate-rows>${scans.map(scan => html`<tr><td>${time(scan.scannedAt)}</td><td>${outcomes[scan.outcome]}</td><td>${scan.name ?? '—'}</td><td>${scan.seat ?? '—'}</td><td>${scan.operator}</td></tr>`)}</tbody></table></div></section>`, { assets: html`${decoder}${script}` });
}

export function display(ctx, { gate, admitted, scan }, phone) {
  const path = gatePath(gate);
  return page(ctx.res, 200, html`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
    <title>${gate.label} live display</title><link rel="stylesheet" href="/starter.css">${css}${script}</head><body data-theme="${ctx.user.theme}">
    <main class="ticketing ticket-display" data-gate-display="${path}/live"><header class="ticket-monitor-head">
      <div><p class="eyebrow">GATE MONITOR</p><h1>${gate.label}</h1><p>${gate.title} · ${gate.venue}</p></div>
      <div class="ticket-monitor-count"><strong data-admitted-count>${admitted}</strong><span>Admitted total</span></div></header>${scanResult(scan)}
      <footer class="ticket-monitor-footer"><div class="ticket-actions"><button type="button" class="button subtle" data-ticket-fullscreen>Fullscreen</button>
        <a class="button subtle" href="${path}/scanner" target="_blank" rel="noopener">Open scanner</a><p data-display-status role="status">Connecting…</p></div>
        <details class="ticket-phone"><summary>Connect phone scanner</summary>
          ${phone ? html`<div class="ticket-phone-content"><img src="${path}/phone-qr" alt="QR link to the scanner for ${gate.label}" loading="lazy">
            <div><p>On the phone, sign in as staff for this gate, then scan this link with the phone's camera.</p>
              <p><a href="${phone}" target="_blank" rel="noopener">${phone}</a></p><p>Keep this monitor open. Phone check-ins appear here automatically.</p></div></div>` :
            html`<p>Use the site’s HTTPS address on your phone and sign in as staff for this gate. This local address can’t connect another device.</p>`}
        </details></footer>
    </main></body></html>`);
}

export function problem(ctx, error, back) {
  return screen(ctx, 'Ticketing request', html`${intro('Ticketing request', error.message, link(back, 'Back'))}`, { status: error.status });
}
