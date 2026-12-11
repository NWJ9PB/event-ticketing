import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import Stripe from 'stripe';
import { openAccounts } from '../../../../app/Models/AccountStore.mjs';
import { createStarterApp } from '../../../../bootstrap/app.mjs';
import { up as createAccounts } from '../../../../database/migrations/001_create_accounts.mjs';
import { freshDatabase } from '../../../../tests/Support/fresh-database.mjs';
import { serve } from '../../../../tests/Support/http.mjs';
import { up as createTicketing } from '../../migrations/010_create_ticketing.mjs';

const start = Date.parse('2035-09-01T10:00:00Z');
const passLink = /href="(\/tickets\/orders\/[a-f0-9-]{36}\/passes\/[a-f0-9-]{36})"/;
const productionOptions = { production: true, origin: 'https://tickets.example.test', secret: randomBytes(32), deliver: async () => {} };
const stripeOptions = mode => ({ stripe: { secretKey: `sk_${mode}_fixture`, webhookSecret: 'whsec_payment_mode_fixture' } });

test('production rejects both sandbox Stripe key prefixes before serving tickets', () => {
  for (const prefix of ['sk', 'rk']) {
    const ticketing = { stripe: { secretKey: `${prefix}_test_fixture_live_suffix`, webhookSecret: 'whsec_payment_mode_fixture' } };
    assert.throws(() => createStarterApp({ ...productionOptions, ticketing }).close(), /production.*live Stripe/i);
  }
});

test('a sandbox-bound database cannot be opened in live mode, even with Stripe disabled', async t => {
  const { filename: database, cleanup } = await freshDatabase();
  t.after(cleanup);
  createStarterApp({ database, ticketing: stripeOptions('test') }).close();
  for (const ticketing of [undefined, stripeOptions('live')]) {
    assert.throws(() => createStarterApp({ ...productionOptions, database, ticketing }).close(), /database.*Stripe live mode/i);
  }
  createStarterApp({ database, ticketing: stripeOptions('test') }).close();
});

function seedLegacyOrder(database, session, state = 'paid') {
  const db = new DatabaseSync(database);
  try {
    createAccounts(db);
    createTicketing(db);
    db.prepare("INSERT INTO users(id, name, email, hash, verified_at, created_at) VALUES ('legacy-buyer', 'Buyer', 'buyer@example.test', 'test-only', ?, ?)").run(start, start);
    db.prepare("INSERT INTO ticket_events(id, title, venue, starts_at, capacity, seats_per_row, price, currency) VALUES (1, 'Legacy Event', 'Test Hall', ?, 2, 0, 500, 'PHP')").run(start + 3600_000);
    db.prepare(`INSERT INTO ticket_orders(id, event_id, buyer_id, buyer_name, state, created_at, expires_at, quantity, amount, currency, checkout_until, checkout_session)
      VALUES ('legacy-order', 1, 'legacy-buyer', 'Buyer', ?, ?, ?, 1, 500, 'PHP', ?, ?)`).run(state, start, start + 600_000, start / 1000 + 2700, session);
    if (state === 'paid') db.exec("INSERT INTO event_tickets(id, order_id, code) VALUES ('legacy-ticket', 'legacy-order', 'ET1-abcdefghijklmnopqrstuv')");
  } finally { db.close(); }
}

test('the upgrade preserves legacy sandbox passes without exposing them in production', async t => {
  const { filename: database, cleanup } = await freshDatabase();
  t.after(cleanup);
  seedLegacyOrder(database, 'cs_test_legacy_fixture');
  assert.throws(() => createStarterApp({ ...productionOptions, database, ticketing: stripeOptions('live') }).close(), /database.*Stripe live mode/i);
  createStarterApp({ database, ticketing: stripeOptions('test') }).close();
  const accounts = openAccounts({ filename: database });
  try { assert.equal(accounts.ticketing.ticket('legacy-buyer', 'legacy-ticket').code, 'ET1-abcdefghijklmnopqrstuv'); }
  finally { accounts.close(); }
});

