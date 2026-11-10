// Worktrees OFF: every session in a GitButler repo works in the one main checkout, on its own
// GitButler branch that Adea creates automatically. Two sessions can run side by side and each
// lands its commits on its own branch.
//
// GitButler's old Claude Code hooks (`but claude pre-tool` / `post-tool` / `stop`) are gone from
// the CLI Adea is tested against (0.23.2), so Adea does their job itself from the events it already
// reads for every harness:
// - pre/post-tool: each tool call's file locations (ACP `locations[].path`, or `file_path` /
//   `path` / `notebook_path` in its input) are claimed by the session that edited them;
// - stop: when the turn ends (`prompt_response`), the session's claimed files that are still
//   uncommitted are committed to its branch with `but commit -b <branch> -- <paths>`.
// Files a turn changed without a tool location (a shell command, a hookless harness) are assigned
// at turn end too, but only when no other session in the same checkout was mid-turn and no other
// session claimed them, so one session's work never lands on another's branch.
// Each session also gets a short rule in its prompt: stay on your branch, don't run git commit,
// checkout, switch, merge or rebase; Adea commits for you.
import { isAbsolute, relative, sep } from 'node:path'

import type { ButCli } from './cli'

type SessionBranchRecord = Readonly<{
  sessionId: string
  repoRoot: string
  branch: string
}>

const SLUG_MAX = 48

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
    'Adea commits the files you change to your branch at the end of each turn.',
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

/** Absolute or relative → repo-relative with `/`, or undefined when outside the repo. */
export function repoRelative(repoRoot: string, path: string): string | undefined {
  const rel = isAbsolute(path) ? relative(repoRoot, path) : path
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) return undefined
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
  list(): readonly SessionBranchRecord[]
  /** Every ACP-shaped update the session emits. Claims tool paths; commits on `prompt_response`. */
  observe(sessionId: string, update: unknown): Promise<TurnOutcome | undefined>
  /** Marks the start of a turn (a prompt sent). */
  turnStarted(sessionId: string): Promise<void>
  end(sessionId: string): void
}>

type Live = {
  record: SessionBranchRecord
  claimed: Set<string>
  turnOpen: boolean
  /** Uncommitted paths present when the turn started. */
  before: Set<string>
}

export function createSessionBranchCoordinator(
  input: Readonly<{ cli: () => ButCli | undefined; now?: () => Date }>
): SessionBranchCoordinator {
  const live = new Map<string, Live>()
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
    [...live.values()].filter((l) => l !== self && l.record.repoRoot === self.record.repoRoot)

  async function uncommitted(repo: string): Promise<Set<string>> {
    const status = await cli().status(repo)
    return new Set(status.uncommittedChanges.map((c) => c.filePath))
  }

  async function finishTurn(sessionId: string, entry: Live): Promise<TurnOutcome> {
    entry.turnOpen = false
    const repo = entry.record.repoRoot
    return serial(repo, async () => {
      try {
        const now = await uncommitted(repo)
        const others = peers(entry)
        const claimedByOthers = new Set(others.flatMap((o) => [...o.claimed]))
        const othersMidTurn = others.some((o) => o.turnOpen)
        const paths = [...now].filter(
          (p) =>
            !claimedByOthers.has(p) &&
            (entry.claimed.has(p) || (!othersMidTurn && !entry.before.has(p)))
        )
        if (paths.length === 0) return { kind: 'nothing' } as const
        const result = await cli().commit(
          repo,
          entry.record.branch,
          `Session work: ${entry.record.branch.replace(/^adea\//, '')}`,
          paths
        )
        for (const p of paths) entry.claimed.delete(p)
        return {
          kind: 'committed',
          branch: result.branch,
          paths,
          commitId: result.commitId,
        } as const
      } catch (error) {
        return {
          kind: 'failed',
          message: error instanceof Error ? error.message : String(error),
        } as const
      }
    })
  }

  return {
    async begin({ sessionId, repoRoot, title }) {
      const existing = live.get(sessionId)
      if (existing) return existing.record
      return serial(repoRoot, async () => {
        const status = await cli().status(repoRoot)
        const taken = new Set([
          ...status.stacks.flatMap((s) => s.branches.map((b) => b.name)),
          ...[...live.values()].map((l) => l.record.branch),
        ])
        const branch = sessionBranchName(title, sessionId, taken)
        await cli().branchNew(repoRoot, branch)
        const record = { sessionId, repoRoot, branch }
        live.set(sessionId, { record, claimed: new Set(), turnOpen: false, before: new Set() })
        return record
      })
    },
    branchOf: (sessionId) => live.get(sessionId)?.record,
    list: () => [...live.values()].map((l) => l.record),
    async turnStarted(sessionId) {
      const entry = live.get(sessionId)
      if (!entry) return
      entry.turnOpen = true
      try {
        entry.before = await serial(entry.record.repoRoot, () => uncommitted(entry.record.repoRoot))
      } catch {
        entry.before = new Set()
      }
    },
    async observe(sessionId, update) {
      const entry = live.get(sessionId)
      if (!entry) return undefined
      for (const path of toolCallPaths(update)) {
        const rel = repoRelative(entry.record.repoRoot, path)
        if (rel) entry.claimed.add(rel)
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
      live.delete(sessionId)
    },
  }
}
