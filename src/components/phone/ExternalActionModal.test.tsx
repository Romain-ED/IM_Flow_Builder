import { afterEach, describe, expect, it } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'
import { ExternalActionModal } from './ExternalActionModal'
import { useSimulatorStore } from '../../store/simulatorStore'

afterEach(() => {
  cleanup()
  useSimulatorStore.setState({ externalActionModal: null })
})

describe('ExternalActionModal', () => {
  it('gives a real download for a file this app serves', () => {
    useSimulatorStore.setState({
      externalActionModal: { type: 'open_url', label: 'Download boarding pass', url: '/assets/vonage-air/boarding-pass.pdf?v=1' },
    })
    render(<ExternalActionModal />)
    const link = screen.getByRole('link', { name: /download file/i })
    expect(link).toHaveAttribute('href', '/assets/vonage-air/boarding-pass.pdf?v=1')
    expect(link).toHaveAttribute('download', 'boarding-pass.pdf')
    expect(screen.queryByText(/No real action was performed/)).not.toBeInTheDocument()
  })

  it('keeps other links simulated, with no real link', () => {
    useSimulatorStore.setState({
      externalActionModal: { type: 'open_url', label: 'Book a car', url: 'https://coastlinehire.example/va412' },
    })
    render(<ExternalActionModal />)
    expect(screen.queryByRole('link')).not.toBeInTheDocument()
    expect(screen.getByText(/No real action was performed/)).toBeInTheDocument()
  })
})
