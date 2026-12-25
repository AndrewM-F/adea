// A job can outlive the turn that started it. No live turn names it then, so the views that list its
// Task read that turn's jobs: a question it asks later still shows as Needs input.
import { expect, mock, test } from 'bun:test'
import type { TaskSummary } from '@adea-ai/types'
import { readHomeLeadApprovals, recordOpenJobs } from '../src/lib/home-lead-read'
import { createRemoteTasksReader } from '../src/lib/remote-tasks'

const children = mock(async (_workspace: string, _intent: string): Promise<unknown> => ({}))
const job = (id: string, intentId: string, state: string, lifecycleState = 'in_progress') =>
  ({
    artifactRefs: [],
    conversation: { channelId: 'c1' },
    createdAt: '2026-12-24T10:00:00.000Z',
    dependencyIds: [],
    id,
    job: { intentId, delegationId: `dlg_${id}`, role: 'builder', state },
    kind: 'task',
    lifecycleState,
    priority: 'normal',
    title: id,
    updatedAt: '2026-12-24T10:00:00.000Z',
    version: 1,
    workspaceId: 'w1',
  }) as unknown as TaskSummary
const tasks = [
  job('running', 'int_1', 'running'),
  job('sibling', 'int_1', 'awaiting_input'),
  job('ended', 'int_2', 'completed', 'in_review'),
  job('settled', 'int_3', 'running', 'completed'),
]
const client = {
  listWorkspaces: async () => [{ id: 'w1', name: 'Home' }],
  listTasks: async () => tasks,
  listAgents: async () => [],
  listProjects: async () => [],
  getAwaitingLeadTurns: async () => ({ leadTurns: [] }),
  getActiveLeadTurns: async () => ({ leadTurns: [] }),
  getChannelLeadTurns: async () => ({ leadTurns: [] }),
  getLeadTurnChildren: children,
} as never

test.each([
  ['the desktop Home', () => readHomeLeadApprovals(client, 'w1', [], new Map(), tasks)],
  ['Octy', () => createRemoteTasksReader(() => client)()],
] as const)('%s reads the turn of a job still under way, once', async (_where, read) => {
  children.mockClear()
  await read()
  expect(children.mock.calls.map(([workspace, intent]) => [workspace, intent])).toEqual([
    ['w1', 'int_1'],
  ])
  // Jobs that cannot be read take nothing else away.
  children.mockImplementationOnce(async () => Promise.reject(new Error('Offline')))
  await read()
})

test('every turn with a job under way is read in time, however many there are', () => {
  const asked: string[] = []
  const reader = {
    getLeadTurnChildren: async (_workspace: string, intent: string) => void asked.push(intent),
  } as never
  const many = Array.from({ length: 60 }, (_, at) => job(`t${at}`, `turn-${at}`, 'running'))
  const read = (shown: readonly TaskSummary[]) => {
    asked.length = 0
    recordOpenJobs(reader, 'w-many', shown)
    return [...asked]
  }
  const rounds = [read(many), read(many), read(many)]
  expect(rounds.map(({ length }) => length)).toEqual([24, 24, 24])
  expect(new Set(rounds.flat()).size).toBe(60)
  // One that just started is not kept waiting, and the round goes on.
  expect(read([...many, job('new', 'turn-new', 'running')])[0]).toBe('turn-new')
})
