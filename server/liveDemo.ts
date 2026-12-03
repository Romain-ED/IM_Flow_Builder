import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { createFileInbox, createMemoryInbox, type InboundInbox, type InboxMessage } from './inboundInbox.js'
import type { CheckoutRecord, Env, GatewayResult, Json, LiveAction, LiveCheckoutPort, LiveContent, LiveDemoConfig, LiveMode, LiveSession, LiveSessionStore, RcsGateway } from './types.js'
import { createApplicationJwt, toVonageRcsMessage, verifyVonageSignedWebhook } from './vonageRcs.js'

const MAX_AUTO_HOPS = 50
const MAX_EVENTS = 500
const MAX_TIMELINE = 500
const LIVE_SCHEMA_VERSION = 1
const RCS_MENU_FLOW_ID = 'rcs-demo-menu'
const PROVIDER_STATUSES = new Set(['submitted', 'delivered', 'read', 'rejected', 'undeliverable', 'failed', 'updated'])

function enabled(value: unknown): boolean {
  return value === 'true' || value === '1'
}

/** `bundledFlowIds` are the built-in RCS flow ids from the build-generated file. They are the only flows Live RCS runs; env cannot add to them. */
export function getLiveDemoConfig(env: Env = process.env, projectRoot = process.cwd(), bundledFlowIds: string[] = []): LiveDemoConfig {
  const requestedMode = env.LIVE_RCS_MODE
  const mode: LiveMode = requestedMode === 'fake' || requestedMode === 'vonage' ? requestedMode : 'disabled'
  const allowedFlowIds = bundledFlowIds
  const storageDurable = enabled(env.LIVE_RCS_STORAGE_DURABLE)
  const demoEphemeralStorage = enabled(env.LIVE_RCS_DEMO_EPHEMERAL_STORAGE)
  const configuredRecipient = validRecipient(env.LIVE_RCS_TEST_RECIPIENT)
  const errors: string[] = []
  if (mode !== 'disabled' && !configuredRecipient) errors.push('LIVE_RCS_TEST_RECIPIENT must be a 7 to 15 digit phone number.')
  if (mode !== 'disabled' && allowedFlowIds.length === 0) errors.push('No built-in RCS flows are loaded. Run npm run build to generate server/generated/always-on-rcs-menu.json.')
  if (mode === 'vonage') {
    if (!env.LIVE_RCS_RCS_AGENT_ID) errors.push('LIVE_RCS_RCS_AGENT_ID is required for Vonage mode.')
    if (!env.LIVE_RCS_VONAGE_APPLICATION_ID) errors.push('LIVE_RCS_VONAGE_APPLICATION_ID is required for Vonage mode.')
    if (!env.LIVE_RCS_VONAGE_SIGNATURE_SECRET) errors.push('LIVE_RCS_VONAGE_SIGNATURE_SECRET is required for Vonage mode.')
    if (!env.LIVE_RCS_VONAGE_JWT && !env.LIVE_RCS_VONAGE_PRIVATE_KEY) {
      errors.push('LIVE_RCS_VONAGE_JWT or LIVE_RCS_VONAGE_PRIVATE_KEY is required for Vonage mode.')
    }
    if (!storageDurable && !demoEphemeralStorage) {
      errors.push('LIVE_RCS_STORAGE_DURABLE=true or LIVE_RCS_DEMO_EPHEMERAL_STORAGE=true is required for Vonage mode.')
    }
  }

  return {
    mode,
    configured: mode !== 'disabled' && errors.length === 0,
    errors,
    recipient: env.LIVE_RCS_TEST_RECIPIENT ?? null,
    allowedFlowIds,
    vonageJwt: env.LIVE_RCS_VONAGE_JWT ?? '',
    vonagePrivateKey: env.LIVE_RCS_VONAGE_PRIVATE_KEY ?? '',
    vonageApplicationId: env.LIVE_RCS_VONAGE_APPLICATION_ID ?? '',
    vonageSignatureSecret: env.LIVE_RCS_VONAGE_SIGNATURE_SECRET ?? '',
    rcsAgentId: env.LIVE_RCS_RCS_AGENT_ID ?? '',
    vonageApiUrl: env.LIVE_RCS_VONAGE_API_URL ?? 'https://api-eu.vonage.com/v1/messages',
    storagePath: resolve(env.LIVE_RCS_STORE_PATH ?? resolve(projectRoot, '.live-rcs-sessions.json')),
    storageDurable,
    demoEphemeralStorage,
    alwaysOnFlowPath: env.LIVE_RCS_ALWAYS_ON_FLOW_PATH ?? null,
    publicBaseUrl: configuredPublicBaseUrl(env),
  }
}

