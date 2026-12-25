// adea#437 device walk: a profile list that failed to load showed the Agent's profile as "default"
// with no error, so Save cleared the real choice; and the list read at mount said no Agent used a
// profile that had just been picked.
import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { DEVICE_LEAD_PROFILE_PIN, type AgentSummary } from '@adea-ai/types'
import type { ApiAgentModelProfile } from '@adea-ai/api-client'

import type { AgentModelProfilesService } from '../../src/agent-model-profile-dialog'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { QueryClient, QueryClientProvider } = await import('@tanstack/solid-query')
const { clearRecordedToasts, recordedTitles } = await import('./toast-recorder')
const { AgentRoster } = await import('../../src/agent-roster')
const { agentProfileOptions, chosenAgentProfileOption, selectedAgentProfileOption } =
  await import('../../src/agent-profile-options')

async function waitFor<T>(find: () => T | null | undefined | false, withinMs = 2_000): Promise<T> {
  const deadline = performance.now() + withinMs
  for (;;) {
    const found = find()
    if (found) return found
    if (performance.now() > deadline) throw new Error('timed out')
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

const mounted: (() => void)[] = []
afterEach(() => {
  for (const dispose of mounted.splice(0)) dispose()
  document.body.innerHTML = ''
  clearRecordedToasts()
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const fast: ApiAgentModelProfile = {
  id: 'mp_1',
  name: 'Fast',
  connectionRef: 'conn_1',
  providerModel: 'model-a',
  thinkingLevel: null,
  revision: 1,
  agentCount: 1,
  updatedAt: '2026-12-22T00:00:00.000Z',
}
const octy: AgentSummary = {
  createdAt: '2026-12-14T00:00:00.000Z',
  id: 'agent-octy',
  isWorkspaceLead: true,
  lifecycleState: 'active',
  modelProfileId: fast.id,
  name: 'Octy',
  presentationMetadata: {},
  profile: {
    id: DEVICE_LEAD_PROFILE_PIN.profileId,
    state: 'available',
    version: DEVICE_LEAD_PROFILE_PIN.profileVersion,
    revision: 1,
  },
  revision: 1,
  updatedAt: '2026-12-14T00:00:00.000Z',
  workspaceId: 'workspace-1',
}

const noop = async () => undefined
const refuse = async () => {
  throw new Error('not used')
}

function mount(
  list: () => Promise<readonly ApiAgentModelProfile[]>,
  service: Partial<AgentModelProfilesService> = {}
) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const root = document.createElement('div')
  document.body.append(root)
  mounted.push(
    render(
      () => (
        <QueryClientProvider client={queryClient}>
          <AgentRoster
            agents={[octy]}
            busy={false}
            modelProfiles={{
              list,
              models: async () => [],
              create: refuse,
              update: refuse,
              remove: refuse,
              ...service,
            }}
            onArchive={noop}
            onCreate={noop}
            onMessage={noop}
            onNewConversation={noop}
            onUpdate={noop}
            projects={[]}
          />
        </QueryClientProvider>
      ),
      root
    )
  )
  mounted.push(() => queryClient.clear())
}

const button = (text: string) =>
  [...document.body.querySelectorAll<HTMLButtonElement>('button')].find(
    (candidate) =>
      candidate.textContent?.trim() === text || candidate.getAttribute('aria-label') === text
  )
const picker = () =>
  document.body.querySelector<HTMLElement>('button[aria-label^="Profile"], [aria-label="Profile"]')
const openCustomize = async () => {
  ;(await waitFor(() => button('Customize Octy') ?? button('Customize'))).click()
  return waitFor(picker)
}
test('a list that fails to load says so, and Save keeps the Agent’s profile', async () => {
  mount(async () => {
    throw new Error('503')
  })
  await openCustomize()
  await waitFor(() => recordedTitles().includes('Couldn’t load profiles. Reopen to try again.'))
  expect(picker()!.textContent).toContain('Couldn’t load')
  expect(picker()!.textContent).not.toContain('default')
  expect(button('Edit profile')).toBeUndefined()
  // What Save submits: the Agent's own profile, so the shell has nothing to change.
  for (const state of ['failed', 'loading'] as const) {
    const options = agentProfileOptions(octy.profile, { profiles: [], state }, octy.modelProfileId)
    const selected = selectedAgentProfileOption(options, octy.profile, octy.modelProfileId)
    expect(chosenAgentProfileOption(options, selected.value)?.modelProfileId).toBe(fast.id)
  }
})

test('a list still loading keeps the Agent’s profile, then names it', async () => {
  let answer!: (profiles: readonly ApiAgentModelProfile[]) => void
  mount(() => new Promise((resolve) => (answer = resolve)))
  await openCustomize()
  expect(picker()!.textContent).toContain('Loading…')
  answer([fast])
  await waitFor(() => picker()!.textContent?.includes('Fast'))
  expect(button('Edit profile')).toBeDefined()
})

test('a profile that turns out to be gone is not shown as still loading or failed', async () => {
  let answer!: (profiles: readonly ApiAgentModelProfile[]) => void
  mount(() => new Promise((resolve) => (answer = resolve)))
  await openCustomize()
  expect(picker()!.textContent).toContain('Loading…')
  answer([{ ...fast, id: 'mp_2', name: 'Deep' }])
  await waitFor(() =>
    document.body.textContent?.includes(
      'This profile is no longer available. Choose another profile.'
    )
  )
  expect(picker()!.textContent).toContain('Unavailable')
  expect(picker()!.textContent).not.toContain('Loading…')
})

test('each opening reads the profiles again', async () => {
  let reads = 0
  mount(async () => {
    reads += 1
    return [fast]
  })
  await openCustomize()
  await waitFor(() => picker()!.textContent?.includes('Fast'))
  const first = reads
  button('Close')!.click()
  await waitFor(() => !picker())
  await openCustomize()
  await waitFor(() => reads === first + 1)
})

test('a profile changed somewhere else can be saved after opening it again, as its toast says', async () => {
  let listed = fast
  const sent: number[] = []
  mount(async () => [listed], {
    update: async (_id, input) => {
      sent.push(input.expectedRevision)
      if (input.expectedRevision !== 2)
        throw Object.assign(new Error('409'), { code: 'AGENT_MODEL_PROFILE_CONFLICT' })
      return [{ ...listed, revision: 3 }]
    },
  })
  await openCustomize()
  const edit = async () => (await waitFor(() => button('Edit profile'))).click()
  const save = async () => {
    const saving = await waitFor(() => button('Save profile'))
    await waitFor(() => !saving.disabled)
    saving.click()
  }
  await edit()
  listed = { ...fast, revision: 2 }
  await save()
  await waitFor(() => recordedTitles().includes('This profile changed. Open it again.'))
  button('Cancel')!.click()
  await waitFor(() => !button('Save profile'))
  await edit()
  await save()
  await waitFor(() => recordedTitles().includes('Fast was saved'))
  expect(sent).toEqual([1, 2])
})

test('models that could not be read are not reported as none on the machine', async () => {
  mount(async () => [], {
    models: async () => {
      throw new Error('503')
    },
  })
  await openCustomize()
  ;(await waitFor(() => button('New profile'))).click()
  await waitFor(() =>
    recordedTitles().includes('Couldn’t load the models on your machine. Try again.')
  )
  const model = await waitFor(() => button('Model'))
  expect(model.textContent).toContain('Couldn’t load')
  expect(document.body.textContent).not.toContain('No models on your machine')
})
