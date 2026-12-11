import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { HttpError } from '../../../packages/wire-node/src/index.mjs';
import { readBody, send } from '../../../packages/wire-node/src/protocol.mjs';
import { redirect } from '../../../app/Http/Middleware/WebSecurity.mjs';
import { googleWallet, phoneScannerUrl, ticketBarcode } from '../integrations/Passes.mjs';
import { renderTicketPdf } from '../integrations/TicketPdf.mjs';
import { paths } from '../routes/TicketingPaths.mjs';
import { createGateMonitorStream } from '../services/GateMonitorStream.mjs';
import * as view from '../views/TicketingViews.mjs';

const require = createRequire(import.meta.url);
const assets = new Map([
  ['ticketing.css', [new URL('../assets/ticketing.css', import.meta.url), 'text/css; charset=utf-8']],
  ['ticketing.mjs', [new URL('../assets/ticketing.mjs', import.meta.url), 'text/javascript; charset=utf-8']],
  ['zxing.js', [join(dirname(require.resolve('@zxing/library/package.json')), 'umd', 'index.min.js'), 'text/javascript; charset=utf-8']],
]);
const actor = ctx => ctx.user.id;
const store = ctx => ctx.auth.ticketing;
const json = ctx => (ctx.req.headers.accept ?? '').includes('application/json');

