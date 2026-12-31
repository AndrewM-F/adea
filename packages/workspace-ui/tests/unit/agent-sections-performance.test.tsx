// Deterministic checks for the Agent Customize sections' projections: first-match channel indexing,
// time zone choices built once, rule identity/formatting reuse across unchanged refreshes, and the
// component behaviour that depends on those projections.
import { afterAll, afterEach, describe, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { MessagingConnection, MessagingProvider } from '@adea-ai/api-client'
import type { OctyRule } from '../../src/octy-rules-model'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const {
  createRuleDetailCache,
  createTimeZoneOptionCache,
  indexChannelBindings,
  indexRules,
  reconcileActiveRules,
  timeZoneLabel,
} = await import('../../src/agent-sections-projection')
const { AgentNotificationsSection } = await import('../../src/agent-notifications-section')
const { AgentRulesSection } = await import('../../src/agent-rules-section')
const { ruleDetail } = await import('../../src/octy-rules-model')
const { defaultWorkspacePreferences } = await import('../../src/platform')
const { changeWorkspacePreferences, normalizeWorkspacePreferences } =
  await import('../../src/preferences')
const { promisesSettled, until } = await import('./until')

const disposers: Array<() => void> = []
afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose()
  document.body.innerHTML = ''
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const agent = {
  id: 'agent-octy',
  name: 'Octy',
  workspaceId: 'workspace-1',
  profile: { id: 'prf_01K8Z0CTYEAD0000000000000A', state: 'available', version: 'v' },
} as never

const connection = (
  id: string,
  provider: MessagingProvider,
  username = id
): MessagingConnection => ({
  id,
  provider,
  username,
  read: true,
  post: true,
  paired: false,
  provedAt: null,
  activity: 'waiting_for_pairing',
})

const rule = (overrides: Partial<OctyRule>): OctyRule => ({
  ruleId: 'rul_1',
  tool: 'gitlab',
  action: 'merge-request.create-draft',
  scope: 'project:adea',
  label: 'Open draft merge requests in adea',
  source: 'approval',
  createdAt: '2026-12-19T09:02:00.000Z',
  revision: 1,
  ...overrides,
})

describe('agent section projections', () => {
  test('indexes channel bindings in one pass, keeping the first match', () => {
    const early = [
      connection('slack-1', 'slack'),
      connection('telegram-1', 'telegram'),
      connection('discord-1', 'discord'),
      connection('slack-2', 'slack'),
    ]
    let reads = 0
    const counted = new Proxy(early, {
      get(target, property, receiver) {
        if (typeof property === 'string' && /^\d+$/.test(property)) reads++
        return Reflect.get(target, property, receiver)
      },
    })
    const index = indexChannelBindings(counted, ['telegram', 'slack', 'discord'])
    expect(index.slack).toBe(early[0])
    expect(index.telegram).toBe(early[1])
    expect(index.discord).toBe(early[2])
    expect(reads).toBe(3)

    const lateRows = Array.from({ length: 120 }, (_, i) =>
      i === 119 ? connection('telegram-last', 'telegram') : connection(`slack-${i}`, 'slack')
    )
    let lateReads = 0
    const late = new Proxy(lateRows, {
      get(target, property, receiver) {
        if (typeof property === 'string' && /^\d+$/.test(property)) lateReads++
        return Reflect.get(target, property, receiver)
      },
    })
    const lateIndex = indexChannelBindings(late, ['telegram', 'slack', 'discord'])
    expect(lateIndex.slack).toBe(lateRows[0])
    expect(lateIndex.telegram).toBe(lateRows[119])
    expect(lateIndex.discord).toBeUndefined()
    expect(lateReads).toBe(lateRows.length)
  })

  test('builds time zone choices once and reuses cached selections', () => {
    let zoneReads = 0
    const cache = createTimeZoneOptionCache({
      supportedZones: () => {
        zoneReads++
        return ['UTC', 'America/New_York', 'Europe/Paris']
      },
      localZone: () => 'America/New_York',
    })
    const selected = cache.options('America/New_York')
    expect(selected).toEqual([
      { value: '', label: 'This computer (New York)' },
      { value: 'UTC', label: 'UTC' },
      { value: 'America/New_York', label: 'New York' },
      { value: 'Europe/Paris', label: 'Paris' },
    ])
    expect(cache.options('America/New_York')).toBe(selected)
    expect(zoneReads).toBe(1)

    const unknown = cache.options('Mars/Olympus')
    expect(unknown).toEqual([
      { value: '', label: 'This computer (New York)' },
      { value: 'Mars/Olympus', label: 'Olympus' },
      { value: 'UTC', label: 'UTC' },
      { value: 'America/New_York', label: 'New York' },
      { value: 'Europe/Paris', label: 'Paris' },
    ])
    expect(cache.options('Mars/Olympus')).toBe(unknown)
    expect(zoneReads).toBe(1)
    expect(timeZoneLabel('America/Puerto_Rico')).toBe('Puerto Rico')
  })

  test('keeps unchanged rule objects and formats each distinct detail once', () => {
    const rules = [
      rule({}),
      rule({ ruleId: 'rul_2', tool: 'gmail', action: 'draft.save', source: 'settings' }),
      rule({ ruleId: 'rul_3', tool: 'github', label: 'Open issues' }),
    ]
    const byId = indexRules(rules)
    const next = rules.map((item) => ({ ...item }))
    const unchanged = reconcileActiveRules(rules, byId, next, 'rul_2')
    expect(unchanged.unchanged).toBe(true)
    expect(unchanged.rules).toBe(rules)
    expect(unchanged.keepsEditing).toBe(true)

    const changed = next.map((item, index) =>
      index === 2 ? { ...item, label: 'Open issues in adea' } : item
    )
    const reconciled = reconcileActiveRules(rules, byId, changed, 'missing')
    expect(reconciled.unchanged).toBe(false)
    expect(reconciled.rules[0]).toBe(rules[0])
    expect(reconciled.rules[1]).toBe(rules[1])
    expect(reconciled.rules[2]).toBe(changed[2])
    expect(reconciled.keepsEditing).toBe(false)

    const revoked = rule({ ruleId: 'rul_4', revokedAt: '2026-12-20T09:02:00.000Z' })
    expect(reconcileActiveRules(rules, byId, [...next, revoked]).rules).toBe(rules)
    expect(
      reconcileActiveRules(
        rules,
        byId,
        next.map((item, index) =>
          index === 0 ? { ...item, revokedAt: '2026-12-20T09:02:00.000Z' } : item
        )
      ).rules.map((item) => item.ruleId)
    ).toEqual(['rul_2', 'rul_3'])

    const approval = rules[0]!
    const settings = rules[1]!
    let formats = 0
    const cache = createRuleDetailCache((item) => {
      formats++
      return ruleDetail(item)
    })
    expect(cache.detail(approval)).toBe(ruleDetail(approval))
    expect(cache.detail({ ...approval })).toBe(ruleDetail(approval))
    expect(cache.detail(settings)).toBe(ruleDetail(settings))
    expect(cache.detail({ ...settings })).toBe(ruleDetail(settings))
    expect(formats).toBe(2)
    cache.retain([settings])
    expect(cache.detail({ ...settings })).toBe(ruleDetail(settings))
    expect(formats).toBe(2)
    expect(cache.detail({ ...approval })).toBe(ruleDetail(approval))
    expect(formats).toBe(3)

    const defaultCache = createRuleDetailCache()
    for (const item of [
      ...rules,
      rule({ createdAt: 'not a date' }),
      rule({ tool: 'custom-tool', action: 'custom.action' }),
    ])
      expect(defaultCache.detail(item)).toBe(ruleDetail(item))
  })

  test('toggling a notification does not rebuild the time zone choices', async () => {
    const originalSupported = Intl.supportedValuesOf
    let supportedCalls = 0
    ;(Intl as { supportedValuesOf: (key: string) => string[] }).supportedValuesOf = (
      key: string
    ) => {
      supportedCalls++
      return originalSupported.call(Intl, key)
    }
    try {
      let stored = normalizeWorkspacePreferences({
        ...defaultWorkspacePreferences,
        quietHours: { enabled: true, from: '22:00', to: '07:00', timeZone: 'America/New_York' },
      })
      let saves = 0
      const settings = {
        load: async () => stored,
        save: async (next: typeof stored) => (stored = next),
        update: async (patch: Parameters<typeof changeWorkspacePreferences>[1]) => {
          await Promise.resolve()
          stored = changeWorkspacePreferences(stored, patch)
          saves++
          return stored
        },
      }
      const root = document.createElement('div')
      document.body.append(root)
      disposers.push(
        render(() => <AgentNotificationsSection agent={agent} settings={settings as never} />, root)
      )
      await until(() => root.textContent?.includes('Quiet hours') === true, 'the section')
      const afterMount = supportedCalls
      const control = root.querySelector<HTMLInputElement>(
        '[aria-label="A task finishes"] input, input[aria-label="A task finishes"]'
      )!
      control.click()
      await until(() => saves > 0, 'the save')
      await promisesSettled()
      expect(supportedCalls).toBe(afterMount)
      expect(afterMount).toBeLessThanOrEqual(1)
    } finally {
      ;(Intl as { supportedValuesOf: (key: string) => string[] }).supportedValuesOf =
        originalSupported
    }
  })

  test('saving an unchanged rule keeps its rendered rows', async () => {
    const base = Array.from({ length: 24 }, (_, index): OctyRule => ({
      ruleId: `rul_${index}`,
      tool: 'gitlab',
      action: `action.${index}`,
      scope: `project:adea-${index}`,
      label: `Rule number ${index}`,
      source: index % 2 === 0 ? 'approval' : 'settings',
      createdAt: '2026-12-19T09:02:00.000Z',
      revision: 1,
    }))
    let listCalls = 0
    const service = {
      available: async () => true,
      list: async () => {
        listCalls++
        return base.map((item) => ({ ...item }))
      },
      grant: async () => {
        throw new Error('unused')
      },
      edit: async (_owner: unknown, ruleId: string) => ({
        ...base.find((item) => item.ruleId === ruleId)!,
      }),
      revoke: async () => {
        throw new Error('unused')
      },
    }
    const root = document.createElement('div')
    document.body.append(root)
    disposers.push(
      render(() => <AgentRulesSection agent={agent} service={service as never} />, root)
    )
    await until(() => {
      const button = root.querySelector('[data-rule-edit="rul_0"]') as HTMLButtonElement | null
      return button !== null && !button.disabled
    }, 'the rules')
    const before = [...root.querySelectorAll('[data-rule-edit]')]
    ;(root.querySelector('[data-rule-edit="rul_1"]') as HTMLButtonElement).click()
    await until(() => root.querySelector('input[placeholder="project:adea"]') !== null, 'the form')
    const savesBefore = listCalls
    const save = [...root.querySelectorAll('button')].find(
      (button) => button.textContent?.trim() === 'Save rule'
    )!
    save.click()
    await until(
      () =>
        listCalls > savesBefore && root.querySelector('input[placeholder="project:adea"]') === null,
      'the refresh'
    )
    const after = [...root.querySelectorAll('[data-rule-edit]')]
    expect(after).toHaveLength(before.length)
    for (const [index, node] of before.entries()) expect(after[index]).toBe(node)
  })
})

// Model the renderer's Intl context changing while the process stays alive. The test does not
// change the machine time zone.
function withLocalZone() {
  const Original = Intl.DateTimeFormat
  let zone = 'UTC'
  const localArgs = (args: unknown[]) => [args[0], { ...(args[1] as object), timeZone: zone }]
  Intl.DateTimeFormat = new Proxy(Original, {
    apply(target, receiver, args) {
      return Reflect.apply(target, receiver, localArgs(args))
    },
    construct(target, args, receiver) {
      return Reflect.construct(target, localArgs(args), receiver)
    },
  })
  return {
    set: (next: string) => (zone = next),
    restore: () => (Intl.DateTimeFormat = Original),
    expected: (date: string) =>
      new Original(undefined, { timeZone: zone, month: 'short', day: 'numeric' }).format(
        new Date(date)
      ),
  }
}

test('rule detail context refreshes on a list read and remount, including unchanged rows', async () => {
  const intl = withLocalZone()
  const item = rule({ createdAt: '2026-12-19T02:00:00.000Z' })
  const service = {
    available: async () => true,
    list: async () => [{ ...item }],
    edit: async () => ({ ...item }),
  }
  const mount = () => {
    const root = document.createElement('div')
    document.body.append(root)
    const dispose = render(
      () => <AgentRulesSection agent={agent} service={service as never} />,
      root
    )
    disposers.push(dispose)
    return root
  }
  try {
    const root = mount()
    await until(
      () =>
        root.textContent?.includes('added from an approval, ' + intl.expected(item.createdAt)) ===
        true,
      'initial approval date'
    )
    const edit = root.querySelector<HTMLButtonElement>('[data-rule-edit="rul_1"]')!
    intl.set('America/New_York')
    edit.click()
    await until(() => root.querySelector('input[placeholder="project:adea"]') !== null, 'editor')
    const save = [...root.querySelectorAll('button')].find(
      (button) => button.textContent?.trim() === 'Save rule'
    )!
    save.click()
    await until(() => root.querySelector('input[placeholder="project:adea"]') === null, 'saved')
    expect(root.textContent).toContain('added from an approval, ' + intl.expected(item.createdAt))
    expect(root.querySelector('[data-rule-edit="rul_1"]')).toBe(edit)
    const fresh = mount()
    await until(() => fresh.querySelector('[data-rule-edit="rul_1"]') !== null, 'remounted')
    expect(fresh.textContent).toContain('added from an approval, ' + intl.expected(item.createdAt))
  } finally {
    intl.restore()
  }
})

test('an unrelated preference save refreshes the computer zone label without changing selection', async () => {
  const intl = withLocalZone()
  let stored = normalizeWorkspacePreferences({
    ...defaultWorkspacePreferences,
    quietHours: { enabled: true, from: '22:00', to: '07:00', timeZone: '' },
  })
  let saves = 0
  const settings = {
    load: async () => stored,
    save: async (next: typeof stored) => (stored = next),
    update: async (patch: Parameters<typeof changeWorkspacePreferences>[1]) => {
      stored = changeWorkspacePreferences(stored, patch)
      saves++
      return stored
    },
  }
  try {
    const root = document.createElement('div')
    document.body.append(root)
    disposers.push(
      render(() => <AgentNotificationsSection agent={agent} settings={settings as never} />, root)
    )
    await until(
      () => root.textContent?.includes('This computer (UTC)') === true,
      'initial local zone label'
    )
    intl.set('America/New_York')
    const control = root.querySelector<HTMLInputElement>(
      '[aria-label="A task finishes"] input, input[aria-label="A task finishes"]'
    )!
    control.click()
    await until(() => saves > 0, 'unrelated preference saved')
    await promisesSettled()
    expect(root.textContent).toContain('This computer (New York)')
    expect(stored.quietHours.timeZone).toBe('')
  } finally {
    intl.restore()
  }
})
