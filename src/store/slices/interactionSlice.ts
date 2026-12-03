import type { StateCreator } from 'zustand'
import { findNode, resolveAction, resolveBoardingPassAction, resolveChoice, resolveFreeText, resolveInputSubmission, resolveListRow } from '../../engine/ConversationEngine'
import { matchTrigger } from '../../engine/triggerMatcher'
import { safeWebUrl } from '../../engine/openUrl'
import { consumeRcsTrailingSuggestions } from '../../engine/messageAttachment'
import { downloadBoardingPassImage } from '../../utils/boardingPassFile'
import { findActiveInput } from '../../utils/selectors'
import { BUILT_IN_SCENARIOS } from '../../scenarios'
import type { SimulatorState } from '../storeTypes'
import type { StoreContext } from '../storeContext'
import type { Action } from '../../schema/messages'
import {
  abandonPaymentCheckout,
  cancelPaymentCheckout as requestPaymentCancel,
  createPaymentCheckout,
  fetchPaymentStatus,
  PaymentApiError,
  type PaymentRequest,
  type PaymentStatusValue,
} from '../../utils/paymentCheckout'

type PaymentAction = Extract<Action, { type: 'payment' }>

/** How often the simulator asks the server whether the customer has paid. */
const PAYMENT_POLL_MS = 2_500

function formatAmount(amount: string | number): string {
  const value = Number(amount)
  return Number.isFinite(value) ? value.toFixed(2) : String(amount)
}

function paymentRequest(action: PaymentAction): PaymentRequest {
  return {
    merchant: action.merchant,
    recipient: action.recipient,
    item: action.item,
    amount: action.amount,
    currency: action.currency,
    reference: action.reference,
    details: action.details ?? [],
  }
}