export function ticketingController({ web, rate, payments, ticketing = {}, clock, auth, moduleRegistry, sharedRuntime, report }) {
  const wallet = googleWallet(ticketing.wallet, clock);
  const live = createGateMonitorStream({ auth, moduleRegistry, sharedRuntime, report });
  const files = new Map();
  const read = ctx => web.readForm(ctx.req, ctx.session);
  const form = (back, run) => async (ctx, params) => {
    try { return await run(ctx, await read(ctx), params); }
    catch (error) {
      if (error instanceof HttpError && !json(ctx)) return view.problem(ctx, error, typeof back === 'function' ? back(params) : back);
      throw error;
    }
  };
  const eventPath = ({ eventId }) => paths.event(eventId);
  const orderPath = ({ orderId }) => paths.order(orderId);
  const scanPath = ({ eventId, gateId }) => `${paths.gate(eventId, gateId)}/scanner`;
  const staffPath = ({ eventId, gateId }) => `${paths.adminGate(eventId, gateId)}/staff`;
  return {
    catalog: ctx => view.catalog(ctx, store(ctx).events()),
    event: (ctx, { eventId }) => view.eventDetail(ctx, store(ctx).event(eventId)),
    reserve: form(eventPath, (ctx, fields, { eventId }) => {
      rate.consume(ctx.req, ctx.res, [[`ticket-hold:${actor(ctx)}`, 60]]);
      const order = store(ctx).reserve(actor(ctx), eventId, fields);
      return redirect(ctx.res, paths.order(order.id));
    }),
    orders: ctx => view.orderList(ctx, store(ctx).orders(actor(ctx))),
    order: (ctx, { orderId }) => view.orderDetail(ctx, store(ctx).order(actor(ctx), orderId), Boolean(payments)),
    confirm: form(orderPath, async (ctx, _fields, { orderId }) => {
      rate.consume(ctx.req, ctx.res, [[`ticket-confirm:${actor(ctx)}`, 60]]);
      const data = store(ctx), order = data.order(actor(ctx), orderId);
      if (order.state !== 'paid') {
        if (order.amount === 0) data.claimFree(actor(ctx), order.id);
        else if (payments) await payments.start(data, actor(ctx), order.id, ctx.origin);
        else throw new HttpError(503, 'Online checkout is not configured. Contact the event organizer.');
      }
      return redirect(ctx.res, paths.order(order.id));
    }),
    cancel: form(orderPath, (ctx, _fields, { orderId }) => {
      store(ctx).cancel(actor(ctx), orderId);
      return redirect(ctx.res, paths.order(orderId));
    }),
    ticket(ctx, { orderId, ticketId }) {
      const ticket = store(ctx).ticket(actor(ctx), ticketId, orderId);
      return view.pass(ctx, ticket, ticket.admittedAt == null ? wallet?.(ticket, ctx.origin) : null);
    },
    async ticketPdf(ctx, { orderId, ticketId }) {
      const ticket = store(ctx).ticket(actor(ctx), ticketId, orderId);
      let pdf = '';
      if (ctx.req.method !== 'HEAD') {
        rate.consume(ctx.req, ctx.res, [[`ticket-pdf:${actor(ctx)}`, 80]]);
        pdf = await renderTicketPdf(ticket, ctx.config.name);
      }
      ctx.res.setHeader('Content-Disposition', `attachment; filename="event-ticket-${ticket.id}.pdf"`);
      return send(ctx.res, 200, pdf, 'application/pdf');
    },
    async barcode(ctx, { orderId, ticketId, format }) {
      const ticket = store(ctx).ticket(actor(ctx), ticketId, orderId);
      return send(ctx.res, 200, await ticketBarcode(format, ticket.code), 'image/png');
    },
    manage: ctx => view.manage(ctx, store(ctx).manage(actor(ctx)), Boolean(payments), Boolean(wallet)),
    createEvent: form(paths.admin, (ctx, fields) => {
      store(ctx).createEvent(actor(ctx), fields);
      return redirect(ctx.res, paths.admin);
    }),
    setEventEnd: form(paths.admin, (ctx, fields, { eventId }) => {
      store(ctx).setEventEnd(actor(ctx), eventId, fields.endsAt);
      return redirect(ctx.res, paths.admin);
    }),
    createGate: form(paths.admin, (ctx, fields, { eventId }) => {
      store(ctx).createGate(actor(ctx), eventId, fields.label);
      return redirect(ctx.res, paths.admin);
    }),
    staff(ctx, { eventId, gateId }) {
      const data = store(ctx), user = actor(ctx);
      return view.gateStaff(ctx, data.monitorGate(user, gateId, eventId), data.gateStaff(user, gateId, eventId));
    },
    setStaff: form(staffPath, (ctx, fields, params) => {
      const { eventId, gateId } = params;
      store(ctx).setGateStaff(actor(ctx), gateId, fields.email, { grant: true, revoke: false }[fields.action], eventId);
      live.changed(gateId);
      return redirect(ctx.res, staffPath(params));
    }),
    gates: ctx => view.gateList(ctx, store(ctx).gateList(actor(ctx))),
    scanner(ctx, { eventId, gateId }) {
      const feed = store(ctx).gateFeed(actor(ctx), gateId, eventId);
      ctx.res.setHeader('Permissions-Policy', 'camera=(self), microphone=(), geolocation=()');
      return view.scanner(ctx, feed);
    },
    scan: form(scanPath, (ctx, fields, params) => {
      const { eventId, gateId } = params;
      rate.consume(ctx.req, ctx.res, [[`ticket-scan:${actor(ctx)}`, 1800]]);
      const result = store(ctx).scan(actor(ctx), gateId, fields.code, eventId);
      live.changed(gateId);
      if (json(ctx)) return send(ctx.res, 200, result);
      return redirect(ctx.res, scanPath(params));
    }),
    display(ctx, { eventId, gateId }) {
      const feed = store(ctx).gateMonitor(actor(ctx), gateId, eventId);
      const socket = new URL(ctx.origin);
      socket.protocol = socket.protocol === 'https:' ? 'wss:' : 'ws:';
      ctx.res.setHeader('Content-Security-Policy', `${ctx.res.getHeader('Content-Security-Policy')}; connect-src 'self' ${socket.origin}`);
      return view.display(ctx, feed, phoneScannerUrl(ctx.origin, eventId, gateId));
    },
    liveHttp(ctx, { eventId, gateId }) {
      store(ctx).monitorGate(actor(ctx), gateId, eventId);
      ctx.res.setHeader('Upgrade', 'websocket');
      return send(ctx.res, 426, 'A WebSocket connection is required.', 'text/plain; charset=utf-8');
    },
    upgrade: live.upgrade,
    closeSockets: live.close,
    async phoneQr(ctx, { eventId, gateId }) {
      store(ctx).monitorGate(actor(ctx), gateId, eventId);
      const url = phoneScannerUrl(ctx.origin, eventId, gateId);
      if (!url) throw new HttpError(409, 'Open the monitor on the site’s HTTPS address to connect a phone.');
      // Use a compact raster for the longer URL shown on the monitor, not the print scale.
      return send(ctx.res, 200, await ticketBarcode('qr', url, { scale: 1 }), 'image/png');
    },
    feed: (ctx, { eventId, gateId }) => send(ctx.res, 200, store(ctx).gateFeed(actor(ctx), gateId, eventId)),
    async webhook(ctx) {
      if (!payments) throw new HttpError(404, 'Stripe checkout is not configured.');
      const event = payments.event(await readBody(ctx.req, 256 * 1024), ctx.req.headers['stripe-signature']);
      if (event) store(ctx).applyCheckout(event);
      return send(ctx.res, 200, { received: true });
    },
    async asset(ctx, { file: name }) {
      const asset = assets.get(name);
      if (!asset) throw new HttpError(404, 'Asset not found.');
      if (!files.has(name)) files.set(name, readFile(asset[0]).catch(error => { files.delete(name); throw error; }));
      return send(ctx.res, 200, await files.get(name), asset[1]);
    },
  };
}
