// Removing a session from a group takes its own button away: the keyboard goes to the next one.
import { afterAll, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { createSignal, flush } = await import('solid-js')
const { SessionGroupsSection } = await import('../src/groups/session-groups-section')
const { until } = await import('./until')

afterAll(() => GlobalRegistrator.unregister())

const nothing = () => undefined

test('the keyboard follows a removed session to the next one, then to the group', async () => {
  const host = document.createElement('div')
  document.body.append(host)
  const dispose = render(() => {
    const [labels, setLabels] = createSignal(['one', 'two', 'three'])
    const views = () =>
      [
        {
          group: { id: 'g', name: 'Release', pinned: false, members: labels() },
          projectRows: [],
          sessions: labels().length,
          members: labels().map((label) => ({
            key: label,
            leafId: label,
            label,
            projectName: 'Adea',
            status: 'idle',
          })),
          unavailable: 0,
          needsYou: 0,
          running: 0,
          status: 'idle',
          projects: 1,
        },
      ] as never
    return (
      <SessionGroupsSection
        views={views()}
        selectedLeafId={undefined}
        collapsedIds={new Set()}
        projectIcon={nothing}
        onSelectProject={nothing}
        onRemoveProject={nothing}
        onToggle={nothing}
        onSelectMember={nothing}
        onNewGroup={nothing}
        onRename={nothing}
        onTogglePin={nothing}
        onMove={nothing}
        onDelete={nothing}
        onRemoveMember={(_group, member) =>
          setLabels((all) => all.filter((label) => label !== member.label))
        }
      />
    )
  }, host)
  flush()
  const remove = (label: string) =>
    host.querySelector<HTMLButtonElement>(`[aria-label="Remove ${label} from Release"]`)
  const press = (label: string) => {
    remove(label)!.focus()
    remove(label)!.click()
  }
  press('two')
  await until(() => document.activeElement === remove('three'), 'the next session to have focus')
  press('three')
  await until(() => document.activeElement === remove('one'), 'the last session to have focus')
  press('one')
  await until(
    () => document.activeElement?.getAttribute('aria-expanded') === 'true',
    'the group to have focus'
  )
  expect(host.querySelectorAll('li')).toHaveLength(0)
  dispose()
  host.remove()
})
