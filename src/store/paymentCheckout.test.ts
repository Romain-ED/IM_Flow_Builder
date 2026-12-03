import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useSimulatorStore } from './simulatorStore'
import type { Action } from '../schema/messages'

const flowSource = JSON.stringify({
  version: '1.0',
  metadata: { id: 'payment-test', name: 'Payment test', channel: 'whatsapp' },
  brand: { name: 'Test' },
  variables: { total: '49.90' },
  start: 'welcome',
  nodes: [
    {
      id: 'welcome',
      messages: [
        { type: 'text', text: 'Your order is ready' },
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
            details: [{ label: 'Delivery', value: 'Tonight' }],
            paid: 'thanks',
            cancelled: 'retry',
          }],
        },
      ],
    },
    { id: 'thanks', messages: [{ type: 'text', text: 'Thank you' }], end: true },
    { id: 'retry', messages: [{ type: 'text', text: 'Not paid' }], end: true },
  ],
})

const reply = (status: number, body: unknown) => ({ ok: status >= 200 && status < 300, status, json: async () => body })

/** A stand-in for the checkout API. Tests set `status` to move the checkout along. */
function installFakeApi() {
  const api = { calls: [] as string[], status: 'pending', createStatus: 201 }
  vi.stubGlobal('fetch', vi.fn(async (input: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET'
    api.calls.push(`${method} ${input}`)
    if (input === '/api/payments' && method === 'POST') {
      if (api.createStatus !== 201) return reply(api.createStatus, { error: { message: 'Payment checkouts are temporarily unavailable.' } })
      return reply(201, { token: 'tok-1', checkoutPath: '/pay/tok-1', status: 'pending', expiresAt: '' })
    }
    if (input === '/api/payments/tok-1' && method === 'GET') {
      if (api.status === 'missing') return reply(404, { error: { message: 'Checkout not found.' } })
      return reply(200, { status: api.status, receiptId: 'PAY-TEST01' })
    }
    if (input === '/api/payments/tok-1/cancel' && method === 'POST') {
      api.status = 'cancelled'
      return reply(200, { status: 'cancelled', receiptId: 'PAY-TEST01' })
    }
    return reply(404, {})
  }))
  return api
}

/** The action the phone button passes on a tap: taken from the rendered message, where variables are already filled in. */
function paymentAction(): Action {
  const rendered = useSimulatorStore.getState().history.find((item) => item.message.type === 'suggested_actions')
  if (rendered?.message.type !== 'suggested_actions') throw new Error('expected a rendered suggested_actions message')
  const action = rendered.message.actions[0]
  if (!action) throw new Error('expected a payment action')
  return action
}

const historyTexts = () =>
  useSimulatorStore.getState().history.flatMap((item) => ('text' in item.message ? [item.message.text] : []))

/** Lets pending promises and playback timers run. */
const settle = (ms = 5_000) => vi.advanceTimersByTimeAsync(ms)

describe('payment checkout in the simulator', () => {
  let api: ReturnType<typeof installFakeApi>

  beforeEach(async () => {
    vi.useFakeTimers()
    window.localStorage.clear()
    api = installFakeApi()
    useSimulatorStore.setState({ liveSessionActive: false, fastMode: true, paymentCheckout: null, webSheetUrl: null, toast: null, events: [] })
    expect(useSimulatorStore.getState().loadScenarioSource(flowSource, 'json')).toBe(true)
    await settle(10_000)
    expect(useSimulatorStore.getState().currentNodeId).toBe('welcome')
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it('opens the checkout, waits for the server, and continues on the paid branch', async () => {
    useSimulatorStore.getState().handleAction(paymentAction())
    await settle(100)
    expect(api.calls).toContain('POST /api/payments')
    expect(useSimulatorStore.getState().webSheetUrl).toMatch(/\/pay\/tok-1$/)
    expect(useSimulatorStore.getState().currentNodeId).toBe('welcome')

    await settle(2_500)
    expect(useSimulatorStore.getState().paymentCheckout).not.toBeNull()

    api.status = 'paid'
    await settle(2_500)
    await settle(5_000)
    const state = useSimulatorStore.getState()
    expect(state.currentNodeId).toBe('thanks')
    expect(state.paymentCheckout).toBeNull()
    expect(state.webSheetUrl).toBeNull()
    expect(historyTexts()).toContain('Paid SGD 49.90')
    expect(state.variables).toMatchObject({ paymentId: 'PAY-TEST01', paymentStatus: 'paid' })
  })

  it('cancels the checkout when the customer closes the sheet and continues on the cancelled branch', async () => {
    useSimulatorStore.getState().handleAction(paymentAction())
    await settle(100)
    useSimulatorStore.getState().closeWebSheet()
    await settle(5_000)
    expect(api.calls).toContain('POST /api/payments/tok-1/cancel')
    expect(useSimulatorStore.getState().currentNodeId).toBe('retry')
    expect(historyTexts()).toContain('Payment cancelled')
  })

  it('starts only one checkout for a double tap', async () => {
    const action = paymentAction()
    useSimulatorStore.getState().handleAction(action)
    useSimulatorStore.getState().handleAction(action)
    await settle(100)
    expect(api.calls.filter((call) => call === 'POST /api/payments')).toHaveLength(1)
  })

  it('stops polling and cancels the server checkout on Restart', async () => {
    useSimulatorStore.getState().handleAction(paymentAction())
    await settle(100)
    useSimulatorStore.getState().restart()
    await settle(100)
    expect(api.calls).toContain('POST /api/payments/tok-1/cancel')
    const pollsBefore = api.calls.filter((call) => call === 'GET /api/payments/tok-1').length
    await settle(10_000)
    expect(api.calls.filter((call) => call === 'GET /api/payments/tok-1').length).toBe(pollsBefore)
    expect(useSimulatorStore.getState().paymentCheckout).toBeNull()
  })

  it('treats a checkout the server no longer knows as cancelled', async () => {
    api.status = 'missing'
    useSimulatorStore.getState().handleAction(paymentAction())
    await settle(3_000)
    expect(useSimulatorStore.getState().currentNodeId).toBe('retry')
    expect(useSimulatorStore.getState().toast?.message).toContain('no longer available')
  })

  it('shows the server message and stays on the node when the checkout cannot be created', async () => {
    api.createStatus = 503
    useSimulatorStore.getState().handleAction(paymentAction())
    await settle(100)
    const state = useSimulatorStore.getState()
    expect(state.paymentCheckout).toBeNull()
    expect(state.currentNodeId).toBe('welcome')
    expect(state.toast?.message).toBe('Payment checkouts are temporarily unavailable.')
  })
})
