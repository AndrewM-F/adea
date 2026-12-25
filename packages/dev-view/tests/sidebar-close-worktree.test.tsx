// #336 Q32 (omarchy recheck): with Worktree as the machine default, closing a session (its row's
// Archive, its tab's Close or ×, Alt+Shift+W) only archived the worktree. The session stayed listed
// as a row of its own and a tab, Settings › Archived sessions stayed empty, and closing that row
// again said "is not listed by the runtime yet". Every close path now closes the row's sessions.
//
// Andrew, Dec 11: closing a Worktree session's tab ends the session and keeps its worktree. The tab
// stays, muted; a click starts a new session in the worktree; its close button becomes a trash can
// that deletes the worktree (asking first only when it has uncommitted changes).
import { afterAll, afterEach, beforeEach, describe, expect, jest, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

import type { DevCommand, DevReply, Scope } from '@adea-ai/types/dev-runtime'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { createSignal } = await import('solid-js')
const { DevWorkspaceSidebar } = await import('../src/sidebar/dev-workspace-sidebar')
const { setDevSessionLayout } = await import('../src/layout/session-layout')
const { DEV_NAV_MARKS_STORAGE_KEY } = await import('../src/sidebar/nav-marks')
const { sessionLeafId } = await import('../src/sidebar/dev-nav-model')
const { pause, sidebarChunksLoaded } = await import('./until')
await sidebarChunksLoaded()

// Timers run on a fake clock that `pause` moves, so nothing here waits in real time.
beforeEach(() => {
  jest.useFakeTimers()
})
afterEach(() => {
  jest.useRealTimers()
})

afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const SCOPE: Scope = {
  accountId: '00000000-0000-4000-8000-000000000001',
  workspaceId: '00000000-0000-4000-8000-000000000002',
  runtimeNodeId: '00000000-0000-4000-8000-000000000003',
}
const PROJECT = '00000000-0000-4000-8000-0000000000a1'

const settle = () => pause(5)
const settleLong = async () => {
  for (let tick = 0; tick < 30; tick += 1) await settle()
}

type RuntimeOptions = {
  worktreeArchived?: boolean
  dirty?: boolean
  /** GitButler with Worktrees OFF: each session is a row of its own, over the main checkout. */
  worktreesOff?: boolean
  /** A session made before execution modes: the host records no mode, and no agent was prompted. */
  legacy?: boolean
  /**
   * The projection drops the archived session at once (its reload, not the close's own), so the
   * sidebar reads the worktrees while the host has the worktree archived, and the close lists it
   * again only a moment later.
   */
  projectionFollowsArchive?: boolean
}

/**
 * A runtime listing the checkout and the session's own worktree. Archiving the session archives
 * the worktree with it, as the host does; unarchiving lists it again.
 */
function fakeRuntime(options: RuntimeOptions = {}) {
  const operations: DevCommand[] = []
  const state = {
    worktreeArchived: options.worktreeArchived === true,
    worktreeGeneration: 1,
    sessionArchived: false,
    sessionGeneration: 1,
    worktreeDeleted: false,
    sessionCount: 1,
  }
  const worktree = () => ({
    id: 'wt-1',
    projectId: PROJECT,
    kind: 'managed',
    provenance: 'adea',
    repoId: 'repo-1',
    branchRef: 'refs/heads/adea/feature',
    generation: state.worktreeGeneration,
    version: 1,
    ...(state.worktreeArchived ? { archived: true } : {}),
  })
  const execute = async (command: DevCommand): Promise<DevReply> => {
    operations.push(command)
    const base = { schemaVersion: 1 as const, operation: command.operation, requestId: '' }
    const ok = (value: unknown) => ({ ...base, ok: true, value }) as DevReply
    const body = command.body as Record<string, unknown>
    switch (command.operation) {
      case 'dev.gitbutler.status':
        return ok({
          gitbutler: { state: 'missing' },
          testedVersion: '0.23.2',
          downloadMb: 60,
          install: { state: 'idle' },
          worktrees: options.worktreesOff !== true,
          worktreesLocked: false,
          consent: 'accepted',
          sessionBranches: [],
        })
      case 'dev.session.create':
        state.sessionCount += 1
        return ok({ id: `ses-${state.sessionCount}`, generation: 1 })
      case 'dev.worktree.list': {
        const items: unknown[] = [
          {
            id: 'wt-main',
            projectId: PROJECT,
            kind: 'primary',
            repoId: 'repo-1',
            headRef: 'refs/heads/main',
            generation: 1,
            version: 1,
          },
        ]
        if (!state.worktreeDeleted) items.push(worktree())
        const wanted = body.archived === true
        return ok({
          items: items.filter(
            (item) =>
              body.archived === undefined ||
              Boolean((item as { archived?: boolean }).archived) === wanted
          ),
        })
      }
      case 'dev.worktree.unarchive':
        if (body.expectedGeneration !== state.worktreeGeneration)
          return {
            ...base,
            ok: false,
            error: { code: 'stale_generation', message: 'moved', retryable: false },
          } as DevReply
        state.worktreeArchived = false
        state.worktreeGeneration += 1
        return ok(worktree())
      case 'dev.session.get':
        return ok({
          id: 'ses-1',
          generation: state.sessionGeneration,
          ...(options.legacy ? {} : { executionMode: 'worktree' }),
          hasActivity: false,
        })
      case 'dev.session.archive':
        state.sessionArchived = true
        state.sessionGeneration += 1
        // The host archives a Worktree session's own worktree with it.
        if (!state.worktreeArchived) {
          state.worktreeArchived = true
          state.worktreeGeneration += 1
        }
        return ok({ id: 'ses-1' })
      case 'dev.session.list':
        return ok({
          items: state.sessionArchived
            ? [
                {
                  id: 'ses-1',
                  generation: state.sessionGeneration,
                  worktreeId: 'wt-1',
                  state: 'archived',
                },
              ]
            : [],
        })
      case 'dev.git.status':
        return ok({
          worktreeId: 'wt-1',
          indexSha: 'x',
          entries: options.dirty ? [{ path: 'a.txt' }] : [],
          observedAt: '',
        })
      case 'dev.session.delete':
        state.worktreeDeleted = true
        return ok({ id: 'ses-1' })
      default:
        return ok({ items: [] })
    }
  }
  return { operations, state, runtime: { execute } }
}

async function mountSidebar(options: RuntimeOptions = {}) {
  localStorage.removeItem(DEV_NAV_MARKS_STORAGE_KEY)
  setDevSessionLayout('horizontal')
  const fake = fakeRuntime(options)
  const { operations, state } = fake
  const runtime = {
    execute: async (command: DevCommand): Promise<DevReply> => {
      // The worktree is listed again a moment after the session's archive.
      if (options.projectionFollowsArchive && command.operation === 'dev.worktree.unarchive')
        await new Promise((resolve) => setTimeout(resolve, 60))
      const reply = await fake.runtime.execute(command)
      if (options.projectionFollowsArchive && command.operation === 'dev.session.archive')
        setSessions([])
      return reply
    },
  }
  // The projection: the session leaves the live list once it is archived.
  const session = {
    id: 'ses-1',
    title: 'Feature',
    worktreeId: 'wt-1',
    state: 'active' as const,
    generation: 1,
    ...(options.legacy ? {} : { executionMode: 'worktree' as const }),
  }
  const [sessions, setSessions] = createSignal([session])
  const errors: string[] = []
  const announced: string[] = []
  const selected: (string | null)[] = []
  let tabs: { closeSelected(): boolean } | undefined
  const container = document.createElement('div')
  const tabsMount = document.createElement('div')
  document.body.append(container, tabsMount)
  const dispose = render(
    () => (
      <DevWorkspaceSidebar
        runtime={runtime as never}
        scope={SCOPE}
        bindings={[
          {
            id: PROJECT,
            name: 'App',
            repository: 'repo-1',
            repoIds: ['repo-1'],
            branch: 'main',
            source: 'local_repo',
            version: 1,
            sessions: sessions(),
          },
        ]}
        bindingsLoaded
        host={{
          activeWorkspaceId: SCOPE.workspaceId,
          projects: [{ id: PROJECT, name: 'App', sortOrder: 0 }],
        }}
        selectedProjectId={PROJECT}
        selectedSessionId="ses-1"
        compactOpen={false}
        onOpenChange={() => undefined}
        wideViewportAtLoad
        sessionTabsMount={tabsMount}
        onSelectSession={(_project, sessionId) => {
          selected.push(sessionId)
        }}
        onBindingsChanged={async () => {
          if (state.sessionArchived) setSessions([])
        }}
        registerSessionTabs={(api) => {
          tabs = api
        }}
        announce={(text) => {
          announced.push(text)
          if (text.includes('not listed') || text.includes('could not')) errors.push(text)
        }}
      />
    ),
    container
  )
  for (let tick = 0; tick < 10; tick += 1) await settle()
  return {
    operations,
    names: () => operations.map((command) => command.operation),
    state,
    errors,
    announced,
    selected,
    tabsMount,
    tabs: () => tabs,
    dispose: () => {
      dispose()
      container.remove()
      tabsMount.remove()
    },
  }
}

describe('closing a Worktree session tab keeps its worktree', () => {
  test('the session is archived, the worktree listed again, and the tab stays muted', async () => {
    const view = await mountSidebar()
    expect(view.tabsMount.querySelector('[data-dev-session-tab="wt-1"]')).not.toBeNull()
    expect(view.tabs()?.closeSelected()).toBe(true)
    await settleLong()
    expect(view.names()).toContain('dev.session.archive')
    // Never the worktree's own archive: the host archives it with the session, and it is kept.
    expect(view.names()).not.toContain('dev.worktree.archive')
    expect(view.names()).toContain('dev.worktree.unarchive')
    expect(view.state.worktreeArchived).toBe(false)
    expect(view.errors).toEqual([])
    expect(view.announced).toContain('adea/feature closed. Its worktree is kept.')
    // The tab stays, closed, with a trash can in place of its X.
    const wrap = view.tabsMount.querySelector('[data-dev-session-tab-closed]')
    expect(wrap).not.toBeNull()
    expect(wrap!.querySelector('[data-dev-session-tab="wt-1"]')).not.toBeNull()
    expect(wrap!.querySelector('[data-dev-session-tab-delete-worktree="wt-1"]')).not.toBeNull()
    // The tab no longer shows selected, so a click on it picks it.
    expect(view.selected).toContain(null)
    // It survives a reload: the closed tab is a stored mark.
    expect(localStorage.getItem(DEV_NAV_MARKS_STORAGE_KEY)).toContain('wt-1')
    view.dispose()
  })

  test('clicking a closed tab starts a new session in the same worktree', async () => {
    const view = await mountSidebar()
    view.tabs()?.closeSelected()
    await settleLong()
    const trigger = view.tabsMount.querySelector<HTMLElement>('[data-dev-session-tab="wt-1"]')!
    trigger.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, button: 0 }))
    trigger.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }))
    trigger.click()
    await settleLong()
    const create = view.operations.find((command) => command.operation === 'dev.session.create')
    expect(create).toBeDefined()
    expect((create!.body as { worktreeId?: string }).worktreeId).toBe('wt-1')
    view.dispose()
  })

  test('the trash can deletes a clean worktree at once, with the session that worked in it', async () => {
    const view = await mountSidebar()
    view.tabs()?.closeSelected()
    await settleLong()
    view.tabsMount
      .querySelector<HTMLElement>('[data-dev-session-tab-delete-worktree="wt-1"]')!
      .click()
    await settleLong()
    expect(view.names()).toContain('dev.git.status')
    expect(view.names()).toContain('dev.session.delete')
    expect(document.querySelector('[role="alertdialog"]')).toBeNull()
    expect(view.announced).toContain('adea/feature deleted.')
    expect(view.tabsMount.querySelector('[data-dev-session-tab="wt-1"]')).toBeNull()
    view.dispose()
  })

  test('a worktree with uncommitted changes asks first', async () => {
    const view = await mountSidebar({ dirty: true })
    view.tabs()?.closeSelected()
    await settleLong()
    view.tabsMount
      .querySelector<HTMLElement>('[data-dev-session-tab-delete-worktree="wt-1"]')!
      .click()
    await settleLong()
    expect(view.names()).not.toContain('dev.session.delete')
    expect(document.body.textContent).toContain('It has uncommitted changes.')
    view.dispose()
  })

  test('a session left on a worktree archived on its own closes too, with no "not listed"', async () => {
    const view = await mountSidebar({ worktreeArchived: true })
    expect(view.tabs()?.closeSelected()).toBe(true)
    await settleLong()
    expect(view.names()).toContain('dev.session.archive')
    expect(view.errors).toEqual([])
    view.dispose()
  })

  test('a session made before execution modes is archived, never deleted with its worktree', async () => {
    const view = await mountSidebar({ legacy: true })
    view.tabs()?.closeSelected()
    await settleLong()
    // Deleting the session would remove its worktree's folder from disk.
    expect(view.names()).not.toContain('dev.session.delete')
    expect(view.state.worktreeDeleted).toBe(false)
    expect(view.tabsMount.querySelector('[data-dev-session-tab-closed]')).not.toBeNull()
    view.dispose()
  })
})

