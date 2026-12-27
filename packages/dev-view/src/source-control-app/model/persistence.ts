/*
 * Per-viewer conveniences the source control app keeps in browser storage,
 * scoped to the runtime scope: the selected project, the details panel's
 * open state per tab, the remembered merge method, the diff layout, viewed
 * files, review drafts, and comments being typed. Review comments stay local until Submit review,
 * so a reload must not lose them. Every read decodes strictly and falls back
 * to the default; every write tolerates a full or unavailable store.
 */
import type { GitHubMergeMethod, Scope } from '@adea-ai/types/dev-runtime'

export type KeyValueStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>

export type PrTab = 'conversation' | 'commits' | 'checks' | 'files'

export type Selection =
  | Readonly<{ kind: 'project'; repoId: string; projectId: string }>
  | Readonly<{ kind: 'shortcut'; id: 'needs_you' | 'ready' }>

export type AppPreferences = Readonly<{
  selection?: Selection
  details: Readonly<Record<PrTab, boolean>>
  mergeMethod?: GitHubMergeMethod
  diffLayout: 'unified' | 'split'
  deleteBranch: boolean
  /**
   * Repositories collapsed below the sidebar's show-more line. Hiding is a
   * display preference, never an unlink: hidden repositories stay adopted
   * and registered, remain reachable from the collapsed group, and every
   * newly adopted repository is visible by default (auto-adopt lands above
   * the line). The bar is a display ordering only: rows keep their owner
   * grouping, and drag or controls both write this one set.
   */
  hiddenRepoIds: readonly string[]
  /**
   * Account repositories not cloned into Adea that the viewer moved above
   * their group's show-more line. Those repositories sit below it by default,
   * so this is the opposite set: ids are `remote:` keys.
   */
  shownRepoIds: readonly string[]
  /** Show repositories from open-membership organizations (EpicGames); hidden by default. */
  showOpenMembership: boolean
}>

export const defaultPreferences: AppPreferences = {
  details: { conversation: true, commits: false, checks: false, files: false },
  diffLayout: 'unified',
  deleteBranch: true,
  hiddenRepoIds: [],
  shownRepoIds: [],
  showOpenMembership: false,
}

export type PendingComment = Readonly<{
  id: string
  path: string
  line: number
  side: 'left' | 'right'
  startLine?: number
  body: string
}>

export type ReviewDraft = Readonly<{
  headSha: string
  body: string
  verdict: 'comment' | 'approve' | 'request_changes'
  comments: readonly PendingComment[]
}>

const PREFIX = 'adea:source-control:v1'

function scopeKey(scope: Scope): string {
  return `${scope.accountId}:${scope.workspaceId}:${scope.runtimeNodeId}`
}

function readText(storage: KeyValueStorage | undefined, key: string): string | null {
  try {
    return storage?.getItem(key) ?? null
  } catch {
    return null
  }
}

function parse(raw: string | null): unknown {
  try {
    return raw === null ? undefined : (JSON.parse(raw) as unknown)
  } catch {
    return undefined
  }
}

function read(storage: KeyValueStorage | undefined, key: string): unknown {
  return parse(readText(storage, key))
}

