/*
 * Agent view › Results (adea#447): what the shown agent's Tasks and conversation produced, built
 * only from records the workspace already keeps. A Task's artifact references and the
 * workspace's artifacts (each tied to its Task or agent) are the whole source: nothing here is
 * stored, and nothing is listed that the viewer's own reads did not return.
 *
 * Each result shows once, however many references name it: an artifact by its id (the newest
 * version wins), a link by its normalized address, and a link that is an artifact's own address
 * is that artifact.
 *
 * Octy's lead publishes what it finished (`publish_result`): the machine that runs it records an
 * artifact whose provenance names the conversation (`octy_result`, its `conversationRef`), and it
 * shows here for that conversation.
 */
import { foldSearchText } from '@adea-ai/ui/lib/text'
import type { ArtifactSummary, TaskSummary } from '@adea-ai/types'

/** The agent whose results Agent view shows. */
export type ResultsAgent = Readonly<{ id: string; name: string }>

/** The kind chips: every result falls in exactly one. */
export const RESULT_GROUPS = ['documents', 'code', 'designs', 'data', 'other'] as const
export type ResultGroup = (typeof RESULT_GROUPS)[number]

export const RESULT_GROUP_LABELS: Readonly<Record<ResultGroup, string>> = {
  documents: 'Documents',
  code: 'Code',
  designs: 'Designs',
  data: 'Data',
  other: 'Other',
}

export type ResultIcon = 'file' | 'code' | 'image' | 'table' | 'slides' | 'pr' | 'archive' | 'link'

export type ResultKind = Readonly<{ label: string; group: ResultGroup; icon: ResultIcon }>

const KIND = {
  document: { label: 'Document', group: 'documents', icon: 'file' },
  slides: { label: 'Slides', group: 'documents', icon: 'slides' },
  code: { label: 'Code', group: 'code', icon: 'code' },
  mergeRequest: { label: 'Merge request', group: 'code', icon: 'pr' },
  image: { label: 'Image', group: 'designs', icon: 'image' },
  design: { label: 'Design', group: 'designs', icon: 'image' },
  spreadsheet: { label: 'Spreadsheet', group: 'data', icon: 'table' },
  data: { label: 'Data', group: 'data', icon: 'table' },
  archive: { label: 'Archive', group: 'other', icon: 'archive' },
  link: { label: 'Link', group: 'other', icon: 'link' },
  file: { label: 'File', group: 'other', icon: 'file' },
} as const satisfies Record<string, ResultKind>

/** Where a result came from; a jump goes there. */
export type ResultSource =
  | Readonly<{ kind: 'task'; taskId: string; title: string }>
  | Readonly<{ kind: 'conversation'; channelId: string; title: string }>

export type AgentResult = Readonly<{
  /** Unique across the list: `artifact:<id>` or `link:<address>`. */
  key: string
  title: string
  kind: ResultKind
  source: ResultSource
  projectId?: string
  /** When it was produced. */
  at: string
  /** An https address that opens it, when it has one. */
  href?: string
  /** Present when the address is the file itself: the name it downloads as. */
  download?: string
}>

const EXTENSIONS: ReadonlyArray<readonly [RegExp, ResultKind]> = [
  [/\.(?:pdf|docx?|odt|rtf|md|markdown|txt|html?)$/i, KIND.document],
  [/\.(?:pptx?|key|odp)$/i, KIND.slides],
  [/\.(?:csv|tsv|xlsx?|ods|parquet)$/i, KIND.spreadsheet],
  [/\.(?:json|ndjson|jsonl|ya?ml|sqlite|db)$/i, KIND.data],
  [/\.(?:png|jpe?g|gif|webp|svg|fig|sketch|avif|heic)$/i, KIND.image],
  [/\.(?:zip|tar|gz|tgz|7z|rar)$/i, KIND.archive],
  [
    /\.(?:[cm]?[jt]sx?|py|rb|go|rs|java|kt|swift|c|cc|cpp|h|hpp|cs|php|sh|bash|zsh|sql|css|scss|diff|patch|toml|xml)$/i,
    KIND.code,
  ],
]

