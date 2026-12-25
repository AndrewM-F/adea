// Settings › Workspaces › General for the Home kept on this computer. Archiving a project in Dev
// says "Restore it in Settings", so its archived projects are listed there without an account.
import { afterAll, afterEach, beforeEach, expect, test } from 'bun:test'
import { AgentHqApiClient } from '@adea-ai/api-client'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { clearRecordedToasts, recordedTitles } = await import('./toast-recorder')
const { until } = await import('./until')
const { render } = await import('@solidjs/web')
const { AgentHqQueryProvider } = await import('@adea-ai/data/provider')
const { WorkspaceSettingsPanel } = await import('../../src/workspace-settings')

const disposers: Array<() => void> = []
// Another file in the same run may leave its toasts recorded.
beforeEach(clearRecordedToasts)
afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose()
  document.body.innerHTML = ''
  clearRecordedToasts()
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const PROJECT = '00000000-0000-4000-8000-0000000000a1'

test('a project archived on this computer’s own Home is restored from Settings', async () => {
  const calls: string[] = []
  let lifecycleState = 'archived'
  const client = new AgentHqApiClient({
    baseUrl: 'https://adea.test/api',
    fetchImpl: async (input, init) => {
      const path = new URL(String(input)).pathname
      calls.push(`${init?.method ?? 'GET'} ${path}`)
      const project = { id: PROJECT, name: 'Garden', lifecycleState, version: 2 }
      if (path.endsWith('/projects')) return Response.json([project])
      if (path.endsWith(`/projects/${PROJECT}/restore`)) {
        lifecycleState = 'active'
        return Response.json({ project: { ...project, lifecycleState, version: 3 } })
      }
      return Response.json({ code: 'unavailable' }, { status: 503 })
    },
  })
  const root = document.createElement('div')
  document.body.append(root)
  disposers.push(
    render(
      () => (
        <AgentHqQueryProvider>
          <WorkspaceSettingsPanel
            section="workspace-general"
            accountAuthenticated={false}
            accountLabel="Ada"
            hosted={false}
            agents={[]}
            busy={false}
            client={client}
            services={{ app: { name: 'ADEA', platform: 'desktop', version: '1.0.0' } } as never}
            onClose={() => {}}
            onSelectSection={() => {}}
            onOpenAgents={() => {}}
            onSignOut={() => {}}
            workspace={
              {
                id: 'home',
                name: 'Home',
                isPersonal: true,
                logo: { kind: 'home' },
                version: 1,
              } as never
            }
          />
        </AgentHqQueryProvider>
      ),
      root
    )
  )
  const button = (name: string) =>
    [...root.querySelectorAll('button')].find(
      (candidate) => (candidate.getAttribute('aria-label') ?? candidate.textContent) === name
    )
  await until(() => button('Restore Garden') !== undefined, 'the archived project', 5_000)
  button('Restore Garden')!.click()
  await until(() => button('Restore project') !== undefined, 'the confirmation', 5_000)
  button('Restore project')!.click()
  await until(() => root.textContent!.includes('No archived projects.'), 'the empty list', 5_000)
  expect(recordedTitles()).toEqual(['Garden is restored.'])
  // Nothing of an account is read for it.
  expect(calls.filter((call) => !call.includes('/workspaces/home/projects'))).toEqual([])
})
