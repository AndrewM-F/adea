// Projection updates for the workspace tree at scale: changing one selection, refreshing leaf
// data, reordering by activity, collapsing and regrouping must update the same rows and the same
// projection with the same DOM, without re-running the whole tree for every row.
import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

import type { NavGroupMode, NavLeaf, NavProject } from '../../src/model'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { createSignal, flush } = await import('solid-js')
const { NavLeafTree } = await import('../../src/nav-leaf-tree')
const { createViewAdapter } = await import('../../src/adapters')
const { groupTree, stabilizeNavTree } = await import('../../src/model')

const disposers: Array<() => void> = []
afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose()
  document.body.innerHTML = ''
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const at = (minute: number) =>
  new Date(Date.UTC(2026, 11, 3, 10, 0) + minute * 60_000).toISOString()

let leafIdReads = 0
let projectIdReads = 0

function countedId<T extends { id: string }>(object: T, onRead: () => void): T {
  let id = object.id
  Object.defineProperty(object, 'id', {
    enumerable: true,
    configurable: true,
    get() {
      onRead()
      return id
    },
    set(next: string) {
      id = next
    },
  })
  return object
}

type CountedFixtureOptions = Readonly<{
  projects?: number
  leaves?: number
  patch?: (projectIndex: number, leafIndex: number) => Partial<NavLeaf> | undefined
}>

function buildProjects(options: CountedFixtureOptions = {}): NavProject[] {
  const projectCount = options.projects ?? 30
  const leafCount = options.leaves ?? 10
  return Array.from({ length: projectCount }, (_project, projectIndex) => {
    const projectId = `p-${String(projectIndex).padStart(3, '0')}`
    const leaves = Array.from({ length: leafCount }, (_leaf, leafIndex) => {
      const leafId = `${projectId}-l${leafIndex}`
      const leaf: NavLeaf = {
        id: leafId,
        kind: leafIndex === 0 ? 'checkout' : 'worktree',
        projectId,
        worktreeId: leafId,
        branchRef: leafIndex === 0 ? 'main' : `branch/${leafId}`,
        title: leafIndex % 2 ? `Session ${leafId}` : undefined,
        status: leafIndex % 4 === 1 ? 'running' : leafIndex % 4 === 2 ? 'needs_you' : 'idle',
        lastActivityAt: at(leafIndex * 10 + projectIndex),
        diff: leafIndex % 3 === 0 ? { added: leafIndex, removed: 0 } : undefined,
        ...options.patch?.(projectIndex, leafIndex),
      }
      return countedId(leaf, () => {
        leafIdReads += 1
      })
    })
    const project: NavProject = {
      id: projectId,
      name: `Project ${projectIndex}`,
      source: 'local_repo',
      sortOrder: projectIndex,
      leaves,
    }
    return countedId(project, () => {
      projectIdReads += 1
    })
  })
}

const treeOf = (projects: readonly NavProject[]) => ({
  activeWorkspaceId: 'w1',
  workspaces: [
    {
      id: 'w1',
      name: 'Home',
      logo: { kind: 'monogram' as const },
      accent: null,
      sortOrder: 0,
      projects,
    },
  ],
})

function stabilizeProjects(
  previous: readonly NavProject[],
  next: readonly NavProject[]
): readonly NavProject[] {
  return stabilizeNavTree(treeOf(previous) as never, treeOf(next) as never).workspaces[0]!
    .projects as readonly NavProject[]
}

type MountOptions = Readonly<{
  groupBy?: NavGroupMode
  selectedLeafId?: string | null
  selectedProjectId?: string | null
  projectsOnly?: boolean
  onSelectLeaf?: (leaf: NavLeaf, project: NavProject) => void
}>

