// The sidebar's Files / Git section to a screen reader: its landmark shared its name with the pane
// inside it, and the button that reads "Git" was named "Source control" (nothing to say to press it).
import { afterAll, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { flush } = await import('solid-js')
const { FileSourceControlSlot } = await import('../src/sidebar/file-source-control-slot')
type SlotProps = Parameters<typeof FileSourceControlSlot>[0]
const { defaultUtilityPreferences } = await import('../src/utility-preferences')

afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const Pane = () => <section aria-label="Source control" />

test('the section is not a second landmark of its pane, and each switch is named by its text', () => {
  const panes = defaultUtilityPreferences().filter((item) => item.side === 'left')
  const props = {
    panes,
    visiblePane: panes.find((item) => item.pane === 'source_control'),
    runtime: { state: () => ({ status: 'ready' }) },
    runtimeSessionId: undefined,
    sessionWorktreeId: undefined,
    location: undefined,
    scope: undefined,
    openPath: undefined,
    followFolder: undefined,
    externalOpen: undefined,
    capabilityOf: () => ({ granted: true }),
    onShow: () => {},
    onCollapse: () => {},
    parts: { Bar: () => <div />, FilesPane: Pane, SourceControlPane: Pane },
  } as unknown as SlotProps
  const container = document.createElement('div')
  document.body.append(container)
  const dispose = render(() => <FileSourceControlSlot {...props} />, container)
  flush()
  try {
    expect(
      [...container.querySelectorAll('section, [role="region"]')].map((region) =>
        region.getAttribute('aria-label')
      )
    ).toEqual(['Source control'])
    expect(container.querySelector('#dev-utility-panel-left')!.getAttribute('aria-label')).toBe(
      'Source control'
    )
    const switches = [
      ...container.querySelectorAll('[aria-label="Files and Source Control"] button'),
    ]
    expect(switches.map((button) => button.textContent!.trim())).toEqual(['Files', 'Git'])
    for (const button of switches)
      expect(button.getAttribute('aria-label')).toContain(button.textContent!.trim())
  } finally {
    dispose()
    container.remove()
  }
})
