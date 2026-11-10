import { describe, expect, mock, test } from 'bun:test'
import type { GitButlerState } from '@adea-ai/types/dev-runtime'

const toasts: Array<{ kind: string; title: string; description?: string }> = []
void mock.module('@adea-ai/ui/components/ui/toast', () => ({
  toast: {
    success: (title: string, options?: { description?: string }) =>
      toasts.push({ kind: 'success', title, description: options?.description }),
    error: (title: string, options?: { description?: string }) =>
      toasts.push({ kind: 'error', title, description: options?.description }),
    show: () => 0,
  },
}))

const { gitButlerInstallSucceeded, trackGitButlerInstall, GITBUTLER_INSTALL_POLL_MS } =
  await import('../src/gitbutler/consent-card')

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

const settle = (rounds: number) =>
  new Promise((resolve) => setTimeout(resolve, GITBUTLER_INSTALL_POLL_MS * rounds + 50))

describe('GitButler install tracking', () => {
  test('success means idle with GitButler installed', () => {
    expect(gitButlerInstallSucceeded(installed)).toBe(true)
    expect(gitButlerInstallSucceeded(installing(40))).toBe(false)
    expect(gitButlerInstallSucceeded(base)).toBe(false)
  })

  test('an open card hears every state; a hidden install still announces its success', async () => {
    toasts.length = 0
    const heard: number[] = []
    const stop = trackGitButlerInstall(
      fakeClient([installing(30), installing(80), installed]),
      (s) => heard.push(s.install.state === 'installing' ? s.install.percent : 100)
    )
    await settle(1)
    expect(heard).toEqual([30])
    // "Hide": the card leaves; the poll continues and reports the outcome itself.
    stop()
    await settle(2)
    expect(heard).toEqual([30])
    expect(toasts).toEqual([
      {
        kind: 'success',
        title: 'GitButler 0.23.2 installed',
        description: 'Sessions now share one checkout, each on its own branch.',
      },
    ])
  })
})
