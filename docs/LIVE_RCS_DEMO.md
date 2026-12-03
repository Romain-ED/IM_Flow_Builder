# Live RCS demo operations

Live RCS turns an existing RCS-authored simulator flow into a two-way session for the configured test destination. It is deliberately **disabled by default**. The browser never receives Vonage credentials, sender identity, recipient configuration, or webhook secret.

## What a live run does

1. A presenter loads an RCS-authored flow and opens **Live RCS demo** in the sidebar.
2. The browser runs strict preflight: only native RCS text/media/file/card/carousel content, public media URLs, supported `reply`/`open_url` actions, and valid suggestion attachments may run.
3. The presenter, signed in through Okta SSO, starts the session. No separate operator token is used.
4. The server normalizes the requested destination and creates a persistent session only when it matches the configured test recipient. RCS MENU (`metadata.id: rcs-demo-menu`) enters `awaiting_trigger` and sends nothing until the exact `RCS MENU` message arrives from the destination phone. Every other RCS flow enters its `start` node immediately and sends its first live messages when the presenter starts the session.
5. Vonage inbound and status callbacks advance the same flow graph and are shown in the presenter panel by polling. When `LIVE_RCS_ALWAYS_ON_FLOW_PATH` is configured, the exact `RCS MENU` message from any real customer automatically creates and runs a menu session for that sender, independent of the presenter UI.

The destination phone owns the response path during a live session. The browser composer and simulator playback are paused until the session is stopped.

## VCR environment configuration

Set these as encrypted VCR environment variables. Never add them to `.env`, the repository, a scenario file, localStorage, or browser bundles.

| Variable | Required | Purpose |
|---|---:|---|
| `LIVE_RCS_MODE` | Yes to enable | `fake` for local/development exercise; `vonage` for provider delivery; omit or use `disabled` otherwise. |
| `LIVE_RCS_TEST_RECIPIENT` | Enabled modes | The sole normalized E.164 destination permitted for Live RCS sessions. It must be pre-registered as a testing user in the RCS agent. |
| `LIVE_RCS_STORE_PATH` | Recommended | Path to a **VCR durable volume** JSON store. Default is a local file for development only. |
| `LIVE_RCS_STORAGE_DURABLE` | Vonage production | Set to `true` only after `LIVE_RCS_STORE_PATH` is backed by a shared durable store. |
| `LIVE_RCS_DEMO_EPHEMERAL_STORAGE` | Vonage demo alternative | Set to `true` only for one controlled single-instance Developer Mode demo; all active sessions are lost if VCR restarts or redeploys. Never set this alongside a production/multi-presenter deployment. |
| `LIVE_RCS_ALWAYS_ON_FLOW_PATH` | Optional | JSON file (`{ flow, catalog? }`) for always-on phone-triggered menu starts. On VCR it defaults to `server/generated/always-on-rcs-menu.json`, which `npm run build` generates from the built-in RCS MENU and RCS scenarios, so no secret is needed. The generated file's flow ids are trusted automatically; a custom file's flow ids must also be built-in RCS flow ids. `GET /api/live/diagnostics` shows `alwaysOnFlow: configured` or the load error. Sending `RCS MENU` again restarts the menu and stops that sender's previous session. Any sender who texts the exact `RCS MENU` message to the bound RCS number gets their own session, with no presenter action required. |
| `LIVE_RCS_PUBLIC_BASE_URL` | Optional | Public origin used to resolve root-relative media (`/assets/...`) in always-on sessions. Defaults to `VCR_INSTANCE_PUBLIC_URL`. |
| `LIVE_RCS_VONAGE_APPLICATION_ID` | Vonage | Application ID linked to the RCS agent; used for outbound JWT generation and signed-webhook claim validation. |
| `LIVE_RCS_VONAGE_JWT` | Vonage, optional | Explicit short-lived application JWT. Prefer `LIVE_RCS_VONAGE_PRIVATE_KEY` instead. |
| `LIVE_RCS_VONAGE_PRIVATE_KEY` | Vonage, preferred | Application RSA private key (PEM, stored as a VCR secret); the server generates five-minute JWTs. |
| `LIVE_RCS_VONAGE_SIGNATURE_SECRET` | Vonage | Dashboard signature secret used to verify the HS256 `Authorization: Bearer` JWT on Messages webhooks. |
| `LIVE_RCS_RCS_AGENT_ID` | Vonage | Provisioned Vonage RCS agent/sender identity. |
| `LIVE_RCS_VONAGE_API_URL` | Optional | Defaults to `https://api-eu.vonage.com/v1/messages`. Override only for an approved regional/API endpoint. |

### Safe development smoke configuration

Use this only on a local machine or a protected VCR environment. It exercises the full server/session/inbound/status path without calling Vonage:

```bash
export LIVE_RCS_MODE=fake
export LIVE_RCS_TEST_RECIPIENT='+15551234567'
# Run `npm run build` first. Live RCS reads its flows from the built-in RCS flows it generates.
npm start
```

