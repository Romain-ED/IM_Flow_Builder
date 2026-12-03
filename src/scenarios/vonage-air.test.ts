import { describe, expect, it } from 'vitest'
import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import source from './vonage-air.yaml?raw'
import { BUILT_IN_SCENARIOS } from './index'
import { parseFlowSource } from '../utils/flowSource'
import { preflightLiveRcsFlow } from '../live/rcsPreflight'
import { flowDefinitionSchema, type Action, type Choice, type FlowDefinition, type FlowNode } from '../schema/flow'

const parsed = parseFlowSource(source, 'yaml')
if (!parsed.success) throw new Error('vonage-air.yaml did not parse')
const flow: FlowDefinition = flowDefinitionSchema.parse(parsed.data)
const nodes = new Map<string, FlowNode>(flow.nodes.map((node) => [node.id, node]))

/** Buttons a node shows: rich card and carousel card buttons, plus suggested actions. */
function actionsOf(node: FlowNode): Action[] {
  return (node.messages ?? []).flatMap((message) => {
    if (message.type === 'rich_card') return message.actions ?? []
    if (message.type === 'carousel') return message.cards.flatMap((card) => card.actions ?? [])
    if (message.type === 'suggested_actions') return message.actions
    return []
  })
}

/** Chip replies a node shows: node-level choices plus suggested replies. */
function choicesOf(node: FlowNode): Choice[] {
  return [
    ...(node.actions ?? []),
    ...(node.messages ?? []).flatMap((message) => (message.type === 'suggested_replies' ? message.options : [])),
  ]
}

/** Every node id a node can move to, including branches and shortcuts it owns. */
function targetsOf(node: FlowNode): string[] {
  const replyTargets = actionsOf(node).flatMap((action) => (action.type === 'reply' && action.next ? [action.next] : []))
  const paymentTargets = actionsOf(node).flatMap((action) => (action.type === 'payment' ? [action.paid, action.cancelled] : []))
  return [node.next, node.then, node.else, ...replyTargets, ...paymentTargets, ...choicesOf(node).map((choice) => choice.next)]
    .filter((id): id is string => Boolean(id))
}

const allMessages = flow.nodes.flatMap((node) => node.messages ?? [])
const allActions = flow.nodes.flatMap(actionsOf)

// Image files the scenario uses, at the RCS sizes in the image spec.
const imageSpec: Record<string, [number, number]> = {
  'logo.png': [1024, 1024],
  'banner.jpg': [1600, 900],
  'welcome-hero.jpg': [1200, 800],
  'boarding-pass.jpg': [1200, 800],
  'arrival-welcome.jpg': [1200, 800],
  'member-card.jpg': [1200, 800],
  'checkin-reminder.jpg': [1188, 504],
  'delay-alert.jpg': [1188, 504],
  'hotel-offer.jpg': [1188, 504],
  'bag-tracking.jpg': [1188, 504],
  'card-offer.jpg': [1188, 504],
  'bag-tag.jpg': [1188, 336],
  'hub-checkin.jpg': [1600, 900],
  'hub-disruption.jpg': [1600, 900],
  'hub-bags.jpg': [1600, 900],
  'hub-flyer.jpg': [1600, 900],
  'seat-window.jpg': [1600, 900],
  'seat-aisle.jpg': [1600, 900],
  'seat-legroom.jpg': [1600, 900],
  'offer-car-hire.jpg': [1600, 900],
  'offer-theme-park.jpg': [1600, 900],
  'dest-surfers.jpg': [1600, 900],
  'dest-burleigh.jpg': [1600, 900],
  'extra-bag.jpg': [1600, 900],
  'extra-lounge.jpg': [1600, 900],
  'extra-meal.jpg': [1600, 900],
  'qr-code.png': [1200, 800],
}

