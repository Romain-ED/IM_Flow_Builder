# Payment checkout: technical manual

A `payment` action opens a hosted checkout page on the VCR server. The customer pays on a fake card form. The scenario then continues at its `paid` or `cancelled` node. Authoring rules are in [SCENARIO_AUTHORING_GUIDE.md](SCENARIO_AUTHORING_GUIDE.md#payment-actions).

## How a tap runs

**Simulator.** `handleAction` in `src/store/slices/interactionSlice.ts` handles `payment`:

1. `POST /api/payments` creates the checkout from the already-interpolated action fields. The store sets `paymentCheckout` first, so a second tap cannot start another checkout.
2. The sheet (`webSheetUrl`) opens `/pay/<token>` on the same origin. The simulator uses a same-origin path, so it works on `npm run dev` (Vite proxies `/pay/`) and on VCR.
3. The store polls `GET /api/payments/<token>` every 2.5 seconds. On `paid`, `cancelled`, or `expired`, it adds a user message ("Paid SGD 49.90") and continues the flow.
4. Closing the sheet calls `POST /api/payments/<token>/cancel`, so closing counts as cancelled. Restart, Back, and any node change stop the poll and cancel the checkout.

**Live RCS.** `preparePaymentActions` in `server/liveDemo.ts` runs before a node's messages are sent:

1. It creates the checkout with the session ID and both outcome nodes. The session stores `pendingPayment` (the SHA-256 key and receipt ID, never the token).
2. The `payment` action becomes an `open_url` link on `LIVE_RCS_PUBLIC_BASE_URL`, or on the request origin when the browser created the session. Only the token appears in the link. No phone number or other session data goes in the URL.
3. When the customer pays, cancels, or the checkout expires, `settlePayment` continues the session with `enterNode`. The server cannot see a closed tab, so an unpaid checkout expires on the next inbound message from that phone.

## Pages and API

| Route | Purpose |
| --- | --- |
| `POST /api/payments` | Create a checkout from the simulator (JSON). Requires sign-in when `AUTH_ENABLED=true`. |
| `GET /api/payments/<token>` | Status for the simulator poll. Requires sign-in when auth is on. |
| `POST /api/payments/<token>/cancel` | Cancel a pending checkout. Requires sign-in when auth is on. |
| `GET /pay/<token>` | Checkout page. Public, no sign-in. |
| `POST /pay/<token>/submit`, `/challenge`, `/cancel` | Form posts. Redirect with 303. |
| `GET /pay/<token>/result` | Receipt, cancellation, or expiry. |

Pages are server-rendered HTML with forms only, so the sandboxed phone sheet needs no fetch or CORS. The one inline script adds spaces to the card number. Its SHA-256 hash is in the CSP, and no other script runs.

## Fake card processor

`server/fakePaymentProvider.ts` checks the number (Luhn), expiry date, and CVC, then uses a test-card table:

- `4242 4242 4242 4242`: approved.
- `4000 0000 0000 0002`: declined, and the checkout stays open for a retry.
- `4000 0000 0000 9995`: declined for insufficient funds.
- `4000 0027 6000 3184`: asks for the one-time code `123456`, with five attempts.
- Any other valid number: approved.

Card data is used for the check and then dropped. It is never stored or logged.

## Storage

Records live in the same kind of store as share links. On VCR that is account State (Redis-backed, no TTL), which survives restarts and redeploys. Instance disk and memory do not survive, so they are never used. For local development, set `PAYMENT_STORE_PATH=/tmp/payments.json`. Without either, checkouts return 503 and `payment` actions fail with a clear error.

Only a SHA-256 of each token is stored. Each checkout settles once. A claim counter (`increment`) lets only one request move it to a final status.

## Files

- `server/fakePaymentProvider.ts`: card rules and the test-card table.
- `server/paymentCheckouts.ts`: API, pages, settlement, and the Live port.
- `server/paymentStore.ts`: store selection (`PAYMENT_STORE_PATH` or VCR account State).
- `server/liveDemo.ts`: `preparePaymentActions`, `settlePayment`, and the expiry check in `handleInbound`.
- `server/auth.ts`: `PUBLIC_CHECKOUT_PATH` (pages only; the API stays behind sign-in).
- `server/app.ts`: wiring. `vite.config.ts`: dev proxies and the service-worker exclusion for `/pay/`.
- `src/schema/messages.ts`: the `payment` action variant.
- `src/utils/paymentCheckout.ts`: simulator API calls.
- `src/store/slices/interactionSlice.ts`, `playbackSlice.ts`, `uiSlice.ts`: tap, poll, settle, and cancel.

## Gotchas

- **Relative links fail on Live RCS.** Live links must be absolute HTTPS (or local HTTP). A missing `publicBaseUrl` fails the session with a clear error.
- **One payment per node.** Live RCS allows one `payment` action per node. A node with a `payment` action cannot also set `next` or `condition`, because it must wait for the customer.
- **Simulator-only payment on WhatsApp.** The simulator shows the button on both channels. Live sends it only on RCS. This is a simulator extension, not a native WhatsApp message.
- **Service worker.** `/pay/` is excluded from the navigation cache in `vite.config.ts`. Checkout HTML is never precached, because it is not in `dist`.
- **Sign-in.** `/pay/<token>` pages are exempt from sign-in because phones have no session. Each path needs a 32-byte token. The `/api/payments` routes are not exempt.

## Tests

- `server/fakePaymentProvider.test.ts`: card rules.
- `server/paymentCheckouts.test.ts`: API, pages, headers, escaping, settlement, expiry, rate limits.
- `server/liveDemoPayments.test.ts`: Live RCS flow through paid, cancelled, repeat, expiry, and validation.
- `src/store/paymentCheckout.test.ts`: simulator tap, poll, close, Restart, 404, and creation errors.