test('live mode cannot adopt a legacy checkout with no provable Stripe mode', async t => {
  const { filename: database, cleanup } = await freshDatabase();
  t.after(cleanup);
  seedLegacyOrder(database, null, 'checkout');
  assert.throws(() => createStarterApp({ ...productionOptions, database, ticketing: stripeOptions('live') }).close(), /reconcile legacy Stripe orders/i);
});

function client(base, session, secure = false) {
  const cookies = new Map(session ? [[secure ? '__Host-wire_auth' : 'wire_auth', session]] : []);
  let token;
  async function request(path, fields, headers = {}) {
    if (fields) headers = { origin: base, 'content-type': 'application/x-www-form-urlencoded', ...headers };
    const response = await fetch(base + path, { method: fields ? 'POST' : 'GET', redirect: 'manual',
      headers: { cookie: [...cookies].map(([name, value]) => `${name}=${value}`).join('; '), ...headers },
      body: fields ? new URLSearchParams(fields) : undefined });
    for (const header of response.headers.getSetCookie()) {
      const [entry] = header.split(';');
      const at = entry.indexOf('=');
      cookies.set(entry.slice(0, at), entry.slice(at + 1));
    }
    return response;
  }
  return { request,
    async form(path) {
      const response = await request(path);
      assert.equal(response.status, 200, path);
      const markup = await response.text();
      token = markup.match(/name="_csrf" value="([^"]+)"/)?.[1] ?? token;
      return markup;
    },
    post: (path, values, headers) => request(path, { _csrf: token, ...values }, headers),
  };
}

async function scopedPathsFixture(t) {
  const { filename, cleanup } = await freshDatabase();
  const clock = () => start, accounts = openAccounts({ filename, now: clock });
  let session, event, otherEvent, gate, order, otherOrder, ticket;
  try {
    const organizer = accounts.register({ name: 'Organizer', email: 'organizer@example.test', hash: 'test-only' });
    accounts.verifyEmail(accounts.issueToken(organizer.id, 'verify'), organizer.id);
    accounts.grantAdmin(organizer.id, organizer.email);
    session = accounts.startSession(organizer.id).token;
    const data = accounts.ticketing;
    const fields = { title: 'Opening', venue: 'Hall', startsAt: '2035-09-01T11:00', mode: 'general', capacity: '2', price: '0', currency: 'PHP' };
    event = data.createEvent(organizer.id, fields);
    otherEvent = data.createEvent(organizer.id, { ...fields, title: 'Matinee' });
    [gate] = data.manage(organizer.id).find(row => row.id === event.id).gates;
    order = data.reserve(organizer.id, event.id, { quantity: '1' });
    otherOrder = data.reserve(organizer.id, otherEvent.id, { quantity: '1' });
    data.claimFree(organizer.id, order.id);
    const [{ id }] = data.order(organizer.id, order.id).tickets;
    ticket = data.ticket(organizer.id, id);
  } finally { accounts.close(); }
  const app = createStarterApp({ database: filename, clock });
  const base = await serve(t, app.handler());
  t.after(async () => { app.close(); await cleanup(); });
  return { browser: client(base, session), event, otherEvent, gate, order, otherOrder, ticket };
}

