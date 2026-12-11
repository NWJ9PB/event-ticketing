import assert from 'node:assert/strict';
import test from 'node:test';
import sharp from 'sharp';
import ZXing from '@zxing/library';
import { openAccounts } from '../../../../app/Models/AccountStore.mjs';
import { createStarterApp } from '../../../../bootstrap/app.mjs';
import { launch } from '../../../../tests/Support/browser.mjs';
import { freshDatabase } from '../../../../tests/Support/fresh-database.mjs';
import { serve } from '../../../../tests/Support/http.mjs';
import { ticketBarcode } from '../../integrations/Passes.mjs';

const time = Date.parse('2035-09-01T10:00:00Z');
const clock = () => time;
const mobile = { isMobile: true, hasTouch: true, viewport: { width: 390, height: 844 } };

async function gateFixture(t, { admit = false, origin } = {}) {
  const { filename, cleanup } = await freshDatabase();
  const accounts = openAccounts({ filename, now: clock });
  const addUser = (name, email, admin = false) => {
    const user = accounts.register({ name, email, hash: 'test-only' });
    accounts.verifyEmail(accounts.issueToken(user.id, 'verify'), user.id);
    if (admin) accounts.grantAdmin(user.id, email);
    return { ...user, session: accounts.startSession(user.id).token };
  };
  const admin = addUser('Organizer', 'organizer@example.test', true);
  const buyer = addUser('Taylor Tester', 'buyer@example.test');
  const operator = addUser('Mobile operator', 'operator@example.test');
  const monitor = addUser('Desktop monitor', 'monitor@example.test');
  const event = accounts.ticketing.createEvent(admin.id, { title: 'Opening Night', venue: 'Test Hall', startsAt: '2035-09-01T20:00',
    mode: 'numbered', capacity: '2', seatsPerRow: '2', price: '0', currency: 'PHP' });
  const reservation = accounts.ticketing.reserve(buyer.id, event.id, { seats: 'A1' });
  accounts.ticketing.claimFree(buyer.id, reservation.id);
  const [{ id: ticketId }] = accounts.ticketing.order(buyer.id, reservation.id).tickets;
  const { code } = accounts.ticketing.ticket(buyer.id, ticketId);
  const [{ gates: [{ id: gate }] }] = accounts.ticketing.manage(admin.id);
  for (const user of [operator, monitor]) accounts.ticketing.setGateStaff(admin.id, gate, user.email, true);
  if (admit) accounts.ticketing.scan(operator.id, gate, code);
  accounts.close();
  const app = createStarterApp({ database: filename, clock, origin, preview: !origin });
  t.after(app.closeSockets);
  const sockets = new Set();
  let accepting = true;
  const base = await serve(t, app.handler(), server => server.on('upgrade', (req, socket, head) => {
    if (!accepting) { socket.destroy(); return; }
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
    app.upgrade(req, socket, head);
  }));
  t.after(async () => { app.close(); await cleanup(); });
  const browser = await launch();
  t.after(() => browser.close());
  async function pageFor(user, options) {
    const context = await browser.newContext(options);
    if (origin) {
      // Render the canonical HTTPS page using the loopback fixture's real responses.
      await context.route(`${origin}/**`, async route => {
        const { pathname, search } = new URL(route.request().url());
        const response = await fetch(`${base}${pathname}${search}`, { redirect: 'manual', headers: { cookie: `__Host-wire_auth=${user.session}` } });
        await route.fulfill({ status: response.status, headers: Object.fromEntries(response.headers), body: Buffer.from(await response.arrayBuffer()) });
      });
      await context.routeWebSocket(`${origin.replace('https:', 'wss:')}/**`, socket => socket.close());
    } else await context.addCookies([{ name: 'wire_auth', value: user.session, url: base }]);
    return context.newPage();
  }
  return { base, gateUrl: `${origin ?? base}/tickets/events/${event.id}/gates/${gate}`,
    passUrl: `${base}/tickets/orders/${reservation.id}/passes/${ticketId}`, event, ticketId, code, admin, buyer, operator, monitor, pageFor,
    disconnectMonitors() { accepting = false; for (const socket of sockets) socket.destroy(); },
    reconnectMonitors() { accepting = true; },
  };
}

