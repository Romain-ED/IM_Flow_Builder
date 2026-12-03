/**
 * A fake card processor for the hosted checkout pages (`server/paymentCheckouts.ts`).
 *
 * It applies the same checks a hosted provider runs before it approves a
 * card: a digit-only number that passes the Luhn check, an unexpired
 * expiry date, and a 3 or 4 digit security code. Test card numbers pick the
 * outcome, as they do with real provider sandboxes. Nothing here stores or
 * logs card data; callers keep the number only for the duration of one request.
 *
 * Test cards:
 *   4242 4242 4242 4242   approved
 *   4000 0000 0000 0002   declined (card declined)
 *   4000 0000 0000 9995   declined (insufficient funds)
 *   4000 0027 6000 3184   3-D Secure challenge, one-time code 123456
 * Any other number that passes the Luhn check is approved.
 */

export const CHALLENGE_CODE = '123456'

export interface CardInput {
  number: string
  name: string
  expiry: string
  cvc: string
}

export type CardField = 'number' | 'name' | 'expiry' | 'cvc'
export type CardCheck = { ok: true } | { ok: false; field: CardField; message: string }

export type CardDecision =
  | { status: 'approved' }
  | { status: 'declined'; reason: string }
  | { status: 'challenge' }

const TEST_CARDS: Record<string, CardDecision> = {
  '4242424242424242': { status: 'approved' },
  '4000000000000002': { status: 'declined', reason: 'Your card was declined.' },
  '4000000000009995': { status: 'declined', reason: 'Insufficient funds.' },
  '4000002760003184': { status: 'challenge' },
}

function invalid(field: CardField, message: string): CardCheck {
  return { ok: false, field, message }
}

/** Luhn checksum over a string of digits. */
export function passesLuhn(digits: string): boolean {
  let sum = 0
  let double = false
  for (let index = digits.length - 1; index >= 0; index--) {
    let digit = Number(digits[index])
    if (double) {
      digit *= 2
      if (digit > 9) digit -= 9
    }
    sum += digit
    double = !double
  }
  return sum % 10 === 0
}

/** Parses "MM/YY" or "MM/YYYY" into the first instant after the card has expired. */
export function expiryBoundary(expiry: string): number | null {
  const match = /^(\d{1,2})\s*\/\s*(\d{2}|\d{4})$/.exec(expiry.trim())
  if (!match) return null
  const month = Number(match[1])
  if (month < 1 || month > 12) return null
  const rawYear = Number(match[2])
  const year = match[2].length === 2 ? 2000 + rawYear : rawYear
  // Date.UTC treats month index 12 as January of the next year, so a card
  // stays valid through the last day of its expiry month.
  return Date.UTC(year, month, 1)
}

export function validateCard(card: CardInput, now: Date = new Date()): CardCheck {
  const digits = card.number.replace(/[\s-]/g, '')
  if (!/^\d{13,19}$/.test(digits) || !passesLuhn(digits)) return invalid('number', 'Enter a valid card number.')
  if (card.name.trim().length < 2) return invalid('name', 'Enter the name on the card.')
  const expiresBefore = expiryBoundary(card.expiry)
  if (expiresBefore === null) return invalid('expiry', 'Enter the expiry date as MM/YY.')
  if (now.getTime() >= expiresBefore) return invalid('expiry', 'This card has expired.')
  if (!/^\d{3,4}$/.test(card.cvc.trim())) return invalid('cvc', 'Enter the 3 or 4 digit security code.')
  return { ok: true }
}

/** The outcome for a card number that already passed `validateCard`. */
export function authorizeCard(number: string): CardDecision {
  const digits = number.replace(/[\s-]/g, '')
  return TEST_CARDS[digits] ?? { status: 'approved' }
}

export function checkChallengeCode(code: string): boolean {
  return code.trim() === CHALLENGE_CODE
}
