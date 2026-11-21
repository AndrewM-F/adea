// Skills installed on this machine (`dev.skills.installed`): the folders holding a `SKILL.md`
// under each harness's own skills directory. Read-only; the runtime never runs or edits a skill.
import {
  exactKeys,
  fail,
  integerValue,
  record,
  stringValue,
} from './dev-runtime-validation-internal'

export type InstalledSkill = Readonly<{
  /** The skill's name: its frontmatter `name`, else its folder name. */
  name: string
  /** The frontmatter `description`, cut to one bounded line. */
  description?: string
  /** Who reads this skill, such as "Claude Code" or "Agents, Codex". */
  source: string
  /** The skill's folder. */
  path: string
}>

export type InstalledSkillsSnapshot = Readonly<{
  skills: readonly InstalledSkill[]
  observedAt: string
}>

export const INSTALLED_SKILLS_MAX = 2000

export function decodeInstalledSkillsSnapshot(
  value: unknown,
  path = 'reply.value'
): InstalledSkillsSnapshot {
  const item = record(value, path)
  exactKeys(item, ['skills', 'observedAt'], [], path)
  stringValue(item.observedAt, `${path}.observedAt`, 1, 64)
  if (!Array.isArray(item.skills) || item.skills.length > INSTALLED_SKILLS_MAX)
    fail(`${path}.skills`, `expected an array of at most ${INSTALLED_SKILLS_MAX} items`)
  item.skills.forEach((entry, index) => {
    const at = `${path}.skills[${index}]`
    const skill = record(entry, at)
    exactKeys(skill, ['name', 'source', 'path'], ['description'], at)
    stringValue(skill.name, `${at}.name`, 1, 128)
    stringValue(skill.source, `${at}.source`, 1, 256)
    stringValue(skill.path, `${at}.path`, 1, 4096)
    if (skill.description !== undefined) stringValue(skill.description, `${at}.description`, 0, 512)
  })
  return value as InstalledSkillsSnapshot
}

// ─── Skills manager contracts (#273) ─────────────────────────────────────────
//
// Inventory, search and preview are local reads (`dev.harness.read`); plan and apply write skills
// and need `dev.harness.manage`. Four facts about a skill stay separate: on disk, managed by
// ADEA, visible to a harness, and loaded into a running session. Provenance is reported only when
// a lock entry or ADEA's manifest records the exact bytes on disk; it is never inferred from a
// name.

export const SKILL_SCOPES = ['project', 'global'] as const
export type SkillScope = (typeof SKILL_SCOPES)[number]

/** The harnesses ADEA manages skills for. Others are listed read-only as `other:<label>`. */
export const SKILL_HARNESSES = ['pi', 'codex', 'claude-code'] as const
export type SkillHarness = (typeof SKILL_HARNESSES)[number]
export type SkillVisibility = SkillHarness | `other:${string}`

export const SKILL_STATES = [
  'tracked',
  'modified',
  'untracked',
  'missing',
  'invalid',
  'conflicting',
] as const
export type SkillState = (typeof SKILL_STATES)[number]

export const SKILL_SESSION_LOADS = ['unknown', 'reload-required', 'loaded'] as const

export type SkillPresence = Readonly<{
  onDisk: boolean
  managedByAdea: boolean
  visibleTo: readonly SkillVisibility[]
  loadedInSession: (typeof SKILL_SESSION_LOADS)[number]
}>

export const SKILL_SOURCE_TYPES = [
  'github',
  'gitlab',
  'git',
  'local',
  'well-known',
  'download',
] as const
export type SkillSourceType = (typeof SKILL_SOURCE_TYPES)[number]

export type SkillLicense = Readonly<{
  spdx?: string
  file?: string
  status: 'known' | 'unknown' | 'restrictive'
}>

export type SkillProvenance = Readonly<{
  source: string
  sourceType: SkillSourceType
  ref?: string
  commit?: string
  skillPath?: string
  /** The digest the lock or manifest recorded; it matched the bytes on disk. */
  recordedDigest: string
  /** The lock file or manifest the record came from. */
  recordedIn: string
  license?: SkillLicense
}>

