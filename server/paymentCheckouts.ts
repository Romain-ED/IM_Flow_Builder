import { createHash, randomBytes } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { authorizeCard, checkChallengeCode, validateCard, type CardField } from './fakePaymentProvider.js'
import { resolvePaymentStore } from './paymentStore.js'
import { clientIp, createRateLimiter } from './shareLinks.js'
import type { ShareStore } from './shareStore.js'
import type {
  CheckoutDisplay,
  CheckoutRecord,
  CheckoutSource,
  CheckoutStatus,
  Env,
  Json,
  LiveCheckoutInput,
  LiveCheckoutPort,
} from './types.js'

/**
 * Hosted checkout pages and their JSON API.
 *
 *   POST /api/payments                 create a checkout from the simulator  -> { token, checkoutPath, expiresAt }
 *   GET  /api/payments/<token>         read the status                       -> { status, receiptId, expiresAt }
 *   POST /api/payments/<token>/cancel  cancel a pending checkout              -> { status }
 *   GET  /pay/<token>                  checkout page (server-rendered)
 *   POST /pay/<token>/submit           card form; redirects with 303
 *   POST /pay/<token>/challenge        one-time code for 3-D Secure; redirects with 303
 *   POST /pay/<token>/cancel           cancel from the page; redirects with 303
 *   GET  /pay/<token>/result           receipt, cancellation, or expiry
 *
 * SECURITY:
 * - The token is 32 random bytes. Only its SHA-256 is stored, so a dump of the
 *   store cannot be used to pay or cancel a checkout.
 * - Pages are public (no sign-in), so every scenario-provided string is escaped
 *   and length-capped, and every page sends a strict Content-Security-Policy.
 * - Card numbers, expiry, and CVC are checked and then discarded. They are never
 *   stored or logged.
 * - Each checkout settles once. A claim counter (atomic `increment`) lets only one
 *   request move it to paid, cancelled, or expired, even under concurrent requests.
 * - Declined cards keep the checkout pending so the customer can retry.
 */

export const CHECKOUT_TTL_MS = 15 * 60_000
const CHALLENGE_TTL_MS = 5 * 60_000
const MAX_CHECKOUTS = 20_000
const MAX_DETAILS = 6
const MAX_CHALLENGE_ATTEMPTS = 5
const MAX_JSON_BYTES = 16_384
const MAX_FORM_BYTES = 4_096
const DEFAULT_LIMITS = {
  create: { max: 60, windowMs: 10 * 60_000 },
  /** The simulator polls the status every 2.5 seconds, so reads need a much larger budget. */
  read: { max: 1_200, windowMs: 10 * 60_000 },
  submit: { max: 60, windowMs: 10 * 60_000 },
}

/** Only this script runs on the checkout page. Its hash is in the CSP, so no other inline script can run. */
const CHECKOUT_SCRIPT =
  "document.addEventListener('input',function(e){var t=e.target;if(t&&t.id==='card-number'){var d=t.value.replace(/\\D/g,'').slice(0,19);t.value=d.replace(/(.{4})/g,'$1 ').trim()}});"
const SCRIPT_HASH = createHash('sha256').update(CHECKOUT_SCRIPT).digest('base64')
const PAGE_CSP = [
  "default-src 'none'",
  "style-src 'unsafe-inline'",
  `script-src 'sha256-${SCRIPT_HASH}'`,
  "form-action 'self'",
  "frame-ancestors 'self'",
  "base-uri 'none'",
].join('; ')