/** Public origin used to resolve root-relative media for sessions not created from a browser request (always-on starts). */
function configuredPublicBaseUrl(env: Env): string | null {
  const value = (env.LIVE_RCS_PUBLIC_BASE_URL || env.VCR_INSTANCE_PUBLIC_URL || '').trim()
  if (!value) return null
  try {
    return new URL(/^https?:\/\//i.test(value) ? value : `https://${value}`).origin
  } catch {
    return null
  }
}

export function publicLiveDemoDiagnostics(config: LiveDemoConfig) {
  return {
    mode: config.mode,
    ready: config.configured,
    recipient: config.recipient ? maskRecipient(config.recipient) : null,
    allowedFlowIds: config.allowedFlowIds,
    storage: config.mode === 'vonage'
      ? config.storageDurable
        ? 'durable'
        : config.demoEphemeralStorage
          ? 'single-instance storage — sessions are lost on restart'
          : 'not configured'
      : 'development file store',
    alwaysOnFlow: config.alwaysOnFlowPath ? 'configured' : 'not configured',
    errors: config.errors,
  }
}

function maskRecipient(value: string): string {
  return value.length <= 4 ? '••••' : `${'•'.repeat(Math.max(4, value.length - 4))}${value.slice(-4)}`
}

/** What a user sent, as plain text for the conversation view. Non-text messages become a short placeholder. */
function inboundDisplayText(payload: Json, postbackId: string | null | undefined): string {
  const text = payload?.text ?? payload?.message?.text
  if (typeof text === 'string' && text.trim()) return boundedText(text.trim(), 1000)
  if (postbackId) return '[Tapped an option that is no longer active]'
  const type = typeof payload?.message_type === 'string' && payload.message_type ? payload.message_type : 'unsupported'
  return `[${boundedText(type, 40)} message]`
}

function normalizedAddress(value: unknown): string {
  const normalized = String(value ?? '').replace(/[\s-]/g, '')
  return /^\+?\d+$/.test(normalized) ? normalized.replace(/^\+/, '') : normalized
}

/** RCS scenario-entry normalization: NFC, trim outer whitespace, lowercase; then full-string equality. */
export function normalizeRcsEntryTrigger(value: unknown): string {
  return String(value ?? '').normalize('NFC').trim().toLowerCase()
}

function matchesRcsEntryTrigger(trigger: unknown, text: unknown): boolean {
  const normalizedTrigger = normalizeRcsEntryTrigger(trigger)
  return Boolean(normalizedTrigger) && normalizedTrigger === normalizeRcsEntryTrigger(text)
}

function isRcsMenuFlow(flow: Json): boolean {
  return flow?.metadata?.id === RCS_MENU_FLOW_ID
}

function validRecipient(value: unknown): string | null {
  const normalized = normalizedAddress(value)
  return /^\d{7,15}$/.test(normalized) ? `+${normalized}` : null
}

function assertVonageInboundIdentity(config: LiveDemoConfig, payload: Json, recipient: string | null = config.recipient) {
  if (config.mode !== 'vonage') return
  if (payload.channel !== 'rcs') throw new Error('Webhook channel is not RCS.')
  if (normalizedAddress(payload.from) !== normalizedAddress(recipient)) {
    throw new Error('Inbound webhook sender does not match the configured recipient.')
  }
  if (normalizedAddress(payload.to) !== normalizedAddress(config.rcsAgentId)) {
    throw new Error('Inbound webhook destination does not match the configured RCS agent.')
  }
}

function assertVonageStatusIdentity(config: LiveDemoConfig, payload: Json, recipient: string | null = config.recipient) {
  if (config.mode !== 'vonage') return
  if (payload.channel !== 'rcs') throw new Error('Webhook channel is not RCS.')
  if (normalizedAddress(payload.to) !== normalizedAddress(recipient)) {
    throw new Error('Status webhook destination does not match the configured recipient.')
  }
  if (normalizedAddress(payload.from) !== normalizedAddress(config.rcsAgentId)) {
    throw new Error('Status webhook sender does not match the configured RCS agent.')
  }
}

function now() {
  return new Date().toISOString()
}

function normalizeStore(raw: Json): { sessions: LiveSession[] } {
  if (!raw || typeof raw !== 'object' || !Array.isArray(raw.sessions)) return { sessions: [] }
  return {
    sessions: raw.sessions.map((session: Json) => {
      const normalized: Json = {
        ...session,
        timeline: Array.isArray(session.timeline) ? session.timeline : [],
        nextTimelineOrdinal: Number.isInteger(session.nextTimelineOrdinal)
          ? session.nextTimelineOrdinal
          : Array.isArray(session.timeline) ? session.timeline.reduce((max: number, item: Json) => Math.max(max, Number(item.ordinal) || 0), 0) + 1 : 1,
        timelineTruncated: Boolean(session.timelineTruncated),
        pendingInput: session.pendingInput
          ? { ...session.pendingInput, inputType: session.pendingInput.inputType ?? 'text' }
          : null,
        provider: session.provider && typeof session.provider === 'object'
          ? session.provider
          : { latestStatus: null, updatedAt: null },
        activity: session.activity && typeof session.activity === 'object'
          ? session.activity
          : { latestInbound: null, latestOutbound: null, latestProvider: null },
      }
      if (normalized.status === 'awaiting_trigger' && !isRcsMenuFlow(normalized.flow)) {
        normalized.status = 'stopped'
        normalized.updatedAt = now()
      }
      return normalized
    }),
  }
}

export class FileLiveSessionStore implements LiveSessionStore {
  path: string
  state: { sessions: LiveSession[] }

  constructor(path: string) {
    this.path = path
    this.state = this.read()
  }

  read(): { sessions: LiveSession[] } {
    try {
      return normalizeStore(JSON.parse(readFileSync(this.path, 'utf8')))
    } catch {
      return { sessions: [] }
    }
  }

  write() {
    mkdirSync(dirname(this.path), { recursive: true })
    const temporaryPath = `${this.path}.${process.pid}.tmp`
    writeFileSync(temporaryPath, JSON.stringify(this.state, null, 2), { mode: 0o600 })
    renameSync(temporaryPath, this.path)
  }

  list(): LiveSession[] {
    return this.state.sessions
  }

  get(id: string): LiveSession | null {
    return this.state.sessions.find((session) => session.id === id) ?? null
  }

  save(session: LiveSession): LiveSession {
    const index = this.state.sessions.findIndex((entry) => entry.id === session.id)
    if (index === -1) this.state.sessions.push(session)
    else this.state.sessions[index] = session
    this.write()
    return session
  }
}

export class FakeRcsGateway implements RcsGateway {
  async send(content: LiveContent): Promise<GatewayResult> {
    return { providerMessageId: `fake-${randomUUID()}`, status: 'submitted', content }
  }
}

function providerErrorDetail(payload: Json): string {
  if (!payload || typeof payload !== 'object') return ''
  const detail = payload.detail ?? payload.message ?? payload.error ?? payload.title
  if (typeof detail === 'string') return detail.slice(0, 500)
  try {
    return JSON.stringify(payload).slice(0, 500)
  } catch {
    return ''
  }
}

/** Raised when Vonage refuses an outbound message. `details` is already masked: phone numbers and token-like strings are removed. */
export class ProviderRejectedError extends Error {
  httpStatus: number
  details: Json

  constructor(message: string, httpStatus: number, details: Json) {
    super(message)
    this.name = 'ProviderRejectedError'
    this.httpStatus = httpStatus
    this.details = details
  }
}

function maskProviderText(value: unknown, limit = 300): string {
  return boundedText(String(value).replace(/\d{7,}/g, '[number]').replace(/eyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, '[token]'), limit)
}

/** A URL without its long path segments, so a checkout token never reaches the diagnostics. */
function redactedUrl(value: string): string {
  try {
    const url = new URL(value)
    return `${url.protocol}//${url.host}${url.pathname.replace(/[A-Za-z0-9_-]{20,}/g, '[token]')}`
  } catch {
    return '[invalid url]'
  }
}

/** Keeps the fields Vonage uses to explain a rejection, plus the shape of the message that was sent. */
function describeRejectedMessage(payload: Json, outbound: Json): Json {
  const pick = (value: unknown) => (typeof value === 'string' || typeof value === 'number' ? maskProviderText(value) : undefined)
  const invalidParameters = Array.isArray(payload?.invalid_parameters)
    ? payload.invalid_parameters.slice(0, 5).map((item: Json) => ({ name: pick(item?.name), reason: pick(item?.reason ?? item?.message) }))
    : undefined
  const suggestions: Json[] = Array.isArray(outbound.suggestions) ? outbound.suggestions : []
  return {
    response: {
      title: pick(payload?.title),
      type: pick(payload?.type),
      detail: pick(payload?.detail),
      fields: payload && typeof payload === 'object' ? Object.keys(payload).slice(0, 20) : [],
      ...(invalidParameters ? { invalidParameters } : {}),
    },
    request: {
      messageType: pick(outbound.message_type),
      textLength: typeof outbound.text === 'string' ? outbound.text.length : null,
      suggestions: suggestions.slice(0, 11).map((suggestion) => ({
        type: pick(suggestion.type),
        labelLength: typeof suggestion.text === 'string' ? suggestion.text.length : null,
        url: typeof suggestion.url === 'string' ? redactedUrl(suggestion.url) : undefined,
      })),
    },
  }
}

export class VonageRcsGateway implements RcsGateway {
  config: LiveDemoConfig
  fetch: typeof fetch

  constructor(config: LiveDemoConfig, fetchImpl: typeof fetch = fetch) {
    this.config = config
    this.fetch = fetchImpl
  }

  async send(content: LiveContent, recipient: string | null = this.config.recipient): Promise<GatewayResult> {
    const outbound = toVonageRcsMessage(content, { ...this.config, recipient })
    const response = await this.fetch(this.config.vonageApiUrl, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${createApplicationJwt(this.config)}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(outbound),
      signal: AbortSignal.timeout(10_000),
    })
    const payload: Json = await response.json().catch(() => ({}))
    if (!response.ok) {
      const detail = providerErrorDetail(payload)
      throw new ProviderRejectedError(
        `Vonage Messages API rejected the message (${response.status})${detail ? `: ${detail}` : '.'}`,
        response.status,
        describeRejectedMessage(payload, outbound),
      )
    }
    return { providerMessageId: payload.message_uuid ?? payload.uuid ?? randomUUID(), status: 'submitted', content }
  }
}

/** The parts of a session that one inbound message can change. Restored when routing fails, so the retried delivery starts from the same state. */
function captureRoutingState(session: LiveSession): Json {
  return structuredClone({
    variables: session.variables,
    currentNodeId: session.currentNodeId,
    status: session.status,
    pendingInput: session.pendingInput,
    pendingPayment: session.pendingPayment ?? null,
    correlation: session.correlation,
    processedInbound: session.processedInbound,
    outbound: session.outbound,
    events: session.events,
    timeline: session.timeline,
    nextTimelineOrdinal: session.nextTimelineOrdinal,
    timelineTruncated: session.timelineTruncated,
    activity: session.activity,
    provider: session.provider,
    updatedAt: session.updatedAt,
  })
}

function restoreRoutingState(session: LiveSession, state: Json) {
  Object.assign(session, state)
}

function event(session: LiveSession, type: string, details: Record<string, unknown> = {}) {
  session.events.push({ id: randomUUID(), at: now(), type, ...details })
  if (session.events.length > MAX_EVENTS) session.events.splice(0, session.events.length - MAX_EVENTS)
}

function boundedText(value: unknown, limit = 1000): string {
  if (typeof value !== 'string') return ''
  const cleaned = Array.from(value).filter((character) => {
    const code = character.codePointAt(0) ?? 0
    return code !== 127 && (code >= 32 || code === 9 || code === 10 || code === 13)
  }).join('')
  const chars = Array.from(cleaned)
  return chars.length > limit ? `${chars.slice(0, limit).join('')}…` : cleaned
}

function isSensitiveKey(key: string): boolean {
  return /(password|secret|token|credential|auth|otp|pin|verification|code)/i.test(key)
}

