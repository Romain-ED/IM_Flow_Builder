// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { authorizeCard, checkChallengeCode, expiryBoundary, passesLuhn, validateCard } from './fakePaymentProvider.js'

const NOW = new Date(Date.UTC(2026, 11, 3, 10))
const card = (overrides: Partial<{ number: string; name: string; expiry: string; cvc: string }> = {}) => ({
  number: '4242 4242 4242 4242',
  name: 'Jane Tan',
  expiry: '12/30',
  cvc: '123',
  ...overrides,
})

describe('passesLuhn', () => {
  it('accepts the standard test numbers and rejects a changed digit', () => {
    expect(passesLuhn('4242424242424242')).toBe(true)
    expect(passesLuhn('4000000000000002')).toBe(true)
    expect(passesLuhn('4242424242424241')).toBe(false)
  })
})

describe('expiryBoundary', () => {
  it('keeps a card valid through the last day of its expiry month', () => {
    expect(expiryBoundary('12/26')).toBe(Date.UTC(2027, 0, 1))
    expect(expiryBoundary('12/2026')).toBe(Date.UTC(2027, 0, 1))
  })

  it('rejects malformed months and years', () => {
    expect(expiryBoundary('13/30')).toBeNull()
    expect(expiryBoundary('00/30')).toBeNull()
    expect(expiryBoundary('1230')).toBeNull()
    expect(expiryBoundary('')).toBeNull()
  })
})

describe('validateCard', () => {
  it('accepts a well-formed card', () => {
    expect(validateCard(card(), NOW)).toEqual({ ok: true })
  })

  it('names the field that is wrong', () => {
    expect(validateCard(card({ number: '4242424242424241' }), NOW)).toMatchObject({ ok: false, field: 'number' })
    expect(validateCard(card({ number: '12345' }), NOW)).toMatchObject({ ok: false, field: 'number' })
    expect(validateCard(card({ name: ' J ' }), NOW)).toMatchObject({ ok: false, field: 'name' })
    expect(validateCard(card({ expiry: '12-30' }), NOW)).toMatchObject({ ok: false, field: 'expiry' })
    expect(validateCard(card({ cvc: '12' }), NOW)).toMatchObject({ ok: false, field: 'cvc' })
  })

  it('rejects an expired card and accepts one that expires this month', () => {
    expect(validateCard(card({ expiry: '11/26' }), NOW)).toMatchObject({ ok: false, field: 'expiry', message: 'This card has expired.' })
    expect(validateCard(card({ expiry: '12/26' }), NOW)).toEqual({ ok: true })
  })
})

describe('authorizeCard', () => {
  it('uses the test-card table, approving any other valid number', () => {
    expect(authorizeCard('4242 4242 4242 4242')).toEqual({ status: 'approved' })
    expect(authorizeCard('4000 0000 0000 0002')).toEqual({ status: 'declined', reason: 'Your card was declined.' })
    expect(authorizeCard('4000000000009995')).toEqual({ status: 'declined', reason: 'Insufficient funds.' })
    expect(authorizeCard('4000 0027 6000 3184')).toEqual({ status: 'challenge' })
    expect(authorizeCard('5555555555554444')).toEqual({ status: 'approved' })
  })
})

describe('checkChallengeCode', () => {
  it('accepts only the fixed code', () => {
    expect(checkChallengeCode('123456')).toBe(true)
    expect(checkChallengeCode(' 123456 ')).toBe(true)
    expect(checkChallengeCode('000000')).toBe(false)
  })
})
