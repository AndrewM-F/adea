// Agents-pane harness status model (#400): truthful state derivation and
// labels pinned without DOM.
import { describe, expect, test } from 'bun:test'

import type {
  HarnessPreference,
  HarnessRun,
  RuntimeConnectionInventoryEntry,
  Scope,
} from '@adea-ai/types/dev-runtime'
import {
  buildHarnessInventoryRows,
  capabilityLabel,
  deriveHarnessStatus,
  harnessResume,
  harnessStatusLabel,
  installationDisplayState,
  RESUME_UNSUPPORTED_COPY,
  unsupportedControlsLabel,
  INSTALLATION_STATE_LABELS,
  isGlobalDefault,
  selectActiveRun,
  storedWorkspaceDefault,
  summarizeHarnessDefault,
} from '../src/agents/harness-status-model'

const SCOPE: Scope = {
  accountId: '00000000-0000-4000-8000-000000000001',
  workspaceId: '00000000-0000-4000-8000-000000000002',
  runtimeNodeId: '00000000-0000-4000-8000-000000000003',
}

function run(overrides: Partial<HarnessRun> = {}): HarnessRun {
  return {
    id: 'run-1',
    scope: SCOPE,
    runtimeSessionId: 'session-1',
    installationId: 'inst-1',
    agentProfile: {
      id: 'profile-1',
      version: 1,
      displayName: 'profile-1',
      capabilityPolicyVersion: 1,
    },
    state: 'starting',
    generation: 1,
    version: 1,
    ...overrides,
  }
}

describe('deriveHarnessStatus', () => {
  test('an empty history renders idle and never fabricates a run', () => {
    const view = deriveHarnessStatus([])
    expect(view.state).toBe('idle')
    expect(view.label).toBe('No harness run')
    expect(view.run).toBeUndefined()
    expect(view.terminalFallback).toBe(false)
  })

  test('live runs win over newer terminal runs and surface their state', () => {
    const older = run({ id: 'old', state: 'working', startedAt: '2026-09-19T10:00:00Z' })
    const newerTerminal = run({
      id: 'done',
      state: 'completed',
      startedAt: '2026-09-19T11:00:00Z',
      finishedAt: '2026-09-19T11:01:00Z',
    })
    // The live run wins even though the terminal run started later.
    expect(deriveHarnessStatus([newerTerminal, older]).run?.id).toBe('old')
    expect(deriveHarnessStatus([older]).state).toBe('working')
  })

  test('unknown states stay unknown with their own label and tone', () => {
    const view = deriveHarnessStatus([run({ state: 'unknown' })])
    expect(view.state).toBe('unknown')
    expect(view.label).toBe('Harness state unknown')
    expect(view.tone).toBe('unknown')
  })

  test('a working run with no ready connection flags the terminal fallback', () => {
    const working = run({ state: 'working' })
    expect(deriveHarnessStatus([working], []).terminalFallback).toBe(true)
    const readyConnection = {
      runtimeSessionId: 'session-1',
      state: 'ready',
    } as unknown as Parameters<typeof deriveHarnessStatus>[1][number]
    expect(deriveHarnessStatus([working], [readyConnection]).terminalFallback).toBe(false)
  })

  test('starting runs always flag the fallback until structured events arrive', () => {
    expect(deriveHarnessStatus([run({ state: 'starting' })]).terminalFallback).toBe(true)
  })
})

