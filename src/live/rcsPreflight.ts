import { rcsCapabilities } from '../channels/rcs/capabilities'
import { maxTrailingButtons } from '../channels/capabilities'
import { deepInterpolate } from '../engine/templateRenderer'
import type { FlowDefinition, FlowNode } from '../schema/flow'
import type { Action, Choice, Message, VariableMap } from '../schema/messages'

/**
 * Strict transport preflight for the Live RCS feature. Unlike the visual RCS
 * normalizer, this emits an explicit, provider-neutral transport plan and
 * rejects simulator-only content before a real device can receive it.
 */
export interface LiveRcsIssue {
  nodeId: string
  messageIndex?: number
  message: string
}

export interface LiveRcsReply {
  id: string
  label: string
  next?: string
  set?: VariableMap
}

export interface LiveRcsAction {
  id: string
  label: string
  type: 'reply' | 'open_url' | 'payment'
  next?: string
  startScenarioId?: string
  set?: VariableMap
  url?: string
  /** For `payment`: the node the flow continues to when the customer pays. */
  paid?: string
  /** For `payment`: the node the flow continues to when the customer cancels or the checkout expires. */
  cancelled?: string
}

export interface LiveRcsContent {
  id: string
  nodeId: string
  type: 'text' | 'image' | 'video' | 'file' | 'card' | 'carousel'
  text?: string
  url?: string
  filename?: string
  title?: string
  description?: string
  /** Card media height (rich card, or all carousel cards); the Vonage mapping defaults to medium. */
  mediaHeight?: 'short' | 'medium' | 'tall'
  cards?: Array<{
    id: string
    title: string
    description?: string
    imageUrl?: string
    actions: LiveRcsAction[]
  }>
  actions?: LiveRcsAction[]
  replies?: LiveRcsReply[]
}

export interface LiveRcsInputExpectation {
  id: string
  nodeId: string
  variable: string
  next?: string
}

export interface LiveRcsNodePlan {
  nodeId: string
  content: LiveRcsContent[]
  inputs: LiveRcsInputExpectation[]
}

export interface LiveRcsPreflightResult {
  success: boolean
  errors: LiveRcsIssue[]
  nodes: LiveRcsNodePlan[]
}

export interface LiveRcsPreflightOptions {
  /** Public VCR origin used to turn scenario-relative media into transport URLs. */
  publicBaseUrl?: string
}

const MAX_TEXT_LENGTH = rcsCapabilities.maxTextLength ?? 3072
const RCS_IMAGE_EXTENSIONS = new Set(['.jpg', '.jpeg', '.gif', '.png'])
const RCS_VIDEO_EXTENSIONS = new Set(['.h263', '.m4v', '.mp4', '.m4p', '.mpeg', '.webm'])
const RCS_DOCUMENT_EXTENSIONS = new Set(['.pdf'])

function issue(errors: LiveRcsIssue[], nodeId: string, message: string, messageIndex?: number) {
  errors.push({ nodeId, messageIndex, message })
}

function messageId(nodeId: string, index: number): string {
  return `${nodeId}:m:${index}`
}

function replyId(nodeId: string, index: number, actionIndex: number): string {
  return `${nodeId}:m:${index}:reply:${actionIndex}`
}

function actionId(nodeId: string, index: number, actionIndex: number): string {
  return `${nodeId}:m:${index}:action:${actionIndex}`
}

function hasControlCharacters(value: string): boolean {
  return Array.from(value).some((character) => {
    const code = character.charCodeAt(0)
    return code < 32 || code === 127
  })
}

