import { afterEach, describe, expect, test } from 'bun:test'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'

import { ButCliError, createButCli, decodeButStatus, type ButCli } from '../shell/src/gitbutler/cli'
import { detectGitButler } from '../shell/src/gitbutler/detect'
import {
  createSavedBranches,
  createSessionBranchCoordinator,
  repoRelative,
  sessionBranchName,
  sessionBranchRule,
  toolCallPaths,
} from '../shell/src/gitbutler/session-branches'
import {
  turnShare,
  nodeSessionFiles,
  replayChange,
  type SessionFiles,
} from '../shell/src/gitbutler/agent-hunks'

const fixtures = join(import.meta.dir, '..', 'shell', 'src', 'gitbutler', 'fixtures')

const twoBranches = decodeButStatus(
  JSON.parse(readFileSync(join(fixtures, 'but-0.23.2-status-two-branches.json'), 'utf8'))
)

const scratch: string[] = []
const tempDir = () => {
  const dir = mkdtempSync(join(tmpdir(), 'adea-gitbutler-sessions-'))
  scratch.push(dir)
  return dir
}
afterEach(() => {
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('session branch helpers', () => {
  test('branch names are slugged, prefixed and unique', () => {
    expect(sessionBranchName('Fix the login redirect!', 's1', new Set())).toBe(
      'adea/fix-the-login-redirect'
    )
    expect(
      sessionBranchName('Fix the login redirect!', 's1', new Set(['adea/fix-the-login-redirect']))
    ).toBe('adea/fix-the-login-redirect-2')
    expect(sessionBranchName('???', 'AbC123xyz', new Set())).toBe('adea/session-abc123xy')
    expect(sessionBranchName('Café crème', 's', new Set())).toBe('adea/cafe-creme')
  })

  test('tool paths come from ACP locations and Claude inputs', () => {
    expect(
      toolCallPaths({
        sessionUpdate: 'tool_call',
        locations: [{ path: '/r/a.ts' }],
        rawInput: { file_path: '/r/b.ts' },
      })
    ).toEqual(['/r/a.ts', '/r/b.ts'])
    expect(toolCallPaths({ sessionUpdate: 'agent_message_chunk' })).toEqual([])
    expect(repoRelative('/r', '/r/src/a.ts')).toBe('src/a.ts')
    expect(repoRelative('/r', '/elsewhere/a.ts')).toBeUndefined()
  })

  test('the rule forbids git branch switching and commits', () => {
    const rule = sessionBranchRule('adea/x')
    expect(rule).toContain('`adea/x`')
    expect(rule).toContain('git checkout')
    expect(rule).toContain('git commit')
  })
})

/** A scripted ButCli over the real fixtures, tracking what was committed where. */
function fakeCli(uncommitted: () => string[]): {
  cli: ButCli
  commits: { branch: string; paths: readonly string[] }[]
} {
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
    branchNew: async (_repo, name) => ({ branch: name }),
    commit: async (_repo, branch, _message, paths) => {
      commits.push({ branch, paths })
      return { branch, commitId: 'c0ffee', changeId: null }
    },
    openGui: async () => {},
    disableMetrics: async () => {},
  }
  return { cli, commits }
}

/** An ACP edit call from request to its reported outcome, as a harness streams it. */
async function edit(
  coordinator: ReturnType<typeof createSessionBranchCoordinator>,
  sessionId: string,
  toolCallId: string,
  path: string,
  status: 'completed' | 'failed' = 'completed'
) {
  await coordinator.observe(sessionId, {
    sessionUpdate: 'tool_call',
    toolCallId,
    kind: 'edit',
    status: 'pending',
    locations: [{ path }],
    rawInput: { file_path: path, old_string: 'a', new_string: 'b' },
  })
  await coordinator.observe(sessionId, { sessionUpdate: 'tool_call_update', toolCallId, status })
}

describe('session branch coordinator', () => {
  test('two parallel sessions commit their own files to their own branches', async () => {
    let dirty: string[] = []
    const { cli, commits } = fakeCli(() => dirty)
    const coordinator = createSessionBranchCoordinator({ cli: () => cli })
    const a = await coordinator.begin({ sessionId: 'a', repoRoot: '/repo', title: 'Fix login' })
    const b = await coordinator.begin({ sessionId: 'b', repoRoot: '/repo', title: 'Add docs' })
    expect(a.branch).toBe('adea/fix-login')
    expect(b.branch).toBe('adea/add-docs')

    await coordinator.turnStarted('a')
    await coordinator.turnStarted('b')
    await edit(coordinator, 'a', 'a-1', '/repo/src/login.ts')
    await coordinator.observe('b', {
      sessionUpdate: 'tool_call',
      toolCallId: 'b-1',
      kind: 'edit',
      status: 'completed',
      locations: [{ path: '/repo/docs/x.md' }],
    })
    dirty = ['src/login.ts', 'docs/x.md', 'unclaimed.txt']

    // b is still mid-turn, so a must not take the unclaimed file.
    expect(await coordinator.observe('a', { sessionUpdate: 'prompt_response' })).toMatchObject({
      kind: 'committed',
      branch: 'adea/fix-login',
      paths: ['src/login.ts'],
    })
    dirty = ['docs/x.md', 'unclaimed.txt']
    // b is the only one left, but its turn overlapped a's: the unclaimed file could be either's,
    // so it takes only its claim and leaves the file uncommitted for the person.
    expect(await coordinator.observe('b', { sessionUpdate: 'prompt_response' })).toMatchObject({
      kind: 'committed',
      branch: 'adea/add-docs',
      paths: ['docs/x.md'],
    })
    expect(commits).toEqual([
      { branch: 'adea/fix-login', paths: ['src/login.ts'] },
      { branch: 'adea/add-docs', paths: ['docs/x.md'] },
    ])
  })

  test('a session alone takes the files its turn created without a tool location', async () => {
    let dirty: string[] = []
    const { cli, commits } = fakeCli(() => dirty)
    const coordinator = createSessionBranchCoordinator({ cli: () => cli })
    await coordinator.begin({ sessionId: 'a', repoRoot: '/repo', title: 'Solo' })
    await coordinator.turnStarted('a')
    dirty = ['made-by-shell.txt']
    expect(await coordinator.observe('a', { sessionUpdate: 'prompt_response' })).toMatchObject({
      kind: 'committed',
      paths: ['made-by-shell.txt'],
    })
    expect(commits).toEqual([{ branch: 'adea/solo', paths: ['made-by-shell.txt'] }])
  })

  // adea#327: a raw shell or a TUI agent reports no tool locations and has no turns, so what it
  // writes cannot be told apart from another session's unclaimed changes. Adea does not guess.
  test("another session's terminal input keeps unclaimed changes uncommitted", async () => {
    let dirty: string[] = []
    let clock = 1_000_000
    const { cli, commits } = fakeCli(() => dirty)
    const coordinator = createSessionBranchCoordinator({
      cli: () => cli,
      now: () => new Date(clock),
    })
    await coordinator.begin({ sessionId: 'a', repoRoot: '/repo', title: 'Agent' })
    await coordinator.turnStarted('a')
    await edit(coordinator, 'a', 'a-1', '/repo/src/a.ts')
    // Session b's shell (no harness, so no branch of its own) runs a command in the same folder.
    coordinator.terminalActivity({ sessionId: 'b', repoRoot: '/repo' })
    dirty = ['src/a.ts', 'from-b-shell.txt']
    expect(await coordinator.observe('a', { sessionUpdate: 'prompt_response' })).toMatchObject({
      kind: 'committed',
      paths: ['src/a.ts'],
    })
    expect(commits).toEqual([{ branch: 'adea/agent', paths: ['src/a.ts'] }])

    // A TUI agent prompted just before a's next turn may still be writing during it.
    clock += 60_000
    coordinator.terminalActivity({ sessionId: 'b', repoRoot: '/repo' })
    clock += 1_000
    dirty = ['from-b-shell.txt']
    await coordinator.turnStarted('a')
    dirty = ['from-b-shell.txt', 'from-b-tui.txt']
    expect(await coordinator.observe('a', { sessionUpdate: 'prompt_response' })).toEqual({
      kind: 'nothing',
    })
    expect(commits).toHaveLength(1)
  })

  test("a session's own terminal and another checkout's terminals do not block it", async () => {
    let dirty: string[] = []
    let clock = 5_000_000
    const { cli, commits } = fakeCli(() => dirty)
    const coordinator = createSessionBranchCoordinator({
      cli: () => cli,
      now: () => new Date(clock),
    })
    await coordinator.begin({ sessionId: 'a', repoRoot: '/repo', title: 'Agent' })
    // Long-past input from a peer no longer counts.
    coordinator.terminalActivity({ sessionId: 'c', repoRoot: '/repo' })
    clock += 11 * 60_000
    coordinator.terminalActivity({ sessionId: 'a', repoRoot: '/repo' })
    coordinator.terminalActivity({ sessionId: 'b', repoRoot: '/other' })
    await coordinator.turnStarted('a')
    dirty = ['made-by-a.txt']
    expect(await coordinator.observe('a', { sessionUpdate: 'prompt_response' })).toMatchObject({
      kind: 'committed',
      paths: ['made-by-a.txt'],
    })
    expect(commits).toEqual([{ branch: 'adea/agent', paths: ['made-by-a.txt'] }])
  })

  test('a read-only turn on a file dirty before it commits nothing', async () => {
    const dirty = ['preexisting.txt']
    const { cli, commits } = fakeCli(() => dirty)
    const coordinator = createSessionBranchCoordinator({ cli: () => cli })
    await coordinator.begin({ sessionId: 'a', repoRoot: '/repo', title: 'Reader' })
    await coordinator.turnStarted('a')
    await coordinator.observe('a', {
      sessionUpdate: 'tool_call',
      toolCallId: 'r-1',
      kind: 'read',
      status: 'pending',
      locations: [{ path: '/repo/preexisting.txt' }],
      rawInput: { file_path: '/repo/preexisting.txt' },
    })
    await coordinator.observe('a', {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'r-1',
      status: 'completed',
    })
    // A harness without kinds: an input with no new content is a read too.
    await coordinator.observe('a', {
      sessionUpdate: 'tool_call',
      toolCallId: 'r-2',
      status: 'completed',
      rawInput: { path: '/repo/preexisting.txt' },
    })
    expect(await coordinator.observe('a', { sessionUpdate: 'prompt_response' })).toEqual({
      kind: 'nothing',
    })
    expect(commits).toEqual([])
  })

  test('a failed edit claims nothing; the same file edited successfully is committed', async () => {
    const dirty = ['preexisting.txt']
    const { cli, commits } = fakeCli(() => dirty)
    // The file had the person's change before; the agent's turn adds one line of its own.
    const text = new Map([['preexisting.txt', 'one\ntwo\nhuman\n']])
    const files: SessionFiles = {
      read: async (_repo, path) => text.get(path),
      committed: async () => 'one\ntwo\n',
      write: async (_repo, path, content) => {
        text.set(path, content)
      },
    }
    const committedText: string[] = []
    const commit = cli.commit
    const coordinator = createSessionBranchCoordinator({
      cli: () => ({
        ...cli,
        commit: async (...args) => {
          committedText.push(text.get('preexisting.txt')!)
          return commit(...args)
        },
      }),
      files,
    })
    await coordinator.begin({ sessionId: 'a', repoRoot: '/repo', title: 'Editor' })
    await coordinator.turnStarted('a')
    await edit(coordinator, 'a', 'e-1', '/repo/preexisting.txt', 'failed')
    expect(await coordinator.observe('a', { sessionUpdate: 'prompt_response' })).toEqual({
      kind: 'nothing',
    })
    await coordinator.turnStarted('a')
    await edit(coordinator, 'a', 'e-2', '/repo/preexisting.txt')
    text.set('preexisting.txt', 'agent\none\ntwo\nhuman\n')
    expect(await coordinator.observe('a', { sessionUpdate: 'prompt_response' })).toMatchObject({
      kind: 'committed',
      paths: ['preexisting.txt'],
    })
    expect(commits).toEqual([{ branch: 'adea/editor', paths: ['preexisting.txt'] }])
    // Only the agent's line was committed; the person's line is back, uncommitted.
    expect(committedText).toEqual(['agent\none\ntwo\n'])
    expect(text.get('preexisting.txt')).toBe('agent\none\ntwo\nhuman\n')
  })

  test('a file with changes the turn cannot be told apart from stays uncommitted', async () => {
    const { cli, commits } = fakeCli(() => ['notes.txt'])
    // The person changed the line the agent then changed again.
    const text = new Map([['notes.txt', 'mine\n']])
    const coordinator = createSessionBranchCoordinator({
      cli: () => cli,
      files: {
        read: async (_repo, path) => text.get(path),
        committed: async () => 'x\n',
        write: async () => {},
      },
    })
    await coordinator.begin({ sessionId: 'a', repoRoot: '/repo', title: 'Notes' })
    await coordinator.turnStarted('a')
    await edit(coordinator, 'a', 'n-1', '/repo/notes.txt')
    text.set('notes.txt', 'agent\n')
    expect(await coordinator.observe('a', { sessionUpdate: 'prompt_response' })).toEqual({
      kind: 'nothing',
    })
    expect(commits).toEqual([])
  })

  test('a file left uncommitted for the person is not taken by the next turn', async () => {
    let failing = false
    // `notes.txt`: the agent changed the person's own line. `list.txt`: it changed another one.
    const text = new Map([
      ['notes.txt', 'mine\n'],
      ['list.txt', 'x\nmine\n'],
    ])
    const dirty = [...text.keys()]
    const { cli, commits } = fakeCli(() => dirty)
    const coordinator = createSessionBranchCoordinator({
      cli: () => ({
        ...cli,
        commit: async (...args) => {
          if (failing) throw new Error('but failed')
          return cli.commit(...args)
        },
      }),
      files: {
        read: async (_repo, path) => text.get(path),
        committed: async () => 'x\n',
        write: async (_repo, path, content) => {
          text.set(path, content)
        },
      },
    })
    await coordinator.begin({ sessionId: 'a', repoRoot: '/repo', title: 'Notes' })
    await coordinator.turnStarted('a')
    await edit(coordinator, 'a', 'n-1', '/repo/notes.txt')
    text.set('notes.txt', 'agent\n')
    expect(await coordinator.observe('a', { sessionUpdate: 'prompt_response' })).toEqual({
      kind: 'nothing',
    })
    failing = true
    await coordinator.turnStarted('a')
    await edit(coordinator, 'a', 'l-1', '/repo/list.txt')
    text.set('list.txt', 'agent\nmine\n')
    expect(await coordinator.observe('a', { sessionUpdate: 'prompt_response' })).toMatchObject({
      kind: 'failed',
    })
    failing = false
    // A turn that only answers a question touches neither file.
    await coordinator.turnStarted('a')
    expect(await coordinator.observe('a', { sessionUpdate: 'prompt_response' })).toEqual({
      kind: 'nothing',
    })
    expect(commits).toEqual([])
    expect(text.get('list.txt')).toBe('agent\nmine\n')
  })

  test('an edit the agent undoes in the same turn leaves the person’s change alone', async () => {
    const { cli, commits } = fakeCli(() => ['app.ts'])
    const coordinator = createSessionBranchCoordinator({
      cli: () => cli,
      // The person's line is there when the turn starts, and the file is the same when it ends.
      files: {
        read: async () => 'one\nmine\n',
        committed: async () => 'one\n',
        write: async () => {},
      },
    })
    await coordinator.begin({ sessionId: 'a', repoRoot: '/repo', title: 'Debug' })
    await coordinator.turnStarted('a')
    await edit(coordinator, 'a', 'add-log', '/repo/app.ts')
    await edit(coordinator, 'a', 'remove-log', '/repo/app.ts')
    expect(await coordinator.observe('a', { sessionUpdate: 'prompt_response' })).toEqual({
      kind: 'nothing',
    })
    // A terminal agent's log can tell of the turn only after its write: the file is its work.
    await coordinator.turnStarted('a', { late: true })
    await edit(coordinator, 'a', 'write', '/repo/app.ts')
    expect(await coordinator.observe('a', { sessionUpdate: 'prompt_response' })).toMatchObject({
      kind: 'committed',
      paths: ['app.ts'],
    })
    expect(commits).toHaveLength(1)
  })

  test('a file of the agent’s own is committed by the next turn when a commit failed', async () => {
    const dirty: string[] = []
    const { cli, commits } = fakeCli(() => dirty)
    let failing = true
    const coordinator = createSessionBranchCoordinator({
      cli: () => ({
        ...cli,
        commit: async (...args) => {
          if (failing) throw new Error('but failed')
          return cli.commit(...args)
        },
      }),
      files: { read: async () => 'new\n', committed: async () => undefined, write: async () => {} },
    })
    await coordinator.begin({ sessionId: 'a', repoRoot: '/repo', title: 'Retry' })
    await coordinator.turnStarted('a')
    await edit(coordinator, 'a', 'write', '/repo/new.ts')
    dirty.push('new.ts')
    expect(await coordinator.observe('a', { sessionUpdate: 'prompt_response' })).toMatchObject({
      kind: 'failed',
    })
    // The person hears why until the work is on the branch.
    expect(coordinator.list()[0]?.problem).toBe('but failed')
    failing = false
    await coordinator.turnStarted('a')
    await coordinator.observe('a', { sessionUpdate: 'prompt_response' })
    expect(commits).toEqual([{ branch: 'adea/retry', paths: ['new.ts'] }])
    expect(coordinator.list()[0]).not.toHaveProperty('problem')
  })

  test('a file on another session’s lines does not hold back the rest of the turn', async () => {
    const dirty = ['shared.ts']
    const { cli, commits } = fakeCli(() => dirty)
    const coordinator = createSessionBranchCoordinator({
      cli: () => ({
        ...cli,
        commit: async (...args) => {
          // What 0.23.2 answers, and it commits nothing.
          if (args[3].includes('shared.ts'))
            throw new ButCliError(
              'but_failed',
              'but commit failed (exit 1)',
              'Error: Cannot commit: 1 change could not be applied:\n  shared.ts\n    line 2 depends on adea/first (wtn)'
            )
          return cli.commit(...args)
        },
      }),
      files: { read: async () => undefined, committed: async () => '', write: async () => {} },
    })
    await coordinator.begin({ sessionId: 'a', repoRoot: '/repo', title: 'Second' })
    for (const own of ['one.ts', 'two.ts']) {
      await coordinator.turnStarted('a')
      if (own === 'one.ts') await edit(coordinator, 'a', 'shared', '/repo/shared.ts')
      await edit(coordinator, 'a', own, `/repo/${own}`)
      dirty.splice(1, 1, own)
      expect(await coordinator.observe('a', { sessionUpdate: 'prompt_response' })).toMatchObject({
        kind: 'committed',
        paths: [own],
      })
    }
    expect(commits.map((commit) => commit.paths)).toEqual([['one.ts'], ['two.ts']])
  })

  test('a file whose starting text could not be compared stays uncommitted', async () => {
    const repo = tempDir()
    const many = Array.from({ length: 257 }, (_, index) => `many-${index}.txt`)
    const dirty = ['large.csv', 'logo.bin', 'grown.txt', 'gone.txt', ...many]
    const { cli, commits } = fakeCli(() => dirty)
    const write = (name: string, text: string) => writeFileSync(join(repo, name), text)
    // The person's own uncommitted changes: one file past the snapshot count, one past its size,
    // one that is not text, one the turn makes too large, and one deleted.
    for (const name of many) write(name, 'mine\n')
    write('large.csv', 'mine\n'.repeat(300_000))
    write('logo.bin', 'mine\0\n')
    write('grown.txt', 'mine\n')
    const coordinator = createSessionBranchCoordinator({ cli: () => cli })
    await coordinator.begin({ sessionId: 'a', repoRoot: repo, title: 'Big files' })
    await coordinator.turnStarted('a')
    write(many[256]!, 'agent\nmine\n')
    write('large.csv', `agent\n${'mine\n'.repeat(300_000)}`)
    write('logo.bin', 'agent\0mine\0\n')
    write('grown.txt', `mine\n${'agent\n'.repeat(300_000)}`)
    write('gone.txt', 'agent\n')
    for (const name of [many[256]!, 'large.csv', 'logo.bin', 'grown.txt', 'gone.txt'])
      await edit(coordinator, 'a', name, join(repo, name))
    await coordinator.observe('a', { sessionUpdate: 'prompt_response' })
    // Only the file with no text of the person's to keep apart goes to the session's branch.
    expect(commits).toEqual([{ branch: 'adea/big-files', paths: ['gone.txt'] }])
  })

  test('overlapping turns leave hookless writes uncommitted, whichever finishes last', async () => {
    let dirty: string[] = []
    const { cli, commits } = fakeCli(() => dirty)
    const coordinator = createSessionBranchCoordinator({ cli: () => cli })
    await coordinator.begin({ sessionId: 'a', repoRoot: '/repo', title: 'First' })
    await coordinator.begin({ sessionId: 'b', repoRoot: '/repo', title: 'Second' })
    await coordinator.turnStarted('a')
    await coordinator.turnStarted('b')
    // b's hookless harness writes a file, then b's turn ends first.
    dirty = ['written-by-b.txt']
    expect(await coordinator.observe('b', { sessionUpdate: 'prompt_response' })).toEqual({
      kind: 'nothing',
    })
    // No other turn is open now, but one was during a's: a must not take b's file.
    expect(await coordinator.observe('a', { sessionUpdate: 'prompt_response' })).toEqual({
      kind: 'nothing',
    })
    expect(commits).toEqual([])
    // a's next turn starts with b's file already dirty, so it is not a's either.
    await coordinator.turnStarted('a')
    expect(await coordinator.observe('a', { sessionUpdate: 'prompt_response' })).toEqual({
      kind: 'nothing',
    })
    expect(commits).toEqual([])
  })

  test('a failed baseline read commits only claimed files', async () => {
    let dirty = ['preexisting.txt']
    let failStatus = false
    const { cli, commits } = fakeCli(() => {
      if (failStatus) throw new Error('but status failed')
      return dirty
    })
    const coordinator = createSessionBranchCoordinator({ cli: () => cli })
    await coordinator.begin({ sessionId: 'a', repoRoot: '/repo', title: 'Blind' })
    failStatus = true
    await coordinator.turnStarted('a')
    failStatus = false
    await edit(coordinator, 'a', 'e-1', '/repo/src/claimed.ts')
    dirty = ['preexisting.txt', 'src/claimed.ts', 'unclaimed.txt']
    expect(await coordinator.observe('a', { sessionUpdate: 'prompt_response' })).toMatchObject({
      kind: 'committed',
      paths: ['src/claimed.ts'],
    })
    expect(commits).toEqual([{ branch: 'adea/blind', paths: ['src/claimed.ts'] }])
  })

  test('files dirty before the turn are not swept in', async () => {
    let dirty = ['preexisting.txt']
    const { cli, commits } = fakeCli(() => dirty)
    const coordinator = createSessionBranchCoordinator({ cli: () => cli })
    await coordinator.begin({ sessionId: 'a', repoRoot: '/repo', title: 'Solo' })
    await coordinator.turnStarted('a')
    dirty = ['preexisting.txt']
    expect(await coordinator.observe('a', { sessionUpdate: 'prompt_response' })).toEqual({
      kind: 'nothing',
    })
    expect(commits).toEqual([])
  })

  test('a closed session stops blocking its peers and keeps its branch when resumed', async () => {
    let dirty: string[] = []
    const { cli, commits } = fakeCli(() => dirty)
    const coordinator = createSessionBranchCoordinator({ cli: () => cli })
    await coordinator.begin({ sessionId: 'a', repoRoot: '/repo', title: 'Fix login' })
    await coordinator.begin({ sessionId: 'b', repoRoot: '/repo', title: 'Add docs' })
    await coordinator.turnStarted('a')
    await coordinator.observe('a', {
      sessionUpdate: 'tool_call',
      rawInput: { file_path: '/repo/shared.ts' },
    })
    // a closes mid-turn, leaving its claim and an open turn behind.
    coordinator.end('a')
    await coordinator.turnStarted('b')
    await coordinator.observe('b', {
      sessionUpdate: 'tool_call',
      rawInput: { file_path: '/repo/shared.ts' },
    })
    dirty = ['shared.ts', 'new.txt']
    expect(await coordinator.observe('b', { sessionUpdate: 'prompt_response' })).toMatchObject({
      kind: 'committed',
      branch: 'adea/add-docs',
      paths: ['shared.ts', 'new.txt'],
    })
    expect(
      await coordinator.begin({ sessionId: 'a', repoRoot: '/repo', title: 'Something else' })
    ).toMatchObject({ branch: 'adea/fix-login' })
    expect(commits).toEqual([{ branch: 'adea/add-docs', paths: ['shared.ts', 'new.txt'] }])
  })

  test('closing a session while its turn is finishing never sweeps in pre-existing edits', async () => {
    let dirty = ['existing.txt']
    const { cli, commits } = fakeCli(() => dirty)
    const coordinator = createSessionBranchCoordinator({ cli: () => cli })
    await coordinator.begin({ sessionId: 'a', repoRoot: '/repo', title: 'Fix login' })
    await coordinator.turnStarted('a')
    await coordinator.observe('a', { sessionUpdate: 'tool_call', rawInput: { path: 'mine.ts' } })
    dirty = ['existing.txt', 'mine.ts']
    // The turn ends; its `but status` read is still pending when the session closes.
    const finishing = coordinator.observe('a', { sessionUpdate: 'prompt_response' })
    coordinator.end('a')
    expect(await finishing).toMatchObject({ kind: 'committed', paths: ['mine.ts'] })
    expect(commits).toEqual([{ branch: 'adea/fix-login', paths: ['mine.ts'] }])
  })

  test('a session resumed after a restart keeps its branch while GitButler has it', async () => {
    const { cli } = fakeCli(() => [])
    const applied: string[] = []
    const made: string[] = []
    const withBranches: ButCli = {
      ...cli,
      status: async (repo) => {
        const status = await cli.status(repo)
        const [stack] = twoBranches.stacks
        const [branch] = stack!.branches
        return {
          ...status,
          stacks: [{ ...stack!, branches: applied.map((name) => ({ ...branch!, name })) }],
        }
      },
      branchNew: async (_repo, name) => {
        applied.push(name)
        made.push(name)
        return { branch: name }
      },
    }
    const path = join(tempDir(), 'gitbutler', 'sessions.json')
    const start = () =>
      createSessionBranchCoordinator({ cli: () => withBranches, saved: createSavedBranches(path) })
    const session = { sessionId: 'a', repoRoot: '/repo', title: 'Fix login' }
    await start().begin(session)
    expect(await start().begin(session)).toMatchObject({ branch: 'adea/fix-login' })
    // Another session of that title gets its own.
    expect(await start().begin({ ...session, sessionId: 'b' })).toMatchObject({
      branch: 'adea/fix-login-2',
    })
    // A branch that was merged or removed since is made anew.
    applied.length = 0
    expect(await start().begin(session)).toMatchObject({ branch: 'adea/fix-login' })
    expect(made).toEqual(['adea/fix-login', 'adea/fix-login-2', 'adea/fix-login'])
    // A file that cannot be read is no reason to refuse the session a branch.
    writeFileSync(path, '{')
    expect(await start().begin(session)).toMatchObject({ branch: 'adea/fix-login-2' })
  })

  test('a title whose branch exists but is not applied gets the next free name', async () => {
    const { cli } = fakeCli(() => [])
    const asked: string[] = []
    const coordinator = createSessionBranchCoordinator({
      cli: () => ({
        ...cli,
        branchNew: async (_repo, name) => {
          asked.push(name)
          // What 0.23.2 answers; `but status` lists applied branches only.
          if (name === 'adea/fix-tests')
            throw new ButCliError(
              'but_failed',
              'but branch failed (exit 1)',
              `Error: A branch named '${name}' exists but is not applied`
            )
          if (name === 'adea/broken') throw new ButCliError('but_failed', 'no', 'Error: no target')
          return { branch: name }
        },
      }),
    })
    expect(
      await coordinator.begin({ sessionId: 'a', repoRoot: '/repo', title: 'Fix tests' })
    ).toMatchObject({ branch: 'adea/fix-tests-2' })
    // Any other refusal is not a taken name.
    await expect(
      coordinator.begin({ sessionId: 'b', repoRoot: '/repo', title: 'Broken' })
    ).rejects.toThrow('no')
    expect(asked).toEqual(['adea/fix-tests', 'adea/fix-tests-2', 'adea/broken'])
  })

  test('claims on files that are no longer changed are dropped at turn end', async () => {
    let dirty: string[] = []
    const { cli, commits } = fakeCli(() => dirty)
    const coordinator = createSessionBranchCoordinator({ cli: () => cli })
    await coordinator.begin({ sessionId: 'a', repoRoot: '/repo', title: 'Fix login' })
    await coordinator.begin({ sessionId: 'b', repoRoot: '/repo', title: 'Add docs' })
    await coordinator.turnStarted('a')
    await coordinator.observe('a', { sessionUpdate: 'tool_call', rawInput: { path: 'x.ts' } })
    // a's edit was reverted before its turn ended.
    expect(await coordinator.observe('a', { sessionUpdate: 'prompt_response' })).toEqual({
      kind: 'nothing',
    })
    await coordinator.turnStarted('b')
    await coordinator.observe('b', { sessionUpdate: 'tool_call', rawInput: { path: 'x.ts' } })
    dirty = ['x.ts']
    expect(await coordinator.observe('b', { sessionUpdate: 'prompt_response' })).toMatchObject({
      kind: 'committed',
      paths: ['x.ts'],
    })
    expect(commits).toEqual([{ branch: 'adea/add-docs', paths: ['x.ts'] }])
  })
})

describe('repoRelative', () => {
  test('keeps names that only start with two dots and normalizes relative paths', () => {
    expect(repoRelative('/repo', '/repo/..config/x')).toBe('..config/x')
    expect(repoRelative('/repo', './src/../src/a.ts')).toBe('src/a.ts')
    expect(repoRelative('/repo', '/elsewhere/a.ts')).toBeUndefined()
    expect(repoRelative('/repo', '../a.ts')).toBeUndefined()
    expect(repoRelative('/repo', '/repo')).toBeUndefined()
  })
})

// The acceptance check: with the real GitButler CLI, two sessions in ONE checkout land commits on
// their own branches. Skipped where `but` isn't installed (CI runners).
const real = await detectGitButler()
const git = (cwd: string, ...args: string[]) => {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8' })
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`)
  return r.stdout
}
describe.skipIf(real.state !== 'installed')('real GitButler', () => {
  test('two parallel sessions land commits on their own branches in one checkout', async () => {
    if (real.state !== 'installed') return
    const root = tempDir()
    const remote = join(root, 'remote.git')
    const repo = join(root, 'repo')
    git(root, 'init', '-q', '--bare', '-b', 'main', remote)
    git(root, 'init', '-q', '-b', 'main', repo)
    git(repo, 'config', 'user.name', 'Adea Test')
    git(repo, 'config', 'user.email', 'test@example.invalid')
    writeFileSync(join(repo, 'README.md'), 'hi\n')
    git(repo, 'add', '.')
    git(repo, 'commit', '-qm', 'init')
    git(repo, 'remote', 'add', 'origin', remote)
    git(repo, 'push', '-q', '-u', 'origin', 'main')
    // `but` keeps its project list under $HOME/Library/Application Support; a scratch HOME keeps
    // this test's repositories out of the user's own GitButler app.
    const home = join(root, 'home')
    mkdirSync(home)
    const setup = spawnSync(real.path, ['config', 'target', 'origin/main'], {
      cwd: repo,
      encoding: 'utf8',
      env: { ...process.env, HOME: home },
    })
    expect(setup.status).toBe(0)

    const cli = createButCli({ binary: real.path, env: { HOME: home } })
    const coordinator = createSessionBranchCoordinator({ cli: () => cli })
    await coordinator.begin({ sessionId: 'one', repoRoot: repo, title: 'Session one' })
    await coordinator.begin({ sessionId: 'two', repoRoot: repo, title: 'Session two' })
    await coordinator.turnStarted('one')
    await coordinator.turnStarted('two')
    writeFileSync(join(repo, 'one.txt'), 'one\n')
    writeFileSync(join(repo, 'two.txt'), 'two\n')
    await edit(coordinator, 'one', 'one-1', join(repo, 'one.txt'))
    await edit(coordinator, 'two', 'two-1', join(repo, 'two.txt'))
    const [first, second] = await Promise.all([
      coordinator.observe('one', { sessionUpdate: 'prompt_response' }),
      coordinator.observe('two', { sessionUpdate: 'prompt_response' }),
    ])
    expect(first).toMatchObject({
      kind: 'committed',
      branch: 'adea/session-one',
      paths: ['one.txt'],
    })
    expect(second).toMatchObject({
      kind: 'committed',
      branch: 'adea/session-two',
      paths: ['two.txt'],
    })
    expect(git(repo, 'show', '--name-only', '--format=', 'adea/session-one').trim()).toBe('one.txt')
    expect(git(repo, 'show', '--name-only', '--format=', 'adea/session-two').trim()).toBe('two.txt')
    // Both sessions stayed in this one checkout: no worktrees were made.
    expect(git(repo, 'worktree', 'list').trim().split('\n')).toHaveLength(1)
  }, 60_000)
})

describe('the turn’s own hunks in a real checkout', () => {
  test('math.js: the person’s appended line stays out of the agent’s change', async () => {
    const repo = tempDir()
    const run = (...args: string[]) =>
      spawnSync('git', args, {
        cwd: repo,
        encoding: 'utf8',
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: 't',
          GIT_AUTHOR_EMAIL: 't@example.com',
          GIT_COMMITTER_NAME: 't',
          GIT_COMMITTER_EMAIL: 't@example.com',
        },
      })
    run('init', '-q')
    const committed = 'export const add = (a, b) => a + b\nexport const div = (a, b) => a / b\n'
    writeFileSync(join(repo, 'math.js'), committed)
    run('add', 'math.js')
    run('commit', '-q', '-m', 'init')
    // The person appends a line outside the agent; then the agent's turn changes div.
    const before = `${committed}// mine\n`
    writeFileSync(join(repo, 'math.js'), before)
    const snapshot = await nodeSessionFiles.read(repo, 'math.js')
    writeFileSync(join(repo, 'math.js'), before.replace('a / b', '(b === 0 ? NaN : a / b)'))
    const share = await turnShare(nodeSessionFiles, repo, 'math.js', snapshot)
    expect(share).toEqual({
      kind: 'split',
      after: `${committed.replace('a / b', '(b === 0 ? NaN : a / b)')}// mine\n`,
      agentOnly: committed.replace('a / b', '(b === 0 ? NaN : a / b)'),
    })
    // The same in a Latin-1 file: what is written for the commit and put back keeps its bytes.
    const latin1 = (text: string) => Buffer.from(text, 'latin1')
    writeFileSync(join(repo, 'été.txt'), latin1('thé\ncafé\n'))
    run('add', '.')
    run('commit', '-q', '-m', 'latin1')
    writeFileSync(join(repo, 'été.txt'), latin1('thé\ncafé\nà moi\n'))
    const text = await nodeSessionFiles.read(repo, 'été.txt')
    const edited = latin1('thé glacé\ncafé\nà moi\n')
    writeFileSync(join(repo, 'été.txt'), edited)
    const turn = await turnShare(nodeSessionFiles, repo, 'été.txt', text)
    if (turn.kind !== 'split') throw new Error(turn.kind)
    await nodeSessionFiles.write(repo, 'été.txt', turn.agentOnly)
    expect(readFileSync(join(repo, 'été.txt')).equals(latin1('thé glacé\ncafé\n'))).toBe(true)
    await nodeSessionFiles.write(repo, 'été.txt', turn.after)
    expect(readFileSync(join(repo, 'été.txt')).equals(edited)).toBe(true)
    // A file HEAD does not have is never split: it waits for the person.
    writeFileSync(join(repo, 'new.js'), 'x\n')
    expect(await turnShare(nodeSessionFiles, repo, 'new.js', 'y\n')).toEqual({ kind: 'none' })
    // A turn whose write came before its starting state was read commits as before.
    expect(await turnShare(nodeSessionFiles, repo, 'new.js', 'x\n')).toEqual({ kind: 'whole' })
  })
})