describe('with Worktrees OFF (GitButler), a Worktree session tab closes the same way', () => {
  // Andrew, Dec 12: closing a worktree tab still looked like it cleaned the worktree up. With
  // Worktrees OFF each session is a row of its own (`session:<id>`), and those were archived with
  // their worktree: the tab went and no row was left to start a session in again.
  test('the tab stays muted as the worktree, and a click starts a session there', async () => {
    const view = await mountSidebar({ worktreesOff: true })
    const tabIds = [...view.tabsMount.querySelectorAll('[data-dev-session-tab]')].map((tab) =>
      tab.getAttribute('data-dev-session-tab')
    )
    expect(tabIds).toEqual([sessionLeafId('ses-1')])
    expect(view.tabs()?.closeSelected()).toBe(true)
    await settleLong()
    expect(view.names()).toContain('dev.session.archive')
    expect(view.names()).toContain('dev.worktree.unarchive')
    expect(view.names()).not.toContain('dev.session.delete')
    expect(view.state.worktreeArchived).toBe(false)
    expect(view.errors).toEqual([])
    const wrap = view.tabsMount.querySelector('[data-dev-session-tab-closed]')
    expect(wrap?.querySelector('[data-dev-session-tab="wt-1"]')).not.toBeNull()
    expect(wrap?.querySelector('[data-dev-session-tab-delete-worktree="wt-1"]')).not.toBeNull()
    const trigger = wrap!.querySelector<HTMLElement>('[data-dev-session-tab="wt-1"]')!
    trigger.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, button: 0 }))
    trigger.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }))
    trigger.click()
    await settleLong()
    const create = view.operations.find((command) => command.operation === 'dev.session.create')
    expect((create?.body as { worktreeId?: string } | undefined)?.worktreeId).toBe('wt-1')
    view.dispose()
  })
})

