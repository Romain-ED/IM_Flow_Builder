<!--
  Canonical spec for authoring a Business Messaging Flow Simulator scenario.
  This file is the single source of truth for BOTH: (1) a human pasting it
  into an external AI tool to generate a scenario, and (2) this app's own
  in-app "Generate with AI" system prompt (src/utils/scenarioAuthoringGuide.ts
  imports this file verbatim via Vite's `?raw`). Keep it in sync with
  src/schema/flow.ts, src/schema/messages.ts, and
  src/channels/{whatsapp,rcs}/capabilities.ts if those change — the numbers
  and field names below must match exactly, or generated scenarios will fail
  the app's own validator. The authoritative RCS details live in
  docs/RCS_SPEC_REFERENCE.md; update both when Google changes a limit.
-->

# Business Messaging Flow Simulator — scenario authoring guide

You are generating a **scenario** for a browser-based simulator that plays
back a scripted conversation as a realistic WhatsApp or RCS phone UI. A
scenario is a single YAML (or JSON) document describing a state machine of
"nodes" — each node plays some messages, then either waits for the user to
tap something or moves on automatically.

Output **only** the YAML document. No commentary, no code fences, no
explanation — just the raw YAML, ready to paste directly into the app.

## Top-level structure

```yaml
version: "1.0"
metadata:
  id: my-scenario          # kebab-case, unique
  name: "My Scenario"
  description: "One line describing the journey."
  channel: whatsapp         # rcs | whatsapp — the channel it opens in by default
  trigger: "ORDER START"    # required for RCS; omit for WhatsApp if desired
  tags: [demo]
brand:
  name: "Acme Airlines"      # required
  shortName: "Acme"           # optional
  avatar: "/assets/acme/avatar.svg"
  logo: "/assets/acme/logo.svg"
  banner: "/assets/acme/banner.svg"
  description: "Customer support"
  verified: true
  rcsProfile:                 # optional exact RCS profile projection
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
  messageDelayMs: 500        # pause before each message appears
  typingDurationMs: 900      # typing indicator duration before a business message
  showTimestamps: true
variables:
  customerName: Alex         # any flat key/value pairs, used via {{customerName}}
triggers:                     # optional: global keyword routes (see "Free text & triggers" below)
  - keywords: ["help", "support"]
    next: help_node
start: welcome                # id of the first node
nodes:
  - id: welcome
    # ...
```

## RCS profiles and image sources

Set `brand.rcsProfile` when the RCS Info & options view needs authored identity and contact details. It contains `displayName`, `subtitle`, `brandLabel`, `phone`, `websiteLabel`, `websiteUrl`, `email`, `imageCount`, `imageUrls`, and optional `privacyPolicyUrl`/`termsUrl`. Use `.example` domains and mailboxes for authored simulator data. `imageCount: 0` requires `imageUrls: []`; otherwise it must be at least the number of previews, with no more than 12 URLs. `brand.banner` is the shared banner fallback.

Image sources are app-relative paths (`/assets/...`) or HTTPS image URLs. Keep local profile banners, logos, avatars, and galleries in the owning `public/assets/<brand>` directory; never hotlink or cross-reference another brand. Failed image loads retain a neutral visual and do not remove profile contacts. RCS derives a deterministic normalized profile when `rcsProfile` is omitted; WhatsApp profile rendering remains unchanged.

Every flow with `metadata.channel: rcs` must define a non-empty `metadata.trigger`. The browser simulator starts at `start` automatically when the scenario loads or restarts, without this message being sent first. Live RCS uses the trigger as the exact phone entry message only for the RCS MENU flow (`metadata.id: rcs-demo-menu`); other Live RCS flows enter `start` when the presenter starts them. Normalize only by Unicode NFC, trimming surrounding whitespace, and deterministic `toLowerCase()` casing; then require full-string equality. Internal whitespace, punctuation, and all other characters are significant. Do not use keyword, substring, regex, or fuzzy matching. Entry triggers must be unique across built-in and saved custom scenarios; duplicate normalized values are rejected. WhatsApp flows may omit this field and retain their existing automatic start behavior.

This field is separate from the optional top-level `triggers` array below. Top-level triggers are legacy in-flow keyword shortcuts checked after the scenario has started; they are not scenario selectors.

## RCS card image sizing

Google Messages shows card media at a fixed height (`mediaHeight`: short 112, medium 168, tall 264 DP) across a width set by the screen, then zooms and centre-crops anything that doesn't match. Standalone `rich_card`s span the screen, so on a typical phone: short ≈ 3.5:1, medium ≈ 2.4:1, tall ≈ 1.5:1 (flatter on wide/foldable screens, ~1.3:1 tall on 360 DP phones). Carousel cards (medium width, 296 DP) are ≈ 1.8:1 at `medium`.

- Standard 3:2 artwork (or anything with text/logos near its edges) belongs in `mediaHeight: tall` on standalone `rich_card`s. `medium`/`short` only suit wide banners (≈ 2.4:1 / 3.5:1) with the subject kept in the central band.
- Carousels: keep `mediaHeight: medium` and supply ≈ 1.8:1 images (e.g. 1728×960). Don't use `tall` in carousels; some providers reject it.
- Square logos need their own padded 1.8:1 (carousel) or 1.5:1 (tall) card image; keep the square file for `brand.avatar`/`logo`.
- The Scenario editor's "RCS media crop" panel measures each card image against these ratios and dims what will be cropped; resolve anything shown in amber. `mediaHeight` also reaches the phone in Live RCS (`media_height`).

## Free text & triggers

The user's composer is always typable, not just when an `input` message is active. Whatever they type sends as an outgoing bubble. In Live RCS, the composer is available after the session starts; only RCS MENU requires a phone entry trigger. Live RCS flows started from the simulator do not wait for phone text. `triggers`
(top-level, sibling of `nodes`) are global keyword routes checked against
every free-text send, regardless of the current node:

```yaml
triggers:
  - keywords: ["cancel", "stop"]
    next: cancelled_node
  - keywords: ["help"]
    next: help_node
    set: { source: keyword }   # optional, like a Choice
```

A trigger fires when any of its `keywords` appears as a **whole word** in
the typed text (case-insensitive by default — set `caseSensitive: true` to
change that). Matching is on word boundaries, not raw substring: `cat`
won't match "category". Only use this for genuine "anytime" commands the
user might type unprompted (help, cancel, menu, restart) — it is NOT a
general intent-classifier; a real conversation still has to be driven by
authored nodes and their `actions`/`suggested_replies` choices, triggers
just add typed shortcuts into that same graph. If nothing matches (and no
`input` message is currently active either), the message just sends with
no automatic response — that's expected, not a bug to work around.

To accept a typed comment without analysing or storing it (e.g. a final
"anything to add?" survey question), set `freeTextNext: <node_id>` on the
node. While that node is current, any typed text sends as a bubble and moves
to that node — taking priority over `triggers`. Keep the chips as quick options.

## Presenter notes (`metadata.notes`)

Add `notes` under `metadata` to show short presenter bullets in the simulator's Scenario panel and in share-link views. The panel starts collapsed.

```yaml
metadata:
  notes:
    - "Entry: send VONAGE AIR as the whole message."
    - "Shortcut keywords work once the flow has started."
```

- Up to 20 bullets, each plain text of up to 300 characters.
- Notes never reach the phone or Live RCS. The customer-text audit skips them, so they can name triggers and branches freely.
- Use them for things the presenter needs: entry triggers, shortcut keywords, branches, and known limits.

## Node fields

| Field | Meaning |
|---|---|
| `id` | Unique identifier other nodes reference via `next`. |
| `messages` | Ordered list of messages/pseudo-messages played when the node is entered. |
| `actions` | Buttons shown once messages finish. Lighter-weight alternative to a `suggested_replies` message. Only attaches into the last message's own card/bubble when that message is a business `text` — see the warning below for every other case. Each item: `{ label, next?, set? }` (see "Choice" below). |
| `set` | Variables to assign unconditionally as soon as the node is entered: `{ key: value }`. |
| `condition` / `then` / `else` | Declarative branch: `condition: { variable, operator, value }`, `operator` one of `equals \| not_equals \| exists \| contains \| greater_than \| less_than`. Routes to `then` or `else`. |
| `next` | Automatic transition to another node once messages finish (used only when there's no `condition`/`actions`/inline-interactive message awaiting a tap). |
| `end` | Marks a deliberate end of the scenario (no `next` needed). |

Every node needs an outcome: `actions`, a `condition`, `next`, `end: true`,
or a message that's itself interactive (`suggested_replies`, `list`,
`input`). A node with none of these is a dead end.

> **Don't pair node-level `actions` with a `rich_card`/`carousel`/`list` as
> the last message.** `actions` only merges into the same card when the
> last message is business `text` (the same merge behavior a standalone
> `suggested_replies`/`suggested_actions` message gets — see the
> attachment rule below). After a `rich_card`/`carousel`/`list`, a node's
> `actions` instead render as a *separate* floating pill row below the
> card — a real WhatsApp/RCS message never has two independent button
> groups like that. If a `rich_card` needs one more button (e.g. a
> "Maybe later"/"Not now" option), add it to that message's own `actions`
> list instead (up to 3 on WhatsApp, 4 on RCS) — don't reach for the
> node-level field once the node already ends on a card.

## Templating

`{{variableName}}` is replaced with the current value of that variable
anywhere in a string field (recursively). Plain regex substitution, no
expression language, nothing is ever evaluated as code. Unknown/null
variables render as an empty string — don't rely on that, always declare
every variable you use under `variables:`.

## Text formatting (`**bold**` / `_italic_`)

Use these to make key facts scannable — a code, a price, a date, a status
word. They render in `text` messages, `rich_card`/`list` `description`/
`footer`, carousel card `subtitle`/`description`, and image/video
`caption`. **They do not render** in `title`/`header` fields, button/chip
labels, or `document` title/description — those stay plain text on the
real platform too, so don't put `**`/`_` markers there (they'll show up
as literal asterisks/underscores instead of being parsed). Don't nest
`**_like this_**` — the parser matches one marker type at a time and
won't recursively re-parse inside a captured token, so nested markup
renders as literal characters instead of both stylings applying.

