// Plugins › Skills, as plain data: status badges, provenance lines, plan and receipt summaries
// and error copy. Pure, so the copy and the rules are fixed by tests without rendering.
import type {
  SkillConflictChoice,
  SkillHarness,
  SkillInventoryEntry,
  SkillLicense,
  SkillPlan,
  SkillReceipt,
  SkillSearchHit,
} from '@adea-ai/types/dev-runtime'

export const SKILL_HARNESS_LABELS: Readonly<Record<SkillHarness, string>> = {
  pi: 'Pi',
  codex: 'Codex',
  'claude-code': 'Claude Code',
}
export const MANAGED_SKILL_HARNESSES: readonly SkillHarness[] = ['pi', 'codex', 'claude-code']

export type SkillBadgeTone = 'success' | 'warning' | 'destructive' | 'info' | 'secondary'
export type SkillBadge = Readonly<{ label: string; tone: SkillBadgeTone }>

/** Who owns the entry, then what state its bytes are in. Two badges at most. */
export function skillBadges(entry: SkillInventoryEntry): SkillBadge[] {
  const badges: SkillBadge[] = [
    entry.presence.managedByAdea
      ? { label: 'Managed', tone: 'info' }
      : { label: 'External', tone: 'secondary' },
  ]
  const state: Partial<Record<SkillInventoryEntry['state'], SkillBadge>> = {
    modified: { label: 'Modified', tone: 'warning' },
    missing: { label: 'Missing', tone: 'destructive' },
    conflicting: { label: 'Conflict', tone: 'warning' },
    invalid: { label: 'Invalid', tone: 'destructive' },
  }
  const extra = state[entry.state]
  if (extra) badges.push(extra)
  if (entry.presence.loadedInSession === 'reload-required')
    badges.push({ label: 'Reload', tone: 'info' })
  return badges
}

export const shortDigest = (digest: string | undefined) => (digest ? digest.slice(0, 12) : '')

export function licenseLabel(license: SkillLicense | undefined): string {
  if (!license || license.status === 'unknown') return 'Unknown license'
  if (license.status === 'restrictive')
    return license.spdx ? `${license.spdx} (restrictive)` : 'Restrictive license'
  return license.spdx ?? 'Known license'
}

/** Provenance as label and value rows; only what a lock or ADEA's manifest vouches for. */
export function provenanceRows(entry: SkillInventoryEntry): [string, string][] {
  const rows: [string, string][] = []
  const provenance = entry.provenance
  if (provenance) {
    rows.push(['Source', provenance.source])
    if (provenance.commit) rows.push(['Commit', provenance.commit.slice(0, 12)])
    else if (provenance.ref) rows.push(['Ref', provenance.ref])
    if (provenance.license) rows.push(['License', licenseLabel(provenance.license)])
    rows.push(['Recorded in', provenance.recordedIn])
  } else rows.push(['Source', 'Unknown'])
  if (entry.digest) rows.push(['Digest', shortDigest(entry.digest)])
  return rows
}

export const harnessNames = (harnesses: readonly string[]) =>
  harnesses
    .map((harness) =>
      harness.startsWith('other:')
        ? harness.slice('other:'.length)
        : (SKILL_HARNESS_LABELS[harness as SkillHarness] ?? harness)
    )
    .join(', ')

/** The managed harnesses that read an entry, the only ones an action can name. */
export const managedHarnessesOf = (entry: SkillInventoryEntry): SkillHarness[] =>
  (entry.managedHarnesses ?? []).length > 0
    ? [...entry.managedHarnesses!]
    : MANAGED_SKILL_HARNESSES.filter((harness) => entry.presence.visibleTo.includes(harness))

/** Whether ADEA can take over an external skill: it is on disk, valid, and a harness ADEA manages
 *  reads it. */
export const canAdopt = (entry: SkillInventoryEntry) =>
  !entry.presence.managedByAdea &&
  entry.presence.onDisk &&
  entry.digest !== undefined &&
  entry.state !== 'invalid' &&
  managedHarnessesOf(entry).length > 0

export type SkillGroupId = 'managed' | 'external'

