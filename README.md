# Business Messaging Flow Simulator

An interactive simulator and **opt-in Live RCS demo** platform for conversational business messaging journeys on RCS Business Messaging and WhatsApp Business. Load a flow written in JSON or YAML and immediately walk through it in a realistic phone-shaped chat UI, then—when the VCR server is explicitly configured—run a strict, built-in RCS flow against one real test phone.

It defaults to a **local simulator** for demos, customer workshops, sales engineering, solution-architecture walkthroughs, and conversational UX design. Live RCS is disabled by default and uses server-only configuration, a fixed test recipient, strict transport preflight, and authenticated webhooks—see [Live RCS demo operations](docs/LIVE_RCS_DEMO.md).

## What it does

- Loads a **declarative flow definition** (JSON or YAML) describing a state-machine of conversation "nodes".
- Runs that flow through a channel-agnostic **conversation engine** (deterministic, no `eval`, fully unit-testable).
- Renders the live conversation through a **channel renderer** (RCS / WhatsApp) inside a polished phone mockup.
- Lets a presenter tweak variables (customer name, booking reference, seat, …), restart, step back, jump to any node, switch channels live, and demo cleanly in **Presenter Mode**.
- Ships with four complete example scenarios — an airline check-in/boarding-pass journey (the default), a restaurant reservation flow, a Beerlao OTP login + event promotion flow, and a Pro Gadget Laos phone-verified pre-order + product-launch broadcast flow.
- Has a `payment` action: a button that opens a hosted checkout page (fake card form, test cards, 3-D Secure, decline and retry, receipt) on the VCR server. The scenario continues at `paid` or `cancelled`, in the simulator and in Live RCS. Local development needs `PAYMENT_STORE_PATH=/tmp/payments.json npm start`; details in [docs/PAYMENT_CHECKOUT.md](docs/PAYMENT_CHECKOUT.md).
- Has three pages, reachable from the top nav: **Simulator** (the demo tool itself), **Scenarios** (load/duplicate/edit/import/export/delete flow definitions — custom ones are saved to `localStorage`), and **Manual** (an in-app guide covering usage, every parameter, the technical architecture, and a changelog).
- Installable and fully offline-capable (PWA) after the first load, and supports **shareable scenario links** (a flow encoded straight into a URL, opening in a read-only viewer with just the phone, an iOS / Android switch, and a Restart button — no access to Scenarios/Manual or any editing controls) and a **side-by-side channel comparison** view.

## Installation & development

```bash
npm install
npm run dev       # starts the Vite dev server
```

```bash
npm run build      # type-checks (tsc -b) and produces a production build in dist/
npm run preview    # serve the production build locally
npm test           # run the Vitest unit test suite once
npm run test:watch # run tests in watch mode
```

The simulator UI remains browser-first: preferences, editable scenarios, and local simulation history stay in `localStorage`. The VCR Node server is used only for the opt-in Live RCS API, webhook verification, server-only credentials, and live-session persistence; it is not involved in normal simulation.

## Deployment (Vonage Cloud Runtime)

Vonage Cloud Runtime (VCR) is the primary deployment target. The project uses the dedicated `im-flow-builder` Vonage application and serves the production Vite build through `server/index.ts` (compiled to `dist-server/index.js` during `npm run build`).

The VCR manifest is in `vcr.yml`. Its build step runs `build.sh`, which produces `dist/`; VCR then starts the Node server with the injected `VCR_PORT` and checks `GET /_/health` before routing traffic to the app. In addition to static assets and SPA routing, the server exposes the opt-in Live RCS API and Vonage webhook routes. See [Live RCS demo operations](docs/LIVE_RCS_DEMO.md) before enabling them.

```bash
npm run build       # type-check and create dist/
npm start           # serve dist locally on VCR-compatible port handling
npm run deploy      # build and deploy with the VCR CLI
```

VCR serves the application at the domain root, so Vite uses `base: '/'` by default. To build for another host or sub-path, set `VITE_BASE_PATH` before running the build. Scenario-authored asset paths (`"/assets/logo.svg"` etc.) continue to resolve against the configured base through `src/utils/assetUrl.ts`. VCR deployment excludes local-only files through `.vcrignore`.

## Architecture