// Andrew, Dec 13: "When I close a worktree tab, instead of hiding that tab, just immediately
// disable it with the deletion button available. There's no reason to hide it first and then
// display it." With Worktrees OFF the closing session's row went before the worktree's row was
// listed; either way a read while the host had the worktree archived (the session's archive
// reloads the projection, which reads the worktrees again) took the tab away until the close
// listed the worktree again.
/** The closed tab is on show: muted, with its trash can. */
const closedTab = (tabsMount: HTMLElement) => {
  const wrap = tabsMount.querySelector('[data-dev-session-tab-closed]')
  return (
    wrap !== null &&
    wrap.querySelector('[data-dev-session-tab="wt-1"]') !== null &&
    wrap.querySelector('[data-dev-session-tab-delete-worktree="wt-1"]') !== null
  )
}

describe('a closed Worktree session tab is never hidden on its way to closed', () => {
  for (const worktreesOff of [false, true]) {
    test(`Worktrees ${worktreesOff ? 'OFF' : 'ON'}: closed at once, and every moment after`, async () => {
      const view = await mountSidebar({ worktreesOff, projectionFollowsArchive: true })
      expect(view.tabs()?.closeSelected()).toBe(true)
      await Promise.resolve()
      expect(closedTab(view.tabsMount)).toBe(true)
      const missing: number[] = []
      for (let tick = 0; tick < 40; tick += 1) {
        await settle()
        if (!closedTab(view.tabsMount)) missing.push(tick)
      }
      expect(missing).toEqual([])
      expect(view.names()).toContain('dev.worktree.unarchive')
      expect(view.state.worktreeArchived).toBe(false)
      expect(view.errors).toEqual([])
      view.dispose()
    })
  }
})
