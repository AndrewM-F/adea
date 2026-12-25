import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { recordedTitles, clearRecordedToasts } = await import('./toast-recorder')

const { render } = await import('@solidjs/web')
const { BackgroundWorkCard } = await import('../../src/background-work-card')
type Service = import('../../src/platform').AutomationsService
type Hold = import('../../src/platform').BackgroundWorkHold

// The Background work card (adea#442): reads the hold, lists the scope before a pause applies,
// sends the revision it showed, and ends each change in a toast.

let dispose: (() => void) | undefined
afterEach(() => {
  clearRecordedToasts()
  dispose?.()
  document.body.innerHTML = ''
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})
const settle = async () => {
  for (let index = 0; index < 8; index += 1) await new Promise((resolve) => setTimeout(resolve, 0))
}

const WORKSPACE = '0b5c1f7e-2d3a-4b6c-8d9e-0f1a2b3c4d5e'
const octy = { id: 'agent-octy', name: 'Octy', isWorkspaceLead: true }
const on: Hold = { state: 'running', revision: 4, lead: true, finishing: 0 }

const findButton = (text: string) =>
  [...document.querySelectorAll('button')].find((entry) => entry.textContent?.trim() === text)

function mount(service: Partial<Service>) {
  const container = document.createElement('div')
  document.body.append(container)
  dispose = render(
    () => (
      <BackgroundWorkCard
        service={service as Service}
        workspaceId={WORKSPACE}
        agent={octy}
        sources={{ automationsOn: 2, eventStarts: 1 }}
      />
    ),
    container
  )
  const card = () => container.querySelector('section[aria-label="Background work"]')!
  return { container, button: findButton, card }
}

test('pause lists the scope first, then applies against the revision shown', async () => {
  const sent: unknown[] = []
  const { button, card } = mount({
    background: async () => on,
    setBackground: async (_workspace, agent, state, expectedRevision) => {
      sent.push({ agent, state, expectedRevision })
      return { ...on, state, revision: expectedRevision + 1, pausedAt: '2026-12-19T13:40:00Z' }
    },
  })
  await settle()
  expect(card().getAttribute('data-state')).toBe('on')
  expect(card().textContent).toContain('Background work on')
  button('Pause')!.click()
  await settle()
  const dialog = document.querySelector('[aria-label="Pause background work"]')!
  expect(dialog.textContent).toContain('Pause Octy’s background work?')
  expect(dialog.textContent).toContain('Your 2 automations that are on')
  expect(dialog.textContent).toContain('Starts from connector events')
  expect(dialog.textContent).toContain('Cards queued for Octy on Kanban')
  expect(dialog.textContent).toContain('Your messages to Octy')
  expect(dialog.textContent).toContain('Tasks already running (stop them in Tasks)')
  expect(sent).toEqual([])
  const confirm = [...dialog.querySelectorAll('button')].find(
    (entry) => entry.textContent?.trim() === 'Pause'
  )!
  confirm.click()
  await settle()
  expect(sent).toEqual([
    { agent: { id: 'agent-octy', lead: true }, state: 'paused', expectedRevision: 4 },
  ])
  expect(card().getAttribute('data-state')).toBe('paused')
  expect(recordedTitles()).toContain('Background work paused')
  expect(button('Resume')).toBeDefined()
  // "Since … · your messages still go through" is longer than a 416px sidebar's line: the detail
  // takes a second line instead of being cut off, and the title still never wraps.
  const detail = card().querySelector('[data-background-work-detail]')!
  expect(detail.textContent).toContain('your messages still go through')
  expect(detail.classList.contains('line-clamp-2')).toBe(true)
  expect(detail.classList.contains('truncate')).toBe(false)
  expect(detail.previousElementSibling?.classList.contains('truncate')).toBe(true)
})

test('Pause and Resume hand the keyboard focus to each other', async () => {
  let hold = on
  const { button, card } = mount({
    background: async () => hold,
    setBackground: async (_workspace, _agent, state, revision) => {
      hold = { ...on, state, revision: revision + 1 }
      return hold
    },
  })
  await settle()
  button('Pause')!.focus()
  button('Pause')!.click()
  await settle()
  const confirm = [
    ...document.querySelectorAll<HTMLButtonElement>('[aria-label="Pause background work"] button'),
  ].find((entry) => entry.textContent?.trim() === 'Pause')!
  confirm.focus()
  confirm.click()
  await new Promise((resolve) => setTimeout(resolve, 60))
  expect(card().getAttribute('data-state')).toBe('paused')
  expect(document.activeElement === button('Resume')).toBe(true)
  button('Resume')!.click()
  await new Promise((resolve) => setTimeout(resolve, 60))
  expect(card().getAttribute('data-state')).toBe('on')
  expect(document.activeElement === button('Pause')).toBe(true)
})

test('a stale resume is refused, toasted, and the latest hold is shown', async () => {
  let reads = 0
  const { button, card } = mount({
    background: async () => {
      reads += 1
      return reads === 1
        ? { ...on, state: 'paused', revision: 1 }
        : { ...on, state: 'paused', revision: 3 }
    },
    setBackground: async () => {
      throw new Error('AUTOMATION_BACKGROUND_REVISION_CONFLICT')
    },
  })
  await settle()
  button('Resume')!.click()
  await settle()
  expect(recordedTitles()).toContain('Changed on another device. Showing the latest.')
  expect(reads).toBe(2)
  expect(card().getAttribute('data-state')).toBe('paused')
})

test('finishing, waiting on host and unknown are shown as such', async () => {
  const finishing = mount({ background: async () => ({ ...on, state: 'paused', finishing: 2 }) })
  await settle()
  expect(finishing.card().getAttribute('data-state')).toBe('finishing')
  expect(finishing.card().textContent).toContain('2 runs finishing')
  dispose?.()
  document.body.innerHTML = ''

  const down = mount({
    background: async () => {
      throw new Error('pi_device_unavailable')
    },
  })
  await settle()
  expect(down.card().getAttribute('data-state')).toBe('waiting_on_host')
  expect(down.button('Pause')).toBeUndefined()
  dispose?.()
  document.body.innerHTML = ''

  const older = mount({})
  await settle()
  expect(older.card().getAttribute('data-state')).toBe('unknown')
  expect(older.card().textContent).toContain('Background work unknown')
})
