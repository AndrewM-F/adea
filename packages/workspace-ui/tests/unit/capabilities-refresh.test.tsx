// Settings › Machines › Permissions & capabilities: a Refresh the shell does not answer keeps the
// last report on screen. It used to remove the whole section, Refresh with it.
import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { recordedTitles, clearRecordedToasts } = await import('./toast-recorder')
const { until } = await import('./until')
const { render } = await import('@solidjs/web')
const { WorkspaceSettingsPanel } = await import('../../src/workspace-settings')

let dispose = () => {}
afterEach(() => {
  dispose()
  document.body.innerHTML = ''
  clearRecordedToasts()
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

test('a failed Refresh keeps the capabilities shown and says so', async () => {
  let failing = false
  const container = document.createElement('div')
  document.body.append(container)
  dispose = render(
    () => (
      <WorkspaceSettingsPanel
        section="machine-permissions"
        accountAuthenticated
        accountLabel="Me"
        agents={[]}
        busy={false}
        onClose={() => undefined}
        onSelectSection={() => undefined}
        onOpenAgents={() => undefined}
        onSignIn={() => undefined}
        onSignOut={() => undefined}
        services={{
          capabilities: {
            snapshot: async () => {
              if (failing) throw new Error('no answer')
              return {
                capabilities: [{ id: 'git', title: 'Git', state: { state: 'ready' } }],
                servedFromCache: false,
                ageMs: 0,
                reProbeFloorMs: 0,
              }
            },
          },
        }}
        workspace={{ id: 'ws-1', name: 'Studio' } as never}
      />
    ),
    container
  )
  const refresh = () =>
    container.querySelector<HTMLButtonElement>('[aria-label="Refresh local capability status"]')
  await until(() => refresh() !== null, 'the capabilities', 5_000)
  failing = true
  refresh()!.click()
  await until(() => recordedTitles().length > 0, 'the failure', 5_000)
  expect(recordedTitles()).toEqual(['Could not check capabilities. Try again.'])
  expect(container.querySelector('[data-capability="git"]')).not.toBeNull()
  expect(refresh()!.disabled).toBe(false)
})