async function installCamera(scanner, code, formats = ['qr']) {
  // Actual barcode pixels in a real MediaStream; no device hardware or network camera involved.
  const images = await Promise.all(formats.map(async format => {
    const { data, info } = await sharp(await ticketBarcode(format, code)).resize({ width: 840, height: 520, fit: 'inside',
      withoutEnlargement: true, kernel: 'nearest' }).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
    return { format, pixels: [...data], width: info.width, height: info.height };
  }));
  await scanner.addInitScript(images => {
    window.testCameraTicketVisible = true;
    window.testCameraFormat = images[0].format;
    Object.defineProperty(navigator.mediaDevices, 'getUserMedia', { configurable: true, value: async () => {
      const canvas = document.createElement('canvas'); canvas.width = 960; canvas.height = 640;
      const ctx = canvas.getContext('2d');
      const frames = new Map(images.map(({ format, pixels, width, height }) => [format, new ImageData(new Uint8ClampedArray(pixels), width, height)]));
      const draw = () => {
        ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, canvas.width, canvas.height);
        if (window.testCameraTicketVisible) {
          const frame = frames.get(window.testCameraFormat);
          ctx.putImageData(frame, (canvas.width - frame.width) / 2, (canvas.height - frame.height) / 2);
        }
      };
      draw();
      const stream = canvas.captureStream(15);
      const refresh = () => {
        if (stream.getVideoTracks()[0].readyState !== 'live') return;
        if (!window.testCameraFrozen) draw();
        requestAnimationFrame(refresh);
      };
      requestAnimationFrame(refresh);
      return stream;
    } });
  }, images);
}

async function showCameraTicket(scanner, visible, seconds = 0) {
  const start = await scanner.evaluate(visible => {
    window.testCameraTicketVisible = visible;
    return document.querySelector('[data-camera-video]').currentTime;
  }, visible);
  if (seconds) await scanner.waitForFunction(({ start, seconds }) =>
    document.querySelector('[data-camera-video]').currentTime >= start + seconds, { start, seconds }, { timeout: 8000 });
}

