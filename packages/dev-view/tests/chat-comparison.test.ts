// Compare agents and models on one task (adea#402): the preview refuses what cannot run, every
// candidate gets its own worktree at the same exact commit and the same brief, a refused or failed
// launch is isolated and shown as such, a resumed launch retries only what did not start, and the
// evidence reads mark missing figures as missing instead of inventing them.
import { describe, expect, test } from 'bun:test'
import type { DevCommand, HarnessRun } from '@adea-ai/types/dev-runtime'

import type { AgentChoices } from '../src/chat/model/agent-switch'
import { ChatRuntimeError } from '../src/chat/model/commands'
import {
  candidateFailureLabel,
  cleanUpCandidate,
  launchComparison,
  planComparison,
  preferCandidate,
  readComparisonEvidence,
  stopCandidate,
  type ComparisonDeps,
} from '../src/chat/model/comparison'
import { createSessionLineageStore } from '../src/chat/model/session-lineage'
import type { ChatConversation, ConversationCreateInput } from '../src/chat/model/types'
import type { DevRuntimeService } from '../src/platform'

const scope = { accountId: 'account-a', workspaceId: 'workspace-a', runtimeNodeId: 'node-a' }
const choices: AgentChoices = {
  agentProfile: { id: 'profile-1', version: 3 },
  harnesses: [
    {
      installationId: 'claude-1',
      family: 'claude',
      name: 'Claude Code',
      acp: false,
      models: [
        { id: 'sonnet', displayName: 'Sonnet' },
        { id: 'opus', displayName: 'Opus' },
      ],
    },
    { installationId: 'codex-1', family: 'codex', name: 'Codex', acp: true, models: [] },
    { installationId: 'pi-1', family: 'pi', name: 'Pi', acp: true, models: [] },
  ],
}
const source: ChatConversation = {
  runtimeSessionId: 'session-src',
  scope,
  projectId: 'project-a',
  repoId: 'repo-a',
  worktreeId: 'worktree-src',
  title: 'Source',
  status: 'ready',
  archived: false,
  projection: 'structured',
  generation: 1,
  version: 1,
  draft: '',
  draftBlocks: [],
  events: [],
  retention: { maxEvents: 1000, complete: true },
}
const BRIEF = 'Add a retry with jitter to the uploader.\nKeep the public API.'

const memoryJournal = () => {
  const storage = new Map<string, string>()
  return createSessionLineageStore({
    getItem: (key) => storage.get(key) ?? null,
    setItem: (key, value) => void storage.set(key, value),
  })
}

const ok = (value: unknown) => ({ ok: true, value }) as never

