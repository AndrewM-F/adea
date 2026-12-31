// Projections painted by an Agent's Customize sections. Each service response is read once into
// the lookups its rows draw from, so unchanged responses and keystrokes do not repeat scans,
// allocations or date formatting.
import type { MessagingConnection, MessagingProvider } from '@adea-ai/api-client'

import { toolName, type OctyRule } from './octy-rules-model'

export type ChannelBindingIndex = Readonly<Partial<Record<MessagingProvider, MessagingConnection>>>

/** First binding of each requested provider, in the order the bindings list them. */
export function indexChannelBindings(
  bindings: readonly MessagingConnection[],
  providers: readonly MessagingProvider[]
): ChannelBindingIndex {
  const wanted = {
    telegram: providers.includes('telegram'),
    slack: providers.includes('slack'),
    discord: providers.includes('discord'),
  }
  let remaining = Number(wanted.telegram) + Number(wanted.slack) + Number(wanted.discord)
  const index: Partial<Record<MessagingProvider, MessagingConnection>> = {}
  if (remaining === 0) return index
  for (let i = 0; i < bindings.length && remaining > 0; i++) {
    const row = bindings[i]!
    switch (row.provider) {
      case 'telegram':
        if (!wanted.telegram || index.telegram !== undefined) continue
        index.telegram = row
        remaining--
        break
      case 'slack':
        if (!wanted.slack || index.slack !== undefined) continue
        index.slack = row
        remaining--
        break
      case 'discord':
        if (!wanted.discord || index.discord !== undefined) continue
        index.discord = row
        remaining--
        break
      default:
        continue
    }
  }
  return index
}

/** A zone as people say it: its city, without the region. */
export function timeZoneLabel(zone: string): string {
  return (zone.split('/').pop() ?? zone).replaceAll('_', ' ')
}

function supportedZones(): readonly string[] {
  try {
    return (
      (Intl as { supportedValuesOf?: (key: string) => string[] }).supportedValuesOf?.('timeZone') ??
      []
    )
  } catch {
    return []
  }
}

function localZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
  } catch {
    return 'UTC'
  }
}

export type TimeZoneOption = Readonly<{ value: string; label: string }>

export type TimeZoneOptionCache = Readonly<{
  options(selected: string): readonly TimeZoneOption[]
}>

/**
 * Builds the time zone choices once per local zone and selection. The supported zone list and
 * its labels come from Intl once, and a cached selection keeps the same array and option objects
 * so Select does not rebuild its nodes.
 */
export function createTimeZoneOptionCache(
  sources: Readonly<{
    supportedZones?: () => readonly string[]
    localZone?: () => string
  }> = {}
): TimeZoneOptionCache {
  const readZones = sources.supportedZones ?? supportedZones
  const readLocalZone = sources.localZone ?? localZone
  let base:
    | Readonly<{ values: ReadonlySet<string>; options: readonly TimeZoneOption[] }>
    | undefined
  const bySelection = new Map<string, readonly TimeZoneOption[]>()

  return {
    options(selected: string): readonly TimeZoneOption[] {
      const local = readLocalZone()
      if (!base) {
        const zones = readZones()
        base = {
          values: new Set(zones),
          options: zones.map((zone) => ({ value: zone, label: timeZoneLabel(zone) })),
        }
      }
      const key = `${local}\u0000${selected}`
      const cached = bySelection.get(key)
      if (cached) return cached
      const list: TimeZoneOption[] = [
        { value: '', label: `This computer (${timeZoneLabel(local)})` },
      ]
      if (selected && !base.values.has(selected))
        list.push({ value: selected, label: timeZoneLabel(selected) })
      list.push(...base.options)
      const options = Object.freeze(list)
      bySelection.set(key, options)
      return options
    },
  }
}

/** The component tree's shared time zone option cache. */
export const defaultTimeZoneOptions = createTimeZoneOptionCache()

/** First rule for each id, matching the order `find` reads. */
export function indexRules(rules: readonly OctyRule[]): ReadonlyMap<string, OctyRule> {
  const byId = new Map<string, OctyRule>()
  for (const rule of rules) if (!byId.has(rule.ruleId)) byId.set(rule.ruleId, rule)
  return byId
}