test('a mobile browser decodes a camera QR and a separate browser displays the admission', async t => {
  const { base, gateUrl, event, code, buyer, operator, monitor, pageFor } = await gateFixture(t);
  const scanner = await pageFor(operator, mobile);
  const display = await pageFor(monitor, { viewport: { width: 1280, height: 800 } });
  const booking = await pageFor(buyer, { viewport: { width: 1100, height: 760 } });
  const errors = [];
  const liveSockets = [], monitorRefreshes = [];
  display.on('websocket', socket => liveSockets.push(new URL(socket.url()).pathname));
  display.on('request', request => { if (request.url() === `${gateUrl}/feed`) monitorRefreshes.push(request); });
  for (const page of [display, scanner, booking]) page.on('pageerror', error => errors.push(error.message));
  scanner.on('response', response => { if (response.status() >= 400) errors.push(`${new URL(response.url()).pathname}: ${response.status()}`); });
  await installCamera(scanner, code);
  await booking.goto(`${base}/tickets/events/${event.id}`);
  assert.equal(await booking.getByRole('button', { name: 'A1, unavailable' }).isDisabled(), true);
  await booking.getByRole('button', { name: 'A2', exact: true }).click();
  assert.equal(await booking.getByLabel('Seat numbers').inputValue(), 'A2');
  await booking.getByRole('button', { name: 'Reserve tickets' }).click();
  await booking.getByRole('button', { name: 'Confirm free tickets' }).click();
  await booking.getByRole('link', { name: 'Open ticket' }).click();
  await booking.getByRole('img', { name: 'PDF417 for this ticket' }).waitFor();
  assert.equal(await booking.locator('.ticket-codes img').count(), 3);
  await display.goto(`${gateUrl}/display`);
  assert.equal(await display.locator('[data-scan-outcome]').textContent(), 'Waiting for a scan');
  await display.getByText('Live', { exact: true }).waitFor({ timeout: 8000 });
  assert.equal(monitorRefreshes.length, 0, 'the monitor does not request the HTTP feed');
  assert.deepEqual(liveSockets, [new URL(`${gateUrl}/live`).pathname]);
  const response = await scanner.goto(`${gateUrl}/scanner`);
  assert.match(response.headers()['permissions-policy'], /camera=\(self\)/);
  assert.equal((await scanner.request.get(`${base}/tickets/assets/ticketing.mjs`)).status(), 200, 'scanner script is served by the module');
  await scanner.getByRole('button', { name: 'Start camera' }).click();
  try { await scanner.getByText('Admitted', { exact: true }).first().waitFor({ timeout: 8000 }); }
  catch (error) {
    const state = await scanner.evaluate(() => {
      const video = document.querySelector('[data-camera-video]');
      return { status: document.querySelector('[data-camera-status]').textContent, result: document.querySelector('[data-scan-detail]').textContent,
        decoder: typeof globalThis.ZXing?.MultiFormatReader, ready: video.readyState, playing: !video.paused, width: video.videoWidth, height: video.videoHeight };
    });
    assert.fail(`${error.message}\nCamera diagnostics: ${JSON.stringify({ ...state, errors })}`);
  }
  await display.getByText('Taylor Tester', { exact: true }).waitFor({ timeout: 8000 });
  assert.equal(await display.locator('[data-admitted-count]').textContent(), '1');
  assert.match(await display.locator('[data-scan-detail]').textContent(), /Seat A1/);
  await scanner.getByRole('button', { name: 'Stop camera' }).click();
  await scanner.getByLabel('Ticket code').fill(code);
  await scanner.getByRole('button', { name: 'Check in' }).click();
  await scanner.getByText('Already admitted', { exact: true }).first().waitFor({ timeout: 8000 });
  await display.getByText('Already admitted', { exact: true }).waitFor({ timeout: 8000 });
  assert.equal(await display.locator('[data-admitted-count]').textContent(), '1');
  for (const [index, format] of ['pdf417', 'code128'].entries()) {
    await scanner.getByLabel('Scan a saved ticket image').setInputFiles({ name: `${format}.png`, mimeType: 'image/png', buffer: await ticketBarcode(format, code) });
    await scanner.locator('[data-gate-rows] tr').nth(index + 2).waitFor({ timeout: 8000 });
  }
  assert.equal(monitorRefreshes.length, 0, 'remote scans are pushed without an HTTP refresh');
  assert.deepEqual(errors, []);
});

test('the phone reader can select PDF417 and Code 128 and report both scans to the desktop monitor', async t => {
  const { gateUrl, code, operator, monitor, pageFor } = await gateFixture(t);
  const phone = await pageFor(operator, mobile), display = await pageFor(monitor);
  let attempts = 0;
  phone.on('request', request => { if (request.method() === 'POST' && request.url() === `${gateUrl}/scan`) attempts++; });
  await installCamera(phone, code, ['pdf417', 'code128']);
  await display.goto(`${gateUrl}/display`);
  await phone.goto(`${gateUrl}/scanner`);
  const format = phone.getByLabel('Barcode format');
  assert.equal(await format.count(), 1, 'the operator can choose a supported barcode format');
  assert.equal(await format.inputValue(), 'auto');
  await format.selectOption('qr');
  await phone.getByRole('button', { name: 'Start camera' }).click();
  await showCameraTicket(phone, true, 0.7);
  assert.equal(attempts, 0, 'QR-only mode ignores a PDF417 frame');
  await format.selectOption('pdf417');
  await display.getByText('Admitted', { exact: true }).waitFor({ timeout: 10000 });
  assert.equal(await display.locator('[data-scan-name]').textContent(), 'Taylor Tester');

  await format.selectOption('qr');
  await showCameraTicket(phone, true, 1.8);
  await format.selectOption('pdf417');
  await showCameraTicket(phone, true, 1.2);
  assert.equal(attempts, 1, 'changing the filter does not rearm a continuously presented ticket');
  assert.equal(await display.locator('[data-scan-outcome]').textContent(), 'Admitted');

  await showCameraTicket(phone, false, 1.8);
  await phone.evaluate(() => { window.testCameraFormat = 'code128'; });
  await format.selectOption('code128');
  await showCameraTicket(phone, true);
  await display.getByText('Already admitted', { exact: true }).waitFor({ timeout: 10000 });
  assert.equal(attempts, 2);
  assert.equal(await display.locator('[data-admitted-count]').textContent(), '1');
});

