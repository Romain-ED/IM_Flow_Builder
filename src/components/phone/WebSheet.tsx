import { X, ExternalLink } from 'lucide-react'
import { useSimulatorStore } from '../../store/simulatorStore'
import { safeWebUrl } from '../../engine/openUrl'

/**
 * Shows an `open_url` page with `target: in_app` inside the phone. Sites that
 * send `X-Frame-Options` or `frame-ancestors` render blank, and the simulator
 * cannot detect that from a cross-origin frame, so the footer explains it.
 * The frame has no same-origin access, so the page cannot read simulator data.
 */
export function WebSheet() {
  const url = useSimulatorStore((s) => s.webSheetUrl)
  const close = useSimulatorStore((s) => s.closeWebSheet)

  const href = url ? safeWebUrl(url) : null
  if (!href) return null
  const host = new URL(href).host

  return (
    <div className="absolute inset-0 z-40 flex flex-col bg-white animate-message-in">
      <div className="flex items-center gap-2 border-b border-slate-200 px-3 py-2">
        <button
          type="button"
          onClick={close}
          aria-label="Close"
          className="h-7 w-7 shrink-0 rounded-full hover:bg-slate-100 text-slate-500 flex items-center justify-center"
        >
          <X size={15} />
        </button>
        <span className="min-w-0 flex-1 truncate text-[12.5px] text-slate-600">{host}</span>
        <button
          type="button"
          onClick={() => window.open(href, '_blank', 'noopener,noreferrer')}
          className="inline-flex shrink-0 items-center gap-1 rounded-full border border-slate-200 px-2.5 py-1 text-[11.5px] text-slate-700 hover:bg-slate-50"
        >
          <ExternalLink size={12} />
          Open in browser
        </button>
      </div>
      <iframe
        title={`Web page: ${host}`}
        src={href}
        sandbox="allow-scripts allow-forms allow-popups allow-popups-to-escape-sandbox"
        referrerPolicy="no-referrer"
        className="min-h-0 w-full flex-1 border-0"
      />
      <p className="m-0 border-t border-slate-200 px-3 py-1.5 text-[11px] text-slate-400">
        Blank page? The site may block embedding. Use Open in browser.
      </p>
    </div>
  )
}