export const SKILL_WARNING_CODES = [
  'inaccessible',
  'broken-link',
  'malformed-lock',
  'budget',
  'truncated',
  'invalid-frontmatter',
  'unreadable',
] as const

export type SkillWarning = Readonly<{
  code: (typeof SKILL_WARNING_CODES)[number]
  path?: string
}>

export type SkillInventoryEntry = Readonly<{
  /** sha256 of `realPath`. */
  id: string
  name: string
  description?: string
  /** The skill folder after links are resolved; for a `missing` entry, where it was expected. */
  realPath: string
  /** Every path the folder was reached through, including `realPath` when it was scanned. */
  linkPaths: readonly string[]
  scope: SkillScope
  projectRoot?: string
  /** sha256 over the sorted file list and bytes, as the upstream lock records it. Absent when
   *  the folder is missing or over the read budget. */
  digest?: string
  state: SkillState
  presence: SkillPresence
  provenance?: SkillProvenance
  /** For a skill ADEA's manifest owns: the harnesses it was installed for. */
  managedHarnesses?: readonly SkillHarness[]
  /** Other entries with the same name and different content. */
  conflictsWith: readonly string[]
  warnings: readonly SkillWarning[]
}>

export type SkillInventorySnapshot = Readonly<{
  entries: readonly SkillInventoryEntry[]
  scopes: readonly SkillScope[]
  projectRoot?: string
  /** True when a bound (entries, files, bytes) stopped the scan early. */
  truncated: boolean
  warnings: readonly SkillWarning[]
  observedAt: string
}>

export type SkillSearchHit = Readonly<{
  id: string
  name: string
  /** `owner/repo` for GitHub, or the host of a well-known source. */
  source: string
  sourceKind: 'github' | 'well-known'
  /** Popularity as the search provider reports it; never a trust or license signal. */
  installs?: number
  url: string
}>

export type SkillSearchResult = Readonly<{
  query: string
  provider: string
  results: readonly SkillSearchHit[]
  cached: boolean
  observedAt: string
}>

export type SkillPreviewSkill = Readonly<{
  name: string
  description?: string
  path: string
  digest: string
  fileCount: number
  hasScripts: boolean
  license: SkillLicense
}>

export type SkillPreview = Readonly<{
  previewId: string
  source: Readonly<{
    input: string
    type: SkillSourceType
    url: string
    ref?: string
    commit?: string
    subpath?: string
  }>
  /** The commit the preview is pinned to; absent for local sources, pinned by digest instead. */
  commit?: string
  skills: readonly SkillPreviewSkill[]
  duplicates: readonly Readonly<{ name: string; paths: readonly string[] }>[]
  warnings: readonly string[]
  expiresAt: string
}>

export const SKILL_ERROR_CODES = [
  'cancelled',
  'conflict',
  'unsafe-path',
  'unsupported-harness',
  'upstream',
  'offline',
  'rate-limited',
  'stale-plan',
] as const
export type SkillErrorCode = (typeof SKILL_ERROR_CODES)[number]

/** `adopt` brings a skill found on the computer under ADEA's management: it records the folder as
 *  it is in ADEA's manifest and writes nothing to a harness folder. */
export const SKILL_PLAN_ACTIONS = ['install', 'update', 'remove', 'adopt'] as const
export type SkillPlanAction = (typeof SKILL_PLAN_ACTIONS)[number]

/** What to do with a skill whose bytes on disk differ from what ADEA recorded. */
export const SKILL_CONFLICT_CHOICES = ['keep-local', 'replace', 'side-by-side'] as const
export type SkillConflictChoice = (typeof SKILL_CONFLICT_CHOICES)[number]

export const SKILL_CONFLICT_KINDS = ['external', 'modified', 'collision', 'shared'] as const
export type SkillConflictKind = (typeof SKILL_CONFLICT_KINDS)[number]

export type SkillPlanWrite = Readonly<{
  path: string
  kind: 'create' | 'replace' | 'link' | 'delete'
  /** The skill this write belongs to. */
  skill?: string
  /** For a link: the folder it points at. */
  target?: string
}>

