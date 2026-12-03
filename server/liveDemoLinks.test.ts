import { describe, expect, it } from 'vitest'
import { FakeRcsGateway, getLiveDemoConfig, LiveDemoService } from './liveDemo.js'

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

// Records what would be sent to Vonage, so the test can check the link Vonage receives.
class RecordingGateway extends FakeRcsGateway {
  constructor() {
    super()
    this.sent = []
  }
  async send(content) {
    this.sent.push(content)
    return super.send(content)
  }
}

const env = {
  LIVE_RCS_MODE: 'fake',
  LIVE_RCS_TEST_RECIPIENT: '+15551234567',
}

describe('Live RCS open_url links', () => {
  it('sends a root-relative download link as a full URL on the public base', async () => {
    const config = getLiveDemoConfig(env, process.cwd(), ['link-flow'])
    const gateway = new RecordingGateway()
    const service = new LiveDemoService(config, new MemoryStore(), gateway)
    const flow = {
      metadata: { id: 'link-flow', channel: 'rcs', trigger: 'LINK TEST' },
      variables: {},
      start: 'pass',
      nodes: [
        {
          id: 'pass',
          messages: [
            { type: 'text', text: 'Your pass is ready' },
            {
              type: 'rich_card',
              title: 'Boarding pass',
              actions: [{ type: 'open_url', label: 'Download boarding pass', url: '/assets/vonage-air/boarding-pass.pdf?v=1' }],
            },
          ],
          end: true,
        },
      ],
    }
    await service.createSession({ flow, publicBaseUrl: 'https://app.example' })
    const sent = JSON.stringify(gateway.sent)
    expect(sent).toContain('https://app.example/assets/vonage-air/boarding-pass.pdf?v=1')
    expect(sent).not.toContain('"url":"/assets/vonage-air/boarding-pass.pdf')
  })
})
