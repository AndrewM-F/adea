// Reading a provider's usage windows (adea-ai/adea#420): which window stops a model now, and
// whether the person is spending a window faster than it refills.
//
// Adapted from T3 Code (MIT, Copyright (c) 2026 T3 Tools Inc.) at a4eb11a6:
// `packages/shared/src/usageLimits.ts` (`exhaustedUsageWindow`, `elapsedShare`, `paceOf`) with
// the window shape of `packages/contracts/src/providerUsageLimits.ts`. Plain TypeScript over
// Adea's `UsageLimitWindow`; T3's per-driver branches are left out, so a window applies to a
// model when it meters the whole account or that model's family.
import type { UsageLimitWindow } from './usage-limits'

/**
 * The first window that is used up for `model` at `now`: one at 100% that meters the whole
 * account or the model's family, and has not reset. A reset that is missing or does not parse
 * counts as not yet reached, so an unknown reset never reads as free.
 */
export function exhaustedWindow(
  windows: readonly UsageLimitWindow[],
  now: number,
  model?: string
): UsageLimitWindow | undefined {
  const name = model?.toLowerCase()
  return windows.find((window) => {
    if (window.usedPercent < 100) return false
    if (name !== undefined && window.modelFamily !== undefined)
      if (!name.includes(window.modelFamily.toLowerCase())) return false
    const reset = window.resetsAt === undefined ? Number.NaN : Date.parse(window.resetsAt)
    return !Number.isFinite(reset) || reset > now
  })
}

/** How much of the window has passed at `now`, 0 to 1; null when its length or reset is unknown. */
export function elapsedShare(window: UsageLimitWindow, now: number): number | null {
  if (window.resetsAt === undefined || window.windowSeconds === undefined) return null
  const reset = Date.parse(window.resetsAt)
  const length = window.windowSeconds * 1_000
  if (!Number.isFinite(reset) || !(length > 0)) return null
  return Math.max(0, Math.min(1, (length - (reset - now)) / length))
}

type UsagePace = 'ahead' | 'on' | 'under'

/**
 * Whether the window is being used faster (`ahead`) or slower (`under`) than time passes, with
 * five points either way counted as on pace; null when its length or reset is unknown.
 */
export function paceOf(window: UsageLimitWindow, now: number): UsagePace | null {
  const elapsed = elapsedShare(window, now)
  if (elapsed === null) return null
  const gap = window.usedPercent - elapsed * 100
  return gap > 5 ? 'ahead' : gap < -5 ? 'under' : 'on'
}