export type SkillPlanSkill = Readonly<{
  name: string
  /** The folder the skill lands in (install, update), leaves (remove) or is adopted at (adopt). */
  targetPath: string
  /** The digest that will be on disk after apply; absent for a removal or a kept local copy. */
  digest?: string
  /** The digest on disk now, when there is a copy. */
  currentDigest?: string
  hasScripts: boolean
  license?: SkillLicense
}>

export type SkillPlanConflict = Readonly<{
  path: string
  entryId?: string
  kind: SkillConflictKind
  reason: string
  /** Choices that resolve it; none means the plan cannot apply until the conflict is gone. */
  choices: readonly SkillConflictChoice[]
}>

/** What `dev.skills.plan` is asked to do. Every field is explicit: there is no default scope,
 *  harness or "all skills". */
export type SkillPlanRequest = Readonly<{
  action: SkillPlanAction
  previewId?: string
  skills?: readonly string[]
  entryIds?: readonly string[]
  harnesses: readonly SkillHarness[]
  skillScope: SkillScope
  projectRoot?: string
  onConflict?: SkillConflictChoice
  operationId?: string
}>

export type SkillPlan = Readonly<{
  planId: string
  action: SkillPlanAction
  /** The pinned preview an install or update copies from. */
  previewId?: string
  source?: Readonly<{ input: string; type: SkillSourceType; commit?: string }>
  scope: SkillScope
  projectRoot?: string
  harnesses: readonly SkillHarness[]
  /** Harnesses that read a target folder although they were not selected. */
  alsoVisibleTo: readonly SkillHarness[]
  skills: readonly SkillPlanSkill[]
  writes: readonly SkillPlanWrite[]
  conflicts: readonly SkillPlanConflict[]
  /** The choice applied to `modified` conflicts, when one was given. */
  resolution?: SkillConflictChoice
  reloadRequired: readonly SkillHarness[]
  /** Untrusted content notes: scripts, restrictive or unknown licenses, preview warnings. */
  warnings: readonly string[]
  expiresAt: string
}>

export type SkillReceipt = Readonly<{
  status: 'applied' | 'partial' | 'rolled-back' | 'failed'
  written: readonly string[]
  removed: readonly string[]
  lockWritten: boolean
  manifestWritten: boolean
  failures: readonly Readonly<{ path: string; code: SkillErrorCode; message: string }>[]
}>

export type SkillCancelResult = Readonly<{ operationId: string; cancelled: boolean }>

export const SKILL_INVENTORY_MAX = 4000
const PATH_MAX = 4096
const DIGEST = /^[0-9a-f]{64}$/

function stringArray(value: unknown, path: string, max: number, itemMax: number): string[] {
  if (!Array.isArray(value) || value.length > max)
    fail(path, `expected an array of at most ${max} items`)
  value.forEach((item, index) => stringValue(item, `${path}[${index}]`, 1, itemMax))
  return value as string[]
}

function digestValue(value: unknown, path: string) {
  if (typeof value !== 'string' || !DIGEST.test(value)) fail(path, 'expected sha256')
}

function oneOf<T>(value: unknown, allowed: readonly T[], path: string) {
  if (!allowed.includes(value as T)) fail(path, `expected one of ${allowed.join(', ')}`)
}

export function isSkillVisibility(value: unknown): value is SkillVisibility {
  return (
    typeof value === 'string' &&
    ((SKILL_HARNESSES as readonly string[]).includes(value) ||
      /^other:[^\p{Cc}]{1,64}$/u.test(value))
  )
}

function decodeWarnings(value: unknown, path: string) {
  if (!Array.isArray(value) || value.length > 256) fail(path, 'expected at most 256 warnings')
  value.forEach((entry, index) => {
    const at = `${path}[${index}]`
    const warning = record(entry, at)
    exactKeys(warning, ['code'], ['path'], at)
    oneOf(warning.code, SKILL_WARNING_CODES, `${at}.code`)
    if (warning.path !== undefined) stringValue(warning.path, `${at}.path`, 1, PATH_MAX)
  })
}

