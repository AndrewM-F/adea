// The host mark at the end of a folder's row, and the same mark inside the shared nav tree. The
// DOM is registered before Solid loads because its browser build decides what it is when it is
// imported.
import { afterAll, describe, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

import type { NavHost, NavProject } from '@adea-ai/workspace-nav/model'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { FolderHostMark } = await import('@adea-ai/workspace-nav/host-mark')
const { WorkspaceNav } = await import('@adea-ai/workspace-nav/workspace-nav')
const { KindIcon } = await import('../src/machines/machine-kind')

afterAll(async () => {
  await GlobalRegistrator.unregister()
})

function mount(view: () => unknown) {
  const container = document.createElement('div')
  document.body.append(container)
  const dispose = render(view as () => never, container)
  return {
    container,
    dispose: () => {
      dispose()
      container.remove()
    },
  }
}

const devbox: NavHost = {
  kind: 'laptop',
  title: 'devbox',
  label: 'On devbox · Linux · reachable',
  off: false,
}

describe('FolderHostMark', () => {
  test('draws the kind and gives its words to screen readers', () => {
    const { container, dispose } = mount(() => <FolderHostMark host={devbox} tooltip={false} />)
    const mark = container.querySelector('[data-slot="folder-host-mark"]')!
    expect(mark.getAttribute('data-host-kind')).toBe('laptop')
    expect(mark.hasAttribute('data-host-off')).toBe(false)
    expect(mark.querySelector('svg')?.getAttribute('aria-hidden')).toBe('true')
    expect(mark.textContent).toBe('On devbox · Linux · reachable')
    dispose()
  })

  test('an unreachable machine is drawn off', () => {
    const { container, dispose } = mount(() => (
      <FolderHostMark
        host={{ kind: 'server', title: 'vps', label: 'On vps · unreachable', off: true }}
        tooltip={false}
      />
    ))
    const mark = container.querySelector('[data-slot="folder-host-mark"]')!
    expect(mark.hasAttribute('data-host-off')).toBe(true)
    expect(mark.getAttribute('class')).toContain('text-destructive')
    // lucide's server-off glyph, not the plain server.
    expect(mark.querySelector('svg')?.getAttribute('class')).toContain('lucide-server-off')
    dispose()
  })

  test('this computer is a monitor; a cloud machine is a cloud', () => {
    const { container, dispose } = mount(() => (
      <>
        <FolderHostMark
          host={{
            kind: 'this-computer',
            title: 'This computer',
            label: 'On this computer',
            off: false,
          }}
          tooltip={false}
        />
        <FolderHostMark
          host={{ kind: 'cloud', title: 'ci', label: 'On ci', off: false }}
          tooltip={false}
        />
      </>
    ))
    const icons = [...container.querySelectorAll('[data-slot="folder-host-mark"] svg')].map((svg) =>
      svg.getAttribute('class')
    )
    expect(icons[0]).toContain('lucide-monitor')
    expect(icons[1]).toContain('lucide-cloud')
    dispose()
  })

  test('with tooltips on it still renders one mark, mounting the tip on first hover', () => {
    const { container, dispose } = mount(() => <FolderHostMark host={devbox} />)
    expect(container.querySelectorAll('[data-slot="folder-host-mark"]')).toHaveLength(1)
    expect(document.body.querySelector('[role="tooltip"]')).toBeNull()
    dispose()
  })
})

/** A leaf's host mark in the nav tree, or null. */
function markOf(container: HTMLElement, id: string) {
  return container.querySelector(`[data-leaf-id="${id}"] [data-slot="folder-host-mark"]`)
}

describe('host marks in the nav tree', () => {
  const here: NavHost = {
    kind: 'this-computer',
    title: 'This computer',
    label: 'On this computer · macOS',
    off: false,
  }
  const project: NavProject = {
    id: 'p',
    name: 'Project',
    source: 'local_repo',
    sortOrder: 0,
    leaves: [
      {
        id: 'wt-1',
        kind: 'worktree',
        projectId: 'p',
        branchRef: 'feat',
        status: 'idle',
        lastActivityAt: '2026-12-02T00:00:00.000Z',
        host: devbox,
      },
      {
        id: 'wt-2',
        kind: 'worktree',
        projectId: 'p',
        branchRef: 'fix',
        status: 'idle',
        lastActivityAt: '2026-12-01T00:00:00.000Z',
        host: here,
      },
      {
        id: 'wt-3',
        kind: 'worktree',
        projectId: 'p',
        branchRef: 'docs',
        status: 'idle',
        lastActivityAt: '2026-11-30T00:00:00.000Z',
      },
    ],
  }
  const nav = (groupBy: 'project' | 'recent') =>
    mount(() => (
      <WorkspaceNav
        tree={{
          activeWorkspaceId: 'w',
          workspaces: [
            {
              id: 'w',
              name: 'Workspace',
              logo: { kind: 'monogram' },
              accent: null,
              sortOrder: 0,
              projects: [project],
            },
          ],
        }}
        groupBy={groupBy}
        onGroupByChange={() => {}}
        onSelectLeaf={() => {}}
        tooltips={false}
      />
    ))
  test('under its project no row repeats the machine: the project row names it', () => {
    const { container, dispose } = nav('project')
    expect(container.querySelectorAll('[data-slot="folder-host-mark"]')).toHaveLength(0)
    dispose()
  })

  test("a flat grouping marks only another machine's rows", () => {
    const { container, dispose } = nav('recent')
    expect(markOf(container, 'wt-1')?.textContent).toBe('On devbox · Linux · reachable')
    expect(markOf(container, 'wt-2')).toBeNull()
    expect(markOf(container, 'wt-3')).toBeNull()
    dispose()
  })
})

describe('KindIcon', () => {
  test('names the kind and draws the same icon as the host mark', () => {
    const { container, dispose } = mount(() => <KindIcon kind="this-computer" />)
    const img = container.querySelector('[role="img"]')!
    expect(img.getAttribute('aria-label')).toBe('This computer')
    expect(img.querySelector('svg')?.getAttribute('class')).toContain('lucide-monitor')
    dispose()
  })
})