const STYLE = `
*{box-sizing:border-box}
body{margin:0;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;font-size:15px;line-height:1.4;background:#f4f6f8;color:#1f2933}
.wrap{max-width:420px;margin:0 auto;padding:16px}
.banner{background:#fff7e0;border:1px solid #f1d28a;color:#6b4e00;border-radius:8px;padding:8px 10px;font-size:13px;margin-bottom:12px}
.card{background:#fff;border-radius:12px;padding:20px;box-shadow:0 1px 3px rgba(0,0,0,.08)}
.merchant{font-weight:600;font-size:16px}
.amount{font-size:28px;font-weight:700;margin:8px 0 2px}
.muted{color:#66768a;font-size:13px}
.lines{list-style:none;padding:0;margin:12px 0;border-top:1px solid #e4e8ee}
.lines li{display:flex;justify-content:space-between;gap:12px;padding:8px 0;border-bottom:1px solid #e4e8ee;font-size:14px}
label{display:block;font-size:13px;color:#425466;margin:12px 0 4px}
input{width:100%;padding:10px 12px;border:1px solid #c9d2dc;border-radius:8px;font:inherit}
.row{display:flex;gap:12px}
.row>div{flex:1}
button{font:inherit;cursor:pointer}
button.pay{width:100%;margin-top:18px;padding:12px;border:0;border-radius:8px;background:#0b57d0;color:#fff;font-weight:600}
button.link{background:none;border:0;color:#0b57d0;padding:12px 0 0;width:100%}
.error{background:#fdecec;color:#8a1c1c;border-radius:8px;padding:8px 10px;margin-top:12px;font-size:13px}
.ok{color:#137333;font-size:20px;font-weight:600;margin:0 0 8px}
.fail{color:#b3261e;font-size:20px;font-weight:600;margin:0 0 8px}
details{margin-top:14px}
summary{font-size:13px;color:#425466;cursor:pointer}
table.receipt{width:100%;border-collapse:collapse;margin-top:8px}
table.receipt td{padding:6px 0;font-size:14px;border-bottom:1px solid #e4e8ee;vertical-align:top}
table.receipt td:last-child{text-align:right}
`

const HTML_ESCAPES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }

export function escapeHtml(value: unknown): string {
  return String(value ?? '').replace(/[&<>"']/g, (char) => HTML_ESCAPES[char] ?? char)
}

/** Raised for scenario data that cannot be shown as a checkout. The message is safe to show to the author. */
export class CheckoutInputError extends Error {}
class CheckoutCapacityError extends Error {}
class BodyTooLargeError extends Error {}

function cleanText(value: unknown, max: number, field: string, required = true): string {
  if (value !== undefined && value !== null && typeof value !== 'string' && typeof value !== 'number') {
    throw new CheckoutInputError(`${field} must be text.`)
  }
  // Replace control characters so a value cannot break the page layout or inject line breaks.
  const text = String(value ?? '').replace(/\p{Cc}/gu, ' ').replace(/\s+/g, ' ').trim()
  if (required && !text) throw new CheckoutInputError(`${field} is required.`)
  if (text.length > max) throw new CheckoutInputError(`${field} must be ${max} characters or fewer.`)
  return text
}

function normalizeAmount(value: unknown): string {
  const text = typeof value === 'number' ? String(value) : typeof value === 'string' ? value.trim() : ''
  if (!/^\d{1,7}(\.\d{1,2})?$/.test(text) || Number(text) <= 0) {
    throw new CheckoutInputError('amount must be a positive number with up to 2 decimals.')
  }
  return Number(text).toFixed(2)
}

/** Validates scenario-provided checkout data and returns the display values stored with the checkout. */
export function normalizeCheckoutDisplay(input: Json): CheckoutDisplay {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new CheckoutInputError('Checkout data must be an object.')
  const currency = typeof input.currency === 'string' ? input.currency.trim().toUpperCase() : ''
  if (!/^[A-Z]{3}$/.test(currency)) throw new CheckoutInputError('currency must be a 3-letter code such as SGD.')
  const detailRows: unknown = input.details ?? []
  if (!Array.isArray(detailRows) || detailRows.length > MAX_DETAILS) {
    throw new CheckoutInputError(`details must be a list of at most ${MAX_DETAILS} rows.`)
  }
  const details = detailRows.map((row: Json) => {
    if (!row || typeof row !== 'object') throw new CheckoutInputError('Each detail must have a label and a value.')
    return { label: cleanText(row.label, 40, 'detail label'), value: cleanText(row.value, 120, 'detail value') }
  })
  return {
    merchant: cleanText(input.merchant, 80, 'merchant'),
    recipient: cleanText(input.recipient, 80, 'recipient'),
    item: cleanText(input.item, 120, 'item'),
    amount: normalizeAmount(input.amount),
    currency,
    reference: cleanText(input.reference, 64, 'reference', false) || null,
    details,
  }
}

/** Live links go to the customer's phone, so they must use HTTPS (or local HTTP for development). */
function publicOrigin(value: string): string {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    throw new CheckoutInputError('Live RCS payment links need a valid public base URL.')
  }
  const localHttp = url.protocol === 'http:' && (url.hostname === 'localhost' || url.hostname === '127.0.0.1')
  if (url.protocol !== 'https:' && !localHttp) throw new CheckoutInputError('Live RCS payment links need an HTTPS public base URL.')
  return url.origin
}

function readLimitedBody(request: IncomingMessage, maxBytes: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const declared = Number(request.headers['content-length'])
    if (Number.isFinite(declared) && declared > maxBytes) {
      reject(new BodyTooLargeError())
      return
    }
    const chunks: Buffer[] = []
    let length = 0
    request.on('data', (chunk: Buffer) => {
      length += chunk.length
      if (length > maxBytes) {
        reject(new BodyTooLargeError())
        return
      }
      chunks.push(chunk)
    })
    request.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    request.on('error', reject)
  })
}

