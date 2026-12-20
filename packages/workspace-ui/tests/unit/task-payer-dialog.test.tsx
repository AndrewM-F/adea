// The payer gate for a task Octy is about to start: the chat turn's Confirm payer and Start, so a
// task added from the Tasks sidebar never spends before the person confirmed who pays.
import { afterAll, afterEach, describe, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { TaskSummary } from '@adea-ai/types'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { TaskPayerDialog, taskPayerDescription } = await import('../../src/task-payer-dialog')
const { until } = await import('./until')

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
  task: { id: 't1', title: 'Write the release notes' } as TaskSummary,
  funding: {
    state: 'ready',
    provider: 'opencode-go',
    providerModel: 'deepseek-v4.1-flash',
    authKind: 'api_key',
    fundingOwner: { displayName: 'Your key' },
  },
} as never

const button = (name: string) =>
  [...document.querySelectorAll('button')].find((node) => node.textContent?.trim() === name)

describe('the task payer gate', () => {
  test('Start waits for Confirm payer, then answers yes once', async () => {
    const answers: boolean[] = []
    const host = document.createElement('div')
    document.body.append(host)
    mounted.push(
      render(
        () => <TaskPayerDialog request={request} onAnswer={(value) => answers.push(value)} />,
        host
      )
    )
    await until(() => Boolean(button('Start')))
    expect(document.body.textContent).toContain('Write the release notes')
    expect(document.body.textContent).toContain('deepseek-v4.1-flash')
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
    mounted.push(
      render(
        () => <TaskPayerDialog request={request} onAnswer={(value) => answers.push(value)} />,
        host
      )
    )
    await until(() => Boolean(button('Not now')))
    button('Not now')!.click()
    await until(() => answers.length > 0)
    expect(answers[0]).toBe(false)
  })

  test('a due check says so', () => {
    expect(taskPayerDescription({ ...(request as object), followUp: {} } as never)).toContain(
      'check'
    )
  })
})
