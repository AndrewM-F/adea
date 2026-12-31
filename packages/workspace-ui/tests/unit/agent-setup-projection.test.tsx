// Setup dialogs at scale: an export reads its source once, an import previews each file once and
// groups kept review parts in one pass, and a checkbox press neither re-reads the context nor
// filters the whole review for every status, while the same order, labels and actions remain.
import { afterAll, afterEach, describe, expect, spyOn, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { AgentSummary } from '@adea-ai/types'
import type {
  AgentSetupComponent,
  AgentSetupItem,
  AgentSetupPreview,
} from '@adea-ai/types/agent-setup'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { AgentSetupExportDialog, AgentSetupImportDialog } =
  await import('../../src/agent-setup-dialogs')
const { createAgentSetupService, groupAgentSetupItems } =
  await import('../../src/agent-setup-model')
const { exportAgentSetup, agentSetupComponents } = await import('@adea-ai/types/agent-setup')
const { DEVICE_LEAD_PROFILE_PIN } = await import('@adea-ai/types')
const { until } = await import('./until')

const mounted: (() => void)[] = []
afterEach(() => {
  for (const dispose of mounted.splice(0)) dispose()
  document.body.innerHTML = ''
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const agent: AgentSummary = {
  createdAt: '2026-12-14T00:00:00.000Z',
  id: 'agent-octy',
  isWorkspaceLead: true,
  keepsMemory: true,
  lifecycleState: 'active',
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

function trackedArray<T>(values: readonly T[], name: string, counts: Record<string, number>): T[] {
  return new Proxy([...values] as T[], {
    get(target, property, receiver) {
      if (typeof property === 'string') {
        if (/^(0|[1-9]\d*)$/.test(property))
          counts[`${name}.index`] = (counts[`${name}.index`] ?? 0) + 1
        else if (property === 'find' || property === 'includes' || property === 'filter')
          counts[`${name}.${property}`] = (counts[`${name}.${property}`] ?? 0) + 1
      }
      return Reflect.get(target, property, receiver)
    },
  })
}

const prompt = 'Coordinate the weekly planning notes and follow up with the team.'
const skills = Array.from(
  { length: 12 },
  (_, index) => `global:fixture-skill-${String(index).padStart(2, '0')}`
)
const automation = (index: number) => ({
  name: `Routine ${String(index).padStart(2, '0')}`,
  inputs: [],
  steps: [
    {
      id: `work-${index}`,
      title: 'Work',
      kind: 'agent' as const,
      prompt,
      maxAttempts: 1,
    },
  ],
  schedule: { cron: '0 8 * * *', timeZone: 'UTC', overlap: 'skip' as const },
  maxConcurrentRuns: 1,
})
const automations = Array.from({ length: 8 }, (_, index) => automation(index))
const matchingProfile = {
  profileId: 'prf_fixture',
  profileVersion: 'pfv_fixture',
  label: 'Fixture',
}
const profiles = [
  ...Array.from({ length: 14 }, (_, index) => ({
    profileId: `prf_other_${index}`,
    profileVersion: `pfv_other_${index}`,
    label: `Other ${index}`,
  })),
  matchingProfile,
]
const models = Array.from({ length: 20 }, (_, index) => `fixture-model-${index}`)
const contextSkills = [
  ...Array.from({ length: 28 }, (_, index) => `other-skill-${index}`),
  ...skills,
]

function bundleText() {
  const exported = exportAgentSetup(
    {
      name: 'Researcher',
      instructions: 'Finds sources.',
      profile: {
        id: matchingProfile.profileId,
        version: matchingProfile.profileVersion,
        model: 'missing-model',
        effort: 'high',
        skills,
      },
      automations,
      notifications: { needsDecision: true },
    },
    new Set(agentSetupComponents)
  )
  if (!exported.ok) throw new Error('export failed')
  return exported.text
}

function mount(node: () => unknown) {
  const root = document.createElement('div')
  document.body.append(root)
  const dispose = render(node as never, root)
  mounted.push(() => {
    dispose()
    root.remove()
  })
  return root
}

async function chooseFile(text: string) {
  await until(
    () => document.body.querySelector<HTMLInputElement>('input[aria-label="Setup file"]') !== null,
    'the file input'
  )
  const input = document.body.querySelector<HTMLInputElement>('input[aria-label="Setup file"]')!
  const file = new File([text], 'setup.json', { type: 'application/json' })
  Object.defineProperty(input, 'files', { value: [file], configurable: true })
  input.dispatchEvent(new Event('change', { bubbles: true }))
}

function sectionLabels(status: string): string[] {
  return [
    ...document.body.querySelectorAll<HTMLElement>(
      `[data-slot="agent-setup-import"] [data-setup-status="${status}"] li > span:first-child`
    ),
  ].map((node) => node.textContent ?? '')
}

describe('agent setup projections', () => {
  test('groupAgentSetupItems matches the per-status filter order and reads each item once', () => {
    const components: AgentSetupComponent[] = [
      'instructions',
      'profile',
      'automations',
      'notifications',
    ]
    const statuses = ['comes_over', 'needs_setup', 'cannot_run'] as const
    const items: AgentSetupItem[] = [
      {
        component: 'name',
        status: 'comes_over',
        label: 'Name',
        detail: 'Arrives',
      },
      ...Array.from({ length: 60 }, (_, index) => ({
        component: components[index % components.length]!,
        status: statuses[index % statuses.length]!,
        label: `Item ${String(index).padStart(2, '0')}`,
        detail: `Detail ${index}`,
      })),
    ]
    const readings = { index: 0 }
    const trackedItems = new Proxy(items, {
      get(target, property, receiver) {
        if (typeof property === 'string' && /^(0|[1-9]\d*)$/.test(property)) readings.index += 1
        return Reflect.get(target, property, receiver)
      },
    })
    const preview: AgentSetupPreview = { items: trackedItems, components }
    const kept = new Set<AgentSetupComponent>(['instructions', 'profile', 'notifications'])
    let hasCalls = 0
    const countedKept = {
      has(component: AgentSetupComponent) {
        hasCalls += 1
        return kept.has(component)
      },
    } as unknown as ReadonlySet<AgentSetupComponent>

    const grouped = groupAgentSetupItems(preview, countedKept)
    const expected = Object.fromEntries(
      statuses.map((status) => [
        status,
        items
          .filter((item) => item.component === 'name' || kept.has(item.component))
          .filter((item) => item.status === status),
      ])
    )

    expect(grouped).toEqual(expected)
    expect(readings.index).toBe(items.length)
    expect(hasCalls).toBe(items.length - 1)
  })

  test('the export dialog reads its source parts once and keeps their labels and choices', async () => {
    const reads: Record<string, number> = {}
    const source = {
      get instructions() {
        reads.instructions = (reads.instructions ?? 0) + 1
        return 'Coordinates work.'
      },
      get profile() {
        reads.profile = (reads.profile ?? 0) + 1
        return { id: matchingProfile.profileId, version: matchingProfile.profileVersion }
      },
      get automations() {
        reads.automations = (reads.automations ?? 0) + 1
        return automations
      },
      get notifications() {
        reads.notifications = (reads.notifications ?? 0) + 1
        return { needsDecision: true }
      },
    }
    mount(() => (
      <AgentSetupExportDialog
        agent={agent}
        service={{ source: async () => source } as never}
        onClose={() => undefined}
      />
    ))
    await until(
      () => document.body.querySelector('[data-slot="agent-setup-export"] [role="group"]') !== null,
      'the export choices'
    )
    expect(reads).toEqual({
      instructions: 1,
      profile: 1,
      automations: 1,
      notifications: 1,
    })
    expect(
      [
        ...document.body.querySelectorAll<HTMLElement>(
          '[data-slot="agent-setup-export"] [role="group"] label'
        ),
      ].map((node) => node.textContent?.trim())
    ).toEqual(['Instructions', 'Profile and model', 'Automations', 'Notifications'])
  })

  test('an import previews the context once and a checkbox press only regroups the review', async () => {
    const reads: Record<string, number> = {}
    const context = {
      profiles: trackedArray(profiles, 'profiles', reads),
      fallbackProfile: {
        profileId: DEVICE_LEAD_PROFILE_PIN.profileId,
        profileVersion: DEVICE_LEAD_PROFILE_PIN.profileVersion,
        label: 'Octy',
      },
      models: trackedArray(models, 'models', reads),
      skills: trackedArray(contextSkills, 'skills', reads),
      automations: true,
      notifications: false,
    }
    const service = {
      context: async () => context,
      createDraft: async () => agent,
      saveAutomation: async () => undefined,
      enable: async () => undefined,
    }

    mount(() => (
      <AgentSetupImportDialog
        service={service as never}
        onClose={() => undefined}
        onImported={() => undefined}
      />
    ))
    await until(
      () => document.body.querySelector('input[aria-label="Setup file"]') !== null,
      'the import dialog'
    )

    let largeFilterCalls = 0
    let largeFilterOperands = 0
    const originalFilter = Array.prototype.filter
    const filterSpy = spyOn(Array.prototype, 'filter').mockImplementation(function (
      this: unknown[],
      ...args: Parameters<Array<unknown>['filter']>
    ) {
      if (this.length >= 20) {
        largeFilterCalls += 1
        largeFilterOperands += this.length
      }
      return originalFilter.apply(this, args)
    })
    try {
      await chooseFile(bundleText())
      await until(
        () =>
          document.body.querySelector(
            '[data-slot="agent-setup-import"] [data-setup-status="comes_over"]'
          ) !== null,
        'the setup review'
      )
      // One preview: one profile find, one model includes, one includes per skill, each scanning
      // its context list once rather than the old implementation's twice.
      expect(reads['profiles.find']).toBe(1)
      expect(reads['profiles.index']).toBe(profiles.length)
      expect(reads['models.includes']).toBe(1)
      expect(reads['models.index']).toBe(models.length)
      expect(reads['skills.includes']).toBe(skills.length)
      expect(reads['skills.index']).toBe(
        Array.from({ length: skills.length }, (_, index) => 29 + index).reduce(
          (total, value) => total + value,
          0
        )
      )
      expect(largeFilterCalls).toBe(0)
      expect(sectionLabels('comes_over')).toEqual([
        'Researcher',
        'Instructions',
        'Profile',
        'Effort',
        ...Array.from({ length: skills.length }, () => 'Skill'),
      ])
      expect(sectionLabels('needs_setup')).toEqual([
        'Model',
        ...automations.map((entry) => entry.name),
      ])
      expect(sectionLabels('cannot_run')).toEqual(['Notifications'])

      // Warm the review, then observe a checkbox press: the preview context is not read again and
      // the whole list is not filtered for each status.
      for (const key of Object.keys(reads)) delete reads[key]
      largeFilterCalls = 0
      largeFilterOperands = 0
      const checkboxes = [
        ...document.body.querySelectorAll<HTMLInputElement>(
          '[data-slot="agent-setup-import"] [role="group"] input[type="checkbox"]'
        ),
      ]
      const notifications = checkboxes.find((node) =>
        (node.closest('label') ?? node.parentElement)?.textContent?.includes('Notifications')
      )!
      expect(notifications).toBeTruthy()
      notifications.click()
      await until(() => sectionLabels('cannot_run').length === 0, 'the notifications part left out')
      expect(reads).toEqual({})
      expect(largeFilterCalls).toBe(0)
      expect(largeFilterOperands).toBe(0)
      expect(sectionLabels('comes_over')).toEqual([
        'Researcher',
        'Instructions',
        'Profile',
        'Effort',
        ...Array.from({ length: skills.length }, () => 'Skill'),
      ])
      expect(sectionLabels('needs_setup')).toEqual([
        'Model',
        ...automations.map((entry) => entry.name),
      ])
      expect(notifications.isConnected).toBe(true)

      // Choosing the same file again still previews once, leaving the review in order.
      notifications.click()
      await until(
        () => sectionLabels('cannot_run').length === 1,
        'the notifications part kept again'
      )
      await chooseFile(bundleText())
      await until(() => sectionLabels('cannot_run').length === 1, 'the repeated review')
      expect(reads['profiles.find']).toBe(1)
      expect(reads['models.includes']).toBe(1)
      expect(largeFilterCalls).toBe(0)
    } finally {
      filterSpy.mockRestore()
    }
  })

  test('the setup service filters automations in one pass and keeps their definitions in order', async () => {
    const specs = automations.slice(0, 3)
    const hosted = Array.from({ length: 60 }, (_, index) => {
      if (index % 20 !== 0)
        return {
          automationId: `aut_builtin_${index}`,
          builtIn: true as const,
          approval: { version: 1, specDigest: 'd', approvedAt: 'x' },
          spec: { steps: [{ kind: 'check' }] },
        }
      return {
        automationId: `aut_export_${index}`,
        approval: { version: 1, specDigest: 'd', approvedAt: 'x' },
        spec: specs[index / 20]!,
      }
    })
    let filterCalls = 0
    let mapCalls = 0
    const originalFilter = Array.prototype.filter
    const originalMap = Array.prototype.map
    const filterSpy = spyOn(Array.prototype, 'filter').mockImplementation(function (
      this: unknown[],
      ...args: Parameters<Array<unknown>['filter']>
    ) {
      filterCalls += 1
      return originalFilter.apply(this, args)
    })
    const mapSpy = spyOn(Array.prototype, 'map').mockImplementation(function (
      this: unknown[],
      ...args: Parameters<Array<unknown>['map']>
    ) {
      mapCalls += 1
      return originalMap.apply(this, args)
    })
    try {
      const service = createAgentSetupService({
        automations: {
          available: async () => true,
          list: async () => hosted,
          save: async () => undefined,
        },
      })
      const source = await service.source(agent)
      expect(source.automations).toEqual(specs)
      expect(JSON.stringify(source)).not.toContain('aut_export_')
      expect(JSON.stringify(source)).not.toContain('approvedAt')
      expect(filterCalls).toBe(0)
      expect(mapCalls).toBe(0)
    } finally {
      filterSpy.mockRestore()
      mapSpy.mockRestore()
    }
  })
})