```
JSON / YAML flow definition
          │
          ▼
   Zod schema validation      (schema/flow.ts, schema/messages.ts)
          │
          ▼
   Conversation engine        (engine/*)  — pure, timer-free, unit-tested
          │
          ▼
   Channel renderer   ──┬── RCS       (channels/rcs)
                        └── WhatsApp  (channels/whatsapp)
          │
          ▼
   Interactive phone simulator (components/phone/*)
```

The engine never imports React, and no message component hardcodes a specific demo's content — every scenario is just data. Adding a new scenario means adding a YAML file; adding a new message type means adding a schema variant, a renderer component, and a `case` in `MessageRenderer.tsx` — nothing else needs to change.

```
src/
  app/                    pages.ts (page routing type), version.ts, changelog.ts + changelog.json,
                           ChannelContext.tsx (per-phone-screen channel override)
  components/
    layout/               AppHeader (nav + version badge), Sidebar,
                           PresenterFloatingControls, SharedLinkFloatingControls
    phone/                PhoneFrame, PhoneScreen, ConversationView,
                           Composer, MessageShell, ChoiceChips,
                           ActionButton, ListSheet, Toast, ExternalActionModal, …
    controls/              ScenarioControls, ChannelSelector,
                           VariablesEditor, DebugOptions, PlaybackControls
    editor/                ScenarioEditorModal (paste/import/validate/export),
                           ToolbarButton
    debug/                 DebugDrawer (flow inspector), FlowGraphView (visual
                           node graph, List/Graph toggle), RcsMessagesPanel
                           (live RCS log, reuses live/LiveLogsView)
    scenarios/             ScenariosPage, ScenarioCard, CustomScenarioEditorModal
                           (has its own Source/Graph tabs)
    manual/                ManualPage (usage guide + parameter reference +
                           architecture + changelog)
    common/                ImageWithFallback, CodePlaceholder (QR/barcode),
                           SectionHeading

  channels/
    capabilities.ts        shared ChannelCapabilities type + helpers
    theme.ts                per-channel visual tokens (bubble colors, chip style…)
    registry.ts             channel → capabilities / renderer lookup tables
    rcs/       RcsRenderer.tsx, RcsHeader.tsx, capabilities.ts, normalize.ts
    whatsapp/  WhatsAppRenderer.tsx, WhatsAppHeader.tsx, capabilities.ts, normalize.ts

  messages/                 One component per message type, all rendered
                             through MessageRenderer.tsx's dispatcher

  engine/
    ConversationEngine.ts   computeNodePlan (pure), resolveChoice/resolveAction/…
    templateRenderer.ts     safe {{variable}} substitution (regex only, no eval)
    conditionEvaluator.ts   equals / not_equals / exists / contains / >/< 
    flowValidator.ts        Zod parse + duplicate-id / dangling-reference checks
    flowGraph.ts             pure BFS layout engine for the visual graph view; per-button transitions (anchoredEdges)
    flowAnchors.ts           stable IDs for each button, shared by the chart and the phone's data-chart-anchor
    flowChartItems.ts        per-step bubbles for the flow chart page (same attachment rules as the live chat)
    flowChartLayout.ts       elkjs layout for the flow chart page: fixed button ports, orthogonal routes
    eventStore.ts           ConversationEvent union + variable-diff helper
    types.ts                NormalizedMessage, PlayStep, NodeOutcome, …

  schema/
    messages.ts             discriminated-union Message/Action/Choice schemas
    flow.ts                 FlowDefinition / FlowNode / Condition schemas

  store/
    simulatorStore.ts        Zustand store: playback, variables, channel,
                             custom scenarios, presenter mode,
                             snapshots for Back, persistence
    persistence.ts           localStorage read/write helpers (prefs, last
                             scenario, custom scenarios)

  scenarios/                 singapore-airlines.yaml (default),
                             restaurant.yaml, vonage-air.yaml, index.ts (registry)

  utils/                     flowSource (JSON/YAML parse+serialize),
                             shareLink (gzip + base64url URL encoding),
                             boardingPassFile (canvas → PNG download),
                             exampleFlowTemplate, accents, selectors, id, sleep, time

public/                       Bundled offline SVG placeholder illustrations +
                             PWA icons (pwa-icon-192.png, pwa-icon-512.png)
```

### Why a "plan/execute" split in the engine?