/** Parsed time of a result, reused by sorting, grouping and row ages for that result object. */
const resultStamps = new WeakMap<AgentResult, number>()

/** Folded search fields, reused across filter keystrokes for an unchanged result object. */
type SearchFields = [string | undefined, string | undefined, string | undefined]
const searchFields = new WeakMap<AgentResult, SearchFields>()

/** An artifact's kind, from its media type and then its file name. */
function extensionKind(filename: string): ResultKind | undefined {
  for (const [pattern, kind] of EXTENSIONS) if (pattern.test(filename)) return kind
  return undefined
}

function artifactKindOf(mediaType: string, filename: string): ResultKind {
  const semicolon = mediaType.indexOf(';')
  const media = (semicolon === -1 ? mediaType : mediaType.slice(0, semicolon)).trim().toLowerCase()
  if (media.startsWith('image/')) return KIND.image
  if (/presentation|powerpoint|keynote/.test(media)) return KIND.slides
  if (/spreadsheet|ms-excel|text\/(?:csv|tab-separated-values)/.test(media)) return KIND.spreadsheet
  if (/(?:zip|x-tar|gzip|x-7z-compressed|x-rar-compressed)$/.test(media)) return KIND.archive
  if (/(?:diff|patch|javascript|typescript|x-sh|x-python|x-[a-z+]*src|x-c\+?\+?)$/.test(media))
    return KIND.code
  if (/(?:json|x-ndjson|yaml)$/.test(media)) return KIND.data
  if (/pdf$|msword|wordprocessing|opendocument\.text|text\/(?:plain|markdown|html)/.test(media)) {
    // A plain-text code file still reads as code by its name.
    const named = extensionKind(filename)
    return named?.group === 'code' ? named : KIND.document
  }
  return extensionKind(filename) ?? KIND.file
}

export function artifactKind(
  artifact: Readonly<Pick<ArtifactSummary, 'mediaType' | 'filename'>>
): ResultKind {
  return artifactKindOf(artifact.mediaType, artifact.filename)
}

function parseHttps(value: string | undefined): URL | undefined {
  if (!value) return undefined
  const trimmed = value.trim()
  // A URL needs a scheme; skipping the parse avoids throwing on ids and store paths.
  if (!trimmed.includes(':')) return undefined
  try {
    const url = new URL(trimmed)
    return url.protocol !== 'https:' || url.username || url.password ? undefined : url
  } catch {
    return undefined
  }
}

function httpsAddressOf(url: URL): string {
  let text = url.toString()
  const hash = url.hash
  if (!/^#!?\//.test(hash)) {
    // Same as `url.hash = ''; url.toString()`, without a second URL parse in the common case.
    if (hash && text.endsWith(hash)) text = text.slice(0, -hash.length)
    else if (!hash && text.endsWith('#')) text = text.slice(0, -1)
    else if (hash) {
      const clean = new URL(url.href)
      clean.hash = ''
      text = clean.toString()
    }
  }
  return text.endsWith('/') && url.pathname !== '/' ? text.slice(0, -1) : text
}

/**
 * An https address, normalized so the same link compares equal; undefined for anything else. A
 * place within the page (`#section`, a sheet's `#gid=1`) is the same link; a route (`#/a`) is not.
 */
export function httpsAddress(value: string | undefined): string | undefined {
  const url = parseHttps(value)
  return url ? httpsAddressOf(url) : undefined
}

