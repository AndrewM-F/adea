import { beforeEach, describe, expect, mock, test } from 'bun:test'
import { ApiClientError } from '@adea-ai/api-client'
import type { AgentSummary, ChannelSummary, OpenedMessage, TaskSummary } from '@adea-ai/types'
import { taskOverviewItem } from '@adea-ai/workspace-ui/task-overview-model'
import type { MachineUsage } from '@adea-ai/workspace-ui/platform'

const refusal = (status: number) =>
  new ApiClientError('Refused', status, { error: { code: 'refused', message: 'Refused' } } as never)

const client = {
  listWorkspaces: mock(async () => [
    { id: 'wsp_1', name: 'Home' },
    { id: 'wsp_2', name: 'Work' },
    { id: 'wsp_3', name: 'Leaving', deletionPending: true },
  ]),
  listAgents: mock(async (_workspace: string): Promise<AgentSummary[]> => []),
  listChannels: mock(async (_workspace: string): Promise<ChannelSummary[]> => []),
  getReadState: mock(async () => ({ readState: [] })),
  listMessages: mock(
    async (
      _workspace: string,
      _channel: string,
      _page: { beforeSequence?: number }
    ): Promise<{ messages: OpenedMessage[]; nextBeforeSequence?: number }> => ({ messages: [] })
  ),
}
const hoursAgo = (hours: number) => new Date(Date.now() - hours * 3_600_000).toISOString()
const pages = (oldest: number) => (page: { beforeSequence?: number }) => ({
  messages: page.beforeSequence
    ? [message('m', 'octy.brief', 'Good morning', { createdAt: hoursAgo(oldest + 1) })]
    : [message('chat', undefined, 'Hi', { createdAt: hoursAgo(oldest) })],
  ...(page.beforeSequence ? {} : { nextBeforeSequence: 51 }),
})
let access: Record<string, string> = {}
void mock.module('../src/lib/remote-client', () => ({ remoteClient: () => client }))
void mock.module('../src/lib/remote-relay', () => ({
  connectRemoteWorkspace: async ({ id }: { id: string }) => access[id] ?? 'connected',
}))

const {
  agentAvailability,
  briefingText,
  latestBrief,
  loadRemoteBriefing,
  remoteUsageRows,
  scheduledChecks,
  taskActivity,
  tightestUsage,
  waitingTasks,
} = await import('../src/lib/remote-home')
const { loadRemoteAgents, loadRemoteConversations } = await import('../src/lib/remote-chat')
const { RemoteSignedOutError } = await import('../src/lib/remote-machines')

const NOW = Date.parse('2026-12-24T12:00:00.000Z')

const task = (id: string, extra: Partial<TaskSummary> = {}) =>
  ({
    id,
    title: `Task ${id}`,
    objective: '',
    lifecycleState: 'in_progress',
    priority: 'normal',
    conversation: {},
    createdAt: '2026-12-24T10:00:00.000Z',
    updatedAt: '2026-12-24T11:00:00.000Z',
    ...extra,
  }) as TaskSummary
const homeTasks = (tasks: TaskSummary[]) => tasks.map((entry) => taskOverviewItem(entry))
const agent = (id: string, extra: Partial<AgentSummary> = {}) =>
  ({
    id,
    name: id,
    lifecycleState: 'active',
    profile: { state: 'available' },
    ...extra,
  }) as AgentSummary
const message = (id: string, systemId: string | undefined, bodyText?: string, extra = {}) =>
  ({
    id,
    sender: systemId ? { kind: 'system', systemId } : { kind: 'human' },
    bodyText,
    createdAt: '2026-12-24T08:00:00.000Z',
    ...extra,
  }) as OpenedMessage

beforeEach(() => {
  access = {}
  client.listAgents.mockImplementation(async () => [])
  client.listChannels.mockImplementation(async () => [])
  client.listMessages.mockImplementation(async () => ({ messages: [] }))
})

