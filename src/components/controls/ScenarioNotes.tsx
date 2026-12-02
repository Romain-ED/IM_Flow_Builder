import { useId, useState } from 'react'
import { ChevronDown, ChevronRight } from 'lucide-react'
import { useSimulatorStore } from '../../store/simulatorStore'
import { darkFocusRing } from '../../utils/darkChrome'

type NotesTone = 'dark' | 'light'

interface ScenarioNotesProps {
  notes: readonly string[] | undefined
  open: boolean
  onToggle: () => void
  tone: NotesTone
}

const TONE_CLASSES: Record<NotesTone, { button: string; panel: string; item: string }> = {
  dark: {
    button: `flex w-full items-center gap-1.5 rounded-lg border border-white/10 bg-white/[0.04] px-2.5 py-2 text-left text-[12.5px] font-medium text-zinc-200 hover:bg-white/[0.08] ${darkFocusRing} cursor-pointer`,
    panel: 'mt-1.5 rounded-lg border border-white/10 bg-white/[0.03] px-3 py-2.5',
    item: 'text-[12px] leading-relaxed text-zinc-300',
  },
  light: {
    button: 'flex w-full items-center gap-1.5 rounded-xl border border-slate-200 bg-white/95 px-3 py-2 text-left text-[12.5px] font-medium text-slate-800 shadow-lg backdrop-blur focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-indigo-500 cursor-pointer',
    panel: 'mt-1.5 rounded-xl border border-slate-200 bg-white/95 px-3 py-2.5 shadow-lg backdrop-blur',
    item: 'text-[12px] leading-relaxed text-slate-600',
  },
}

/**
 * Presenter-only notes for the current scenario (its `metadata.notes`). The
 * caller owns the open state, so the sidebar can save it and the shared view
 * can keep it in memory only. Renders nothing when the scenario has no notes.
 */
export function ScenarioNotes({ notes, open, onToggle, tone }: ScenarioNotesProps) {
  const panelId = useId()
  if (!notes || notes.length === 0) return null
  const classes = TONE_CLASSES[tone]
  return (
    <div>
      <button type="button" className={classes.button} aria-expanded={open} aria-controls={panelId} onClick={onToggle}>
        {open ? <ChevronDown size={13} aria-hidden="true" /> : <ChevronRight size={13} aria-hidden="true" />}
        Scenario notes
      </button>
      {open && (
        <div id={panelId} className={classes.panel}>
          <ul className="m-0 flex list-disc flex-col gap-1.5 pl-4">
            {notes.map((note, index) => (
              <li key={index} className={classes.item}>
                {note}
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  )
}

/**
 * Read-only notes panel for share-link viewers, shown in the top-left corner.
 * Its open state lives in this component, so it is never saved: the shared
 * view cannot write to storage.
 */
export function SharedScenarioNotes() {
  const notes = useSimulatorStore((s) => s.flow?.metadata.notes)
  const [open, setOpen] = useState(false)
  if (!notes || notes.length === 0) return null
  return (
    <div className="fixed top-4 left-4 z-40 w-72 max-w-[calc(100vw-2rem)]">
      <ScenarioNotes notes={notes} open={open} onToggle={() => setOpen((value) => !value)} tone="light" />
    </div>
  )
}
