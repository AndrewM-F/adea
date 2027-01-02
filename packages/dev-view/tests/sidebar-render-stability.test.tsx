// The Dev sidebar's unchanged refreshes and row menus at scale: an equal source rebuild keeps
// the previous source and every row's subscriptions, shared editor/terminal choices are resolved
// once, and a row's menu is cached until one of its inputs changes.
import { afterAll, afterEach, beforeEach, describe, expect, jest, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

import type { Scope } from '@adea-ai/types/dev-runtime'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { createSignal, flush } = await import('solid-js')
const { DevWorkspaceSidebar, sameDevNavSource } =
  await import('../src/sidebar/dev-workspace-sidebar')
const { buildDevNavSource } = await import('../src/sidebar/dev-nav-model')
const { stabilizeNavTree } = await import('@adea-ai/workspace-nav/model')
const { setDevSessionLayout } = await import('../src/layout/session-layout')
const { workspaceStore } = await import('@adea-ai/state')
const { pause, sidebarChunksLoaded } = await import('./until')
await sidebarChunksLoaded()

beforeEach(() => {
  jest.useFakeTimers()
  localStorage.clear()
})
afterEach(() => {
  jest.useRealTimers()
  document.body.innerHTML = ''
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const SCOPE: Scope = {
  accountId: '00000000-0000-4000-8000-000000000001',
  workspaceId: '00000000-0000-4000-8000-0000000000f1',
  runtimeNodeId: '00000000-0000-4000-8000-000000000003',
}
const WORKSPACE = SCOPE.workspaceId
const PROJECTS = 12
const PER_PROJECT = 84
const LEAF_COUNT = PROJECTS * (PER_PROJECT + 1)

type FixtureBinding = ReturnType<typeof makeBindings>[number]

function makeBindings() {
  return Array.from({ length: PROJECTS }, (_project, projectIndex) => {
    const id = `perf-p-${projectIndex}`
    const sessions = Array.from({ length: PER_PROJECT }, (_session, sessionIndex) => ({
      id: `${id}-s-${sessionIndex}`,
      title: `Session ${projectIndex}-${sessionIndex}`,
      worktreeId: `${id}-wt-${sessionIndex}`,
      state: sessionIndex % 7 === 0 ? ('ready' as const) : ('active' as const),
      generation: 1,
      badges:
        sessionIndex % 5 === 0
          ? { harness: 'idle' as const }
          : sessionIndex % 3 === 0
            ? { harness: 'working' as const }
            : undefined,
    }))
    const worktrees = [
      {
        id: `${id}-main`,
        projectId: id,
        kind: 'primary' as const,
        headRef: 'main',
        repoId: `perf-repo-${projectIndex}`,
        canonicalRoot: `/work/${id}`,
      },
      ...Array.from({ length: PER_PROJECT }, (_worktree, sessionIndex) => ({
        id: `${id}-wt-${sessionIndex}`,
        projectId: id,
        kind: 'managed' as const,
        branchRef: `feature/${projectIndex}/${sessionIndex}`,
        title: `Session ${projectIndex}-${sessionIndex}`,
        repoId: `perf-repo-${projectIndex}`,
        canonicalRoot: `/work/${id}-wt-${sessionIndex}`,
      })),
    ]
    return {
      id,
      name: `Project ${projectIndex}`,
      repository: `example/${id}`,
      repoIds: [`perf-repo-${projectIndex}`],
      branch: 'main',
      source: 'local_repo' as const,
      version: 0,
      sessions,
      worktrees,
    }
  })
}

const cloneBindings = (bindings: readonly FixtureBinding[]): FixtureBinding[] =>
  bindings.map((binding) => ({
    ...binding,
    sessions: binding.sessions.map((session) => ({ ...session })),
    worktrees: binding.worktrees!.map((worktree) => ({ ...worktree })),
  }))

const hostFor = (bindings: readonly FixtureBinding[]) => ({
  activeWorkspaceId: WORKSPACE,
  workspaces: [
    {
      id: WORKSPACE,
      name: 'Stability',
      logo: { kind: 'monogram' as const },
      accent: null,
      sortOrder: 0,
    },
  ],
  projects: bindings.map((binding, index) => ({
    id: binding.id,
    name: binding.name,
    sortOrder: index,
  })),
})

const runtime = { execute: async () => ({ ok: true, value: { items: [] } }) } as never
const hash = (value: string) => createHash('sha256').update(value).digest('hex')
const selectedLeaf = (container: HTMLElement) =>
  container.querySelector('[data-leaf-id][aria-selected="true"]')?.getAttribute('data-leaf-id') ??
  null

const menuText = () =>
  [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')]
    .map((item) => item.textContent)
    .join('\n')

function mountLarge(editor: Readonly<{ id: string; label: string }>) {
  const bindings0 = makeBindings()
  const [bindings, setBindings] = createSignal<readonly FixtureBinding[]>(bindings0)
  const [selectedProject, setSelectedProject] = createSignal(bindings0[0]!.id)
  const [selectedSession, setSelectedSession] = createSignal(bindings0[0]!.sessions[0]!.id)
  const container = document.createElement('div')
  document.body.appendChild(container)
  setDevSessionLayout('vertical')
  const priorGroupBy = workspaceStore.snapshot().sidebarGroupBy
  workspaceStore.getState().setSidebarGroupBy(WORKSPACE, 'project')
  const dispose = render(
    () => (
      <DevWorkspaceSidebar
        fixture
        runtime={runtime}
        bindings={bindings()}
        bindingsLoaded
        host={hostFor(bindings0) as never}
        selectedProjectId={selectedProject()}
        selectedSessionId={selectedSession()}
        compactOpen={false}
        onOpenChange={() => undefined}
        wideViewportAtLoad
        openInEditor={() => editor}
        onSelectSession={(projectId, sessionId) => {
          setSelectedProject(projectId)
          setSelectedSession(sessionId ?? '')
        }}
        onBindingsChanged={() => Promise.resolve()}
        announce={() => undefined}
      />
    ),
    container
  )
  flush()
  return {
    bindings0,
    container,
    setBindings,
    setSelectedProject,
    setSelectedSession,
    cleanup: () => {
      dispose()
      container.remove()
      workspaceStore.getState().restoreConventionalState({ sidebarGroupBy: priorGroupBy })
    },
  }
}

describe('the Dev sidebar render at 1,000+ sessions', () => {
  test('an unchanged refresh keeps the DOM, selection, row nodes and per-row menus', () => {
    let editorLabelReads = 0
    const editor = {
      id: 'cursor',
      get label() {
        editorLabelReads += 1
        return 'Cursor'
      },
    }
    const view = mountLarge(editor)
    try {
      expect(view.container.querySelectorAll('[data-leaf-id]')).toHaveLength(LEAF_COUNT)
      expect(selectedLeaf(view.container)).toBe(`${view.bindings0[0]!.id}-wt-0`)
      expect(editorLabelReads).toBeGreaterThan(0)
      // One shared editor lookup plus one menu compute per row on mount, not one per menu read.
      expect(editorLabelReads).toBeLessThanOrEqual(LEAF_COUNT + PROJECTS * 4)
      const before = view.container.innerHTML
      const beforeHash = hash(before)
      const selectedRow = view.container.querySelector<HTMLElement>(
        '[data-leaf-id][aria-selected="true"]'
      )!
      editorLabelReads = 0

      // A projection reload with new arrays but identical rows: no row re-derives its menu.
      view.setBindings(cloneBindings(view.bindings0))
      flush()
      expect(hash(view.container.innerHTML)).toBe(beforeHash)
      expect(editorLabelReads).toBe(0)
      expect(selectedLeaf(view.container)).toBe(`${view.bindings0[0]!.id}-wt-0`)
      expect(view.container.querySelector('[data-leaf-id][aria-selected="true"]')).toBe(selectedRow)

      // Selecting another session updates only the selection, no row menus.
      view.setSelectedProject(view.bindings0[5]!.id)
      view.setSelectedSession(view.bindings0[5]!.sessions[60]!.id)
      flush()
      expect(selectedLeaf(view.container)).toBe(`${view.bindings0[5]!.id}-wt-60`)
      expect(editorLabelReads).toBe(0)

      // Switching grouping remounts rows but reuses their menus; project row menus are few.
      editorLabelReads = 0
      workspaceStore.getState().setSidebarGroupBy(WORKSPACE, 'status')
      flush()
      expect(view.container.querySelectorAll('[data-leaf-id]')).toHaveLength(LEAF_COUNT)
      expect(selectedLeaf(view.container)).toBe(`${view.bindings0[5]!.id}-wt-60`)
      expect(editorLabelReads).toBeLessThanOrEqual(PROJECTS * 4)
      editorLabelReads = 0
      workspaceStore.getState().setSidebarGroupBy(WORKSPACE, 'project')
      flush()
      expect(view.container.querySelectorAll('[data-leaf-id]')).toHaveLength(LEAF_COUNT)
      expect(selectedLeaf(view.container)).toBe(`${view.bindings0[5]!.id}-wt-60`)
      expect(editorLabelReads).toBeLessThanOrEqual(PROJECTS * 4)
    } finally {
      view.cleanup()
    }
    // It counts work and never measures time. Three full mounts take 3 s alone, 8 s late in a full
    // run and 20 s on a busy 4 GB runner (test-suite job 19467701887).
  }, 60_000)

  test('source changes still propagate to hidden targets and visible rows', () => {
    let editorLabelReads = 0
    const editor = {
      id: 'cursor',
      get label() {
        editorLabelReads += 1
        return 'Cursor'
      },
    }
    const bindings0 = makeBindings().slice(0, 1)
    const [bindings, setBindings] = createSignal<readonly FixtureBinding[]>(bindings0)
    const [selectedSession, setSelectedSession] = createSignal(bindings0[0]!.sessions[0]!.id)
    const container = document.createElement('div')
    document.body.appendChild(container)
    const dispose = render(
      () => (
        <DevWorkspaceSidebar
          fixture
          runtime={runtime}
          bindings={bindings()}
          bindingsLoaded
          host={hostFor(bindings0) as never}
          selectedProjectId={bindings0[0]!.id}
          selectedSessionId={selectedSession()}
          compactOpen={false}
          onOpenChange={() => undefined}
          wideViewportAtLoad
          openInEditor={() => editor}
          onSelectSession={(projectId, sessionId) => {
            setSelectedSession(sessionId ?? '')
          }}
          onBindingsChanged={() => Promise.resolve()}
          announce={() => undefined}
        />
      ),
      container
    )
    try {
      flush()
      expect(editorLabelReads).toBeGreaterThan(0)
      const treeHash = hash(container.innerHTML)

      // A target field no leaf shows still replaces the source, so menus re-derive.
      editorLabelReads = 0
      setBindings(
        cloneBindings(bindings0).map((binding) => ({
          ...binding,
          worktrees: binding.worktrees!.map((worktree) =>
            worktree.id === `${binding.id}-wt-5`
              ? { ...worktree, canonicalRoot: '/work/moved' }
              : worktree
          ),
        }))
      )
      flush()
      expect(editorLabelReads).toBeGreaterThan(0)
      expect(hash(container.innerHTML)).toBe(treeHash)

      // A visible change reaches the row and keeps the selection.
      editorLabelReads = 0
      setBindings(
        cloneBindings(bindings0).map((binding) => ({
          ...binding,
          worktrees: binding.worktrees!.map((worktree) =>
            worktree.id === `${binding.id}-wt-5`
              ? { ...worktree, title: 'Renamed worktree' }
              : worktree
          ),
        }))
      )
      flush()
      expect(container.textContent).toContain('Renamed worktree')
      expect(selectedLeaf(container)).toBe(`${bindings0[0]!.id}-wt-0`)
      expect(editorLabelReads).toBeGreaterThan(0)
    } finally {
      dispose()
      container.remove()
    }
  })

  test('the shared editor choice updates every row menu when it changes', async () => {
    const [editorLabel, setEditorLabel] = createSignal('Cursor')
    const bindings0 = makeBindings().slice(0, 1)
    const container = document.createElement('div')
    document.body.appendChild(container)
    const row = () =>
      container.querySelector<HTMLElement>(`[data-leaf-id="${bindings0[0]!.id}-wt-0"]`)!
    const dispose = render(
      () => (
        <DevWorkspaceSidebar
          fixture
          runtime={runtime}
          bindings={bindings0}
          bindingsLoaded
          host={hostFor(bindings0) as never}
          selectedProjectId={bindings0[0]!.id}
          selectedSessionId={bindings0[0]!.sessions[0]!.id}
          compactOpen={false}
          onOpenChange={() => undefined}
          wideViewportAtLoad
          openInEditor={() => ({ id: 'cursor', label: editorLabel() })}
          onSelectSession={() => undefined}
          onBindingsChanged={() => Promise.resolve()}
          announce={() => undefined}
        />
      ),
      container
    )
    try {
      flush()
      row().dispatchEvent(
        new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 4, clientY: 4 })
      )
      await pause(20)
      flush()
      expect(menuText()).toContain('Open in Cursor')
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
      await pause(20)
      flush()
      setEditorLabel('Zed')
      flush()
      row().dispatchEvent(
        new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 4, clientY: 4 })
      )
      await pause(20)
      flush()
      expect(menuText()).toContain('Open in Zed')
      expect(menuText()).not.toContain('Open in Cursor')
    } finally {
      dispose()
      container.remove()
    }
  })
})

