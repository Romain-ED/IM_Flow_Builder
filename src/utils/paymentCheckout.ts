/**
 * Client calls for the hosted payment checkout API (server/paymentCheckouts.ts).
 * These run only in the simulator. Live RCS checkouts are created and settled on the server.
 */

export interface PaymentRequest {
  merchant: string
  recipient: string
  item: string
  amount: string | number
  currency: string
  reference?: string
  details: Array<{ label: string; value: string }>
}

export type PaymentStatusValue = 'pending' | 'paid' | 'cancelled' | 'expired'

export interface PaymentStatus {
  status: PaymentStatusValue
  receiptId: string
}

/** A failed checkout request. `statusCode` lets callers tell "gone" from "try again". */
export class PaymentApiError extends Error {
  statusCode: number

  constructor(message: string, statusCode: number) {
    super(message)
    this.name = 'PaymentApiError'
    this.statusCode = statusCode
  }
}

async function requestJson<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(path, init)
  const body = (await response.json().catch(() => ({}))) as { error?: { message?: string } } & Partial<T>
  if (!response.ok) {
    throw new PaymentApiError(body.error?.message ?? `Payment request failed (${response.status}).`, response.status)
  }
  return body as T
}

export function createPaymentCheckout(request: PaymentRequest): Promise<{ token: string; checkoutPath: string }> {
  return requestJson('/api/payments', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(request),
  })
}

export function fetchPaymentStatus(token: string): Promise<PaymentStatus> {
  return requestJson(`/api/payments/${encodeURIComponent(token)}`)
}

export function cancelPaymentCheckout(token: string): Promise<PaymentStatus> {
  return requestJson(`/api/payments/${encodeURIComponent(token)}/cancel`, { method: 'POST' })
}

/** Cancels a checkout the simulator no longer shows (Back or Restart). The flow does not branch on this, so errors are ignored. */
export function abandonPaymentCheckout(token: string | null) {
  if (token) void cancelPaymentCheckout(token).catch(() => undefined)
}