Open the simulator, select the Singapore Airlines RCS scenario, and start the run from **Live RCS demo**. Fake sessions can be driven through the webhook routes for automated/manual testing.

## Vonage Okta SSO (optional)

`server/auth.ts` can gate the whole app (static files and `/api/*`) behind Okta OIDC (authorization code + PKCE, confidential client). It is **off unless `AUTH_ENABLED=true`**. `/_/health`, `/webhooks/vonage/*` and `/manifest.webmanifest` are never gated (webhooks keep their own JWT check). Sessions are stateless signed cookies (`HttpOnly`, `SameSite=Lax`, `Secure` over HTTPS, 8h by default), so any VCR instance can serve any request. The ID token is validated once at the callback. The Live RCS, Conversations and Live logs routes have no separate password or token, so keep `AUTH_ENABLED=true` on any VCR instance that sets `LIVE_RCS_MODE`.

| Variable | Purpose |
|---|---|
| `AUTH_ENABLED` | `true` to turn the gate on. |
| `OIDC_ISSUER_URL` | `https://login.okta.vonage.com` (org root; discovery is read from `/.well-known/openid-configuration`). |
| `OIDC_CLIENT_ID` | Okta app client id (prod: `0oalpuyl2eRQCheE10i7`). |
| `OIDC_CLIENT_SECRET` | Okta client secret. Secret only. |
| `OIDC_WEB_REDIRECT_URI` | `<app origin>/api/auth/callback/okta`, exactly as registered in Okta. |
| `SESSION_SECRET` | 16+ random characters signing the cookies. Rotating it signs everyone out. |
| `SESSION_TTL_SECONDS` | Optional, default `28800`. |
| `OIDC_ALLOWED_GROUPS` / `OIDC_GROUPS_CLAIM` | Optional comma-separated group allow-list (adds the `groups` scope) and claim name (default `groups`). |
| `OIDC_POST_LOGOUT_REDIRECT_URI` | Optional, default app root. Must be registered in Okta. |
| `AUTH_PUBLIC_SHARE` | `true` leaves `/api/share*` ungated. Default gated; the app shell is gated too, so `#s=` recipients still need to sign in. |

If `AUTH_ENABLED=true` but a required value is missing, the server fails closed with a 503 page (health stays up).

`vcr.yml` maps each name to a VCR secret of the same name, so create all of them before the deploy that enables it (values are prompted, so nothing lands in shell history):

```bash
vcr secret create --name AUTH_ENABLED           # false until ready, then true
vcr secret create --name OIDC_ISSUER_URL
vcr secret create --name OIDC_CLIENT_ID
vcr secret create --name OIDC_CLIENT_SECRET
vcr secret create --name OIDC_WEB_REDIRECT_URI
vcr secret create --name SESSION_SECRET         # e.g. output of: openssl rand -hex 32
vcr deploy
```

Routes: `GET /auth/signin?returnTo=/path`, `GET /api/auth/callback/okta`, `GET /auth/signout`. Sign-out sends `id_token_hint` when the ID token fits in the cookie. Local test: `npm run build`, export the variables with a dev client and `http://localhost:3000/api/auth/callback/okta` as redirect URI (must be registered), then `npm start`. After enabling, an already installed PWA may show the cached app shell once; reload to hit the gate (API calls still get 401).

## Vonage application checklist

Before setting `LIVE_RCS_MODE=vonage`:

1. Confirm the agent is enabled in **Developer Mode**, its RCS sender/agent ID, and that the configured test recipient is pre-registered as a testing user.
2. Confirm the application ID, application private key (or short-lived JWT), signature secret, and exact Messages API endpoint for the account/region.
3. Register public HTTPS callbacks on the Vonage application:
   - `POST https://<vcr-domain>/webhooks/vonage/inbound`
   - `POST https://<vcr-domain>/webhooks/vonage/status`
4. Messages callbacks use a signed HS256 JWT in the `Authorization: Bearer` header. The server validates its issuer, application ID, issue time, replay ID, and raw-body `payload_hash` with `LIVE_RCS_VONAGE_SIGNATURE_SECRET`; do not configure a custom `X-Vonage-Signature` HMAC header.
5. For production, attach `LIVE_RCS_STORE_PATH` to durable VCR storage and set `LIVE_RCS_STORAGE_DURABLE=true`. For one controlled Developer Mode demo only, set `LIVE_RCS_DEMO_EPHEMERAL_STORAGE=true` instead; any restart, redeploy, or instance replacement loses active sessions and prevents the phone from continuing that flow.
6. Test every built-in RCS flow before a demo, because each one can run live. Rotate any explicit `LIVE_RCS_VONAGE_JWT` after demos.

The public readiness endpoint is `GET /api/live/diagnostics`. It deliberately returns only mode, masked recipient, built-in flow IDs allowed live, storage readiness, and missing-configuration messages — never tokens, JWTs, or secrets.

## Current provider boundary

`fake` mode exercises text, media, cards, carousels, postbacks, free text, lifecycle events, idempotency, and persistence without network delivery.