function money(display: CheckoutDisplay): string {
  return `${display.currency} ${display.amount}`
}

function layout(title: string, body: string, withScript = false): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<title>${escapeHtml(title)}</title>
<style>${STYLE}</style>
</head>
<body>
<main class="wrap">${body}</main>
${withScript ? `<script>${CHECKOUT_SCRIPT}</script>` : ''}
</body>
</html>`
}

const BANNER = '<div class="banner"><strong>Simulation.</strong> No money moves. Do not enter real card details.</div>'

function errorBlock(message: string | undefined): string {
  return message ? `<div class="error" role="alert">${escapeHtml(message)}</div>` : ''
}

interface CheckoutView {
  error?: string
  name?: string
  expiry?: string
}

function checkoutBody(token: string, record: CheckoutRecord, view: CheckoutView = {}): string {
  const d = record.display
  const details = d.details
    .map((row) => `<li><span class="muted">${escapeHtml(row.label)}</span><span>${escapeHtml(row.value)}</span></li>`)
    .join('')
  const reference = d.reference ? `<li><span class="muted">Reference</span><span>${escapeHtml(d.reference)}</span></li>` : ''
  return `${BANNER}
<div class="card">
  <div class="merchant">${escapeHtml(d.merchant)}</div>
  <div class="muted">Pay to ${escapeHtml(d.recipient)}</div>
  <div class="amount">${escapeHtml(money(d))}</div>
  <ul class="lines">
    <li><span>${escapeHtml(d.item)}</span></li>
    ${details}
    ${reference}
  </ul>
  ${errorBlock(view.error)}
  <form method="post" action="/pay/${escapeHtml(token)}/submit">
    <label for="card-name">Name on card</label>
    <input id="card-name" name="name" autocomplete="cc-name" maxlength="80" value="${escapeHtml(view.name ?? '')}" required>
    <label for="card-number">Card number</label>
    <input id="card-number" name="number" inputmode="numeric" autocomplete="cc-number" placeholder="1234 1234 1234 1234" maxlength="23" required>
    <div class="row">
      <div>
        <label for="card-expiry">Expiry</label>
        <input id="card-expiry" name="expiry" autocomplete="cc-exp" placeholder="MM/YY" maxlength="7" value="${escapeHtml(view.expiry ?? '')}" required>
      </div>
      <div>
        <label for="card-cvc">Security code</label>
        <input id="card-cvc" name="cvc" inputmode="numeric" autocomplete="cc-csc" placeholder="CVC" maxlength="4" required>
      </div>
    </div>
    <button class="pay" type="submit">Pay ${escapeHtml(money(d))}</button>
  </form>
  <form method="post" action="/pay/${escapeHtml(token)}/cancel">
    <button class="link" type="submit">Cancel and return to ${escapeHtml(d.merchant)}</button>
  </form>
  <details>
    <summary>Test card numbers</summary>
    <p class="muted">4242 4242 4242 4242 is approved. 4000 0000 0000 0002 is declined. 4000 0027 6000 3184 asks for a one-time code, which is 123456.</p>
  </details>
