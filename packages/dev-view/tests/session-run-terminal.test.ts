// Live cert 2026-11-27 (dev session): New session started Claude Code as a terminal program under
// Herdr Core, the project showed "1 running", and the Terminal view said "No terminal open. Start a
// new session." The harness terminal is bound to the run, never recorded as the session's primary
// terminal, so a pane that missed the launch's reply had nothing to show. The live run names it.
import { describe, expect, test } from 'bun:test'

import type { DevCommand, HarnessRun, PaneLeaf } from '@adea-ai/types/dev-runtime'

import { createLayoutState, listLeaves } from '../src/layout/operations'
import {
  afterTerminalEnded,
  endedRunOfPane,
  harnessAgentOfTerminal,
  liveAlongsideTerminals,
  liveRunTerminalId,
  paneToShowRunTerminal,
  placeRunningTerminals,
  readEndedAgent,
  readSessionAlongsideTerminals,
  readSessionRunTerminal,
  readTerminalHarnessAgent,
} from '../src/terminal/session-run-terminal'

const scope = { accountId: 'account-a', workspaceId: 'workspace-a', runtimeNodeId: 'node-a' }
const leaf = (id: string, resourceId?: string): PaneLeaf => ({
  kind: 'leaf',
  id,
  pane: 'terminal',
  ...(resourceId ? { resourceId } : {}),
})

describe('liveRunTerminalId', () => {
  test("names the session's live run's terminal", () => {
    for (const state of ['starting', 'working', 'awaiting_input', 'awaiting_approval'] as const)
      expect(
        liveRunTerminalId(
          [{ runtimeSessionId: 'session-a', state, terminalId: 'term-a' }],
          'session-a'
        )
      ).toBe('term-a')
  })

  test('an ended newest run, a run with no terminal, or another session names none', () => {
    expect(
      liveRunTerminalId(
        [
          { runtimeSessionId: 'session-a', state: 'completed', terminalId: 'term-b' },
          { runtimeSessionId: 'session-a', state: 'working', terminalId: 'term-a' },
        ],
        'session-a'
      )
    ).toBeUndefined()
    expect(
      liveRunTerminalId([{ runtimeSessionId: 'session-a', state: 'working' }], 'session-a')
    ).toBeUndefined()
    expect(
      liveRunTerminalId(
        [{ runtimeSessionId: 'session-b', state: 'working', terminalId: 'term-a' }],
        'session-a'
      )
    ).toBeUndefined()
  })
})

describe('readSessionRunTerminal', () => {
  test("asks for the session's runs and answers its live run's terminal", async () => {
    const sent: DevCommand[] = []
    const terminalId = await readSessionRunTerminal({
      scope,
      runtimeSessionId: 'session-a',
      execute: async (command) => {
        sent.push(command)
        return {
          ok: true,
          value: {
            items: [{ runtimeSessionId: 'session-a', state: 'starting', terminalId: 'term-a' }],
          },
        } as never
      },
    })
    expect(terminalId).toBe('term-a')
    expect(sent[0]?.operation).toBe('dev.harness.runs')
    expect(sent[0]?.body).toEqual({ runtimeSessionId: 'session-a', limit: 5 })
  })

  test('a refused or failed read names none', async () => {
    const refused = await readSessionRunTerminal({
      scope,
      runtimeSessionId: 'session-a',
      execute: async () => ({ ok: false, error: { code: 'unavailable' } }) as never,
    })
    expect(refused).toBeUndefined()
    const thrown = await readSessionRunTerminal({
      scope,
      runtimeSessionId: 'session-a',
      execute: async () => {
        throw new Error('gone')
      },
    })
    expect(thrown).toBeUndefined()
  })
})

describe('paneToShowRunTerminal', () => {
  test('the "No terminal open" pane shows the run terminal', () => {
    // A new session's pane: bound to nothing, and the session has no primary terminal.
    expect(paneToShowRunTerminal({ leaves: [leaf('dev-terminal')], terminalId: 'term-a' })).toBe(
      'dev-terminal'
    )
    expect(
      paneToShowRunTerminal({
        leaves: [leaf('dev-placeholder-1')],
        terminalId: 'term-a',
        primaryTerminalId: 'term-p',
      })
    ).toBe('dev-placeholder-1')
  })

  test('a pane that already shows it, or a session with a primary terminal, is left alone', () => {
    expect(
      paneToShowRunTerminal({
        leaves: [leaf('dev-terminal-2', 'term-a'), leaf('dev-terminal')],
        terminalId: 'term-a',
      })
    ).toBeUndefined()
    expect(
      paneToShowRunTerminal({
        leaves: [leaf('dev-terminal')],
        terminalId: 'term-a',
        primaryTerminalId: 'term-a',
      })
    ).toBeUndefined()
    expect(
      paneToShowRunTerminal({
        leaves: [leaf('dev-terminal')],
        terminalId: 'term-a',
        primaryTerminalId: 'term-p',
      })
    ).toBeUndefined()
  })
})