describe('labels and helpers', () => {
  test('every run state has a full accessible label', () => {
    for (const state of [
      'resolving',
      'starting',
      'working',
      'awaiting_input',
      'awaiting_approval',
      'completed',
      'failed',
      'cancelled',
      'disconnected',
      'unknown',
      'idle',
    ] as const) {
      expect(harnessStatusLabel(state).length).toBeGreaterThan(0)
    }
  })

  test('installation display states render distinctly', () => {
    const healthy = { auth: 'ready', health: 'healthy' } as const
    // A discovered user-managed installation renders its facts.
    expect(
      installationDisplayState({
        preference: undefined,
        installationId: 'other',
        discovered: healthy,
      })
    ).toBe('ready')
    expect(
      installationDisplayState({
        preference: undefined,
        installationId: 'other',
        discovered: { auth: 'required', health: 'healthy' },
      })
    ).toBe('auth_required')
    expect(
      installationDisplayState({
        preference: undefined,
        installationId: 'other',
        discovered: { auth: 'ready', health: 'unhealthy' },
      })
    ).toBe('unhealthy')
    // No discovered facts: missing, not ready.
    expect(
      installationDisplayState({
        preference: undefined,
        installationId: 'other',
      })
    ).toBe('not_installed')
    expect(
      installationDisplayState({
        preference: {
          scope: SCOPE,
          harnessInstallationId: 'x',
          enabled: false,
          sortKey: '0',
          default: false,
          version: 1,
        },
        installationId: 'x',
        discovered: healthy,
      })
    ).toBe('disabled')
    for (const label of Object.values(INSTALLATION_STATE_LABELS)) {
      expect(label.length).toBeGreaterThan(0)
    }
  })

  test('the global default needs enabled plus default without a project scope', () => {
    const base = { scope: SCOPE, harnessInstallationId: 'x', sortKey: '0', version: 1 }
    expect(isGlobalDefault(undefined)).toBe(false)
    expect(isGlobalDefault({ ...base, enabled: true, default: true } as never)).toBe(true)
    expect(
      isGlobalDefault({ ...base, enabled: true, default: true, projectId: 'p' } as never)
    ).toBe(false)
    expect(isGlobalDefault({ ...base, enabled: false, default: true } as never)).toBe(false)
  })

  test('selectActiveRun prefers recency among live runs', () => {
    const first = run({ id: 'a', state: 'awaiting_input', startedAt: '2026-09-19T10:00:00Z' })
    const second = run({ id: 'b', state: 'working', startedAt: '2026-09-19T10:01:00Z' })
    expect(selectActiveRun([first, second])?.id).toBe('b')
  })
})

function entry(
  overrides: Partial<RuntimeConnectionInventoryEntry> = {}
): RuntimeConnectionInventoryEntry {
  return {
    id: 'inst-codex',
    scope: SCOPE,
    family: 'codex',
    displayName: 'Codex',
    driverId: 'local-executable',
    driverVersion: '1',
    provenance: 'user_managed',
    executableIdentity: '/usr/local/bin/codex',
    executableLabel: 'codex (system)',
    protocol: 'native',
    acpAvailability: 'unavailable',
    version: '1.2.3',
    auth: 'ready',
    health: 'healthy',
    capabilities: ['native', 'models', 'resume'],
    sessionOperations: ['session.new'],
    entitlementHints: [],
    limitations: [],
    eligibility: { eligible: true, blockers: [] },
    transport: 'direct_local',
    models: [],
    observedAt: '2026-10-13T12:00:00Z',
    generation: 1,
    ...overrides,
  }
}

function preference(overrides: Partial<HarnessPreference> = {}): HarnessPreference {
  return {
    scope: SCOPE,
    harnessInstallationId: 'inst-codex',
    enabled: true,
    sortKey: '0000000001',
    default: false,
    version: 1,
    ...overrides,
  }
}

const base = (items: RuntimeConnectionInventoryEntry[], extra = {}) => ({
  inventory: { items, freshness: items.map(() => 'fresh' as const) },
  preferences: [] as HarnessPreference[],
  ...extra,
})

