// Hermetic performance and operation-bound contract for the fenced desktop preferences provider.
// Fixtures model a large stored preference set; requests are in-memory doubles and no desktop,
// browser, storage, or network is involved.
import { describe, expect, test } from 'bun:test'
import { defaultWorkspacePreferences } from '@adea-ai/workspace-ui/platform'
import {
  changeWorkspacePreferences,
  normalizeWorkspacePreferences,
  PreferenceSaveOutcomeUnknown,
} from '@adea-ai/workspace-ui/preferences'
import {
  createFencedDesktopSettingsProvider,
  type DesktopPreferencesRequest,
} from '../src/lib/desktop-preferences-fenced'
import { createDesktopPreferencesBridgeFixture } from './desktop-preferences-bridge-fixture'

type Scenario = 'load' | 'unchanged save' | 'update patch' | 'surface selection' | 'reset'
const scenarios: readonly Scenario[] = [
  'load',
  'unchanged save',
  'update patch',
  'surface selection',
  'reset',
]

function largeStoredPreferences(options: { laterFields?: number } = {}): Record<string, unknown> {
  const laterFields = options.laterFields ?? 24
  const agentNotifications: Record<string, unknown> = {}
  for (let index = 0; index < 200; index += 1) {
    agentNotifications[`agent-${index}`] = {
      needsDecision: index % 2 === 0,
      readyForReview: index % 3 !== 0,
      finished: true,
    }
  }
  const normalized = normalizeWorkspacePreferences({
    appIcon: 'violet',
    notifyFinished: true,
    notifyApprovals: true,
    notifyInput: true,
    notifyErrors: false,
    notificationSound: true,
    completionSound: 'chime',
    quietHours: { enabled: true, from: '22:00', to: '07:00', timeZone: 'Europe/London' },
    agentNotifications,
    windowOpacity: 'glassy',
    windowTransparency: 0.812,
    windowGlass: 0.6,
    executionMode: null,
    resumeAfterLimitReset: true,
    worktrees: 'auto',
    worktreeCopyEnv: true,
    worktreeLocation: 'custom',
    worktreeFolder: '/home/person/worktrees',
    sandboxSource: 'folder',
    sandboxHarnesses: ['claude-code', 'codex', 'pi'],
    desktopClientOnly: true,
    version: 1,
  })
  const stored: Record<string, unknown> = { ...normalized }
  for (let index = 0; index < laterFields; index += 1) {
    stored[`laterSetting${index}`] = {
      kept: true,
      index,
      labels: [`label-${index}`, `extra-${index}`],
      nested: { enabled: index % 2 === 0, thresholds: [index, index + 1, index + 2] },
    }
  }
  return stored
}

function createShell(initial: unknown) {
  const bridge = createDesktopPreferencesBridgeFixture({ initialPreferences: initial })
  const calls: string[] = []
  const request: DesktopPreferencesRequest = async (command, args) => {
    calls.push(command)
    return bridge.invoke(command, args)
  }
  return { bridge, calls, request }
}

async function prepareAction(scenario: Scenario, stored = largeStoredPreferences()) {
  const shell = createShell(stored)
  const provider = createFencedDesktopSettingsProvider(shell.request)
  if (scenario === 'unchanged save') {
    const loaded = await provider.load()
    shell.calls.length = 0
    return { shell, run: () => provider.save(loaded) }
  }
  if (scenario === 'load') return { shell, run: () => provider.load() }
  if (scenario === 'update patch')
    return {
      shell,
      run: () => provider.update!({ notifyErrors: true, quietHours: { from: '23:00' } }),
    }
  if (scenario === 'surface selection')
    return { shell, run: () => provider.updateWindowTransparency(0.7) }
  return { shell, run: () => provider.save(defaultWorkspacePreferences) }
}

type Counters = {
  jsonStringifyCalls: number
  jsonStringifyChars: number
  jsonParseCalls: number
  objectKeys: number
  objectEntries: number
  objectFromEntries: number
  objectFreeze: number
  arrayOps: number
}