describe('what Home counts', () => {
  test('resolved today is what was completed today, never what was cancelled', () => {
    const tasks = homeTasks([
      task('a'),
      task('b', { lifecycleState: 'completed' }),
      task('c', { lifecycleState: 'cancelled' }),
      task('d', { lifecycleState: 'completed', updatedAt: '2026-12-20T11:00:00.000Z' }),
    ])
    expect(taskActivity(tasks, NOW)).toEqual({ working: 1, needsInput: 0, resolvedToday: 1 })
  })

  test('the longest wait comes first', () => {
    const [first, second] = homeTasks([
      task('new', { updatedAt: '2026-12-24T11:30:00.000Z' }),
      task('old', { updatedAt: '2026-12-24T09:30:00.000Z' }),
    ]).map((entry) => ({ ...entry, status: 'needs_input' as const }))
    expect(waitingTasks([first!, second!]).map(({ id }) => id)).toEqual(['old', 'new'])
  })

  test('an agent on a task works, and an archived one is not counted', () => {
    const found = agentAvailability(
      [
        agent('octy'),
        agent('scout', { profile: { state: 'unavailable' } as unknown as AgentSummary['profile'] }),
        agent('gone', { lifecycleState: 'archived' }),
      ],
      homeTasks([task('a', { agentId: 'octy' })])
    )
    expect(found.active.map(({ id }) => id)).toEqual(['octy', 'scout'])
    expect(found.ready.map(({ id }) => id)).toEqual(['octy'])
    expect(found.working.map(({ id }) => id)).toEqual(['octy'])
  })

  test('a resolved task plans nothing', () => {
    expect(scheduledChecks(homeTasks([task('a', { lifecycleState: 'completed' })]))).toEqual([])
  })
})

describe('loading agents', () => {
  test('a workspace being deleted is not asked, and one that fails leaves the others', async () => {
    client.listAgents.mockImplementation(async (id) => {
      if (id === 'wsp_2') throw refusal(503)
      return [agent('octy')]
    })
    expect((await loadRemoteAgents()).map((entry) => entry.workspaceId)).toEqual(['wsp_1'])
    expect(client.listAgents.mock.calls.some(([id]) => id === 'wsp_3')).toBe(false)
  })

  test('nothing answering is a failure, not an account without agents', async () => {
    client.listAgents.mockImplementation(async () => Promise.reject(refusal(503)))
    await expect(loadRemoteAgents()).rejects.toThrow('No workspace answered')
  })

  test('an ended session says so', async () => {
    client.listAgents.mockImplementation(async () => Promise.reject(refusal(401)))
    await expect(loadRemoteAgents()).rejects.toBeInstanceOf(RemoteSignedOutError)
  })
})

const channel = (id: string) =>
  ({
    id,
    title: id,
    kind: 'group',
    lifecycleState: 'active',
    participants: [],
    version: 1,
    updatedAt: '2026-12-24T11:00:00.000Z',
  }) as unknown as ChannelSummary
const conversationIds = async () =>
  (await loadRemoteConversations()).map((entry) => entry.channelId).toSorted()

describe('loading conversations', () => {
  test('nothing answering is a failure, not an account without conversations', async () => {
    client.listChannels.mockImplementation(async () => Promise.reject(refusal(503)))
    await expect(loadRemoteConversations()).rejects.toThrow('No workspace answered')
  })

  test('a workspace that fails keeps the conversations it had', async () => {
    client.listAgents.mockImplementation(async () => [])
    client.listChannels.mockImplementation(async (id) => [channel(`${id}-chat`)])
    expect(await conversationIds()).toEqual(['wsp_1-chat', 'wsp_2-chat'])
    client.listChannels.mockImplementation(async (id) => {
      if (id === 'wsp_2') throw refusal(503)
      return []
    })
    expect(await conversationIds()).toEqual(['wsp_2-chat'])
  })
})

const leadChat = {
  id: 'chn_1',
  kind: 'direct_agent',
  agentId: 'octy',
  lifecycleState: 'active',
  title: 'Direct',
  createdAt: '2026-12-01T00:00:00.000Z',
} as unknown as ChannelSummary