describe('buildHarnessInventoryRows', () => {
  test('an empty or missing inventory is an empty list, never a guess', () => {
    expect(buildHarnessInventoryRows({ inventory: undefined, preferences: [] })).toEqual([])
    expect(
      buildHarnessInventoryRows({
        inventory: { items: [], freshness: [] },
        preferences: [],
      })
    ).toEqual([])
  })

  test('rows carry reported names, versions, capabilities and what can be made default', () => {
    const [row] = buildHarnessInventoryRows(base([entry()]))
    expect(row).toMatchObject({
      installationId: 'inst-codex',
      family: 'codex',
      name: 'Codex',
      version: '1.2.3',
      state: 'ready',
      capabilities: ['native', 'models', 'resume'],
      isDeviceDefault: false,
      isWorkspaceDefault: false,
      canMakeDeviceDefault: true,
      canUseInWorkspace: true,
      stale: false,
    })
  })

  test('auth-required, ineligible and disabled installations cannot become a default', () => {
    const rows = buildHarnessInventoryRows(
      base(
        [
          entry({ id: 'a', auth: 'required' }),
          entry({
            id: 'b',
            eligibility: {
              eligible: false,
              blockers: [{ code: 'incompatible', message: 'Codex 0.1 is too old' }],
            },
          }),
          entry({ id: 'c' }),
        ],
        { preferences: [preference({ harnessInstallationId: 'c', enabled: false })] }
      )
    )
    expect(rows.map((row) => [row.state, row.canMakeDeviceDefault, row.canUseInWorkspace])).toEqual(
      [
        ['auth_required', false, false],
        ['ready', false, false],
        ['disabled', false, false],
      ]
    )
    expect(rows[1]?.blockers).toEqual(['Codex 0.1 is too old'])
  })

  test('an install found on disk but never run is not checked yet, never unhealthy', () => {
    // Startup discovery does not run CLIs; such an install reports the placeholder `degraded` with
    // no version until a rescan (omarchy device run, Dec 18).
    const { version: _version, ...unprobed } = entry({ id: 'u', health: 'degraded' })
    const rows = buildHarnessInventoryRows(
      base([
        unprobed,
        entry({ id: 'd', health: 'degraded' }),
        entry({ id: 'x', health: 'unhealthy' }),
      ])
    )
    expect(rows.map((row) => [row.state, row.stateLabel, row.canMakeDeviceDefault])).toEqual([
      ['unchecked', 'Not checked yet', false],
      ['unhealthy', 'Unhealthy', false],
      ['unhealthy', 'Unhealthy', false],
    ])
  })

  test('the device default is a family; a workspace default is a stored global preference', () => {
    const [row] = buildHarnessInventoryRows(
      base([entry()], {
        deviceDefaultFamily: 'codex',
        preferences: [preference({ default: true })],
      })
    )
    expect(row).toMatchObject({
      isDeviceDefault: true,
      isWorkspaceDefault: true,
      canMakeDeviceDefault: false,
      canUseInWorkspace: false,
    })
    const [other] = buildHarnessInventoryRows(
      base([entry()], {
        deviceDefaultFamily: 'claude-code',
        preferences: [preference({ default: true, projectId: 'project-1' })],
      })
    )
    expect(other).toMatchObject({ isDeviceDefault: false, isWorkspaceDefault: false })
  })

  test('the synthesized Pi root default is never shown as a workspace choice', () => {
    const rows = buildHarnessInventoryRows(
      base([entry({ id: 'inst-pi', family: 'pi', displayName: 'Pi' }), entry()], {
        preferences: [
          preference({ harnessInstallationId: 'inst-pi', default: true, rootDefault: true }),
        ],
      })
    )
    expect(rows[0]).toMatchObject({
      installationId: 'inst-pi',
      family: 'pi',
      name: 'Pi',
      isWorkspaceDefault: false,
      canUseInWorkspace: true,
    })
    expect(rows).toHaveLength(2)
  })
})

const summary = (
  entries: RuntimeConnectionInventoryEntry[],
  preferences: HarnessPreference[],
  deviceDefaultFamily?: string
) => {
  const rows = buildHarnessInventoryRows({
    inventory: { items: entries, freshness: entries.map(() => 'fresh' as const) },
    preferences,
    deviceDefaultFamily,
  })
  return summarizeHarnessDefault({ rows, preferences, deviceDefaultFamily })
}