test('gate routes require a matching event and gate UUID before admitting a ticket', async t => {
  const { browser, event, otherEvent, gate, ticket } = await scopedPathsFixture(t);
  const gatePath = `/tickets/events/${event.id}/gates/${gate.id}`;
  const wrongGatePath = `/tickets/events/${otherEvent.id}/gates/${gate.id}`;
  const scanner = await browser.form(`${gatePath}/scanner`);
  assert.ok(scanner.includes(`action="${gatePath}/scan"`));
  assert.equal((await browser.request(`${wrongGatePath}/feed`)).status, 404);
  assert.equal((await browser.request(`/admin/ticketing/events/${otherEvent.id}/gates/${gate.id}/staff`)).status, 404);
  assert.equal((await browser.post(`${wrongGatePath}/scan`, { code: ticket.code })).status, 404);
  assert.equal((await browser.request('/tickets/events/1')).status, 404);
  assert.equal((await browser.request(`/tickets/events/${event.id}/gates/1/feed`)).status, 404);
  const response = await browser.post(`${gatePath}/scan`, { code: ticket.code }, { accept: 'application/json' });
  assert.equal(response.status, 200);
  const scan = await response.json();
  assert.equal(scan.outcome, 'admitted');
  assert.match(scan.id, /^[0-9a-f-]{36}$/);
  const feed = await (await browser.request(`${gatePath}/feed`)).json();
  assert.deepEqual(feed.scans.map(row => row.id), [scan.id]);
});

test('issued pass, PDF and barcode URLs require the UUID of the containing order', async t => {
  const { browser, order, otherOrder, ticket } = await scopedPathsFixture(t);
  const orderPath = `/tickets/orders/${order.id}`;
  const pass = `${orderPath}/passes/${ticket.id}`;
  const markup = await browser.form(orderPath);
  assert.ok(markup.includes(`href="${pass}"`));
  assert.ok((await browser.form(pass)).includes(`<dd>${ticket.id}</dd>`));
  const wrong = `/tickets/orders/${otherOrder.id}/passes/${ticket.id}`;
  for (const suffix of ['', '/pdf', '/barcodes/qr']) {
    assert.equal((await browser.request(`${wrong}${suffix}`)).status, 404);
    assert.equal((await browser.request(`${pass}${suffix}`)).status, 200);
  }
});

test('production without Stripe still confirms free tickets and reserves its database for live use', async t => {
  const { filename: database, cleanup } = await freshDatabase();
  const clock = () => start, accounts = openAccounts({ filename: database, now: clock });
  const buyer = accounts.register({ name: 'Organizer', email: 'organizer@example.test', hash: 'test-only' });
  accounts.verifyEmail(accounts.issueToken(buyer.id, 'verify'), buyer.id);
  accounts.grantAdmin(buyer.id, buyer.email);
  const event = accounts.ticketing.createEvent(buyer.id, { title: 'Free Event', venue: 'Hall', startsAt: '2035-09-01T11:00',
    mode: 'general', capacity: '2', price: '0', currency: 'PHP' });
  const held = accounts.ticketing.reserve(buyer.id, event.id, { quantity: '1' });
  const cookie = accounts.startSession(buyer.id).token;
  accounts.close();
  const app = createStarterApp({ ...productionOptions, database, clock });
  const base = await serve(t, app.handler());
  t.after(async () => { app.close(); await cleanup(); });
  const customer = client(base, cookie, true), path = `/tickets/orders/${held.id}`;
  await customer.form(path);
  assert.equal((await customer.post(`${path}/confirm`, {}, { origin: productionOptions.origin })).status, 303);
  assert.ok(passLink.test(await customer.form(path)));
  assert.throws(() => createStarterApp({ database, ticketing: stripeOptions('test') }).close(), /database.*Stripe test mode/i);
  createStarterApp({ ...productionOptions, database, ticketing: stripeOptions('live') }).close();
});