function linkResultOfUrl(url: URL): Readonly<{ title: string; kind: ResultKind }> {
  const parts: string[] = []
  for (const part of url.pathname.split('/')) if (part) parts.push(safeDecode(part))
  const host = url.hostname.replace(/^www\./, '')
  const mergeRequest = /\/-\/merge_requests\/(\d+)/.exec(url.pathname)
  if (mergeRequest) {
    const project = parts[parts.indexOf('-') - 1] ?? host
    return { title: `${project} !${mergeRequest[1]}`, kind: KIND.mergeRequest }
  }
  const pull = /^\/[^/]+\/([^/]+)\/pull\/(\d+)/.exec(url.pathname)
  if (pull) return { title: `${safeDecode(pull[1] ?? '')} #${pull[2]}`, kind: KIND.mergeRequest }
  if (host === 'docs.google.com') {
    const kind =
      parts[0] === 'spreadsheets'
        ? KIND.spreadsheet
        : parts[0] === 'presentation'
          ? KIND.slides
          : KIND.document
    return { title: `${kind.label} on Google`, kind }
  }
  if (host === 'figma.com' || host.endsWith('.figma.com')) {
    const name = parts[2] ? parts[2].replaceAll('-', ' ') : 'Figma file'
    return { title: name, kind: KIND.design }
  }
  const last = parts.at(-1)
  const named = last ? extensionKind(last) : undefined
  return { title: last ? `${host}/${last}` : host, kind: named ?? KIND.link }
}

/** A link's title and kind from its address alone: Adea never fetches it to find out. */
export function linkResult(address: string): Readonly<{ title: string; kind: ResultKind }> {
  return linkResultOfUrl(new URL(address))
}

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value)
  } catch {
    return value
  }
}

/** The scope a list belongs to: a switch of workspace, agent or conversation starts over. */
export function resultsScopeKey(
  workspaceId: string | undefined,
  agent: ResultsAgent | undefined,
  channelId: string | null | undefined
): string | undefined {
  return workspaceId && agent ? `${workspaceId}:${agent.id}:${channelId ?? ''}` : undefined
}

/** Whether a Task is the shown agent's: assigned to it, or started from its conversation. */
export function isAgentTask(
  task: Readonly<Pick<TaskSummary, 'agentId' | 'conversation'>>,
  agent: ResultsAgent,
  channelId: string | null | undefined
): boolean {
  return (
    task.agentId === agent.id ||
    (Boolean(channelId) && task.conversation.channelId === (channelId ?? undefined))
  )
}

const newer = (a: string, b: string) => (Date.parse(a) || 0) > (Date.parse(b) || 0)

type OctyResult = Readonly<{
  conversationRef?: string
  url?: string
  name?: string
  urlObject?: URL
}>

function octyResultDetails(
  artifact: Readonly<Pick<ArtifactSummary, 'provenance'>>
): OctyResult | undefined {
  const provenance = artifact.provenance
  if (provenance?.['kind'] !== 'octy_result') return undefined
  const text = (key: string) =>
    typeof provenance[key] === 'string' ? (provenance[key] as string) : undefined
  const conversationRef = text('conversationRef')
  const urlObject = parseHttps(text('url'))
  const url = urlObject?.toString()
  const name = text('name')
  return {
    ...(conversationRef ? { conversationRef } : {}),
    ...(url ? { url, urlObject } : {}),
    ...(name ? { name } : {}),
  }
}

/** What an artifact Octy published says of itself, when it is one (adea#447). */
export function octyResultOf(
  artifact: Readonly<Pick<ArtifactSummary, 'provenance'>>
): Readonly<{ conversationRef?: string; url?: string; name?: string }> | undefined {
  const details = octyResultDetails(artifact)
  if (!details) return undefined
  return {
    ...(details.conversationRef ? { conversationRef: details.conversationRef } : {}),
    ...(details.url ? { url: details.url } : {}),
    ...(details.name ? { name: details.name } : {}),
  }
}

/**
 * The shown agent's results, newest first, each once.
 *
 * Only records from `workspaceId` count, and only those the viewer's reads returned: an artifact
 * tied to a Task the viewer cannot read (not in `tasks`) is left out, as is one deleted, not yet
 * available, or another agent's. A person's own upload is not a result unless a Task lists it.
 */
