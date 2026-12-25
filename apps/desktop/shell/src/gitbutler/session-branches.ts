// Worktrees OFF: every session in a GitButler repo works in the one main checkout, on its own
// GitButler branch that Adea creates automatically. Two sessions can run side by side and each
// lands its commits on its own branch.
//
// GitButler's old Claude Code hooks (`but claude pre-tool` / `post-tool` / `stop`) are gone from
// the CLI Adea is tested against (0.23.2), so Adea does their job itself from the events it already
// reads for every harness:
// - pre/post-tool: the file locations (ACP `locations[].path`, or `file_path` / `path` /
//   `notebook_path` in its input) of each tool call that changes files (ACP kind edit, delete or
//   move; without a kind, an input that carries new content) are claimed by the session once the
//   call completes. A read, a search, or a call that failed claims nothing;
// - stop: when the turn ends (`prompt_response`), the session's claimed files that are still
//   uncommitted are committed to its branch with `but commit -b <branch> -- <paths>`. A file that
//   already had changes when the turn started gets only the turn's own hunks (agent-hunks.ts): the
//   person's lines in it stay uncommitted.
// Files a turn changed without a tool location (a shell command, a hookless harness) are assigned
// at turn end too, but only when the turn's starting state was read, no other session in the same
// checkout had a turn open at any point during this one, no other session typed into a terminal
// there during it or shortly before it (a raw shell or a TUI agent that keeps working after its
// prompt, adea#327), and no other session claimed them, so one session's work never lands on
// another's branch. When that cannot be told, the change stays uncommitted for the person.
// Each session also gets a short rule in its prompt: stay on your branch, don't run git commit,
// checkout, switch, merge or rebase; Adea commits for you.
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join, normalize, relative, sep } from 'node:path'

import { turnShare, nodeSessionFiles, SNAPSHOT_MAX_FILES, type SessionFiles } from './agent-hunks'
import { ButCliError, refusedPaths, type ButCli } from './cli'

type SessionBranchRecord = Readonly<{
  sessionId: string
  repoRoot: string
  branch: string
}>

/** Which branch each session has, kept across restarts: GitButler refuses a file on another branch's
 *  lines, so a resumed session on a new branch could no longer commit the files it had committed. */
export type SavedBranches = Readonly<{
  find(sessionId: string, repoRoot: string): string | undefined
  save(record: SessionBranchRecord): void
}>

/** The sessions whose branch is remembered; past it the oldest are forgotten. */
const SAVED_MAX = 1000

export function createSavedBranches(path: string): SavedBranches {
  function read(): SessionBranchRecord[] {
    try {
      const records = JSON.parse(readFileSync(path, 'utf8')) as unknown
      return Array.isArray(records)
        ? records.filter(
            (record): record is SessionBranchRecord =>
              typeof record?.sessionId === 'string' &&
              typeof record.repoRoot === 'string' &&
              typeof record.branch === 'string'
          )
        : []
    } catch {
      return []
    }
  }
  return {
    find: (sessionId, repoRoot) =>
      read().find((record) => record.sessionId === sessionId && record.repoRoot === repoRoot)
        ?.branch,
    save(record) {
      const others = read().filter((saved) => saved.sessionId !== record.sessionId)
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
      const temp = `${path}.${process.pid}.tmp`
      writeFileSync(temp, `${JSON.stringify([...others, record].slice(-SAVED_MAX))}\n`, {
        mode: 0o600,
      })
      renameSync(temp, path)
    },
  }
}

const SLUG_MAX = 48
/** How many names of one title are tried for a new branch. */
const NAME_TRIES = 50

/** `Fix the login redirect!` → `adea/fix-the-login-redirect`. Stable and git-ref-safe. */
export function sessionBranchName(
  title: string,
  sessionId: string,
  taken: ReadonlySet<string>
): string {
  const slug =
    title
      .toLowerCase()
      .normalize('NFKD')
      .replace(/\p{Mark}/gu, '')
      .replace(/[^\p{Letter}\p{Number}]+/gu, '-')
      .replace(/[^a-z0-9-]/g, '')
      .replace(/^-+|-+$/g, '')
      .slice(0, SLUG_MAX)
      .replace(/-+$/g, '') ||
    `session-${sessionId
      .replace(/[^a-z0-9]/gi, '')
      .slice(0, 8)
      .toLowerCase()}`
  let name = `adea/${slug}`
  for (let n = 2; taken.has(name); n++) name = `adea/${slug}-${n}`
  return name
}