function mount(initial: readonly NavProject[], options: MountOptions = {}) {
  const [projects, setProjects] = createSignal<readonly NavProject[]>(initial)
  const [groupBy, setGroupBy] = createSignal<NavGroupMode>(options.groupBy ?? 'project')
  const [selectedLeafId, setSelectedLeafId] = createSignal<string | null>(
    options.selectedLeafId ?? null
  )
  const [selectedProjectId, setSelectedProjectId] = createSignal<string | null>(
    options.selectedProjectId ?? null
  )
  const [collapsed, setCollapsed] = createSignal<ReadonlySet<string>>(new Set())
  const container = document.createElement('div')
  document.body.appendChild(container)
  disposers.push(
    render(
      () => (
        <NavLeafTree
          label="Projects"
          projects={projects()}
          adapter={createViewAdapter()}
          groupBy={groupBy()}
          selectedLeafId={selectedLeafId()}
          projectsOnly={options.projectsOnly}
          selectedProjectId={selectedProjectId()}
          collapsedProjectIds={collapsed()}
          onSelectLeaf={options.onSelectLeaf ?? (() => undefined)}
          onLeafMenuAction={() => undefined}
          onProjectMenuAction={() => undefined}
          onProjectExpandedChange={(id, expanded) =>
            setCollapsed((current) => {
              const next = new Set(current)
              if (expanded) next.delete(id)
              else next.add(id)
              return next
            })
          }
        />
      ),
      container
    )
  )
  flush()
  return {
    container,
    setProjects,
    setGroupBy,
    setSelectedLeafId,
    setSelectedProjectId,
    setCollapsed,
  }
}

const row = (container: HTMLElement, selector: string) =>
  container.querySelector<HTMLElement>(selector)

const rowState = (container: HTMLElement) =>
  Array.from(container.querySelectorAll<HTMLElement>('[role="treeitem"]')).map((element) => ({
    id: element.getAttribute('data-tree-id'),
    pos: element.getAttribute('aria-posinset'),
    size: element.getAttribute('aria-setsize'),
    expanded: element.getAttribute('aria-expanded'),
    selected: element.getAttribute('aria-selected'),
  }))

test('selection is projected per row, so only the toggled leaf rows read their leaf id', () => {
  leafIdReads = 0
  const initial = buildProjects({ projects: 60, leaves: 5 })
  const { container, setSelectedLeafId } = mount(initial, { selectedLeafId: 'p-000-l0' })
  const first = row(container, '[data-leaf-id="p-000-l0"]')!
  expect(first.getAttribute('aria-selected')).toBe('true')
  expect(first.hasAttribute('data-selected')).toBe(true)

  const secondId = 'p-050-l3'
  leafIdReads = 0
  setSelectedLeafId(secondId)
  flush()
  expect(leafIdReads).toBeLessThanOrEqual(8)
  const second = row(container, `[data-leaf-id="${secondId}"]`)!
  expect(second.getAttribute('aria-selected')).toBe('true')
  expect(second.hasAttribute('data-selected')).toBe(true)
  expect(first.getAttribute('aria-selected')).toBe('false')
  expect(first.hasAttribute('data-selected')).toBe(false)

  // Clearing the selection toggles only the previously selected row.
  leafIdReads = 0
  setSelectedLeafId(null)
  flush()
  expect(leafIdReads).toBeLessThanOrEqual(8)
  expect(second.getAttribute('aria-selected')).toBe('false')
  expect(second.hasAttribute('data-selected')).toBe(false)
})

test('project selection in projects-only mode is also projected per project row', () => {
  projectIdReads = 0
  const initial = buildProjects({ projects: 60, leaves: 2 })
  const { container, setSelectedProjectId } = mount(initial, {
    projectsOnly: true,
    selectedProjectId: 'p-000',
  })
  expect(container.querySelectorAll('[data-leaf-id]')).toHaveLength(0)
  const first = row(container, '[data-project-id="p-000"]')!
  expect(first.getAttribute('aria-selected')).toBe('true')

  projectIdReads = 0
  setSelectedProjectId('p-050')
  flush()
  expect(projectIdReads).toBeLessThanOrEqual(8)
  const second = row(container, '[data-project-id="p-050"]')!
  expect(second.getAttribute('aria-selected')).toBe('true')
  expect(first.getAttribute('aria-selected')).toBe('false')
})

