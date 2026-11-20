/*
 * Copyright (c) 2026 Adea contributors.
 *
 * Session-persistent show-more state for the resources sheet's section lists
 * (owner follow-up: the ports/server sections collapse to the first 8 rows
 * with a Show more control). Module scope on purpose: it survives tab switches,
 * drill-in views and closing and reopening the sheet, and resets when the app
 * reloads.
 */
import { createCurrentSignal } from '../current-signal'

const [expandedSections, setExpandedSections] = createCurrentSignal<ReadonlySet<string>>(new Set())

export function sectionExpanded(id: string): boolean {
  return expandedSections().has(id)
}

export function toggleSection(id: string, expanded: boolean): void {
  setExpandedSections((current) => {
    const next = new Set(current)
    if (expanded) next.add(id)
    else next.delete(id)
    return next
  })
}
