import { afterAll, afterEach, expect, mock, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register({ url: 'http://localhost/tasks' })

const { render } = await import('@solidjs/web')
const { createComponent, flush } = await import('solid-js')
const { Toaster } = await import('@adea-ai/ui/components/ui/toast')
const { remoteTaskActions } = await import('../src/lib/remote-tasks')
const { AddTask } = await import('../src/components/remote/tasks/add-task')

let answer: (() => void) | undefined
const create = mock(
  (_input: unknown) =>
    new Promise((resolve) => (answer = () => resolve({ task: { id: 't' }, started: true })))
)
Object.assign(remoteTaskActions, { create })

let dispose: (() => void) | undefined
const leave = () => {
  dispose?.()
  dispose = undefined
  document.body.innerHTML = ''
}
afterEach(() => {
  leave()
  create.mockClear()
})
afterAll(() => GlobalRegistrator.unregister())

const settle = async () => {
  await new Promise((resolve) => setTimeout(resolve, 5))
  flush()
}
const box = () => document.querySelector<HTMLInputElement>('input[aria-label="Add a task"]')!
const write = (text: string) => {
  box().value = text
  box().dispatchEvent(new Event('input', { bubbles: true }))
  flush()
}
const submit = async () => {
  document.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true }))
  await settle()
}
function open() {
  const host = document.createElement('div')
  document.body.append(host)
  const workspace = { id: 'w1', name: 'Home', agents: [], projects: [] }
  dispose = render(
    () =>
      createComponent(AddTask, {
        workspaces: [workspace],
        side: 'bottom',
        onAdded: () => undefined,
      }),
    host
  )
  flush()
}

test('a task half written is there again after looking at another page', async () => {
  open()
  write('Half a thou')
  leave()
  open()
  expect(box().value).toBe('Half a thou')

  await submit()
  answer?.()
  await settle()
  expect(box().value).toBe('')
})

test('the next task, begun while one is being added, stays', async () => {
  open()
  write('First')
  await submit()
  write('Second')
  answer?.()
  await settle()
  expect(box().value).toBe('Second')
  write('')
})

test('a task on its way is not added twice by leaving and coming back', async () => {
  open()
  write('Once')
  await submit()
  leave()
  open()
  await submit()
  expect(create).toHaveBeenCalledTimes(1)
  answer?.()
  await settle()
  expect(box().value).toBe('')
})

test('a task that could not be added says so on the page the person went to', async () => {
  open()
  write('Lost')
  let fail!: () => void
  create.mockImplementationOnce(
    () => new Promise((_resolve, reject) => (fail = () => reject(new Error('No answer'))))
  )
  await submit()
  leave()
  const host = document.createElement('div')
  document.body.append(host)
  dispose = render(() => createComponent(Toaster, {}), host)
  fail()
  await settle()
  expect(document.body.textContent).toContain('The task could not be added')
  // The words are still there to send again.
  open()
  expect(box().value).toBe('Lost')
  write('')
})
