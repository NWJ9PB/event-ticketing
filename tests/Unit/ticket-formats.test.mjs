import assert from 'node:assert/strict';
import { generateKeyPairSync, verify } from 'node:crypto';
import test from 'node:test';
import sharp from 'sharp';
import ZXing from '@zxing/library';
import Stripe from 'stripe';

const code = 'ET1-abcdefghijklmnopqrstuv';

test('the phone scanner link refuses IPv4 and IPv6 loopback addresses', async () => {
  const { phoneScannerUrl } = await import('../../integrations/Passes.mjs');
  const eventId = 'ec003967-a0f3-4bd2-8b4a-4f2fc656bdb1', gateId = '8e2f5e79-cebb-4b0e-952e-2cc08595ac2e';
  for (const origin of ['https://127.0.0.1', 'https://[::1]', 'https://[::ffff:127.0.0.8]']) {
    assert.equal(phoneScannerUrl(origin, eventId, gateId), null, origin);
  }
  assert.equal(phoneScannerUrl('https://tickets.example.test', eventId, gateId),
    `https://tickets.example.test/tickets/events/${eventId}/gates/${gateId}/scanner`);
});

test('a full UUID phone scanner URL decodes from a small QR image', async () => {
  const { phoneScannerUrl, ticketBarcode } = await import('../../integrations/Passes.mjs');
  const origin = 'https://tickets.example.test';
  const url = phoneScannerUrl(origin, 'e7f6c011-776e-4db7-ad33-0b54174fd76f', '7902699b-e42c-4a8e-a6fb-bb4501726517');
  const image = await ticketBarcode('qr', url, { scale: 1 });
  const { data, info } = await sharp(image).greyscale().raw().toBuffer({ resolveWithObject: true });
  const source = new ZXing.RGBLuminanceSource(new Uint8ClampedArray(data), info.width, info.height);
  assert.equal(new ZXing.QRCodeReader().decode(new ZXing.BinaryBitmap(new ZXing.HybridBinarizer(source))).getText(), url);
});

test('QR, PDF417 and Code 128 images decode to the same opaque admission code', async () => {
  const { ticketBarcode } = await import('../../integrations/Passes.mjs');
  for (const [kind, format] of [['qr', ZXing.BarcodeFormat.QR_CODE], ['pdf417', ZXing.BarcodeFormat.PDF_417], ['code128', ZXing.BarcodeFormat.CODE_128]]) {
    const image = await ticketBarcode(kind, code);
    const { data, info } = await sharp(image).flatten({ background: '#fff' }).greyscale().raw().toBuffer({ resolveWithObject: true });
    const source = new ZXing.RGBLuminanceSource(new Uint8ClampedArray(data), info.width, info.height);
    const reader = new ZXing.MultiFormatReader();
    const result = reader.decode(new ZXing.BinaryBitmap(new ZXing.HybridBinarizer(source)), new Map([[ZXing.DecodeHintType.POSSIBLE_FORMATS, [format]]]));
    assert.equal(result.getText(), code, kind);
    assert.equal(result.getBarcodeFormat(), format, kind);
  }
});

test('Wallet signs an issuer-scoped event ticket with the same QR admission code', async () => {
  const { googleWallet } = await import('../../integrations/Passes.mjs');
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const email = 'issuer@example.test';
  const signer = googleWallet({ issuer: '123456', email, privateKey: privateKey.export({ type: 'pkcs8', format: 'pem' }) });
  const ticket = { id: 'ticket-1', code, seat: 'AA12', name: 'Test Buyer', walletClass: '123456.opening' };
  const address = new URL(signer(ticket, 'https://tickets.example.test'));
  assert.equal(address.origin, 'https://pay.google.com');
  const [header, payload, signature] = address.pathname.split('/').at(-1).split('.');
  assert.ok(verify('RSA-SHA256', Buffer.from(`${header}.${payload}`), publicKey, Buffer.from(signature, 'base64url')));
  const claims = JSON.parse(Buffer.from(payload, 'base64url'));
  assert.equal(claims.typ, 'savetowallet');
  assert.equal(claims.iss, email);
  assert.deepEqual(claims.origins, ['tickets.example.test']);
  const [pass] = claims.payload.eventTicketObjects;
  assert.equal(pass.classId, ticket.walletClass);
  assert.equal(pass.seatInfo.seat.defaultValue.value, '12');
  assert.deepEqual(pass.barcode, { type: 'QR_CODE', value: code });
  assert.equal(signer({ ...ticket, walletClass: '999.wrong-issuer' }, 'https://tickets.example.test'), null);
});

test('Stripe verifies the original request bytes and ignores unrelated events', async () => {
  const { stripeCheckout } = await import('../../integrations/StripeCheckout.mjs');
  const webhookSecret = 'whsec_unit_test_only';
  const payment = stripeCheckout({ secretKey: 'sk_test_fixture', webhookSecret });
  const raw = JSON.stringify({ type: 'checkout.session.completed', livemode: false, data: { object: { id: 'cs_test_fixture', status: 'complete', livemode: false } } });
  const header = Stripe.webhooks.generateTestHeaderString({ payload: raw, secret: webhookSecret });
  assert.equal(payment.event(Buffer.from(raw), header).id, 'cs_test_fixture');
  assert.throws(() => payment.event(Buffer.from(raw + ' '), header), { status: 400 });
  const ignored = JSON.stringify({ type: 'customer.created', livemode: false, data: { object: {} } });
  assert.equal(payment.event(Buffer.from(ignored), Stripe.webhooks.generateTestHeaderString({ payload: ignored, secret: webhookSecret })), null);
});

test('a valid Stripe signature does not authorize foreign account contexts or modes', async () => {
  const { stripeCheckout } = await import('../../integrations/StripeCheckout.mjs');
  const webhookSecret = 'whsec_context_fixture';
  const payment = stripeCheckout({ secretKey: ['sk', 'test', 'fixture'].join('_'), webhookSecret });
  const session = { id: 'cs_test_fixture', livemode: false };
  for (const event of [
    { account: 'acct_fixture' }, { context: 'acct_fixture' }, { livemode: true },
    { data: { object: { ...session, livemode: true } } }, { data: { object: { ...session, id: 'cs_live_fixture' } } },
  ]) {
    const payload = JSON.stringify({ type: 'checkout.session.completed', livemode: false, data: { object: session }, ...event });
    const signature = Stripe.webhooks.generateTestHeaderString({ payload, secret: webhookSecret });
    assert.throws(() => payment.event(Buffer.from(payload), signature), { status: 400 });
  }
});
