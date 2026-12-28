// Settings › Machines › Providers: signing in to Claude Code and Codex.
import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { recordedToasts, clearRecordedToasts } = await import('./toast-recorder')
const { render } = await import('@solidjs/web')
const { default: HarnessSignInsPane } = await import('../../src/harness-sign-ins-pane')
const { promisesSettled, until } = await import('./until')
type Connections = Parameters<typeof HarnessSignInsPane>[0]['connections']

let dispose: (() => void) | undefined
function mount(connections?: Record<string, unknown>) {
  const host = document.createElement('div')
  document.body.append(host)
  dispose = render(
    () => (
      <HarnessSignInsPane
        {...(connections ? { connections: connections as unknown as Connections } : {})}
      />
    ),
    host
  )
  return host
}
afterEach(() => {
  dispose?.()
  dispose = undefined
  document.body.innerHTML = ''
  clearRecordedToasts()
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const harness = (harnessId: string, displayName: string, auth = 'required') => ({
  harnessId,
  displayName,
  accountHosts: [],
  auth,
})
const found = (...availableHarnesses: unknown[]) => ({
  load: async () => ({ connections: { availableHarnesses } }),
})
const row = (harnessId: string) => document.querySelector(`[data-provider="${harnessId}"]`)
const signIn = (harnessId: string) => row(harnessId)?.querySelector('button')

test('each tool says whether it is signed in, can be, or is not installed', async () => {
  mount(found(harness('claude-code', 'Claude Code', 'ready')))
  await until(() => row('codex') !== null, 'the rows')
  expect(row('claude-code')!.textContent).toContain('Signed in')
  expect(signIn('claude-code')).toBeNull()
  expect(row('codex')!.textContent).toContain('Install Codex to sign in')
  expect(signIn('codex')).toBeNull()
})

test('a sign-in left in the browser can be started again, and only the last one counts', async () => {
  const waiting: { resolve: (value: unknown) => void; reject: (error: Error) => void }[] = []
  mount({
    ...found(harness('claude-code', 'Claude Code'), harness('codex', 'Codex')),
    signIn: () =>
      new Promise((resolve, reject) => {
        waiting.push({ resolve, reject })
      }),
  })
  await until(() => Boolean(signIn('codex')), 'both sign-ins')
  signIn('claude-code')!.click()
  await until(() => waiting.length === 1, 'the first sign-in')
  signIn('codex')!.click()
  await until(() => waiting.length === 2, 'the second sign-in')
  waiting[0]!.reject(new Error('another sign-in was started'))
  await promisesSettled()
  expect(recordedToasts).toEqual([])
  expect(row('codex')!.textContent).toContain('Finish signing in in your browser.')

  waiting[1]!.resolve({ availableHarnesses: [harness('codex', 'Codex', 'ready')] })
  await until(() => recordedToasts.length === 1, 'the toast')
  expect(recordedToasts[0]!.title).toBe('Signed in to OpenAI.')
  expect(row('codex')!.textContent).toContain('Signed in')
})

test('a tool installed while the page is open can be signed in to', async () => {
  let installed: unknown[] = []
  mount({ load: async () => ({ connections: { availableHarnesses: installed } }) })
  await until(() => row('claude-code') !== null, 'the rows')
  expect(signIn('claude-code')).toBeNull()
  installed = [harness('claude-code', 'Claude Code')]
  window.dispatchEvent(new Event('focus'))
  await until(() => Boolean(signIn('claude-code')), 'the Claude Code sign-in')
})

test('a browser says where providers are managed', () => {
  expect(mount().textContent).toContain('Manage providers in ADEA Desktop.')
})