export function buildAgentResults(
  input: Readonly<{
    workspaceId: string
    agent: ResultsAgent
    /** The conversation Agent view shows: results with no Task point here. */
    channelId: string | null | undefined
    /** That conversation's reference (`externalAgentConversationRef`): what Octy published in it. */
    conversationRef?: string | undefined
    artifacts: readonly ArtifactSummary[]
    tasks: readonly TaskSummary[]
  }>
): readonly AgentResult[] {
  const { workspaceId, agent, channelId } = input
  const tasks = new Map<string, TaskSummary>()
  for (const task of input.tasks) if (task.workspaceId === workspaceId) tasks.set(task.id, task)

  const taskStamps = new Map<TaskSummary, number>()
  const taskStamp = (task: TaskSummary): number => {
    const cached = taskStamps.get(task)
    if (cached !== undefined) return cached
    const stamp = Date.parse(task.updatedAt)
    taskStamps.set(task, stamp)
    return stamp
  }

  // A Task's own references: an artifact id, its source reference, or a link.
  const listedBy = new Map<string, Readonly<{ task: TaskSummary; stamp: number }>>()
  for (const task of tasks.values()) {
    if (!isAgentTask(task, agent, channelId)) continue
    let stamp: number | undefined
    for (const ref of task.artifactRefs) {
      const key = ref.trim()
      if (!key) continue
      if (stamp === undefined) stamp = taskStamp(task)
      const shown = listedBy.get(key)
      if (!shown || (stamp || 0) > (shown.stamp || 0)) listedBy.set(key, { task, stamp })
    }
  }

  // Every version of an artifact is the same result: the newest is shown.
  const artifacts = new Map<string, ArtifactSummary>()
  for (const artifact of input.artifacts) {
    if (artifact.workspaceId !== workspaceId) continue
    const shown = artifacts.get(artifact.id)
    if (
      !shown ||
      artifact.version > shown.version ||
      (artifact.version === shown.version && newer(artifact.updatedAt, shown.updatedAt))
    )
      artifacts.set(artifact.id, artifact)
  }

  const results = new Map<string, AgentResult>()
  const claimedLinks = new Set<string>()
  for (const artifact of artifacts.values()) {
    if (artifact.deletionState !== 'active' || artifact.availability !== 'available') continue
    const linked = artifact.taskId === undefined ? undefined : tasks.get(artifact.taskId)
    // Tied to a Task this viewer cannot read: hidden with it.
    if (artifact.taskId !== undefined && !linked) continue
    const sourceArtifactRef = artifact.sourceArtifactRef.trim()
    const listingEntry = listedBy.get(artifact.id) ?? listedBy.get(sourceArtifactRef)
    const listing = listingEntry?.task
    const principal = artifact.sourcePrincipal
    const principalIsAgent = principal.kind === 'agent'
    const principalAgentId = principalIsAgent ? principal.agentId : undefined
    const artifactAgentId = artifact.agentId
    const byAgent =
      artifactAgentId === agent.id || (principalIsAgent && principalAgentId === agent.id)
    const byOtherAgent =
      (artifactAgentId !== undefined && artifactAgentId !== agent.id) ||
      (principalIsAgent && principalAgentId !== agent.id)
    const fromAgentTask =
      linked !== undefined &&
      isAgentTask(linked, agent, channelId) &&
      principal.kind !== 'user' &&
      !byOtherAgent
    const octy = octyResultDetails(artifact)
    const fromConversation =
      octy !== undefined &&
      input.conversationRef !== undefined &&
      octy.conversationRef === input.conversationRef
    if (!listing && !byAgent && !fromAgentTask && !fromConversation) continue
    const task = listing ?? linked
    let source: ResultSource
    if (task) source = { kind: 'task', taskId: task.id, title: task.title }
    else if (channelId) source = { kind: 'conversation', channelId, title: agent.name }
    else continue
    // A published link opens itself; a file on a machine has no address here.
    const hrefUrl = octy ? octy.urlObject : parseHttps(artifact.location.reference)
    const href = hrefUrl?.toString()
    const address = hrefUrl ? httpsAddressOf(hrefUrl) : undefined
    if (address) claimedLinks.add(address)
    const createdAt = artifact.createdAt
    const resultKey = `artifact:${artifact.id}`
    const result: AgentResult = {
      key: resultKey,
      title: artifact.filename,
      kind: octy?.urlObject
        ? linkResultOfUrl(octy.urlObject).kind
        : artifactKindOf(artifact.mediaType, octy?.name ?? artifact.filename),
      source,
      ...(task?.projectId ? { projectId: task.projectId } : {}),
      at: createdAt,
      ...(href ? (octy ? { href } : { href, download: artifact.filename }) : {}),
    }
    resultStamps.set(result, Date.parse(createdAt))
    results.set(resultKey, result)
  }

  // Links a Task lists, once each, from the newest Task that lists them.
  const links = new Map<string, Readonly<{ task: TaskSummary; stamp: number; url: URL }>>()
  for (const [ref, entry] of listedBy) {
    const url = parseHttps(ref)
    if (!url) continue
    const address = httpsAddressOf(url)
    if (!address || claimedLinks.has(address)) continue
    const shown = links.get(address)
    if (!shown || (entry.stamp || 0) > (shown.stamp || 0))
      links.set(address, { task: entry.task, stamp: entry.stamp, url })
  }
  for (const [address, { task, stamp, url }] of links) {
    const { title, kind } = linkResultOfUrl(url)
    const resultKey = `link:${address}`
    const result: AgentResult = {
      key: resultKey,
      title,
      kind,
      source: { kind: 'task', taskId: task.id, title: task.title },
      ...(task.projectId ? { projectId: task.projectId } : {}),
      at: task.updatedAt,
      href: url.toString(),
    }
    resultStamps.set(result, stamp)
    results.set(resultKey, result)
  }

  return [...results.values()].toSorted(
    (a, b) => (resultStamps.get(b) || 0) - (resultStamps.get(a) || 0) || a.key.localeCompare(b.key)
  )
}