function resolvePublicUrl(
  source: string | undefined,
  publicBaseUrl: string | undefined,
  errors: LiveRcsIssue[],
  nodeId: string,
  messageIndex: number,
  label: string,
): string | undefined {
  if (typeof source !== 'string') {
    issue(errors, nodeId, `${label} URL is invalid.`, messageIndex)
    return undefined
  }
  const value = source.trim()
  if (!value || value.startsWith('//') || (!value.startsWith('/') && !/^https?:\/\//i.test(value)) || hasControlCharacters(value)) {
    issue(errors, nodeId, `${label} URL "${source}" is invalid.`, messageIndex)
    return undefined
  }

  let url: URL
  try {
    url = new URL(value, publicBaseUrl)
  } catch {
    issue(errors, nodeId, `${label} URL "${source}" is invalid.`, messageIndex)
    return undefined
  }

  const isLocalDev = url.protocol === 'http:' && (url.hostname === 'localhost' || url.hostname === '127.0.0.1')
  if (url.protocol !== 'https:' && !isLocalDev) {
    issue(errors, nodeId, `${label} URL must use HTTPS (or localhost during development).`, messageIndex)
    return undefined
  }
  return url.href
}

function validateMediaFormat(url: string, allowedExtensions: Set<string>, label: string, errors: LiveRcsIssue[], nodeId: string, messageIndex: number) {
  const extension = new URL(url).pathname.match(/\.[a-z0-9]+$/i)?.[0].toLowerCase()
  if (extension && !allowedExtensions.has(extension)) {
    issue(errors, nodeId, `${label} uses unsupported RCS media format "${extension}". Use JPG/GIF/PNG for images, H.263/M4V/MP4/MPEG/WebM for video, or PDF for documents.`, messageIndex)
  }
}

function compileAction(
  action: Action,
  nodeId: string,
  messageIndex: number,
  index: number,
  errors: LiveRcsIssue[],
  publicBaseUrl: string | undefined,
): LiveRcsAction | undefined {
  const labelLimit = rcsCapabilities.maxButtonLabelLength
  if (labelLimit && action.label.length > labelLimit) {
    issue(errors, nodeId, `Action "${action.label}" is ${action.label.length} characters; RCS suggestion labels allow at most ${labelLimit}.`, messageIndex)
  }
  const id = actionId(nodeId, messageIndex, index)
  if (action.type === 'reply') {
    return { id, label: action.label, type: 'reply', next: action.next, startScenarioId: action.startScenarioId, set: action.set }
  }
  if (action.type === 'open_url') {
    const url = resolvePublicUrl(action.url, publicBaseUrl, errors, nodeId, messageIndex, `Action "${action.label}"`)
    return url ? { id, label: action.label, type: 'open_url', url } : undefined
  }
  if (action.type === 'payment') {
    // The server turns this into a checkout link, so it needs the public base URL and a valid amount.
    if (!publicBaseUrl) {
      issue(errors, nodeId, `Payment action "${action.label}" needs a public base URL, so its checkout link is a full HTTPS address.`, messageIndex)
    }
    if (!/^\d{1,7}(\.\d{1,2})?$/.test(String(action.amount)) || Number(action.amount) <= 0) {
      issue(errors, nodeId, `Payment action "${action.label}" needs an amount with up to 2 decimals, such as 29.00.`, messageIndex)
    }
    if (!/^[A-Za-z]{3}$/.test(action.currency)) {
      issue(errors, nodeId, `Payment action "${action.label}" needs a 3-letter currency code, such as AUD.`, messageIndex)
    }
    return { id, label: action.label, type: 'payment', paid: action.paid, cancelled: action.cancelled }
  }
  issue(
    errors,
    nodeId,
    `Action "${action.label}" of type "${action.type}" has no configured Live RCS mapping. Use "reply", "open_url", or "payment".`,
    messageIndex,
  )
  return undefined
}

function compileChoices(choices: Choice[], nodeId: string, messageIndex: number, errors: LiveRcsIssue[]): LiveRcsReply[] {
  const labelLimit = rcsCapabilities.maxButtonLabelLength
  return choices.map((choice, index) => {
    if (labelLimit && choice.label.length > labelLimit) {
      issue(errors, nodeId, `Reply "${choice.label}" is ${choice.label.length} characters; RCS suggestion labels allow at most ${labelLimit}.`, messageIndex)
    }
    return {
      id: replyId(nodeId, messageIndex, index),
      label: choice.label,
      next: choice.next,
      set: choice.set,
    }
  })
}

function addSuggestions(
  previous: LiveRcsContent | undefined,
  choices: LiveRcsReply[] | undefined,
  actions: LiveRcsAction[] | undefined,
  errors: LiveRcsIssue[],
  nodeId: string,
  messageIndex: number,
) {
  if (!previous) {
    issue(errors, nodeId, 'Suggestions must immediately follow a business text, media, rich card, or carousel message.', messageIndex)
    return
  }
  const count = choices?.length ?? actions?.length ?? 0
  const kind = choices ? 'suggested_replies' : 'suggested_actions'
  const limit = maxTrailingButtons(rcsCapabilities, kind)
  if (count > limit) {
    issue(errors, nodeId, `${kind} has ${count} options; Live RCS allows at most ${limit}.`, messageIndex)
    return
  }
  if (choices) previous.replies = choices
  if (actions) previous.actions = actions
}

function compileNode(
  node: FlowNode,
  variables: VariableMap,
  options: LiveRcsPreflightOptions,
  errors: LiveRcsIssue[],
): LiveRcsNodePlan {
  const effectiveVariables = { ...variables, ...(node.set ?? {}) }
  const content: LiveRcsContent[] = []
  const inputs: LiveRcsInputExpectation[] = []
  const messages = node.messages ?? []

  for (let index = 0; index < messages.length; index++) {
    const authored = messages[index]
    if (authored.type === 'typing' || authored.type === 'delay') continue
    const message = deepInterpolate(authored, effectiveVariables) as Message

    if ('sender' in message && message.sender === 'user') {
      issue(errors, node.id, 'Live RCS flows cannot send an authored user message; wait for an inbound user reply instead.', index)
      continue
    }

    const id = messageId(node.id, index)
    const previous = content.at(-1)
    switch (message.type) {
      case 'text':
        if (message.text.length > MAX_TEXT_LENGTH) {
          issue(errors, node.id, `Text is ${message.text.length} characters; Live RCS allows at most ${MAX_TEXT_LENGTH}.`, index)
        }
        content.push({ id, nodeId: node.id, type: 'text', text: message.text })
        break
      case 'image':
      case 'video': {
        const url = resolvePublicUrl(message.url, options.publicBaseUrl, errors, node.id, index, message.type)
        if (url) {
          validateMediaFormat(url, message.type === 'image' ? RCS_IMAGE_EXTENSIONS : RCS_VIDEO_EXTENSIONS, message.type, errors, node.id, index)
          content.push({ id, nodeId: node.id, type: message.type, url, text: message.caption })
        }
        break
      }
      case 'document': {
        const url = resolvePublicUrl(message.url, options.publicBaseUrl, errors, node.id, index, 'Document')
        if (url) {
          validateMediaFormat(url, RCS_DOCUMENT_EXTENSIONS, 'Document', errors, node.id, index)
          content.push({
            id,
            nodeId: node.id,
            type: 'file',
            url,
            filename: message.filename,
            title: message.title,
            description: message.description,
          })
        }
        break
      }
      case 'rich_card': {
        if (message.title.length > (rcsCapabilities.maxCardTitleLength ?? Infinity)) {
          issue(errors, node.id, `Rich card title is ${message.title.length} characters; RCS allows at most ${rcsCapabilities.maxCardTitleLength} characters.`, index)
        }
        if (message.description && message.description.length > (rcsCapabilities.maxCardDescriptionLength ?? Infinity)) {
          issue(errors, node.id, `Rich card description is ${message.description.length} characters; RCS allows at most ${rcsCapabilities.maxCardDescriptionLength} characters.`, index)
        }
        const cardActionLimit = rcsCapabilities.maxRichCardSuggestions ?? rcsCapabilities.maxSuggestedActions
        if ((message.actions?.length ?? 0) > cardActionLimit) {
          issue(errors, node.id, `Rich card has ${message.actions?.length ?? 0} buttons; RCS allows at most ${cardActionLimit} on one card.`, index)
        }
        const actions = (message.actions ?? [])
          .map((action, actionIndex) => compileAction(action, node.id, index, actionIndex, errors, options.publicBaseUrl))
          .filter((action): action is LiveRcsAction => Boolean(action))
        const imageUrl = message.image
          ? resolvePublicUrl(message.image, options.publicBaseUrl, errors, node.id, index, 'Rich card image')
          : undefined
        if (imageUrl) validateMediaFormat(imageUrl, RCS_IMAGE_EXTENSIONS, 'Rich card image', errors, node.id, index)
        content.push({
          id,
          nodeId: node.id,
          type: 'card',
          title: message.title,
          description: message.description,
          url: imageUrl,
          ...(message.mediaHeight ? { mediaHeight: message.mediaHeight } : {}),
          actions,
        })
        break
      }
      case 'carousel': {
        if (message.cards.length < 2) {
          issue(errors, node.id, "RCS carousels require at least 2 cards; use a standalone rich card for one card.", index)
        }
        if (message.cards.length > rcsCapabilities.maxCarouselCards) {
          issue(errors, node.id, `RCS carousels allow at most ${rcsCapabilities.maxCarouselCards} cards.`, index)
        }
        const cards = message.cards.map((card, cardIndex) => {
          if (card.title.length > (rcsCapabilities.maxCardTitleLength ?? Infinity)) {
            issue(errors, node.id, `Carousel card title is ${card.title.length} characters; RCS allows at most ${rcsCapabilities.maxCardTitleLength} characters.`, index)
          }
          const description = card.description ?? card.subtitle
          if (description && description.length > (rcsCapabilities.maxCardDescriptionLength ?? Infinity)) {
            issue(errors, node.id, `Carousel card description is ${description.length} characters; RCS allows at most ${rcsCapabilities.maxCardDescriptionLength} characters.`, index)
          }
          const cardActionLimit = rcsCapabilities.maxCarouselCardButtons ?? rcsCapabilities.maxRichCardSuggestions ?? rcsCapabilities.maxSuggestedActions
          if ((card.actions?.length ?? 0) > cardActionLimit) {
            issue(errors, node.id, `Carousel card "${card.title}" has ${card.actions?.length ?? 0} buttons; RCS allows at most ${cardActionLimit} per card.`, index)
          }
          const imageUrl = card.image
            ? resolvePublicUrl(card.image, options.publicBaseUrl, errors, node.id, index, `Carousel card "${card.title}" image`)
            : undefined
          if (imageUrl) validateMediaFormat(imageUrl, RCS_IMAGE_EXTENSIONS, `Carousel card "${card.title}" image`, errors, node.id, index)
          return {
            id: card.id,
            title: card.title,
            description,
            imageUrl,
            actions: (card.actions ?? [])
              .map((action, actionIndex) => compileAction(action, node.id, index, cardIndex * 10 + actionIndex, errors, options.publicBaseUrl))
              .filter((action): action is LiveRcsAction => Boolean(action)),
          }
        })
        content.push({ id, nodeId: node.id, type: 'carousel', ...(message.mediaHeight ? { mediaHeight: message.mediaHeight } : {}), cards })
        break
      }
      case 'suggested_replies':
        addSuggestions(previous, compileChoices(message.options, node.id, index, errors), undefined, errors, node.id, index)
        break
      case 'suggested_actions': {
        const actions = message.actions
          .map((action, actionIndex) => compileAction(action, node.id, index, actionIndex, errors, options.publicBaseUrl))
          .filter((action): action is LiveRcsAction => Boolean(action))
        addSuggestions(previous, undefined, actions, errors, node.id, index)
        break
      }
      case 'input':
        inputs.push({ id, nodeId: node.id, variable: message.variable, next: message.next })
        break
      default:
        issue(
          errors,
          node.id,
          `Message type "${message.type}" has no native Live RCS mapping. Replace it with text, media/file, rich card, carousel, suggestions, or an input expectation.`,
          index,
        )
    }
  }

  if (node.actions?.length) {
    const replies = compileChoices(node.actions, node.id, messages.length, errors)
    addSuggestions(content.at(-1), replies, undefined, errors, node.id, messages.length)
  }

  return { nodeId: node.id, content, inputs }
}

/**
 * Creates a provider-neutral RCS transport plan. It does not send any data;
 * callers must reject a result with errors before creating a live session.
 */
export function preflightLiveRcsFlow(
  flow: FlowDefinition,
  options: LiveRcsPreflightOptions = {},
): LiveRcsPreflightResult {
  const errors: LiveRcsIssue[] = []
  const nodes = flow.nodes.map((node) => compileNode(node, flow.variables ?? {}, options, errors))
  checkPaymentRouting(flow, nodes, errors)
  return { success: errors.length === 0, errors, nodes }
}

/**
 * A payment waits for the customer, so its node cannot also auto-continue, and both outcome nodes must exist.
 * The server enforces the same rules when it creates the checkout.
 */
function checkPaymentRouting(flow: FlowDefinition, nodes: LiveRcsNodePlan[], errors: LiveRcsIssue[]) {
  const nodeIds = new Set(flow.nodes.map((node) => node.id))
  for (const plan of nodes) {
    const payments = plan.content
      .flatMap((content) => [...(content.actions ?? []), ...(content.cards ?? []).flatMap((card) => card.actions)])
      .filter((action) => action.type === 'payment')
    if (payments.length === 0) continue
    const node = flow.nodes.find((candidate) => candidate.id === plan.nodeId)
    if (payments.length > 1) issue(errors, plan.nodeId, 'A node can have only one payment action in Live RCS.')
    if (node?.next || node?.condition) {
      issue(errors, plan.nodeId, 'A node with a payment action must wait for the customer, so it cannot also set next or condition.')
    }
    for (const payment of payments) {
      for (const target of [payment.paid, payment.cancelled]) {
        if (!target || !nodeIds.has(target)) {
          issue(errors, plan.nodeId, `Payment action "${payment.label}" continues to node "${target ?? ''}", which does not exist.`)
        }
      }
    }
  }
}
