// The payer gate for a task Octy is about to start: the chat turn's Confirm payer and Start, so a
// task added from the Tasks sidebar never spends before the person confirmed who pays.
import { afterAll, afterEach, describe, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { TaskSummary } from '@adea-ai/types'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { TaskPayerDialog, taskPayerDescription } = await import('../../src/task-payer-dialog')
const { until } = await import('./until')
const { QueryClient, QueryClientProvider } = await import('@tanstack/solid-query')

const mounted: (() => void)[] = []
afterEach(() => {
  for (const dispose of mounted.splice(0)) dispose()
  document.body.innerHTML = ''
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const request = {
  workspaceId: 'w',
  intentId: 'i1',
  task: {
    id: 't1',
    title: 'Write the release notes',
    workspaceId: 'w',
    creator: { kind: 'user', userId: 'me' },
  } as TaskSummary,
  funding: {
    state: 'ready',
    provider: 'opencode-go',
    providerModel: 'deepseek-v4.1-flash',
    authKind: 'api_key',
    fundingOwner: { displayName: 'Your key' },
  },
} as never

const client = {
  listWorkspaceMembers: async () => ({ members: [{ userId: 'ana', displayName: 'Ana' }] }),
} as never
const dialog = (
  asked: unknown,
  answers: boolean[] = [],
  privateContent?: { read: () => Promise<{ plaintext: string }> }
) => (
  <QueryClientProvider client={new QueryClient()}>
    <TaskPayerDialog
      client={client}
      currentUserId="me"
      privateContent={privateContent as never}
      request={asked as never}
      onAnswer={(value) => answers.push(value)}
    />
  </QueryClientProvider>
)
const show = (...args: Parameters<typeof dialog>) => {
  const host = document.createElement('div')
  document.body.append(host)
  mounted.push(render(() => dialog(...args), host))
}
const asking = (task: object, more: object = {}) => ({
  ...(request as object),
  task: { ...(request as { task: object }).task, ...task },
  ...more,
})
const requesterLine = () => document.querySelector('[data-task-requester]')?.textContent?.trim()
const requestText = () => document.querySelector('[aria-label="Request"]')?.textContent

const button = (name: string) =>
  [...document.querySelectorAll('button')].find((node) => node.textContent?.trim() === name)

describe('the task payer gate', () => {
  test('Start waits for Confirm payer, then answers yes once', async () => {
    const answers: boolean[] = []
    const host = document.createElement('div')
    document.body.append(host)
    mounted.push(render(() => dialog(request, answers), host))
    await until(() => Boolean(button('Start')))
    expect(document.body.textContent).toContain('Write the release notes')
    expect(document.body.textContent).toContain('Deepseek V4.1 Flash')
    expect(document.body.textContent).toContain('Your key · API key')
    expect(button('Start')!.disabled).toBe(true)
    button('Confirm payer')!.click()
    await until(() => button('Start')!.disabled === false)
    button('Start')!.click()
    expect(answers).toEqual([true])
  })

  test('Not now answers no', async () => {
    const answers: boolean[] = []
    const host = document.createElement('div')
    document.body.append(host)
    mounted.push(render(() => dialog(request, answers), host))
    await until(() => Boolean(button('Not now')))
    button('Not now')!.click()
    await until(() => answers.length > 0)
    expect(answers[0]).toBe(false)
  })

  test('the whole request is there to read, once', async () => {
    const objective = `Write them.\n${'Every change since the last release. '.repeat(60)}The end`
    show(asking({ objective }))
    await until(() => Boolean(button('Start')))
    expect(requestText()).toBe(objective)
    for (const dispose of mounted.splice(0)) dispose()
    document.body.innerHTML = ''
    show(asking({ objective: 'Write the release notes' }))
    await until(() => Boolean(button('Start')))
    expect(requestText()).toBeUndefined()
  })

  test('a private description is opened here, or said to be unreadable, and never sent', async () => {
    show(asking({ objectiveContentRefId: 'c1' }), [], {
      read: async () => ({ plaintext: 'Sealed words' }),
    })
    await until(() => requestText() === 'Sealed words')
    expect(document.body.textContent).toContain('Octy gets only the title.')
    for (const dispose of mounted.splice(0)) dispose()
    document.body.innerHTML = ''
    show(asking({ objectiveContentRefId: 'c1' }))
    await until(() => Boolean(requestText()))
    expect(requestText()).toContain('unavailable on this device')
  })

  test('a task or a check from someone else says who asked', async () => {
    show(asking({ creator: { kind: 'user', userId: 'ana' } }))
    await until(() => requesterLine() === 'Task created by Ana')
    for (const dispose of mounted.splice(0)) dispose()
    document.body.innerHTML = ''
    const followUp = { author: 'person', title: 'Look at the backup', scheduledByUserId: 'ana' }
    show(asking({}, { followUp }))
    await until(() => requesterLine() === 'Check scheduled by Ana')
    expect(requestText()).toBe('Look at the backup')
    for (const dispose of mounted.splice(0)) dispose()
    document.body.innerHTML = ''
    show(request)
    await until(() => Boolean(button('Start')))
    expect(requesterLine()).toBeUndefined()
  })

  test('a due check says so', () => {
    expect(taskPayerDescription({ ...(request as object), followUp: {} } as never)).toContain(
      'check'
    )
  })
})