describe('the files a turn’s hunks are read from and written to', () => {
  test('a link, or a file below a linked folder, is neither read nor written', async () => {
    const outside = tempDir()
    const repo = tempDir()
    writeFileSync(join(outside, 'note.txt'), 'outside\n')
    symlinkSync(join(outside, 'note.txt'), join(repo, 'link.txt'))
    symlinkSync(outside, join(repo, 'folder'))
    const above = `../${basename(outside)}/note.txt`
    for (const path of ['link.txt', 'folder/note.txt', above]) {
      expect(await nodeSessionFiles.read(repo, path)).toBeNull()
      await expect(nodeSessionFiles.write(repo, path, 'changed\n')).rejects.toThrow()
    }
    expect(readFileSync(join(outside, 'note.txt'), 'utf8')).toBe('outside\n')
    writeFileSync(join(repo, 'own.txt'), 'a longer first text\n')
    await nodeSessionFiles.write(repo, 'own.txt', 'short\n')
    expect(await nodeSessionFiles.read(repo, 'own.txt')).toBe('short\n')
    expect(await nodeSessionFiles.read(repo, 'gone.txt')).toBeUndefined()
  })

  test('the committed text is read with the resolved git, not one of the repository', async () => {
    const repo = tempDir()
    mkdirSync(join(repo, 'tools'))
    writeFileSync(join(repo, 'tools', 'git'), '#!/bin/sh\nexit 1\n', { mode: 0o755 })
    writeFileSync(join(repo, 'a.md'), 'committed\n')
    git(repo, 'init', '-q')
    git(repo, 'add', 'a.md')
    git(repo, '-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qm', 'init')
    const savedPath = process.env.PATH
    process.env.PATH = `tools:${savedPath}`
    try {
      expect(await nodeSessionFiles.committed(repo, 'a.md')).toBe('committed\n')
    } finally {
      process.env.PATH = savedPath
    }
  })

  test('a link the person had changed before the turn stays uncommitted', async () => {
    const repo = tempDir()
    for (const name of ['a.md', 'b.md']) writeFileSync(join(repo, name), `${name}\n`)
    symlinkSync('a.md', join(repo, 'LINK.md'))
    git(repo, 'init', '-q')
    git(repo, 'add', '-A')
    git(repo, '-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qm', 'init')
    rmSync(join(repo, 'LINK.md'))
    symlinkSync('b.md', join(repo, 'LINK.md'))
    const before = await nodeSessionFiles.read(repo, 'LINK.md')
    writeFileSync(join(repo, 'LINK.md'), 'changed by the turn\n')
    for (const start of [before, undefined, 'text\n'])
      expect(await turnShare(nodeSessionFiles, repo, 'LINK.md', start)).toEqual({ kind: 'none' })
    // A file that is gone, or was not read in time, is committed as before.
    expect(await turnShare(nodeSessionFiles, repo, 'gone.md', 'text\n')).toEqual({ kind: 'whole' })
    expect(await turnShare(nodeSessionFiles, repo, 'a.md', undefined)).toEqual({ kind: 'whole' })
  })
})