function presenterVariables(session: LiveSession) {
  const allowed = new Set(session.flow?.metadata?.livePublicVariables ?? [])
  return Object.fromEntries(Object.entries(session.variables ?? {}).filter(([key, value]) => {
    if (!allowed.has(key) || isSensitiveKey(key)) return false
    return value === null || typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean'
  }).map(([key, value]) => [key, typeof value === 'string' ? boundedText(value, 256) : value]))
}

function presenterText(session: LiveSession, value: unknown): string {
  let text = boundedText(value)
  for (const [key, value] of Object.entries(session.variables ?? {})) {
    if (isSensitiveKey(key) || !new Set(session.flow?.metadata?.livePublicVariables ?? []).has(key)) {
      if (value !== null && value !== undefined && String(value)) text = text.split(String(value)).join('[hidden]')
    }
  }
  if (/Bearer\s+[A-Za-z0-9._~-]+|-----BEGIN [A-Z ]+-----|(?:token|secret|password|private[_ -]?key)\s*[:=]\s*[^\s]+/i.test(text)) return '[redacted]'
  return text
}

function presenterUrl(value: unknown): string {
  if (typeof value !== 'string' || !value.trim()) return ''
  if (/Bearer\s+|eyJ[A-Za-z0-9_-]+\.|-----BEGIN [A-Z ]+-----/i.test(value)) return ''
  try {
    const url = new URL(value.trim())
    const localHttp = url.protocol === 'http:' && (url.hostname === 'localhost' || url.hostname === '127.0.0.1')
    if (url.protocol !== 'https:' && !localHttp) return ''
    for (const key of [...url.searchParams.keys()]) {
      if (/(token|secret|sig|signature|key|auth|credential)/i.test(key)) url.searchParams.delete(key)
    }
    url.username = ''
    url.password = ''
    return boundedText(url.toString(), 1000)
  } catch {
    return ''
  }
}

function displayAction(action: Json) {
  if (!action || typeof action !== 'object' || typeof action.label !== 'string') return null
  if (action.kind === 'reply' || action.type === 'reply') return { type: 'reply', label: boundedText(action.label, 160) }
  return { type: 'display_only', label: boundedText(action.label, 160) }
}

function liveMessageFromContent(content: Json, sender: string, session: LiveSession): Json {
  const base = { sender }
  if (!content || typeof content !== 'object') return null
  if (content.type === 'text') return { type: 'text', ...base, text: presenterText(session, content.text) }
  if (content.type === 'image' || content.type === 'video') return {
    type: content.type,
    ...base,
    url: presenterUrl(content.url),
    ...(content.type === 'video' && content.thumbnailUrl && presenterUrl(content.thumbnailUrl) ? { thumbnailUrl: presenterUrl(content.thumbnailUrl) } : {}),
    ...(content.type === 'video' && content.durationLabel ? { durationLabel: boundedText(content.durationLabel, 64) } : {}),
    ...(content.text ? { caption: presenterText(session, content.text) } : {}),
  }
  if (content.type === 'file' || content.type === 'document') return {
    type: 'document',
    ...base,
    url: presenterUrl(content.url),
    filename: presenterText(session, content.filename),
    ...(content.title ? { title: presenterText(session, content.title) } : {}),
    ...(content.description ? { description: presenterText(session, content.description) } : {}),
  }
  if (content.type === 'card' || content.type === 'rich_card') return {
    type: 'rich_card',
    ...base,
    ...(content.url ? { image: presenterUrl(content.url) } : {}),
    ...(content.mediaHeight ? { mediaHeight: content.mediaHeight } : {}),
    title: presenterText(session, content.title),
    ...(content.description ? { description: presenterText(session, content.description) } : {}),
    ...(Array.isArray(content.actions) ? { actions: content.actions.map(displayAction).filter(Boolean) } : {}),
  }
  if (content.type === 'carousel' && Array.isArray(content.cards)) return {
    type: 'carousel',
    ...base,
    ...(content.mediaHeight ? { mediaHeight: content.mediaHeight } : {}),
    cards: content.cards.map((card: Json) => ({
      id: boundedText(card.id, 160),
      ...(card.imageUrl || card.image ? { image: presenterUrl(card.imageUrl ?? card.image) } : {}),
      title: presenterText(session, card.title),
      ...(card.description ? { description: presenterText(session, card.description) } : {}),
      ...(card.subtitle ? { subtitle: presenterText(session, card.subtitle) } : {}),
      ...(card.price ? { price: presenterText(session, card.price) } : {}),
      ...(Array.isArray(card.actions) ? { actions: card.actions.map(displayAction).filter(Boolean) } : {}),
    })),
  }
  return null
}

function previewForMessage(message: Json): string {
  if (!message) return ''
  if (message.type === 'text') return message.text
  if (message.type === 'document') return message.title ?? message.filename
  if (message.type === 'rich_card') return message.title
  if (message.type === 'carousel') return message.cards?.[0]?.title ?? 'Carousel'
  return message.type
}

function appendTimeline(session: LiveSession, { sender, nodeId, message, at = now() }: { sender: string; nodeId?: string | null; message: Json; at?: string }) {
  if (!message) return null
  const item = {
    id: randomUUID(),
    ordinal: session.nextTimelineOrdinal ?? 1,
    at,
    nodeId: nodeId ?? null,
    sender,
    message,
  }
  session.nextTimelineOrdinal = item.ordinal + 1
  session.timeline ??= []
  session.timeline.push(item)
  if (session.timeline.length > MAX_TIMELINE) {
    session.timeline.splice(0, session.timeline.length - MAX_TIMELINE)
    session.timelineTruncated = true
  }
  const activity = { at: item.at, nodeId: item.nodeId, preview: boundedText(previewForMessage(message), 240) }
  if (sender === 'user') session.activity.latestInbound = { ...activity, kind: 'inbound' }
  else session.activity.latestOutbound = { ...activity, kind: 'outbound' }
  session.updatedAt = item.at
  return item
}

function normalizedProviderStatus(value: unknown): string {
  const status = String(value ?? '').toLowerCase()
  return PROVIDER_STATUSES.has(status) ? status : 'updated'
}

function presenterSnapshot(session: LiveSession) {
  return {
    schemaVersion: LIVE_SCHEMA_VERSION,
    id: session.id,
    status: session.status,
    recipient: maskRecipient(session.recipient),
    currentNodeId: session.currentNodeId ?? null,
    pendingInput: session.pendingInput ? { nodeId: session.pendingInput.nodeId, inputType: session.pendingInput.inputType } : null,
    variables: presenterVariables(session),
    timeline: (session.timeline ?? []).map((item) => ({ ...item, message: { ...item.message } })),
    timelineTruncated: Boolean(session.timelineTruncated),
    activity: session.activity ?? { latestInbound: null, latestOutbound: null, latestProvider: null },
    provider: session.provider ?? { latestStatus: null, updatedAt: null },
    updatedAt: session.updatedAt,
  }
}

/** Masks phone-like digit runs and bounds length. Diagnostics are copied into support requests, so raw numbers stay out. */
function maskedText(value: unknown, limit: number): string | null {
  if (typeof value !== 'string' && typeof value !== 'number') return null
  return boundedText(String(value).replace(/\d{7,}/g, '[number]'), limit) || null
}
function safeDiagnostic(entry: Json, index: number) {
  const masked = {
    error: maskedText(entry.error, 300),
    reason: maskedText(entry.reason, 200),
    providerCode: maskedText(entry.providerCode, 40),
    providerDetail: maskedText(entry.providerDetail, 300),
  }
  return {
    id: String(index + 1),
    at: entry.at,
    type: entry.type,
    ...(entry.nodeId ? { nodeId: entry.nodeId } : {}),
    ...(entry.status ? { status: normalizedProviderStatus(entry.status) } : {}),
    ...(entry.providerStatus ? { providerStatus: boundedText(String(entry.providerStatus), 40) } : {}),
    ...(entry.sessionStatus ? { sessionStatus: boundedText(String(entry.sessionStatus), 40) } : {}),
    ...(typeof entry.recognized === 'boolean' ? { recognized: entry.recognized } : {}),
    ...(entry.messageType ? { messageType: boundedText(entry.messageType, 80) } : {}),
    ...(typeof entry.httpStatus === 'number' ? { httpStatus: entry.httpStatus } : {}),
    ...(entry.providerRejection ? { providerRejection: maskDeep(entry.providerRejection) } : {}),
    ...Object.fromEntries(Object.entries(masked).filter(([, value]) => value !== null)),
  }
}