function setup(failures: ReadonlyMap<string, ChatRuntimeError> = new Map()) {
  const commands: DevCommand[] = []
  const created: ConversationCreateInput[] = []
  const cancelled: string[] = []
  const archived: string[] = []
  const remaining = new Map(failures)
  let worktrees = 0
  const runs = new Map<string, HarnessRun[]>()
  const runtime = {
    execute: async (command: DevCommand) => {
      commands.push(command)
      switch (command.operation) {
        case 'dev.worktree.create':
          worktrees += 1
          return ok({ worktree: { id: `wt-${String(command.idempotencyKey)}` } })
        case 'dev.worktree.diffSummary':
          return ok(
            (command.body.worktreeIds as string[]).map((worktreeId, index) => ({
              worktreeId,
              added: 10 * (index + 1),
              removed: index,
              filesChanged: index + 1,
            }))
          )
        case 'dev.worktree.list':
          return ok({
            items: (['wt-cmp:0:worktree', 'wt-cmp:1:worktree', 'wt-cmp:2:worktree'] as const).map(
              (id) => ({
                id,
                generation: 1,
                projectId: 'project-a',
              })
            ),
          })
        case 'dev.git.status':
          return ok({
            worktreeId: command.body.worktreeId,
            headSha: 'h',
            indexSha: 'i',
            observedAt: 'now',
            entries:
              command.body.worktreeId === 'wt-cmp:0:worktree'
                ? [
                    {
                      path: { relativePath: 'src/uploader.ts' },
                      staged: ' ',
                      unstaged: 'M',
                      untracked: false,
                    },
                  ]
                : [],
          })
        case 'dev.session.list':
          return ok({
            items: [{ id: 'session-claude-1', generation: 2, worktreeId: 'wt-cmp:0:worktree' }],
          })
        case 'dev.session.delete':
          return ok({})
        case 'dev.session.history':
          return {
            ok: false,
            error: { code: 'unavailable', retryable: true, message: 'offline' },
          } as never
        default:
          throw new Error(`unexpected ${command.operation}`)
      }
    },
  } as unknown as DevRuntimeService
  const deps: ComparisonDeps = {
    runtime,
    journal: memoryJournal(),
    choices,
    now: () => new Date('2026-12-15T12:00:30Z'),
    model: {
      create: async (input) => {
        const failure = remaining.get(input.harnessInstallationId!)
        if (failure) {
          remaining.delete(input.harnessInstallationId!)
          throw failure
        }
        created.push(input)
        const id = `session-${input.harnessInstallationId}`
        runs.set(id, [
          {
            id: `run-${id}`,
            scope,
            runtimeSessionId: id,
            installationId: input.harnessInstallationId!,
            agentProfile: { id: 'profile-1', version: 3 },
            state: 'working',
            generation: 1,
            startedAt: '2026-12-15T12:00:00Z',
            version: 1,
          } as HarnessRun,
        ])
        return { ...source, runtimeSessionId: id, worktreeId: input.worktreeId }
      },
      attach: async (id) => ({ ...source, runtimeSessionId: id }),
      runs: async (id) => runs.get(id) ?? [],
      cancel: async (id, runId) => {
        cancelled.push(runId!)
        runs.set(
          id,
          (runs.get(id) ?? []).map((run) => ({ ...run, state: 'cancelled' as const }))
        )
        return source
      },
      archive: async (id) => {
        archived.push(id)
        return { ...source, runtimeSessionId: id, archived: true, generation: 2 }
      },
    },
  }
  const setRunState = (id: string, state: HarnessRun['state']) =>
    runs.set(
      id,
      (runs.get(id) ?? []).map((run) => ({ ...run, state }))
    )
  return { deps, commands, created, cancelled, archived, setRunState, worktrees: () => worktrees }
}

const plan = (overrides: Partial<Parameters<typeof planComparison>[0]> = {}) =>
  planComparison(
    {
      source,
      brief: BRIEF,
      candidates: [
        { installationId: 'claude-1', modelId: 'sonnet' },
        { installationId: 'codex-1' },
        { installationId: 'pi-1' },
      ],
      baseSha: 'feedface0123456789',
      ...overrides,
    },
    choices
  )

const problems = (overrides: Partial<Parameters<typeof planComparison>[0]>) => {
  const result = plan(overrides)
  return result.ok ? [] : result.problems
}

describe('planComparison', () => {
  test('previews the count, the exact commit, unknown cost and uncommitted changes', () => {
    const preview = plan({ dirtyEntries: 2 })
    if (!preview.ok) throw new Error(preview.problems.join())
    expect(preview.candidates).toHaveLength(3)
    expect(preview.notes.join('\n')).toContain(
      '3 candidates, each in a new worktree at feedface0123.'
    )
    expect(preview.notes.join('\n')).toContain('Cost is unknown')
    expect(preview.notes.join('\n')).toContain('2 uncommitted changes')
  })

  test('refuses too few, too many, repeated or unsupported candidates and a missing base', () => {
    expect(problems({ candidates: [{ installationId: 'codex-1' }] })).toContain(
      'Choose at least 2 candidates.'
    )
    expect(
      problems({
        candidates: [
          { installationId: 'claude-1' },
          { installationId: 'codex-1' },
          { installationId: 'pi-1' },
          { installationId: 'claude-1', modelId: 'opus' },
        ],
      })
    ).toContain('At most 3 candidates run at once on this machine.')
    expect(
      problems({ candidates: [{ installationId: 'codex-1' }, { installationId: 'codex-1' }] })
    ).toContain('Candidate 2 repeats an earlier candidate.')
    expect(
      problems({ candidates: [{ installationId: 'codex-1' }, { installationId: 'gone' }] })
    ).toContain('Candidate 2: that agent is not installed on this machine.')
    expect(problems({ baseSha: undefined })).toContain(
      'The commit this worktree is on could not be read.'
    )
    expect(problems({ brief: '  ' })).toContain('Write the task every candidate gets.')
  })
})

