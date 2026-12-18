// Live updates under the sidebar tree. A session that is working changes all the time (its status,
// its activity time, its diff), and each change hands the tree a new leaf and project object. The
// rows are keyed by id, so the same row element stays and updates in place: a remount dropped the
// row's open ⋯ menu (it closed by itself) and flashed the row. The DOM is registered before the
// components load because Solid's browser build decides what it is when it is imported.
import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

import type { NavGroupMode, NavLeaf, NavProject } from '../../src/model'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { createSignal, flush } = await import('solid-js')
const { NavLeafTree } = await import('../../src/nav-leaf-tree')
const { createViewAdapter } = await import('../../src/adapters')
const { stabilizeNavTree } = await import('../../src/model')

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

function leaf(id: string, overrides: Partial<NavLeaf> = {}): NavLeaf {
  return {
    id,
    kind: 'worktree',
    projectId: 'p1',
    worktreeId: id,
    branchRef: `branch/${id}`,
    status: 'idle',
    lastActivityAt: at(0),
    ...overrides,
  }
}

function project(leaves: readonly NavLeaf[], overrides: Partial<NavProject> = {}): NavProject {
  return { id: 'p1', name: 'Adea', source: 'local_repo', sortOrder: 0, leaves, ...overrides }
}

const tree = (projects: readonly NavProject[]) => ({
  activeWorkspaceId: 'w1',
  workspaces: [
    { id: 'w1', name: 'Home', logo: { kind: 'monogram' }, accent: null, sortOrder: 0, projects },
  ],
})

// The host's path: each refresh builds a whole new tree, stabilized against the previous one.
function stabilized(previous: readonly NavProject[], next: readonly NavProject[]) {
  return stabilizeNavTree(tree(previous) as never, tree(next) as never).workspaces[0]!
    .projects as readonly NavProject[]
}

function mount(groupBy: NavGroupMode, initial: readonly NavProject[]) {
  const [projects, setProjects] = createSignal(initial)
  const container = document.createElement('div')
  document.body.appendChild(container)
  disposers.push(
    render(
      () => (
        <NavLeafTree
          label="Projects"
          projects={projects()}
          adapter={createViewAdapter()}
          groupBy={groupBy}
          onSelectLeaf={() => undefined}
          onLeafMenuAction={() => undefined}
          onProjectMenuAction={() => undefined}
        />
      ),
      container
    )
  )
  flush()
  const update = (next: readonly NavProject[]) => {
    setProjects(stabilized(projects(), next))
    flush()
  }
  return { container, update }
}

const row = (container: HTMLElement, id: string) =>
  container.querySelector<HTMLElement>(`[data-leaf-id="${id}"]`)

for (const groupBy of ['project', 'status', 'recent'] as const) {
  test(`${groupBy} grouping: a session that changes keeps its row and its neighbours' rows`, () => {
    const { container, update } = mount(groupBy, [project([leaf('a'), leaf('b')])])
    const a = row(container, 'a')
    const b = row(container, 'b')
    const projectRow = container.querySelector('[data-project-id="p1"]')
    expect(a).not.toBeNull()
    expect(b).not.toBeNull()

    // Session a edits files: a new leaf, and so a new project object, on the next refresh. (A
    // status change moves the row to another group in the status grouping, a new row there.)
    update([project([leaf('a', { diff: { added: 3, removed: 1 } }), leaf('b')])])

    expect(row(container, 'a')).toBe(a)
    expect(row(container, 'b')).toBe(b)
    if (projectRow) expect(container.querySelector('[data-project-id="p1"]')).toBe(projectRow)
  })
}

test('a project rename still reaches its row while the row stays mounted', () => {
  const { container, update } = mount('project', [project([leaf('a')])])
  const projectRow = container.querySelector('[data-project-id="p1"]')
  expect(projectRow?.textContent).toContain('Adea')
  update([project([leaf('a')], { name: 'Octy' })])
  const after = container.querySelector('[data-project-id="p1"]')
  expect(after).toBe(projectRow)
  expect(after?.textContent).toContain('Octy')
})

test('a session status change still reaches its row', () => {
  const { container, update } = mount('project', [project([leaf('a', { pinned: false })])])
  const a = row(container, 'a')
  expect(a?.hasAttribute('data-pinned')).toBe(false)
  update([project([leaf('a', { pinned: true })])])
  expect(row(container, 'a')).toBe(a)
  expect(a?.hasAttribute('data-pinned')).toBe(true)
})

// adea#394 (omarchy, Dec 18): a session row's Sleep depends on what its agent is doing now, which
// the host reads only now and then. The adapter hears when a row's menu opens, so it can read it
// again while the menu shows.
test("opening a row's menu tells the adapter, which may read the menu's facts again", () => {
  const opened: string[] = []
  const container = document.createElement('div')
  document.body.appendChild(container)
  disposers.push(
    render(
      () => (
        <NavLeafTree
          label="Projects"
          projects={[project([leaf('a'), leaf('b')])]}
          adapter={{ ...createViewAdapter(), leafMenuOpened: (opening) => opened.push(opening.id) }}
          groupBy="project"
          onSelectLeaf={() => undefined}
          onLeafMenuAction={() => undefined}
          onProjectMenuAction={() => undefined}
        />
      ),
      container
    )
  )
  flush()
  row(container, 'b')!.dispatchEvent(
    new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 4, clientY: 4 })
  )
  flush()
  expect(opened).toEqual(['b'])
})