function decodeLicense(value: unknown, path: string) {
  const license = record(value, path)
  exactKeys(license, ['status'], ['spdx', 'file'], path)
  oneOf(license.status, ['known', 'unknown', 'restrictive'], `${path}.status`)
  if (license.spdx !== undefined) stringValue(license.spdx, `${path}.spdx`, 1, 64)
  if (license.file !== undefined) stringValue(license.file, `${path}.file`, 1, 256)
}

function decodeProvenance(value: unknown, path: string) {
  const item = record(value, path)
  exactKeys(
    item,
    ['source', 'sourceType', 'recordedDigest', 'recordedIn'],
    ['ref', 'commit', 'skillPath', 'license'],
    path
  )
  stringValue(item.source, `${path}.source`, 1, 1024)
  oneOf(item.sourceType, SKILL_SOURCE_TYPES, `${path}.sourceType`)
  stringValue(item.recordedDigest, `${path}.recordedDigest`, 40, 64)
  stringValue(item.recordedIn, `${path}.recordedIn`, 1, PATH_MAX)
  if (item.ref !== undefined) stringValue(item.ref, `${path}.ref`, 1, 256)
  if (item.commit !== undefined) stringValue(item.commit, `${path}.commit`, 1, 64)
  if (item.skillPath !== undefined) stringValue(item.skillPath, `${path}.skillPath`, 1, PATH_MAX)
  if (item.license !== undefined) decodeLicense(item.license, `${path}.license`)
}

function decodeInventoryEntry(value: unknown, path: string) {
  const item = record(value, path)
  exactKeys(
    item,
    [
      'id',
      'name',
      'realPath',
      'linkPaths',
      'scope',
      'state',
      'presence',
      'conflictsWith',
      'warnings',
    ],
    ['description', 'projectRoot', 'digest', 'provenance', 'managedHarnesses'],
    path
  )
  digestValue(item.id, `${path}.id`)
  stringValue(item.name, `${path}.name`, 1, 128)
  if (item.description !== undefined) stringValue(item.description, `${path}.description`, 0, 512)
  stringValue(item.realPath, `${path}.realPath`, 1, PATH_MAX)
  stringArray(item.linkPaths, `${path}.linkPaths`, 64, PATH_MAX)
  oneOf(item.scope, SKILL_SCOPES, `${path}.scope`)
  if (item.projectRoot !== undefined)
    stringValue(item.projectRoot, `${path}.projectRoot`, 1, PATH_MAX)
  if (item.digest !== undefined) digestValue(item.digest, `${path}.digest`)
  oneOf(item.state, SKILL_STATES, `${path}.state`)
  const presence = record(item.presence, `${path}.presence`)
  exactKeys(
    presence,
    ['onDisk', 'managedByAdea', 'visibleTo', 'loadedInSession'],
    [],
    `${path}.presence`
  )
  if (typeof presence.onDisk !== 'boolean') fail(`${path}.presence.onDisk`, 'expected boolean')
  if (typeof presence.managedByAdea !== 'boolean')
    fail(`${path}.presence.managedByAdea`, 'expected boolean')
  if (!Array.isArray(presence.visibleTo) || presence.visibleTo.length > 128)
    fail(`${path}.presence.visibleTo`, 'expected at most 128 harnesses')
  presence.visibleTo.forEach((harness, index) => {
    if (!isSkillVisibility(harness))
      fail(`${path}.presence.visibleTo[${index}]`, 'expected a harness id or other:<label>')
  })
  oneOf(presence.loadedInSession, SKILL_SESSION_LOADS, `${path}.presence.loadedInSession`)
  if (item.provenance !== undefined) decodeProvenance(item.provenance, `${path}.provenance`)
  if (item.managedHarnesses !== undefined)
    harnessList(item.managedHarnesses, `${path}.managedHarnesses`)
  if (!Array.isArray(item.conflictsWith) || item.conflictsWith.length > 64)
    fail(`${path}.conflictsWith`, 'expected at most 64 ids')
  item.conflictsWith.forEach((id, index) => digestValue(id, `${path}.conflictsWith[${index}]`))
  decodeWarnings(item.warnings, `${path}.warnings`)
}