const sameRule = (left: OctyRule, right: OctyRule) =>
  left.ruleId === right.ruleId &&
  left.tool === right.tool &&
  left.action === right.action &&
  left.scope === right.scope &&
  left.label === right.label &&
  left.source === right.source &&
  left.createdAt === right.createdAt &&
  left.revision === right.revision &&
  left.revokedAt === right.revokedAt

export type ReconciledActiveRules = Readonly<{
  rules: readonly OctyRule[]
  unchanged: boolean
  keepsEditing: boolean
}>

/**
 * Keeps active rules in response order, reusing the previous object when the service returned
 * the same fields, and returns the previous array untouched when nothing changed. That keeps
 * `<For>` rows (and their DOM, focus and detail text) in place across a refresh.
 */
export function reconcileActiveRules(
  previous: readonly OctyRule[] | undefined,
  previousById: ReadonlyMap<string, OctyRule> | undefined,
  next: readonly OctyRule[],
  editingRuleId?: string
): ReconciledActiveRules {
  const byId = previousById ?? (previous ? indexRules(previous) : undefined)
  let unchanged = previous !== undefined
  let count = 0
  let keepsEditing = editingRuleId === undefined
  for (const rule of next) {
    if (rule.revokedAt !== undefined) continue
    const old = byId?.get(rule.ruleId)
    const chosen = old !== undefined && sameRule(old, rule) ? old : rule
    if (unchanged && previous![count] !== chosen) unchanged = false
    if (!keepsEditing && chosen.ruleId === editingRuleId) keepsEditing = true
    count++
  }
  if (unchanged && count === previous!.length)
    return { rules: previous!, unchanged: true, keepsEditing }
  const kept: OctyRule[] = []
  for (const rule of next) {
    if (rule.revokedAt !== undefined) continue
    const old = byId?.get(rule.ruleId)
    kept.push(old !== undefined && sameRule(old, rule) ? old : rule)
  }
  return { rules: kept, unchanged: false, keepsEditing }
}

function formatRuleDetail(rule: OctyRule, dateFormat: Intl.DateTimeFormat): string {
  if (rule.source !== 'approval') return toolName(rule.tool)
  const day = new Date(rule.createdAt)
  const date = Number.isNaN(day.getTime()) ? '' : `, ${dateFormat.format(day)}`
  return `${toolName(rule.tool)} · added from an approval${date}`
}

const ruleDetailKey = (rule: OctyRule) =>
  rule.source === 'approval'
    ? `approval\u0000${rule.tool}\u0000${rule.createdAt}`
    : `other\u0000${rule.tool}`

export type RuleDetailCache = Readonly<{
  detail(rule: OctyRule): string
  retain(rules: readonly OctyRule[]): void
  refreshContext(): boolean
}>

/** Formats each distinct rule detail once and drops details for rules no longer listed. */
export function createRuleDetailCache(format?: (rule: OctyRule) => string): RuleDetailCache {
  const byKey = new Map<string, string>()
  let dateFormat: Intl.DateTimeFormat | undefined
  let context: string | undefined
  // A list read is already a display refresh boundary. Recheck its date context once, not
  // per detail. A new section must not inherit another section's old local time zone.
  const refreshContext = (): boolean => {
    if (format) return false
    const next = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric' })
    const { locale, timeZone, calendar, numberingSystem } = next.resolvedOptions()
    const key = `${locale}\u0000${timeZone}\u0000${calendar}\u0000${numberingSystem}`
    if (key === context) return false
    context = key
    dateFormat = next
    byKey.clear()
    return true
  }
  return {
    refreshContext,
    detail(rule: OctyRule): string {
      if (!format && !dateFormat) refreshContext()
      const key = ruleDetailKey(rule)
      const cached = byKey.get(key)
      if (cached !== undefined) return cached
      const detail = format ? format(rule) : formatRuleDetail(rule, dateFormat!)
      byKey.set(key, detail)
      return detail
    },
    retain(rules: readonly OctyRule[]): void {
      if (byKey.size === 0) return
      const active = new Set<string>()
      for (const rule of rules) active.add(ruleDetailKey(rule))
      for (const key of byKey.keys()) if (!active.has(key)) byKey.delete(key)
    },
  }
}
