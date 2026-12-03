// Dec 2 feedback: the top bar's notifications are Home's Needs you in the shared side sheet, with
// each item's context and its actions in place: an approval is answered without opening its
// conversation, and anything else opens where it waits.
import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { NotificationsSheet, notificationAge } = await import('../../src/notifications-sheet')

let dispose: (() => void) | undefined
afterEach(() => {
  dispose?.()
  document.body.innerHTML = ''
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const settle = async () => {
  for (let index = 0; index < 5; index += 1) await new Promise((resolve) => setTimeout(resolve, 0))
}
const button = (name: string) =>
  [...document.querySelectorAll<HTMLButtonElement>('button')].find(
    (candidate) => candidate.getAttribute('aria-label') === name
  )

const NOW = Date.parse('2026-12-02T12:00:00Z')

test('ages read in one short unit', () => {
  expect(notificationAge(undefined, NOW)).toBeUndefined()
  expect(notificationAge('2026-12-02T11:59:40Z', NOW)).toBe('now')
  expect(notificationAge('2026-12-02T11:48:00Z', NOW)).toBe('12m')
  expect(notificationAge('2026-12-02T09:00:00Z', NOW)).toBe('3h')
  expect(notificationAge('2026-11-30T12:00:00Z', NOW)).toBe('2d')
})

test('an approval is answered in place; a waiting session opens', async () => {
  const answers: string[] = []
  const opened: string[] = []
  dispose = render(
    () => (
      <NotificationsSheet
        open
        onOpenChange={() => undefined}
        now={NOW}
        items={[
          {
            id: 'lead:d1:a1',
            who: 'Lead',
            title: 'Run the migration',
            detail: 'Release prep',
            need: 'Approval',
            since: '2026-12-02T11:55:00Z',
            choices: [
              { id: 'approve', label: 'Approve', primary: true },
              { id: 'deny', label: 'Deny' },
            ],
          },
          {
            id: 'session:s1',
            who: 'Terminal',
            title: 'Usage store refactor',
            detail: 'Waiting for approval · adea · main',
            need: 'Approval',
            choices: [],
          },
        ]}
        onAnswer={(id, choice) => answers.push(`${id}=${choice}`)}
        onOpenItem={(id) => opened.push(id)}
      />
    ),
    document.body
  )
  await settle()
  const text = document.body.textContent ?? ''
  expect(text).toContain('Notifications')
  expect(text).toContain('2 need you')
  expect(text).toContain('Lead · Release prep')
  expect(text).toContain('5m')
  // The terminal program's request has no answer channel here: it only opens.
  expect(button('Approve: Usage store refactor')).toBeUndefined()
  button('Open Usage store refactor')!.click()
  expect(opened).toEqual(['session:s1'])
  button('Approve: Run the migration')!.click()
  await settle()
  expect(answers).toEqual(['lead:d1:a1=approve'])
  // Answered items leave the list at once.
  expect(button('Approve: Run the migration')).toBeUndefined()
  expect(document.body.textContent ?? '').toContain('1 needs you')
})

test('nothing waiting reads All clear', async () => {
  dispose = render(
    () => <NotificationsSheet open onOpenChange={() => undefined} items={[]} />,
    document.body
  )
  await settle()
  expect(document.body.textContent ?? '').toContain('All clear')
})

test('a harness permission request answers in place, and leaves once the host drops it', async () => {
  const { createSignal } = await import('solid-js')
  const harness = {
    id: 'harness-approval:run-1:req-1',
    who: 'Claude Code',
    title: 'Run npm test',
    detail: 'Usage store refactor · adea · main',
    need: 'Approval',
    since: '2026-12-02T11:58:00Z',
    choices: [
      { id: 'approve', label: 'Approve', primary: true },
      { id: 'deny', label: 'Deny' },
    ],
  }
  const second = { ...harness, id: 'harness-approval:run-1:req-2', title: 'Edit src/app.ts' }
  const [items, setItems] = createSignal([harness, second])
  const answers: string[] = []
  dispose = render(
    () => (
      <NotificationsSheet
        open
        onOpenChange={() => undefined}
        now={NOW}
        items={items()}
        onAnswer={(id, choice) => answers.push(`${id}=${choice}`)}
      />
    ),
    document.body
  )
  await settle()
  const text = document.body.textContent ?? ''
  expect(text).toContain('Claude Code · Usage store refactor · adea · main')
  expect(text).toContain('2m')
  expect(button('Approve: Run npm test')).toBeDefined()
  expect(button('Open Run npm test')).toBeDefined()
  button('Deny: Run npm test')!.click()
  await settle()
  expect(answers).toEqual(['harness-approval:run-1:req-1=deny'])
  expect(button('Deny: Run npm test')).toBeUndefined()
  // The other request expired on the host: the next read no longer lists it.
  setItems([])
  await settle()
  expect(button('Approve: Edit src/app.ts')).toBeUndefined()
  expect(document.body.textContent ?? '').toContain('All clear')
})
