# Event Ticketing

Event Ticketing is a Baseplate application module. Its routes are registered in the parent’s `modules/index.mjs`; its tables live in the same SQLite database as Baseplate accounts. There is no separate process or browser build. Use it from a Baseplate checkout, with dependencies installed by the parent.

## Run an event

Open **Event Tickets** for the **Events** and **Orders** sidebar. Assigned staff also see **Gate Operations**, and administrators can open **Manage Events**. The gate monitor remains a separate full-screen view.

1. As a verified administrator, open **Event tickets → Manage events** (`/admin/ticketing`). Publish an event with a venue, start time in UTC, venue capacity, and price. Set the price in the selected currency’s minor units (for example, `15000` for PHP 150.00), or use `0` for a free event. Set an optional end time for the Public Site homepage’s **Now showing** section. For an existing event, use **Show end (UTC) → Save show end**.
2. Choose general admission or numbered seating. Numbered seats are generated in order (`A1`, `A2`, …, `B1`, …) up to the venue capacity. Each verified buyer can hold up to eight tickets in one reservation per event. A seat hold lasts up to ten minutes. Paid holds expire sooner if sales close, unless Stripe Checkout has started. Confirm a free reservation to issue its tickets.
3. Open **My orders → Open order → Open ticket** to see the boarding pass with its seat stub. Use **Download PDF** from the order or the pass to save a one-page ticket without opening the print dialog. Both versions contain QR, PDF417, a linear Code 128 barcode, and the equivalent manual code. All four representations admit the same ticket once. Barcodes do not carry names or payment details.

## Ticketing URLs and upgrades

Events, gates, orders, passes, and scan records use UUIDs. These are the URL patterns for individual records:

| Record | Path |
| --- | --- |
| Event | `/tickets/events/:eventId` |
| Order and Stripe Checkout return | `/tickets/orders/:orderId` |
| Pass | `/tickets/orders/:orderId/passes/:ticketId` (append `/pdf` or `/barcodes/:format`) |
| Gate scanner | `/tickets/events/:eventId/gates/:gateId/scanner` |
| Gate monitor | `/tickets/events/:eventId/gates/:gateId/display` |
| Gate staff | `/admin/ticketing/events/:eventId/gates/:gateId/staff` |

Before upgrading from numeric IDs, stop the main process and all linked workers and back up the SQLite database. On startup the migration replaces numeric event, gate, and scan IDs and updates their references. It preserves order and pass IDs, admission codes, pending checkouts, gate assignments, and scan history. Replace old bookmarks and phone scanner links from **Events**, **Orders**, or **Gate Operations**. If you use the read-only API, treat event IDs as strings. Stripe’s webhook and order return URLs are unchanged.

## Gate operations

Every event starts with a **Main Gate**. Add other gates in **Manage events**, then use **Staff** to grant specific verified accounts access. Gate staff do not need the administrator role. Use separate accounts to distinguish scanner operators in the log.

- **Scanner:** Open `/tickets/gates`, choose your gate, and use **Start camera**. **Barcode format** defaults to automatic detection; choose QR, PDF417 or Code 128 to focus on one symbol. You can also use a keyboard-mode USB/Bluetooth reader, enter a code, or select a saved image. Camera and image decoding happen on the device; the server receives only the code. For a camera rescan, move the ticket out of view briefly. If the browser cannot confirm fresh frames, restart the camera or enter the code. Keep the scanner online.
- **Second display:** Open **Open second display** in a separate window or browser on the second monitor and sign in with an authorized account. The display fills the viewport and can go **Fullscreen**. A single authenticated WebSocket pushes the latest result and admission count for that gate; the monitor does not poll the HTTP feed. If the connection drops, the monitor clears stale results and reconnects. It displays registered names; keep it facing staff, not the public.
- **Remote phone:** On the monitor, choose **Connect phone scanner**. On the phone, sign in as staff for that gate and open the address from the QR link. The QR contains only the scanner URL, not a login token. Serve Baseplate behind an HTTPS reverse proxy and set `PUBLIC_ORIGIN` to the exact address the phone can reach. The loopback listener alone is not reachable from a different device; phone cameras require HTTPS. Manual and image entry remain available if the camera is denied.
- **Scan logs:** The scanner shows the 50 most recent attempts for that gate, including time, result, seat, registered name when applicable, and operator. Admission is atomic across devices and gates; a repeat shows the original gate and time. Invalid and wrong-event results do not disclose another ticket’s information. The SQLite scan history persists after a restart; protect the database and backups as attendee data.

