import { createFileShareStore, createVcrShareStore, isVcrRuntime, type ShareStore } from './shareStore.js'
import type { Env } from './types.js'

/** Key prefix that keeps checkout records apart from share links in the same account State. */
export const PAYMENT_KEY_PREFIX = 'imfb:pay:v1:'

/**
 * Checkout records (`server/paymentCheckouts.ts`) live in the same kind of store as
 * share links: VCR account State, which survives restarts and redeploys. Instance disk
 * and memory do not, so they are never used here. Locally, set PAYMENT_STORE_PATH to a
 * JSON file. Without either, checkouts are unavailable and the API answers 503.
 */
export function resolvePaymentStore(env: Env): ShareStore | null {
  if (isVcrRuntime(env)) return createVcrShareStore(PAYMENT_KEY_PREFIX)
  if (env.PAYMENT_STORE_PATH) return createFileShareStore(env.PAYMENT_STORE_PATH)
  return null
}