export const createInteractionSlice = (ctx: StoreContext): StateCreator<SimulatorState, [], [], Pick<SimulatorState, 'handleChoice' | 'handleListRowSelect' | 'handleAction' | 'handleInputSubmit' | 'handleFreeText' | 'handleOtpSubmit' | 'simulateCardAction' | 'handleBoardingPassAction' | 'cancelPaymentCheckout'>> => (set, get) => {
  const { pushSnapshot, applyInteractionResult } = ctx

  /** Continues the flow from a payment result. Only the checkout still waiting can settle, so repeats do nothing. */
  function settlePayment(token: string, status: PaymentStatusValue, receiptId: string | null) {
    const current = get().paymentCheckout
    if (!current || current.token !== token) return
    set({ paymentCheckout: null, webSheetUrl: null })
    const paid = status === 'paid'
    const label = paid ? `Paid ${current.action.currency.toUpperCase()} ${formatAmount(current.action.amount)}` : 'Payment cancelled'
    pushSnapshot()
    applyInteractionResult(
      resolveAction(
        {
          type: 'reply',
          label,
          next: paid ? current.action.paid : current.action.cancelled,
          set: { paymentId: receiptId ?? '', paymentStatus: status },
        },
        current.nodeId,
      ),
    )
  }

  function schedulePaymentPoll(token: string) {
    window.setTimeout(() => void pollPayment(token), PAYMENT_POLL_MS)
  }

  async function pollPayment(token: string) {
    if (get().paymentCheckout?.token !== token) return
    try {
      const { status, receiptId } = await fetchPaymentStatus(token)
      if (get().paymentCheckout?.token !== token) return
      if (status === 'pending') schedulePaymentPoll(token)
      else settlePayment(token, status, receiptId)
    } catch (error) {
      if (get().paymentCheckout?.token !== token) return
      if (error instanceof PaymentApiError && error.statusCode === 404) {
        get().showToast('This payment checkout is no longer available.')
        settlePayment(token, 'cancelled', null)
      } else {
        // Network or server trouble: keep waiting, the checkout expires on its own.
        schedulePaymentPoll(token)
      }
    }
  }

  async function startPaymentCheckout(action: PaymentAction, nodeId: string) {
    const startedAt = Date.now()
    // Set before the request so a second tap cannot start a second checkout.
    set({ paymentCheckout: { nodeId, action, startedAt, token: null } })
    try {
      const { token, checkoutPath } = await createPaymentCheckout(paymentRequest(action))
      const current = get().paymentCheckout
      if (!current || current.startedAt !== startedAt) {
        // Restart, Back, or a close happened while the checkout was being created.
        abandonPaymentCheckout(token)
        return
      }
      set({ paymentCheckout: { ...current, token }, webSheetUrl: new URL(checkoutPath, window.location.origin).href })
      schedulePaymentPoll(token)
    } catch (error) {
      if (get().paymentCheckout?.startedAt === startedAt) set({ paymentCheckout: null })
      get().showToast(error instanceof Error ? error.message : 'Could not start the payment.')
    }
  }

  return {
    cancelPaymentCheckout: () => {
      const pending = get().paymentCheckout
      if (!pending) return
      if (!pending.token) {
        // Still being created: clearing the state makes startPaymentCheckout cancel it when it finishes.
        set({ paymentCheckout: null })
        return
      }
      const token = pending.token
      void requestPaymentCancel(token)
        .then(({ status, receiptId }) => settlePayment(token, status, receiptId))
        .catch(() => undefined)
    },

    handleChoice: (choice) => {
      const s = get()
      if (s.liveSessionActive) return
      if (!s.flow || !s.currentNodeId) return
      pushSnapshot()
      applyInteractionResult(resolveChoice(choice, s.currentNodeId))
    },

    handleListRowSelect: (row) => {
      const s = get()
      if (s.liveSessionActive) return
      if (!s.flow || !s.currentNodeId) return
      pushSnapshot()
      applyInteractionResult(resolveListRow(row, s.currentNodeId))
    },

    handleAction: (action) => {
      const s = get()
      if (s.liveSessionActive) return
      if (!s.flow || !s.currentNodeId) return
      if (action.type === 'reply' && action.startScenarioId) {
        if (!BUILT_IN_SCENARIOS.some((scenario) => scenario.id === action.startScenarioId)) return
        get().loadBuiltInScenario(action.startScenarioId, true)
        return
      }
      if (action.type === 'payment') {
        if (s.paymentCheckout) return
        void startPaymentCheckout(action, s.currentNodeId)
        return
      }
      if (action.type !== 'reply') {
        const history = s.channel === 'rcs' ? consumeRcsTrailingSuggestions(s.history, s.currentNodeId) : s.history
        if (action.type === 'open_url' && action.target) {
          const href = safeWebUrl(action.url)
          if (!href) {
            get().showToast('Link blocked: only http and https links can open')
            return
          }
          // Opened synchronously inside the click, so the browser allows the new tab.
          if (action.target === 'external') window.open(href, '_blank', 'noopener,noreferrer')
          set((state) => ({
            history,
            events: [...state.events, { type: 'external_action', at: Date.now(), action }],
            ...(action.target === 'in_app' ? { webSheetUrl: href } : {}),
          }))
          return
        }
        set((state) => ({
          history,
          events: [...state.events, { type: 'external_action', at: Date.now(), action }],
          externalActionModal: action,
        }))
        return
      }
      pushSnapshot()
      applyInteractionResult(resolveAction(action, s.currentNodeId))
    },

    handleInputSubmit: (value) => {
      const s = get()
      if (s.liveSessionActive) return
      if (!s.flow || !s.currentNodeId) return
      const activeInput = findActiveInput(s.history, s.currentNodeId)
      if (!activeInput || activeInput.message.type !== 'input') return
      pushSnapshot()
      applyInteractionResult(
        resolveInputSubmission(s.currentNodeId, activeInput.message.variable, activeInput.message.next, value),
      )
    },

    handleFreeText: (text) => {
      const s = get()
      if (s.liveSessionActive || !s.flow || !s.currentNodeId || !text.trim()) return

      // A node-level `freeTextNext` swallows any typed text (even a global
      // trigger keyword): the text is sent and the flow moves on, unanalysed.
      const freeTextNext = findNode(s.flow, s.currentNodeId)?.freeTextNext
      if (freeTextNext) {
        pushSnapshot()
        const result = resolveFreeText(s.currentNodeId, text, { keywords: [], next: freeTextNext })
        if (s.currentNodeId === 'survey_comment') {
          result.setVariables = { npsComment: text }
        }
        applyInteractionResult(result)
        return
      }

      // A global keyword trigger wins even over an active structured `input`
      // field — it's meant as an "anytime" escape hatch (e.g. "type CANCEL
      // anytime"), matching how real bots typically implement keyword
      // commands that interrupt whatever the user was doing.
      const trigger = matchTrigger(s.flow.triggers ?? [], text)
      if (!trigger) {
        const activeInput = findActiveInput(s.history, s.currentNodeId)
        if (activeInput && activeInput.message.type === 'input') {
          get().handleInputSubmit(text)
          return
        }
      }

      pushSnapshot()
      applyInteractionResult(resolveFreeText(s.currentNodeId, text, trigger))
    },

    handleOtpSubmit: (message, code) => {
      const s = get()
      if (s.liveSessionActive) return
      if (!s.flow || !s.currentNodeId) return
      if (message.message.type !== 'otp') return
      pushSnapshot()
      applyInteractionResult(
        resolveInputSubmission(s.currentNodeId, message.message.variable, message.message.next, code),
      )
    },

    simulateCardAction: (toastMessage, next, set) => {
      const s = get()
      if (s.liveSessionActive) return
      if (!s.flow || !s.currentNodeId) return
      get().showToast(toastMessage)
      if (next || set) {
        pushSnapshot()
        applyInteractionResult({ setVariables: set, nextNodeId: next })
      }
    },

    handleBoardingPassAction: (action, message) => {
      const s = get()
      if (s.liveSessionActive) return
      if (!s.flow || !s.currentNodeId) return
      if (message.message.type !== 'boarding_pass') return
      const bp = message.message

      if (action.type === 'download') {
        void downloadBoardingPassImage({
          passengerName: bp.passengerName,
          airline: bp.airline,
          flightNumber: bp.flightNumber,
          date: bp.date,
          originCode: bp.origin.code,
          originCity: bp.origin.city,
          destinationCode: bp.destination.code,
          destinationCity: bp.destination.city,
          departureTime: bp.departureTime,
          boardingTime: bp.boardingTime,
          gate: bp.gate,
          terminal: bp.terminal,
          seat: bp.seat,
          boardingGroup: bp.boardingGroup,
          bookingReference: bp.bookingReference,
          cabinClass: bp.cabinClass,
        })
        get().showToast('Boarding pass downloaded')
      } else if (action.type === 'add_to_wallet') {
        get().showToast('Added to Wallet (simulated)')
      } else if (action.type === 'view') {
        set({ boardingPassPreview: message })
        return
      }

      const result = resolveBoardingPassAction(action, s.currentNodeId)
      if (result.userMessage || result.setVariables || result.nextNodeId) {
        pushSnapshot()
        applyInteractionResult(result)
      }
    },

  }
}