test('the rendered phone-scanner QR remains decodable at 1x display scale', async t => {
  const { gateUrl, monitor, pageFor } = await gateFixture(t, { origin: 'https://tickets.example.test' });
  const display = await pageFor(monitor, { deviceScaleFactor: 1, viewport: { width: 1280, height: 800 } });
  assert.equal((await display.goto(`${gateUrl}/display`)).status(), 200);
  await display.getByText('Connect phone scanner', { exact: true }).click();
  const qr = display.getByRole('img', { name: 'QR link to the scanner for Main Gate' });
  const { natural, rendered } = await qr.evaluate(async image => {
    await image.decode();
    return { natural: [image.naturalWidth, image.naturalHeight], rendered: [image.clientWidth, image.clientHeight] };
  });
  assert.deepEqual(rendered, natural, 'the browser must not resample the QR module grid');
  const { data, info } = await sharp(await qr.screenshot()).greyscale().raw().toBuffer({ resolveWithObject: true });
  const source = new ZXing.RGBLuminanceSource(new Uint8ClampedArray(data), info.width, info.height);
  assert.equal(new ZXing.QRCodeReader().decode(new ZXing.BinaryBitmap(new ZXing.HybridBinarizer(source))).getText(), `${gateUrl}/scanner`);
});

test('ticket views fill the desktop work area and the live monitor fills the viewport', async t => {
  const { base, gateUrl, passUrl, ticketId, buyer, operator, pageFor } = await gateFixture(t);
  const size = { width: 1680, height: 940 };
  const work = await pageFor(operator, { viewport: size }), pass = await pageFor(buyer, { viewport: size });
  for (const [tab, url] of [[work, `${base}/tickets`], [work, `${gateUrl}/scanner`], [pass, passUrl]]) {
    await tab.goto(url);
    const widths = await tab.locator('.ticketing').evaluate(panel => {
      const parent = panel.parentElement, style = getComputedStyle(parent);
      return { actual: panel.getBoundingClientRect().width, available: parent.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight) };
    });
    assert.ok(Math.abs(widths.actual - widths.available) < 2, `work area at ${new URL(url).pathname}: ${JSON.stringify(widths)}`);
  }
  await work.goto(`${gateUrl}/display`);
  const display = await work.locator('[data-gate-display]').boundingBox(), result = await work.locator('[data-scan-result]').boundingBox();
  assert.equal(display.x, 0);
  assert.equal(display.width, size.width);
  assert.ok(display.height >= size.height);
  assert.ok(result.height >= size.height * 0.5, 'the result uses the available height');

  const phone = await pageFor(buyer, mobile);
  await phone.goto(passUrl);
  assert.equal(await phone.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  const [download] = await Promise.all([phone.waitForEvent('download'), phone.getByRole('link', { name: 'Download PDF' }).click()]);
  assert.equal(download.suggestedFilename(), `event-ticket-${ticketId}.pdf`);
  assert.equal(await download.failure(), null);
});