/** Masks every string in a diagnostic value, however deeply it is nested. */
function maskDeep(value: Json, depth = 0): Json {
  if (depth > 4) return '[omitted]'
  if (typeof value === 'string') return maskProviderText(value)
  if (Array.isArray(value)) return value.slice(0, 20).map((item: Json) => maskDeep(item, depth + 1))
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).slice(0, 30).map(([key, item]) => [key, maskDeep(item, depth + 1)]))
  }
  return value
}

/** Vonage reports a rejection reason in the status callback's `error` object: `title` is the numeric code, `detail` the text. */
function providerErrorFields(error: unknown): { providerCode?: string; providerDetail?: string } {
  if (!error || typeof error !== 'object') return {}
  const { title, detail } = error as Json
  return {
    ...(title != null ? { providerCode: boundedText(String(title), 40) } : {}),
    ...(typeof detail === 'string' ? { providerDetail: boundedText(detail, 300) } : {}),
  }
}

function matchTrigger(triggers: Json[] | undefined, text: string): Json {
  return (triggers ?? []).find((trigger: Json) => trigger.keywords.some((keyword: string) => {
    const escaped = keyword.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    return new RegExp(`\\b${escaped}\\b`, trigger.caseSensitive ? '' : 'i').test(text)
  })) ?? null
}

/** Allowlisted by the operator, or part of the server-bundled always-on file (trusted repo content, never browser-supplied). */
function isAllowedFlowId(config: LiveDemoConfig, id: unknown): boolean {
  return config.allowedFlowIds.includes(id as string) || (config.trustedAlwaysOnFlowIds ?? []).includes(id as string)
}
function validateScenarioCatalog(catalog: unknown, config: LiveDemoConfig): Record<string, Json> {
  if (!Array.isArray(catalog)) throw new Error('Live RCS scenario catalog must be an array.')
  const targets: Record<string, Json> = {}
  for (const entry of catalog) {
    const id = entry?.id
    const flow = entry?.flow
    if (typeof id !== 'string' || !id || !flow || typeof flow !== 'object') throw new Error('Live RCS scenario catalog entries require an id and flow.')
    if (targets[id]) throw new Error(`Live RCS scenario catalog contains duplicate id "${id}".`)
    const metadataId = flow.metadata?.id
    if (typeof metadataId !== 'string' || !metadataId) throw new Error(`Live RCS scenario "${id}" requires a metadata.id.`)
    if (!isAllowedFlowId(config, metadataId)) throw new Error(`Live RCS scenario "${id}" (flow "${metadataId}") is not allowlisted for Live RCS.`)
    if (flow.metadata?.channel !== 'rcs') throw new Error(`Live RCS scenario "${id}" must use the RCS channel.`)
    if (typeof flow.metadata?.trigger !== 'string' || !normalizeRcsEntryTrigger(flow.metadata.trigger)) throw new Error(`Live RCS scenario "${id}" requires a non-empty metadata.trigger.`)
    if (!Array.isArray(flow.nodes) || !flow.start || !flow.nodes.some((node: Json) => node?.id === flow.start)) throw new Error(`Live RCS scenario "${id}" is missing a valid start state.`)
    targets[id] = flow
  }
  return targets
}

function evaluateCondition(condition: Json, variables: Record<string, Json>): boolean {
  const actual = variables[condition.variable]
  switch (condition.operator) {
    case 'equals': return actual === condition.value
    case 'not_equals': return actual !== condition.value
    case 'exists': return actual !== undefined && actual !== null && actual !== ''
    case 'contains': return String(actual ?? '').includes(String(condition.value ?? ''))
    case 'greater_than': return Number(actual) > Number(condition.value)
    case 'less_than': return Number(actual) < Number(condition.value)
    default: return false
  }
}

function interpolate(value: Json, variables: Record<string, Json>): Json {
  if (typeof value === 'string') return value.replace(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g, (_: string, key: string) => variables[key] == null ? '' : String(variables[key]))
  if (Array.isArray(value)) return value.map((item: Json) => interpolate(item, variables))
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, interpolate(entry, variables)]))
  return value
}

function resolveMediaUrl(source: unknown, publicBaseUrl?: string | null): string | undefined {
  if (typeof source !== 'string' || !source.trim() || source.trim().startsWith('//')) return undefined
  const value = source.trim()
  const isRootRelative = value.startsWith('/')
  const isHttpAbsolute = /^https?:\/\//i.test(value)
  if (!isRootRelative && !isHttpAbsolute) return undefined
  try {
    const url = new URL(value, publicBaseUrl ?? undefined)
    const localHttp = url.protocol === 'http:' && (url.hostname === 'localhost' || url.hostname === '127.0.0.1')
    if (url.protocol !== 'https:' && !localHttp) return undefined
    return url.toString()
  } catch {
    return undefined
  }
}

function interactionId(nodeId: string, messageIndex: number, kind: string, index: number): string {
  return `${nodeId}:m:${messageIndex}:${kind}:${index}`
}

/** Actions attached to one authored message: suggested actions, and card actions for rich cards and carousels. */
function messageActions(message: Json): Json[] {
  if (!message || typeof message !== 'object') return []
  const direct: Json[] = Array.isArray(message.actions) ? message.actions : []
  const cardActions: Json[] = Array.isArray(message.cards)
    ? message.cards.flatMap((card: Json) => (card && Array.isArray(card.actions) ? card.actions : []))
    : []
  return [...direct, ...cardActions]
}

/** Swaps each `payment` action in a node for the `open_url` link to its hosted checkout. */
function withPaymentLink(node: Json, link: Json): Json {
  const swap = (actions: Json[]) => actions.map((action: Json) => (action?.type === 'payment' ? link : action))
  const messages = (node.messages ?? []).map((message: Json) => {
    if (!message || typeof message !== 'object') return message
    const copy = { ...message }
    if (Array.isArray(message.actions)) copy.actions = swap(message.actions)
    if (Array.isArray(message.cards)) {
      copy.cards = message.cards.map((card: Json) => (card && Array.isArray(card.actions) ? { ...card, actions: swap(card.actions) } : card))
    }
    return copy
  })
  return { ...node, messages }
}

function createAction(action: Json, nodeId: string, messageIndex: number, index: number, publicBaseUrl?: string | null): LiveAction {
  if (action.type === 'reply') return { id: interactionId(nodeId, messageIndex, 'action', index), label: action.label, kind: 'reply', next: action.next, startScenarioId: action.startScenarioId, set: action.set }
  // Root-relative links resolve against the public base URL, with the same rules as media.
  if (action.type === 'open_url') return { id: interactionId(nodeId, messageIndex, 'action', index), label: action.label, kind: 'open_url', url: resolveMediaUrl(action.url, publicBaseUrl) ?? action.url }
  throw new Error(`Unsupported Live RCS action type "${action.type}".`)
}

function inboundPostbackId(payload: Json): string | null {
  const source = payload ?? {}
  const candidates = [
    source.reply?.id,
    source.reply?.postback_data,
    source.reply?.postbackData,
    source.reply?.payload,
    source.reply?.data?.id,
    source.reply?.data?.postback_data,
    source.reply?.data?.postbackData,
    source.button?.id,
    source.button?.postback_data,
    source.button?.postbackData,
    source.button?.payload,
    source.button?.data?.id,
    source.button?.data?.postback_data,
    source.button?.data?.postbackData,
    source.postback_data,
    source.postbackData,
    source.data?.postback_data,
    source.data?.postbackData,
  ]
  return (candidates.find((value: unknown) => typeof value === 'string' && value) as string | undefined) ?? null
}

function objectKeys(value: unknown): string[] {
  return value && typeof value === 'object' && !Array.isArray(value) ? Object.keys(value).sort() : []
}

export function summarizeInboundPayload(payload: Json) {
  const source = payload ?? {}
  const text = source.text ?? source.message?.text
  return {
    eventId: source.message_uuid ?? source.uuid ?? source.id ?? null,
    channel: source.channel ?? null,
    messageType: source.message_type ?? null,
    from: source.from ? maskRecipient(String(source.from)) : null,
    to: source.to ? maskRecipient(String(source.to)) : null,
    topLevelKeys: objectKeys(source),
    replyKeys: objectKeys(source.reply),
    buttonKeys: objectKeys(source.button),
    messageKeys: objectKeys(source.message),
    dataKeys: objectKeys(source.data),
    postbackId: inboundPostbackId(source),
    textLength: typeof text === 'string' ? text.length : null,
  }
}

