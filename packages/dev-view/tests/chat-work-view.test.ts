// What one turn shows at each output detail.
import { describe, expect, test } from 'bun:test'

import { changeSummaryTotals } from '@adea-ai/ui/components/composites/change-summary'
import { summarizeWork } from '@adea-ai/ui/components/composites/work-summary'

import type { ChatResult } from '../src/chat/model/results'
import {
  planTurnWork,
  turnWorkSpan,
  type WorkEntry,
  type WorkNode,
} from '../src/chat/model/work-view'

const text = (id: string, body: string): WorkEntry => ({
  type: 'text',
  id,
  key: id,
  text: body,
  source: 'message',
  truncated: false,
  failed: false,
  eventIds: [id],
})

const call = (
  id: string,
  name: string,
  input: unknown,
  phase: 'started' | 'completed' | 'failed' = 'completed'
): WorkEntry => ({
  type: 'call',
  id,
  key: id,
  call: {
    family: 'tool',
    callId: id,
    phase,
    name,
    input: { type: 'inline', text: JSON.stringify(input), truncated: false },
  },
  eventIds: [id],
  children: [],
})

const result = (id: string, value: ChatResult): WorkEntry => ({
  type: 'result',
  id,
  key: id,
  result: value,
  eventIds: [id],
})

const approval = (id: string): WorkEntry => ({
  type: 'approval',
  id,
  key: id,
  item: { id, role: 'approval', kind: 'approval.requested', label: 'Run rm -rf build?' },
})

const plan: ChatResult = {
  type: 'plan',
  planId: 'p',
  status: 'in_progress',
  items: [{ id: 'a', title: 'Read', status: 'completed' }],
}

const turn: readonly WorkEntry[] = [
  text('t1', 'Let me look.'),
  call('c1', 'Read', { file_path: 'src/a.ts' }),
  call('c2', 'Grep', { pattern: 'TODO' }),
  result('r1', plan),
  call('c3', 'Bash', { command: 'bun test' }),
  call('c4', 'Edit', { file_path: 'src/a.ts', old_string: 'a', new_string: 'b' }),
  approval('a1'),
  call('c5', 'Bash', { command: 'bun run lint' }, 'failed'),
  text('t2', 'Done: tests pass.'),
]

const shape = (nodes: readonly WorkNode[]): unknown[] =>
  nodes.map((node) => {
    switch (node.type) {
      case 'entry':
        return node.key
      case 'step':
        return `step:${node.key}${node.open ? ':open' : ''}`
      case 'group':
        return `group:${summarizeWork(node.work).phrase}`
      case 'fold':
        return { fold: summarizeWork(node.work).phrase, nodes: shape(node.nodes) }
      case 'changes': {
        const totals = changeSummaryTotals(node.files)
        return `changes:${totals.files} +${totals.additions} -${totals.deletions}`
      }
    }
  })

describe('planTurnWork', () => {
  test('minimal folds the work and keeps the answer and what every detail shows', () => {
    expect(shape(planTurnWork(turn, { detail: 'minimal', live: false }))).toEqual([
      {
        fold: 'Explored 1 file, 1 search, ran 1 command, edited 1 file',
        // What every detail shows stands outside the fold, so the steps around it are one run.
        nodes: ['t1', 'group:Explored 1 file, 1 search, ran 1 command, edited 1 file'],
      },
      'changes:1 +1 -1',
      'step:r1',
      'a1',
      'step:c5',
      't2',
    ])
  })

  test('standard shows interim prose and folds each run of steps into a summary line', () => {
    expect(shape(planTurnWork(turn, { detail: 'standard', live: false }))).toEqual([
      't1',
      'group:Explored 1 file, 1 search',
      'step:r1',
      'group:Ran 1 command, edited 1 file',
      'a1',
      'step:c5',
      'changes:1 +1 -1',
      't2',
    ])
  })

  test('detailed draws every step, opening failures', () => {
    expect(shape(planTurnWork(turn, { detail: 'detailed', live: false }))).toEqual([
      't1',
      'step:c1',
      'step:c2',
      'step:r1',
      'step:c3',
      'step:c4',
      'a1',
      'step:c5:open',
      't2',
    ])
  })

  test('a running turn says what it is doing now and opens the running command', () => {
    const running = [
      call('c1', 'Read', { file_path: 'a.ts' }),
      call('c2', 'Bash', { command: 'bun test' }, 'started'),
    ]
    const [fold] = planTurnWork(running, { detail: 'minimal', live: true })
    expect(fold).toMatchObject({
      type: 'fold',
      active: true,
      latest: { text: 'Running `bun test`' },
    })
    expect(shape(planTurnWork(running, { detail: 'detailed', live: true }))).toEqual([
      'step:c1',
      'step:c2:open',
    ])
    // What the turn changed is summed up once it is over.
    const edited = [turn[5]!, running[1]!]
    const changes = (live: boolean) =>
      planTurnWork(edited, { detail: 'standard', live }).filter((node) => node.type === 'changes')
    expect(changes(true)).toHaveLength(0)
    expect(changes(false)).toHaveLength(1)
    // Once the session stops, the command is not running any more.
    expect(planTurnWork(running, { detail: 'minimal', live: false })[0]).toMatchObject({
      active: false,
    })
  })

  test('a reported change set replaces the computed one; a host can leave the answer out', () => {
    const files: ChatResult = {
      type: 'files',
      changeSetId: 'x',
      files: [{ path: 'src/a.ts', change: 'modified' }],
    }
    const nodes = planTurnWork([...turn.slice(0, -1), result('f1', files), turn.at(-1)!], {
      detail: 'minimal',
      live: false,
      hideAnswer: true,
    })
    const flat = JSON.stringify(shape(nodes))
    expect(flat).not.toContain('changes:')
    expect(flat).toContain('step:f1')
    // The answer is the host's message; the prose between the steps stays.
    expect(flat).not.toContain('"t2"')
    expect(flat).toContain('"t1"')
  })

  test('a reply with no work is just the reply', () => {
    expect(shape(planTurnWork([text('t', 'Hi')], { detail: 'minimal', live: false }))).toEqual([
      't',
    ])
  })
})

describe('turnWorkSpan', () => {
  test('runs from the prompt to the last event', () => {
    const times: Record<string, string> = {
      c1: '2026-12-02T10:00:05Z',
      t2: '2026-12-02T10:02:14Z',
    }
    const span = turnWorkSpan(
      {
        user: { event: { occurredAt: '2026-12-02T10:00:00Z' } },
        entries: [turn[1]!, turn.at(-1)!],
      },
      (id) => times[id]
    )
    expect(span && span.end - span.start).toBe(134_000)
    expect(turnWorkSpan({ entries: [] }, () => undefined)).toBeUndefined()
  })
})
