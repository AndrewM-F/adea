// Feedback 2026-12-02: "1 needs you" showed on a project row, and hovering the row or the tab said
// nothing about what needed the person or how to resolve it. workspace-nav has no DOM test
// harness, so its rendering is covered here.
import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { NavLeaf, NavTree } from '@adea-ai/workspace-nav/model'

GlobalRegistrator.register()

const { delegateEvents, render } = await import('@solidjs/web')
delegateEvents(['click', 'focusin', 'pointerover'])
const { WorkspaceNav } = await import('@adea-ai/workspace-nav/workspace-nav')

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

const waiting: NavLeaf = {
  id: 'leaf-waiting',
  kind: 'worktree',
  projectId: 'p',
  title: 'Fix login',
  status: 'needs_you',
  statusDetail: 'The agent is waiting for your approval',
  lastActivityAt: '2026-12-02T12:00:00.000Z',
}
const idle: NavLeaf = { ...waiting, id: 'leaf-idle', title: 'Docs', status: 'idle' }
delete (idle as { statusDetail?: string }).statusDetail

const tree: NavTree = {
  activeWorkspaceId: 'w',
  workspaces: [
    {
      id: 'w',
      name: 'Work',
      logo: { kind: 'monogram' },
      accent: null,
      sortOrder: 0,
      projects: [
        {
          id: 'p',
          name: 'Adea',
          source: 'local_repo',
          sortOrder: 0,
          leaves: [waiting, idle],
        },
      ],
    },
  ],
}

function renderNav(collapsed: boolean, selected: string[]) {
  dispose = render(
    () => (
      <WorkspaceNav
        tree={tree}
        groupBy="project"
        onGroupByChange={() => undefined}
        onSelectLeaf={(leaf) => selected.push(leaf.id)}
        onOpenProjectSettings={() => undefined}
        collapsedProjectIds={collapsed ? new Set(['p']) : new Set()}
      />
    ),
    document.body
  )
}

test('a leaf that needs the person says what for', async () => {
  renderNav(false, [])
  await settle()
  const row = document.querySelector<HTMLElement>('[data-leaf-id="leaf-waiting"]')!
  expect(row.textContent).toContain('Needs you: The agent is waiting for your approval')
  // The glyph carries the detail as a tooltip on hover.
  expect(row.querySelector('[data-slot="leaf-status-detail"]')).not.toBeNull()
  const plain = document.querySelector<HTMLElement>('[data-leaf-id="leaf-idle"]')!
  expect(plain.querySelector('[data-slot="leaf-status-detail"]')).toBeNull()
})

test('a collapsed project names what needs the person, and opens it', async () => {
  const selected: string[] = []
  renderNav(true, selected)
  await settle()
  const summary = document.querySelector<HTMLElement>('[data-slot="workspace-nav-needs-you"]')!
  expect(summary.textContent).toContain('1 needs you')
  summary.dispatchEvent(new PointerEvent('pointerenter', { bubbles: true, pointerType: 'mouse' }))
  summary.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, pointerType: 'mouse' }))
  summary.dispatchEvent(new MouseEvent('mouseenter', { bubbles: true }))
  summary.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }))
  await new Promise((resolve) => setTimeout(resolve, 400))
  await settle()
  const item = document.querySelector<HTMLElement>('[data-slot="workspace-nav-needs-you-item"]')
  expect(item?.textContent).toContain('Fix login')
  expect(item?.textContent).toContain('The agent is waiting for your approval')
  item!.click()
  expect(selected).toEqual(['leaf-waiting'])
})