/** Width and height from a PNG (IHDR chunk) or a JPEG (start-of-frame segment). */
function imageSize(path: string): [number, number] {
  const bytes = readFileSync(path)
  if (bytes.subarray(1, 4).toString('ascii') === 'PNG') return [bytes.readUInt32BE(16), bytes.readUInt32BE(20)]
  let offset = 2
  while (offset < bytes.length) {
    if (bytes[offset] !== 0xff) {
      offset++
      continue
    }
    const marker = bytes[offset + 1]
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      return [bytes.readUInt16BE(offset + 7), bytes.readUInt16BE(offset + 5)]
    }
    offset += 2 + bytes.readUInt16BE(offset + 2)
  }
  throw new Error(`no image size found in ${path}`)
}

describe('Vonage Air scenario', () => {
  it('turns the boarding pass download into a full HTTPS link for Live RCS', () => {
    const withBase = preflightLiveRcsFlow(flow, { publicBaseUrl: 'https://app.example' })
    expect(withBase.success).toBe(true)
    expect(JSON.stringify(withBase)).toContain('https://app.example/assets/vonage-air/boarding-pass.pdf?v=1')

    const withoutBase = preflightLiveRcsFlow(flow, {})
    expect(withoutBase.errors.map((error) => error.message).join('\n')).toContain('Download boarding pass')
  })

  it('is a built-in RCS scenario that starts from VONAGE AIR', () => {
    expect(BUILT_IN_SCENARIOS.map((scenario) => scenario.id)).toContain('vonage-air')
    expect(flow.metadata.channel).toBe('rcs')
    expect(flow.metadata.trigger).toBe('VONAGE AIR')
    expect(flow.start).toBe('welcome')
  })

  it('points every next, branch, button, chip and shortcut at a real node', () => {
    const shortcutTargets = (flow.triggers ?? []).map((trigger) => trigger.next)
    for (const id of [...flow.nodes.flatMap(targetsOf), ...shortcutTargets]) {
      expect(nodes.has(id), `missing node ${id}`).toBe(true)
    }
  })

  it('keeps every node reachable from welcome or a keyword shortcut', () => {
    const reached = new Set<string>()
    const queue = ['welcome', ...(flow.triggers ?? []).map((trigger) => trigger.next)]
    while (queue.length > 0) {
      const id = queue.shift()!
      if (reached.has(id)) continue
      reached.add(id)
      queue.push(...targetsOf(nodes.get(id)!))
    }
    expect(flow.nodes.map((node) => node.id).filter((id) => !reached.has(id))).toEqual([])
  })

  it('routes each shortcut keyword to its section, with the delay length set by keyword', () => {
    const byKeyword = new Map((flow.triggers ?? []).flatMap((trigger) => trigger.keywords.map((keyword) => [keyword, trigger] as const)))
    expect([...byKeyword.keys()].sort()).toEqual(['baggage', 'boarding', 'delay', 'delayed', 'help', 'menu', 'points'])
    expect(byKeyword.get('boarding')?.next).toBe('checkin-reminder')
    expect(byKeyword.get('delay')).toMatchObject({ next: 'delay-alert', set: { delayMinutes: 45, newDeparture: '08:25' } })
    expect(byKeyword.get('delayed')).toMatchObject({ next: 'delay-alert', set: { delayMinutes: 135, newDeparture: '10:20' } })
    expect(byKeyword.get('baggage')?.next).toBe('bag-tag')
    expect(byKeyword.get('points')?.next).toBe('member-card')
    expect(byKeyword.get('menu')?.next).toBe('hub')
    expect(byKeyword.get('help')?.next).toBe('hub')
  })

  it('opens a four-card hub from welcome, each card reaching its use case', () => {
    const hub = (nodes.get('hub')!.messages ?? []).find((message) => message.type === 'carousel')
    expect(hub?.type === 'carousel' ? hub.cards.length : 0).toBe(4)
    expect(actionsOf(nodes.get('hub')!).map((action) => (action.type === 'reply' ? action.next : undefined)))
      .toEqual(['checkin-reminder', 'delay-alert', 'bag-tag', 'member-card'])
    expect(actionsOf(nodes.get('welcome')!)).toEqual([expect.objectContaining({ type: 'reply', next: 'hub' })])
  })

  it('stores the included seat at once, and paid seats only after payment', () => {
    const seatCards = actionsOf(nodes.get('seat-select')!)
    expect(seatCards.map((action) => (action.type === 'reply' ? action.set?.seat : undefined))).toEqual([undefined, '14C', undefined])
    expect(seatCards.map((action) => (action.type === 'reply' ? action.next : undefined))).toEqual(['seat-14a-payment', 'checkin-complete', 'seat-15a-payment'])
    expect(nodes.get('seat-14a-confirmed')).toMatchObject({ set: { seat: '14A', seatFee: '$29' }, next: 'checkin-complete' })
    expect(nodes.get('seat-15a-confirmed')).toMatchObject({ set: { seat: '15A', seatFee: '$49' }, next: 'checkin-complete' })
    expect(nodes.get('checkin-complete')).toMatchObject({ set: { checkedIn: true }, next: 'boarding-pass' })
  })

  it('charges each paid seat at its fee and returns to seat selection when cancelled', () => {
    for (const [id, amount, confirmed] of [['seat-14a-payment', '29.00', 'seat-14a-confirmed'], ['seat-15a-payment', '49.00', 'seat-15a-confirmed']] as const) {
      const [payment] = actionsOf(nodes.get(id)!)
      expect(payment).toMatchObject({ type: 'payment', amount, currency: 'AUD', paid: confirmed, cancelled: 'seat-select' })
    }
  })

  it('lets the customer stop partner offers, and hides the card offer once they do', () => {
    expect(nodes.get('offers-preferences')?.set).toEqual({ offersOptIn: false })
    expect(nodes.get('card-offer')).toMatchObject({
      condition: { variable: 'offersOptIn', operator: 'equals', value: true },
      then: 'card-offer-show',
      else: 'offers-paused',
    })
    for (const id of ['gold-coast-offers', 'card-offer-show']) {
      const stop = [...choicesOf(nodes.get(id)!), ...actionsOf(nodes.get(id)!)].find((item) => item.label === 'Stop these offers')
      expect(stop, id).toMatchObject({ next: 'offers-preferences' })
    }
  })

  it('branches a delay over two hours to the care offers, and shorter delays to the options', () => {
    expect(nodes.get('delay-alert')).toMatchObject({
      condition: { variable: 'delayMinutes', operator: 'greater_than', value: 120 },
      then: 'delay-long',
      else: 'delay-options',
    })
  })

  it('uses only live-safe actions and supported message types', () => {
    const supported = new Set(['text', 'rich_card', 'carousel', 'suggested_replies', 'suggested_actions'])
    expect(allMessages.filter((message) => !supported.has(message.type))).toEqual([])
    expect(allActions.filter((action) => action.type !== 'reply' && action.type !== 'open_url' && action.type !== 'payment')).toEqual([])
    // Relative links resolve against the public base URL in Live RCS; absolute links must be HTTPS.
    expect(allActions.every((action) => action.type !== 'open_url' || action.url.startsWith('/') || new URL(action.url).protocol === 'https:')).toBe(true)
  })

  it('keeps carousels at 2 to 10 cards and cards and rich cards at 4 buttons or fewer', () => {
    for (const message of allMessages) {
      if (message.type === 'carousel') {
        expect(message.cards.length).toBeGreaterThanOrEqual(2)
        expect(message.cards.length).toBeLessThanOrEqual(10)
        for (const card of message.cards) expect((card.actions ?? []).length, card.id).toBeLessThanOrEqual(4)
      }
      if (message.type === 'rich_card') expect((message.actions ?? []).length, message.title).toBeLessThanOrEqual(4)
    }
  })

  it('uses image files at the spec sizes, and every image variable points at one of them', () => {
    expect(Object.keys(imageSpec)).toHaveLength(27)
    for (const [file, [width, height]] of Object.entries(imageSpec)) {
      const path = resolve(process.cwd(), 'public/assets/vonage-air', file)
      expect(existsSync(path), file).toBe(true)
      expect(imageSize(path), file).toEqual([width, height])
    }
    for (const [key, value] of Object.entries(flow.variables ?? {})) {
      if (!key.startsWith('img')) continue
      const file = String(value).split('?')[0].replace('/assets/vonage-air/', '')
      expect(Object.keys(imageSpec), key).toContain(file)
    }
  })
})