describe('the briefing', () => {
  test('is the newest brief from Octy, never a person’s or a deleted message', () => {
    const found = latestBrief([
      message('old', 'octy.brief', 'Old'),
      message('new', 'octy.brief', 'New'),
      message('mine', undefined, 'octy.brief'),
      message('deleted', 'octy.brief', 'Gone', { deleted: true }),
      message('sealed', 'octy.brief'),
    ])
    expect(found?.id).toBe('new')
  })

  test('its escaped characters read as themselves', () => {
    // As the desktop writes one: a repository, an author and a title, escaped as Markdown.
    expect(
      briefingText(
        '**Waiting for your review (1)**\n\n- [web \\#10](https://localhost/10) from octo\\_cat'
      )
    ).toBe('Waiting for your review (1) web #10 from octo_cat')
    expect(
      briefingText(
        '- [api \\!3](https://localhost/3) Fix \\[login\\]\\(now\\) \\*fast\\* C\\:\\\\x'
      )
    ).toBe('api !3 Fix [login](now) *fast* C:\\x')
  })

  test('reads as one plain line', () => {
    expect(
      briefingText('## Morning\n\n**Two** tasks finished.\n- See [the plan](https://localhost/x)')
    ).toBe('Two tasks finished. See the plan')
    // A dash in a title is not a list's.
    expect(briefingText('- Fix sign-in - part 2\n- Then rest')).toBe(
      'Fix sign-in - part 2 Then rest'
    )
  })

  test('stays locked until a machine approves this browser, and nothing is read before', async () => {
    access = { wsp_1: 'needs_approval', wsp_2: 'needs_approval' }
    client.listMessages.mockClear()
    expect(await loadRemoteBriefing()).toEqual({ state: 'locked' })
    expect(client.listMessages).not.toHaveBeenCalled()
  })

  test('is found behind a busy day, without reading back past it', async () => {
    client.listAgents.mockImplementation(async () => [agent('octy', { isWorkspaceLead: true })])
    client.listChannels.mockImplementation(async (id) => (id === 'wsp_1' ? [leadChat] : []))
    client.listMessages.mockClear()
    client.listMessages.mockImplementation(async (_workspace, _channel, page) => pages(4)(page))
    expect(await loadRemoteBriefing()).toMatchObject({ brief: { text: 'Good morning' } })
    expect(client.listMessages.mock.calls.map(([, , page]) => page)).toEqual([
      { tail: true, limit: 50 },
      { beforeSequence: 51, limit: 50 },
    ])
    client.listMessages.mockClear()
    client.listMessages.mockImplementation(async (_workspace, _channel, page) => pages(30)(page))
    expect(await loadRemoteBriefing()).toEqual({ state: 'none' })
    expect(client.listMessages).toHaveBeenCalledTimes(1)
  })

  test('one that cannot be opened is a failure, not no brief yet', async () => {
    access = { wsp_1: 'no_machine' }
    client.listAgents.mockImplementation(async () => [agent('octy', { isWorkspaceLead: true })])
    client.listChannels.mockImplementation(async (id) => (id === 'wsp_1' ? [leadChat] : []))
    client.listMessages.mockImplementation(async () => ({
      messages: [message('sealed', 'octy.brief')],
    }))
    await expect(loadRemoteBriefing()).rejects.toThrow('could not be opened')
  })

  test('comes from the lead’s own conversation', async () => {
    access = { wsp_2: 'needs_approval' }
    client.listAgents.mockImplementation(async () => [agent('octy', { isWorkspaceLead: true })])
    client.listChannels.mockImplementation(async () => [leadChat])
    client.listMessages.mockImplementation(async () => ({
      messages: [message('m', 'octy.brief', 'Good morning')],
    }))
    expect(await loadRemoteBriefing()).toEqual({
      state: 'brief',
      brief: {
        workspaceId: 'wsp_1',
        channelId: 'chn_1',
        text: 'Good morning',
        createdAt: '2026-12-24T08:00:00.000Z',
      },
    })
  })
})

const account = (accountKey: string, usedPercent: number) => ({
  provider: 'claude',
  label: 'Claude',
  source: 'Sign-in',
  detected: true,
  connected: true,
  needsConsent: false,
  acceptsKey: false,
  hasKey: false,
  state: 'ok',
  windows: [{ id: '5h', label: '5-hour', usedPercent }],
  fetchedAt: '2026-12-24T11:59:00.000Z',
  identity: 'verified',
  accountKey: accountKey.repeat(32),
})
const machine = (id: string, accounts: unknown[]) =>
  ({
    machineId: id,
    name: id,
    status: 'ok',
    observedAt: '2026-12-24T11:59:00.000Z',
    accounts,
  }) as unknown as MachineUsage

test('usage counts one provider account once and puts the least left first', () => {
  const rows = remoteUsageRows(
    [
      machine('laptop', [account('a', 20)]),
      machine('studio', [account('a', 20), account('b', 90)]),
    ],
    NOW
  )
  expect(rows.flatMap(({ usage }) => usage)).toHaveLength(2)
  expect(tightestUsage(rows)?.percentLeft).toBe(10)
  expect(new Set(rows.flatMap(({ usage }) => usage.map(({ id }) => id))).size).toBe(2)
})