const input = (worktreeRoot: string, terminalId: string) => ({
  activeWorkspaceId: WORKSPACE,
  workspaces: [
    {
      id: WORKSPACE,
      name: 'Stability',
      logo: { kind: 'monogram' as const },
      accent: null,
      sortOrder: 0,
    },
  ],
  bindings: [
    {
      id: 'p',
      name: 'P',
      repository: 'repo-p',
      repoIds: ['repo-p'],
      branch: 'main',
      source: 'local_repo' as const,
      version: 1,
      sessions: [
        {
          id: 's-1',
          title: 'S',
          worktreeId: 'wt-1',
          state: 'active' as const,
          generation: 1,
          terminalId,
        },
      ],
    },
  ],
  worktrees: [
    {
      id: 'wt-1',
      projectId: 'p',
      kind: 'managed' as const,
      repoId: 'repo-p',
      branchRef: 'feature/one',
      canonicalRoot: worktreeRoot,
    },
  ],
  runs: [],
})

describe('sameDevNavSource', () => {
  test('equal stabilized rebuilds keep the source, and hidden target changes do not', () => {
    const first = buildDevNavSource(input('/work/one', 'term-1'))
    const equal = buildDevNavSource(input('/work/one', 'term-1'))
    expect(
      sameDevNavSource(first, {
        ...equal,
        tree: stabilizeNavTree(first.tree, equal.tree),
      })
    ).toBe(true)
    const moved = buildDevNavSource(input('/work/two', 'term-1'))
    expect(
      sameDevNavSource(first, {
        ...moved,
        tree: stabilizeNavTree(first.tree, moved.tree),
      })
    ).toBe(false)
    const terminal = buildDevNavSource(input('/work/one', 'term-2'))
    expect(
      sameDevNavSource(first, {
        ...terminal,
        tree: stabilizeNavTree(first.tree, terminal.tree),
      })
    ).toBe(false)
  })
})
