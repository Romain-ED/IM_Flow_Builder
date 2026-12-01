import { describe, expect, it } from 'vitest'
import { safeWebUrl } from './openUrl'
import { actionSchema } from '../schema/messages'

describe('safeWebUrl', () => {
  it('allows http and https links and returns the normalized href', () => {
    expect(safeWebUrl('https://example.com/plans')).toBe('https://example.com/plans')
    expect(safeWebUrl('  http://example.com  ')).toBe('http://example.com/')
  })

  it('rejects script, data, relative, and malformed links', () => {
    expect(safeWebUrl('javascript:alert(1)')).toBeNull()
    expect(safeWebUrl('data:text/html,<h1>x</h1>')).toBeNull()
    expect(safeWebUrl('/relative/path')).toBeNull()
    expect(safeWebUrl('{{trackUrl}}')).toBeNull()
    expect(safeWebUrl('')).toBeNull()
  })
})

describe('open_url target schema', () => {
  it('accepts external and in_app, and leaves the target optional', () => {
    expect(actionSchema.parse({ type: 'open_url', label: 'A', url: 'https://x.test' }).type).toBe('open_url')
    expect(actionSchema.parse({ type: 'open_url', label: 'A', url: 'https://x.test', target: 'external' })).toMatchObject({ target: 'external' })
    expect(actionSchema.parse({ type: 'open_url', label: 'A', url: 'https://x.test', target: 'in_app' })).toMatchObject({ target: 'in_app' })
  })

  it('rejects unknown targets', () => {
    expect(actionSchema.safeParse({ type: 'open_url', label: 'A', url: 'https://x.test', target: 'popup' }).success).toBe(false)
  })
})