</div>`
}

function challengeBody(token: string, record: CheckoutRecord, error?: string): string {
  const d = record.display
  return `${BANNER}
<div class="card">
  <div class="merchant">Verify your payment</div>
  <div class="muted">${escapeHtml(d.merchant)} needs a one-time code to approve ${escapeHtml(money(d))}.</div>
  <p>Simulation: the one-time code is <strong>123456</strong>.</p>
  ${errorBlock(error)}
  <form method="post" action="/pay/${escapeHtml(token)}/challenge">
    <label for="otp-code">One-time code</label>
    <input id="otp-code" name="code" inputmode="numeric" autocomplete="one-time-code" maxlength="6" required>
    <button class="pay" type="submit">Verify and pay</button>
  </form>
  <form method="post" action="/pay/${escapeHtml(token)}/cancel">
    <button class="link" type="submit">Cancel and return to ${escapeHtml(d.merchant)}</button>
  </form>
</div>`
}

function resultBody(record: CheckoutRecord): string {
  const d = record.display
  if (record.status === 'paid') {
    return `${BANNER}
<div class="card">
  <p class="ok">Payment successful</p>
  <table class="receipt">
    <tr><td>Receipt</td><td>${escapeHtml(record.receiptId)}</td></tr>
    <tr><td>Paid to</td><td>${escapeHtml(d.recipient)}</td></tr>
    <tr><td>Merchant</td><td>${escapeHtml(d.merchant)}</td></tr>
    <tr><td>Item</td><td>${escapeHtml(d.item)}</td></tr>
    <tr><td>Amount</td><td>${escapeHtml(money(d))}</td></tr>
    ${d.reference ? `<tr><td>Reference</td><td>${escapeHtml(d.reference)}</td></tr>` : ''}
    <tr><td>Date</td><td>${escapeHtml(new Date(record.settledAt ?? record.createdAt).toUTCString())}</td></tr>
  </table>
  <p class="muted">You can close this page.</p>
</div>`
  }
  if (record.status === 'cancelled') {
    return `${BANNER}
<div class="card">
  <p class="fail">Payment cancelled</p>
  <p class="muted">No money moved. You can close this page.</p>
</div>`
  }
  return `${BANNER}
<div class="card">
  <p class="fail">This checkout has expired</p>
  <p class="muted">Start the payment again from the conversation.</p>
