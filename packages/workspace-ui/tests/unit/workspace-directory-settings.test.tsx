// Settings › Your workspaces and › General follow the workspace the person chose, and a
// preference that could not be saved or read says so.
import { afterAll, afterEach, expect, test } from 'bun:test'
import { AgentHqApiClient } from '@adea-ai/api-client'
import type { WorkspaceSummary } from '@adea-ai/types'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { WorkspacePlatformServices } from '../../src/platform'

GlobalRegistrator.register()

const { clearRecordedToasts, recordedTitles } = await import('./toast-recorder')
const { render } = await import('@solidjs/web')
const { Toaster } = await import('@adea-ai/ui/components/ui/toast')
const { createSignal, flush } = await import('solid-js')
const { AgentHqQueryProvider } = await import('@adea-ai/data/provider')
const { WorkspaceSettingsPanel } = await import('../../src/workspace-settings')
const { defaultWorkspacePreferences } = await import('../../src/platform')
const { until } = await import('./until')

let dispose: (() => void) | undefined
afterEach(() => {
  dispose?.()
  dispose = undefined
  document.body.innerHTML = ''
  clearRecordedToasts()
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const summary = (id: string, name: string) =>
  ({
    id,
    name,
    accent: null,
    logo: { kind: 'box' },
    scene: 'home',
    sortOrder: 0,
    updatedAt: '2026-12-01T00:00:00.000Z',
    version: 1,
  }) as WorkspaceSummary
const one = summary('one', 'Studio')
const two = summary('two', 'Atelier')

const box = () => document.querySelector<HTMLInputElement>('input[aria-label="Approval needed"]')
const button = (name: string) =>
  [...document.querySelectorAll<HTMLButtonElement>('button')].find(
    (candidate) =>
      candidate.getAttribute('aria-label') === name || candidate.textContent?.trim() === name
  )!

function mount(
  section: 'workspaces' | 'workspace-general' | 'input-notifications',
  options: { opens?: boolean; settings?: Partial<WorkspacePlatformServices['settings']> } = {}
) {
  const [workspace, setWorkspace] = createSignal(one)
  const sections: string[] = []
  const client = new AgentHqApiClient({
    baseUrl: 'https://adea.test/api',
    fetchImpl: async () =>
      Response.json({ code: 'workspace_unavailable', message: 'Gone' }, { status: 404 }),
  })
  const host = document.createElement('div')
  document.body.append(host)
  dispose = render(
    () => (
      <AgentHqQueryProvider>
        <WorkspaceSettingsPanel
          section={section}
          accountAuthenticated
          accountLabel="Ada"
          agents={[]}
          busy={false}
          client={client}
          onClose={() => {}}
          onSelectSection={(next) => sections.push(next)}
          onOpenAgents={() => {}}
          onSignIn={() => {}}
          onSignOut={() => {}}
          onSwitchWorkspace={async () => options.opens !== false}
          {...(options.settings
            ? { services: { settings: options.settings } as WorkspacePlatformServices }
            : {})}
          workspace={workspace()}
          workspaces={[one, two]}
        />
      </AgentHqQueryProvider>
    ),
    host
  )
  flush()
  return { sections, setWorkspace }
}

test('Customize opens General once the chosen workspace is open', async () => {
  const { sections } = mount('workspaces')
  button('Customize Atelier').click()
  await until(() => sections.length > 0, 'General to open')
  expect(sections).toEqual(['workspace-general'])
})

test('a workspace that cannot be opened says so and never opens another one’s settings', async () => {
  const { sections } = mount('workspaces', { opens: false })
  button('Customize Atelier').click()
  await until(() => recordedTitles().length > 0 || sections.length > 0, 'the answer')
  expect(sections).toEqual([])
  button('Open Atelier').click()
  await until(() => recordedTitles().length > 1, 'the second toast')
  expect(recordedTitles()).toEqual(['Atelier could not be opened.', 'Atelier could not be opened.'])
})

test('an export refused for one workspace does not switch it off for the next', async () => {
  const { setWorkspace } = mount('workspace-general')
  button('Export…').click()
  flush()
  button('Download export').click()
  await until(() => button('Export…')?.disabled === true, 'the refusal')
  setWorkspace(two)
  flush()
  expect(button('Export…').disabled).toBe(false)
})

test('a preference that could not be saved says so', async () => {
  mount('input-notifications', {
    settings: {
      load: async () => defaultWorkspacePreferences,
      save: async () => {
        throw new Error('disk full')
      },
    },
  })
  await until(() => box() !== null, 'the switches')
  box()!.click()
  await until(() => recordedTitles().length > 0, 'the toast')
  expect(recordedTitles()).toEqual(['Couldn’t save settings. Try again.'])
})

test('a preference refused after Settings closed still says so', async () => {
  const refusal = Promise.withResolvers<never>()
  let saving = false
  mount('input-notifications', {
    settings: {
      load: async () => defaultWorkspacePreferences,
      save: () => {
        saving = true
        return refusal.promise
      },
    },
  })
  await until(() => box() !== null, 'the switches')
  box()!.click()
  await until(() => saving, 'the save')
  dispose!()
  dispose = undefined
  refusal.reject(new Error('disk full'))
  await until(() => recordedTitles().length > 0, 'the toast')
  expect(recordedTitles()).toEqual(['Couldn’t save settings. Try again.'])
})

test('preferences that could not be read say so, and are read again when asked', async () => {
  let reads = 0
  mount('input-notifications', {
    settings: {
      load: async () => {
        reads += 1
        if (reads === 1) throw new Error('unreadable')
        return { ...defaultWorkspacePreferences, completionSound: false }
      },
      save: async (next) => next,
    },
  })
  await until(() => recordedTitles().length > 0, 'the toast')
  expect(recordedTitles()).toEqual(['Couldn’t load settings'])
  const hideToasts = render(() => <Toaster />, document.body)
  await until(() => button('Try again') !== undefined, 'Try again')
  button('Try again').click()
  await until(() => reads === 2 && button('Try again') === undefined, 'the second read')
  hideToasts()
  expect(recordedTitles()).toEqual(['Couldn’t load settings'])
})
