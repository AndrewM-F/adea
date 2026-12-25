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
import { matchesSearch } from '@adea-ai/ui/lib/text'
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

/** An artifact's kind, from its media type and then its file name. */
export function artifactKind(
  artifact: Readonly<Pick<ArtifactSummary, 'mediaType' | 'filename'>>
): ResultKind {
  const media = artifact.mediaType.toLowerCase().split(';')[0]?.trim() ?? ''
  if (media.startsWith('image/')) return KIND.image
  if (/presentation|powerpoint|keynote/.test(media)) return KIND.slides
  if (/spreadsheet|ms-excel|text\/(?:csv|tab-separated-values)/.test(media)) return KIND.spreadsheet
  if (/(?:zip|x-tar|gzip|x-7z-compressed|x-rar-compressed)$/.test(media)) return KIND.archive
  if (/(?:diff|patch|javascript|typescript|x-sh|x-python|x-[a-z+]*src|x-c\+?\+?)$/.test(media))
    return KIND.code
  if (/(?:json|x-ndjson|yaml)$/.test(media)) return KIND.data
  if (/pdf$|msword|wordprocessing|opendocument\.text|text\/(?:plain|markdown|html)/.test(media)) {
    // A plain-text code file still reads as code by its name.
    const named = EXTENSIONS.find(([pattern]) => pattern.test(artifact.filename))?.[1]
    return named?.group === 'code' ? named : KIND.document
  }
  return EXTENSIONS.find(([pattern]) => pattern.test(artifact.filename))?.[1] ?? KIND.file
}

function httpsUrl(value: string | undefined): URL | undefined {
  if (!value) return undefined
  try {
    const url = new URL(value.trim())
    return url.protocol !== 'https:' || url.username || url.password ? undefined : url
  } catch {
    return undefined
  }
}

/** An https address as given, to open; undefined for anything else. */
function httpsHref(value: string | undefined): string | undefined {
  return httpsUrl(value)?.toString()
}

/**
 * An https address, normalized so the same link compares equal; undefined for anything else. A
 * place within the page (`#section`, a sheet's `#gid=1`) is the same link; a route (`#/a`) is not.
 */