describe('replaying a turn’s change on the committed file', () => {
  test('a file checked out with Windows line endings still gives the agent its change', async () => {
    const repo = mkdtempSync(join(tmpdir(), 'adea-gitbutler-crlf-'))
    try {
      const run = (...args: string[]) =>
        execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], {
          cwd: repo,
        })
      run('init', '-q')
      // What `core.autocrlf=true` does to every text file on Windows.
      writeFileSync(join(repo, '.gitattributes'), '*.js text eol=crlf\n')
      writeFileSync(join(repo, 'math.js'), 'one\r\ntwo\r\nthree\r\n')
      run('add', '-A')
      run('commit', '-qm', 'base')
      const mine = 'one\r\ntwo\r\nthree\r\nmine\r\n'
      writeFileSync(join(repo, 'math.js'), mine.replace('one', 'ONE'))
      expect(await turnShare(nodeSessionFiles, repo, 'math.js', mine)).toEqual({
        kind: 'split',
        after: 'ONE\r\ntwo\r\nthree\r\nmine\r\n',
        agentOnly: 'ONE\r\ntwo\r\nthree\r\n',
      })
      // An agent that rewrote the file with plain line feeds gets its change as well.
      const plain = mine.replaceAll('\r', '')
      writeFileSync(join(repo, 'math.js'), plain.replace('one', 'ONE'))
      expect(await turnShare(nodeSessionFiles, repo, 'math.js', plain)).toMatchObject({
        kind: 'split',
        agentOnly: 'ONE\ntwo\nthree\n',
      })
    } finally {
      rmSync(repo, { recursive: true, force: true })
    }
  })

  test('hunks land beside the person’s lines; one over them refuses', () => {
    const committed = 'a\nb\nc\nd\n'
    const before = 'a\nb\nc\nd\nmine\n'
    expect(replayChange(before, 'a\nB\nc\nd\nmine\n', committed)).toBe('a\nB\nc\nd\n')
    expect(replayChange(before, 'top\na\nb\nc\nd\nmine\n', committed)).toBe('top\na\nb\nc\nd\n')
    // A line added after only the person's lines has no place of its own in the committed file.
    expect(replayChange(before, `${before}end\n`, committed)).toBeUndefined()
    // The person changed b; the agent changed it again: not the agent's alone.
    expect(replayChange('a\nB\nc\nd\n', 'a\nBB\nc\nd\n', committed)).toBeUndefined()
    expect(replayChange(before, 'a\nb\nd\nmine\n', committed)).toBe('a\nb\nd\n')
    expect(replayChange('', 'x\n', '')).toBe('x\n')
  })

  test('random edits on either side keep the person’s lines out', () => {
    let seed = 7
    const rand = (n: number) => {
      seed = (seed * 1103515245 + 12345) % 2147483648
      return seed % n
    }
    for (let round = 0; round < 200; round++) {
      const base = Array.from({ length: 6 + rand(30) }, (_, i) => `line ${i}\n`)
      // The person changes the first half, the agent the second: they never touch the same line.
      const half = Math.floor(base.length / 2)
      const human = [...base]
      // At least one untouched line (`half`) always sits between the two.
      human.splice(rand(half - 1), rand(3), ...Array.from({ length: rand(3) }, (_, i) => `h${i}\n`))
      const offset = human.length - base.length
      const agentAt = half + 1 + rand(base.length - half - 1)
      const agent = [...human]
      const replaced = Math.min(rand(3), base.length - agentAt)
      const added = Array.from({ length: rand(3) }, (_, i) => `a${round}-${i}\n`)
      agent.splice(agentAt + offset, replaced, ...added)
      const expected = [...base]
      expected.splice(agentAt, replaced, ...added)
      const got = replayChange(human.join(''), agent.join(''), base.join(''))
      expect(got).toBe(expected.join(''))
    }
  })
})