export function decodeSkillInventorySnapshot(
  value: unknown,
  path = 'reply.value'
): SkillInventorySnapshot {
  const item = record(value, path)
  exactKeys(
    item,
    ['entries', 'scopes', 'truncated', 'warnings', 'observedAt'],
    ['projectRoot'],
    path
  )
  if (!Array.isArray(item.entries) || item.entries.length > SKILL_INVENTORY_MAX)
    fail(`${path}.entries`, `expected an array of at most ${SKILL_INVENTORY_MAX} items`)
  item.entries.forEach((entry, index) => decodeInventoryEntry(entry, `${path}.entries[${index}]`))
  if (!Array.isArray(item.scopes) || item.scopes.length < 1 || item.scopes.length > 2)
    fail(`${path}.scopes`, 'expected one or two scopes')
  item.scopes.forEach((scope, index) => oneOf(scope, SKILL_SCOPES, `${path}.scopes[${index}]`))
  if (item.projectRoot !== undefined)
    stringValue(item.projectRoot, `${path}.projectRoot`, 1, PATH_MAX)
  if (typeof item.truncated !== 'boolean') fail(`${path}.truncated`, 'expected boolean')
  decodeWarnings(item.warnings, `${path}.warnings`)
  stringValue(item.observedAt, `${path}.observedAt`, 1, 64)
  return value as SkillInventorySnapshot
}

export function decodeSkillSearchResult(value: unknown, path = 'reply.value'): SkillSearchResult {
  const item = record(value, path)
  exactKeys(item, ['query', 'provider', 'results', 'cached', 'observedAt'], [], path)
  stringValue(item.query, `${path}.query`, 2, 64)
  stringValue(item.provider, `${path}.provider`, 1, 64)
  if (!Array.isArray(item.results) || item.results.length > 20)
    fail(`${path}.results`, 'expected at most 20 results')
  item.results.forEach((entry, index) => {
    const at = `${path}.results[${index}]`
    const hit = record(entry, at)
    exactKeys(hit, ['id', 'name', 'source', 'sourceKind', 'url'], ['installs'], at)
    stringValue(hit.id, `${at}.id`, 1, 256)
    stringValue(hit.name, `${at}.name`, 1, 128)
    stringValue(hit.source, `${at}.source`, 1, 256)
    oneOf(hit.sourceKind, ['github', 'well-known'], `${at}.sourceKind`)
    if (hit.installs !== undefined) integerValue(hit.installs, `${at}.installs`, 0)
    stringValue(hit.url, `${at}.url`, 1, 512)
    if (!String(hit.url).startsWith('https://')) fail(`${at}.url`, 'expected an https URL')
  })
  if (typeof item.cached !== 'boolean') fail(`${path}.cached`, 'expected boolean')
  stringValue(item.observedAt, `${path}.observedAt`, 1, 64)
  return value as SkillSearchResult
}