function collectContent(session: LiveSession, node: Json, variables: Record<string, Json>): { content: LiveContent[]; pendingInput: Json } {
  const content: LiveContent[] = []
  let pendingInput: Json = null
  for (let index = 0; index < (node.messages ?? []).length; index++) {
    const message = interpolate(node.messages[index], variables)
    if (message.type === 'typing' || message.type === 'delay') continue
    if (message.sender === 'user') throw new Error('Authored user messages cannot be sent in Live RCS.')
    const previous = content.at(-1)
    if (message.type === 'text') content.push({ id: interactionId(node.id, index, 'content', 0), type: 'text', text: message.text })
    else if (message.type === 'image' || message.type === 'video') {
      const url = resolveMediaUrl(message.url, session.publicBaseUrl)
      if (message.type === 'video' && !url) throw new Error('Video messages require a valid public HTTP(S) URL.')
      content.push({
        id: interactionId(node.id, index, 'content', 0),
        type: message.type,
        url,
        ...(message.type === 'video' && message.thumbnailUrl ? { thumbnailUrl: resolveMediaUrl(message.thumbnailUrl, session.publicBaseUrl) } : {}),
        ...(message.type === 'video' && message.durationLabel ? { durationLabel: boundedText(message.durationLabel, 64) } : {}),
        text: message.caption,
      })
    }
    else if (message.type === 'document') content.push({ id: interactionId(node.id, index, 'content', 0), type: 'file', url: resolveMediaUrl(message.url, session.publicBaseUrl), filename: message.filename, title: message.title, description: message.description })
    else if (message.type === 'rich_card') content.push({ id: interactionId(node.id, index, 'content', 0), type: 'card', title: message.title, description: message.description, url: resolveMediaUrl(message.image, session.publicBaseUrl), ...(message.mediaHeight ? { mediaHeight: message.mediaHeight } : {}), actions: (message.actions ?? []).map((action: Json, actionIndex: number) => createAction(action, node.id, index, actionIndex, session.publicBaseUrl)) })
    else if (message.type === 'carousel') content.push({ id: interactionId(node.id, index, 'content', 0), type: 'carousel', ...(message.mediaHeight ? { mediaHeight: message.mediaHeight } : {}), cards: message.cards.map((card: Json, cardIndex: number) => ({ id: card.id, title: card.title, description: card.description ?? card.subtitle, imageUrl: resolveMediaUrl(card.image, session.publicBaseUrl), actions: (card.actions ?? []).map((action: Json, actionIndex: number) => createAction(action, node.id, index, cardIndex * 10 + actionIndex, session.publicBaseUrl)) })) })
    else if (message.type === 'suggested_replies') {
      if (!previous) throw new Error('Suggestions require a preceding content message.')
      previous.replies = message.options.map((choice: Json, optionIndex: number) => ({ id: interactionId(node.id, index, 'reply', optionIndex), label: choice.label, kind: 'reply', next: choice.next, set: choice.set }))
    } else if (message.type === 'suggested_actions') {
      if (!previous) throw new Error('Suggestions require a preceding content message.')
      previous.actions = message.actions.map((action: Json, actionIndex: number) => createAction(action, node.id, index, actionIndex, session.publicBaseUrl))
    } else if (message.type === 'input') {
      pendingInput = { variable: message.variable, next: message.next, inputType: message.inputType }
    } else {
      throw new Error(`Message type "${message.type}" is not enabled for Live RCS.`)
    }
  }
  if (node.actions?.length) {
    const previous = content.at(-1)
    if (!previous) throw new Error('Node actions require a preceding content message.')
    previous.replies = node.actions.map((choice: Json, choiceIndex: number) => ({ id: interactionId(node.id, node.messages?.length ?? 0, 'reply', choiceIndex), label: choice.label, kind: 'reply', next: choice.next, set: choice.set }))
  }
  return { content, pendingInput }
}

function sessionDiagnosticsView(session: LiveSession) {
  return {
    id: session.id,
    status: session.status,
    recipient: maskRecipient(session.recipient),
    currentNodeId: session.currentNodeId ?? null,
    createdAt: session.createdAt,
    updatedAt: session.updatedAt,
    outboundCount: session.outbound?.length ?? 0,
    eventCount: session.events?.length ?? 0,
  }
}

export class LiveDemoService {
  config: LiveDemoConfig
  store: LiveSessionStore
  gateway: RcsGateway
  inbox: InboundInbox
  webhookReplayIds: Map<string, number>
  /** Hosted checkouts for `payment` actions. Null until app.ts connects them with `useCheckouts`. */
  paymentCheckouts: LiveCheckoutPort | null = null
  diagnosticEvents: Json[]
  _alwaysOnFlowCache: { flow: Json; catalog: Json[] | undefined } | null | undefined
  _alwaysOnFlowError?: string

  constructor(
    config: LiveDemoConfig,
    store: LiveSessionStore = new FileLiveSessionStore(config.storagePath),
    gateway: RcsGateway = config.mode === 'vonage' ? new VonageRcsGateway(config) : new FakeRcsGateway(),
    inbox?: InboundInbox,
  ) {
    this.config = config
    this.store = store
    this.gateway = gateway
    // Only the default file-backed setup persists unmatched messages; injected stores (tests) stay in memory.
    this.inbox = inbox ?? (store instanceof FileLiveSessionStore
      ? createFileInbox(resolve(dirname(config.storagePath), 'unmatched-inbound.json'))
      : createMemoryInbox())
    this.webhookReplayIds = new Map()
    this.diagnosticEvents = []
    this._alwaysOnFlowCache = undefined
  }

  /** Connects the hosted checkout service so sessions can send `payment` actions and resume after them. */
  useCheckouts(checkouts: LiveCheckoutPort) {
    this.paymentCheckouts = checkouts
  }

  diagnostics() {
    const diagnostics = publicLiveDemoDiagnostics(this.config)
    // Load now so a bad always-on file or allowlist mismatch shows here instead of failing silently on an inbound message.
    if (this.config.alwaysOnFlowPath && !this.loadAlwaysOnFlow()) {
      diagnostics.alwaysOnFlow = `error: ${this._alwaysOnFlowError ?? 'could not load always-on flow'}`
    }
    return diagnostics
  }

  recordDiagnostic(details: Record<string, unknown>) {
    this.diagnosticEvents ??= []
    this.diagnosticEvents.push({ id: randomUUID(), at: now(), ...details })
    if (this.diagnosticEvents.length > MAX_EVENTS) this.diagnosticEvents.splice(0, this.diagnosticEvents.length - MAX_EVENTS)
  }