// Dec 2 feedback: a new session's default harness runs as its terminal's program, with no shell to
// report the command line, so the toolbar kept the terminal icon. The run bound to the terminal
// names the harness instead.
describe('harnessAgentOfTerminal', () => {
  const inventory = [
    { id: 'inst-claude', family: 'claude-code', displayName: 'Claude Code' },
    { id: 'inst-new', family: 'newcomer', displayName: 'Newcomer CLI' },
  ]

  test("names the agent of the live run bound to the terminal, by its installation's family", () => {
    expect(
      harnessAgentOfTerminal(
        [{ state: 'working', terminalId: 'term-a', installationId: 'inst-claude' }],
        inventory,
        'term-a'
      )
    ).toEqual({ id: 'claude-code', name: 'Claude Code' })
    // A family ADEA does not know keeps the host's name.
    expect(
      harnessAgentOfTerminal(
        [{ state: 'starting', terminalId: 'term-a', installationId: 'inst-new' }],
        inventory,
        'term-a'
      )
    ).toEqual({ id: 'newcomer', name: 'Newcomer CLI' })
  })

  test('a shell terminal, an ended run or an unlisted installation names none', () => {
    const run = { state: 'working', terminalId: 'term-a', installationId: 'inst-claude' } as const
    expect(harnessAgentOfTerminal([run], inventory, 'term-b')).toBeUndefined()
    expect(
      harnessAgentOfTerminal([{ ...run, state: 'completed' }], inventory, 'term-a')
    ).toBeUndefined()
    expect(harnessAgentOfTerminal([run], [], 'term-a')).toBeUndefined()
  })

  test('reads the runs, then the inventory only for a terminal a live run is bound to', async () => {
    const asked: string[] = []
    const execute = async (command: DevCommand) => {
      asked.push(command.operation)
      return command.operation === 'dev.harness.runs'
        ? ({
            ok: true,
            value: {
              items: [
                {
                  runtimeSessionId: 'session-a',
                  state: 'working',
                  terminalId: 'term-a',
                  installationId: 'inst-claude',
                },
              ],
            },
          } as never)
        : ({ ok: true, value: { items: inventory } } as never)
    }
    expect(
      await readTerminalHarnessAgent({
        execute,
        scope,
        runtimeSessionId: 'session-a',
        terminalId: 'term-a',
      })
    ).toEqual({ id: 'claude-code', name: 'Claude Code' })
    expect(asked).toEqual(['dev.harness.runs', 'dev.harness.inventory'])
    asked.length = 0
    expect(
      await readTerminalHarnessAgent({
        execute,
        scope,
        runtimeSessionId: 'session-a',
        terminalId: 'term-shell',
      })
    ).toBeUndefined()
    expect(asked).toEqual(['dev.harness.runs'])
    expect(
      await readTerminalHarnessAgent({
        execute: async () => {
          throw new Error('offline')
        },
        scope,
        runtimeSessionId: 'session-a',
        terminalId: 'term-a',
      })
    ).toBeUndefined()
  })
})

// Dec 2 feedback: a session always keeps a terminal, so a terminal that exited (a quit harness
// program, `exit` in a shell) never leaves an ended screen when the pane can start a shell.
test('an exited terminal gets a shell in its place whenever the pane can start one', () => {
  expect(afterTerminalEnded({ canStartShell: true })).toBe('shell')
  expect(afterTerminalEnded({ canStartShell: false })).toBe('ended')
})

// Dec 12: after a restart, a second agent's pane (Pi beside the session's own) showed its TUI with
// Chat UI on: Dev view knew it only from its launch's reply. The host's records name it again.
describe('liveAlongsideTerminals', () => {
  test("names the live runs started beside the session's own, by terminal", () => {
    expect(
      liveAlongsideTerminals(
        [
          { runtimeSessionId: 's1', state: 'awaiting_input', terminalId: 't-own' },
          { runtimeSessionId: 's1', state: 'working', terminalId: 't-pi', alongside: true },
          { runtimeSessionId: 's1', state: 'completed', terminalId: 't-old', alongside: true },
          { runtimeSessionId: 's2', state: 'working', terminalId: 't-other', alongside: true },
          { runtimeSessionId: 's1', state: 'working', alongside: true },
        ],
        's1'
      )
    ).toEqual(['t-pi'])
  })
})

const agyRun = (id: string, fields: Partial<HarnessRun>) =>
  ({ id, runtimeSessionId: 'session-a', installationId: 'inst-agy', ...fields }) as HarnessRun