## Paid tickets (Stripe Checkout)

Set `TICKETING_STRIPE_SECRET_KEY` and `TICKETING_STRIPE_WEBHOOK_SECRET` in the server environment. Keep both out of Git. Use separate sandbox and live SQLite databases; production rejects test credentials and sandbox-bound databases. Configure a direct Stripe account webhook at `/tickets/stripe/webhook` on the public HTTPS origin for `checkout.session.completed`, `checkout.session.expired`, and `checkout.session.async_payment_succeeded`. See [Stripe Checkout](https://docs.stripe.com/api/checkout/sessions/create) and [webhook signatures](https://docs.stripe.com/webhooks/signature).

Paid orders open Stripe’s hosted card checkout. The browser returning from Stripe does not issue tickets. The server issues them only after matching the paid session to the order, amount, currency, and expiry. Paid sales close 31 minutes before the event. If Stripe definitively rejects the first and only checkout creation attempt, the reservation is released. If the outcome is uncertain, seats stay locked until Stripe confirms what happened. Use **Refresh payment status** when a session is attached, or retry **Prepare Stripe Checkout** before sales close; retries use the original Stripe idempotency key. After cutoff, an unattached checkout needs a verified Stripe result or operator reconciliation. Do not clear seats locally, disable the module, or remove webhook access while checkouts are pending. The module does not automate refunds or revoke passes on disputes.

Before upgrading a running checkout, stop the old processes and back up the SQLite database. Reconcile older Stripe orders with mixed or unknown payment modes before opening that database with the new version.

## Google Wallet

Create an approved Event Ticket Class for each event in your Google Wallet issuer account. Set the event’s class ID (`issuer.class`) when publishing it. Set `TICKETING_WALLET_ISSUER_ID`, `TICKETING_WALLET_SERVICE_ACCOUNT_EMAIL`, and `TICKETING_WALLET_PRIVATE_KEY` in the server environment. The service account must be authorized for that issuer; the last variable accepts the RSA PEM with real newlines or escaped `\n`. An eligible issued ticket displays **Add to Google Wallet**. The pass uses the same admission QR payload as the printed ticket. See [Google's Event Ticket pass flow](https://developers.google.com/wallet/tickets/events/overview/add-to-google-wallet-flow).

### Linked deployments

The main process and every linked worker must receive identical Stripe and Google Wallet settings. Start the main first: it initializes the database payment mode, and linked workers verify it without changing it. A worker with different settings cannot join. Restart the main and workers with the same environment after rotating provider credentials.

The linked main listener accepts monitor WebSockets. A process with connected displays in a shared deployment checks the scan journal once per second, regardless of the number of displays, so scans forwarded to other workers are pushed to the right gate. In standalone mode, local scans trigger pushes without an idle scan query.

An HTTPS reverse proxy must forward WebSocket upgrades for `/tickets/events/:eventId/gates/:gateId/live` to Baseplate. Forward the `Upgrade` and `Connection` headers on an HTTP/1.1 upstream connection and allow idle connections for at least 45 seconds. The server sends a short heartbeat every 20 seconds. The authenticated browser's Origin must match `PUBLIC_ORIGIN`.

## Git and verification

Treat this directory as the module repository, not as loose files in the parent. Commit and publish it first, then pin the published commit in Baseplate using `npm run modules:add -- event-ticketing <repository-url>` and commit the parent integration separately. The module depends on the parent’s authentication, migration runner, and npm lockfile. Run `npm test` and `npm run test:browser` from Baseplate. Tests use temporary SQLite databases, signed payment fixtures, a local Wallet signing key, and a simulated camera stream; they do not charge real cards or use a live Google Wallet issuer.