## `Choice` — the lightweight interaction primitive

Used by node-level `actions`, `suggested_replies.options`, and `list` rows.
Always means "navigate to another node, optionally setting variables
first." No `type` field.

```yaml
label: "Track package"     # required, shown on the button
value: "track"              # optional, defaults to label
description: "..."           # optional (list rows only, shown as subtitle)
next: tracking               # optional — which node to go to
set: { intent: track }       # optional — variables to set before navigating
```

## `Action` — richer buttons (`suggested_actions`, and buttons on `rich_card`/carousel cards)

Discriminated by `type`:

```yaml
- type: reply            # in-flow navigation, same as Choice
  label: "Confirmed"
  next: next_node
  set: { confirmed: true }

- type: reply            # start a registered built-in RCS scenario
  label: "Open demo"
  startScenarioId: rcs-scenario-id

- type: open_url          # shows a simulated notice, no reply message sent
  label: "Pay now"
  url: "https://example.com/pay"
- type: open_url          # opens the page in a new browser tab
  label: "Pay now"
  url: "https://example.com/pay"
  target: external

- type: call               # simulates dialing, no reply message sent
  label: "Call support"
  phoneNumber: "{{supportPhone}}"

- type: payment            # opens a hosted checkout; continues at paid or cancelled
  label: "Pay {{total}}"
  merchant: "Acme Pizza"
  recipient: "Acme Pizza Pte Ltd"
  item: "Large pepperoni"
  amount: "{{total}}"
  currency: SGD
  reference: "{{orderId}}"
  details:
    - label: Delivery
      value: "Tonight, 7 pm"
  paid: order_confirmed
  cancelled: order_cancelled
```

