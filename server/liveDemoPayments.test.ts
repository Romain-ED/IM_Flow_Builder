import { createServer, type Server } from 'node:http'
import { afterEach, describe, expect, it } from 'vitest'
import { FakeRcsGateway, getLiveDemoConfig, LiveDemoService } from './liveDemo.js'
import { createPaymentCheckouts } from './paymentCheckouts.js'
import { createMemoryShareStore } from './shareStore.js'

class MemoryStore {
  constructor() { this.sessions = [] }
  list() { return this.sessions }
  get(id) { return this.sessions.find((session) => session.id === id) ?? null }
  save(session) {
    const index = this.sessions.findIndex((candidate) => candidate.id === session.id)
    if (index < 0) this.sessions.push(session)
    else this.sessions[index] = session
    return session
  }
}

const servers: Server[] = []
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise((resolve) => server.close(resolve))))
})

const env = { LIVE_RCS_MODE: 'fake', LIVE_RCS_TEST_RECIPIENT: '+15551234567' }
const PUBLIC_BASE = 'https://im.example.test'
const START = Date.UTC(2026, 11, 3, 10)

function paymentFlow(overrides = {}) {
  return {
    metadata: { id: 'test-live-flow', channel: 'rcs', trigger: 'START DEMO' },
    variables: { total: '49.90' },
    start: 'order',
    nodes: [
      {
        id: 'order',
        messages: [
          { type: 'text', text: 'Your order is ready.' },
          {
            type: 'suggested_actions',
            actions: [{
              type: 'payment',
              label: 'Pay {{total}}',
              merchant: 'Acme Pizza',
              recipient: 'Acme Pizza Pte Ltd',
              item: 'Large pepperoni',
              amount: '{{total}}',
              currency: 'SGD',
              reference: 'ORD-1',
              details: [{ label: 'Delivery', value: 'Tonight, 7 pm' }],
              paid: 'thanks',
              cancelled: 'retry',
              ...overrides,
            }],
          },
        ],
      },
      { id: 'thanks', messages: [{ type: 'text', text: 'Thanks, your receipt is {{paymentId}}.' }], end: true },
      { id: 'retry', messages: [{ type: 'text', text: 'Payment cancelled.' }], end: true },
    ],
  }
}

async function setup() {
  const clock = { time: START }
  const service = new LiveDemoService(getLiveDemoConfig(env, process.cwd(), ['test-live-flow']), new MemoryStore(), new FakeRcsGateway())
  const checkouts = createPaymentCheckouts({
    store: createMemoryShareStore(),
    now: () => clock.time,
    onSettled: (record) => service.settlePayment(record),
  })
  service.useCheckouts(checkouts)
  const server = createServer(async (request, response) => {
    if (await checkouts.handle(request, response, new URL(request.url || '/', 'http://localhost'))) return
    response.writeHead(404).end()
  })
  servers.push(server)
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const origin = `http://127.0.0.1:${server.address().port}`
  return { service, clock, origin }
}

/** The checkout link the phone received, and the token inside it. */
function checkoutLink(service, sessionId) {
  const outbound = service.store.get(sessionId).outbound
  const action = outbound.flatMap((item) => item.content.actions ?? []).find((candidate) => candidate.kind === 'open_url')
  const token = action.url.split('/pay/')[1]
  return { url: action.url, token }
}

const cardPost = (origin, token, path, body) =>
  fetch(`${origin}/pay/${token}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(body),
    redirect: 'manual',
  })

const payWithCard = (origin, token) =>
  cardPost(origin, token, '/submit', { name: 'Jane Tan', number: '4242 4242 4242 4242', expiry: '12/30', cvc: '123' })

describe('Live RCS payment actions', () => {
  it('sends a checkout link on the public base URL and waits for the payment', async () => {
    const { service } = await setup()
    const started = await service.createSession({ flow: paymentFlow(), publicBaseUrl: PUBLIC_BASE })
    expect(started.status).toBe('awaiting_reply')

    const { url, token } = checkoutLink(service, started.id)
    expect(url).toBe(`${PUBLIC_BASE}/pay/${token}`)
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/)
    const session = service.store.get(started.id)
    expect(session.pendingPayment).toMatchObject({ nodeId: 'order' })
    // The phone number never appears in the link or in the checkout display data.
    expect(url).not.toContain('555')
  })

  it('continues on the paid branch once the customer pays, with the receipt in the next message', async () => {
    const { service, origin } = await setup()
    const started = await service.createSession({ flow: paymentFlow(), publicBaseUrl: PUBLIC_BASE })
    const { token } = checkoutLink(service, started.id)

    const paid = await payWithCard(origin, token)
    expect(paid.status).toBe(303)

    const session = service.store.get(started.id)
    expect(session.currentNodeId).toBe('thanks')
    expect(session.pendingPayment).toBeNull()
    expect(session.timeline.some((item) => item.message?.text === 'Payment completed')).toBe(true)
    const lastText = session.outbound.at(-1).content.text
    expect(lastText).toMatch(/^Thanks, your receipt is PAY-[0-9A-F]{10}\.$/)
  })

  it('continues on the cancelled branch when the customer cancels', async () => {
    const { service, origin } = await setup()
    const started = await service.createSession({ flow: paymentFlow(), publicBaseUrl: PUBLIC_BASE })
    const { token } = checkoutLink(service, started.id)

    await cardPost(origin, token, '/cancel', {})
    expect(service.store.get(started.id).currentNodeId).toBe('retry')
    expect(service.store.get(started.id).outbound.at(-1).content.text).toBe('Payment cancelled.')
  })

  it('treats a repeated settlement as a no-op', async () => {
    const { service, origin } = await setup()
    const started = await service.createSession({ flow: paymentFlow(), publicBaseUrl: PUBLIC_BASE })
    const { token } = checkoutLink(service, started.id)
    await payWithCard(origin, token)
    const sent = service.store.get(started.id).outbound.length

    await service.settlePayment({
      checkoutKey: 'stale',
      receiptId: 'PAY-OLD',
      status: 'cancelled',
      source: { kind: 'live', sessionId: started.id, nodeId: 'order', paidNext: 'thanks', cancelledNext: 'retry' },
    })
    expect(service.store.get(started.id).currentNodeId).toBe('thanks')
    expect(service.store.get(started.id).outbound).toHaveLength(sent)
  })

  it('settles an abandoned checkout as cancelled on the next message from the phone', async () => {
    const { service, clock } = await setup()
    const started = await service.createSession({ flow: paymentFlow(), publicBaseUrl: PUBLIC_BASE })
    expect(service.store.get(started.id).pendingPayment).not.toBeNull()

    clock.time += 16 * 60_000
    await service.handleInbound({ message_uuid: 'after-expiry', text: 'hello?' })
    expect(service.store.get(started.id).currentNodeId).toBe('retry')
  })

  it('rejects a payment action whose outcome node does not exist', async () => {
    const { service } = await setup()
    await expect(service.createSession({ flow: paymentFlow({ paid: 'nowhere' }), publicBaseUrl: PUBLIC_BASE })).rejects.toThrow('missing node "nowhere"')
  })

  it('needs a public base URL to build the link', async () => {
    const { service } = await setup()
    await expect(service.createSession({ flow: paymentFlow() })).rejects.toThrow('public base URL')
  })
})
