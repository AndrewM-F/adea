// #443: Export setup from Customize, Import setup from the roster as an inactive draft. The review
// shows what comes over, what needs setup and what can't run here; a repeated Add makes one draft;
// imported automations are saved with no approval; a draft is enabled only from Customize.
import { afterAll, afterEach, describe, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { AgentSummary } from '@adea-ai/types'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { QueryClient, QueryClientProvider } = await import('@tanstack/solid-query')
const { AgentRoster } = await import('../../src/agent-roster')
const { parseAgentSetup, exportAgentSetup, agentSetupComponents } =
  await import('@adea-ai/types/agent-setup')
const { DEVICE_LEAD_PROFILE_PIN } = await import('@adea-ai/types')
const { agentSetupIssueMessage, createAgentSetupService, exportableAutomation } =
  await import('../../src/agent-setup-model')

/** Waits for `find` to return something, and returns it. */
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
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const noop = async () => undefined
const base: AgentSummary = {
  createdAt: '2026-12-14T00:00:00.000Z',
  id: 'agent-octy',
  isWorkspaceLead: true,
  keepsMemory: true,
  lifecycleState: 'active',
  name: 'Octy',
  roleSummary: 'Coordinates work.',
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
const draftAgent: AgentSummary = {
  ...base,
  id: 'agent-draft',
  isWorkspaceLead: false,
  name: 'Imported',
  lifecycleState: 'draft',
  revision: 3,
}

const automationSpec = {
  name: 'Morning check',
  inputs: [],
  steps: [{ id: 'check', title: 'Check', kind: 'agent' as const, prompt: 'Look.', maxAttempts: 1 }],
  schedule: { cron: '0 8 * * *', timeZone: 'UTC', overlap: 'skip' as const },
  maxConcurrentRuns: 1,
}

function harness(options: { drafts?: boolean; automations?: boolean } = {}) {
  const created: { input: unknown; key: string }[] = []
  const saved: unknown[] = []
  const enabled: { agentId: string; revision: number }[] = []
  let open: (() => void) | undefined
  const gate = new Promise<void>((resolve) => (open = resolve))
  const deps = {
    ...(options.automations === false
      ? {}
      : {
          automations: {
            available: async () => true,
            list: async () => [
              {
                spec: automationSpec,
                automationId: 'aut_1',
                approval: { version: 1, specDigest: 'd', approvedAt: 'x' },
              },
            ],
            save: async (spec: unknown) => {
              saved.push(spec)
            },
          },
        }),
    ...(options.drafts === false
      ? {}
      : {
          drafts: {
            create: async (input: any, key: string) => {
              created.push({ input, key })
              await gate
              return { ...draftAgent, name: input.name }
            },
            enable: async (agentId: string, revision: number) => {
              enabled.push({ agentId, revision })
            },
          },
        }),
  }
  return { deps, created, saved, enabled, release: () => open?.() }
}

function mount(
  agents: readonly AgentSummary[],
  setup?: ReturnType<typeof harness>['deps'],
  onSetupChanged?: () => void
) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const root = document.createElement('div')
  document.body.append(root)
  mounted.push(
    render(
      () => (
        <QueryClientProvider client={queryClient}>
          <AgentRoster
            agents={agents}
            busy={false}
            onArchive={noop}
            onCreate={noop}
            onMessage={noop}
            onNewConversation={noop}
            onUpdate={noop}
            projects={[]}
            {...(setup ? { setup } : {})}
            {...(onSetupChanged ? { onSetupChanged } : {})}
          />
        </QueryClientProvider>
      ),
      root
    )
  )
  mounted.push(() => queryClient.clear())
  return root
}

const buttons = (scope: ParentNode, text: string) =>
  [...scope.querySelectorAll<HTMLButtonElement>('button')].filter(
    (button) => button.textContent?.trim() === text
  )
const button = (scope: ParentNode, text: string) => buttons(scope, text)[0]

async function chooseFile(text: string) {
  const input = await waitFor(() =>
    document.body.querySelector<HTMLInputElement>('input[aria-label="Setup file"]')
  )
  const file = new File([text], 'setup.json', { type: 'application/json' })
  Object.defineProperty(input, 'files', { value: [file], configurable: true })
  input.dispatchEvent(new Event('change', { bubbles: true }))
}

function bundleText() {
  const exported = exportAgentSetup(
    {
      name: 'Researcher',
      instructions: 'Finds sources.',
      profile: { id: 'prf_elsewhere', version: 'pfv_1', model: 'some-model' },
      automations: [automationSpec],
    },
    new Set(agentSetupComponents)
  )
  if (!exported.ok) throw new Error('export failed')
  return exported.text
}

describe('Import setup', () => {
  test('shows only where this workspace keeps drafts', async () => {
    const without = mount([base], harness({ drafts: false }).deps)
    await waitFor(() => without.textContent?.includes('Octy') ?? false)
    expect(button(without, 'Import setup')).toBeUndefined()
    const plain = mount([base])
    await waitFor(() => plain.textContent?.includes('Octy') ?? false)
    expect(button(plain, 'Import setup')).toBeUndefined()
  })

  test('reviews the file, then adds one draft however often Add is pressed', async () => {
    const setup = harness()
    const root = mount([base], setup.deps)
    await waitFor(() => button(root, 'Import setup'))
    button(root, 'Import setup')!.click()
    await chooseFile(bundleText())
    const dialog = await waitFor(() =>
      document.body.querySelector<HTMLElement>('[data-slot="agent-setup-import"]')
    )
    await waitFor(() => dialog.querySelector('[data-setup-status="needs_setup"]'))
    const comesOver = dialog.querySelector('[data-setup-status="comes_over"]')!.textContent
    const needsSetup = dialog.querySelector('[data-setup-status="needs_setup"]')!.textContent
    expect(comesOver).toContain('Researcher')
    expect(comesOver).toContain('Finds sources.')
    expect(needsSetup).toContain('Profile')
    expect(needsSetup).toContain('Choose a model')
    expect(needsSetup).toContain('Morning check')
    expect(needsSetup).toContain('Arrives off')
    expect(setup.created).toEqual([])

    const add = await waitFor(() => button(document.body, 'Add as draft'))
    add.click()
    add.click()
    await waitFor(() => setup.created.length === 1)
    setup.release()
    await waitFor(() => setup.saved.length === 1)
    await waitFor(() => !document.body.querySelector('[data-slot="agent-setup-import"]'))
    expect(setup.created).toHaveLength(1)
    expect(setup.created[0]!.input).toEqual({
      name: 'Researcher',
      roleSummary: 'Finds sources.',
      profileId: DEVICE_LEAD_PROFILE_PIN.profileId,
      profileVersion: DEVICE_LEAD_PROFILE_PIN.profileVersion,
      draft: true,
    })
    // Saved as a definition: no id, no approval, nothing that lets it run.
    expect(setup.saved).toEqual([automationSpec])
  })

  test('a draft is listed even when its automation is refused or the dialog is closed', async () => {
    // Refused: the draft exists, and the person gives up on the rest.
    const refused = harness()
    refused.release()
    refused.deps.automations!.save = async () => {
      throw new Error('offline')
    }
    let listed = 0
    const root = mount([base], refused.deps, () => void listed++)
    await waitFor(() => button(root, 'Import setup'))
    button(root, 'Import setup')!.click()
    await chooseFile(bundleText())
    ;(await waitFor(() => button(document.body, 'Add as draft'))).click()
    await waitFor(() => refused.created.length === 1)
    await waitFor(() => button(document.body, 'Add as draft')?.disabled === false)
    expect(listed).toBe(1)
    button(document.body, 'Cancel')!.click()
    await waitFor(() => !document.body.querySelector('[data-slot="agent-setup-import"]'))

    // Closed while it was being added: it is still added whole, and listed.
    const closed = harness()
    listed = 0
    const second = mount([base], closed.deps, () => void listed++)
    await waitFor(() => button(second, 'Import setup'))
    button(second, 'Import setup')!.click()
    await chooseFile(bundleText())
    ;(await waitFor(() => button(document.body, 'Add as draft'))).click()
    await waitFor(() => closed.created.length === 1)
    button(document.body, 'Cancel')!.click()
    await waitFor(() => !document.body.querySelector('[data-slot="agent-setup-import"]'))
    closed.release()
    await waitFor(() => closed.saved.length === 1)
    expect(listed).toBe(1)
  })

  test('a person can leave parts out before adding', async () => {
    const setup = harness()
    setup.release()
    const root = mount([base], setup.deps)
    await waitFor(() => button(root, 'Import setup'))
    button(root, 'Import setup')!.click()
    await chooseFile(bundleText())
    const dialog = await waitFor(() =>
      document.body.querySelector<HTMLElement>('[data-slot="agent-setup-import"]')
    )
    const choices = await waitFor(() =>
      dialog.querySelectorAll<HTMLInputElement>('[role="group"] input[type="checkbox"]').length
        ? [...dialog.querySelectorAll<HTMLInputElement>('[role="group"] input[type="checkbox"]')]
        : undefined
    )
    expect(choices).toHaveLength(3)
    // Instructions and Automations off.
    choices[0]!.click()
    choices[2]!.click()
    await waitFor(() => !dialog.textContent?.includes('Morning check'))
    button(document.body, 'Add as draft')!.click()
    await waitFor(() => setup.created.length === 1)
    await waitFor(() => !document.body.querySelector('[data-slot="agent-setup-import"]'))
    expect((setup.created[0]!.input as any).roleSummary).toBeUndefined()
    expect(setup.saved).toEqual([])
  })

  test.each([
    ['not JSON', '{nope'],
    ['a newer version', JSON.stringify({ ...JSON.parse(bundleText()), formatVersion: 2 })],
    ['an unknown field', JSON.stringify({ ...JSON.parse(bundleText()), memory: ['x'] })],
    [
      'a secret',
      JSON.stringify({
        ...JSON.parse(bundleText()),
        agent: { name: 'R', instructions: 'key sk-ant-api03-abcdefghijklmnopqrstu' },
      }),
    ],
  ])('a file with %s never reaches review or the host', async (_, text) => {
    const setup = harness()
    const root = mount([base], setup.deps)
    await waitFor(() => button(root, 'Import setup'))
    button(root, 'Import setup')!.click()
    await chooseFile(text)
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(button(document.body, 'Add as draft')).toBeUndefined()
    expect(setup.created).toEqual([])
  })
})

test('the new conversation form and the buttons it replaces hand the focus to each other', async () => {
  const root = mount([base], harness().deps)
  const start = await waitFor(() =>
    root.querySelector<HTMLButtonElement>('[aria-label="New conversation with Octy"]')
  )
  start.focus()
  start.click()
  const topic = await waitFor(() =>
    root.querySelector<HTMLInputElement>('[aria-label="Topic for Octy"]')
  )
  await waitFor(() => document.activeElement === topic)
  button(root, 'Cancel')!.focus()
  button(root, 'Cancel')!.click()
  await waitFor(
    () => document.activeElement?.getAttribute('aria-label') === 'New conversation with Octy'
  )
})

test('a refused setup says that hidden characters are one of the reasons', () => {
  expect(agentSetupIssueMessage([{ code: 'disallowed_content', path: 'agent.name' }])).toBe(
    'That setup holds a secret, a local path, code or hidden characters. Nothing was imported.'
  )
})

describe('a draft agent', () => {
  test('its card offers Review draft instead of a chat, and Customize enables it', async () => {
    const setup = harness()
    const root = mount([base, draftAgent], setup.deps)
    await waitFor(() => root.textContent?.includes('Imported') ?? false)
    const card = [...root.querySelectorAll<HTMLElement>('[role="article"]')].find((element) =>
      element.textContent?.includes('Imported')
    )!
    expect(card.textContent).toContain('Draft')
    expect(button(card, 'Open chat')).toBeUndefined()
    button(card, 'Review draft')!.click()
    const enable = await waitFor(() => button(document.body, 'Enable'))
    // happy-dom drops the value of an input that turns hidden; a browser keeps it.
    document.body.querySelector<HTMLInputElement>('input[name="profile"]')!.value =
      `${DEVICE_LEAD_PROFILE_PIN.profileId}|${DEVICE_LEAD_PROFILE_PIN.profileVersion}`
    expect(button(document.body, 'Discard draft')).toBeTruthy()
    enable.click()
    await waitFor(() => setup.enabled.length === 1)
    expect(setup.enabled).toEqual([{ agentId: 'agent-draft', revision: 3 }])
  })
})

describe('Export setup', () => {
  test('carries the model and effort chosen in the agent’s own profile', async () => {
    const service = createAgentSetupService({
      profile: {
        read: async () => ({
          settings: {
            instructions: null,
            skills: [{ id: 'global:review', name: 'Review', digest: 'd1' }],
            model: { connectionRef: 'connection-1', providerModel: 'claude-opus' },
            effort: 'high',
            runsOn: { kind: 'this_machine' },
          },
        }),
      },
    })
    const source = await service.source({ ...base, profileSettings: true })
    const exported = exportAgentSetup(source, new Set(agentSetupComponents))
    if (!exported.ok) throw new Error('export failed')
    expect(exported.withheld).toEqual([])
    expect(exported.bundle.profile).toEqual({
      id: base.profile.id,
      version: base.profile.version,
      model: 'claude-opus',
      effort: 'high',
    })
    // The connection, the machine and this machine's skill ids stay here.
    expect(exported.text).not.toContain('global:review')
    expect(exported.text).not.toContain('connection-1')
    expect(exported.text).not.toContain('this_machine')
  })

  test('writes only the picked, non-secret parts and never the automation’s grant', async () => {
    const setup = harness()
    const root = mount([base], setup.deps)
    await waitFor(() => root.textContent?.includes('Octy') ?? false)
    root.querySelector<HTMLButtonElement>('[aria-label="Customize Octy"]')!.click()
    ;(await waitFor(() => button(document.body, 'Export setup'))).click()
    const dialog = await waitFor(() =>
      document.body.querySelector<HTMLElement>('[data-slot="agent-setup-export"]')
    )
    await waitFor(() => dialog.querySelector('[role="group"]'))
    expect(dialog.textContent).toContain('Instructions')
    expect(dialog.textContent).toContain('Automations')
    let written: Blob | undefined
    const original = URL.createObjectURL
    URL.createObjectURL = ((blob: Blob) => {
      written = blob
      return 'blob:setup'
    }) as typeof URL.createObjectURL
    try {
      button(document.body, 'Export')!.click()
      await waitFor(() => written)
    } finally {
      URL.createObjectURL = original
    }
    const text = await written!.text()
    const parsed = parseAgentSetup(text)
    if (!parsed.ok) throw new Error('export did not read back')
    expect(parsed.bundle.agent).toEqual({ name: 'Octy', instructions: 'Coordinates work.' })
    expect(parsed.bundle.automations).toEqual([automationSpec])
    expect(text).not.toContain('aut_1')
    expect(text).not.toContain('approvedAt')
  })
})

const step = (kind: string) => ({ id: kind, title: kind, kind, maxAttempts: 1 })

test('a setup carries the automations a person wrote, never the host’s built-ins or check steps', () => {
  const written = { spec: { steps: [step('agent'), step('approval')] } }
  const builtIn = { builtIn: true as const, spec: { steps: [step('agent')] } }
  const checking = { spec: { steps: [step('check'), step('agent')] } }
  expect([written, builtIn, checking].filter(exportableAutomation)).toEqual([written])
})