/** ADEA's skills first, then the ones found on the computer; same-name copies stay apart. */
export function groupSkillEntries(
  entries: readonly SkillInventoryEntry[]
): { id: SkillGroupId; title: string; entries: SkillInventoryEntry[] }[] {
  const sorted = entries.toSorted(
    (a, b) => a.name.localeCompare(b.name) || a.realPath.localeCompare(b.realPath)
  )
  return [
    {
      id: 'managed' as const,
      title: 'ADEA',
      entries: sorted.filter((entry) => entry.presence.managedByAdea),
    },
    {
      id: 'external' as const,
      title: 'External',
      entries: sorted.filter((entry) => !entry.presence.managedByAdea),
    },
  ].filter((group) => group.entries.length > 0)
}

export function popularityLabel(hit: SkillSearchHit): string | undefined {
  if (hit.installs === undefined) return undefined
  const count =
    hit.installs >= 1_000_000
      ? `${(hit.installs / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`
      : hit.installs >= 1_000
        ? `${(hit.installs / 1_000).toFixed(1).replace(/\.0$/, '')}k`
        : String(hit.installs)
  return `${count} installs`
}

export const CONFLICT_CHOICE_LABELS: Readonly<Record<SkillConflictChoice, string>> = {
  'keep-local': 'Keep mine',
  replace: 'Replace mine',
  'side-by-side': 'Install beside mine',
}

const WRITE_LABELS = {
  create: 'Add',
  replace: 'Replace',
  link: 'Link',
  delete: 'Remove',
} as const

export const writeLabel = (kind: SkillPlan['writes'][number]['kind']) => WRITE_LABELS[kind]

/** The verb for each plan: the dialog's title and its confirm button. */
export const PLAN_VERBS: Readonly<Record<SkillPlan['action'], string>> = {
  install: 'Install',
  update: 'Update',
  remove: 'Remove',
  adopt: 'Adopt',
}

export function planTitle(plan: SkillPlan): string {
  const count = plan.skills.length
  const noun = count === 1 ? plan.skills[0]!.name : `${count} skills`
  return `${PLAN_VERBS[plan.action]} ${noun}`
}

/** Whether the plan can be applied as it stands. */
export function planBlocked(plan: SkillPlan): boolean {
  return plan.conflicts.some(
    (conflict) =>
      conflict.choices.length === 0 || (conflict.kind === 'modified' && !plan.resolution)
  )
}

export const reloadNotice = (plan: SkillPlan) =>
  plan.reloadRequired.length > 0
    ? `Restart ${harnessNames(plan.reloadRequired)} sessions to load the change.`
    : undefined

export function receiptSummary(receipt: SkillReceipt): string {
  if (receipt.status === 'applied') return 'Done.'
  if (receipt.status === 'rolled-back') {
    const failure = receipt.failures[0]
    return failure?.code === 'cancelled'
      ? 'Cancelled. Nothing changed.'
      : `Nothing changed: ${failure?.message ?? 'the change failed'}.`
  }
  if (receipt.status === 'partial') return 'Partly applied. These paths need a look:'
  return 'Failed.'
}

/** Copy for a failed call, by the client's error code. */
export function skillsErrorCopy(code: string | undefined, retryAfterMs?: number): string {
  switch (code) {
    case 'unavailable':
      return 'Open ADEA on your computer to manage skills.'
    case 'offline':
      return 'Offline. You can still preview a local folder.'
    case 'rate-limited':
      return retryAfterMs
        ? `Too many searches. Try again in ${Math.ceil(retryAfterMs / 1000)} s.`
        : 'Too many searches. Try again soon.'
    case 'cancelled':
      return 'Cancelled.'
    case 'stale-plan':
      return 'Something changed. Review again.'
    case 'unsafe-path':
      return 'Refused: unsafe path or content.'
    case 'conflict':
      return 'Resolve the conflicts first.'
    case 'unsupported-harness':
      return 'Pick harnesses this skill uses.'
    case 'denied':
      return 'Not allowed on this computer.'
    default:
      return 'Something went wrong.'
  }
}
