// #344 Q06: a prompt typed into a harness's own TUI (read from its session log) makes the session's
// GitButler branch and commits its turn, as a chat prompt does.
import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { decodeButStatus, type ButCli } from '../shell/src/gitbutler/cli'
import { createSessionBranchCoordinator } from '../shell/src/gitbutler/session-branches'
import { createGitButlerTerminalTurns } from '../shell/src/gitbutler/terminal-turns'
import { createNativeTranscriptMapper } from '../shell/src/dev-runtime/harness/native-transcript'

const fixtures = join(import.meta.dir, '..', 'shell', 'src', 'gitbutler', 'fixtures')

function fakeCli(uncommitted: () => string[]) {
  const branches: string[] = []
  const commits: { branch: string; paths: readonly string[] }[] = []
  const base = decodeButStatus(
    JSON.parse(readFileSync(join(fixtures, 'but-0.23.2-status-empty.json'), 'utf8'))
  )
  const cli: ButCli = {
    binary: 'but',
    version: async () => '0.23.2',
    status: async () => ({
      ...base,
      uncommittedChanges: uncommitted().map((filePath, i) => ({
        cliId: `c${i}`,
        filePath,
        changeType: 'modified',
      })),
    }),
    branchList: async () => ({ applied: [] }),
    branchNew: async (_repo, name) => {
      branches.push(name)
      return { branch: name }
    },
    commit: async (_repo, branch, _message, paths) => {
      commits.push({ branch, paths })
      return { branch, commitId: 'c0ffee', changeId: null }
    },
    openGui: async () => {},
    disableMetrics: async () => {},
  }
  return { cli, branches, commits }
}

// Pi 1.9 session log lines, as the TUI writes them for one typed prompt.
const piTurn = (n: number, path: string) => [
  {
    type: 'message',
    id: `u${n}`,
    message: { role: 'user', content: 'Fix the login redirect' },
  },
  {
    type: 'message',
    id: `a${n}`,
    message: {
      role: 'assistant',
      content: [
        {
          type: 'toolCall',
          id: `t${n}`,
          name: 'edit',
          arguments: { path, oldText: 'a', newText: 'b' },
        },
      ],
      stopReason: 'toolUse',
    },
  },
  {
    type: 'message',
    id: `r${n}`,
    message: { role: 'toolResult', toolCallId: `t${n}` },
  },
  {
    type: 'message',
    id: `e${n}`,
    message: {
      role: 'assistant',
      content: [{ type: 'text', text: 'Done.' }],
      stopReason: 'stop',
    },
  },
]

function setup(options: { mode?: boolean; dirty: () => string[] }) {
  const { cli, branches, commits } = fakeCli(options.dirty)
  const sessions = createSessionBranchCoordinator({ cli: () => cli })
  const outcomes: unknown[] = []
  const turns = createGitButlerTerminalTurns({
    host: { gitButlerMode: () => options.mode ?? true, sessions },
    onOutcome: (_id, outcome) => outcomes.push(outcome),
  })
  const mapper = createNativeTranscriptMapper('pi-jsonl')
  // Every item of a log flush is handed over at once, without waiting, as the tail does.
  const flush = (sessionId: string, lines: unknown[]) =>
    Promise.all(
      lines
        .flatMap((line) => mapper.line(JSON.stringify(line)))
        .map((item) => turns.observe({ sessionId, repoRoot: '/repo', item }))
    )
  return { sessions, branches, commits, outcomes, flush }
}

describe('GitButler turns from a terminal harness', () => {
  test('a prompt typed into the Pi TUI makes the session branch and commits its edit', async () => {
    let dirty: string[] = []
    const t = setup({ dirty: () => dirty })
    const [user, call, ...rest] = piTurn(1, '/repo/src/login.ts')
    await t.flush('s1', [user, call])
    expect(t.branches).toEqual(['adea/fix-the-login-redirect'])
    expect(t.sessions.branchOf('s1')?.branch).toBe('adea/fix-the-login-redirect')
    dirty = ['src/login.ts']
    await t.flush('s1', rest)
    expect(t.commits).toEqual([{ branch: 'adea/fix-the-login-redirect', paths: ['src/login.ts'] }])
    expect(t.outcomes).toEqual([expect.objectContaining({ kind: 'committed' })])
  })

  test('a log flush with the prompt and its calls keeps their order', async () => {
    let dirty: string[] = []
    const t = setup({ dirty: () => dirty })
    // Pi writes its log once the first reply arrives, every entry at once.
    const [user, call, result, end] = piTurn(1, '/repo/src/a.ts')
    await t.flush('s1', [user, call])
    dirty = ['src/a.ts']
    await t.flush('s1', [result, end])
    // A second typed prompt reuses the branch.
    const second = piTurn(2, '/repo/src/b.ts')
    dirty = ['src/b.ts']
    await t.flush('s1', second)
    expect(t.branches).toEqual(['adea/fix-the-login-redirect'])
    expect(t.commits).toEqual([
      { branch: 'adea/fix-the-login-redirect', paths: ['src/a.ts'] },
      { branch: 'adea/fix-the-login-redirect', paths: ['src/b.ts'] },
    ])
  })

  test('outside GitButler mode a typed prompt makes no branch', async () => {
    const t = setup({ mode: false, dirty: () => ['src/login.ts'] })
    await t.flush('s1', piTurn(1, '/repo/src/login.ts'))
    expect(t.branches).toEqual([])
    expect(t.commits).toEqual([])
    expect(t.sessions.branchOf('s1')).toBeUndefined()
  })

  test('a GitButler failure is reported, never thrown at the log reader', async () => {
    const sessions = createSessionBranchCoordinator({ cli: () => undefined })
    const outcomes: unknown[] = []
    const turns = createGitButlerTerminalTurns({
      host: { gitButlerMode: () => true, sessions },
      onOutcome: (_id, outcome) => outcomes.push(outcome),
    })
    await turns.observe({
      sessionId: 's1',
      repoRoot: '/repo',
      item: { kind: 'user', id: 'u1', text: 'hello' },
    })
    expect(outcomes).toEqual([expect.objectContaining({ kind: 'failed' })])
  })
})