A `reply` action may use `startScenarioId` instead of `next` to start a registered built-in RCS scenario immediately. The target must be a built-in RCS registry id; it is not an in-flow node reference, and `startScenarioId` and `next` are mutually exclusive.

The built-in RCS Demo Menu uses this action to route its authored cards. Custom scenarios are saved in browser `localStorage`, so they cannot safely populate that authored YAML menu; adding a custom scenario requires selecting it through the normal scenario controls instead.

`open_url` takes an optional `target`. Omit it to show the simulated "Opening link" notice, and no page opens. `target: external` opens the link in a new browser tab. `target: in_app` shows the page in a sheet inside the phone, with an "Open in browser" button. Many sites refuse to load inside a frame, so the sheet can stay blank for them. Only `http` and `https` links open. Other schemes show a "Link blocked" toast. The URL is checked after `{{variable}}` substitution. On Live RCS, the link goes to a real phone, which opens it itself, so `target` affects only the simulator.
Internals of the `target` behavior, with file paths and gotchas, are in [OPEN_URL.md](OPEN_URL.md).
`location`/`calendar`/`custom` action types also exist but have no real
WhatsApp/RCS button-type equivalent — prefer `reply`/`open_url`/`call`.

### Payment actions

`payment` is a button that opens a hosted checkout page on the server. The customer pays on a fake card form, and the scenario continues at `paid` or `cancelled`. It works in the simulator and in Live RCS. The button is a simulator extension: Live sends it as an `open_url` link to the checkout page.

