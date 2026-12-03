// @vitest-environment node
import { createServer, type Server } from 'node:http'
import { afterEach, describe, expect, it } from 'vitest'
import { createPaymentCheckouts, normalizeCheckoutDisplay, type PaymentCheckoutsOptions } from './paymentCheckouts.js'
import { createMemoryShareStore } from './shareStore.js'
import type { CheckoutRecord } from './types.js'

const servers: Server[] = []
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise((resolve) => server.close(resolve))))
})

const START = Date.UTC(2026, 11, 3, 10)
const FORM = { 'Content-Type': 'application/x-www-form-urlencoded' }
const JSON_HEADERS = { 'Content-Type': 'application/json' }

const checkoutInput = {
  merchant: 'Acme Pizza',
  recipient: 'Acme Pizza Pte Ltd',
  item: 'Large pepperoni',
  amount: 49.9,
  currency: 'sgd',
  reference: 'ORD-1001',
  details: [{ label: 'Delivery', value: 'Tonight, 7 pm' }],
}

async function setup(options: Partial<PaymentCheckoutsOptions> & { store?: ReturnType<typeof createMemoryShareStore> | null } = {}) {
  const clock = { time: START }
  const settled: CheckoutRecord[] = []
  const store = options.store === undefined ? createMemoryShareStore() : options.store
  const checkouts = createPaymentCheckouts({
    ...options,
    store,
    now: () => clock.time,
    onSettled: (record) => {
      settled.push(record)
    },
  })
  const server = createServer(async (request, response) => {
    const url = new URL(request.url || '/', 'http://localhost')
    if (await checkouts.handle(request, response, url)) return
    response.writeHead(404).end()
  })
  servers.push(server)
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`
  return { origin, checkouts, clock, settled, store }
}

async function createCheckout(origin: string, body: unknown = checkoutInput) {
  const response = await fetch(`${origin}/api/payments`, { method: 'POST', headers: JSON_HEADERS, body: JSON.stringify(body) })
  const json = (await response.json()) as { token: string; checkoutPath: string }
  return { response, json }
}

function cardForm(number: string, overrides: Record<string, string> = {}) {
  return new URLSearchParams({ name: 'Jane Tan', number, expiry: '12/30', cvc: '123', ...overrides })
}

const submitCard = (origin: string, token: string, number: string, overrides?: Record<string, string>) =>
  fetch(`${origin}/pay/${token}/submit`, { method: 'POST', headers: FORM, body: cardForm(number, overrides), redirect: 'manual' })

describe('normalizeCheckoutDisplay', () => {
  it('formats the amount and currency and keeps the detail rows', () => {
    expect(normalizeCheckoutDisplay(checkoutInput)).toEqual({
      merchant: 'Acme Pizza',
      recipient: 'Acme Pizza Pte Ltd',
      item: 'Large pepperoni',
      amount: '49.90',
      currency: 'SGD',
      reference: 'ORD-1001',
      details: [{ label: 'Delivery', value: 'Tonight, 7 pm' }],
    })
  })

  it('rejects bad amounts, currencies, missing fields, and too many detail rows', () => {
    expect(() => normalizeCheckoutDisplay({ ...checkoutInput, amount: 0 })).toThrow('amount')
    expect(() => normalizeCheckoutDisplay({ ...checkoutInput, amount: '1.234' })).toThrow('amount')
    expect(() => normalizeCheckoutDisplay({ ...checkoutInput, currency: 'SG' })).toThrow('currency')
    expect(() => normalizeCheckoutDisplay({ ...checkoutInput, item: '' })).toThrow('item is required')
    expect(() => normalizeCheckoutDisplay({ ...checkoutInput, details: Array.from({ length: 7 }, () => ({ label: 'a', value: 'b' })) })).toThrow('details')
  })

  it('removes control characters from text', () => {
    expect(normalizeCheckoutDisplay({ ...checkoutInput, merchant: 'Acme\n\tPizza' }).merchant).toBe('Acme Pizza')
  })
})

describe('checkout API', () => {
  it('creates a checkout, returns a relative page path, and reports it as pending', async () => {
    const { origin } = await setup()
    const { response, json } = await createCheckout(origin)
    expect(response.status).toBe(201)
    expect(json.checkoutPath).toBe(`/pay/${json.token}`)
    expect(json.token).toMatch(/^[A-Za-z0-9_-]{43}$/)

    const status = await fetch(`${origin}/api/payments/${json.token}`)
    expect(status.status).toBe(200)
    expect(await status.json()).toMatchObject({ status: 'pending' })
  })

  it('rejects invalid bodies and wrong content types', async () => {
    const { origin } = await setup()
    expect((await createCheckout(origin, { ...checkoutInput, amount: -1 })).response.status).toBe(400)
    expect((await fetch(`${origin}/api/payments`, { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: '{}' })).status).toBe(415)
    expect((await fetch(`${origin}/api/payments`, { method: 'POST', headers: JSON_HEADERS, body: 'not json' })).status).toBe(400)
  })

  it('returns 404 for an unknown token and 405 for the wrong method', async () => {
    const { origin } = await setup()
    expect((await fetch(`${origin}/api/payments/${'a'.repeat(43)}`)).status).toBe(404)
    expect((await fetch(`${origin}/api/payments`)).status).toBe(405)
  })

  it('rate limits checkout creation per client', async () => {
    const { origin } = await setup({ limits: { create: { max: 1, windowMs: 60_000 } } })
    expect((await createCheckout(origin)).response.status).toBe(201)
    const limited = await createCheckout(origin)
    expect(limited.response.status).toBe(429)
    expect(limited.response.headers.get('retry-after')).not.toBeNull()
  })

  it('is unavailable without a store', async () => {
    const { origin } = await setup({ store: null })
    expect((await createCheckout(origin)).response.status).toBe(503)
    expect((await fetch(`${origin}/pay/${'a'.repeat(43)}`)).status).toBe(503)
  })
})

describe('checkout page', () => {
  it('escapes scenario text and sends a strict Content-Security-Policy', async () => {
    const { origin } = await setup()
    const { json } = await createCheckout(origin, { ...checkoutInput, merchant: '<script>alert(1)</script>' })
    const response = await fetch(`${origin}/pay/${json.token}`)
    const html = await response.text()
    expect(response.status).toBe(200)
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;')
    expect(html).not.toContain('<script>alert(1)')
    expect(response.headers.get('content-security-policy')).toContain("default-src 'none'")
    expect(response.headers.get('content-security-policy')).toContain("frame-ancestors 'self'")
    expect(response.headers.get('x-robots-tag')).toContain('noindex')
    expect(response.headers.get('cache-control')).toBe('no-store')
  })

  it('approves a test card, moves the checkout to paid, and shows the receipt', async () => {
    const { origin, settled } = await setup()
    const { json } = await createCheckout(origin)
    const submitted = await submitCard(origin, json.token, '4242 4242 4242 4242')
    expect(submitted.status).toBe(303)
    expect(submitted.headers.get('location')).toBe(`/pay/${json.token}/result`)

    const result = await (await fetch(`${origin}/pay/${json.token}/result`)).text()
    expect(result).toContain('Payment successful')
    expect(result).toContain('PAY-')
    expect(await (await fetch(`${origin}/api/payments/${json.token}`)).json()).toMatchObject({ status: 'paid' })
    expect(settled.map((record) => record.status)).toEqual(['paid'])
  })

  it('keeps a declined checkout pending so the customer can retry', async () => {
    const { origin, settled } = await setup()
    const { json } = await createCheckout(origin)
    const declined = await submitCard(origin, json.token, '4000000000000002')
    expect(declined.status).toBe(200)
    expect(await declined.text()).toContain('Your card was declined.')
    expect(await (await fetch(`${origin}/api/payments/${json.token}`)).json()).toMatchObject({ status: 'pending' })
    expect(settled).toHaveLength(0)
    expect((await submitCard(origin, json.token, '4242424242424242')).status).toBe(303)
  })

  it('shows field errors for invalid card data without moving the checkout', async () => {
    const { origin } = await setup()
    const { json } = await createCheckout(origin)
    const response = await submitCard(origin, json.token, '4242424242424241')
    expect(response.status).toBe(200)
    expect(await response.text()).toContain('Enter a valid card number.')
  })

  it('asks for a one-time code on a 3-D Secure card and accepts the right code', async () => {
    const { origin } = await setup()
    const { json } = await createCheckout(origin)
    const challenge = await submitCard(origin, json.token, '4000002760003184')
    expect(await challenge.text()).toContain('Verify your payment')

    const wrong = await fetch(`${origin}/pay/${json.token}/challenge`, { method: 'POST', headers: FORM, body: new URLSearchParams({ code: '000000' }), redirect: 'manual' })
    expect(await wrong.text()).toContain('The code is incorrect. Attempt 1 of 5.')

    const right = await fetch(`${origin}/pay/${json.token}/challenge`, { method: 'POST', headers: FORM, body: new URLSearchParams({ code: '123456' }), redirect: 'manual' })
    expect(right.status).toBe(303)
    expect(await (await fetch(`${origin}/api/payments/${json.token}`)).json()).toMatchObject({ status: 'paid' })
  })

  it('stops accepting one-time codes after five wrong attempts', async () => {
    const { origin } = await setup()
    const { json } = await createCheckout(origin)
    await submitCard(origin, json.token, '4000002760003184')
    let last = ''
    for (let attempt = 0; attempt < 6; attempt++) {
      last = await (await fetch(`${origin}/pay/${json.token}/challenge`, { method: 'POST', headers: FORM, body: new URLSearchParams({ code: '000000' }) })).text()
    }
    expect(last).toContain('Too many incorrect codes')
  })

  it('cancels from the page and from the API, and settles only once', async () => {
    const { origin, settled } = await setup()
    const { json } = await createCheckout(origin)
    const cancelled = await fetch(`${origin}/pay/${json.token}/cancel`, { method: 'POST', redirect: 'manual' })
    expect(cancelled.status).toBe(303)
    const again = await fetch(`${origin}/api/payments/${json.token}/cancel`, { method: 'POST' })
    expect(await again.json()).toMatchObject({ status: 'cancelled' })
    expect((await submitCard(origin, json.token, '4242424242424242')).status).toBe(303)
    expect(await (await fetch(`${origin}/api/payments/${json.token}`)).json()).toMatchObject({ status: 'cancelled' })
    expect(settled.map((record) => record.status)).toEqual(['cancelled'])
  })

  it('expires an unpaid checkout after 15 minutes', async () => {
    const { origin, clock, settled } = await setup()
    const { json } = await createCheckout(origin)
    clock.time += 16 * 60_000
    expect(await (await fetch(`${origin}/api/payments/${json.token}`)).json()).toMatchObject({ status: 'expired' })
    expect((await submitCard(origin, json.token, '4242424242424242')).status).toBe(303)
    expect(await (await fetch(`${origin}/pay/${json.token}/result`)).text()).toContain('This checkout has expired')
    expect(settled.map((record) => record.status)).toEqual(['expired'])
  })

  it('answers 404 for an unknown or malformed checkout path', async () => {
    const { origin } = await setup()
    expect((await fetch(`${origin}/pay/${'a'.repeat(43)}`)).status).toBe(404)
    expect((await fetch(`${origin}/pay/not-a-token`)).status).toBe(404)
  })
})

describe('Live checkouts', () => {
  const liveInput = (publicBaseUrl: string) => ({
    display: checkoutInput,
    sessionId: 'session-1',
    nodeId: 'pay',
    paidNext: 'paid-node',
    cancelledNext: 'cancel-node',
    publicBaseUrl,
  })

  it('returns a link on the public base URL and settles it through the hook', async () => {
    const { checkouts, clock, settled } = await setup()
    const created = await checkouts.createLiveCheckout(liveInput('https://example.test'))
    expect(created.url).toMatch(/^https:\/\/example\.test\/pay\/[A-Za-z0-9_-]{43}$/)
    expect(created.receiptId).toMatch(/^PAY-/)

    clock.time += 16 * 60_000
    const expired = await checkouts.expireIfDue(created.checkoutKey)
    expect(expired?.status).toBe('expired')
    expect(settled[0]).toMatchObject({ status: 'expired', source: { kind: 'live', sessionId: 'session-1', nodeId: 'pay', paidNext: 'paid-node', cancelledNext: 'cancel-node' } })
  })

  it('refuses plain HTTP base URLs that are not local', async () => {
    const { checkouts } = await setup()
    await expect(checkouts.createLiveCheckout(liveInput('http://example.test'))).rejects.toThrow('HTTPS public base URL')
  })
})