`computeNodePlan(flow, nodeId, variables)` is a **pure function**: given a node and the current variables, it deterministically returns the ordered list of steps to play (typing indicator → wait → message → …) and the resulting control-flow outcome (`await-actions`, `auto-transition`, `condition`, `idle`, `terminal`, or `error`). It contains no `setTimeout` and no side effects, so it's simple to unit test exhaustively (see `src/engine/ConversationEngine.test.ts`).

The Zustand store (`simulatorStore.ts`) is the only place that turns that plan into real wall-clock playback — honoring **Fast demo mode**, **Pause/Resume**, and cancellation (e.g. when the presenter hits Restart or Back mid-animation).

### Why do inline buttons "disable" themselves after use?

Every interactive element in history (a suggested-reply chip, a carousel button, a boarding-pass action, a list) is gated by one rule: `message.nodeId === currentNodeId`. Once the flow transitions to a new node, `currentNodeId` changes and every older message's buttons render dimmed and inert automatically — no separate "disabled" bookkeeping needed anywhere.

## Flow definition format

```yaml
version: "1.0"
metadata:
  id: my-scenario
  name: "My scenario"
  channel: rcs            # rcs | whatsapp — used as the initial channel
  trigger: "SIA START"    # required for RCS; exact scenario-entry message
brand:
  name: "Acme Airlines"           # required
  shortName: "Acme"               # optional header name
  avatar: "/assets/acme/avatar.svg" # optional local/HTTPS image
  logo: "/assets/acme/logo.svg"     # optional
  banner: "/assets/acme/banner.svg" # optional RCS profile banner
  description: "Customer support"   # optional header subtitle
  verified: true
  rcsProfile:                       # optional authored RCS business profile
    displayName: "Acme Airlines"
    subtitle: "Travel support and flight services"
    brandLabel: "Acme Airlines"
    phone: "+1 202 555 0100"
    websiteLabel: "acme.example"
    websiteUrl: "https://acme.example"
    email: "support@acme.example"
    imageCount: 0
    imageUrls: []
    privacyPolicyUrl: "https://acme.example/privacy"
    termsUrl: "https://acme.example/terms"
defaults:
  messageDelayMs: 500      # pause before each message appears
  typingDurationMs: 900    # typing indicator duration before a business message
  showTimestamps: true
variables:
  customerName: Alex        # available for {{customerName}} templating everywhere
triggers:                   # optional: global keyword routes, checked on every free-text send
  - keywords: ["help", "support"]
    next: help_node
start: welcome
nodes:
  - id: welcome
    messages:
      - type: text
        text: "Hi {{customerName}}!"
    actions:                # buttons attached below this node's last message
      - label: "Get started"
        next: next_node
```

### RCS business profiles and images

RCS profiles may be authored with `brand.rcsProfile` to provide the exact display name, subtitle, brand label, phone, website label/URL, email, verification state, gallery count/previews, and optional privacy/terms links shown in **Info & options**. Use simulator-safe `.example` domains and mailboxes for built-in or fictional brands. `imageCount` must be `0` with `imageUrls: []`, or at least the number of local/HTTPS preview URLs (up to 12); a zero-gallery profile omits the Images section. `brand.banner` supplies the shared banner when no authored banner is present.

Image fields accept app-relative paths such as `/assets/acme/banner.svg` or HTTPS image URLs. Authored gallery paths must point into the owning brand directory under `public/assets/<brand>`. Do not hotlink, embed arbitrary data, or reuse another brand's artwork. Missing images use the neutral fallback without hiding profile contacts or navigation. When `rcsProfile` is absent, RCS derives a deterministic safe fallback from the brand; WhatsApp continues to use its own profile rendering.

### Scenario entry triggers

An RCS scenario must define one unique `metadata.trigger` message. The browser simulator starts an RCS scenario at `start` as soon as it loads or restarts, so nobody has to send the trigger first. For Live RCS, only the RCS MENU flow (`metadata.id: rcs-demo-menu`) waits for its exact normalized trigger from the destination phone; every other flow enters `start` when the presenter clicks **Start live RCS**. Matching is exact after only these deterministic normalization steps: Unicode NFC normalization, trimming surrounding whitespace, and `String.prototype.toLowerCase()` casing. Internal whitespace, punctuation, and all other characters remain significant, so this is not keyword, substring, regex, or fuzzy matching. A trigger such as `SIA START` therefore accepts ` sia start ` and `SIA START`, but not `SIA START please`.

