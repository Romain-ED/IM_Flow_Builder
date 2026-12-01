import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useSimulatorStore } from './simulatorStore'
import type { Action } from '../schema/messages'

const URL_OF = 'https://example.com/plans'

const flowSource = (target?: string, url = URL_OF) => JSON.stringify({
  version: '1.0',
  metadata: { id: 'open-url-test', name: 'Open URL test', channel: 'whatsapp' },
  brand: { name: 'Test' },
  start: 'welcome',
  nodes: [{
    id: 'welcome',
    messages: [
      { type: 'text', text: 'Welcome' },
      { type: 'suggested_actions', actions: [{ type: 'open_url', label: 'View plans', url, ...(target ? { target } : {}) }] },
    ],
    end: true,
  }],
})

/** Loads the scenario, waits for playback to settle, and returns the rendered open_url action. */
async function loadWith(target?: string, url?: string): Promise<Action> {
  expect(useSimulatorStore.getState().loadScenarioSource(flowSource(target, url), 'json')).toBe(true)
  await vi.waitFor(() => expect(useSimulatorStore.getState().isPlaying).toBe(false))
  const message = useSimulatorStore.getState().flow?.nodes[0]?.messages?.[1]
  if (message?.type !== 'suggested_actions') throw new Error('expected a suggested_actions message')
  const action = message.actions[0]
  if (!action) throw new Error('expected an action')
  return action
}

describe('open_url target handling', () => {
  let openSpy: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    window.localStorage.clear()
    openSpy = vi.spyOn(window, 'open').mockImplementation(() => null)
    useSimulatorStore.setState({ liveSessionActive: false, fastMode: true, webSheetUrl: null, externalActionModal: null, toast: null, events: [] })
  })

  afterEach(() => {
    openSpy.mockRestore()
  })

  it('opens a new tab with noopener for target external', async () => {
    const action = await loadWith('external')
    useSimulatorStore.getState().handleAction(action)
    expect(openSpy).toHaveBeenCalledWith(URL_OF, '_blank', 'noopener,noreferrer')
    expect(useSimulatorStore.getState().externalActionModal).toBeNull()
    expect(useSimulatorStore.getState().webSheetUrl).toBeNull()
    expect(useSimulatorStore.getState().events.some((e) => e.type === 'external_action')).toBe(true)
  })

  it('shows the page in the in-phone sheet for target in_app', async () => {
    const action = await loadWith('in_app')
    useSimulatorStore.getState().handleAction(action)
    expect(openSpy).not.toHaveBeenCalled()
    expect(useSimulatorStore.getState().webSheetUrl).toBe(URL_OF)
    expect(useSimulatorStore.getState().externalActionModal).toBeNull()
  })

  it('keeps the simulated notice when no target is set', async () => {
    const action = await loadWith()
    useSimulatorStore.getState().handleAction(action)
    expect(openSpy).not.toHaveBeenCalled()
    expect(useSimulatorStore.getState().webSheetUrl).toBeNull()
    expect(useSimulatorStore.getState().externalActionModal).toMatchObject({ type: 'open_url', url: URL_OF })
  })

  it('blocks a javascript: link with a toast and opens nothing', async () => {
    const action = await loadWith('external', 'javascript:alert(1)')
    useSimulatorStore.getState().handleAction(action)
    expect(openSpy).not.toHaveBeenCalled()
    expect(useSimulatorStore.getState().webSheetUrl).toBeNull()
    expect(useSimulatorStore.getState().toast?.message).toMatch(/Link blocked/)
  })

  it('closes the sheet on restart', async () => {
    const action = await loadWith('in_app')
    useSimulatorStore.getState().handleAction(action)
    expect(useSimulatorStore.getState().webSheetUrl).toBe(URL_OF)
    useSimulatorStore.getState().restart()
    expect(useSimulatorStore.getState().webSheetUrl).toBeNull()
  })
})