export function decodeSkillPreview(value: unknown, path = 'reply.value'): SkillPreview {
  const item = record(value, path)
  exactKeys(
    item,
    ['previewId', 'source', 'skills', 'duplicates', 'warnings', 'expiresAt'],
    ['commit'],
    path
  )
  stringValue(item.previewId, `${path}.previewId`, 1, 128)
  const source = record(item.source, `${path}.source`)
  exactKeys(source, ['input', 'type', 'url'], ['ref', 'commit', 'subpath'], `${path}.source`)
  stringValue(source.input, `${path}.source.input`, 1, 512)
  oneOf(source.type, SKILL_SOURCE_TYPES, `${path}.source.type`)
  stringValue(source.url, `${path}.source.url`, 1, PATH_MAX)
  for (const key of ['ref', 'commit', 'subpath'] as const)
    if (source[key] !== undefined) stringValue(source[key], `${path}.source.${key}`, 1, 512)
  if (item.commit !== undefined) stringValue(item.commit, `${path}.commit`, 40, 64)
  if (!Array.isArray(item.skills) || item.skills.length > 256)
    fail(`${path}.skills`, 'expected at most 256 skills')
  item.skills.forEach((entry, index) => {
    const at = `${path}.skills[${index}]`
    const skill = record(entry, at)
    exactKeys(
      skill,
      ['name', 'path', 'digest', 'fileCount', 'hasScripts', 'license'],
      ['description'],
      at
    )
    stringValue(skill.name, `${at}.name`, 1, 128)
    if (skill.description !== undefined) stringValue(skill.description, `${at}.description`, 0, 512)
    stringValue(skill.path, `${at}.path`, 1, PATH_MAX)
    digestValue(skill.digest, `${at}.digest`)
    integerValue(skill.fileCount, `${at}.fileCount`, 0)
    if (typeof skill.hasScripts !== 'boolean') fail(`${at}.hasScripts`, 'expected boolean')
    decodeLicense(skill.license, `${at}.license`)
  })
  if (!Array.isArray(item.duplicates) || item.duplicates.length > 256)
    fail(`${path}.duplicates`, 'expected at most 256 duplicates')
  item.duplicates.forEach((entry, index) => {
    const at = `${path}.duplicates[${index}]`
    const duplicate = record(entry, at)
    exactKeys(duplicate, ['name', 'paths'], [], at)
    stringValue(duplicate.name, `${at}.name`, 1, 128)
    stringArray(duplicate.paths, `${at}.paths`, 64, PATH_MAX)
  })
  stringArray(item.warnings, `${path}.warnings`, 256, 512)
  stringValue(item.expiresAt, `${path}.expiresAt`, 1, 64)
  return value as SkillPreview
}

function harnessList(value: unknown, path: string) {
  if (!Array.isArray(value) || value.length > SKILL_HARNESSES.length)
    fail(path, 'expected a harness list')
  value.forEach((harness, index) => oneOf(harness, SKILL_HARNESSES, `${path}[${index}]`))
}

export function decodeSkillPlan(value: unknown, path = 'reply.value'): SkillPlan {
  const item = record(value, path)
  exactKeys(
    item,
    [
      'planId',
      'action',
      'scope',
      'harnesses',
      'alsoVisibleTo',
      'skills',
      'writes',
      'conflicts',
      'reloadRequired',
      'warnings',
      'expiresAt',
    ],
    ['previewId', 'source', 'projectRoot', 'resolution'],
    path
  )
  stringValue(item.planId, `${path}.planId`, 1, 128)
  oneOf(item.action, SKILL_PLAN_ACTIONS, `${path}.action`)
  if (item.previewId !== undefined) stringValue(item.previewId, `${path}.previewId`, 1, 128)
  if (item.source !== undefined) {
    const source = record(item.source, `${path}.source`)
    exactKeys(source, ['input', 'type'], ['commit'], `${path}.source`)
    stringValue(source.input, `${path}.source.input`, 1, 512)
    oneOf(source.type, SKILL_SOURCE_TYPES, `${path}.source.type`)
    if (source.commit !== undefined) stringValue(source.commit, `${path}.source.commit`, 40, 64)
  }
  oneOf(item.scope, SKILL_SCOPES, `${path}.scope`)
  if (item.projectRoot !== undefined)
    stringValue(item.projectRoot, `${path}.projectRoot`, 1, PATH_MAX)
  harnessList(item.harnesses, `${path}.harnesses`)
  harnessList(item.alsoVisibleTo, `${path}.alsoVisibleTo`)
  harnessList(item.reloadRequired, `${path}.reloadRequired`)
  if (!Array.isArray(item.skills) || item.skills.length > 64)
    fail(`${path}.skills`, 'expected at most 64 skills')
  item.skills.forEach((entry, index) => {
    const at = `${path}.skills[${index}]`
    const skill = record(entry, at)
    exactKeys(
      skill,
      ['name', 'targetPath', 'hasScripts'],
      ['digest', 'currentDigest', 'license'],
      at
    )
    stringValue(skill.name, `${at}.name`, 1, 128)
    stringValue(skill.targetPath, `${at}.targetPath`, 1, PATH_MAX)
    if (skill.digest !== undefined) digestValue(skill.digest, `${at}.digest`)
    if (skill.currentDigest !== undefined) digestValue(skill.currentDigest, `${at}.currentDigest`)
    if (typeof skill.hasScripts !== 'boolean') fail(`${at}.hasScripts`, 'expected boolean')
    if (skill.license !== undefined) decodeLicense(skill.license, `${at}.license`)
  })
  if (!Array.isArray(item.writes) || item.writes.length > 4096)
    fail(`${path}.writes`, 'expected at most 4096 writes')
  item.writes.forEach((entry, index) => {
    const at = `${path}.writes[${index}]`
    const write = record(entry, at)
    exactKeys(write, ['path', 'kind'], ['skill', 'target'], at)
    stringValue(write.path, `${at}.path`, 1, PATH_MAX)
    oneOf(write.kind, ['create', 'replace', 'link', 'delete'], `${at}.kind`)
    if (write.skill !== undefined) stringValue(write.skill, `${at}.skill`, 1, 128)
    if (write.target !== undefined) stringValue(write.target, `${at}.target`, 1, PATH_MAX)
  })
  if (!Array.isArray(item.conflicts) || item.conflicts.length > 256)
    fail(`${path}.conflicts`, 'expected at most 256 conflicts')
  item.conflicts.forEach((entry, index) => {
    const at = `${path}.conflicts[${index}]`
    const conflict = record(entry, at)
    exactKeys(conflict, ['path', 'kind', 'reason', 'choices'], ['entryId'], at)
    stringValue(conflict.path, `${at}.path`, 1, PATH_MAX)
    oneOf(conflict.kind, SKILL_CONFLICT_KINDS, `${at}.kind`)
    stringValue(conflict.reason, `${at}.reason`, 1, 512)
    if (!Array.isArray(conflict.choices) || conflict.choices.length > 3)
      fail(`${at}.choices`, 'expected at most 3 choices')
    conflict.choices.forEach((choice, n) =>
      oneOf(choice, SKILL_CONFLICT_CHOICES, `${at}.choices[${n}]`)
    )
    if (conflict.entryId !== undefined) digestValue(conflict.entryId, `${at}.entryId`)
  })
  if (item.resolution !== undefined)
    oneOf(item.resolution, SKILL_CONFLICT_CHOICES, `${path}.resolution`)
  stringArray(item.warnings, `${path}.warnings`, 256, 512)
  stringValue(item.expiresAt, `${path}.expiresAt`, 1, 64)
  return value as SkillPlan
}