</div>`
}

function notFoundBody(): string {
  return `<div class="card"><p class="fail">Checkout not found</p><p class="muted">This payment link is not valid or has been removed.</p></div>`
}

const PAGE_HEADERS = {
  'Content-Type': 'text/html; charset=utf-8',
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  'X-Robots-Tag': 'noindex, nofollow',
  'Referrer-Policy': 'no-referrer',
  'Content-Security-Policy': PAGE_CSP,
}

function sendHtml(response: ServerResponse, statusCode: number, html: string, extraHeaders: Record<string, string> = {}) {
  response.writeHead(statusCode, { ...PAGE_HEADERS, ...extraHeaders })
  response.end(html)
}

function redirectTo(response: ServerResponse, location: string) {
  response.writeHead(303, { ...PAGE_HEADERS, Location: location })
  response.end()
}

function sendJson(response: ServerResponse, statusCode: number, body: unknown, extraHeaders: Record<string, string> = {}) {
  response.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'no-store',
    'Content-Security-Policy': "default-src 'none'",
    ...extraHeaders,
  })
  response.end(JSON.stringify(body))
}

function sendJsonError(response: ServerResponse, statusCode: number, code: string, message: string, extraHeaders?: Record<string, string>) {
  sendJson(response, statusCode, { error: { code, message } }, extraHeaders)
}

export interface PaymentCheckoutsOptions {
  env?: Env
  /** Checkout store; resolved from env when omitted. `null` disables checkouts. */
  store?: ShareStore | null
  limits?: Partial<typeof DEFAULT_LIMITS>
  now?: () => number
  /** Called once per checkout, after it moves to paid, cancelled, or expired. */
  onSettled?: (record: CheckoutRecord) => Promise<void> | void
}

export interface PaymentCheckouts extends LiveCheckoutPort {
  /** Returns true when the request was for /api/payments or /pay and has been answered. */
  handle(request: IncomingMessage, response: ServerResponse, url: URL): Promise<boolean>
}

export function createPaymentCheckouts({ env = process.env, store, limits = {}, now = Date.now, onSettled }: PaymentCheckoutsOptions = {}): PaymentCheckouts {
  const config = { ...DEFAULT_LIMITS, ...limits }
  const hit = createRateLimiter(now)
  let resolvedStore: ShareStore | null | undefined = store
  let storeResolved = store !== undefined

  function getStore(): ShareStore | null {
    if (!storeResolved) {
      resolvedStore = resolvePaymentStore(env)
      storeResolved = true
    }
    return resolvedStore ?? null
  }

  const recordKey = (checkoutKey: string) => `c:${checkoutKey}`
  const hashToken = (token: string) => createHash('sha256').update(token).digest('hex')

  async function readRecord(s: ShareStore, checkoutKey: string): Promise<CheckoutRecord | null> {
    const raw = await s.get(recordKey(checkoutKey))
    if (!raw) return null
    try {
      return JSON.parse(raw) as CheckoutRecord
    } catch {
      return null
    }
  }

  /** Moves a pending checkout to its final status. Only the first caller wins; others get the current record. */
  async function settle(s: ShareStore, record: CheckoutRecord, status: Exclude<CheckoutStatus, 'pending'>): Promise<CheckoutRecord> {
    const claim = await s.increment(`claim:${record.checkoutKey}`, 1)
    if (claim !== 1) return (await readRecord(s, record.checkoutKey)) ?? record
    const updated: CheckoutRecord = { ...record, status, settledAt: new Date(now()).toISOString() }
    await s.set(recordKey(record.checkoutKey), JSON.stringify(updated))
    try {
      await onSettled?.(updated)
    } catch (error) {
      console.error('payment settlement hook failed:', error instanceof Error ? error.message : error)
    }
    return updated
  }

  /** Reads a checkout and expires it when its time has run out. */
  async function current(s: ShareStore, checkoutKey: string): Promise<CheckoutRecord | null> {
    const record = await readRecord(s, checkoutKey)
    if (!record) return null
    if (record.status === 'pending' && now() >= Date.parse(record.expiresAt)) return settle(s, record, 'expired')
    return record
  }

  async function insert(s: ShareStore, display: CheckoutDisplay, source: CheckoutSource): Promise<{ token: string; record: CheckoutRecord }> {
    const count = await s.increment('count', 1)
    if (count > MAX_CHECKOUTS) {
      await s.decrement('count', 1)
      throw new CheckoutCapacityError('Payment checkouts are temporarily unavailable.')
    }
    const token = randomBytes(32).toString('base64url')
    const createdAt = new Date(now())
    const record: CheckoutRecord = {
      checkoutKey: hashToken(token),
      receiptId: `PAY-${randomBytes(5).toString('hex').toUpperCase()}`,
      status: 'pending',
      createdAt: createdAt.toISOString(),
      expiresAt: new Date(createdAt.getTime() + CHECKOUT_TTL_MS).toISOString(),
      settledAt: null,
      display,
      source,
    }
    await s.set(recordKey(record.checkoutKey), JSON.stringify(record))
    return { token, record }
  }

  async function handleCreate(request: IncomingMessage, response: ServerResponse, s: ShareStore) {
    if (!/^application\/json\b/i.test(String(request.headers['content-type'] ?? ''))) {
      return sendJsonError(response, 415, 'PAYMENT_BAD_REQUEST', 'Content-Type must be application/json.')
    }
    try {
      const body = await readLimitedBody(request, MAX_JSON_BYTES)
      const display = normalizeCheckoutDisplay(JSON.parse(body))
      const { token, record } = await insert(s, display, { kind: 'simulator' })
      return sendJson(response, 201, { token, checkoutPath: `/pay/${token}`, expiresAt: record.expiresAt, status: record.status })
    } catch (error) {
      if (error instanceof BodyTooLargeError) return sendJsonError(response, 413, 'PAYMENT_TOO_LARGE', 'The checkout data is too large.')
      if (error instanceof SyntaxError) return sendJsonError(response, 400, 'PAYMENT_BAD_REQUEST', 'Request body must be valid JSON.')
      if (error instanceof CheckoutInputError) return sendJsonError(response, 400, 'PAYMENT_BAD_REQUEST', error.message)
      if (error instanceof CheckoutCapacityError) return sendJsonError(response, 507, 'PAYMENT_STORAGE_FULL', error.message)
      throw error
    }
  }

  async function handleApi(request: IncomingMessage, response: ServerResponse, url: URL, s: ShareStore) {
    const match = /^\/api\/payments(?:\/([A-Za-z0-9_-]{32,64})(\/cancel)?)?$/.exec(url.pathname)
    if (!match) return sendJsonError(response, 404, 'PAYMENT_NOT_FOUND', 'Not found.')
    const [, token, cancelPath] = match
    const ip = clientIp(request)

    if (!token) {
      if (request.method !== 'POST') return sendJsonError(response, 405, 'PAYMENT_METHOD_NOT_ALLOWED', 'Method not allowed.', { Allow: 'POST' })
      const retryAfter = hit('create', ip, config.create)
      if (retryAfter) return sendJsonError(response, 429, 'PAYMENT_RATE_LIMITED', 'Too many requests. Try again later.', { 'Retry-After': String(retryAfter) })
      return handleCreate(request, response, s)
    }

    const record = await current(s, hashToken(token))
    if (!record) return sendJsonError(response, 404, 'PAYMENT_NOT_FOUND', 'Checkout not found.')

    if (cancelPath) {
      if (request.method !== 'POST') return sendJsonError(response, 405, 'PAYMENT_METHOD_NOT_ALLOWED', 'Method not allowed.', { Allow: 'POST' })
      const retryAfter = hit('submit', ip, config.submit)
      if (retryAfter) return sendJsonError(response, 429, 'PAYMENT_RATE_LIMITED', 'Too many requests. Try again later.', { 'Retry-After': String(retryAfter) })
      const settled = record.status === 'pending' ? await settle(s, record, 'cancelled') : record
      return sendJson(response, 200, { status: settled.status, receiptId: settled.receiptId })
    }

    if (request.method !== 'GET') return sendJsonError(response, 405, 'PAYMENT_METHOD_NOT_ALLOWED', 'Method not allowed.', { Allow: 'GET, HEAD' })
    const retryAfter = hit('read', ip, config.read)
    if (retryAfter) return sendJsonError(response, 429, 'PAYMENT_RATE_LIMITED', 'Too many requests. Try again later.', { 'Retry-After': String(retryAfter) })
    return sendJson(response, 200, { status: record.status, receiptId: record.receiptId, expiresAt: record.expiresAt })
  }

  function formValue(fields: URLSearchParams, name: string, max: number): string {
    return (fields.get(name) ?? '').slice(0, max)
  }

  async function handleSubmit(token: string, request: IncomingMessage, response: ServerResponse, s: ShareStore) {
    const checkoutKey = hashToken(token)
    const record = await current(s, checkoutKey)
    if (!record) return sendHtml(response, 404, layout('Checkout not found', notFoundBody()))
    if (record.status !== 'pending') return redirectTo(response, `/pay/${token}/result`)

    const fields = new URLSearchParams(await readLimitedBody(request, MAX_FORM_BYTES))
    const name = formValue(fields, 'name', 80)
    const expiry = formValue(fields, 'expiry', 9)
    const card = { number: formValue(fields, 'number', 30), name, expiry, cvc: formValue(fields, 'cvc', 6) }
    const check = validateCard(card, new Date(now()))
    if (!check.ok) {
      const fieldMessage: Record<CardField, string> = { number: 'Card number', name: 'Name on card', expiry: 'Expiry', cvc: 'Security code' }
      const error = `${fieldMessage[check.field]}: ${check.message}`
      return sendHtml(response, 200, layout(`Pay ${record.display.merchant}`, checkoutBody(token, record, { error, name, expiry }), true))
    }

    const decision = authorizeCard(card.number)
    if (decision.status === 'declined') {
      return sendHtml(response, 200, layout(`Pay ${record.display.merchant}`, checkoutBody(token, record, { error: decision.reason, name, expiry }), true))
    }
    if (decision.status === 'challenge') {
      // Remember that this checkout needs a one-time code. The card data itself is not kept.
      await s.set(`ch:${checkoutKey}`, JSON.stringify({ expiresAt: now() + CHALLENGE_TTL_MS }))
      await s.set(`ot:${checkoutKey}`, '0')
      return sendHtml(response, 200, layout('Verify your payment', challengeBody(token, record)))
    }
    await settle(s, record, 'paid')
    return redirectTo(response, `/pay/${token}/result`)
  }

  async function handleChallenge(token: string, request: IncomingMessage, response: ServerResponse, s: ShareStore) {
    const checkoutKey = hashToken(token)
    const record = await current(s, checkoutKey)
    if (!record) return sendHtml(response, 404, layout('Checkout not found', notFoundBody()))
    if (record.status !== 'pending') return redirectTo(response, `/pay/${token}/result`)

    const marker = await s.get(`ch:${checkoutKey}`)
    const pending = marker ? (JSON.parse(marker) as { expiresAt: number }) : null
    if (!pending || now() >= pending.expiresAt) {
      return sendHtml(response, 200, layout(`Pay ${record.display.merchant}`, checkoutBody(token, record, { error: 'Verification expired. Enter your card details again.' }), true))
    }
    const attempts = Number(await s.increment(`ot:${checkoutKey}`, 1))
    if (attempts > MAX_CHALLENGE_ATTEMPTS) {
      await s.set(`ch:${checkoutKey}`, '')
      return sendHtml(response, 200, layout(`Pay ${record.display.merchant}`, checkoutBody(token, record, { error: 'Too many incorrect codes. Enter your card details again.' }), true))
    }
    const fields = new URLSearchParams(await readLimitedBody(request, MAX_FORM_BYTES))
    if (!checkChallengeCode((fields.get('code') ?? '').slice(0, 6))) {
      const error = `The code is incorrect. Attempt ${attempts} of ${MAX_CHALLENGE_ATTEMPTS}.`
      return sendHtml(response, 200, layout('Verify your payment', challengeBody(token, record, error)))
    }
    await settle(s, record, 'paid')
    return redirectTo(response, `/pay/${token}/result`)
  }

  async function handlePage(request: IncomingMessage, response: ServerResponse, url: URL, s: ShareStore) {
    const match = /^\/pay\/([A-Za-z0-9_-]{32,64})(?:\/(submit|challenge|cancel|result))?$/.exec(url.pathname)
    if (!match) return sendHtml(response, 404, layout('Checkout not found', notFoundBody()))
    const [, token, action = 'checkout'] = match
    const isPost = action === 'submit' || action === 'challenge' || action === 'cancel'
    if ((isPost && request.method !== 'POST') || (!isPost && request.method !== 'GET')) {
      response.writeHead(405, { Allow: isPost ? 'POST' : 'GET', 'Content-Type': 'text/plain; charset=utf-8' })
      return response.end('Method Not Allowed')
    }
    const bucket = isPost ? 'submit' : 'read'
    const retryAfter = hit(bucket, clientIp(request), config[bucket])
    if (retryAfter) {
      return sendHtml(response, 429, layout('Too many requests', `<div class="card"><p class="fail">Too many requests</p><p class="muted">Wait a moment and try again.</p></div>`), { 'Retry-After': String(retryAfter) })
    }

    if (action === 'submit') return handleSubmit(token, request, response, s)
    if (action === 'challenge') return handleChallenge(token, request, response, s)

    const record = await current(s, hashToken(token))
    if (!record) return sendHtml(response, 404, layout('Checkout not found', notFoundBody()))
    if (action === 'cancel') {
      if (record.status === 'pending') await settle(s, record, 'cancelled')
      return redirectTo(response, `/pay/${token}/result`)
    }
    if (action === 'result') {
      if (record.status === 'pending') return redirectTo(response, `/pay/${token}`)
      return sendHtml(response, 200, layout('Payment', resultBody(record)))
    }
    if (record.status !== 'pending') return redirectTo(response, `/pay/${token}/result`)
    return sendHtml(response, 200, layout(`Pay ${record.display.merchant}`, checkoutBody(token, record), true))
  }

  async function handle(request: IncomingMessage, response: ServerResponse, url: URL): Promise<boolean> {
    const isApi = url.pathname === '/api/payments' || url.pathname.startsWith('/api/payments/')
    const isPage = url.pathname === '/pay' || url.pathname.startsWith('/pay/')
    if (!isApi && !isPage) return false
    const s = getStore()
    try {
      if (!s) {
        if (isApi) sendJsonError(response, 503, 'PAYMENT_UNAVAILABLE', 'Payment checkouts are not available on this server.')
        else sendHtml(response, 503, layout('Unavailable', `<div class="card"><p class="fail">Checkouts are not available</p></div>`))
        return true
      }
      if (isApi) await handleApi(request, response, url, s)
      else await handlePage(request, response, url, s)
    } catch (error) {
      if (error instanceof BodyTooLargeError) {
        if (!response.headersSent) sendHtml(response, 413, layout('Too large', notFoundBody()))
        return true
      }
      console.error('payment checkout error:', error instanceof Error ? error.message : error)
      if (!response.headersSent) {
        if (isApi) sendJsonError(response, 503, 'PAYMENT_UNAVAILABLE', 'Payment checkouts are temporarily unavailable.')
        else sendHtml(response, 503, layout('Unavailable', `<div class="card"><p class="fail">Checkouts are temporarily unavailable</p></div>`))
      }
    }
    return true
  }

  async function createLiveCheckout(input: LiveCheckoutInput) {
    const s = getStore()
    if (!s) throw new Error('Payment checkouts are not configured on this server.')
    const display = normalizeCheckoutDisplay(input.display)
    const origin = publicOrigin(input.publicBaseUrl)
    const { token, record } = await insert(s, display, {
      kind: 'live',
      sessionId: input.sessionId,
      nodeId: input.nodeId,
      paidNext: input.paidNext,
      cancelledNext: input.cancelledNext,
    })
    return { url: new URL(`/pay/${token}`, origin).toString(), checkoutKey: record.checkoutKey, receiptId: record.receiptId }
  }

  async function expireIfDue(checkoutKey: string): Promise<CheckoutRecord | null> {
    const s = getStore()
    if (!s) return null
    return current(s, checkoutKey)
  }

  return { handle, createLiveCheckout, expireIfDue }
}