const startedAtMinute = (minute: number) => `2026-12-22T08:0${minute}:00.000Z`
const executeRuns = (runs: readonly HarnessRun[]) => async (command: DevCommand) =>
  ({
    ok: true,
    value: {
      items:
        command.operation === 'dev.harness.runs'
          ? runs
          : [
              { id: 'inst-agy', family: 'antigravity', displayName: 'Antigravity' },
              { id: 'inst-claude', family: 'claude-code', displayName: 'Claude Code' },
            ],
    },
  }) as never

const liveBeside = (terminalId: string, installationId: string) =>
  agyRun(terminalId, { state: 'working', terminalId, installationId, alongside: true })

describe('the ended agent a pane can start again (adea#450)', () => {
  const ended = agyRun('own', {
    state: 'completed',
    terminalId: 'term-a',
    startedAt: startedAtMinute(1),
  })
  const pane = { runtimeSessionId: 'session-a', terminalId: 'term-a', agentPane: false }

  test('is the last run in its terminal, once that has ended', () => {
    expect(endedRunOfPane([ended], pane)?.id).toBe('own')
    const again = agyRun('again', {
      state: 'working',
      terminalId: 'term-a',
      startedAt: startedAtMinute(2),
    })
    expect(endedRunOfPane([again, ended], pane)).toBeUndefined()
    expect(endedRunOfPane([ended], { ...pane, terminalId: 'term-b' })).toBeUndefined()
  })

  test('is the session’s own last run where a shell took the agent pane', () => {
    const beside = agyRun('beside', {
      state: 'completed',
      terminalId: 'term-c',
      startedAt: startedAtMinute(3),
      alongside: true,
    })
    const agentPane = { ...pane, terminalId: 'term-shell', agentPane: true }
    expect(endedRunOfPane([beside, ended], agentPane)?.id).toBe('own')
    const live = agyRun('live', {
      state: 'working',
      terminalId: 'term-d',
      startedAt: startedAtMinute(4),
    })
    expect(endedRunOfPane([live, ended], agentPane)).toBeUndefined()
  })

  test('is not offered while another run holds its conversation', () => {
    const held = { ...ended, nativeConversationId: 'c-1' }
    const live = agyRun('live', {
      state: 'working',
      terminalId: 'term-b',
      startedAt: startedAtMinute(2),
      nativeConversationId: 'c-1',
    })
    expect(endedRunOfPane([live, held], pane)).toBeUndefined()
  })

  test('is named by its harness', async () => {
    const found = await readEndedAgent({ execute: executeRuns([ended]), scope, ...pane })
    expect(found?.agent).toEqual({ id: 'antigravity', name: 'Antigravity' })
    expect(found?.run.id).toBe('own')
  })

  test('a pane running an agent Chat UI cannot show is not restored to chat', async () => {
    expect(
      await readSessionAlongsideTerminals({
        execute: executeRuns([
          liveBeside('term-agy', 'inst-agy'),
          liveBeside('term-cc', 'inst-claude'),
        ]),
        scope,
        runtimeSessionId: 'session-a',
      })
    ).toEqual(['term-cc'])
  })
})

const place = (shown: PaneLeaf, terminalIds: string[], primaryTerminalId?: string, room = 8) => {
  let id = 10
  return listLeaves(
    placeRunningTerminals(createLayoutState<PaneLeaf>(shown), {
      terminalIds,
      primaryTerminalId,
      hasRoom: (count) => count < room,
      nextId: () => ++id,
      centerWidth: 1600,
    }).center
  ).map((pane) => pane.resourceId)
}

describe('placeRunningTerminals', () => {
  test('a default layout gets a pane for every agent still running', () => {
    expect(place(leaf('dev-terminal'), ['agent-a', 'agent-b', 'agent-c']).toSorted()).toEqual([
      'agent-a',
      'agent-b',
      'agent-c',
    ])
  })

  test('the primary terminal keeps its own pane while it runs', () => {
    expect(place(leaf('dev-terminal'), ['primary', 'agent-a'], 'primary')).toEqual([
      undefined,
      'agent-a',
    ])
  })

  test('a primary terminal that ended gives its pane to one that runs', () => {
    expect(place(leaf('dev-terminal'), ['agent-a'], 'ended')).toEqual(['agent-a'])
  })

  test('a terminal already shown is not shown twice, and a full layout takes no more', () => {
    expect(place(leaf('one', 'agent-a'), ['agent-a'])).toEqual(['agent-a'])
    expect(place(leaf('one', 'agent-a'), ['agent-a', 'agent-b'], undefined, 1)).toEqual(['agent-a'])
  })
})