function emptyCounters(): Counters {
  return {
    jsonStringifyCalls: 0,
    jsonStringifyChars: 0,
    jsonParseCalls: 0,
    objectKeys: 0,
    objectEntries: 0,
    objectFromEntries: 0,
    objectFreeze: 0,
    arrayOps: 0,
  }
}

async function withOperationCounters<T>(counters: Counters, run: () => Promise<T>): Promise<T> {
  const original = {
    stringify: JSON.stringify,
    parse: JSON.parse,
    keys: Object.keys,
    entries: Object.entries,
    fromEntries: Object.fromEntries,
    freeze: Object.freeze,
  }
  const arrayMethods = ['filter', 'map', 'slice', 'flatMap', 'forEach'] as const
  const savedArray = new Map<string, (...args: any[]) => unknown>()
  for (const name of arrayMethods) {
    savedArray.set(name, (Array.prototype as any)[name])
    ;(Array.prototype as any)[name] = function (this: unknown, ...args: unknown[]) {
      counters.arrayOps += 1
      return savedArray.get(name)!.apply(this, args)
    }
  }
  JSON.stringify = ((...args: Parameters<typeof JSON.stringify>) => {
    counters.jsonStringifyCalls += 1
    const result = original.stringify(...args)
    if (typeof result === 'string') counters.jsonStringifyChars += result.length
    return result
  }) as typeof JSON.stringify
  JSON.parse = ((...args: Parameters<typeof JSON.parse>) => {
    counters.jsonParseCalls += 1
    return original.parse(...args)
  }) as typeof JSON.parse
  Object.keys = ((...args: Parameters<typeof Object.keys>) => {
    counters.objectKeys += 1
    return original.keys(...args)
  }) as typeof Object.keys
  Object.entries = ((...args: Parameters<typeof Object.entries>) => {
    counters.objectEntries += 1
    return original.entries(...args)
  }) as typeof Object.entries
  Object.fromEntries = ((...args: Parameters<typeof Object.fromEntries>) => {
    counters.objectFromEntries += 1
    return original.fromEntries(...args)
  }) as typeof Object.fromEntries
  Object.freeze = ((...args: Parameters<typeof Object.freeze>) => {
    counters.objectFreeze += 1
    return original.freeze(...args)
  }) as typeof Object.freeze
  try {
    return await run()
  } finally {
    JSON.stringify = original.stringify
    JSON.parse = original.parse
    Object.keys = original.keys
    Object.entries = original.entries
    Object.fromEntries = original.fromEntries
    Object.freeze = original.freeze
    for (const name of arrayMethods) (Array.prototype as any)[name] = savedArray.get(name)
  }
}

async function measure(scenario: Scenario, stored = largeStoredPreferences()) {
  const prepared = await prepareAction(scenario, stored)
  const counters = emptyCounters()
  await withOperationCounters(counters, prepared.run)
  return { counters, calls: [...prepared.shell.calls], persisted: prepared.shell.bridge.value() }
}

