/**
 * The board beside the lead offers one choice: whether a task Octy finished waits in In review or
 * goes straight to Done. Without the lead (the web board) there is nothing to choose.
 */
import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { createSignal, flush } = await import('solid-js')
const { TaskBoard } = await import('../../src/task-board')
const { setTaskReviewRequired, taskReviewRequired } =
  await import('../../src/task-review-preference')

const mounted: (() => void)[] = []
afterEach(() => {
  for (const dispose of mounted.splice(0)) dispose()
  document.body.innerHTML = ''
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const settle = () => new Promise((resolve) => setTimeout(resolve, 0))
const noop = async () => undefined

function mountBoard(review?: Parameters<typeof TaskBoard>[0]['review']) {
  const root = document.createElement('div')
  document.body.append(root)
  mounted.push(
    render(
      () => (
        <TaskBoard
          agents={[]}
          busy={false}
          onArchive={noop}
          onAssign={noop}
          onCancel={noop}
          onComplete={noop}
          onCreate={noop}
          onDependencies={noop}
          onMoveProject={noop}
          onOpenConversation={() => undefined}
          onQueue={noop}
          onReview={noop}
          onSelect={() => undefined}
          onStart={noop}
          onUpdate={noop}
          projects={[]}
          review={review}
          selectedTaskId={null}
          tasks={[]}
        />
      ),
      root
    )
  )
  return root
}

const reviewSwitch = (root: HTMLElement) =>
  root.querySelector<HTMLInputElement>(
    'input[aria-label="Review first: Octy’s work waits for you before it is completed"]'
  )

test('the board beside the lead lets the person turn review off', async () => {
  const [required, setRequired] = createSignal(true)
  const changes: boolean[] = []
  const root = mountBoard({
    required,
    onChange: (next) => {
      changes.push(next)
      setRequired(next)
    },
  })
  await settle()
  const input = reviewSwitch(root)
  expect(input).not.toBeNull()
  expect(input!.checked).toBe(true)
  input!.click()
  await settle()
  expect(changes).toEqual([false])
})

test('a board without the lead offers no review choice', async () => {
  const root = mountBoard()
  await settle()
  expect(reviewSwitch(root)).toBeNull()
})

test('the choice is kept for this device and defaults to review', () => {
  const stored = new Map<string, string>()
  const before = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: (key: string) => stored.get(key) ?? null,
      setItem: (key: string, value: string) => stored.set(key, value),
    },
  })
  try {
    expect(taskReviewRequired()).toBe(true)
    setTaskReviewRequired(false)
    flush()
    expect(taskReviewRequired()).toBe(false)
    expect(stored.get('adea.task-review.v1')).toBe('off')
    setTaskReviewRequired(true)
    expect(stored.get('adea.task-review.v1')).toBe('on')
  } finally {
    if (before) Object.defineProperty(globalThis, 'localStorage', before)
    else Reflect.deleteProperty(globalThis, 'localStorage')
  }
})