export function decodeSkillReceipt(value: unknown, path = 'reply.value'): SkillReceipt {
  const item = record(value, path)
  exactKeys(
    item,
    ['status', 'written', 'removed', 'lockWritten', 'manifestWritten', 'failures'],
    [],
    path
  )
  oneOf(item.status, ['applied', 'partial', 'rolled-back', 'failed'], `${path}.status`)
  stringArray(item.written, `${path}.written`, 4096, PATH_MAX)
  stringArray(item.removed, `${path}.removed`, 4096, PATH_MAX)
  if (typeof item.lockWritten !== 'boolean') fail(`${path}.lockWritten`, 'expected boolean')
  if (typeof item.manifestWritten !== 'boolean') fail(`${path}.manifestWritten`, 'expected boolean')
  if (!Array.isArray(item.failures) || item.failures.length > 256)
    fail(`${path}.failures`, 'expected at most 256 failures')
  item.failures.forEach((entry, index) => {
    const at = `${path}.failures[${index}]`
    const failure = record(entry, at)
    exactKeys(failure, ['path', 'code', 'message'], [], at)
    stringValue(failure.path, `${at}.path`, 1, PATH_MAX)
    oneOf(failure.code, SKILL_ERROR_CODES, `${at}.code`)
    stringValue(failure.message, `${at}.message`, 1, 512)
  })
  return value as SkillReceipt
}

export function decodeSkillCancelResult(value: unknown, path = 'reply.value'): SkillCancelResult {
  const item = record(value, path)
  exactKeys(item, ['operationId', 'cancelled'], [], path)
  stringValue(item.operationId, `${path}.operationId`, 1, 128)
  if (typeof item.cancelled !== 'boolean') fail(`${path}.cancelled`, 'expected boolean')
  return value as SkillCancelResult
}