test('a data-only refresh keeps the projection, row identity and navigation index', () => {
  const initial = buildProjects({ projects: 30, leaves: 10 })
  const { container, setProjects } = mount(initial, { selectedLeafId: 'p-010-l2' })
  const target = row(container, '[data-leaf-id="p-010-l2"]')!
  const neighbor = row(container, '[data-leaf-id="p-010-l3"]')!
  const projectRow = row(container, '[data-project-id="p-010"]')!
  const before = rowState(container)
  const orderBefore = Array.from(container.querySelectorAll<HTMLElement>('[data-tree-id]')).map(
    (element) => element.getAttribute('data-tree-id')
  )

  const rebuilt = buildProjects({
    projects: 30,
    leaves: 10,
    patch: (projectIndex, leafIndex) =>
      projectIndex === 10 && leafIndex === 2 ? { diff: { added: 42, removed: 1 } } : undefined,
  })
  const next = stabilizeProjects(initial, rebuilt)
  leafIdReads = 0
  setProjects(next)
  flush()

  // One id read per visible leaf while the projection checks its shape; no per-row descriptor
  // re-reads across the tree.
  expect(leafIdReads).toBeLessThanOrEqual(300 + 32)
  expect(row(container, '[data-leaf-id="p-010-l2"]')).toBe(target)
  expect(row(container, '[data-leaf-id="p-010-l3"]')).toBe(neighbor)
  expect(row(container, '[data-project-id="p-010"]')).toBe(projectRow)
  expect(target.textContent).toContain('+42')
  expect(rowState(container)).toEqual(before)
  expect(
    Array.from(container.querySelectorAll<HTMLElement>('[data-tree-id]')).map((element) =>
      element.getAttribute('data-tree-id')
    )
  ).toEqual(orderBefore)
})

test('an activity reorder and collapse update exact order and positions with bounded reads', () => {
  const initial = buildProjects({ projects: 8, leaves: 6 })
  const { container, setProjects, setCollapsed } = mount(initial)
  const moved = row(container, '[data-leaf-id="p-003-l4"]')!
  const sibling = row(container, '[data-leaf-id="p-003-l5"]')!
  const projectRow = row(container, '[data-project-id="p-003"]')!

  const rebuilt = buildProjects({
    projects: 8,
    leaves: 6,
    patch: (projectIndex, leafIndex) =>
      projectIndex === 3 && leafIndex === 4 ? { lastActivityAt: at(9_999) } : undefined,
  })
  const next = stabilizeProjects(initial, rebuilt)
  leafIdReads = 0
  setProjects(next)
  flush()
  expect(leafIdReads).toBeLessThanOrEqual(48 * 3 + 32)

  const leafIds = (projectId: string) =>
    Array.from(container.querySelectorAll<HTMLElement>(`[data-leaf-id^="${projectId}-"]`)).map(
      (element) => element.getAttribute('data-leaf-id')
    )
  expect(leafIds('p-003')).toEqual([
    'p-003-l0',
    'p-003-l4',
    'p-003-l5',
    'p-003-l3',
    'p-003-l2',
    'p-003-l1',
  ])
  expect(row(container, '[data-leaf-id="p-003-l4"]')).toBe(moved)
  expect(row(container, '[data-leaf-id="p-003-l5"]')).toBe(sibling)
  expect(row(container, '[data-project-id="p-003"]')).toBe(projectRow)
  expect(moved.getAttribute('aria-posinset')).toBe('2')
  expect(sibling.getAttribute('aria-posinset')).toBe('3')
  expect(projectRow.getAttribute('aria-posinset')).toBe('4')

  leafIdReads = 0
  setCollapsed(new Set(['p-003']))
  flush()
  expect(leafIdReads).toBeLessThanOrEqual(48 * 3 + 32)
  expect(leafIds('p-003')).toEqual([])
  expect(row(container, '[data-project-id="p-003"]')).toBe(projectRow)
  expect(projectRow.getAttribute('aria-expanded')).toBe('false')
  const nextProject = row(container, '[data-project-id="p-004"]')!
  expect(nextProject.getAttribute('aria-posinset')).toBe('5')

  setCollapsed(new Set())
  flush()
  expect(leafIds('p-003')).toEqual([
    'p-003-l0',
    'p-003-l4',
    'p-003-l5',
    'p-003-l3',
    'p-003-l2',
    'p-003-l1',
  ])
  expect(row(container, '[data-project-id="p-003"]')).toBe(projectRow)
  expect(projectRow.getAttribute('aria-expanded')).toBe('true')
})