test('Event Tickets has a Settings-style sidebar that follows the current section and account access', async t => {
  const { base, gateUrl, passUrl, admin, buyer, operator, pageFor } = await gateFixture(t);
  const desktop = await pageFor(admin, { viewport: { width: 1440, height: 900 } });
  await desktop.goto(`${base}/tickets`);
  const nav = desktop.getByRole('navigation', { name: 'Ticket navigation' });
  assert.equal(await nav.count(), 1);
  assert.deepEqual(await nav.getByRole('link').allTextContents(), ['Events', 'Orders', 'Gate Operations', 'Manage Events']);
  assert.equal(await nav.getByRole('link', { name: 'Events', exact: true }).getAttribute('aria-current'), 'page');
  const sidebar = await nav.boundingBox(), heading = await desktop.getByRole('heading', { name: 'Event tickets', exact: true }).boundingBox();
  assert.ok(sidebar.x + sidebar.width <= heading.x, 'the secondary navigation is a left rail on desktop');
  for (const [name, path] of [['Orders', '/tickets/orders'], ['Gate Operations', '/tickets/gates'], ['Manage Events', '/admin/ticketing']]) {
    await nav.getByRole('link', { name, exact: true }).click();
    await desktop.waitForURL(`${base}${path}`);
    assert.equal(await nav.locator('[aria-current="page"]').textContent(), name);
  }

  const phone = await pageFor(buyer, mobile);
  await phone.goto(passUrl);
  const buyerNav = phone.getByRole('navigation', { name: 'Ticket navigation' });
  assert.deepEqual(await buyerNav.getByRole('link').allTextContents(), ['Events', 'Orders']);
  assert.equal(await buyerNav.locator('[aria-current="page"]').textContent(), 'Orders');
  assert.equal(await phone.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);

  const gate = await pageFor(operator);
  await gate.goto(`${base}/tickets/gates`);
  await gate.getByRole('link', { name: 'Scanner', exact: true }).click();
  await gate.waitForURL(`${gateUrl}/scanner`);
  const staffNav = gate.getByRole('navigation', { name: 'Ticket navigation' });
  assert.deepEqual(await staffNav.getByRole('link').allTextContents(), ['Events', 'Orders', 'Gate Operations']);
  assert.equal(await staffNav.locator('[aria-current="page"]').textContent(), 'Gate Operations');
  await gate.goto(`${gateUrl}/display`);
  assert.equal(await staffNav.count(), 0, 'the monitor stays full-screen');
});

async function exerciseCameraRearm(t, zeroPlaybackCounters = false) {
  const { gateUrl, code, operator, monitor, pageFor } = await gateFixture(t);
  const scanner = await pageFor(operator, mobile), display = await pageFor(monitor);
  let attempts = 0;
  scanner.on('request', outgoing => { if (outgoing.method() === 'POST' && outgoing.url() === `${gateUrl}/scan`) attempts++; });
  await scanner.addInitScript(zeroPlaybackCounters => {
    if (zeroPlaybackCounters) Object.defineProperty(HTMLVideoElement.prototype, 'getVideoPlaybackQuality', { configurable: true,
      value: () => ({ totalVideoFrames: 0, droppedVideoFrames: 0 }) });
    else Object.defineProperty(HTMLVideoElement.prototype, 'requestVideoFrameCallback', { configurable: true, value: undefined });
  }, zeroPlaybackCounters);
  await installCamera(scanner, code);
  await display.goto(`${gateUrl}/display`);
  await scanner.goto(`${gateUrl}/scanner`);
  const rows = scanner.locator('[data-gate-rows] tr');
  await scanner.getByRole('button', { name: 'Start camera' }).click();
  // Chromium may count off-screen camera frames as dropped rather than presented.
  await scanner.locator('[data-camera-video]').scrollIntoViewIfNeeded();
  await rows.first().getByText('Admitted', { exact: true }).waitFor({ timeout: 8000 });
  await display.getByText('Admitted', { exact: true }).waitFor({ timeout: 8000 });

  await showCameraTicket(scanner, true, 1.2);
  assert.equal(attempts, 1, 'a continuously visible ticket is submitted only once');
  await showCameraTicket(scanner, false, 0.4);
  await scanner.evaluate(async () => {
    window.testCameraFrozen = true;
    await new Promise(resolve => setTimeout(resolve, 1500));
    window.testCameraTicketVisible = true;
    window.testCameraFrozen = false;
  });
  await showCameraTicket(scanner, true, 1.2);
  assert.equal(attempts, 1, 'a brief loss followed by a frozen frame does not rearm the ticket');

  await showCameraTicket(scanner, false, 1.8);
  assert.equal(attempts, 1, 'empty frames do not submit a code');
  await showCameraTicket(scanner, true);
  await rows.first().getByText('Already admitted', { exact: true }).waitFor({ timeout: 5000 });
  await display.getByText('Already admitted', { exact: true }).waitFor({ timeout: 8000 });
  assert.equal(attempts, 2);
  assert.equal(await rows.count(), 2);
  assert.equal(await display.locator('[data-admitted-count]').textContent(), '1');
}