describe('desktop preferences fenced provider performance contract', () => {
  test('bounds serialization, scans, allocations and writes across large preference actions', async () => {
    const stored = largeStoredPreferences()
    const agentMapChars = JSON.stringify(
      (stored as { agentNotifications: unknown }).agentNotifications
    ).length
    const load = await measure('load', stored)
    expect(load.counters).toMatchObject({
      jsonStringifyCalls: 0,
      jsonStringifyChars: 0,
      jsonParseCalls: 0,
      objectKeys: 0,
      objectEntries: 1,
      objectFromEntries: 1,
      arrayOps: 4,
    })
    expect(load.counters.objectFreeze).toBeLessThanOrEqual(210)
    expect(load.calls).toEqual(['desktop_preferences_snapshot'])

    for (const scenario of scenarios) {
      const { counters, calls, persisted } =
        scenario === 'load' ? load : await measure(scenario, stored)
      expect(counters.jsonParseCalls).toBe(0)
      expect(counters.jsonStringifyCalls).toBeLessThanOrEqual(4)
      expect(counters.jsonStringifyChars).toBeLessThanOrEqual(agentMapChars * 2 + 512)
      expect(counters.objectKeys).toBeLessThanOrEqual(3)
      expect(counters.objectEntries).toBeLessThanOrEqual(2)
      expect(counters.objectFromEntries).toBeLessThanOrEqual(2)
      expect(counters.objectFreeze).toBeLessThanOrEqual(load.counters.objectFreeze + 8)
      expect(counters.arrayOps).toBeLessThanOrEqual(8)
      if (scenario === 'load') {
        expect(calls).toEqual(['desktop_preferences_snapshot'])
      } else {
        expect(calls).toEqual(['desktop_preferences_snapshot', 'desktop_preferences_compare_save'])
        expect(persisted).toMatchObject({ version: 1 })
        for (let index = 0; index < 24; index += 1) {
          expect(persisted).toMatchObject({
            [`laterSetting${index}`]: stored[`laterSetting${index}`],
          })
        }
      }
    }
  })

  test('keeps operation counts flat as unknown newer settings grow', async () => {
    const small = await measure('unchanged save', largeStoredPreferences({ laterFields: 8 }))
    const large = await measure('unchanged save', largeStoredPreferences({ laterFields: 240 }))
    expect(large.counters.jsonStringifyCalls).toBe(small.counters.jsonStringifyCalls)
    expect(large.counters.jsonStringifyChars).toBe(small.counters.jsonStringifyChars)
    expect(large.counters.jsonParseCalls).toBe(0)
    expect(large.counters.objectKeys).toBe(small.counters.objectKeys)
    expect(large.counters.objectEntries).toBe(small.counters.objectEntries)
    expect(large.counters.objectFromEntries).toBe(small.counters.objectFromEntries)
    expect(large.counters.objectFreeze).toBe(small.counters.objectFreeze)
    expect(large.counters.arrayOps).toBe(small.counters.arrayOps)
    expect(large.calls).toEqual(small.calls)
  })

  test('matches reference normalization and merge semantics for updates', async () => {
    const stored = largeStoredPreferences()
    const patches = [
      {
        notifyErrors: 'invalid' as never,
        quietHours: { from: '25:99', timeZone: 'Not/AZone' },
        sandboxHarnesses: ['codex', 'nope', 'codex', 'pi'],
      },
      {
        agentNotifications: {
          'agent-new': { finished: false },
          'bad id!': { needsDecision: true },
        },
      },
      { windowOpacity: 'opaque', worktrees: 'on', worktreeLocation: 'elsewhere' },
    ]
    for (const patch of patches) {
      const shell = createShell(stored)
      const provider = createFencedDesktopSettingsProvider(shell.request)
      const current = await provider.load()
      const expected = normalizeWorkspacePreferences(changeWorkspacePreferences(current, patch))
      const saved = await provider.update!(patch as never)
      expect(saved).toEqual(expected)
      expect(shell.bridge.value()).toMatchObject(expected)
      expect(shell.bridge.value()).toMatchObject({ laterSetting0: stored.laterSetting0 })
    }
    const shell = createShell(stored)
    const provider = createFencedDesktopSettingsProvider(shell.request)
    const current = await provider.load()
    shell.calls.length = 0
    expect(await provider.update!({})).toEqual(current)
    expect(shell.calls).toEqual([
      'desktop_preferences_snapshot',
      'desktop_preferences_compare_save',
    ])
    expect(shell.bridge.value()).toMatchObject({ laterSetting0: stored.laterSetting0 })
  })

  test('retains unread stored agent choices beyond the normalizer limit', async () => {
    const agents: Record<string, unknown> = {}
    for (let index = 0; index < 201; index += 1) {
      agents[`agent-${index}`] = {
        needsDecision: index % 2 === 0,
        readyForReview: true,
        finished: true,
      }
    }
    const base = normalizeWorkspacePreferences({ notifyErrors: false })
    const stored: Record<string, unknown> = { ...base, agentNotifications: agents }
    const shell = createShell(stored)
    const provider = createFencedDesktopSettingsProvider(shell.request)
    const loaded = await provider.load()
    expect(Object.keys(loaded.agentNotifications)).toHaveLength(200)
    const saved = await provider.update!({ notifyInput: false })
    expect(Object.keys(saved.agentNotifications)).toHaveLength(200)
    const persisted = shell.bridge.value() as { agentNotifications: Record<string, unknown> }
    expect(Object.keys(persisted.agentNotifications)).toHaveLength(201)
    expect(persisted.agentNotifications).toEqual(agents)
  })

  test('preserves unread __proto__ and constructor entries without prototype pollution', async () => {
    const raw = JSON.parse(
      '{"notifyErrors":false,"__proto__":{"polluted":true},"constructor":{"kept":true},"laterSetting":{"kept":true}}'
    ) as Record<string, unknown>
    const shell = createShell(raw)
    const provider = createFencedDesktopSettingsProvider(shell.request)
    const loaded = await provider.load()
    expect(loaded.notifyErrors).toBe(false)
    expect(({} as Record<string, unknown>).polluted).toBeUndefined()
    await provider.update!({ notifyInput: false })
    const saved = shell.bridge.value() as Record<string, unknown>
    expect(Object.hasOwn(saved, '__proto__')).toBe(true)
    expect(Object.hasOwn(saved, 'constructor')).toBe(true)
    expect(Object.getPrototypeOf(saved)).toBe(Object.prototype)
    expect(({} as Record<string, unknown>).polluted).toBeUndefined()
    expect(saved).toMatchObject({
      notifyErrors: false,
      notifyInput: false,
      laterSetting: { kept: true },
    })
    expect(Object.getOwnPropertyDescriptor(saved, '__proto__')?.value).toEqual({
      polluted: true,
    })
    expect(Object.getOwnPropertyDescriptor(saved, 'constructor')?.value).toEqual({ kept: true })
  })

  test('fences large payloads without scanning and keeps malformed fence errors', async () => {
    const stored = largeStoredPreferences()
    const bridge = createDesktopPreferencesBridgeFixture({ initialPreferences: stored })
    let fenceMode: 'offline' | 'missing revision' | 'array' | 'valid then stop' = 'offline'
    let firstWrite = true
    const calls: string[] = []
    const request: DesktopPreferencesRequest = async (command, args) => {
      calls.push(command)
      if (command === 'desktop_preferences_compare_save' && firstWrite) {
        firstWrite = false
        return new Promise<never>(() => {})
      }
      if (command === 'desktop_preferences_fence') {
        if (fenceMode === 'offline') throw new Error('offline')
        if (fenceMode === 'missing revision') return { preferences: stored }
        if (fenceMode === 'array') return [stored]
        return {
          revision: '00000000-0000-4000-8000-000000000999',
          preferences: stored,
        }
      }
      if (command === 'desktop_preferences_snapshot' && fenceMode === 'valid then stop')
        throw new Error('snapshot after fence')
      return bridge.invoke(command, args)
    }
    const provider = createFencedDesktopSettingsProvider(request, { timeoutMs: 25 })
    const first = provider.save(defaultWorkspacePreferences)
    await expect(first).rejects.toBeInstanceOf(PreferenceSaveOutcomeUnknown)
    await provider.whenSettled()

    fenceMode = 'missing revision'
    const missing = await provider.load().catch((error: unknown) => error)
    expect(missing).toBeInstanceOf(PreferenceSaveOutcomeUnknown)
    expect((missing as Error).message).toBe('An earlier preference save remains unconfirmed')
    expect(((missing as Error).cause as Error).message).toBe('Invalid desktop preferences revision')
    fenceMode = 'array'
    const invalid = await provider.load().catch((error: unknown) => error)
    expect(invalid).toBeInstanceOf(PreferenceSaveOutcomeUnknown)
    expect(((invalid as Error).cause as Error).message).toBe('Invalid desktop preferences snapshot')

    fenceMode = 'valid then stop'
    calls.length = 0
    const counters = emptyCounters()
    const failed = await withOperationCounters(counters, () =>
      provider.load().catch((error: unknown) => error)
    )
    expect((failed as Error).message).toBe('snapshot after fence')
    expect(calls).toEqual(['desktop_preferences_fence', 'desktop_preferences_snapshot'])
    expect(counters).toEqual(emptyCounters())
  })
})
