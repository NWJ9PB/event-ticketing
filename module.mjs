import { publicShows } from './views/PublicShows.mjs';
import { paths } from './routes/TicketingPaths.mjs';
import { up as addTicketing } from './migrations/010_create_ticketing.mjs';
import { up as hardenCheckout } from './migrations/011_harden_ticketing_checkout.mjs';
import { up as addEventEndTimes } from './migrations/013_add_event_end_times.mjs';
import { up as useTicketingUuids } from './migrations/016_use_ticketing_uuids.mjs';
import { ticketingData } from './models/TicketingStore.mjs';
import { ticketingController } from './controllers/TicketingController.mjs';
import { stripeCheckout } from './integrations/StripeCheckout.mjs';

function route(path, access, action, method = 'GET', upgrade) {
  const keys = path.split('/').flatMap((segment, i) => segment.startsWith(':') ? [[segment.slice(1), i]] : []);
  const params = ctx => {
    const segments = ctx.url.pathname.split('/');
    return Object.fromEntries(keys.map(([name, i]) => [name, segments[i]]));
  };
  return { path, access, methods: [method], handle: (ctx, { ticketing }) => ticketing[action](ctx, params(ctx)),
    ...(upgrade ? { upgrade: (ctx, socket, head, { ticketing }) => ticketing[upgrade](ctx, socket, head, params(ctx)) } : {}) };
}

const event = paths.event(':eventId'), order = paths.order(':orderId');
const pass = paths.pass(':orderId', ':ticketId'), gate = paths.gate(':eventId', ':gateId');
const adminEvent = paths.adminEvent(':eventId'), staff = `${paths.adminGate(':eventId', ':gateId')}/staff`;

export const eventTicketing = {
  id: 'event-ticketing', title: 'Event Ticketing', area: 'workspace', dependsOn: ['authentication', 'public-site'],
  publicHome: publicShows,
  description: 'Event sales, numbered seat reservations, wallet passes and gate check-in.',
  navigation: [{ path: paths.catalog, label: 'Event tickets', icon: 'activity', match: 'prefix' }],
  native: [
    route(paths.catalog, 'public', 'catalog'),
    route(event, 'public', 'event'),
    route(`${event}/reserve`, 'verified', 'reserve', 'POST'),
    route(paths.orders, 'verified', 'orders'),
    route(order, 'verified', 'order'),
    route(`${order}/confirm`, 'verified', 'confirm', 'POST'),
    route(`${order}/cancel`, 'verified', 'cancel', 'POST'),
    route(pass, 'verified', 'ticket'),
    route(`${pass}/pdf`, 'verified', 'ticketPdf'),
    route(`${pass}/barcodes/:format`, 'verified', 'barcode'),
    route(paths.admin, 'admin', 'manage'),
    route(paths.adminEvents, 'admin', 'createEvent', 'POST'),
    route(`${adminEvent}/end`, 'admin', 'setEventEnd', 'POST'),
    route(`${adminEvent}/gates`, 'admin', 'createGate', 'POST'),
    route(staff, 'admin', 'staff'),
    route(staff, 'admin', 'setStaff', 'POST'),
    route(paths.gates, 'verified', 'gates'),
    route(`${gate}/scanner`, 'verified', 'scanner'),
    route(`${gate}/scan`, 'verified', 'scan', 'POST'),
    route(`${gate}/display`, 'verified', 'display'),
    route(`${gate}/live`, 'verified', 'liveHttp', 'GET', 'upgrade'),
    route(`${gate}/phone-qr`, 'verified', 'phoneQr'),
    route(`${gate}/feed`, 'verified', 'feed'),
    route(paths.webhook, 'public', 'webhook', 'POST'),
    route(paths.asset(':file'), 'public', 'asset'),
  ],
};

export function ticketingConfiguration(env) {
  return {
    stripe: { secretKey: env.TICKETING_STRIPE_SECRET_KEY, webhookSecret: env.TICKETING_STRIPE_WEBHOOK_SECRET },
    wallet: { issuer: env.TICKETING_WALLET_ISSUER_ID, email: env.TICKETING_WALLET_SERVICE_ACCOUNT_EMAIL, privateKey: env.TICKETING_WALLET_PRIVATE_KEY },
  };
}

export default {
  id: 'event-ticketing', title: 'Event Ticketing', features: [eventTicketing],
  migrations: { 10: addTicketing, 11: hardenCheckout, 13: addEventEndTimes, 16: useTicketingUuids },
  models: { ticketing: ({ db, now, transaction }) => ticketingData(db, now, transaction) },
  accountServices: { ticketing: ({ store }) => store.ticketing },
  configuration: { ticketing: ticketingConfiguration },
  integrations: { payments({ ticketing, production }) {
    const payments = stripeCheckout(ticketing?.stripe, ticketing?.stripeClient);
    if (production && payments?.mode === 'test') throw new Error('Production requires live Stripe credentials when checkout is configured');
    return payments;
  } },
  runtime(input) {
    const { settings, integrations: { payments }, auth } = input;
    const mode = payments?.mode ?? (settings.production ? 'live' : null);
    if (mode) auth.ticketing.bindStripeMode(mode, { initialize: !settings.linkedWorker });
    const ticketing = ticketingController({ ...input, payments, ticketing: settings.ticketing });
    return { services: { ticketing }, closeSockets: ticketing.closeSockets };
  },
  workerIdentity({ ticketing } = {}) {
    const { stripe, wallet } = ticketing ?? {};
    return [stripe?.secretKey ?? '', stripe?.webhookSecret ?? '', wallet?.issuer ?? '', wallet?.email ?? '', wallet?.privateKey?.replaceAll('\\n', '\n') ?? ''];
  },
};