describe('summarizeHarnessDefault', () => {
  const claude = entry({ id: 'inst-claude', family: 'claude-code', displayName: 'Claude Code' })
  const codex = entry()

  test("with nothing chosen the person's own Pi is a labelled fallback", () => {
    const pi = entry({ id: 'inst-pi', family: 'pi', displayName: 'Pi' })
    expect(summary([claude, pi], [])).toMatchObject({ source: 'fallback', name: 'Pi' })
  })

  test('with nothing chosen and no Pi installed, nothing starts by itself', () => {
    expect(summary([claude], [])).toEqual({ source: 'none', deviceDefaultMissing: false })
  })

  test('the device default applies to a workspace that has no override', () => {
    expect(summary([claude, codex], [], 'codex')).toMatchObject({ source: 'device', name: 'Codex' })
  })

  test('a workspace default overrides the device default and names what it overrides', () => {
    expect(
      summary(
        [claude, codex],
        [preference({ harnessInstallationId: 'inst-claude', default: true })],
        'codex'
      )
    ).toMatchObject({ source: 'workspace', name: 'Claude Code', overriddenDeviceName: 'Codex' })
  })

  test('a device default that is not usable here is reported missing, never substituted', () => {
    expect(summary([claude], [], 'codex')).toEqual({ source: 'none', deviceDefaultMissing: true })
    expect(summary([claude, entry({ auth: 'required' })], [], 'codex')).toEqual({
      source: 'none',
      deviceDefaultMissing: true,
    })
  })

  test('a device default the backend marks ineligible is missing even when it looks ready', () => {
    const blocked = entry({
      eligibility: {
        eligible: false,
        blockers: [{ code: 'incompatible', message: 'Codex 0.1 is too old' }],
      },
    })
    expect(summary([claude, blocked], [], 'codex')).toEqual({
      source: 'none',
      deviceDefaultMissing: true,
    })
    // Another installation of the same family that is eligible wins.
    expect(summary([blocked, entry({ id: 'inst-codex-2' })], [], 'codex')).toMatchObject({
      source: 'device',
      deviceDefaultMissing: false,
    })
  })

  test('a workspace default that is ineligible is flagged unavailable, never replaced', () => {
    const blocked = entry({
      id: 'inst-claude',
      family: 'claude-code',
      displayName: 'Claude Code',
      eligibility: { eligible: false, blockers: [{ code: 'auth_required', message: 'Sign in' }] },
    })
    expect(
      summary(
        [blocked, codex],
        [preference({ harnessInstallationId: 'inst-claude', default: true })],
        'codex'
      )
    ).toMatchObject({
      source: 'workspace',
      name: 'Claude Code',
      overriddenDeviceName: 'Codex',
      workspaceOverrideUnavailable: true,
    })
  })

  test('a workspace default whose installation is gone stays the workspace default', () => {
    const gone = summary(
      [codex],
      [preference({ harnessInstallationId: 'inst-gone', default: true })],
      'codex'
    )
    expect(gone).toEqual({
      source: 'workspace',
      overriddenDeviceName: 'Codex',
      deviceDefaultMissing: false,
      workspaceOverrideUnavailable: true,
    })
    expect(
      storedWorkspaceDefault([preference({ harnessInstallationId: 'inst-gone', default: true })])
    ).toMatchObject({
      harnessInstallationId: 'inst-gone',
    })
    // The synthesized Pi root default and project defaults are not it.
    expect(
      storedWorkspaceDefault([
        preference({ default: true, rootDefault: true }),
        preference({ default: true, projectId: 'project-1' }),
        preference({ default: true, enabled: false }),
      ])
    ).toBeUndefined()
  })
})

describe('capabilityLabel', () => {
  test('names known capabilities and keeps unknown ones readable', () => {
    expect(capabilityLabel('slash_commands')).toBe('Slash commands')
    expect(capabilityLabel('tool.use')).toBe('Tool use')
  })
})