/** Whether the write landed. A full or unavailable store keeps the in-memory value. */
function write(storage: KeyValueStorage | undefined, key: string, value: unknown): boolean {
  if (!storage) return false
  try {
    if (value === undefined) storage.removeItem(key)
    else storage.setItem(key, JSON.stringify(value))
    return true
  } catch {
    return false
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
const isString = (value: unknown, max = 512): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= max
const isMethod = (value: unknown): value is GitHubMergeMethod =>
  value === 'merge' || value === 'squash' || value === 'rebase'

/** A bounded set of ids; anything unreadable is dropped rather than guessed. */
function idSet(entries: unknown, max: number): string[] {
  const ids: string[] = []
  if (Array.isArray(entries))
    for (const entry of entries) {
      if (typeof entry === 'string' && isString(entry, max)) ids.push(entry)
      if (ids.length >= 512) break
    }
  return ids
}

export function decodePreferences(value: unknown): AppPreferences {
  if (!isRecord(value)) return defaultPreferences
  let selection: Selection | undefined
  const raw = value.selection
  if (isRecord(raw)) {
    if (raw.kind === 'project' && isString(raw.repoId) && isString(raw.projectId))
      selection = { kind: 'project', repoId: raw.repoId, projectId: raw.projectId }
    else if (raw.kind === 'shortcut' && (raw.id === 'needs_you' || raw.id === 'ready'))
      selection = { kind: 'shortcut', id: raw.id }
  }
  const details = { ...defaultPreferences.details }
  if (isRecord(value.details))
    for (const tab of Object.keys(details) as PrTab[])
      if (typeof value.details[tab] === 'boolean') details[tab] = value.details[tab] as boolean
  // A bounded set of repo ids; anything unreadable falls back to the default
  // (visible) rather than guessing.
  const hiddenRepoIds = idSet(value.hiddenRepoIds, 128)
  const shownRepoIds = idSet(value.shownRepoIds, 512)
  return {
    ...(selection ? { selection } : {}),
    details,
    ...(isMethod(value.mergeMethod) ? { mergeMethod: value.mergeMethod } : {}),
    diffLayout: value.diffLayout === 'split' ? 'split' : 'unified',
    deleteBranch: value.deleteBranch !== false,
    hiddenRepoIds,
    shownRepoIds,
    showOpenMembership: value.showOpenMembership === true,
  }
}

export function decodeDraft(value: unknown): ReviewDraft | undefined {
  if (!isRecord(value) || !isString(value.headSha, 64) || typeof value.body !== 'string')
    return undefined
  const verdict =
    value.verdict === 'approve' || value.verdict === 'request_changes' ? value.verdict : 'comment'
  const comments: PendingComment[] = []
  if (Array.isArray(value.comments))
    for (const entry of value.comments) {
      if (
        !isRecord(entry) ||
        !isString(entry.id, 64) ||
        !isString(entry.path, 1024) ||
        !Number.isSafeInteger(entry.line) ||
        (entry.line as number) < 1 ||
        (entry.side !== 'left' && entry.side !== 'right') ||
        typeof entry.body !== 'string'
      )
        continue
      const startLine =
        Number.isSafeInteger(entry.startLine) &&
        (entry.startLine as number) >= 1 &&
        (entry.startLine as number) < (entry.line as number)
          ? (entry.startLine as number)
          : undefined
      comments.push({
        id: entry.id,
        path: entry.path,
        line: entry.line as number,
        side: entry.side,
        ...(startLine !== undefined ? { startLine } : {}),
        body: entry.body,
      })
    }
  return { headSha: value.headSha, body: value.body, verdict, comments }
}

export function createAppStorage(storage: KeyValueStorage | undefined, scope: Scope) {
  const base = `${PREFIX}:${scopeKey(scope)}`
  // Drafts the store refused: kept here, so leaving the pull request does not lose them.
  const unsaved = new Map<string, ReviewDraft | undefined>()
  const commentKey = (pullRequestId: string, threadId?: string) =>
    `${base}:comment:${pullRequestId}${threadId === undefined ? '' : `:${threadId}`}`
  return {
    loadPreferences: (): AppPreferences => decodePreferences(read(storage, `${base}:prefs`)),
    savePreferences: (value: AppPreferences) => write(storage, `${base}:prefs`, value),
    loadDraft: (pullRequestId: string): ReviewDraft | undefined => {
      if (unsaved.has(pullRequestId)) return unsaved.get(pullRequestId)
      const key = `${base}:draft:${pullRequestId}`
      // Decode and back up the same snapshot, even if another window edits the draft.
      const raw = readText(storage, key)
      if (!raw) return undefined
      const stored = parse(raw)
      const draft = decodeDraft(stored)
      const comments = isRecord(stored) ? stored.comments : undefined
      if (!draft || (Array.isArray(comments) && comments.length > draft.comments.length)) {
        try {
          storage?.setItem(`${key}:quarantine:v1`, raw)
        } catch {
          // A refused backup must not hide the recoverable comments.
        }
      }
      return draft
    },
    saveDraft: (pullRequestId: string, draft: ReviewDraft | undefined) => {
      const next = draft && (draft.comments.length > 0 || draft.body.length > 0) ? draft : undefined
      if (write(storage, `${base}:draft:${pullRequestId}`, next)) unsaved.delete(pullRequestId)
      else unsaved.set(pullRequestId, next)
    },
    /** A comment being typed, or a reply to one of its threads; empty when there is none. */
    loadComment: (pullRequestId: string, threadId?: string): string => {
      const value = read(storage, commentKey(pullRequestId, threadId))
      return typeof value === 'string' ? value.slice(0, 65_536) : ''
    },
    saveComment: (pullRequestId: string, text: string, threadId?: string) =>
      write(storage, commentKey(pullRequestId, threadId), text.length > 0 ? text : undefined),
    loadViewed: (pullRequestId: string, headSha: string): ReadonlySet<string> => {
      const value = read(storage, `${base}:viewed:${pullRequestId}`)
      // Viewed marks belong to one head: a new push resets them.
      if (!isRecord(value) || value.headSha !== headSha || !Array.isArray(value.paths))
        return new Set()
      return new Set(value.paths.filter((path): path is string => isString(path, 1024)))
    },
    saveViewed: (pullRequestId: string, headSha: string, paths: ReadonlySet<string>) =>
      write(storage, `${base}:viewed:${pullRequestId}`, { headSha, paths: [...paths] }),
  }
}

export type AppStorage = ReturnType<typeof createAppStorage>
