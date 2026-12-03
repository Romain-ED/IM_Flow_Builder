// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { FakeRcsGateway, getLiveDemoConfig, LiveDemoService, ProviderRejectedError, VonageRcsGateway } from './liveDemo.js'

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

/** Refuses one outbound message, the way Vonage refused the seat payment node. */
class RefusingGateway extends FakeRcsGateway {
  refuseText = null
  async send(content, recipient) {
    if (content.text === this.refuseText) throw new ProviderRejectedError('Vonage Messages API rejected the message (422).', 422, { response: { detail: 'invalid' } })
    return super.send(content, recipient)
  }
}

const env = { LIVE_RCS_MODE: 'fake', LIVE_RCS_TEST_RECIPIENT: '+15551234567' }

const flow = {
  metadata: { id: 'rollback-flow', channel: 'rcs', trigger: 'ROLLBACK' },
  variables: {},
  start: 'choose',
  nodes: [
    {
      id: 'choose',
      messages: [
        { type: 'text', text: 'Pick one' },
        { type: 'suggested_replies', options: [{ label: 'Next', next: 'next' }] },
      ],
    },
    { id: 'next', messages: [{ type: 'text', text: 'Second' }], end: true },
  ],
}

describe('Live RCS failed sends', () => {
  it('rolls the session back when a send is refused, and routes the retried delivery', async () => {
    const gateway = new RefusingGateway()
    const service = new LiveDemoService(getLiveDemoConfig(env, process.cwd(), ['rollback-flow']), new MemoryStore(), gateway)
    const started = await service.createSession({ flow })
    const replyId = Object.keys(service.store.get(started.id).correlation).find((id) => service.store.get(started.id).correlation[id].next === 'next')
    expect(replyId).toBeTruthy()
    const before = service.store.get(started.id)
    const timelineBefore = before.timeline.length

    gateway.refuseText = 'Second'
    await expect(service.handleInbound({ message_uuid: 'tap-1', reply: { id: replyId } })).rejects.toThrow('rejected')

    const rolledBack = service.store.get(started.id)
    expect(rolledBack.currentNodeId).toBe('choose')
    expect(rolledBack.correlation[replyId]).toBeTruthy()
    expect(rolledBack.processedInbound).not.toContain('tap-1')
    expect(rolledBack.timeline).toHaveLength(timelineBefore)
    expect(service.diagnosticEvents.some((entry) => entry.type === 'inbound_rolled_back')).toBe(true)

    gateway.refuseText = null
    const retried = await service.handleInbound({ message_uuid: 'tap-1', reply: { id: replyId } })
    expect(retried).toMatchObject({ status: 'completed', currentNodeId: 'next' })
    expect(service.store.get(started.id).processedInbound).toContain('tap-1')
  })

  it('releases a webhook replay id so the retried delivery is not treated as a duplicate', () => {
    const service = new LiveDemoService(getLiveDemoConfig(env, process.cwd(), ['rollback-flow']), new MemoryStore(), new RefusingGateway())
    expect(service.claimWebhookReplayId('jti-1')).toBe(true)
    expect(service.claimWebhookReplayId('jti-1')).toBe(false)
    service.releaseWebhookReplayId('jti-1')
    expect(service.claimWebhookReplayId('jti-1')).toBe(true)
  })

  it('keeps Vonage rejection details but masks phone numbers and checkout tokens', async () => {
    const token = 'a'.repeat(43)
    const config = { ...getLiveDemoConfig(env, process.cwd(), ['rollback-flow']), vonageJwt: 'jwt', vonageApiUrl: 'https://api.example.test/v1/messages' }
    const gateway = new VonageRcsGateway(config, async () => new Response(JSON.stringify({
      title: 'Unprocessable Entity',
      detail: 'The value of one or more parameters is invalid.',
      invalid_parameters: [{ name: 'suggestions', reason: 'Call +15559876543 about this' }],
    }), { status: 422, headers: { 'Content-Type': 'application/json' } }))

    const error = await gateway.send({
      id: 'x',
      type: 'text',
      text: 'Hello',
      actions: [{ id: 'a', label: 'Pay $29', kind: 'open_url', url: `https://example.test/pay/${token}` }],
    }, '+15551234567').catch((caught) => caught)

    expect(error).toBeInstanceOf(ProviderRejectedError)
    expect(error.httpStatus).toBe(422)
    const serialized = JSON.stringify(error.details)
    expect(error.details.response.detail).toBe('The value of one or more parameters is invalid.')
    expect(error.details.response.invalidParameters[0].name).toBe('suggestions')
    expect(error.details.request.suggestions[0]).toMatchObject({ type: 'open_url', labelLength: 7, url: 'https://example.test/pay/[token]' })
    expect(serialized).not.toContain('+15559876543')
    expect(serialized).not.toContain('+15551234567')
    expect(serialized).not.toContain(token)
  })
})
