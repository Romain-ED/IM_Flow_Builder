import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { WebSheet } from './WebSheet'
import { useSimulatorStore } from '../../store/simulatorStore'

describe('WebSheet', () => {
  beforeEach(() => {
    useSimulatorStore.setState({ webSheetUrl: 'https://example.com/plans' })
  })

  afterEach(() => {
    cleanup()
    useSimulatorStore.setState({ webSheetUrl: null })
  })

  it('frames the page without same-origin access and without a referrer', () => {
    render(<WebSheet />)
    const frame = screen.getByTitle('Web page: example.com')
    expect(frame.getAttribute('src')).toBe('https://example.com/plans')
    expect(frame.getAttribute('sandbox')).not.toContain('allow-same-origin')
    expect(frame.getAttribute('referrerpolicy')).toBe('no-referrer')
  })

  it('opens the page in a browser tab from the header button', () => {
    const open = vi.spyOn(window, 'open').mockImplementation(() => null)
    render(<WebSheet />)
    fireEvent.click(screen.getByText('Open in browser'))
    expect(open).toHaveBeenCalledWith('https://example.com/plans', '_blank', 'noopener,noreferrer')
    open.mockRestore()
  })

  it('closes the sheet from the close button', () => {
    render(<WebSheet />)
    fireEvent.click(screen.getByRole('button', { name: 'Close' }))
    expect(useSimulatorStore.getState().webSheetUrl).toBeNull()
  })

  it('renders nothing for a link that is not http or https', () => {
    useSimulatorStore.setState({ webSheetUrl: 'javascript:alert(1)' })
    const { container } = render(<WebSheet />)
    expect(container.innerHTML).toBe('')
  })
})