test('status and recent groupings regroup with the same selection and exact order', () => {
  const initial = buildProjects({ projects: 3, leaves: 5 })
  const { container, setProjects, setGroupBy } = mount(initial, {
    groupBy: 'status',
    selectedLeafId: 'p-002-l1',
  })
  const rebuilt = buildProjects({
    projects: 3,
    leaves: 5,
    patch: (projectIndex, leafIndex) =>
      projectIndex === 2 && leafIndex === 1
        ? { status: 'needs_you', lastActivityAt: at(9_999) }
        : undefined,
  })
  const next = stabilizeProjects(initial, rebuilt)
  setProjects(next)
  flush()

  const expected = groupTree(next, 'status')
  if (expected.mode !== 'status') throw new Error('expected status grouping')
  const seen: string[][] = []
  for (const element of container.querySelectorAll<HTMLElement>('[role="treeitem"]')) {
    if (element.hasAttribute('data-status-group')) seen.push([])
    else seen[seen.length - 1]!.push(element.getAttribute('data-leaf-id')!)
  }
  expect(seen).toEqual(expected.groups.map((group) => group.items.map((item) => item.leaf.id)))
  const selected = row(container, '[data-leaf-id="p-002-l1"]')!
  expect(selected.getAttribute('aria-selected')).toBe('true')
  expect(selected.getAttribute('data-leaf-kind')).toBe('worktree')

  setGroupBy('recent')
  flush()
  const recent = groupTree(next, 'recent')
  if (recent.mode !== 'recent') throw new Error('expected recent grouping')
  expect(
    Array.from(container.querySelectorAll<HTMLElement>('[data-leaf-id]')).map((element) =>
      element.getAttribute('data-leaf-id')
    )
  ).toEqual(recent.items.map((item) => item.leaf.id))
  expect(row(container, '[data-leaf-id="p-002-l1"]')?.getAttribute('aria-selected')).toBe('true')
})

test('clicking a leaf selects its leaf and project in every grouping', () => {
  for (const groupBy of ['project', 'status', 'recent'] as const) {
    const picked: Array<[string, string]> = []
    const initial = buildProjects({ projects: 2, leaves: 3 })
    const { container } = mount(initial, {
      groupBy,
      onSelectLeaf: (leaf, project) => picked.push([leaf.id, project.id]),
    })
    row(container, '[data-leaf-id="p-001-l1"]')!.dispatchEvent(
      new MouseEvent('click', { bubbles: true, cancelable: true })
    )
    flush()
    expect(picked).toEqual([['p-001-l1', 'p-001']])
  }
})

test('keyboard navigation and disclosure follow the projected rows', () => {
  const initial = buildProjects({ projects: 2, leaves: 2 })
  const { container } = mount(initial)
  const tree = container.querySelector<HTMLElement>('[role="tree"]')!
  const press = (key: string) => {
    tree.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }))
    flush()
  }
  expect(row(container, '[data-active]')?.getAttribute('data-project-id')).toBe('p-000')
  press('ArrowDown')
  expect(row(container, '[data-active]')?.getAttribute('data-leaf-id')).toBe('p-000-l0')
  press('ArrowDown')
  expect(row(container, '[data-active]')?.getAttribute('data-leaf-id')).toBe('p-000-l1')
  press('ArrowLeft')
  expect(row(container, '[data-active]')?.getAttribute('data-project-id')).toBe('p-000')
  press('ArrowLeft')
  expect(row(container, '[data-project-id="p-000"]')?.getAttribute('aria-expanded')).toBe('false')
  expect(row(container, '[data-leaf-id="p-000-l0"]')).toBeNull()
  press('ArrowRight')
  expect(row(container, '[data-project-id="p-000"]')?.getAttribute('aria-expanded')).toBe('true')
  expect(row(container, '[data-leaf-id="p-000-l0"]')).not.toBeNull()
})