describe('launchComparison', () => {
  test('each candidate gets its own worktree at the same commit and the same brief', async () => {
    const { deps, commands, created } = setup()
    const preview = plan()
    if (!preview.ok) throw new Error('plan')
    const record = await launchComparison(deps, source, preview, 'cmp')
    const creates = commands.filter((command) => command.operation === 'dev.worktree.create')
    expect(creates.map((command) => command.body.baseRef)).toEqual([
      'feedface0123456789',
      'feedface0123456789',
      'feedface0123456789',
    ])
    expect(new Set(creates.map((command) => command.body.branchName)).size).toBe(3)
    expect(new Set(created.map((input) => input.worktreeId)).size).toBe(3)
    expect(created.every((input) => input.initialPrompt === BRIEF)).toBe(true)
    expect(created.map((input) => input.idempotencyKey)).toEqual([
      'cmp:0:session',
      'cmp:1:session',
      'cmp:2:session',
    ])
    expect(created[0]).toMatchObject({ modelId: 'sonnet', attachTerminal: true })
    expect(created[1]).toMatchObject({ harnessDefaultModel: true, attachTerminal: false })
    expect(record.candidates.every((candidate) => candidate.state === 'launched')).toBe(true)
    expect(deps.journal.comparisonsFor(scope, 'session-src').map((entry) => entry.id)).toEqual([
      'cmp',
    ])
    expect(deps.journal.comparisonsFor(scope, 'session-codex-1').map((entry) => entry.id)).toEqual([
      'cmp',
    ])
    expect(record.title).toBe('Add a retry with jitter to the uploader.')
  })

  test('a quota refusal and an unsupported harness are isolated and labelled; a resume retries only them', async () => {
    const { deps, created } = setup(
      new Map([
        [
          'codex-1',
          new ChatRuntimeError({
            code: 'limit_exceeded',
            retryable: false,
            message: 'Monthly budget reached.',
          }),
        ],
        [
          'pi-1',
          new ChatRuntimeError({
            code: 'capability_unavailable',
            retryable: false,
            message: 'Pi cannot start here.',
          }),
        ],
      ])
    )
    const preview = plan()
    if (!preview.ok) throw new Error('plan')
    const record = await launchComparison(deps, source, preview, 'cmp')
    expect(record.candidates.map((candidate) => candidate.state)).toEqual([
      'launched',
      'failed',
      'failed',
    ])
    expect(candidateFailureLabel(record.candidates[1]!)).toBe('Refused: Monthly budget reached.')
    expect(candidateFailureLabel(record.candidates[2]!)).toBe(
      'Not supported: Pi cannot start here.'
    )
    const resumed = await launchComparison(deps, source, preview, 'cmp')
    expect(resumed.candidates.map((candidate) => candidate.state)).toEqual([
      'launched',
      'launched',
      'launched',
    ])
    expect(created.map((input) => input.harnessInstallationId)).toEqual([
      'claude-1',
      'codex-1',
      'pi-1',
    ])
    // The failed candidates' worktrees were reused, not made again.
    expect(resumed.candidates[1]!.worktreeId).toBe(record.candidates[1]!.worktreeId)
  })
})

