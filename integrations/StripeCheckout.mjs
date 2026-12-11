import Stripe from 'stripe';
import { HttpError } from '../../../packages/wire-node/src/index.mjs';
import { paths } from '../routes/TicketingPaths.mjs';

const { StripeAuthenticationError, StripeInvalidRequestError, StripePermissionError } = Stripe.errors;

function definitiveRejection(error) {
  if (error?.headers?.['stripe-should-retry'] === 'true' || error?.rawType === 'idempotency_error' || error?.rawType === 'api_error' ||
      /^idempotency_/.test(error?.code ?? '') || error?.code === 'lock_timeout') return false;
  return (error instanceof StripeInvalidRequestError && error.rawType === 'invalid_request_error' && [400, 404].includes(error.statusCode)) ||
    (error instanceof StripeAuthenticationError && error.statusCode === 401) || (error instanceof StripePermissionError && error.statusCode === 403);
}

function checkoutTransport() {
  const transport = Stripe.createNodeHttpClient();
  return {
    getClientName: () => transport.getClientName(),
    async makeRequest(host, port, path, method, ...args) {
      try { return await transport.makeRequest(host, port, path, method, ...args); }
      catch (error) {
        // Stripe retries closed sockets even at maxNetworkRetries: 0. A POST may already have succeeded.
        if (method === 'POST' && Stripe.HttpClient.CONNECTION_CLOSED_ERROR_CODES.includes(error?.code)) throw new Error('Stripe connection closed', { cause: error });
        throw error;
      }
    },
  };
}

export function stripeCheckout({ secretKey, webhookSecret } = {}, client) {
  if (!secretKey && !webhookSecret) return null;
  const mode = /^[sr]k_(test|live)_\S+$/.exec(secretKey ?? '')?.[1];
  if (!mode || !/^whsec_\S+$/.test(webhookSecret ?? '')) {
    throw new Error('Configure both the Stripe secret key and the Stripe webhook signing secret.');
  }
  const live = mode === 'live';
  const stripe = client ?? new Stripe(secretKey, { timeout: 10_000, maxNetworkRetries: 1, httpClient: checkoutTransport() });

  function checkMode(session, status = 409) {
    if (session?.livemode !== live || typeof session.id !== 'string' || !session.id.startsWith(`cs_${mode}_`)) {
      throw new HttpError(status, 'The Stripe session uses a different payment mode.');
    }
  }
  return Object.freeze({
    mode,
    async start(store, actor, orderId, origin) {
      const site = new URL(origin);
      if (site.protocol !== 'https:' && (live || !['127.0.0.1', 'localhost', '[::1]'].includes(site.hostname))) {
        throw new HttpError(503, 'Configure an HTTPS PUBLIC_ORIGIN before accepting payments.');
      }
      const order = store.beginCheckout(actor, orderId);
      const returnUrl = new URL(paths.order(order.id), site).href;
      let session;
      try {
        session = await (order.checkoutSession ? stripe.checkout.sessions.retrieve(order.checkoutSession) : stripe.checkout.sessions.create({
          mode: 'payment', payment_method_types: ['card'], client_reference_id: order.id, metadata: { baseplateOrder: order.id },
          expires_at: order.checkoutUntil, success_url: returnUrl, cancel_url: returnUrl,
          line_items: [{ quantity: order.quantity, price_data: { currency: order.currency.toLowerCase(), unit_amount: order.amount / order.quantity,
            product_data: { name: order.title } } }],
        }, { idempotencyKey: `baseplate-ticket-${order.id}`, maxNetworkRetries: 0 }));
      } catch (error) {
        // An injected client does not prove it used the single-attempt transport.
        if (client == null && order.firstCreate && definitiveRejection(error) && store.releaseRejectedCheckout(actor, order.id, order.checkoutUntil)) {
          throw new HttpError(502, 'Stripe rejected the checkout request and your reservation was released. Contact the event organizer if this continues.');
        }
        throw new HttpError(502, 'Stripe could not be reached or did not accept the checkout request. Your reservation stays locked until its payment status is known.');
      }
      checkMode(session);
      if (session.status !== 'open') { store.applyCheckout(session); return; }
      let url;
      try { url = new URL(session.url); } catch { throw new HttpError(502, 'Stripe did not return a payment link.'); }
      if (url.origin !== 'https://checkout.stripe.com' || url.username || url.password) throw new HttpError(502, 'Stripe returned an unexpected payment link.');
      store.saveCheckout(actor, order.id, session, url.href);
    },
    event(body, signature) {
      let event;
      try { event = stripe.webhooks.constructEvent(body, signature, webhookSecret); }
      catch { throw new HttpError(400, 'Invalid Stripe webhook signature.'); }
      if (!['checkout.session.completed', 'checkout.session.expired', 'checkout.session.async_payment_succeeded'].includes(event.type)) return null;
      if (event.livemode !== live) throw new HttpError(400, 'Stripe webhook mode did not match the configured account.');
      if (event.account != null || event.context != null) throw new HttpError(400, 'Stripe webhook account context is not supported.');
      const session = event.data?.object;
      checkMode(session, 400);
      return session;
    },
  });
}