/** The rule Adea gives a session (all harnesses, hooks or not). */
export function sessionBranchRule(branch: string): string {
  return [
    `This repository uses GitButler. Your work goes on the GitButler branch \`${branch}\`, in this checkout.`,
    'Do not run `git commit`, `git checkout`, `git switch`, `git merge`, `git rebase`, `git stash` or `git worktree`.',
    'Other sessions may be editing other files in this checkout at the same time; leave their changes alone.',
    'ADEA commits the files you change to your branch at the end of each turn.',
  ].join(' ')
}

/** Paths a tool call says it touched, from an ACP-shaped `tool_call` / `tool_call_update`. */
export function toolCallPaths(update: unknown): string[] {
  if (typeof update !== 'object' || update === null) return []
  const u = update as Record<string, unknown>
  if (u.sessionUpdate !== 'tool_call' && u.sessionUpdate !== 'tool_call_update') return []
  const paths: string[] = []
  if (Array.isArray(u.locations))
    for (const location of u.locations)
      if (
        typeof location === 'object' &&
        location !== null &&
        typeof (location as { path?: unknown }).path === 'string'
      )
        paths.push((location as { path: string }).path)
  const input = u.rawInput
  if (typeof input === 'object' && input !== null) {
    const i = input as Record<string, unknown>
    for (const key of ['file_path', 'path', 'notebook_path'])
      if (typeof i[key] === 'string') paths.push(i[key] as string)
  }
  return paths
}

/** ACP tool kinds that change files. */
const MUTATING_KINDS = new Set(['edit', 'delete', 'move'])
/**
 * Input fields that carry new file content, for a harness that does not report a kind (Claude
 * Code's Write, Edit and MultiEdit; Pi's write and edit, read from its session log).
 */
const WRITE_INPUT_KEYS = ['content', 'new_string', 'newText', 'edits', 'new_source']

type ToolCallFacts = Readonly<{
  toolCallId?: string
  kind?: string
  status?: string
  paths: readonly string[]
  writesInput: boolean
}>

/** What one ACP-shaped `tool_call` / `tool_call_update` says about its call, or undefined. */
function toolCallFacts(update: unknown): ToolCallFacts | undefined {
  if (typeof update !== 'object' || update === null) return undefined
  const u = update as Record<string, unknown>
  if (u.sessionUpdate !== 'tool_call' && u.sessionUpdate !== 'tool_call_update') return undefined
  const input = u.rawInput
  const writesInput =
    typeof input === 'object' &&
    input !== null &&
    WRITE_INPUT_KEYS.some((key) => (input as Record<string, unknown>)[key] !== undefined)
  return {
    ...(typeof u.toolCallId === 'string' ? { toolCallId: u.toolCallId } : {}),
    ...(typeof u.kind === 'string' ? { kind: u.kind } : {}),
    ...(typeof u.status === 'string' ? { status: u.status } : {}),
    paths: toolCallPaths(update),
    writesInput,
  }
}

/** A project's folder that is no repository of its own (part of one, or without Git): GitButler works
 *  in whole repositories, so it stays out of these. */
export function isPlainFolder(root: string): boolean {
  return existsSync(root) && !existsSync(join(root, '.git'))
}

/** Absolute or relative → repo-relative with `/`, or undefined when outside the repo. */
export function repoRelative(repoRoot: string, path: string): string | undefined {
  const rel = isAbsolute(path) ? relative(repoRoot, path) : normalize(path)
  if (!rel || rel === '.' || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel))
    return undefined
  return rel.split(sep).join('/')
}

type TurnOutcome =
  | Readonly<{ kind: 'committed'; branch: string; paths: readonly string[]; commitId: string }>
  | Readonly<{ kind: 'nothing' }>
  | Readonly<{ kind: 'failed'; message: string }>