RCS entry triggers are unique across built-in and locally saved custom scenarios; imports and edits with a normalized duplicate are rejected. The existing top-level `triggers` array remains an optional in-flow keyword shortcut after startup and does not select scenarios. WhatsApp scenarios may omit `metadata.trigger` for backward compatibility and keep their existing automatic-start behavior.

### Free text & keyword triggers

The composer is always typable, not only when an `input` message is active, so the user side of a demo can be driven by actually typing, not only tapping buttons.

`triggers` at the flow's top level are global keyword routes, independent of whatever node is currently active: `{ keywords: [...], next: "<node id>", set?: {...} }`. A trigger matches when any of its keywords appears as a **whole word** in the typed text (case-insensitive by default; substring-inside-another-word doesn't count, so `cat` won't fire on "category") — the first matching trigger wins. This is meant as an "anytime" escape hatch, e.g. "type CANCEL anytime" or "type HELP anytime", the way real WhatsApp/RCS bots often implement keyword commands, and it takes priority even over a currently-active `input` field. If nothing matches and there's no active `input` field either, the typed message still sends — it just sits there with no automatic response, the same as a real bot that doesn't recognize what you typed.

A **node** can: play one or more messages in sequence (with per-message `delayMs`/`typingMs` overrides and a `delay` pseudo-message for extra pauses), set variables unconditionally (`set:`), branch on a `condition` (`then`/`else`), auto-continue to another node (`next`), present an `actions` button row — a lighter way to author the same thing a `suggested_replies` message does, rendered identically and attached to the last message rather than floating above the composer, matching how WhatsApp/RCS actually attach interactive buttons to one message — or simply end (`end: true`).

**Interactions** reference other nodes with `next`. When one fires, the engine (in order): renders the user's selection as an outgoing bubble (when applicable), applies any `set` variables, and transitions — replaying typing/delay steps and rendering the target node's messages.

### Templating

`{{variableName}}` is replaced with the current value of that variable anywhere inside a message (recursively, including nested fields like `origin.code`). It is pure regex substitution — there is no expression language and nothing is ever `eval`'d. Unknown/`null` variables render as an empty string.

### Conditional branching

```yaml
- id: check_in_router
  condition:
    variable: checkedIn
    operator: equals   # equals | not_equals | exists | contains | greater_than | less_than
    value: true
  then: already_checked_in
  else: check_in_intro
```

## Supported message components

Every type below renders on both channels — a type a channel doesn't natively support falls back to a reasonable generic approximation with an explanatory note — but "official" means the type has a real, documented equivalent on that platform — see [Official vs. simulator-only types](#official-vs-simulator-only-types) below for what that distinction means and why it matters.

| type | notes | official on |
|---|---|---|
| `text` | multiline, basic URL auto-linking, `**bold**` / `_italic_` (same formatting also renders in `rich_card`/`carousel`/`list` description-style fields and image/video captions — see below) | WhatsApp, RCS |
| `image` / `video` / `document` | graceful broken-asset fallback; document taps simulate a download | WhatsApp, RCS |
| `rich_card` | optional text `header` (or media `image`, not both) + title/description + optional `footer` + up to a few buttons | WhatsApp (interactive message: header/body/footer/buttons), RCS (rich card — no header/footer fields, so those only render on WhatsApp) |
| `carousel` | horizontally scrollable cards, each with its own buttons | WhatsApp (Carousel Template, Meta-approved, 10 cards / 2 buttons each), RCS (2–10 cards / 4 buttons each) |
| `suggested_replies` | inline reply chips | WhatsApp (reply buttons, max 3), RCS (suggestion chips, max 11) |
| `suggested_actions` | `open_url` / `call` / `location` / `calendar` / `custom` (each shows a simulated modal; `open_url` with `target: external` opens a browser tab, or `target: in_app` opens a sheet in the phone) | `reply`/`open_url` only — the others have no real WhatsApp button equivalent |
| `list` | opens a bottom-sheet menu of sections/rows, with optional text-only `header`/`footer` | WhatsApp (native list picker; header/footer only render on WhatsApp) |
| `location` | map-preview card with an "Open in Maps" simulated action | WhatsApp, RCS |
| `product_catalog` | horizontally scrollable products, each with "Add to cart" (simulated) | WhatsApp (multi-product/catalog message) |
| `whatsapp_flow` | placeholder card for an embedded WhatsApp Flow, with a configurable CTA | WhatsApp (Flows) |
| `input` | `text`/`email`/`phone`/`numeric`/`date`; drives the composer, stores the value in a variable | WhatsApp (renders as a plain text bubble prompting a typed reply — no invented wire format, real composers already work this way) |
| `flight_card` | airline route summary card | *no official equivalent; unused by the built-in scenarios* |
| `boarding_pass` | polished boarding pass with Download / Add to wallet / View buttons built in for free | *no official equivalent; unused by the built-in scenarios* |
| `otp` | segmented verification-code entry with its own Verify button | *no official equivalent — WhatsApp's real Authentication Template sends plain text + a "Copy code" button; unused by the built-in scenarios* |
| `payment_request` | "Pay now" card that simulates a charge and can transition on completion | *no official equivalent; unused by the built-in scenarios* |
| `calendar_event` | rich calendar-invite card with "Add to calendar" | *no official equivalent; unused by the built-in scenarios* |
| `system_action` | compact, centered simulator notice (e.g. "Boarding pass downloaded") — not a business/user chat bubble | *not a message at all — represents a local device/app action* |
| `delay` / `typing` | pseudo-messages: pause, or show the typing indicator for `duration` ms — neither is ever stored in history | *not messages* |

