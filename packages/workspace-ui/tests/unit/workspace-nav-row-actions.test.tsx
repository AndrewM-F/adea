// workspace-nav has no DOM test harness, so its row-action behaviour is covered here.
import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { NavLeaf, NavProject, NavTree } from '@adea-ai/workspace-nav/model'

GlobalRegistrator.register()

const { delegateEvents, render } = await import('@solidjs/web')
// Solid delegates these on the document current when a module first loads; in a full run that
// can be an earlier test file's document, so register them on this one.
delegateEvents(['click', 'focusin', 'pointerover'])
const { WorkspaceNav } = await import('@adea-ai/workspace-nav/workspace-nav')
const { NavRowMenu } = await import('@adea-ai/workspace-nav/nav-row-menu')
const { RowActionPlaceholder } = await import('@adea-ai/workspace-nav/row-actions')
const { Show, createSignal } = await import('solid-js')
const { ActionButton } = await import('@adea-ai/ui/components/composites/action-button')
const { Popover, PopoverContent, PopoverTrigger } =
  await import('@adea-ai/ui/components/ui/popover')

let dispose: (() => void) | undefined
afterEach(() => {
  dispose?.()
  dispose = undefined
  document.body.innerHTML = ''
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const settle = async () => {
  for (let index = 0; index < 4; index += 1) await new Promise((resolve) => setTimeout(resolve, 0))
}

const leaf = (projectId: string, index: number): NavLeaf => ({
  id: `${projectId}-leaf-${index}`,
  kind: 'worktree',
  projectId,
  title: `Branch ${index}`,
  status: 'idle',
  lastActivityAt: '2026-08-30T12:00:00.000Z',
})
const project = (index: number): NavProject => ({
  id: `p${index}`,
  name: `Project ${index}`,
  source: 'local_repo',
  sortOrder: index,
  leaves: [leaf(`p${index}`, 0), leaf(`p${index}`, 1)],
})
const tree: NavTree = {
  activeWorkspaceId: 'w',
  workspaces: [
    {
      id: 'w',
      name: 'Work',
      logo: { kind: 'monogram' },
      accent: null,
      sortOrder: 0,
      projects: Array.from({ length: 10 }, (_, index) => project(index)),
    },
  ],
}

const created: string[] = []
const menuActions: string[] = []

function renderNav() {
  created.length = 0
  menuActions.length = 0
  dispose = render(
    () => (
      <WorkspaceNav
        tree={tree}
        groupBy="project"
        onGroupByChange={() => undefined}
        onSelectLeaf={() => undefined}
        onCreateLeaf={(target) => created.push(target.id)}
        onOpenProjectSettings={() => undefined}
        onLeafMenuAction={(id, target) => menuActions.push(`${id}:${target.id}`)}
      />
    ),
    document.body
  )
}

const control = (label: string) =>
  document.querySelector<HTMLElement>(`button[aria-label="${label}"]`)!
const mountedControls = () =>
  document.querySelectorAll('[data-row-action]:not([data-row-action-placeholder])')
const placeholders = () => document.querySelectorAll('[data-row-action-placeholder]')
const leafRow = (id: string) => document.querySelector<HTMLElement>(`[data-leaf-id="${id}"]`)!

test('no row menu or project button mounts until the row is used', async () => {
  renderNav()
  await settle()
  // 10 project create actions and 20 leaf rows × (archive + menu), all placeholders.
  expect(placeholders()).toHaveLength(50)
  expect(mountedControls()).toHaveLength(0)
  expect(
    document.querySelectorAll(
      '[role="treeitem"] [data-slot="menu-trigger"]:not([data-row-action-placeholder])'
    )
  ).toHaveLength(0)

  leafRow('p2-leaf-1').dispatchEvent(
    new PointerEvent('pointerover', { bubbles: true, pointerType: 'mouse' })
  )
  await settle()
  expect(mountedControls()).toHaveLength(2)
  expect(placeholders()).toHaveLength(48)

  // Roving focus onto a project row mounts that row's buttons.
  document.querySelector<HTMLElement>('[data-project-id="p4"]')!.focus()
  await settle()
  expect(mountedControls()).toHaveLength(3)
})

test('the first press on a placeholder opens the leaf menu or runs the project action', async () => {
  renderNav()
  await settle()
  control('Worktree options for Branch 0').click()
  await settle()
  const item = [...document.querySelectorAll('[role="menuitem"]')].find((node) =>
    node.textContent?.includes('Rename')
  ) as HTMLElement | undefined
  expect(item).toBeDefined()

  control('New session in Project 3').click()
  await settle()
  expect(created).toEqual(['p3'])
})

/** The attributes a control shows to CSS and assistive technology, without generated ids. */
const markup = (element: Element) => ({
  tag: element.tagName,
  attributes: [...element.attributes]
    .filter(({ name }) => name !== 'id' && name !== 'data-row-action-placeholder')
    .map(({ name, value }) => `${name}=${value}`)
    .toSorted(),
  inner: element.innerHTML,
})

// Dev view's project rows: a New worktree popover button, or a Folder menu with worktrees off.
function renderHostActions() {
  const opened: string[] = []
  const [popover, setPopover] = createSignal<string>()
  dispose = render(
    () => (
      <WorkspaceNav
        tree={tree}
        groupBy="project"
        onGroupByChange={() => undefined}
        onSelectLeaf={() => undefined}
        projectActions={(navProject, actions) => (
          <>
            <Show
              when={actions.mounted()}
              fallback={
                <RowActionPlaceholder
                  actions={actions}
                  action="new-worktree"
                  dialog
                  tooltip
                  aria-label={`New worktree in ${navProject.name}`}
                  onActivate={() => setPopover(navProject.id)}
                >
                  <span>+</span>
                </RowActionPlaceholder>
              }
            >
              <Popover
                open={popover() === navProject.id}
                onOpenChange={(open) => setPopover(open ? navProject.id : undefined)}
              >
                <PopoverTrigger
                  as={ActionButton}
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  tooltip="New worktree"
                  aria-label={`New worktree in ${navProject.name}`}
                  data-row-action="new-worktree"
                >
                  <span>+</span>
                </PopoverTrigger>
                <PopoverContent>
                  <p data-popover-for={navProject.id}>New worktree</p>
                </PopoverContent>
              </Popover>
            </Show>
            <NavRowMenu
              label={`Folder options for ${navProject.name}`}
              items={[{ id: 'open-in-finder', label: 'Reveal folder' }]}
              rowActions={actions}
              onSelect={(id) => opened.push(`${id}:${navProject.id}`)}
            />
          </>
        )}
      />
    ),
    document.body
  )
  return { opened, popover }
}

test("a host's project actions wait for the row's first use", async () => {
  renderHostActions()
  await settle()
  // 10 projects × (new worktree + folder menu) and 20 leaf rows × (archive + menu).
  expect(placeholders()).toHaveLength(60)
  expect(mountedControls()).toHaveLength(0)
  expect(control('New worktree in Project 2').getAttribute('aria-haspopup')).toBe('dialog')
  expect(control('Folder options for Project 2').getAttribute('aria-haspopup')).toBe('menu')

  const worktree = markup(control('New worktree in Project 2'))
  const folder = markup(control('Folder options for Project 2'))
  document.querySelector<HTMLElement>('[data-project-id="p2"]')!.focus()
  await settle()
  expect(mountedControls()).toHaveLength(2)
  expect(markup(control('New worktree in Project 2'))).toEqual(worktree)
  expect(markup(control('Folder options for Project 2'))).toEqual(folder)
})

test("the first press on a host's placeholder opens its popover or menu", async () => {
  const { opened, popover } = renderHostActions()
  await settle()
  control('New worktree in Project 3').click()
  await settle()
  expect(popover()).toBe('p3')
  expect(document.querySelector('[data-popover-for="p3"]')).not.toBeNull()

  control('Folder options for Project 5').click()
  await settle()
  const item = [...document.querySelectorAll('[role="menuitem"]')].find((node) =>
    node.textContent?.includes('Reveal folder')
  ) as HTMLElement | undefined
  expect(item).toBeDefined()
  expect(opened).toEqual([])
})

const projectRow = (id: string) => document.querySelector<HTMLElement>(`[data-project-id="${id}"]`)!

test('projects only: rows list no leaves, select the project and mark the selected one', async () => {
  const selected: string[] = []
  const [selectedProjectId, setSelectedProjectId] = createSignal<string | null>('p1')
  dispose = render(
    () => (
      <WorkspaceNav
        tree={tree}
        groupBy="status"
        onGroupByChange={() => undefined}
        onSelectLeaf={() => undefined}
        onCreateLeaf={(target) => created.push(target.id)}
        projectsOnly
        selectedProjectId={selectedProjectId()}
        onSelectProject={(target) => {
          selected.push(target.id)
          setSelectedProjectId(target.id)
        }}
      />
    ),
    document.body
  )
  await settle()
  expect(document.querySelectorAll('[data-leaf-id]')).toHaveLength(0)
  expect(document.querySelectorAll('[data-project-id]')).toHaveLength(10)
  expect(document.querySelector('[data-slot="workspace-nav-group-by"]')).toBeNull()
  expect(projectRow('p1').getAttribute('aria-selected')).toBe('true')
  expect(projectRow('p3').getAttribute('aria-expanded')).toBeNull()
  projectRow('p3').click()
  await settle()
  expect(selected).toEqual(['p3'])
  expect(projectRow('p3').getAttribute('aria-selected')).toBe('true')
  expect(projectRow('p1').getAttribute('aria-selected')).not.toBe('true')
})

// Dev view: where a project's new sessions start in a worktree, its New session shows the
// worktree icon and still starts a session with one press.
test("a host's create icon replaces the + and the button still creates", async () => {
  const { GitBranchPlus } = await import('@lucide/solid')
  created.length = 0
  dispose = render(
    () => (
      <WorkspaceNav
        tree={tree}
        groupBy="project"
        onGroupByChange={() => undefined}
        onSelectLeaf={() => undefined}
        onCreateLeaf={(target) => created.push(target.id)}
        projectCreateIcon={(navProject) => (navProject.id === 'p2' ? GitBranchPlus : undefined)}
      />
    ),
    document.body
  )
  await settle()
  const icon = (label: string) => control(label).querySelector('svg')!.getAttribute('class') ?? ''
  expect(icon('New session in Project 2')).toContain('git-branch-plus')
  expect(icon('New session in Project 3')).toContain('plus')
  expect(icon('New session in Project 3')).not.toContain('git-branch')
  // Mounted, the real button keeps the icon.
  projectRow('p2').focus()
  await settle()
  expect(icon('New session in Project 2')).toContain('git-branch-plus')
  control('New session in Project 2').click()
  expect(created).toEqual(['p2'])
})

test('the grouping gives way to the Projects heading when the sidebar is narrow', async () => {
  dispose = render(
    () => (
      <WorkspaceNav
        tree={tree}
        groupBy="project"
        onGroupByChange={() => undefined}
        onSelectLeaf={() => undefined}
      />
    ),
    document.body
  )
  await settle()
  const trigger = document.querySelector('[data-slot="workspace-nav-group-by"]')!
  // A button keeps its width by default, and would then cover the heading.
  expect(trigger.classList.contains('shrink-0')).toBe(false)
  expect(trigger.classList.contains('min-w-0')).toBe(true)
})