export type SessionBranchCoordinator = Readonly<{
  /** Creates (or reuses) the session's branch. Call once when the session starts. */
  begin(
    input: Readonly<{ sessionId: string; repoRoot: string; title: string }>
  ): Promise<SessionBranchRecord>
  branchOf(sessionId: string): SessionBranchRecord | undefined
  list(): readonly (SessionBranchRecord & Readonly<{ problem?: string }>)[]
  /** Every ACP-shaped update the session emits. Claims tool paths; commits on `prompt_response`. */
  observe(sessionId: string, update: unknown): Promise<TurnOutcome | undefined>
  /** Marks the start of a turn (a prompt sent). `late`: read from a log, so the turn can already
   *  have changed files. */
  turnStarted(sessionId: string, options?: Readonly<{ late?: boolean }>): Promise<void>
  /** The session closed: it stops claiming files and blocking its peers; its branch is kept. */
  end(sessionId: string): void
  /**
   * A line was submitted in one of a session's terminals in `repoRoot` (a raw shell or a TUI
   * agent): what runs there can change files no tool call reports, so no other session's turn
   * around it assigns unclaimed changes.
   */
  terminalActivity(input: Readonly<{ sessionId: string; repoRoot: string }>): void
}>

/** How long before a turn starts a peer's terminal input still makes its unclaimed changes
 *  ambiguous: a command or TUI agent typed into just before can still be writing. */
const TERMINAL_ACTIVITY_WINDOW_MS = 10 * 60_000

type PendingCall = { kind?: string; writesInput: boolean; paths: Set<string> }

type Live = {
  record: SessionBranchRecord
  claimed: Set<string>
  /** Tool calls seen this turn that have not completed or failed yet, by `toolCallId`. */
  calls: Map<string, PendingCall>
  turnOpen: boolean
  /** Another session's turn in this checkout was open at some point during this turn. */
  overlapped: boolean
  /** Uncommitted paths present when the turn started; undefined when they could not be read. */
  before: Set<string> | undefined
  /** Their text when the turn started (undefined: missing; null: cannot be compared), so only the
   *  turn's hunks commit. */
  beforeText: Map<string, string | null | undefined>
  /** Claims whose starting text can hold the session's own work: a commit that failed left them
   *  from an earlier turn. Undefined, every claim: the turn's start was read late. */
  carried: ReadonlySet<string> | undefined
  /** When the current turn started (ms). */
  startedAt: number
  /** Closed: kept only so its branch name stays reserved and a resumed session reuses it. */
  ended: boolean
  /** Why this session's last finished work is not all on its branch. */
  problem: string | undefined
}