Messages can be authored with `"sender": "user"` for scripted autoplay lines, in addition to the normal `"sender": "business"` (the default).

### Text formatting (`**bold**` / `_italic_`)

A small, safe (no HTML injection, no markdown library) formatter — `src/components/common/FormattedText.tsx` — handles `**bold**`, `_italic_`, and auto-linked `https://` URLs. It renders in every field that's genuinely prose: `text` messages, `rich_card`/`list` `description`/`footer`, carousel card `subtitle`/`description`, and image/video `caption`. It's deliberately **not** applied to short-label fields that real WhatsApp/RCS messages don't format — `title`/`header` on cards and lists, button/chip labels, and document titles/descriptions (kept plain to avoid breaking single-line truncation in that compact layout).

### Official vs. simulator-only types

All four built-in scenarios (`singapore-airlines.yaml`, `restaurant.yaml`, `beerlao.yaml`, `progadget-laos.yaml`) only use types with a real, documented equivalent on the channel they demonstrate — verified against [Meta's WhatsApp interactive-message guide](https://developers.facebook.com/docs/whatsapp/guides/interactive-messages/), [WhatsApp's interactive message templates reference](https://developers.facebook.com/docs/whatsapp/api/messages/message-templates/interactive-message-templates/), [WhatsApp's commerce/product-sharing guide](https://developers.facebook.com/docs/whatsapp/guides/commerce-guides/share-products-with-customers/), and [Google's RCS Business Messaging spec](https://developers.google.com/business-communications/rcs-business-messaging). `flight_card`, `boarding_pass`, `otp`, `payment_request`, and `calendar_event` remain in the schema — a custom scenario can still use them, and they render honestly with a fallback note explaining they're simulator conveniences — but a real integration would express those same moments with official primitives, e.g.:

`beerlao.yaml` (the fourth built-in) verifies a one-time code the user types back, with a wrong-code error and retry loop — but it uses `input`, not `otp`. `otp`'s segmented 4-box UI claims a message structure WhatsApp doesn't have (a bubble with an embedded Verify button and 4 separate digit fields), so it always shows the capability warning. `input` doesn't claim any special wire format — it's just "prompt with body text, then treat the next free-text reply as this value," which is exactly how every real WhatsApp bot already has to handle typed replies, so it's genuinely supported and shows no warning.

- A **boarding pass** → `document` (PDF) + `text` summary + `suggested_replies` ("Add to wallet" / "Flight details"), not a dedicated card type.
- A **one-time code** → plain `text` with a "Copy code" reply, matching WhatsApp's real Authentication Template — the code is never typed back into the chat on a real integration.
- A **payment prompt** → a `rich_card` with an `open_url` button that opens a payment link, not a dedicated "pay" card.
- A **calendar invite** → plain `text` with a `suggested_replies` "Add to calendar" option, not a dedicated calendar card.

See the Manual's Changelog for the exact before/after of each built-in scenario.

## Adding a scenario

1. Add a new `.yaml` (or `.json`) file under `src/scenarios/`.
2. Register it in `src/scenarios/index.ts`'s `BUILT_IN_SCENARIOS` array.

No React code needs to change — the sidebar's "Load example" dropdown and the engine pick it up automatically. You can also just paste/import a flow via the in-app **Edit flow** panel without touching the repo at all, or generate one — see below.

### Generating scenarios with AI

[`docs/SCENARIO_AUTHORING_GUIDE.md`](docs/SCENARIO_AUTHORING_GUIDE.md) is the canonical spec for what a scenario can contain: every node field, every message type's exact shape, the real WhatsApp/RCS structural limits, and the attachment rule that trips up hand-authored scenarios most often (a `suggested_replies`/`suggested_actions` message needs a real body message before it). It's kept in sync with `schema/*.ts` and `channels/*/capabilities.ts` by hand — if you change either, update this file too.

The in-app editor's **"Generate with AI"** button (New/Edit scenario → toolbar) offers two paths built from this same document, so they can never drift apart:
- **Generate** — describe the conversation, paste in your own Anthropic API key, and the app calls Anthropic's API directly from your browser (there's no backend, so this is the only way an in-app assistant works without routing your key through a server of ours). The key is stored only in `localStorage` and sent only to Anthropic. If the result fails the app's own validator, it retries once with the errors fed back for a self-correction pass, then hands back whatever it gets.
- **Copy prompt instead** — no key needed; copies the spec plus your description to the clipboard to paste into Claude, ChatGPT, or any AI tool you already use, then paste the YAML result back into the editor.

