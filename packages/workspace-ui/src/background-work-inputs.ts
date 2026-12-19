/*
 * What the "Background work" card (adea#442; canvas ChM6Pause, ChM6Automations) is given wherever
 * it shows: what a pause would hold, read from the automations the host lists, and the next
 * unattended start in words. Settings › Machines › Octy › Automations and the Tasks sidebar's
 * Automations tab derive them here, so both cards list the same things.
 */
import type { BackgroundWorkSources } from './background-work-model'
import type { Automation } from './platform'

/** What a pause would hold, from the host's automations and whether tasks have follow-ups. */
export function backgroundWorkSources(
  automations: readonly Automation[],
  options: Readonly<{ followUps?: boolean }> = {}
): BackgroundWorkSources {
  const yours = automations.filter((automation) => !automation.builtIn)
  return {
    automationsOn: yours.filter((automation) => automation.nextRunAt).length,
    eventStarts: automations.filter((automation) => automation.webhook).length,
    ...(automations.some((automation) => automation.builtIn) ? { builtIns: true } : {}),
    ...(options.followUps ? { followUps: true } : {}),
  }
}

const dayKey = (at: Date) => `${at.getFullYear()}-${at.getMonth()}-${at.getDate()}`

/**
 * The next unattended start, in words: "Check-ins at 12:00 PM", "Morning brief tomorrow at
 * 8:00 AM", "Weekly digest Dec 22 at 9:00 AM". Undefined when nothing is due.
 */
export function backgroundWorkNext(
  automations: readonly Automation[],
  now: Date = new Date(),
  locale?: string
): string | undefined {
  let next: { name: string; at: Date } | undefined
  for (const automation of automations) {
    if (!automation.nextRunAt) continue
    const at = new Date(automation.nextRunAt)
    if (Number.isNaN(at.getTime())) continue
    if (!next || at < next.at) next = { name: automation.spec.name, at }
  }
  if (!next) return undefined
  const time = next.at.toLocaleTimeString(locale, { hour: 'numeric', minute: '2-digit' })
  const tomorrow = new Date(now)
  tomorrow.setDate(now.getDate() + 1)
  const day =
    dayKey(next.at) === dayKey(now)
      ? ''
      : dayKey(next.at) === dayKey(tomorrow)
        ? 'tomorrow '
        : `${next.at.toLocaleDateString(locale, { month: 'short', day: 'numeric' })} `
  return `${next.name} ${day}at ${time}`
}