/** The agent a single Task's results are read as, whoever did it. */
const TASK_AGENT: ResultsAgent = { id: 'task', name: '' }

/** One Task's results: what it lists, and what was made for it, newest first, each once. */
export function buildTaskResults(
  task: TaskSummary,
  artifacts: readonly ArtifactSummary[]
): readonly AgentResult[] {
  const refs = new Set(task.artifactRefs)
  for (const artifact of artifacts) {
    if (artifact.taskId === task.id && artifact.sourcePrincipal.kind !== 'user')
      refs.add(artifact.id)
  }
  return buildAgentResults({
    workspaceId: task.workspaceId,
    agent: TASK_AGENT,
    channelId: undefined,
    artifacts,
    tasks: [
      {
        ...task,
        agentId: TASK_AGENT.id,
        artifactRefs: [...refs],
      },
    ],
  })
}

const ARTIFACT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/**
 * Artifact ids the agent's Tasks list that the loaded pages did not return, so they can be read
 * by id (the server still decides whether the viewer may see each).
 */
export function unresolvedArtifactRefs(
  input: Readonly<{
    workspaceId: string
    agent: ResultsAgent
    channelId: string | null | undefined
    artifacts: readonly ArtifactSummary[]
    tasks: readonly TaskSummary[]
    limit: number
  }>
): readonly string[] {
  const known = new Set<string>()
  for (const artifact of input.artifacts) known.add(artifact.id)
  const wanted = new Set<string>()
  const stop = Number.isFinite(input.limit) && input.limit > 0 ? Math.trunc(input.limit) : 0
  for (const task of input.tasks) {
    if (task.workspaceId !== input.workspaceId) continue
    if (!isAgentTask(task, input.agent, input.channelId)) continue
    for (const ref of task.artifactRefs) {
      const id = ref.trim().toLowerCase()
      if (id.length !== 36 || known.has(id) || wanted.has(id) || !ARTIFACT_ID.test(id)) continue
      wanted.add(id)
      if (stop > 0 && wanted.size >= stop) return [...wanted]
    }
  }
  return [...wanted].slice(0, input.limit)
}

