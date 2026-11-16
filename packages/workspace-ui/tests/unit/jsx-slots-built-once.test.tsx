import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { render } = await import('solid-js/web')
const { WorkspaceEmpty } = await import('../../src/workspace-states')
const { WorkspaceNav } = await import('../../../workspace-nav/src/workspace-nav')

let dispose: (() => void) | undefined
afterEach(() => {
  dispose?.()
  document.body.innerHTML = ''
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

// A `<Show when={props.slot}>{props.slot}</Show>` builds a JSX slot twice: one
// copy is drawn, the other is kept detached (and reactive) by the condition.
function counted() {
  const builds: Record<string, number> = {}
  const Slot = (props: { name: string }) => {
    builds[props.name] = (builds[props.name] ?? 0) + 1
    return <span data-slot-probe={props.name} />
  }
  return { builds, Slot }
}

test('an empty state builds its action once', () => {
  const { builds, Slot } = counted()
  const root = document.createElement('div')
  document.body.append(root)
  dispose = render(
    () => <WorkspaceEmpty title="Nothing" detail="Yet" action={<Slot name="action" />} />,
    root
  )
  expect(builds).toEqual({ action: 1 })
  expect(root.querySelectorAll('[data-slot-probe]')).toHaveLength(1)
})

test("the workspace sidebar builds the host's slots once", () => {
  const { builds, Slot } = counted()
  const root = document.createElement('div')
  document.body.append(root)
  dispose = render(
    () => (
      <WorkspaceNav
        tree={{
          activeWorkspaceId: 'w',
          workspaces: [
            {
              id: 'w',
              name: 'Work',
              logo: { kind: 'monogram' },
              accent: null,
              sortOrder: 0,
              projects: [],
            },
          ],
        }}
        groupBy="project"
        onGroupByChange={() => undefined}
        onSelectLeaf={() => undefined}
        quickActions={<Slot name="quickActions" />}
        projectsLeading={<Slot name="projectsLeading" />}
        footer={<Slot name="footer" />}
      />
    ),
    root
  )
  expect(builds).toEqual({ footer: 1, projectsLeading: 1, quickActions: 1 })
  expect(root.querySelectorAll('[data-slot-probe]')).toHaveLength(3)
})