The checked-in `VonageRcsGateway` serializes documented Messages API RCS text/suggestions, image/video/file, standalone-card, and carousel envelopes. Stable scenario interaction IDs are sent as `postback_data` and accepted from inbound reply/button callbacks. Live RCS prose is sent as plain text, so the simulator's `**bold**` / `_italic_` authoring markers are removed on the wire because RCS text fields do not render Markdown. Keep `LIVE_RCS_MODE=disabled` until the VCR secrets, agent linkage, callback configuration, and durable session store are confirmed; the serializer is tested with redacted official payload shapes but has not yet sent through this particular agent.

## Live diagnostics page

The **Live logs** page sits behind the Okta gate and polls the session list and log endpoint. Use it after a test click to select the live session, inspect the sanitized inbound webhook field shapes, identity/correlation result, errors, and outbound provider IDs, then use **Copy diagnostics** to copy the JSON. Bearer tokens, webhook signatures, and raw callback bodies are never included in the copied output. Diagnostic entries are held in the running VCR instance, so copy them before restarting or redeploying it.

Every `open_url` suggestion includes a `description`. Vonage's docs list it as optional, but this agent rejects the message without it (`suggestions[0].description: is required`). The description repeats the button label.

When Vonage refuses an outbound message, the log has a `provider_rejected` entry. It holds Vonage's `title`, `detail`, and `invalidParameters`, and the shape of the message that was sent (type, text length, suggestion types, and URL with its token removed). Phone numbers and checkout tokens are masked. A refused inbound delivery is rolled back and recorded as `inbound_rolled_back`. Vonage's retry of that delivery then runs again.

The same log is available beside the phone: turn on **RCS messages panel** under Debug options. The panel follows the current live session (the one started from Live RCS) and uses the same view, so it needs no session selection. It is hidden below the `lg` breakpoint.

## Webhook behavior and recovery

- Webhook bodies are capped at 100 KB and must be JSON.
- In `vonage` mode, the server validates Vonage's signed HS256 `Authorization: Bearer` JWT, including `iss`, `application_id`, `iat`, `jti`, and `payload_hash`. In fake mode callbacks are accepted only for local exercise.
- Recently seen webhook `jti` values are rejected for five minutes to reduce replay; inbound delivery IDs are separately deduplicated per session.
- Status callbacks update the matching stored provider message ID (`submitted`, `delivered`, `read`, `rejected`, or `undeliverable`).
- Stop a session in the presenter UI to clear pending reply correlations. If an inbound callback cannot be matched, inspect server logs using the session/provider IDs, then start a new session rather than replaying an unknown event.

## Live-compatible authoring rules

- Set `metadata.channel: rcs` and a unique, non-empty `metadata.trigger`. RCS MENU (`metadata.id: rcs-demo-menu`) uses its exact `metadata.trigger` as the phone entry message. Other Live RCS flows start from the simulator and do not require that message from the phone.
- For RCS MENU, the first inbound text must equal the trigger after Unicode NFC normalization, outer-whitespace trimming, and lowercase casing. Matching is full-string exact; internal whitespace, punctuation, extra text, keyword matching, and fuzzy matching are not accepted.
- The entry trigger is separate from legacy top-level `triggers`, which remain in-flow shortcuts after startup.
- Images, videos, documents, and rich-card/carousel media must resolve to public HTTPS URLs when deployed. VCR-root paths such as `/assets/singapore-airlines/boarding-pass-demo.pdf` are resolved against the live VCR origin. Root-relative `open_url` links resolve the same way, so a button can open a file such as `/assets/vonage-air/boarding-pass.pdf` on the live site.
- Use only `reply` or `open_url` actions in live RCS content. `system_action`, lists, simulator-only cards, and call/location/calendar/custom action variants fail preflight.
- Keep RCS limits: text ≤ 3,000 UTF-8 characters; media URL ≤ 2,000 characters; file ≤ 100 MB; carousel 2–10 cards; reply chips ≤ 11; action chips/card buttons ≤ 4.

The Singapore Airlines scenario is the reference live-safe flow. Its boarding pass is a public per-seat PNG image (`boarding-pass-<seat>.png`) rather than a local simulator download/wallet action. The Vonage Air scenario is also live-safe. Its images live in `/assets/vonage-air/`, which Vonage can fetch without signing in, the same as the Domino's promo folder. Only raster files directly in that folder are public.


### Single-instance Developer Mode storage

`LIVE_RCS_DEMO_EPHEMERAL_STORAGE=true` is an explicit alternative to durable storage for one presenter, one configured test destination, and one short Developer Mode session. It uses the local JSON file store and permits `vonage` mode only because the presenter accepts these limitations:

- Any VCR restart, redeploy, crash, or instance replacement loses the active session, message correlation IDs, and webhook-deduplication state.
- The phone may still receive a message after a restart, but its next reply cannot safely resume the old flow; start a new demo instead.
- Never use this mode for production traffic, multiple presenters, multiple replicas, or any journey where delivery continuity matters.

For all other cases, use a shared transactional datastore and `LIVE_RCS_STORAGE_DURABLE=true`.