/**
 * The rows of the newest page as last read that `page`, a fresh read of it, no longer reaches: newer
 * artifacts pushed them past its end. Older pages read before start after them, so without these
 * they would be in neither. A row missing from within the page was deleted and is not one of them.
 */
export function rowsPastPage(
  last: readonly ArtifactSummary[],
  page: readonly ArtifactSummary[]
): readonly ArtifactSummary[] {
  const end = page.at(-1)
  if (!end) return []
  return last.filter(
    ({ createdAt, id }) => createdAt < end.createdAt || (createdAt === end.createdAt && id < end.id)
  )
}

/** Artifact ids a Task lists that `artifacts` does not hold, to read by id. */
export const unlistedTaskArtifacts = (task: TaskSummary, artifacts: readonly ArtifactSummary[]) =>
  unresolvedArtifactRefs({
    workspaceId: task.workspaceId,
    agent: TASK_AGENT,
    channelId: undefined,
    artifacts,
    tasks: [{ ...task, agentId: TASK_AGENT.id }],
    limit: 50,
  })

export type ResultsFilter = Readonly<{
  query: string
  group: ResultGroup | 'all'
  projectId: string | 'all'
}>

function foldedSearchField(result: AgentResult, index: 0 | 1 | 2): string {
  let fields = searchFields.get(result)
  if (!fields) {
    fields = [undefined, undefined, undefined]
    searchFields.set(result, fields)
  }
  let value = fields[index]
  if (value === undefined) {
    value = foldSearchText(
      index === 0 ? result.title : index === 1 ? result.source.title : result.kind.label
    )
    fields[index] = value
  }
  return value
}

/** The results that match the search words, kind chip and project. */
export function filterResults(
  results: readonly AgentResult[],
  filter: ResultsFilter
): readonly AgentResult[] {
  const rawQuery = filter.query.trim()
  const words = rawQuery ? rawQuery.split(/\s+/).filter(Boolean) : undefined
  const terms = words?.map(foldSearchText).filter((term) => term !== '')
  const group = filter.group
  const projectId = filter.projectId
  if (group === 'all' && projectId === 'all' && (!terms || terms.length === 0)) return results
  const selected: AgentResult[] = []
  for (const result of results) {
    if (group !== 'all' && result.kind.group !== group) continue
    if (projectId !== 'all' && result.projectId !== projectId) continue
    let matched = true
    if (terms) {
      for (const term of terms) {
        if (
          !foldedSearchField(result, 0).includes(term) &&
          !foldedSearchField(result, 1).includes(term) &&
          !foldedSearchField(result, 2).includes(term)
        ) {
          matched = false
          break
        }
      }
    }
    if (matched) selected.push(result)
  }
  return selected
}

const WEEK_MS = 7 * 24 * 60 * 60 * 1000

function resultStamp(result: AgentResult): number {
  const cached = resultStamps.get(result)
  if (cached !== undefined) return cached
  const stamp = Date.parse(result.at)
  resultStamps.set(result, stamp)
  return stamp
}