Fields:

- `merchant`, `recipient`, `item`: text, up to 80, 80, and 120 characters.
- `amount`: a positive number with up to 2 decimals. `currency`: a 3-letter code such as `SGD`.
- `reference` (optional, up to 64 characters) and `details` (optional, up to 6 `label`/`value` rows).
- `paid` and `cancelled`: node ids to continue to. Both must exist.

Text fields accept `{{variables}}`. After a result, the scenario can read `{{paymentId}}` (the receipt, such as `PAY-1A2B3C4D5E`) and `{{paymentStatus}}` (`paid`, `cancelled`, or `expired`).

The scenario continues at `cancelled` when the customer cancels, closes the page, or the checkout expires after 15 minutes. A declined card keeps the checkout open for a retry.

Test cards: `4242 4242 4242 4242` is approved, `4000 0000 0000 0002` is declined, and `4000 0027 6000 3184` asks for the one-time code `123456`. Other valid numbers are approved.

Live RCS allows one `payment` action per node, and that node cannot also set `next` or `condition`. Hosting, storage, and the Live flow are described in [PAYMENT_CHECKOUT.md](PAYMENT_CHECKOUT.md).

## Message types

Every message supports: `sender` (`business` default, or `user`), `id`,
`delayMs`, `typingMs`, `showTyping` — omit unless you need to override a
default.

### Official types (prefer these — each maps to a real WhatsApp and/or RCS payload)

**`text`** — official on both.
```yaml
- type: text
  text: "Hi {{customerName}}! Your order has shipped."
```

**`image` / `video` / `document`** — official on both.
```yaml
- type: document
  filename: "Receipt-{{orderNumber}}.pdf"
  title: "Order receipt"
  fileType: PDF
```

**`rich_card`** — official (WhatsApp interactive message; RCS rich card). On RCS, title and description are capped at 200 and 2,000 characters, and card-owned suggestions/actions allow up to **4**. RCS rich cards have no dedicated `header` or `footer` fields. On WhatsApp, use up to 3 buttons plus the optional header/footer rules below:
- `header` (text, max 60 chars) **or** `image` (media) — never both. A real
  WhatsApp interactive message has one header type; setting both fails
  validation.
- `footer` (text, max 60 chars) — small text below the body, above the
  buttons.
- RCS has no dedicated header/footer fields at all (a rich card there is
  just title + description + media + suggestions), so `header`/`footer`
  only render on the WhatsApp channel — don't rely on them for RCS-only
  content.
```yaml
- type: rich_card
  image: "/assets/ecommerce/package.svg"
  title: "On its way"
  description: "Estimated arrival: {{eta}}"
  footer: "Questions? Reply to this chat."
  actions:
    - type: reply
      label: "Track package"
      next: tracking
```