test('a buyer reserves a seat, obtains private ticket images, and can be admitted once across browsers', async t => {
  const { filename, cleanup } = await freshDatabase();
  const secret = randomBytes(32), clock = () => start;
  const store = openAccounts({ filename, now: clock });
  const auth = (name, admin = false) => {
    const account = store.register({ name, email: `${name.toLowerCase()}@example.test`, hash: 'test-only' });
    store.verifyEmail(store.issueToken(account.id, 'verify'), account.id);
    if (admin) store.grantAdmin(account.id, account.email);
    return store.startSession(account.id).token;
  };
  const [adminCookie, buyerCookie, staffCookie, outsiderCookie] = [auth('Organizer', true), auth('Buyer'), auth('Staff'), auth('Other')];
  store.close();
  const app = createStarterApp({ database: filename, secret, clock }), second = createStarterApp({ database: filename, secret, clock });
  const base = await serve(t, app.handler()), otherBase = await serve(t, second.handler());
  const publicOrigin = 'https://tickets.example.test';
  const remote = createStarterApp({ database: filename, secret, clock, origin: publicOrigin, preview: false });
  const remoteBase = await serve(t, remote.handler());
  t.after(async () => { app.close(); second.close(); remote.close(); await cleanup(); });
  const admin = client(base, adminCookie), buyer = client(base, buyerCookie), staff = client(otherBase, staffCookie), outsider = client(base, outsiderCookie);
  assert.equal((await client(base).request('/tickets')).status, 200);
  assert.equal((await outsider.request('/admin/ticketing')).status, 403);
  assert.ok((await admin.form('/admin/ticketing')).includes('action="/admin/ticketing/events"'));
  const event = await admin.post('/admin/ticketing/events', { title: 'Evening <Show>', venue: 'Test Hall', startsAt: '2035-09-01T20:00',
    capacity: '2', mode: 'numbered', seatsPerRow: '2', price: '0', currency: 'PHP' });
  assert.equal(event.status, 303);
  const manage = await admin.form('/admin/ticketing');
  const eventId = manage.match(/href="\/tickets\/events\/([a-f0-9-]{36})"/)?.[1];
  const gateId = manage.match(/href="\/tickets\/events\/[a-f0-9-]{36}\/gates\/([a-f0-9-]{36})\/scanner"/)?.[1];
  assert.ok(eventId && gateId);
  const eventPath = `/tickets/events/${eventId}`, gatePath = `${eventPath}/gates/${gateId}`;
  const staffPath = `/admin/ticketing/events/${eventId}/gates/${gateId}/staff`;
  assert.ok(manage.includes(`href="${staffPath}"`));
  assert.equal((await admin.post(`/admin/ticketing/events/${eventId}/gates`, { label: 'Balcony' })).status, 303);
  const seats = await buyer.form(eventPath);
  assert.match(seats, /Evening &lt;Show&gt;/);
  assert.match(seats, /data-seat="A1"/);
  const reserved = await buyer.post(`${eventPath}/reserve`, { seats: 'A1' });
  assert.equal(reserved.status, 303);
  const order = reserved.headers.get('location');
  assert.match(order, /^\/tickets\/orders\/[a-f0-9-]+$/);
  await outsider.form(eventPath);
  assert.equal((await outsider.post(`${eventPath}/reserve`, { seats: 'A1' })).status, 409);
  await buyer.form(order);
  assert.equal((await buyer.post(`${order}/confirm`, {})).status, 303);
  const ticket = (await buyer.form(order)).match(passLink)?.[1];
  assert.ok(ticket?.startsWith(`${order}/passes/`));
  const page = await buyer.form(ticket);
  const code = page.match(/data-ticket-code>(ET1-[A-Za-z0-9_-]+)</)?.[1];
  assert.ok(code);
  assert.ok(page.includes(`href="${ticket}/pdf"`), 'the issued ticket links to a ready-to-download PDF');
  const pdf = await buyer.request(`${ticket}/pdf`);
  assert.equal(pdf.status, 200);
  assert.equal(pdf.headers.get('content-type'), 'application/pdf');
  assert.match(pdf.headers.get('content-disposition'), /^attachment; filename="event-ticket-[a-f0-9-]+\.pdf"$/);
  assert.equal(pdf.headers.get('cache-control'), 'no-store');
  const { PDFDocument, PDFDict, PDFName, PDFArray, PDFRawStream, decodePDFRawStream } = await import('pdf-lib');
  const document = await PDFDocument.load(new Uint8Array(await pdf.arrayBuffer()));
  assert.equal(document.getPageCount(), 1);
  const [pass] = document.getPages();
  assert.ok(pass.getWidth() > pass.getHeight(), 'the PDF is a horizontal boarding pass');
  const symbols = pass.node.Resources().lookup(PDFName.of('XObject'), PDFDict);
  assert.equal(symbols.keys().length, 3, 'all three machine-readable symbols are embedded in the PDF');
  const contents = pass.node.Contents();
  const streams = contents instanceof PDFArray ? contents.asArray().map(ref => document.context.lookup(ref, PDFRawStream)) : [contents];
  const operators = streams.map(stream => Buffer.from(decodePDFRawStream(stream).decode()).toString('ascii')).join('\n');
  const baselines = [...operators.matchAll(/^1 0 0 1 [-\d.]+ ([-\d.]+) Tm$/gm)].map(match => Number(match[1]));
  assert.ok(baselines.length && Math.min(...baselines) >= 34, `text must stay inside the pass’s print margin; lowest baseline: ${Math.min(...baselines)} pt`);
  assert.equal((await outsider.request(`${ticket}/pdf`)).status, 404);
  for (const format of ['qr', 'pdf417', 'code128']) {
    const image = await buyer.request(`${ticket}/barcodes/${format}`);
    assert.equal(image.headers.get('content-type'), 'image/png');
    assert.ok((await image.arrayBuffer()).byteLength > 100);
    assert.equal((await outsider.request(`${ticket}/barcodes/${format}`)).status, 404);
  }
  assert.equal((await outsider.request(`${gatePath}/feed`)).status, 403);
  assert.equal((await staff.request(`${gatePath}/scanner`)).status, 403);
  assert.equal((await admin.post(staffPath, { email: 'staff@example.test', action: 'grant' })).status, 303);
  await staff.form(`${gatePath}/scanner`);
  await admin.form(`${gatePath}/scanner`);
  const feedClient = client(base, staffCookie);
  assert.equal((await feedClient.request(`${gatePath}/display`)).status, 200);
  const secureGet = (path, cookie) => fetch(remoteBase + path, { redirect: 'manual', headers: { cookie: `__Host-wire_auth=${cookie}` } });
  const phoneQr = `${gatePath}/phone-qr`;
  const monitor = await secureGet(`${gatePath}/display`, staffCookie);
  assert.equal(monitor.status, 200);
  const monitorHtml = await monitor.text(), phoneScanner = `${publicOrigin}${gatePath}/scanner`;
  assert.ok(monitorHtml.includes(`href="${phoneScanner}"`) && monitorHtml.includes(`src="${phoneQr}"`), 'the monitor gives staff a phone link for this gate');
  const qr = await secureGet(phoneQr, staffCookie);
  assert.equal(qr.status, 200);
  assert.equal(qr.headers.get('content-type'), 'image/png');
  const [{ default: sharp }, { default: ZXing }] = await Promise.all([import('sharp'), import('@zxing/library')]);
  const { data, info } = await sharp(Buffer.from(await qr.arrayBuffer())).greyscale().raw().toBuffer({ resolveWithObject: true });
  const source = new ZXing.RGBLuminanceSource(new Uint8ClampedArray(data), info.width, info.height);
  assert.equal(new ZXing.QRCodeReader().decode(new ZXing.BinaryBitmap(new ZXing.HybridBinarizer(source))).getText(), phoneScanner);
  assert.equal((await secureGet(phoneQr, outsiderCookie)).status, 403);
  assert.equal((await feedClient.request(phoneQr)).status, 409);
  assert.equal((await staff.request(`${gatePath}/scan`, { code })).status, 403);
  const scans = await Promise.all([staff, admin].map(device => device.post(`${gatePath}/scan`, { code }, { accept: 'application/json' }).then(async response => {
    assert.equal(response.status, 200);
    return response.json();
  })));
  assert.deepEqual(scans.map(scan => scan.outcome).sort(), ['admitted', 'duplicate']);
  assert.ok(scans.every(scan => scan.name === 'Buyer' && scan.seat === 'A1'));
  const feed = await (await feedClient.request(`${gatePath}/feed`)).json();
  assert.equal(feed.admitted, 1);
  assert.equal(feed.scans.length, 2);
  assert.ok(!JSON.stringify(feed).includes(code));
});

