import { afterAll, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()
const { render } = await import('@solidjs/web')
const { DevSessionLaunch } = await import('../src/components/dev-session-launch')
const { DevSessionChat } = await import('../src/components/dev-session-chat')
const { keepLaunchText, launchText, transcriptWindow } = await import('@adea-ai/dev-view/chat')
const { settingsApp } = await import('../../../packages/apps/src/settings/app')
const { until } = await import('../../../packages/dev-view/tests/until')

afterAll(async () => {
  await GlobalRegistrator.unregister()
})

test('a session with no harness to start names the settings page that lists harnesses', async () => {
  const scope = {
    accountId: '00000000-0000-4000-8000-000000000001',
    workspaceId: '00000000-0000-4000-8000-000000000002',
    runtimeNodeId: '00000000-0000-4000-8000-000000000003',
  }
  const host = document.createElement('div')
  document.body.append(host)
  const dispose = render(
    () => (
      <DevSessionLaunch
        client={{ getWorkspace: () => Promise.reject(new Error('offline')) } as never}
        runtime={
          {
            execute: async (command: { operation: string }) => ({
              schemaVersion: 1,
              operation: command.operation,
              requestId: 'fixture',
              observedAt: '2026-01-01T00:00:00.000Z',
              ok: true,
              value: { items: [], freshness: [] },
            }),
          } as never
        }
        model={{ launch: () => Promise.reject(new Error('unexpected launch')) } as never}
        conversation={{ runtimeSessionId: 'session', scope, archived: false } as never}
        workspaceId={scope.workspaceId}
        onLaunched={() => undefined}
        onShowTerminal={() => undefined}
      />
    ),
    host
  )
  try {
    await until(() => host.innerHTML.includes('No harness ready'), 'the launch screen’s reason')
    const page = /Settings › (\w+)/.exec(host.innerHTML)?.[1]
    const listed = settingsApp.settingsPages?.find((candidate) => candidate.id === 'machine-agents')
    expect(page).toBe(listed?.label)
  } finally {
    dispose()
    host.remove()
  }
})

const launchInput = (host: HTMLElement) =>
  host.querySelector<HTMLTextAreaElement>('[data-dev-session-launch] textarea')

// Dev view starts a new session's agent in its first terminal by itself, seconds after the screen
// opens: what was typed meanwhile used to go with the launch screen.
test("text typed before the agent started goes on in the chat's composer", async () => {
  const scope = {
    accountId: '00000000-0000-4000-8000-000000000001',
    workspaceId: '00000000-0000-4000-8000-000000000012',
    runtimeNodeId: '00000000-0000-4000-8000-000000000003',
  }
  const opened = {
    runtimeSessionId: 'session-typed',
    scope,
    projectId: 'project',
    repoId: 'repo',
    worktreeId: 'worktree',
    title: 'New session',
    status: 'ready',
    archived: false,
    projection: 'structured',
    generation: 1,
    version: 1,
    draft: '',
    draftBlocks: [],
    events: [],
    retention: { maxEvents: 1_000, complete: true },
  }
  let current: Record<string, unknown> = opened
  const listeners = new Set<(runtimeSessionId: string) => void>()
  const model = {
    attach: async () => current,
    switchTo: () => current,
    openTranscript: async () => ({
      state: () =>
        transcriptWindow([], {
          runtimeSessionId: 'session-typed',
          generation: 2,
          fromSequence: '1',
          limit: 1_000,
        }),
      subscribe: () => () => {},
      deliveredThrough: () => undefined,
      loadOlder: async () => {},
      hasOlder: () => false,
      close: () => {},
    }),
    runState: async () => 'working' as const,
  }
  const modelHost = {
    get: () => model,
    restoreDraft: (_scope: unknown, conversation: unknown) => conversation,
    subscribeDrafts: (listener: (runtimeSessionId: string) => void) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    setDraft: (_scope: unknown, identity: { generation: number }, draft: unknown) => {
      if (identity.generation !== current.generation) return undefined
      const next = typeof draft === 'string' ? { text: draft, blocks: [] } : (draft as never)
      current = { ...current, draft: next['text'], draftBlocks: next['blocks'] }
      return current
    },
    draftRevision: () => 0,
    readingPosition: () => undefined,
    setReadingPosition: () => undefined,
    announceDraft: () => undefined,
  }
  const mount = (target: Record<string, unknown> = {}) => {
    const host = document.createElement('div')
    document.body.append(host)
    const dispose = render(
      () => (
        <DevSessionChat
          // The machine's harnesses are still being read: the composer takes text meanwhile.
          client={{ getWorkspace: () => new Promise(() => undefined) } as never}
          runtime={{ execute: () => new Promise(() => undefined) } as never}
          modelHost={modelHost as never}
          onSignIn={() => undefined}
          temporary={false}
          workspaceId={scope.workspaceId}
          target={{
            scope,
            projectId: 'project',
            runtimeSessionId: 'session-typed',
            ...target,
          }}
          onShowTerminal={() => undefined}
        />
      ),
      host
    )
    return {
      host,
      close: () => {
        dispose()
        host.remove()
      },
    }
  }
  const first = mount()
  await until(() => launchInput(first.host) !== null, 'the launch screen')
  const input = launchInput(first.host)!
  input.value = 'Fix the login pa'
  input.dispatchEvent(new InputEvent('input', { bubbles: true }))
  // Another session was looked at in between: the text is still here.
  first.close()
  const second = mount()
  try {
    await until(() => launchInput(second.host)?.value === 'Fix the login pa', 'the kept text')
    launchInput(second.host)!.focus()
    current = { ...current, status: 'active', generation: 2, activeHarnessRunId: 'run-1' }
    for (const announce of listeners) announce('session-typed')
    await until(
      () =>
        launchInput(second.host) === null &&
        second.host.querySelector('textarea')?.value === 'Fix the login pa',
      'the text in the chat'
    )
    expect(current.draft).toBe('Fix the login pa')
    // The keys follow the text.
    expect(document.activeElement).toBe(second.host.querySelector('[data-chat-composer] textarea'))
    expect(launchText('session-typed')).toBe('')
  } finally {
    second.close()
  }
  // Until the agent is known to be one chat follows, the launch screen stays: its terminal may take
  // the pane. A message sent meanwhile is on its way to that agent, not a second launch.
  keepLaunchText('session-typed', 'Fix the login page')
  const third = mount({ followsAgent: false })
  try {
    await until(() => launchInput(third.host)?.value === 'Fix the login page', 'the held screen')
    await new Promise((resolve) => setTimeout(resolve, 200))
    expect(launchText('session-typed')).toBe('Fix the login page')
    launchInput(third.host)!.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
    )
    await until(() => launchInput(third.host) === null, 'the chat')
    expect(launchText('session-typed')).toBe('')
  } finally {
    third.close()
  }
})