/** Inventory rows for one installation reporting these capabilities. */
const resumeRows = (capabilities: string[]) => [{ installationId: 'inst-1', capabilities }]

describe('harnessResume (adea-ai/adea#261)', () => {
  test('offers Resume only for a resumable run whose harness declares resume', () => {
    expect(harnessResume(run({ state: 'completed' }), resumeRows(['native', 'resume']))).toEqual({
      kind: 'available',
    })
    expect(harnessResume(run({ state: 'disconnected' }), resumeRows(['native']))).toEqual({
      kind: 'unavailable',
      reason: RESUME_UNSUPPORTED_COPY,
    })
    expect(RESUME_UNSUPPORTED_COPY).toBe('This harness cannot resume a run')
  })

  test('offers nothing for a run its state cannot resume, and leaves an unlisted harness to the runtime', () => {
    expect(harnessResume(undefined, resumeRows(['resume']))).toBeUndefined()
    expect(harnessResume(run({ state: 'working' }), resumeRows(['resume']))).toBeUndefined()
    expect(harnessResume(run({ state: 'cancelled' }), resumeRows(['resume']))).toBeUndefined()
    expect(harnessResume(run({ state: 'failed' }), [])).toEqual({ kind: 'available' })
  })

  test('an Antigravity run that named no conversation has nothing to resume (adea#450)', () => {
    const rows = [{ installationId: 'inst-1', capabilities: ['resume'], family: 'antigravity' }]
    const ended = run({ state: 'completed' })
    expect(harnessResume(ended, rows)).toEqual({
      kind: 'unavailable',
      reason: 'This run recorded no conversation to resume',
    })
    expect(harnessResume({ ...ended, nativeConversationId: 'c-1' }, rows)).toEqual({
      kind: 'available',
    })
    // Other harnesses are as they were.
    expect(harnessResume(ended, [{ ...rows[0]!, family: 'codex' }])).toEqual({ kind: 'available' })
  })

  test('controls no route of a harness has are named in one line (adea#450)', () => {
    const [row] = buildHarnessInventoryRows(
      base([
        entry({
          limitations: [
            'history_is_native_not_adea',
            'steer_unsupported',
            'timed_wake_unsupported',
            'locked_read_only_unsupported',
          ],
        }),
      ])
    )
    expect(row!.unsupported).toBe('No mid-turn steering, timed wake or locked read-only')
    expect(unsupportedControlsLabel(['timed_wake_unsupported'])).toBe('No timed wake')
    expect(unsupportedControlsLabel(['history_is_native_not_adea'])).toBeUndefined()
  })

  test('labels the usage and confirmed-stop capabilities plainly', () => {
    expect(capabilityLabel('usage')).toBe('Usage')
    expect(capabilityLabel('cancel_confirmed')).toBe('Confirmed stop')
  })
})

describe('native Claude settings row (adea-ai/adea#262)', () => {
  const claude = entry({ id: 'inst-claude', family: 'claude-code', displayName: 'Claude Code' })

  test('only Claude Code offers the opt-in, and it is off until the workspace opts in', () => {
    const [codex, off] = buildHarnessInventoryRows(base([entry(), claude]))
    expect(codex).toMatchObject({ offersNativeSettings: false, nativeSettings: false })
    expect(off).toMatchObject({ offersNativeSettings: true, nativeSettings: false })
    const [, on] = buildHarnessInventoryRows(
      base([entry(), claude], {
        preferences: [preference({ harnessInstallationId: 'inst-claude', nativeSettings: true })],
      })
    )
    expect(on).toMatchObject({ offersNativeSettings: true, nativeSettings: true })
  })

  test("a project's preference does not opt the workspace in", () => {
    const [, row] = buildHarnessInventoryRows(
      base([entry(), claude], {
        preferences: [
          preference({
            harnessInstallationId: 'inst-claude',
            projectId: 'project-1',
            nativeSettings: true,
          }),
        ],
      })
    )
    expect(row?.nativeSettings).toBe(false)
  })
})