test('paid HTTP checkout uses the server price and issues tickets only after a valid webhook', async t => {
  const { filename, cleanup } = await freshDatabase();
  const clock = () => start, accountStore = openAccounts({ filename, now: clock });
  const admin = accountStore.register({ name: 'Admin', email: 'admin@example.test', hash: 'test-only' });
  accountStore.verifyEmail(accountStore.issueToken(admin.id, 'verify'), admin.id);
  accountStore.grantAdmin(admin.id, admin.email);
  const event = accountStore.ticketing.createEvent(admin.id, { title: 'Paid Event', venue: 'Hall', startsAt: '2035-09-01T20:00',
    mode: 'general', capacity: '2', price: '15000', currency: 'PHP' });
  const cookie = accountStore.startSession(admin.id).token;
  accountStore.close();
  const webhookSecret = 'whsec_http_fixture';
  let session, called = 0;
  const stripeClient = { webhooks: Stripe.webhooks, checkout: { sessions: {
    async create(parameters, options) {
      called++;
      assert.deepEqual(parameters.payment_method_types, ['card']);
      assert.deepEqual(parameters.line_items, [{ quantity: 1, price_data: { currency: 'php', unit_amount: 15000, product_data: { name: 'Paid Event' } } }]);
      assert.equal(options.idempotencyKey, `baseplate-ticket-${parameters.client_reference_id}`);
      assert.equal(new URL(parameters.success_url).pathname, `/tickets/orders/${parameters.client_reference_id}`);
      assert.equal(parameters.cancel_url, parameters.success_url);
      session = { id: 'cs_test_payment_fixture', status: 'open', mode: 'payment', payment_status: 'unpaid', livemode: false,
        amount_total: 15000, currency: 'php', client_reference_id: parameters.client_reference_id, metadata: parameters.metadata,
        expires_at: parameters.expires_at, url: 'https://checkout.stripe.com/c/pay/cs_test_payment_fixture' };
      return session;
    },
  } } };
  const app = createStarterApp({ database: filename, clock, ticketing: { stripe: { secretKey: 'sk_test_fixture', webhookSecret }, stripeClient } });
  const base = await serve(t, app.handler());
  t.after(async () => { app.close(); await cleanup(); });
  const buyer = client(base, cookie), eventPath = `/tickets/events/${event.id}`;
  await buyer.form(eventPath);
  const order = (await buyer.post(`${eventPath}/reserve`, { quantity: '1' })).headers.get('location');
  await buyer.form(order);
  assert.equal((await buyer.post(`${order}/confirm`, { amount: '1' })).status, 303);
  const pending = await buyer.form(order);
  assert.equal(called, 1);
  assert.match(pending, /https:\/\/checkout\.stripe\.com\/c\/pay\//);
  assert.ok(!passLink.test(pending));
  const webhook = (amount, valid = true) => {
    const body = JSON.stringify({ type: 'checkout.session.completed', livemode: false, data: { object: { ...session,
      status: 'complete', payment_status: 'paid', amount_total: amount } } });
    const signature = Stripe.webhooks.generateTestHeaderString({ payload: body, secret: webhookSecret });
    return fetch(base + '/tickets/stripe/webhook', { method: 'POST', headers: { 'content-type': 'application/json', 'stripe-signature': valid ? signature : 'invalid' }, body });
  };
  assert.equal((await webhook(15000, false)).status, 400);
  assert.equal((await webhook(1)).status, 409);
  assert.ok(!passLink.test(await buyer.form(order)));
  assert.equal((await webhook(15000)).status, 200);
  assert.ok(passLink.test(await buyer.form(order)));
});
