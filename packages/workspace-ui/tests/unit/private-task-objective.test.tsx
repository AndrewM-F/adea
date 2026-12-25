/** A sealed description stays on the card while the task around it changes. */
import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { TaskSummary } from '@adea-ai/types'

import type { PrivateContentResolver } from '../../src/platform'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { createSignal, flush } = await import('solid-js')
const { TaskObjective } = await import('../../src/private-task-objective')

let dispose: (() => void) | undefined
afterEach(() => {
  dispose?.()
  document.body.innerHTML = ''
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const settle = async () => {
  flush()
  await new Promise((resolve) => setTimeout(resolve, 0))
  flush()
}

const sealed = (version: number, objectiveContentRefId = 'content-1') =>
  ({ id: 'task-1', objectiveContentRefId, version, workspaceId: 'workspace-1' }) as TaskSummary

test('a changed task keeps its opened description, and a new sealed one is read', async () => {
  const reads: string[] = []
  const resolver = {
    read: async ({ contentId }: { contentId: string }) => {
      reads.push(contentId)
      return { plaintext: `Opened ${contentId}` }
    },
  } as unknown as PrivateContentResolver
  const [task, setTask] = createSignal(sealed(1))
  const root = document.createElement('div')
  document.body.append(root)
  dispose = render(() => <TaskObjective privateContent={resolver} task={task()} />, root)
  await settle()
  expect(root.textContent).toBe('Opened content-1')
  setTask(sealed(2))
  flush()
  expect(root.textContent).toBe('Opened content-1')
  await settle()
  expect(reads).toEqual(['content-1'])
  setTask(sealed(3, 'content-2'))
  await settle()
  expect(root.textContent).toBe('Opened content-2')
})