/** This week (the last seven days) and Earlier. */
export function groupResultsByWeek(
  results: readonly AgentResult[],
  now: Date = new Date()
): Readonly<{ thisWeek: readonly AgentResult[]; earlier: readonly AgentResult[] }> {
  const thisWeek: AgentResult[] = []
  const earlier: AgentResult[] = []
  const nowMs = now.getTime()
  for (const result of results) {
    ;(nowMs - (resultStamp(result) || 0) < WEEK_MS ? thisWeek : earlier).push(result)
  }
  return { thisWeek, earlier }
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

function formatAge(stamp: number, now: Date): string {
  const elapsed = now.getTime() - stamp
  if (!Number.isFinite(elapsed)) return ''
  const minutes = Math.floor(elapsed / 60_000)
  if (minutes < 1) return 'now'
  if (minutes < 60) return `${minutes}m`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours}h`
  if (elapsed < WEEK_MS) return `${Math.floor(hours / 24)}d`
  const at = new Date(stamp)
  const year = at.getFullYear()
  if (year <= 0) {
    return at.toLocaleDateString('en-US', {
      month: 'short',
      day: 'numeric',
      ...(year === now.getFullYear() ? {} : { year: 'numeric' }),
    })
  }
  const month = MONTHS[at.getMonth()]
  const day = at.getDate()
  return year === now.getFullYear() ? `${month} ${day}` : `${month} ${day}, ${year}`
}

/** `now`, `5m`, `3h`, `2d` within the week, then `Dec 11` (with the year when it differs). */
export function resultAge(iso: string, now: Date = new Date()): string {
  return formatAge(Date.parse(iso), now)
}

/** The age of a built result, reusing its parsed timestamp. */
export function resultAgeOf(result: AgentResult, now: Date = new Date()): string {
  return formatAge(resultStamp(result), now)
}

const GROUP_BIT: Readonly<Record<ResultGroup, number>> = {
  documents: 1,
  code: 2,
  designs: 4,
  data: 8,
  other: 16,
}
const ALL_GROUP_BITS = 31

/** The groups that have results, in chip order. */
export function presentGroups(results: readonly AgentResult[]): readonly ResultGroup[] {
  let bits = 0
  for (const result of results) {
    bits |= GROUP_BIT[result.kind.group]
    if (bits === ALL_GROUP_BITS) break
  }
  const present: ResultGroup[] = []
  for (const group of RESULT_GROUPS) if (bits & GROUP_BIT[group]) present.push(group)
  return present
}

function sameResultSource(a: ResultSource, b: ResultSource): boolean {
  if (a === b) return true
  if (a.kind !== b.kind) return false
  if (a.kind === 'task') return b.kind === 'task' && a.taskId === b.taskId && a.title === b.title
  return b.kind === 'conversation' && a.channelId === b.channelId && a.title === b.title
}

function sameResult(a: AgentResult, b: AgentResult): boolean {
  if (a === b) return true
  return (
    a.key === b.key &&
    a.title === b.title &&
    a.at === b.at &&
    a.projectId === b.projectId &&
    a.href === b.href &&
    a.download === b.download &&
    a.kind.label === b.kind.label &&
    a.kind.group === b.kind.group &&
    a.kind.icon === b.kind.icon &&
    sameResultSource(a.source, b.source)
  )
}

/**
 * Keeps the result objects (and array) a previous projection already holds when a fresh build
 * produces the same entry. A keyed list then updates only the rows that actually changed.
 */
export function reconcileAgentResults(
  previous: readonly AgentResult[] | undefined,
  next: readonly AgentResult[]
): readonly AgentResult[] {
  if (!previous) return next
  if (previous.length === 0) return next.length === 0 ? previous : next
  if (next.length === 0) return next
  if (previous.length === next.length) {
    let sameKeys = true
    for (let index = 0; index < next.length; index += 1) {
      if (previous[index]!.key !== next[index]!.key) {
        sameKeys = false
        break
      }
    }
    if (sameKeys) {
      let changed = false
      const out: AgentResult[] = []
      for (let index = 0; index < next.length; index += 1) {
        const old = previous[index]!
        const item = next[index]!
        if (sameResult(old, item)) out[index] = old
        else {
          out[index] = item
          changed = true
        }
      }
      return changed ? out : previous
    }
  }
  const byKey = new Map<string, AgentResult>()
  for (const old of previous) byKey.set(old.key, old)
  const out: AgentResult[] = []
  let unchanged = next.length === previous.length
  for (let index = 0; index < next.length; index += 1) {
    const item = next[index]!
    const old = byKey.get(item.key)
    const kept = old && sameResult(old, item) ? old : item
    out[index] = kept
    if (kept !== previous[index]) unchanged = false
  }
  return unchanged ? previous : out
}
