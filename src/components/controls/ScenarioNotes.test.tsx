import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { ScenarioNotes, SharedScenarioNotes } from './ScenarioNotes'
import { useSimulatorStore } from '../../store/simulatorStore'
import { loadPreferences } from '../../store/persistence'
import { BUILT_IN_SCENARIOS } from '../../scenarios'
import { parseFlowSource } from '../../utils/flowSource'
import { flowDefinitionSchema, type FlowDefinition } from '../../schema/flow'

afterEach(() => cleanup())

const notes = ['First note', 'Second note']

function builtInFlow(id: string): FlowDefinition {
  const scenario = BUILT_IN_SCENARIOS.find((entry) => entry.id === id)
  if (!scenario) throw new Error(`${id} is not a built-in scenario`)
  const parsed = parseFlowSource(scenario.source, 'yaml')
  if (!parsed.success) throw new Error(`${id} did not parse`)
  return flowDefinitionSchema.parse(parsed.data)
}

describe('ScenarioNotes', () => {
  it('renders nothing when the scenario has no notes', () => {
    const { container } = render(<ScenarioNotes notes={undefined} open={false} onToggle={() => {}} tone="dark" />)
    expect(container).toBeEmptyDOMElement()
  })

  it('starts collapsed, and shows the bullets only while open', () => {
    const { rerender } = render(<ScenarioNotes notes={notes} open={false} onToggle={() => {}} tone="dark" />)
    expect(screen.getByRole('button', { name: /scenario notes/i })).toHaveAttribute('aria-expanded', 'false')
    expect(screen.queryByText('First note')).not.toBeInTheDocument()

    rerender(<ScenarioNotes notes={notes} open onToggle={() => {}} tone="dark" />)
    expect(screen.getByRole('button', { name: /scenario notes/i })).toHaveAttribute('aria-expanded', 'true')
    expect(screen.getAllByRole('listitem').map((item) => item.textContent)).toEqual(notes)
  })

  it('reports each click to its owner instead of changing state itself', () => {
    const onToggle = vi.fn()
    render(<ScenarioNotes notes={notes} open={false} onToggle={onToggle} tone="light" />)
    fireEvent.click(screen.getByRole('button', { name: /scenario notes/i }))
    expect(onToggle).toHaveBeenCalledTimes(1)
    expect(screen.queryByText('First note')).not.toBeInTheDocument()
  })
})

describe('SharedScenarioNotes', () => {
  it('shows a collapsed panel for a scenario with notes, and expands it on click', () => {
    useSimulatorStore.setState({ flow: builtInFlow('vonage-air') })
    render(<SharedScenarioNotes />)
    expect(screen.getByRole('button', { name: /scenario notes/i })).toHaveAttribute('aria-expanded', 'false')
    fireEvent.click(screen.getByRole('button', { name: /scenario notes/i }))
    expect(screen.getByText(/Entry: send VONAGE AIR/)).toBeInTheDocument()
  })

  it('renders nothing for a scenario without notes', () => {
    useSimulatorStore.setState({ flow: builtInFlow('restaurant') })
    const { container } = render(<SharedScenarioNotes />)
    expect(container).toBeEmptyDOMElement()
  })
})

describe('scenario notes preference', () => {
  it('toggles the sidebar state and saves it with the other preferences', () => {
    window.localStorage.clear()
    useSimulatorStore.setState({ scenarioNotesOpen: false })
    useSimulatorStore.getState().toggleScenarioNotes()
    expect(useSimulatorStore.getState().scenarioNotesOpen).toBe(true)
    expect(loadPreferences()?.notesOpen).toBe(true)
  })

  it('accepts up to 20 notes and rejects more', () => {
    const flow = builtInFlow('vonage-air')
    expect(flowDefinitionSchema.safeParse({ ...flow, metadata: { ...flow.metadata, notes: Array(20).fill('note') } }).success).toBe(true)
    expect(flowDefinitionSchema.safeParse({ ...flow, metadata: { ...flow.metadata, notes: Array(21).fill('note') } }).success).toBe(false)
  })
})