**`carousel`** — official (WhatsApp Carousel Template, 2 buttons/card max; RCS carousel, 4 buttons/card max, 2–10 cards).
```yaml
- type: carousel
  cards:
    - id: seat-21a
      image: "/assets/singapore-airlines/seat-window.png"
      title: "21A"
      subtitle: "Window seat"
      price: "SGD 0"
      badges: [Available]
      actions:
        - type: reply
          label: "Select 21A"
          set: { seat: 21A }
          next: seat_selected
```

**`suggested_replies`** — official (WhatsApp reply buttons, max **3**; RCS suggestion chips, max **11**).
```yaml
- type: suggested_replies
  options:
    - label: "Yes"
      next: confirmed
    - label: "No"
      next: cancelled
```

**`suggested_actions`** — official for `reply`/`open_url` (WhatsApp max **3**; RCS suggestion chip lists max **11**; RCS card-owned actions max **4**).
```yaml
- type: suggested_actions
  actions:
    - type: call
      label: "Call support"
      phoneNumber: "{{supportPhone}}"
```

> **Critical attachment rule** — a WhatsApp interactive message can never be
> buttons with no body text. Whenever a `suggested_replies`/`suggested_actions`
> message follows a **business `text`** message in the same node, it
> automatically renders attached to it (no separate message needed on the
> real platform). **Always put a short `text` message immediately before**
> any `suggested_replies`/`suggested_actions` unless the immediately
> preceding message is already a `rich_card`/`carousel`/`image`/`video`/`document`
> (RCS allows chips to attach to any of those; WhatsApp specifically needs
> text — the app's validator hard-rejects a standalone
> `suggested_replies`/`suggested_actions` with nothing usable before it, so
> don't ever open a node with one of these as the first message).

**`list`** — official on WhatsApp only (native list picker, max 10 rows total across sections, 24-char row titles). Also supports an optional text-only `header` and `footer` (max 60 chars each, same as `rich_card` — but unlike `rich_card`, a list header can only be text, never media). RCS has no list type — don't rely on `list` for RCS-only content, it falls back to a stacked rich card there.
```yaml
- type: list
  header: "Delivery options"
  title: "Choose an option"
  footer: "Prices include tax"
  buttonLabel: "View options"
  sections:
    - title: "Popular"
      rows:
        - id: opt1
          title: "Option 1"
          description: "..."
          next: opt1_selected
```

**`location`** — official on both.
```yaml
- type: location
  label: "Riverside Bistro"
  address: "123 River Rd"
```

**`product_catalog`** — official on WhatsApp only (multi-product message); falls back to a scrollable card row on RCS.
```yaml
- type: product_catalog
  title: "Accessories"
  products:
    - id: case
      image: "/assets/ecommerce/package.svg"
      title: "Case"
      price: "$14.99"
```

**`whatsapp_flow`** — official, WhatsApp-only by definition (embedded WhatsApp Flow placeholder).

**`input`** — official on WhatsApp. Doesn't claim any special wire format —
it renders as a plain text bubble ("prompt with body text, then capture the
next free-text reply as this value"), which is exactly how a real WhatsApp
bot already has to handle typed replies. Use this for any "user types a
value" step, **including one-time-code entry with validation** — it's the
real-platform-accurate alternative to the simulator-only `otp` type below
(same typed-code / wrong-value-error / retry-loop behavior via a `condition`
node reading the captured variable, no fake segmented-digit-box UI).
```yaml
- type: input
  inputType: numeric
  placeholder: "Enter the 4-digit code we sent you."
  submitLabel: "Verify"
  variable: enteredCode
  next: check_code
```

**`system_action`** — not a real platform message at all; a local simulator notice (e.g. "Boarding pass downloaded"). `action` is one of `download | wallet | open_url | copy | calendar | generic`.

**`typing`** / **`delay`** — pseudo-messages, never stored in history. `typing` shows the indicator for `duration` ms; `delay` pauses silently.

### Simulator-only types — never use these unless explicitly asked for that exact UI

`flight_card`, `boarding_pass`, `otp`, `payment_request`, and
`calendar_event` have **no official WhatsApp/RCS payload equivalent at
all** — they're simulator conveniences with an honest fallback note in the
app (a visible "not officially supported" warning), not real platform
features. **Default to the real primitive instead, every time:**
- Boarding pass → `document` (PDF) + `text` summary + `suggested_replies`.
- One-time code (typed and validated) → `input` (see above), **not** `otp`.
  If you only need to *display* a code with no entry step, plain `text` is
  even closer to WhatsApp's real pattern (an Authentication Template: fixed
  text + a "Copy code" button, never a code-entry UI).
- Payment request → `rich_card` with an `open_url` button to a payment link.
- Calendar invite → `text` + a `suggested_replies` "Add to calendar" option.

Do not reach for one of these 5 types unless the user explicitly names that
exact invented UI (e.g. "I want the segmented OTP entry screen with a
Verify button inside the bubble") — a generic request like "add an OTP
step" or "verify the user's identity with a code" must use `input`, not
`otp`.

## Real platform limits (hard-enforced — violating these fails validation entirely)

| Limit | WhatsApp | RCS |
|---|---|---|
| Suggestions below text/media (`suggested_replies` or `suggested_actions`) | 3 | 11 |
| Suggestions inside one rich-card/card | 3 | 4 |
| Carousel cards | up to 10 | 2–10 (1 card is invalid — use a standalone `rich_card` instead) |
| Buttons per carousel card | 2 | 4 |
| List rows (total, all sections) | 10 | — (no native list) |
| `rich_card` header type | text OR `image`, never both | n/a (no header field) |

WhatsApp header/footer/label/title *character length* limits (e.g. the
60-char header/footer cap above) are live soft warnings in the visual
simulator. RCS text/card lengths and cardinality are hard-checked for an RCS
flow; see the canonical rules and enforcement notes in
[`docs/RCS_SPEC_REFERENCE.md`](RCS_SPEC_REFERENCE.md).

## Worked example

```yaml
version: "1.0"
metadata:
  id: pizza-order-tracker
  name: "Pizza order tracker"
  description: "Order confirmation through delivery tracking."
  channel: whatsapp
  tags: [food, delivery, demo]
brand:
  name: "Mario's Pizza"
  verified: true
defaults:
  messageDelayMs: 500
  typingDurationMs: 800
variables:
  customerName: Jordan
  orderNumber: "MP-4821"
  eta: "25-35 min"
start: confirmed
nodes:
  - id: confirmed
    messages:
      - type: text
        text: "Thanks {{customerName}}! Order {{orderNumber}} is confirmed."
      - type: rich_card
        image: "/assets/ecommerce/package.svg"
        title: "Order confirmed"
        description: "Estimated delivery: {{eta}}"
        actions:
          - type: reply
            label: "Track order"
            next: tracking
    actions:
      - label: "Need help?"
        next: help

  - id: tracking
    messages:
      - type: text
        text: "Your order is being prepared and will arrive in {{eta}}."
      - type: suggested_replies
        options:
          - label: "Done"
            next: done

  - id: help
    messages:
      - type: text
        text: "Need a hand with order {{orderNumber}}?"
      - type: suggested_actions
        actions:
          - type: call
            label: "Call the store"
            phoneNumber: "+1-555-0100"
    actions:
      - label: "Back"
        next: confirmed

  - id: done
    messages:
      - type: text
        text: "Enjoy your meal, {{customerName}}!"
    end: true
```

## Before you output

- Every `next` must reference a node `id` that actually exists.
- Every node needs an outcome (`actions`, `condition`+`then`, `next`, `end: true`, or an inline-interactive message).
- Every `suggested_replies`/`suggested_actions` message needs a real preceding body message in the same node (see the attachment rule above) — this is the single most common validation failure.
- Stay within the real platform limits table above.
- Prefer official types; only reach for a simulator-only type if asked.
