import { afterAll, expect, jest, mock, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register({ url: 'http://localhost/tasks' })

let reads = 0
let answer: (() => void) | undefined
void mock.module('../src/lib/remote-client', () => ({
  remoteClient: () => ({
    listWorkspaces: () => {
      reads += 1
      return new Promise((resolve) => (answer = () => resolve([])))
    },
  }),
}))
const { createRoot, flush } = await import('solid-js')
const { useRemoteTasks } = await import('../src/lib/remote-tasks')

afterAll(() => GlobalRegistrator.unregister())

test('a read slower than the poll is left to finish', async () => {
  jest.useFakeTimers()
  try {
    let tasks!: ReturnType<typeof useRemoteTasks>
    const dispose = createRoot((stop) => {
      tasks = useRemoteTasks()
      return stop
    })
    flush()
    const first = answer!
    jest.advanceTimersByTime(65_000)
    first()
    for (let turn = 0; turn < 10; turn += 1) await Promise.resolve()
    flush()
    expect(tasks.state().data?.items).toEqual([])
    expect(tasks.state().loading).toBe(false)
    expect(reads).toBe(1)
    dispose()
  } finally {
    jest.useRealTimers()
  }
})