test('a camera rearms after sustained absence when only playback counters are available', t => exerciseCameraRearm(t));
test('a camera rearms with zero playback counters using actual frame delivery', t => exerciseCameraRearm(t, true));

test('a stalled recent-scans response neither blocks check-in nor overwrites newer rows', async t => {
  const { gateUrl, code, operator, pageFor } = await gateFixture(t);
  const scanner = await pageFor(operator);
  const firstFeed = Promise.withResolvers(), release = Promise.withResolvers();
  let feedRequests = 0;
  await scanner.route(`${gateUrl}/feed`, async route => {
    if (++feedRequests !== 1) return route.continue();
    const response = await route.fetch({ timeout: 5000 }).catch(firstFeed.reject);
    if (!response) return route.abort();
    firstFeed.resolve(response);
    await release.promise;
    await route.fulfill({ response });
  });
  try {
    await scanner.goto(`${gateUrl}/scanner`);
    const checkIn = scanner.getByRole('button', { name: 'Check in' });
    const input = scanner.getByLabel('Ticket code');
    const rows = scanner.locator('[data-gate-rows] tr');
    await input.fill(code);
    const [heldRequest, snapshot] = await Promise.all([
      scanner.waitForRequest(`${gateUrl}/feed`, { timeout: 5000 }), firstFeed.promise, checkIn.click(),
    ]);
    assert.equal((await snapshot.json()).scans[0].outcome, 'admitted');
    assert.equal(await checkIn.isEnabled(), true, 'check-in is enabled while the recent-scans response is held');

    await input.fill(code);
    await checkIn.click();
    await scanner.locator('[data-scan-result="duplicate"]').waitFor({ timeout: 5000 });
    await rows.first().getByText('Already admitted', { exact: true }).waitFor({ timeout: 5000 });

    const olderResponse = scanner.waitForResponse(response => response.request() === heldRequest, { timeout: 5000 });
    release.resolve();
    assert.equal(await (await olderResponse).finished(), null);
    await scanner.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    assert.equal(await rows.count(), 2, 'the older response cannot roll back the recent scans');
  } finally {
    release.resolve();
    await scanner.unrouteAll({ behavior: 'wait' });
  }
});

test('a disconnected monitor clears stale results and reconnects without polling', async t => {
  const { gateUrl, monitor, pageFor, disconnectMonitors, reconnectMonitors } = await gateFixture(t, { admit: true });
  const display = await pageFor(monitor);
  const status = display.locator('[data-display-status]'), live = status.filter({ hasText: /^Live$/ });
  const count = display.locator('[data-admitted-count]'), name = display.locator('[data-scan-name]');
  let refreshes = 0;
  display.on('request', request => { if (request.url() === `${gateUrl}/feed`) refreshes++; });
  await display.goto(`${gateUrl}/display`);
  await live.waitFor({ timeout: 6000 });
  assert.equal(await count.textContent(), '1');
  assert.equal(await name.textContent(), 'Taylor Tester');

  disconnectMonitors();
  await status.filter({ hasText: /^Disconnected/ }).waitFor({ timeout: 6000 });
  assert.equal(await count.textContent(), '—');
  assert.equal(await name.textContent(), '');
  reconnectMonitors();
  await live.waitFor({ timeout: 8000 });
  assert.equal(await count.textContent(), '1');
  assert.equal(await name.textContent(), 'Taylor Tester');
  assert.equal(refreshes, 0);
});