describe('comparison evidence and actions', () => {
  test('reads status, time and diff, marks missing usage and tests as not reported, and survives a failed read', async () => {
    const { deps } = setup(
      new Map([
        [
          'pi-1',
          new ChatRuntimeError({ code: 'spawn_failed', retryable: true, message: 'pi exited' }),
        ],
      ])
    )
    const preview = plan()
    if (!preview.ok) throw new Error('plan')
    const record = await launchComparison(deps, source, preview, 'cmp')
    const evidence = await readComparisonEvidence(deps, record)
    expect(evidence.map((item) => item.status)).toEqual(['working', 'working', 'failed'])
    expect(evidence[0]).toMatchObject({
      elapsedMs: 30_000,
      diff: { filesChanged: 1, added: 10 },
      changedPaths: ['src/uploader.ts'],
      dirty: true,
    })
    expect(evidence[0]!.usage).toBeUndefined()
    expect(evidence[0]!.tests).toBeUndefined()
    expect(evidence[1]!.dirty).toBe(false)
    expect(evidence[2]!.statusLabel).toBe('Did not start')
  })

  test('stopping one candidate leaves the others running; preferring only marks it', async () => {
    const { deps, cancelled } = setup()
    const preview = plan()
    if (!preview.ok) throw new Error('plan')
    const record = await launchComparison(deps, source, preview, 'cmp')
    await stopCandidate(deps, record, record.candidates[1]!)
    expect(cancelled).toEqual(['run-session-codex-1'])
    const evidence = await readComparisonEvidence(deps, record)
    expect(evidence.map((item) => item.status)).toEqual(['working', 'stopped', 'working'])
    const preferred = preferCandidate(deps.journal, record, 0)
    expect(preferred.preferredIndex).toBe(0)
    expect(deps.journal.comparison('cmp')?.preferredIndex).toBe(0)
    expect(preferCandidate(deps.journal, preferred, undefined).preferredIndex).toBeUndefined()
  })

  test('a comparison reopens from the journal after a restart', async () => {
    const storage = new Map<string, string>()
    const backing = {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => void storage.set(key, value),
    }
    const { deps } = setup()
    const preview = plan()
    if (!preview.ok) throw new Error('plan')
    await launchComparison(
      { ...deps, journal: createSessionLineageStore(backing) },
      source,
      preview,
      'cmp'
    )
    const reopened = createSessionLineageStore(backing)
    expect(
      reopened.comparison('cmp')?.candidates.map((candidate) => candidate.runtimeSessionId)
    ).toEqual(['session-claude-1', 'session-codex-1', 'session-pi-1'])
    expect(storage.values().next().value).not.toContain('jitter to the uploader.\nKeep')
  })
})

describe('finished candidates and clean up', () => {
  test('a candidate waiting at its prompt has finished; one its agent holds waits for the person', async () => {
    const { deps, setRunState } = setup()
    const preview = plan()
    if (!preview.ok) throw new Error('plan')
    const record = await launchComparison(deps, source, preview, 'cmp')
    setRunState('session-claude-1', 'awaiting_input')
    setRunState('session-codex-1', 'awaiting_approval')
    const evidence = await readComparisonEvidence(deps, record)
    expect(evidence.map((item) => item.statusLabel)).toEqual([
      'Finished',
      // An approval or the agent's own question: the run is `awaiting_approval` for both.
      'Waiting for you',
      'Working',
    ])
    expect(evidence[0]!.model).toBe('Sonnet')
  })

  test('clean up reads the changes first, refuses ones not reviewed, then removes the session', async () => {
    const { deps, commands, archived } = setup()
    const preview = plan()
    if (!preview.ok) throw new Error('plan')
    const record = await launchComparison(deps, source, preview, 'cmp')
    const candidate = record.candidates[0]!
    await expect(
      cleanUpCandidate(deps, record, candidate, { confirmedChanges: undefined })
    ).rejects.toThrow('uncommitted changes you have not reviewed')
    expect(archived).toEqual([])
    const cleaned = await cleanUpCandidate(deps, record, candidate, {
      confirmedChanges: ['src/uploader.ts'],
    })
    expect(archived).toEqual(['session-claude-1'])
    const operations = commands.map((command) => command.operation)
    expect(operations.at(-1)).toBe('dev.session.delete')
    expect(commands.at(-1)!.body).toMatchObject({
      runtimeSessionId: 'session-claude-1',
      expectedGeneration: 2,
    })
    expect(cleaned.candidates[0]!.cleanedAt).toBe('2026-12-15T12:00:30.000Z')
    const evidence = await readComparisonEvidence(deps, cleaned)
    expect(evidence[0]).toMatchObject({
      status: 'cleaned',
      statusLabel: 'Cleaned up',
      model: 'Sonnet',
    })
  })
})