export function createSessionBranchCoordinator(
  input: Readonly<{
    cli: () => ButCli | undefined
    now?: () => Date
    files?: SessionFiles
    saved?: SavedBranches
  }>
): SessionBranchCoordinator {
  const files = input.files ?? nodeSessionFiles
  const live = new Map<string, Live>()
  const nowMs = () => (input.now ? input.now() : new Date()).getTime()
  // checkout → session → when it last typed into a terminal there.
  const terminalInput = new Map<string, Map<string, number>>()
  /** Another session typed into a terminal in this checkout since `since`. */
  const peerTyped = (self: Live, since: number) =>
    [...(terminalInput.get(self.record.repoRoot) ?? new Map<string, number>())].some(
      ([sessionId, at]) => sessionId !== self.record.sessionId && at >= since
    )
  // One `but` mutation at a time per checkout: GitButler's workspace is shared.
  const chains = new Map<string, Promise<unknown>>()
  const serial = <T>(repo: string, task: () => Promise<T>): Promise<T> => {
    const next = (chains.get(repo) ?? Promise.resolve()).then(task, task)
    chains.set(
      repo,
      next.catch(() => undefined)
    )
    return next
  }
  const cli = () => {
    const c = input.cli()
    if (!c) throw new Error('GitButler is not installed')
    return c
  }
  const peers = (self: Live) =>
    [...live.values()].filter(
      (l) => l !== self && !l.ended && l.record.repoRoot === self.record.repoRoot
    )

  /** Makes the session's branch under the first name GitButler takes: its status lists applied
   *  branches only, so a name can belong to one that is not. */
  async function newBranch(
    repo: string,
    title: string,
    sessionId: string,
    taken: Set<string>
  ): Promise<string> {
    for (let left = NAME_TRIES; ; left--) {
      const branch = sessionBranchName(title, sessionId, taken)
      try {
        await cli().branchNew(repo, branch)
        return branch
      } catch (error) {
        const exists = error instanceof ButCliError && /' exists\b/.test(error.stderr)
        if (!exists || left <= 1) throw error
        taken.add(branch)
      }
    }
  }

  async function uncommitted(repo: string): Promise<Set<string>> {
    const status = await cli().status(repo)
    return new Set(status.uncommittedChanges.map((c) => c.filePath))
  }

  async function finishTurn(sessionId: string, entry: Live): Promise<TurnOutcome> {
    entry.turnOpen = false
    entry.calls.clear()
    const repo = entry.record.repoRoot
    // This turn's baseline and claims, captured now: a close (`end`) or the next turn may replace
    // or clear the live ones while this completion waits for `but status`.
    const before = entry.before
    const overlapped =
      entry.overlapped || peerTyped(entry, entry.startedAt - TERMINAL_ACTIVITY_WINDOW_MS)
    const claimed = new Set(entry.claimed)
    const { beforeText, carried } = entry
    return serial(repo, async () => {
      try {
        const now = await uncommitted(repo)
        const others = peers(entry)
        const claimedByOthers = new Set(others.flatMap((o) => [...o.claimed]))
        // A change no tool call claimed is this session's only when nothing else could have made
        // it: the starting state is known, and no other session's turn overlapped this one.
        const ownsUnclaimed = before !== undefined && !overlapped
        const candidates = [...now].filter(
          (p) => !claimedByOthers.has(p) && (claimed.has(p) || (ownsUnclaimed && !before.has(p)))
        )
        // A file that had changes before the turn (the person's, or anyone's) commits only the
        // turn's own hunks: written for the commit, then put back as it was. When those hunks
        // cannot be told apart, the file stays uncommitted; never the person's lines on the branch.
        let paths: string[] = []
        let refusedCount = 0
        const partial: { path: string; after: string; agentOnly: string }[] = []
        for (const p of candidates) {
          if (before === undefined || !before.has(p)) {
            paths.push(p)
            continue
          }
          const late = carried === undefined || carried.has(p)
          const share = await turnShare(files, repo, p, beforeText.get(p), late)
          if (share.kind === 'none') {
            // It waits for the person: a claim kept would commit it whole on the next turn.
            entry.claimed.delete(p)
            continue
          }
          paths.push(p)
          if (share.kind === 'split')
            partial.push({ path: p, after: share.after, agentOnly: share.agentOnly })
        }
        if (paths.length === 0) {
          for (const p of entry.claimed) if (!now.has(p)) entry.claimed.delete(p)
          if (now.size === 0) entry.problem = undefined
          return { kind: 'nothing' } as const
        }
        let result
        try {
          for (const file of partial) await files.write(repo, file.path, file.agentOnly)
          const commit = () =>
            cli().commit(
              repo,
              entry.record.branch,
              `Session work: ${entry.record.branch.replace(/^adea\//, '')}`,
              paths
            )
          result = await commit().catch((error: unknown) => {
            // One file on another branch's lines makes GitButler refuse them all. It stays
            // uncommitted for the person, and the rest of the turn is committed without it.
            const refused = new Set(refusedPaths(error, paths))
            for (const p of refused) entry.claimed.delete(p)
            const rest = paths.filter((p) => !refused.has(p))
            if (refused.size === 0 || rest.length === 0) throw error
            paths = rest
            refusedCount = refused.size
            return commit()
          })
        } catch (error) {
          // The next turn tries again, but it could no longer tell the person's lines in these.
          for (const file of partial) entry.claimed.delete(file.path)
          throw error
        } finally {
          // Put the person's lines back, unless the file changed again meanwhile.
          for (const file of partial)
            if ((await files.read(repo, file.path)) === file.agentOnly)
              await files.write(repo, file.path, file.after)
        }
        for (const p of paths) entry.claimed.delete(p)
        // A claim on a path that is no longer uncommitted (reverted, or committed elsewhere) is spent.
        for (const p of entry.claimed) if (!now.has(p)) entry.claimed.delete(p)
        entry.problem =
          refusedCount > 0
            ? `${refusedCount === 1 ? '1 file has' : `${refusedCount} files have`} changes on another branch, so GitButler left ${refusedCount === 1 ? 'it' : 'them'} uncommitted.`
            : undefined
        return {
          kind: 'committed',
          branch: result.branch,
          paths,
          commitId: result.commitId,
        } as const
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        entry.problem = message.trim().slice(0, 500) || 'GitButler refused the commit.'
        return { kind: 'failed', message } as const
      }
    })
  }

  return {
    async begin({ sessionId, repoRoot, title }) {
      const existing = live.get(sessionId)
      if (existing) {
        existing.ended = false
        return existing.record
      }
      return serial(repoRoot, async () => {
        const status = await cli().status(repoRoot)
        const applied = new Set(status.stacks.flatMap((s) => s.branches.map((b) => b.name)))
        const taken = new Set([...applied, ...[...live.values()].map((l) => l.record.branch)])
        const own = input.saved?.find(sessionId, repoRoot)
        const kept = own !== undefined && applied.has(own) ? own : undefined
        const branch = kept ?? (await newBranch(repoRoot, title, sessionId, taken))
        const record = { sessionId, repoRoot, branch }
        if (kept === undefined) {
          try {
            input.saved?.save(record)
          } catch {
            // Not saved, the session gets a new branch after a restart.
          }
        }
        live.set(sessionId, {
          record,
          claimed: new Set(),
          calls: new Map(),
          turnOpen: false,
          overlapped: false,
          before: undefined,
          beforeText: new Map(),
          carried: undefined,
          startedAt: 0,
          ended: false,
          problem: undefined,
        })
        return record
      })
    },
    branchOf: (sessionId) => live.get(sessionId)?.record,
    list: () =>
      [...live.values()].map(({ record, problem }) =>
        problem === undefined ? record : { ...record, problem }
      ),
    async turnStarted(sessionId, options) {
      const entry = live.get(sessionId)
      if (!entry) return
      entry.turnOpen = true
      entry.startedAt = nowMs()
      entry.calls.clear()
      // Overlap is history, not a snapshot: it stays set for both turns even after one ends.
      entry.overlapped = false
      for (const peer of peers(entry))
        if (peer.turnOpen) {
          peer.overlapped = true
          entry.overlapped = true
        }
      entry.before = undefined
      entry.beforeText = new Map()
      entry.carried = options?.late ? undefined : new Set(entry.claimed)
      const repo = entry.record.repoRoot
      try {
        const before = await serial(repo, () => uncommitted(repo))
        const texts = new Map<string, string | null | undefined>()
        for (const path of before)
          texts.set(path, texts.size < SNAPSHOT_MAX_FILES ? await files.read(repo, path) : null)
        entry.before = before
        entry.beforeText = texts
      } catch {
        // Fail closed: without the starting state, no unclaimed change can be attributed.
        entry.before = undefined
      }
    },
    async observe(sessionId, update) {
      const entry = live.get(sessionId)
      if (!entry) return undefined
      const facts = toolCallFacts(update)
      if (facts) {
        const pending = facts.toolCallId ? entry.calls.get(facts.toolCallId) : undefined
        const call: PendingCall = pending ?? { writesInput: false, paths: new Set() }
        if (facts.kind !== undefined) call.kind = facts.kind
        if (facts.writesInput) call.writesInput = true
        for (const path of facts.paths) {
          const rel = repoRelative(entry.record.repoRoot, path)
          if (rel) call.paths.add(rel)
        }
        if (facts.status === 'completed' || facts.status === 'failed') {
          if (facts.toolCallId) entry.calls.delete(facts.toolCallId)
          const mutates = call.kind !== undefined ? MUTATING_KINDS.has(call.kind) : call.writesInput
          if (facts.status === 'completed' && mutates)
            for (const rel of call.paths) entry.claimed.add(rel)
        } else if (facts.toolCallId) entry.calls.set(facts.toolCallId, call)
      }
      if (
        typeof update === 'object' &&
        update !== null &&
        (update as { sessionUpdate?: unknown }).sessionUpdate === 'prompt_response'
      )
        return finishTurn(sessionId, entry)
      return undefined
    },
    end(sessionId) {
      const entry = live.get(sessionId)
      if (!entry) return
      entry.ended = true
      entry.turnOpen = false
      entry.claimed.clear()
      entry.beforeText = new Map()
    },
    terminalActivity({ sessionId, repoRoot }) {
      const sessions = terminalInput.get(repoRoot) ?? new Map<string, number>()
      sessions.set(sessionId, nowMs())
      terminalInput.set(repoRoot, sessions)
    },
  }
}