  listSessions() {
    return this.store.list()
      .map((session) => presenterSnapshot(session))
      .sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)))
  }

  /** Sessions and unmatched inbound messages grouped by phone number, newest first. Includes full numbers: callers must authenticate. */
  conversations() {
    type Group = { phone: string; sessions: LiveSession[]; unmatched: InboxMessage[] }
    const groups = new Map<string, Group>()
    const groupFor = (phone: string, preferPhone: boolean): Group => {
      const key = normalizedAddress(phone) || 'unknown'
      let group = groups.get(key)
      if (!group) {
        group = { phone, sessions: [], unmatched: [] }
        groups.set(key, group)
      } else if (preferPhone) group.phone = phone
      return group
    }
    for (const session of this.store.list()) groupFor(session.recipient || 'unknown', true).sessions.push(session)
    for (const message of this.inbox.list()) {
      groupFor(/^\d+$/.test(message.from) ? `+${message.from}` : message.from, false).unmatched.push(message)
    }
    return [...groups.values()]
      .map(({ phone, sessions, unmatched }) => {
        const ordered = sessions.slice().sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)))
        const items = [
          ...ordered.flatMap((session) => (session.timeline ?? []).map((item) => ({ sender: item.sender, at: item.at, preview: boundedText(previewForMessage(item.message), 120) }))),
          ...unmatched.map((message) => ({ sender: 'user', at: message.at, preview: boundedText(message.text, 120) })),
        ].sort((a, b) => a.at.localeCompare(b.at))
        const updatedAt = [...ordered.map((session) => String(session.updatedAt)), ...unmatched.map((message) => message.at)].sort().at(-1) ?? ''
        return {
          phone,
          updatedAt,
          messageCount: items.length,
          lastMessage: items.at(-1) ?? null,
          unmatched: unmatched.map(({ id, at, text }) => ({ id, at, text })),
          sessions: ordered.map((session) => presenterSnapshot(session)),
        }
      })
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
  }

  diagnosticsLog(sessionId?: string) {
    const session = sessionId ? this.store.get(sessionId) : null
    return {
      generatedAt: now(),
      session: session ? sessionDiagnosticsView(session) : null,
      diagnostics: (this.diagnosticEvents ?? []).map(safeDiagnostic),
    }
  }

  /** Forgets a delivery's replay id after a failed attempt, so Vonage's retry of that delivery is processed rather than ignored as a duplicate. */
  releaseWebhookReplayId(jti: string | null | undefined) {
    if (jti) this.webhookReplayIds.delete(jti)
  }

  claimWebhookReplayId(jti: string | null | undefined): boolean {
    if (!jti) return true
    const nowMs = Date.now()
    for (const [key, expiresAt] of this.webhookReplayIds) {
      if (expiresAt <= nowMs) this.webhookReplayIds.delete(key)
    }
    if (this.webhookReplayIds.has(jti)) return false
    this.webhookReplayIds.set(jti, nowMs + 5 * 60 * 1000)
    return true
  }

  loadAlwaysOnFlow() {
    if (!this.config.alwaysOnFlowPath) return null
    if (this._alwaysOnFlowCache !== undefined) return this._alwaysOnFlowCache
    try {
      const raw = JSON.parse(readFileSync(this.config.alwaysOnFlowPath, 'utf8'))
      if (!raw || typeof raw !== 'object') throw new Error('Always-on flow config must be a JSON object.')
      const { flow, catalog } = raw
      if (!flow || typeof flow !== 'object') throw new Error('Always-on flow config requires a "flow" property.')
      if (!isRcsMenuFlow(flow)) throw new Error('Always-on flow must use the RCS MENU flow.')
      if (!isAllowedFlowId(this.config, flow.metadata?.id)) throw new Error(`Always-on flow "${flow.metadata?.id}" is not allowlisted for Live RCS.`)
      if (flow.metadata?.channel !== 'rcs') throw new Error('Always-on flow must use the RCS channel.')
      if (typeof flow.metadata?.trigger !== 'string' || !normalizeRcsEntryTrigger(flow.metadata.trigger)) throw new Error('Always-on flow requires a non-empty metadata.trigger.')
      if (!Array.isArray(flow.nodes) || !flow.start || !flow.nodes.some((node: Json) => node?.id === flow.start)) throw new Error('Always-on flow is missing a valid start state.')
      if (catalog !== undefined) validateScenarioCatalog(Array.isArray(catalog) ? catalog : [], this.config)
      this._alwaysOnFlowCache = { flow, catalog: Array.isArray(catalog) ? catalog : undefined }
      return this._alwaysOnFlowCache
    } catch (error) {
      this._alwaysOnFlowCache = null
      this._alwaysOnFlowError = error instanceof Error ? error.message : 'Failed to load always-on flow config.'
      this.recordDiagnostic({ type: 'always_on_flow_load_error', error: this._alwaysOnFlowError })
      return null
    }
  }

  async _tryAutoStartSession(payload: Json, payloadSummary: ReturnType<typeof summarizeInboundPayload>, { replaceActive = false }: { replaceActive?: boolean } = {}): Promise<LiveSession | null> {
    if (!this.config.configured) return null
    const alwaysOn = this.loadAlwaysOnFlow()
    if (!alwaysOn || !isRcsMenuFlow(alwaysOn.flow)) return null
    const text = payload.text ?? payload.message?.text
    if (typeof text !== 'string' || !text.trim()) return null
    if (!matchesRcsEntryTrigger(alwaysOn.flow.metadata.trigger, text)) return null
    if (this.config.mode === 'vonage') {
      if (payload.channel !== 'rcs') return null
      if (normalizedAddress(payload.to) !== normalizedAddress(this.config.rcsAgentId)) return null
    }
    const senderRecipient = validRecipient(payload.from)
    if (!senderRecipient) {
      this.recordDiagnostic({ type: 'auto_start_skipped', reason: 'Inbound sender is not a valid phone number.', from: payloadSummary.from })
      return null
    }
    const normalizedSender = normalizedAddress(senderRecipient)
    const activeForSender = this.store.list().filter((s) =>
      normalizedAddress(s.recipient) === normalizedSender &&
      (s.status === 'starting' || s.status === 'awaiting_trigger' || s.status === 'awaiting_reply')
    )
    if (activeForSender.length > 0) {
      if (!replaceActive) {
        this.recordDiagnostic({ type: 'auto_start_skipped', reason: 'Active session already exists for this sender.' })
        return null
      }
      for (const stale of activeForSender) this.stopSession(stale.id)
      this.recordDiagnostic({ type: 'auto_start_replaced_sessions', count: activeForSender.length })
    }
    const scenarioCatalog = Array.isArray(alwaysOn.catalog) ? validateScenarioCatalog(alwaysOn.catalog, this.config) : {}
    const session: LiveSession = {
      id: randomUUID(),
      createdAt: now(),
      updatedAt: now(),
      status: 'awaiting_trigger',
      recipient: senderRecipient,
      publicBaseUrl: this.config.publicBaseUrl ?? null,
      flow: alwaysOn.flow,
      scenarioCatalog,
      variables: { ...(alwaysOn.flow.variables ?? {}) },
      initialVariables: { ...(alwaysOn.flow.variables ?? {}) },
      currentNodeId: null,
      pendingInput: null,
      correlation: {},
      processedInbound: [],
      outbound: [],
      events: [],
      timeline: [],
      nextTimelineOrdinal: 1,
      timelineTruncated: false,
      activity: { latestInbound: null, latestOutbound: null, latestProvider: null },
      provider: { latestStatus: null, updatedAt: null },
    }
    event(session, 'session_auto_started', { flowId: alwaysOn.flow.metadata.id })
    this.store.save(session)
    this.recordDiagnostic({ type: 'auto_start_session_created', sessionId: session.id, recipient: maskRecipient(senderRecipient) })
    return session
  }

  async createSession({ flow, variables = {}, recipient, publicBaseUrl, catalog }: { flow?: Json; variables?: Record<string, Json>; recipient?: string; publicBaseUrl?: string; catalog?: unknown }) {
    if (!this.config.configured) throw new Error('Live RCS is not configured.')
    const selectedRecipient = recipient === undefined || recipient === '' ? validRecipient(this.config.recipient) : validRecipient(recipient)
    if (!selectedRecipient) throw new Error('Destination phone number must be 7 to 15 digits, optionally prefixed with +.')
    const configuredRecipient = validRecipient(this.config.recipient)
    if (selectedRecipient !== configuredRecipient) throw new Error('Destination phone number is not authorized for Live RCS.')
    if (!flow?.metadata?.id || flow.metadata.channel !== 'rcs') throw new Error('A validated RCS flow is required.')
    if (typeof flow.metadata.trigger !== 'string' || !normalizeRcsEntryTrigger(flow.metadata.trigger)) throw new Error('RCS flow requires a non-empty metadata.trigger.')
    if (!this.config.allowedFlowIds.includes(flow.metadata.id)) throw new Error('This flow is not allowlisted for Live RCS.')
    if (!Array.isArray(flow.nodes) || !flow.start) throw new Error('Flow is missing nodes or start state.')
    const scenarioCatalog = catalog === undefined ? {} : validateScenarioCatalog(catalog, this.config)
    if (this.store.list().some((session) =>
      normalizedAddress(session.recipient) === normalizedAddress(selectedRecipient) &&
      (session.status === 'starting' || session.status === 'awaiting_trigger' || session.status === 'awaiting_reply')
    )) {
      throw new Error('A Live RCS session is already active for the selected recipient.')
    }

    const session: LiveSession = {
      id: randomUUID(),
      createdAt: now(),
      updatedAt: now(),
      status: isRcsMenuFlow(flow) ? 'awaiting_trigger' : 'starting',
      recipient: selectedRecipient,
      publicBaseUrl,
      flow,
      scenarioCatalog,
      variables: { ...(flow.variables ?? {}), ...variables },
      initialVariables: { ...(flow.variables ?? {}), ...variables },
      currentNodeId: null,
      pendingInput: null,
      correlation: {},
      processedInbound: [],
      outbound: [],
      events: [],
      timeline: [],
      nextTimelineOrdinal: 1,
      timelineTruncated: false,
      activity: { latestInbound: null, latestOutbound: null, latestProvider: null },
      provider: { latestStatus: null, updatedAt: null },
    }
    event(session, 'session_started', { flowId: flow.metadata.id })
    this.store.save(session)
    if (!isRcsMenuFlow(flow)) {
      await this.enterNode(session, flow.start)
      this.store.save(session)
    }
    return presenterSnapshot(session)
  }

  getSession(id: string) {
    const session = this.store.get(id)
    return session ? presenterSnapshot(session) : null
  }

  async restartSession(id: string) {
    const session = this.store.get(id)
    if (!session) return null
    if (session.status === 'starting') throw new Error('Live session is already starting.')
    if (session.status === 'stopped') throw new Error('Cannot restart a stopped Live RCS session.')

    const menuFlow = isRcsMenuFlow(session.flow)
    session.status = menuFlow ? 'awaiting_trigger' : 'starting'
    session.currentNodeId = null
    session.pendingInput = null
    session.correlation = {}
    session.pendingPayment = null
    session.processedInbound = []
    session.outbound = []
    session.events = []
    session.timeline = []
    session.nextTimelineOrdinal = 1
    session.timelineTruncated = false
    session.activity = { latestInbound: null, latestOutbound: null, latestProvider: null }
    session.provider = { latestStatus: null, updatedAt: null }
    session.variables = { ...(session.initialVariables ?? session.flow.variables ?? {}) }
    event(session, 'session_restarted')
    this.store.save(session)
    if (!menuFlow) {
      await this.enterNode(session, session.flow.start)
      this.store.save(session)
    }
    return presenterSnapshot(session)
  }

  async enterNode(session: LiveSession, nodeId: string, hops = 0): Promise<void> {
    if (hops > MAX_AUTO_HOPS) throw new Error('Stopped after too many automatic live transitions.')
    const node = session.flow.nodes.find((candidate: Json) => candidate.id === nodeId)
    if (!node) throw new Error(`Live flow node "${nodeId}" does not exist.`)
    session.currentNodeId = nodeId
    session.pendingInput = null
    session.variables = { ...session.variables, ...(node.set ?? {}) }
    event(session, 'node_entered', { nodeId })

    const preparedNode = await this.preparePaymentActions(session, node)
    const { content, pendingInput } = collectContent(session, preparedNode, session.variables)
    for (const item of content) {
      const result = await this.gateway.send(item, session.recipient)
      const outbound = { id: randomUUID(), providerMessageId: result.providerMessageId, nodeId, content: item, status: result.status, at: now() }
      session.outbound.push(outbound)
      appendTimeline(session, { sender: 'business', nodeId, message: liveMessageFromContent(item, 'business', session), at: outbound.at })
      event(session, 'outbound', { outboundId: outbound.id, providerMessageId: outbound.providerMessageId, nodeId, content: item, status: result.status })
      const interactions = [
        ...(item.replies ?? []),
        ...(item.actions ?? []),
        ...(item.type === 'carousel' ? (item.cards ?? []).flatMap((card) => card.actions ?? []) : []),
      ]
      for (const interaction of interactions) {
        if (interaction.kind === 'reply') session.correlation[interaction.id] = interaction
      }
      this.store.save(session)
    }

    if (node.condition) {
      const next = evaluateCondition(node.condition, session.variables) ? node.then : node.else
      if (!next) throw new Error(`Condition in node "${nodeId}" has no matching target.`)
      return this.enterNode(session, next, hops + 1)
    }
    if (node.next) return this.enterNode(session, node.next, hops + 1)
    if (pendingInput) {
      session.pendingInput = pendingInput
      session.status = 'awaiting_reply'
    } else if (Object.values(session.correlation).some((interaction) => interaction)) {
      session.status = 'awaiting_reply'
    } else {
      session.status = node.end ? 'completed' : 'awaiting_reply'
    }
    session.updatedAt = now()
  }

  /**
   * Creates the hosted checkout for a node's `payment` action and swaps the action for an `open_url`
   * link to it. Runs before the node's messages are sent, so the link is already valid when the phone gets it.
   */
  async preparePaymentActions(session: LiveSession, node: Json): Promise<Json> {
    const payments: Json[] = []
    for (const message of node.messages ?? []) {
      for (const action of messageActions(message)) if (action?.type === 'payment') payments.push(action)
    }
    if (payments.length === 0) return node
    if (payments.length > 1) throw new Error(`Live RCS node "${node.id}" can have only one payment action.`)
    if (node.next || node.condition) {
      throw new Error(`Live RCS node "${node.id}" has a payment action, so it must wait for the customer and cannot also set next or condition.`)
    }
    if (!this.paymentCheckouts) throw new Error('Payment checkouts are not configured on this server.')
    if (!session.publicBaseUrl) throw new Error('Live RCS payment links need a public base URL (LIVE_RCS_PUBLIC_BASE_URL).')

    const data = interpolate(payments[0], session.variables)
    const paidNext = String(data.paid ?? '')
    const cancelledNext = String(data.cancelled ?? '')
    for (const target of [paidNext, cancelledNext]) {
      if (!session.flow.nodes.some((candidate: Json) => candidate.id === target)) {
        throw new Error(`Payment action in node "${node.id}" points to missing node "${target}".`)
      }
    }
    const checkout = await this.paymentCheckouts.createLiveCheckout({
      display: { merchant: data.merchant, recipient: data.recipient, item: data.item, amount: data.amount, currency: data.currency, reference: data.reference, details: data.details ?? [] },
      sessionId: session.id,
      nodeId: node.id,
      paidNext,
      cancelledNext,
      publicBaseUrl: session.publicBaseUrl,
    })
    session.pendingPayment = { checkoutKey: checkout.checkoutKey, receiptId: checkout.receiptId, nodeId: node.id }
    event(session, 'payment_started', { nodeId: node.id, receiptId: checkout.receiptId })
    return withPaymentLink(node, { type: 'open_url', label: data.label, url: checkout.url })
  }

  /** Called when a hosted checkout is paid, cancelled, or expired. Continues the session once; repeats do nothing. */
  async settlePayment(record: CheckoutRecord) {
    const source = record.source
    if (source.kind !== 'live') return
    const session = this.store.get(source.sessionId)
    const pending = session?.pendingPayment
    if (!session || !pending || pending.checkoutKey !== record.checkoutKey || session.currentNodeId !== source.nodeId) return

    // Clear the wait before the first await, so a second settlement sees no pending payment.
    session.pendingPayment = null
    session.variables = { ...session.variables, paymentId: record.receiptId, paymentStatus: record.status }
    event(session, 'payment_settled', { nodeId: source.nodeId, receiptId: record.receiptId, status: record.status })
    appendTimeline(session, {
      sender: 'user',
      nodeId: source.nodeId,
      message: liveMessageFromContent({ type: 'text', text: record.status === 'paid' ? 'Payment completed' : 'Payment cancelled' }, 'user', session),
    })
    session.updatedAt = now()
    this.store.save(session)
    try {
      await this.enterNode(session, record.status === 'paid' ? source.paidNext : source.cancelledNext)
    } catch (error) {
      this.recordDiagnostic({ type: 'payment_resume_failed', sessionId: session.id, error: error instanceof Error ? error.message : 'Could not continue the session.' })
    }
    session.updatedAt = now()
    this.store.save(session)
  }

  async handleInbound(payload: Json) {
    const payloadSummary = summarizeInboundPayload(payload)
    this.recordDiagnostic({ type: 'inbound_received', ...payloadSummary })
    const eventId = payloadSummary.eventId
    if (!eventId) throw new Error('Inbound callback has no event identifier.')
    const postbackId = payloadSummary.postbackId
    let session: LiveSession | null | undefined = this.store.list().find((candidate) => candidate.processedInbound.includes(eventId) || (postbackId && candidate.correlation[postbackId]) || ((candidate.status === 'awaiting_trigger' || candidate.status === 'awaiting_reply') && (this.config.mode !== 'vonage' || normalizedAddress(payload.from) === normalizedAddress(candidate.recipient))))
    // "RCS MENU" is a global keyword: it restarts the menu even when the sender still has a session that
    // is waiting for a reply (e.g. the menu was shown earlier and never tapped). It never overrides a
    // duplicate delivery, a tap on a suggested reply, or a UI-created menu session already waiting for the trigger.
    const keepsSession = session && (
      session.processedInbound.includes(eventId) ||
      (postbackId && session.correlation[postbackId]) ||
      (session.status === 'awaiting_trigger' && isRcsMenuFlow(session.flow))
    )
    if (!session || !keepsSession) {
      const autoStarted = await this._tryAutoStartSession(payload, payloadSummary, { replaceActive: Boolean(session) })
      if (autoStarted) session = this.store.get(autoStarted.id)
    }
    if (!session) {
      this.recordUnmatchedInbound(payload, eventId, postbackId)
      this.recordDiagnostic({ type: 'inbound_unmatched_session', eventId, postbackId })
      throw new Error('No active Live RCS session matches this inbound event.')
    }
    try {
      assertVonageInboundIdentity(this.config, payload, session.recipient)
    } catch (error) {
      this.recordDiagnostic({ type: 'inbound_rejected', eventId: payloadSummary.eventId, error: error instanceof Error ? error.message : 'Identity validation failed.' })
      throw error
    }
    if (session.processedInbound.includes(eventId)) {
      this.recordDiagnostic({ type: 'inbound_duplicate', sessionId: session.id, eventId, postbackId })
      return presenterSnapshot(session)
    }

    // The server cannot see a closed checkout tab, so an unpaid checkout expires here, on the next message from the phone.
    if (session.pendingPayment && this.paymentCheckouts) {
      await this.paymentCheckouts.expireIfDue(session.pendingPayment.checkoutKey).catch((error: unknown) => {
        this.recordDiagnostic({ type: 'payment_expiry_check_failed', sessionId: session.id, error: error instanceof Error ? error.message : 'unknown' })
      })
    }

    // Routing can send messages and fail partway. On failure the session goes back to its state before this
    // delivery, so Vonage's retry routes it again instead of finding a session that has already moved on.
    const rollback = captureRoutingState(session)
    try {
      return await this.routeInbound(session, payload, eventId, postbackId)
    } catch (error) {
      restoreRoutingState(session, rollback)
      this.store.save(session)
      this.recordDiagnostic({ type: 'inbound_rolled_back', sessionId: session.id, eventId, postbackId, error: error instanceof Error ? error.message : 'Unknown error.' })
      throw error
    }
  }

  /** Applies one inbound message to a session. A failed send throws, and handleInbound restores the session. */
  private async routeInbound(session: LiveSession, payload: Json, eventId: string, postbackId: ReturnType<typeof summarizeInboundPayload>['postbackId']) {
    const text = payload.text ?? payload.message?.text
    let next: string | undefined
    let recognized = false
    let recognizedReplyLabel: string | null = null
    if (session.status === 'awaiting_trigger' && isRcsMenuFlow(session.flow)) {
      if (typeof text === 'string' && text.trim()) {
        recognized = matchesRcsEntryTrigger(session.flow.metadata.trigger, text)
        event(session, 'inbound_text', { eventId, text, recognized, trigger: true })
        if (recognized) next = session.flow.start
      } else {
        event(session, 'inbound_unsupported', { eventId, messageType: payload.message_type ?? 'unknown' })
      }
    } else if (postbackId && session.correlation[postbackId]) {
      const interaction = session.correlation[postbackId]
      recognizedReplyLabel = interaction.label
      session.variables = { ...session.variables, ...(interaction.set ?? {}) }
      if (interaction.startScenarioId) {
        const targetFlow = session.scenarioCatalog?.[interaction.startScenarioId]
        if (!targetFlow) throw new Error(`Selected Live RCS scenario "${interaction.startScenarioId}" is not available.`)
        session.flow = targetFlow
        session.initialVariables = { ...(targetFlow.variables ?? {}) }
        session.variables = { ...(targetFlow.variables ?? {}) }
        session.pendingInput = null
        session.correlation = {}
        next = targetFlow.start
        event(session, 'scenario_selected', { eventId, scenarioId: interaction.startScenarioId })
      } else {
        next = interaction.next
      }
      recognized = true
      event(session, 'inbound_reply', { eventId, text: interaction.label, postbackId })
    } else if (typeof text === 'string' && text.trim()) {
      const trigger = matchTrigger(session.flow.triggers ?? [], text)
      if (trigger) {
        session.variables = { ...session.variables, ...(trigger.set ?? {}) }
        next = trigger.next
      } else if (session.pendingInput) {
        session.variables = { ...session.variables, [session.pendingInput.variable]: text }
        next = session.pendingInput.next
      }
      recognized = Boolean(next)
      event(session, 'inbound_text', { eventId, text, recognized })
    } else {
      event(session, 'inbound_unsupported', { eventId, messageType: payload.message_type ?? 'unknown' })
    }
    if (!recognized) {
      this.recordDiagnostic({ type: 'inbound_unmatched', sessionId: session.id, eventId, postbackId, reason: postbackId ? 'No matching interaction correlation.' : 'No supported text or reply interaction found.' })
      // The flow does not act on this message, but the user did send it, so keep it visible in the conversation.
      session.processedInbound.push(eventId)
      appendTimeline(session, {
        sender: 'user',
        nodeId: session.currentNodeId,
        message: liveMessageFromContent({ type: 'text', text: inboundDisplayText(payload, postbackId) }, 'user', session),
      })
      session.updatedAt = now()
      this.store.save(session)
      return presenterSnapshot(session)
    }
    session.processedInbound.push(eventId)
    session.correlation = {}
    const inboundText = recognizedReplyLabel ?? text.trim()
    appendTimeline(session, {
      sender: 'user',
      nodeId: session.currentNodeId,
      message: liveMessageFromContent({ type: 'text', text: inboundText }, 'user', session),
    })
    this.recordDiagnostic({ sessionId: session.id, type: 'inbound_routed', eventId, postbackId, nextNodeId: next ?? null })
    if (next) await this.enterNode(session, next)
    session.updatedAt = now()
    this.store.save(session)
    return presenterSnapshot(session)
  }

  /** Keeps an inbound message that belongs to no session so the Conversations page can show it. Never throws. */
  recordUnmatchedInbound(payload: Json, eventId: string, postbackId: string | null) {
    try {
      if (this.config.mode === 'vonage' && (payload.channel !== 'rcs' || normalizedAddress(payload.to) !== normalizedAddress(this.config.rcsAgentId))) return
      const from = String(payload.from ?? '').trim()
      if (!from) return
      this.inbox.add({ id: eventId, from, at: now(), text: inboundDisplayText(payload, postbackId) })
    } catch (error) {
      this.recordDiagnostic({ type: 'inbox_write_error', error: error instanceof Error ? error.message : 'Could not store the inbound message.' })
    }
  }

  stopSession(id: string) {
    const session = this.store.get(id)
    if (!session) return null
    session.status = 'stopped'
    session.correlation = {}
    session.pendingInput = null
    session.updatedAt = now()
    event(session, 'session_stopped')
    this.store.save(session)
    return presenterSnapshot(session)
  }

  handleStatus(payload: Json) {
    const providerMessageId = payload.message_uuid ?? payload.uuid ?? payload.message_id
    const status = payload.status ?? payload.message_status
    if (!providerMessageId || !status) throw new Error('Status callback has no provider message identifier or status.')
    const session = this.store.list().find((candidate) => candidate.outbound.some((outbound) => outbound.providerMessageId === providerMessageId))
    if (!session) throw new Error('No Live RCS session matches this status callback.')
    assertVonageStatusIdentity(this.config, payload, session.recipient)
    const outbound = session.outbound.find((entry) => entry.providerMessageId === providerMessageId)
    if (!outbound) throw new Error('No Live RCS session matches this status callback.')
    const normalizedStatus = normalizedProviderStatus(status)
    outbound.status = normalizedStatus
    const updatedAt = now()
    session.provider = { latestStatus: normalizedStatus, updatedAt }
    session.activity.latestProvider = { at: updatedAt, nodeId: outbound.nodeId ?? null, preview: `Provider status: ${normalizedStatus}`, kind: 'provider' }
    event(session, 'status', { outboundId: outbound.id, providerMessageId, status: normalizedStatus })
    this.recordDiagnostic({ type: 'provider_status', status: normalizedStatus, providerStatus: String(status), ...providerErrorFields(payload.error) })
    session.updatedAt = updatedAt
    this.store.save(session)
    return presenterSnapshot(session)
  }
}

export function verifyWebhook(config: LiveDemoConfig, rawBody: string | Buffer, authorization: string | string[] | undefined) {
  return verifyVonageSignedWebhook(config, rawBody, authorization)
}

export function canReadStore(config: LiveDemoConfig): boolean {
  return existsSync(config.storagePath)
}
