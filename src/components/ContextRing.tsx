import type { ContextUsage } from '@shared/types'
import { contextUsed } from '@shared/models'

interface ContextRingProps {
  /** Free space as a fraction of the window, 0..1. */
  free: number
  /** Size of the window the fraction was taken against. */
  windowTokens: number
  context: ContextUsage
  model: string
}

const RADIUS = 15.9155 // circumference ≈ 100, so the dash array reads as percent

/**
 * Free context as a wheel, with the breakdown on hover or focus.
 *
 * The arc is the free share and the centre says the same figure in words, so
 * the number does not depend on reading the colour. The breakdown names what
 * the window holds at the last request; "free" is what the model's window
 * leaves over, so the three parts plus free add back to the window.
 */
export function ContextRing({ free, windowTokens, context, model }: ContextRingProps) {
  const percent = Math.round(free * 100)
  const low = free < 0.2
  const used = contextUsed(context)
  const freeTokens = Math.max(0, windowTokens - used)
  const label = `${percent}% free`

  return (
    <div className="group relative flex-none">
      <button
        type="button"
        aria-label={`Context: ${label}. ${used.toLocaleString()} of ${windowTokens.toLocaleString()} tokens in use.`}
        className="relative flex h-[30px] w-[30px] items-center justify-center rounded-pill outline-none focus-visible:ring-2 focus-visible:ring-accent-line"
      >
        <svg viewBox="0 0 36 36" className="absolute inset-0 h-full w-full -rotate-90" aria-hidden="true">
          <circle cx="18" cy="18" r={RADIUS} fill="none" strokeWidth="3.5" className="stroke-line" />
          <circle
            cx="18"
            cy="18"
            r={RADIUS}
            fill="none"
            strokeWidth="3.5"
            pathLength={100}
            strokeDasharray={`${percent} ${100 - percent}`}
            className={low ? 'stroke-amber' : 'stroke-accent'}
          />
        </svg>
        <span className={`font-mono text-[9px] ${low ? 'text-amber' : 'text-dim'}`}>{percent}</span>
      </button>

      <div
        role="tooltip"
        className="pointer-events-none absolute top-full right-0 z-20 mt-[6px] hidden w-[220px] flex-col gap-[7px] rounded-field border border-line bg-card p-[11px] text-left shadow-lg group-hover:flex group-focus-within:flex"
      >
        <div className="flex items-baseline">
          <span className="text-base text-dim">Context window</span>
          <span className="ml-auto font-mono text-xs text-faint-2">{model}</span>
        </div>
        <div className="flex h-[5px] overflow-hidden rounded-[2px] bg-line">
          <span className="h-full bg-amber" style={{ width: `${(context.freshTokens / windowTokens) * 100}%` }} />
          <span className="h-full bg-accent-light" style={{ width: `${(context.cachedTokens / windowTokens) * 100}%` }} />
          <span className="h-full bg-done" style={{ width: `${(context.outputTokens / windowTokens) * 100}%` }} />
        </div>
        <BreakdownRow swatch="bg-amber" label="Fresh input" tokens={context.freshTokens} />
        <BreakdownRow swatch="bg-accent-light" label="Cached" tokens={context.cachedTokens} />
        <BreakdownRow swatch="bg-done" label="Output (last reply)" tokens={context.outputTokens} />
        <BreakdownRow swatch="bg-line" label="Free" tokens={freeTokens} />
        <span className="border-t border-line pt-[6px] text-xs text-faint-2">
          {used.toLocaleString()} of {windowTokens.toLocaleString()} tokens at the last request.
        </span>
      </div>
    </div>
  )
}

function BreakdownRow({ swatch, label, tokens }: { swatch: string; label: string; tokens: number }) {
  return (
    <div className="flex items-center gap-[7px] text-xs">
      <span className={`h-[7px] w-[7px] flex-none rounded-[2px] ${swatch}`} />
      <span className="text-dim">{label}</span>
      <span className="ml-auto font-mono text-ink-2">{tokens.toLocaleString()}</span>
    </div>
  )
}
