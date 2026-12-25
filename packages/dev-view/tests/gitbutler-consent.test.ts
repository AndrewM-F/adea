import { afterAll, afterEach, beforeEach, describe, expect, jest, mock, test } from 'bun:test'
import type { GitButlerState } from '@adea-ai/types/dev-runtime'
import { pause } from './until'

// Timers run on a fake clock that `pause` moves, so nothing here waits in real time.
beforeEach(() => {
  jest.useFakeTimers()
})
afterEach(() => {
  jest.useRealTimers()
})

// Bun's module mocks last for the whole `bun test` process, so a later file in the lane sees this
// toast module. Keep every real export and method, record only the tones the poll uses, and put
// the real module back once this file is done. The exports are copied before the mock goes in,
// because mocking patches the live module namespace in place.
const TOAST_MODULE = '@adea-ai/ui/components/ui/toast'
const realToastModule = { ...(await import('@adea-ai/ui/components/ui/toast')) }
const toasts: Array<{ kind: string; title: string; description?: string }> = []
const record =
  (kind: string) =>
  (title: string, options?: { description?: string }): number =>
    toasts.push({ kind, title, description: options?.description })
void mock.module(TOAST_MODULE, () => ({
  ...realToastModule,
  toast: {
    ...realToastModule.toast,
    success: record('success'),
    error: record('error'),
    warning: record('warning'),
    show: () => 0,
  },
}))
afterAll(() => {
  void mock.module(TOAST_MODULE, () => realToastModule)
})

const {
  gitButlerInstallOutdated,
  gitButlerInstallSucceeded,
  gitButlerPollDelay,
  trackGitButlerInstall,
  GITBUTLER_INSTALL_POLL_MS,
  GITBUTLER_INSTALL_POLL_MAX_MS,
} = await import('../src/gitbutler/consent-card')

const base: GitButlerState = {
  gitbutler: { state: 'missing' },
  testedVersion: '0.23.2',
  downloadMb: 60,
  install: { state: 'idle' },
  worktrees: true,
  worktreesLocked: false,
  consent: 'accepted',
  sessionBranches: [],
}
const installing = (percent: number): GitButlerState => ({
  ...base,
  install: { state: 'installing', phase: 'installing', percent },
})
const installed: GitButlerState = {
  ...base,
  gitbutler: {
    state: 'installed',
    version: '0.23.2',
    path: '/Applications/GitButler.app',
    channel: 'adea',
    supported: true,
  },
  worktrees: false,
}
/** An install that finished, but the `but` found is older than ADEA supports. */
const outdated: GitButlerState = {
  ...base,
  gitbutler: {
    state: 'installed',
    version: '0.22.4',
    path: '/usr/local/bin/but',
    channel: 'system',
    supported: false,
  },
}

function fakeClient(states: GitButlerState[]) {
  let index = 0
  const status = () => Promise.resolve(states[Math.min(index++, states.length - 1)]!)
  return {
    status,
    install: status,
    cancelInstall: status,
    skip: status,
    openApp: status,
  } as unknown as Parameters<typeof trackGitButlerInstall>[0]
}

// Waits for a polled outcome instead of a fixed number of poll intervals: a saturated CI runner
// delays the poll's timers well past their interval (an empty toast list after 2.4 s, Nov 13).
async function until(done: () => boolean, ms = GITBUTLER_INSTALL_POLL_MS * 20) {
  const deadline = Date.now() + ms
  while (!done() && Date.now() < deadline) await pause(10)
  expect(done()).toBe(true)
}

describe('GitButler install tracking', () => {
  test('success means idle with GitButler installed', () => {
    expect(gitButlerInstallSucceeded(installed)).toBe(true)
    expect(gitButlerInstallSucceeded(installing(40))).toBe(false)
    expect(gitButlerInstallSucceeded(base)).toBe(false)
  })

  test('an unsupported GitButler is not a success, and says it needs an update', () => {
    expect(gitButlerInstallSucceeded(outdated)).toBe(false)
    expect(gitButlerInstallOutdated(outdated)).toBe('GitButler 0.22.4 needs an update')
    expect(gitButlerInstallOutdated(installed)).toBeUndefined()
    expect(gitButlerInstallOutdated(installing(40))).toBeUndefined()
    expect(gitButlerInstallOutdated(base)).toBeUndefined()
  })

  test('a hidden install that leaves only an older GitButler warns instead of announcing it', async () => {
    toasts.length = 0
    const stop = trackGitButlerInstall(fakeClient([installing(60), outdated]))
    stop()
    await until(() => toasts.length > 0)
    expect(toasts).toEqual([
      { kind: 'warning', title: 'GitButler 0.22.4 needs an update', description: undefined },
    ])
  })

  test('an open card hears every state; a hidden install still announces its success', async () => {
    toasts.length = 0
    const heard: number[] = []
    const stop = trackGitButlerInstall(
      fakeClient([installing(30), installing(80), installed]),
      (s) => heard.push(s.install.state === 'installing' ? s.install.percent : 100)
    )
    // The first poll lands one interval after tracking starts, the next one interval later.
    await until(() => heard.length > 0)
    expect(heard).toEqual([30])
    // "Hide": the card leaves; the poll continues and reports the outcome itself.
    stop()
    await until(() => toasts.length > 0)
    expect(heard).toEqual([30])
    expect(toasts).toEqual([
      {
        kind: 'success',
        title: 'GitButler 0.23.2 installed',
        description: 'Sessions now share one checkout, each on its own branch.',
      },
    ])
  })

  test('failed reads back off exponentially to a cap instead of retrying at the steady rate', () => {
    expect(gitButlerPollDelay(0)).toBe(GITBUTLER_INSTALL_POLL_MS)
    expect(gitButlerPollDelay(1)).toBe(GITBUTLER_INSTALL_POLL_MS * 2)
    expect(gitButlerPollDelay(2)).toBe(GITBUTLER_INSTALL_POLL_MS * 4)
    expect(gitButlerPollDelay(5)).toBe(GITBUTLER_INSTALL_POLL_MAX_MS)
    expect(gitButlerPollDelay(40)).toBe(GITBUTLER_INSTALL_POLL_MAX_MS)
  })
})