Either way, whatever comes back goes through the same live validator as hand-authored content before you can save it.

## Adding a message type

1. Add a Zod variant to the `messageSchema` discriminated union in `src/schema/messages.ts`.
2. Create a renderer component in `src/messages/`.
3. Add a `case` for it in `src/messages/MessageRenderer.tsx`.
4. Add it to each channel's `supportedMessageTypes` in `src/channels/*/capabilities.ts` (or leave it out — unsupported types still render, with an optional debug fallback note).

The conversation engine needs no changes — `computeNodePlan` interpolates and sequences any message type generically.

## Adding another channel

1. Add the channel id to `channelIdSchema` in `src/schema/flow.ts`.
2. Create `src/channels/<id>/capabilities.ts`, `<Id>Header.tsx`, and `<Id>Renderer.tsx`.
3. Register both in `src/channels/registry.ts` and add it to `CHANNEL_OPTIONS`.
4. Optionally add channel-specific tokens to `src/channels/theme.ts` (bubble colors, chip style, etc).

## Channel capability warnings

Each channel declares which message types it natively supports in `capabilities.ts` (kept out of React entirely). When a scenario uses a type a channel doesn't support, the simulator still renders a reasonable generic approximation and — outside Presenter Mode and shared-link viewing, when "Show capability warnings" is on — shows a small inline note explaining the fallback.

The same file also declares each channel's real structural limits, sourced from Meta's WhatsApp Cloud API docs and Google's RCS Business Messaging spec, and `getCapabilityWarning` checks authored content against them at render time (same inline-note mechanism):

| Limit | WhatsApp | RCS |
|---|---|---|
| Suggested-reply / interactive buttons per message | 3 | 11 chips (4 per rich card) |
| Carousel cards | up to 10 (Carousel Template, Meta-approved) | 2–10 (a single card sends as a standalone rich card) |
| Buttons per carousel card | 2 | 4 |
| Button/chip label length | 20 chars | 25 chars |
| List rows (total, across all sections) | 10 | — *(RCS has no native list; see below)* |
| List row title length | 24 chars | — |
| Rich card title / description length | not separately capped | 200 / 2000 chars |
| Header / footer text length (`rich_card`, `list`) | 60 / 60 chars | no dedicated fields — not rendered |

RCS's real content model is text, an uploaded file, or a rich card (standalone or in a carousel) — there's no native list/menu picker like WhatsApp's, so `list` intentionally falls back to a stacked-option rich card on that channel rather than being marked as supported.

## Real-payload-shape validation

Beyond the live, render-time warnings above, `channels/whatsapp/normalize.ts` and `channels/rcs/normalize.ts` build the actual payload shape each platform's API expects (WhatsApp interactive messages, RCS `AgentMessage` content) from a node's authored messages, and **hard-fail scenario loading** — the same place a broken `next` reference already does — when content can't become a valid payload: buttons with no owning body text, too many buttons/rows/cards, an RCS carousel under 2 cards. This is checked once at load time (before variable interpolation), so it's scoped to count/structural violations that don't depend on variable values — label/title *length* limits stay the live soft check above, since a `{{variable}}` can change a length per run.