export function httpsAddress(value: string | undefined): string | undefined {
  const url = httpsUrl(value)
  if (!url) return undefined
  if (!/^#!?\//.test(url.hash)) url.hash = ''
  const text = url.toString()
  return text.endsWith('/') && url.pathname !== '/' ? text.slice(0, -1) : text
}

/** A link's title and kind from its address alone: Adea never fetches it to find out. */
export function linkResult(address: string): Readonly<{ title: string; kind: ResultKind }> {
  const url = new URL(address)
  const parts = url.pathname.split('/').filter(Boolean).map(safeDecode)
  const host = url.hostname.replace(/^www\./, '')
  const mergeRequest = url.pathname.match(/\/-\/merge_requests\/(\d+)/)
  if (mergeRequest) {
    const project = parts[parts.indexOf('-') - 1] ?? host
    return { title: `${project} !${mergeRequest[1]}`, kind: KIND.mergeRequest }
  }
  const pull = url.pathname.match(/^\/[^/]+\/([^/]+)\/pull\/(\d+)/)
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
  const named = last
    ? EXTENSIONS.find(([pattern]) => pattern.test(last))?.[1]
    : (undefined as ResultKind | undefined)
  return { title: last ? `${host}/${last}` : host, kind: named ?? KIND.link }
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

/** What an artifact Octy published says of itself, when it is one (adea#447). */
export function octyResultOf(
  artifact: Readonly<Pick<ArtifactSummary, 'provenance'>>
): Readonly<{ conversationRef?: string; url?: string; name?: string }> | undefined {
  const provenance = artifact.provenance
  if (provenance?.['kind'] !== 'octy_result') return undefined
  const text = (key: string) =>
    typeof provenance[key] === 'string' ? (provenance[key] as string) : undefined
  const conversationRef = text('conversationRef')
  const url = httpsHref(text('url'))
  const name = text('name')
  return {
    ...(conversationRef ? { conversationRef } : {}),
    ...(url ? { url } : {}),
    ...(name ? { name } : {}),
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
  const agentTasks = [...tasks.values()].filter((task) => isAgentTask(task, agent, channelId))

  // A Task's own references: an artifact id, its source reference, or a link.
  const listedBy = new Map<string, TaskSummary>()
  for (const task of agentTasks)
    for (const ref of task.artifactRefs) {
      const key = ref.trim()
      const shown = listedBy.get(key)
      if (key && (!shown || newer(task.updatedAt, shown.updatedAt))) listedBy.set(key, task)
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
    const listing = listedBy.get(artifact.id) ?? listedBy.get(artifact.sourceArtifactRef.trim())
    const byAgent =
      artifact.agentId === agent.id ||
      (artifact.sourcePrincipal.kind === 'agent' && artifact.sourcePrincipal.agentId === agent.id)
    const byOtherAgent =
      (artifact.agentId !== undefined && artifact.agentId !== agent.id) ||
      (artifact.sourcePrincipal.kind === 'agent' && artifact.sourcePrincipal.agentId !== agent.id)
    const fromAgentTask =
      linked !== undefined &&
      isAgentTask(linked, agent, channelId) &&
      artifact.sourcePrincipal.kind !== 'user' &&
      !byOtherAgent
    const octy = octyResultOf(artifact)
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
    const href = octy ? octy.url : httpsHref(artifact.location.reference)
    const address = httpsAddress(href)
    if (address) claimedLinks.add(address)
    results.set(`artifact:${artifact.id}`, {
      key: `artifact:${artifact.id}`,
      title: artifact.filename,
      kind: octy?.url
        ? linkResult(octy.url).kind
        : artifactKind(octy?.name ? { ...artifact, filename: octy.name } : artifact),
      source,
      ...(task?.projectId ? { projectId: task.projectId } : {}),
      at: artifact.createdAt,
      ...(href ? (octy ? { href } : { href, download: artifact.filename }) : {}),
    })
  }

  // Links a Task lists, once each, from the newest Task that lists them.
  const links = new Map<string, Readonly<{ task: TaskSummary; ref: string }>>()
  for (const [ref, task] of listedBy) {
    const address = httpsAddress(ref)
    if (!address || claimedLinks.has(address)) continue
    const shown = links.get(address)
    if (!shown || newer(task.updatedAt, shown.task.updatedAt)) links.set(address, { task, ref })
  }
  for (const [address, { task, ref }] of links) {
    const { title, kind } = linkResult(address)
    results.set(`link:${address}`, {
      key: `link:${address}`,
      title,
      kind,
      source: { kind: 'task', taskId: task.id, title: task.title },
      ...(task.projectId ? { projectId: task.projectId } : {}),
      at: task.updatedAt,
      href: httpsHref(ref) ?? address,
    })
  }

  return [...results.values()].toSorted(
    (a, b) => (Date.parse(b.at) || 0) - (Date.parse(a.at) || 0) || a.key.localeCompare(b.key)
  )
}

/** The agent a single Task's results are read as, whoever did it. */
const TASK_AGENT: ResultsAgent = { id: 'task', name: '' }

/** One Task's results: what it lists, and what was made for it, newest first, each once. */
export function buildTaskResults(
  task: TaskSummary,
  artifacts: readonly ArtifactSummary[]
): readonly AgentResult[] {
  const made = artifacts
    .filter(({ taskId, sourcePrincipal }) => taskId === task.id && sourcePrincipal.kind !== 'user')
    .map(({ id }) => id)
  return buildAgentResults({
    workspaceId: task.workspaceId,
    agent: TASK_AGENT,
    channelId: undefined,
    artifacts,
    tasks: [
      {
        ...task,
        agentId: TASK_AGENT.id,
        artifactRefs: [...new Set([...task.artifactRefs, ...made])],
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
  const known = new Set(input.artifacts.map((artifact) => artifact.id))
  const wanted = new Set<string>()
  for (const task of input.tasks) {
    if (task.workspaceId !== input.workspaceId) continue
    if (!isAgentTask(task, input.agent, input.channelId)) continue
    for (const ref of task.artifactRefs) {
      const id = ref.trim().toLowerCase()
      if (ARTIFACT_ID.test(id) && !known.has(id)) wanted.add(id)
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

/** The results that match the search words, kind chip and project. */
export function filterResults(
  results: readonly AgentResult[],
  filter: ResultsFilter
): readonly AgentResult[] {
  const words = filter.query.trim().split(/\s+/).filter(Boolean)
  return results.filter(
    (result) =>
      (filter.group === 'all' || result.kind.group === filter.group) &&
      (filter.projectId === 'all' || result.projectId === filter.projectId) &&
      words.every(
        (word) =>
          matchesSearch(result.title, word) ||
          matchesSearch(result.source.title, word) ||
          matchesSearch(result.kind.label, word)
      )
  )
}

const WEEK_MS = 7 * 24 * 60 * 60 * 1000

/** This week (the last seven days) and Earlier. */
export function groupResultsByWeek(
  results: readonly AgentResult[],
  now: Date = new Date()
): Readonly<{ thisWeek: readonly AgentResult[]; earlier: readonly AgentResult[] }> {
  const thisWeek: AgentResult[] = []
  const earlier: AgentResult[] = []
  for (const result of results)
    (now.getTime() - (Date.parse(result.at) || 0) < WEEK_MS ? thisWeek : earlier).push(result)
  return { thisWeek, earlier }
}

/** `now`, `5m`, `3h`, `2d` within the week, then `Dec 11` (with the year when it differs). */
export function resultAge(iso: string, now: Date = new Date()): string {
  const at = new Date(iso)
  const elapsed = now.getTime() - at.getTime()
  if (!Number.isFinite(elapsed)) return ''
  const minutes = Math.floor(elapsed / 60_000)
  if (minutes < 1) return 'now'
  if (minutes < 60) return `${minutes}m`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours}h`
  if (elapsed < WEEK_MS) return `${Math.floor(hours / 24)}d`
  return at.toLocaleDateString('en-US', {
    month: 'short',
    day: 'numeric',
    ...(at.getFullYear() === now.getFullYear() ? {} : { year: 'numeric' }),
  })
}

/** The groups that have results, in chip order. */
export function presentGroups(results: readonly AgentResult[]): readonly ResultGroup[] {
  const present = new Set(results.map((result) => result.kind.group))
  return RESULT_GROUPS.filter((group) => present.has(group))
}