## Shared links

"Copy share link" (Sidebar and the Scenarios page) encodes a scenario's flow source into the URL hash and opens in a **restricted viewer**: just the phone simulator and a Restart button, full-screen — with an iOS / Android switch and a Restart button as its only controls — no `AppHeader` nav, no Sidebar (so no scenario switcher, channel toggle, brand/variable editors, or debug options), no Scenarios/Manual pages, no Flow Inspector. A link recipient can only experience the one scenario the link author shared and restart it; they get no path back to the rest of the tool or any other scenario, including whatever's saved in the sender's own `localStorage`. Link formats (all end in `&platform=<ios|android>`, which is only the starting phone): `#scenario=<built-in id>` for an unmodified built-in scenario, `#s=<id>` for a **short link** whose source is stored on the server (permanent), and `#flow=<payload>` for the self-contained long link (gzip + base64url). "Copy share link" tries them in that order and falls back to the long link if the server is unreachable; old `#flow=` links keep working. An unknown `#scenario` id, an unknown or malformed `#s` id, or a failed fetch shows an error in the viewer, never the editor.

Short links use `POST /api/share` (`{ "source": "<text>" }` → `{ "id": "<id>" }`) and `GET /api/share/<id>` (`server/shareLinks.ts`). The write endpoint is **unauthenticated by design**, so it is bounded: 1 MB per scenario, per-IP rate limit, content-hash dedupe, a total link/byte budget, strict id format on read, stored text never executed, `nosniff`, no CORS headers. On Vonage Cloud Runtime links are stored in the account-level State provider (`vcr.getAccountState()`, Redis-backed, no TTL), which is not tied to an instance so it survives restarts and redeploys. Instance state, container disk and memory are not used. Outside VCR the API is off (503, clients fall back to long links) unless you opt in with `SHARE_STORE_PATH=/path/shares.json` (local development only). To test short links locally: `npm run build && SHARE_STORE_PATH=/tmp/shares.json npm start`, then open `http://localhost:3000`; with `npm run dev` also running `npm start` on port 3000 (override with `SHARE_API_PORT`), Vite proxies `/api/share` to it. This is driven by a `sharedLinkMode` store flag derived synchronously from the URL hash when the store is created (so the editor never renders) — unlike Presenter Mode, it isn't a user-togglable preference and is never persisted, since it's a fact about how that page load started, not a setting to remember. Read-only is enforced in code, not just by hiding buttons: `persistence.ts` locks all localStorage writes for the page load, the visitor's saved scenarios/preferences are never read, and every editing/configuration store action is a no-op. A malformed or invalid link shows an error message and never falls back to the editor. Note that this is a UI-level restriction on a static app: anyone can still open the app's root URL without the hash to get the normal editor.

## Known limitations

- This is a front-end prototype: there is no real messaging delivery, no backend, and no persistence beyond `localStorage`.
- Video/document/"add to wallet" actions are simulated (toast/preview) rather than functional; only the boarding pass "Download" produces a real file (a client-side generated PNG — no external PDF library was added to keep dependencies minimal).
- The QR/barcode on the boarding pass are decorative placeholders seeded from the booking reference; they encode no real data.
- Undo ("Back") restores full state snapshots taken before each user-driven interaction; it does not rewind mid-animation to an arbitrary point in time.
- Carousel/list/action ordering assumes each node's interactive content is meant to stay live only until the node changes — this app does not support multiple *concurrent* independent conversation threads.
- The flow graph view is read-only navigation/visualization, not a drag-and-drop editor — node positions are auto-computed, not stored, and there's no inline field editing on the graph yet.
- Shareable links encode the whole flow source in the URL (gzip-compressed); very large custom flows will produce a long URL. The offline PWA cache is precache-all, so it's a good fit for this app's fully-bundled build but wouldn't scale as-is to an app with large runtime-fetched datasets.

## Possible next improvements

- Inline field editing directly on the flow graph (turning the viewer into a true visual editor).
- Optional multi-scenario "playlists" for longer sales demos.
- Unattended "record & replay" mode for booth demos.
- Payment/OTP/location message types with pluggable, scenario-defined validation rules.
