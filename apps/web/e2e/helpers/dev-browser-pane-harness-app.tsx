import './harness.css'
import { createSignal, Loading } from 'solid-js'
import { render } from '@solidjs/web'

import {
  applyAppearanceFontSettings,
  DEFAULT_APPEARANCE_EDITOR_FONT_SETTINGS,
  type AppearanceEditorFontSettings,
} from '@adea-ai/ui/lib/appearance-font-settings'

import { BrowserPane } from '../../../../packages/dev-view/src/browser/browser-pane'
import { DevicesPane } from '../../../../packages/dev-view/src/devices/devices-pane'
import { DevLayoutView } from '../../../../packages/dev-view/src/layout/layout-view'
import { createLayoutState } from '../../../../packages/dev-view/src/layout/operations'
import { MachinesPane } from '../../../../packages/dev-view/src/machines/machines-pane'
import { ResourcesPane } from '../../../../packages/dev-view/src/resources/resources-pane'
import '@adea-ai/app-ui/dev-view.css'
import { Sheet } from '@adea-ai/ui/components/ui/sheet'
import type { DevRuntimeService } from '../../../../packages/dev-view/src/platform'
import {
  browserPaneFixtureScope,
  cookieFixtureMode,
  cookieImportCommitReply,
  cookieImportPlanReply,
  cookieSourceDomainsReply,
  cookieSourcesReply,
  type CookieFixtureLane,
} from './dev-browser-pane-cookie-fixtures'
import { Button } from '@adea-ai/ui/components/ui/button'
import { Toaster } from '@adea-ai/ui/components/ui/toast'
import type {
  BrowserLane,
  BrowserTarget,
  DevCommand,
  DevError,
  DevReply,
  PortRecord,
  ResourceSnapshot,
  ScreenshotRef,
} from '@adea-ai/types/dev-runtime'

import type { BrowserPaneHarnessReport } from './dev-browser-pane-harness'
import type { DevUtilityContextReader } from '../../../../packages/dev-view/src/utility-context'

const scope = browserPaneFixtureScope

const JANITOR_EPOCH = new Date(0).toISOString()

/** `?janitor=fixture` turns the janitor tab into a deterministic fixture:
 * three worktrees Adea never registered (their uncommitted-work and unpushed
 * facts arrive with the measure, like the host), a developer-tool cache, one
 * Derived Data entry, ten cache entries (past the show-more window), and one
 * Trash entry. Cleaning up is stateful: what a commit trashes leaves the
 * next scan. */
const janitorFixtureItems = [
  {
    id: 'jn-fix-wt-dirty',
    section: 'worktree',
    label: 'feature/login',
    pathLabel: '~/Developer/.worktrees/login-fix/proj-a',
    state: 'discovered',
    disposal: 'trash',
    worktree: { registered: false, repoLabel: 'proj-a' },
    observedAt: JANITOR_EPOCH,
  },
  {
    id: 'jn-fix-wt-clean',
    section: 'worktree',
    label: 'scratch',
    pathLabel: '~/.codex/worktrees/a1b2/proj-b',
    state: 'discovered',
    disposal: 'trash',
    worktree: { registered: false, repoLabel: 'proj-b' },
    observedAt: JANITOR_EPOCH,
  },
  {
    id: 'jn-fix-wt-stale',
    section: 'worktree',
    label: 'old-spike',
    pathLabel: '~/Developer/.worktrees/old-spike',
    state: 'discovered',
    disposal: 'prune',
    worktree: {
      registered: false,
      repoLabel: 'proj-a',
      prunableReason: 'gitdir file points to non-existent location',
    },
    observedAt: JANITOR_EPOCH,
  },
  {
    id: 'jn-fix-stale-modules',
    section: 'build_artifacts',
    label: 'Developer/old-proj · node_modules',
    pathLabel: '~/Developer/old-proj/node_modules',
    state: 'discovered',
    disposal: 'trash',
    modifiedAt: new Date(Date.now() - 75 * 86_400_000).toISOString(),
    observedAt: JANITOR_EPOCH,
  },
  {
    id: 'jn-fix-stale-dist',
    section: 'build_artifacts',
    label: 'Developer/old-proj · dist',
    pathLabel: '~/Developer/old-proj/dist',
    state: 'discovered',
    disposal: 'trash',
    modifiedAt: new Date(Date.now() - 75 * 86_400_000).toISOString(),
    observedAt: JANITOR_EPOCH,
  },
  {
    id: 'jn-fix-npm',
    section: 'dev_cache',
    label: 'npm cache',
    pathLabel: '~/.npm/_cacache',
    state: 'discovered',
    disposal: 'trash',
    observedAt: JANITOR_EPOCH,
  },
  {
    id: 'jn-fix-derived',
    section: 'derived_data',
    label: 'MyApp-abc123',
    pathLabel: '~/Library/Developer/Xcode/DerivedData/MyApp-abc123',
    state: 'discovered',
    disposal: 'trash',
    observedAt: JANITOR_EPOCH,
  },
  ...Array.from({ length: 10 }, (_, index) => ({
    id: `jn-fix-cache-${index}`,
    section: 'cache',
    label: `com.fixture.cache-${index}`,
    pathLabel: `~/Library/Caches/com.fixture.cache-${index}`,
    state: 'discovered',
    disposal: 'trash',
    observedAt: JANITOR_EPOCH,
  })),
  {
    id: 'jn-fix-trash',
    section: 'trash',
    label: 'old-download.zip',
    pathLabel: '~/.Trash/old-download.zip',
    state: 'discovered',
    disposal: 'trash_empty',
    observedAt: JANITOR_EPOCH,
  },
] as const

const janitorFixtureBytes: Record<string, string> = {
  'jn-fix-wt-dirty': String(734_003_200),
  'jn-fix-wt-clean': String(209_715_200),
  'jn-fix-npm': String(1_610_612_736),
  'jn-fix-stale-modules': String(2_147_483_648),
  'jn-fix-stale-dist': String(5_242_880),
  'jn-fix-docs-wt': String(104_857_600),
  'jn-fix-derived': String(52_428_800),
  'jn-fix-trash': String(90_000),
  ...Object.fromEntries(
    Array.from({ length: 10 }, (_, index) => [`jn-fix-cache-${index}`, String(1_000 + index)])
  ),
}

/** What the host reads from each healthy worktree with the measure. */
const janitorFixtureFacts: Record<string, { changes: string; unpushedCommits: number }> = {
  'jn-fix-wt-dirty': { changes: 'uncommitted', unpushedCommits: 2 },
  'jn-fix-wt-clean': { changes: 'clean', unpushedCommits: 0 },
}

/** Ids a committed plan moved to the Trash; the next scan no longer lists them. */
const janitorFixtureCleaned = new Set<string>()
let janitorFixtureLastPlan: readonly string[] = []
/** The last plan was a one-click quick clean: its items are removed for good. */
let janitorFixtureLastQuick = false

function janitorFixtureWithFacts<T extends { id: string; worktree?: object }>(item: T) {
  const facts = janitorFixtureFacts[item.id]
  return facts ? { ...item, worktree: { ...item.worktree, ...facts } } : { ...item }
}

/** The owner's added search folders (the fixture's stored preferences). A
 * worktree under `~/Documents` only surfaces once that folder is searched. */
let janitorFixtureFolders: readonly string[] = []
let janitorFixtureVersion = 1
const janitorFixtureDocsWorktree = {
  id: 'jn-fix-docs-wt',
  section: 'worktree',
  label: 'wip',
  pathLabel: '~/Documents/proj-c-wt',
  state: 'discovered',
  disposal: 'trash',
  worktree: { registered: false, repoLabel: 'proj-c' },
  observedAt: JANITOR_EPOCH,
} as const

function janitorFixtureAllItems() {
  return janitorFixtureFolders.some((folder) => folder.includes('Documents'))
    ? [...janitorFixtureItems, janitorFixtureDocsWorktree]
    : [...janitorFixtureItems]
}

function janitorFixturePreferences() {
  return {
    coverage: 'machine',
    includeAutomationApps: true,
    recognizedHarnesses: ['Codex'],
    portRange: { from: 1024, to: 65_535 },
    alerts: {
      residentBytesAbove: '2147483648',
      growthBytes: '524288000',
      growthWindowSeconds: 600,
      notify: 'badge',
      snoozeSeconds: 3600,
    },
    cleanup: {
      mode: 'ask',
      serverIdleSeconds: 14_400,
      suggestMergedWorktreesAfterSeconds: 259_200,
      quarantineRetentionSeconds: 604_800,
      retainedDataRetentionSeconds: 1_209_600,
    },
    protectedExecutables: ['postgres'],
    sampling: { visibleSeconds: 2, backgroundSeconds: 60 },
    janitorSearchFolders: [...janitorFixtureFolders],
    version: janitorFixtureVersion,
    updatedAt: JANITOR_EPOCH,
  }
}

function janitorFixtureReport(phase: 'junk' | 'full' | 'partial' = 'full') {
  return {
    items: janitorFixtureAllItems()
      .filter((item) => !janitorFixtureCleaned.has(item.id))
      // The junk phase answers before the repository search: no worktrees or
      // stale dependency folders yet.
      .filter(
        (item) =>
          phase !== 'junk' || (item.section !== 'worktree' && item.section !== 'build_artifacts')
      )
      .map((item) => ({ ...item })),
    observationGeneration: 4 + janitorFixtureCleaned.size + janitorFixtureVersion,
    ...(phase === 'junk'
      ? {}
      : {
          discovery: {
            repositoriesChecked: phase === 'partial' ? 3 : 7 + janitorFixtureFolders.length,
            truncated: phase === 'partial',
          },
        }),
    observedAt: JANITOR_EPOCH,
  }
}

/** `janitorSearch=slow`: the repository phase stays pending until the owner
 * stops it, so the "still looking" note and the Stop control can be asserted. */
let janitorFixtureStop: (() => void) | undefined

function janitorFixturePlan(itemIds: readonly string[], quickClean = false) {
  janitorFixtureLastPlan = itemIds
  janitorFixtureLastQuick = quickClean
  const items = janitorFixtureAllItems()
    .filter((item) => itemIds.includes(item.id))
    .map((item) => ({
      ...janitorFixtureWithFacts(item),
      bytes: janitorFixtureBytes[item.id],
    }))
  const total = itemIds.reduce((sum, id) => sum + Number(janitorFixtureBytes[id] ?? 0), 0)
  return {
    plan: {
      id: '00000000-0000-4000-8000-0000000000f1',
      operation: 'dev.resources.janitorCommit',
      scope,
      resource: {
        kind: 'janitor_plan',
        id: '00000000-0000-4000-8000-0000000000f1',
        generation: 4 + janitorFixtureCleaned.size + janitorFixtureVersion,
      },
      factVersions: { itemsDigest: 'f'.repeat(64) },
      steps: items.map((item, index) => ({
        id: `item-${index}`,
        kind: quickClean ? 'delete' : item.disposal,
        targetId: item.id,
        dependsOn: [],
      })),
      blockers: [],
      requiredApprovalIds: [],
      digest: 'e'.repeat(64),
      expiresAt: new Date(Date.now() + 600_000).toISOString(),
    },
    items,
    totalBytes: String(total),
    observedAt: JANITOR_EPOCH,
  }
}

/** A listener row Adea did not start, for the collapsed-section fixture. */
function foreignRow(index: number): import('@adea-ai/types/dev-runtime').ForeignProcessRecord {
  return {
    id: `browser-pane-fixture-foreign-${index}`,
    observationGeneration: 1,
    pid: 5000 + index,
    startIdentity: `browser-pane-fixture-foreign-start-${index}`,
    executableIdentity: `fixture-helper-${index}`,
    label: `fixture-helper-${index}`,
    cwdLabel: `~/Fixture/helper-${index}`,
    attribution: { kind: 'unknown' },
    listeningPorts: [7000 + index],
    childCount: 0,
    residentBytes: String(40_000_000 + index * 1_000_000),
    residentHistory: [],
    protection: 'none',
    stoppable: true,
    observedAt: new Date(0).toISOString(),
  }
}

let lane: BrowserLane = {
  id: 'browser-pane-fixture-lane',
  scope,
  runtimeSessionId: 'browser-pane-fixture-session',
  kind: 'task_owned',
  profileId: 'browser-pane-fixture-profile',
  state: 'ready',
  automationOwner:
    new URLSearchParams(window.location.search).get('owner') === 'agent'
      ? 'agent'
      : 'human_takeover',
  generation: 7,
}
const alternateLane: BrowserLane = {
  ...lane,
  id: 'browser-pane-fixture-lane-2',
  profileId: 'browser-pane-fixture-profile-2',
  generation: 9,
}
const previewUrl = 'http://localhost:5173/nested/page?mode=preview#details'
let currentUrl = 'http://localhost:5173/initial'
const commands: DevCommand[] = []
let screenshotSequence = 0
let nextDeferredScreenshotId: number | undefined
let nextScreenshotError: DevError | undefined
let deferredInventory: { command: DevCommand; resolve(reply: DevReply): void } | undefined
let deferNextLaneList = false
let deferredLaneList: { command: DevCommand; resolve(reply: DevReply): void } | undefined
let nextLaneControlError: DevError | undefined
const deferredScreenshots = new Map<
  number,
  { command: DevCommand; resolve(reply: DevReply): void }
>()
let nextDeferredScreenshotSequence = 0
let nextDeferredViewportSequence = 0
const deferredViewports = new Map<number, { command: DevCommand; resolve(reply: DevReply): void }>()
const queuedViewportIds: number[] = []
let nextDeferredAnnotateSequence = 0
let nextDeferredAnnotateId: number | undefined
const deferredAnnotations = new Map<
  number,
  { command: DevCommand; resolve(reply: DevReply): void }
>()
let nextDeferredCookiePlanId: number | undefined
let nextDeferredCookiePlanSequence = 0
const deferredCookiePlans = new Map<
  number,
  {
    command: DevCommand
    lane: CookieFixtureLane
    mode: ReturnType<typeof cookieFixtureMode>
    resolve(reply: DevReply): void
  }
>()
let nextDeferredCookieCommitId: number | undefined
let nextDeferredCookieCommitSequence = 0
const deferredCookieCommits = new Map<
  number,
  {
    command: DevCommand
    lane: CookieFixtureLane
    mode: ReturnType<typeof cookieFixtureMode>
    resolve(reply: DevReply): void
  }
>()
const initialSessionId = lane.runtimeSessionId
const [canonicalSession, setCanonicalSession] = createSignal({
  runtimeSessionId: initialSessionId,
  sessionGeneration: 7,
  revision: 1,
})

// `lanes=none` starts the session without a lane, like a fresh session on the desktop host: the
// pane must create one through the host's scope-free default policy.
let laneCreated = false
function browserLanes(): readonly BrowserLane[] {
  const mode = new URLSearchParams(window.location.search).get('lanes')
  if (mode === 'none' && !laneCreated) return []
  return mode === 'multiple' ? [lane, alternateLane] : [lane]
}

function cookiesFixtureMode() {
  return cookieFixtureMode(new URLSearchParams(window.location.search))
}

function cookieLaneSnapshot(): CookieFixtureLane {
  return { id: lane.id, generation: lane.generation, state: lane.state }
}

const port: PortRecord = {
  id: 'browser-pane-fixture-port',
  scope,
  protocol: 'tcp',
  host: 'localhost',
  port: 5173,
  owner: 'adea',
  runtimeSessionId: lane.runtimeSessionId,
  preview: { browserLaneId: lane.id, url: previewUrl },
  state: 'observed',
  observedAt: new Date(0).toISOString(),
}

function reply(command: DevCommand, value: unknown): DevReply {
  return {
    schemaVersion: 1,
    operation: command.operation,
    requestId: command.requestId,
    ok: true,
    value,
    observedAt: new Date(0).toISOString(),
  } as DevReply
}

function errorReply(command: DevCommand, error: DevError): DevReply {
  return {
    schemaVersion: 1,
    operation: command.operation,
    requestId: command.requestId,
    ok: false,
    error,
    observedAt: new Date(0).toISOString(),
  } as DevReply
}

function screenshotRef(id?: string): ScreenshotRef {
  screenshotSequence += 1
  return {
    id: id ?? `00000000-0000-4000-8000-${String(screenshotSequence).padStart(12, '0')}`,
    scope,
    ownerId: 'browser-pane-fixture-owner',
    laneKind: lane.kind,
    profileId: lane.profileId,
    origin: 'http://localhost:5173',
    viewport: { width: 1280, height: 720, deviceScaleFactor: 1 },
    redacted: false,
    contentType: 'image/png',
    byteLength: '12345',
    width: 1280,
    height: 720,
    sha256: '0'.repeat(64),
    expiresAt: '2099-01-02T03:04:05.000Z',
  }
}

const deferredControls = {
  deferNextScreenshot(): number {
    nextDeferredScreenshotSequence += 1
    nextDeferredScreenshotId = nextDeferredScreenshotSequence
    return nextDeferredScreenshotSequence
  },
  resolveScreenshot(requestId: number, reference: ScreenshotRef): void {
    const pending = deferredScreenshots.get(requestId)
    if (!pending) throw new Error(`deferred screenshot ${requestId} is not pending`)
    deferredScreenshots.delete(requestId)
    pending.resolve(reply(pending.command, reference))
  },
  rejectScreenshot(requestId: number, error: DevError): void {
    const pending = deferredScreenshots.get(requestId)
    if (!pending) throw new Error(`deferred screenshot ${requestId} is not pending`)
    deferredScreenshots.delete(requestId)
    pending.resolve(errorReply(pending.command, error))
  },
  failNextScreenshot(error: DevError): void {
    nextScreenshotError = error
  },
  deferLaneListRefresh(): void {
    deferNextLaneList = true
  },
  resolvePendingLaneList(): void {
    if (!deferredLaneList) throw new Error('lane list refresh is not pending')
    const { command, resolve } = deferredLaneList
    deferredLaneList = undefined
    resolve(reply(command, { items: browserLanes() }))
  },
  failNextLaneControl(error: DevError): void {
    nextLaneControlError = error
  },
  deferNextViewport(): number {
    nextDeferredViewportSequence += 1
    queuedViewportIds.push(nextDeferredViewportSequence)
    return nextDeferredViewportSequence
  },
  resolveViewport(requestId: number): void {
    const pending = deferredViewports.get(requestId)
    if (!pending) throw new Error(`deferred viewport ${requestId} is not pending`)
    deferredViewports.delete(requestId)
    pending.resolve(reply(pending.command, {}))
  },
  rejectViewport(requestId: number, error: DevError): void {
    const pending = deferredViewports.get(requestId)
    if (!pending) throw new Error(`deferred viewport ${requestId} is not pending`)
    deferredViewports.delete(requestId)
    pending.resolve(errorReply(pending.command, error))
  },
  advanceLaneGeneration(): void {
    lane = { ...lane, generation: lane.generation + 1 }
  },
  deferNextAnnotate(): number {
    nextDeferredAnnotateSequence += 1
    nextDeferredAnnotateId = nextDeferredAnnotateSequence
    return nextDeferredAnnotateSequence
  },
  deferNextCookiePlan(): number {
    nextDeferredCookiePlanSequence += 1
    nextDeferredCookiePlanId = nextDeferredCookiePlanSequence
    return nextDeferredCookiePlanSequence
  },
  resolveCookiePlan(requestId: number): void {
    const pending = deferredCookiePlans.get(requestId)
    if (!pending) throw new Error(`deferred cookie plan ${requestId} is not pending`)
    deferredCookiePlans.delete(requestId)
    pending.resolve(cookieImportPlanReply(pending.command, pending.lane, pending.mode))
  },
  deferNextCookieCommit(): number {
    nextDeferredCookieCommitSequence += 1
    nextDeferredCookieCommitId = nextDeferredCookieCommitSequence
    return nextDeferredCookieCommitSequence
  },
  resolveCookieCommit(requestId: number): void {
    const pending = deferredCookieCommits.get(requestId)
    if (!pending) throw new Error(`deferred cookie commit ${requestId} is not pending`)
    deferredCookieCommits.delete(requestId)
    pending.resolve(cookieImportCommitReply(pending.command, pending.lane, pending.mode))
  },
  switchSession(): void {
    setCanonicalSession((current) => {
      const runtimeSessionId =
        current.runtimeSessionId === initialSessionId
          ? 'browser-pane-fixture-session-2'
          : initialSessionId
      lane = { ...lane, runtimeSessionId }
      return {
        runtimeSessionId,
        sessionGeneration: current.sessionGeneration + 1,
        revision: current.revision + 1,
      }
    })
  },
  resolveAnnotate(requestId: number, value: unknown): void {
    const pending = deferredAnnotations.get(requestId)
    if (!pending) throw new Error(`deferred annotation ${requestId} is not pending`)
    deferredAnnotations.delete(requestId)
    pending.resolve(reply(pending.command, value))
  },
  rejectAnnotate(requestId: number, error: DevError): void {
    const pending = deferredAnnotations.get(requestId)
    if (!pending) throw new Error(`deferred annotation ${requestId} is not pending`)
    deferredAnnotations.delete(requestId)
    pending.resolve(errorReply(pending.command, error))
  },
  closeFixtureLane(): void {
    // Mirrors the registry's close: the state flips, ownership drops, and the
    // generation stays — the pane's cached binding remains the truth.
    lane = { ...lane, state: 'closed', automationOwner: 'none' }
  },
  reopenFixtureLane(): void {
    lane = { ...lane, state: 'ready' }
  },
}

const runtime = {
  state: () => ({ status: 'ready' as const }),
  preferenceScope: () => scope,
  execute: async (command: DevCommand) => {
    commands.push(command)
    switch (command.operation) {
      case 'dev.browser.lanes':
        if (deferNextLaneList) {
          deferNextLaneList = false
          return await new Promise<DevReply>((resolve) => {
            deferredLaneList = { command, resolve }
          })
        }
        return reply(command, { items: browserLanes() })
      case 'dev.browser.profilePolicies':
        // The desktop host offers only its defaults, minted with the nil scope.
        return reply(command, {
          items: (['human_embedded', 'task_owned', 'user_context'] as const).map((kind) => ({
            id: `default:${kind}`,
            scope: {
              accountId: '00000000-0000-4000-8000-000000000000',
              workspaceId: '00000000-0000-4000-8000-000000000000',
              runtimeNodeId: '00000000-0000-4000-8000-000000000000',
            },
            label: `default-${kind.replaceAll('_', '-')}`,
            allowedPermissions: [],
            version: 1,
          })),
        })
      case 'dev.browser.laneCreate':
        laneCreated = true
        return reply(command, lane)
      case 'dev.browser.targets': {
        const worker: BrowserTarget = {
          id: 'browser-pane-fixture-worker',
          browserLaneId: lane.id,
          type: 'worker',
          url: 'https://worker.example.invalid',
          title: 'Browser pane service worker',
          generation: lane.generation,
        }
        const target: BrowserTarget = {
          id: 'browser-pane-fixture-target',
          browserLaneId: lane.id,
          type: 'page',
          url: currentUrl,
          title: 'Browser pane fixture',
          generation: lane.generation,
        }
        return reply(command, { items: [worker, target] })
      }
      case 'dev.resources.ports':
        return reply(command, { items: [port] })
      case 'dev.resources.snapshot': {
        // `resources=many-foreign` pads the "Elsewhere on this machine"
        // section past the show-more window so the collapsed-list assertions
        // have a section to measure.
        const manyForeign =
          new URLSearchParams(window.location.search).get('resources') === 'many-foreign'
        return reply(command, {
          processes: [
            {
              id: 'browser-pane-fixture-process',
              scope,
              runtimeSessionId: lane.runtimeSessionId,
              ownerKind: 'browser',
              ownerId: lane.id,
              pid: 4100,
              startIdentity: 'browser-pane-fixture-process-start',
              executableIdentity: 'browser-pane-fixture-browser',
              generation: lane.generation,
              state: 'running',
            },
          ],
          ports: [port],
          ...(manyForeign
            ? {
                foreign: Array.from({ length: 12 }, (_, index) => foreignRow(index)),
              }
            : {}),
          metrics: [],
          retainedData: [],
          observedAt: new Date(0).toISOString(),
        } satisfies ResourceSnapshot)
      }
      case 'dev.resources.preferences':
        return reply(command, janitorFixturePreferences())
      case 'dev.resources.preferencesUpdate': {
        const body = command.body as {
          expectedVersion?: number
          preferences?: { janitorSearchFolders?: readonly string[] }
        }
        janitorFixtureFolders = [...(body.preferences?.janitorSearchFolders ?? [])]
        janitorFixtureVersion += 1
        return reply(command, janitorFixturePreferences())
      }
      case 'dev.resources.janitorScan': {
        const phase = (command.body as { phase?: string }).phase
        const slow = new URLSearchParams(window.location.search).get('janitorSearch') === 'slow'
        if (phase === 'junk') return reply(command, janitorFixtureReport('junk'))
        if (phase === 'stop') {
          janitorFixtureStop?.()
          return reply(command, janitorFixtureReport('partial'))
        }
        if (phase === 'repositories' && slow) {
          await new Promise<void>((resolve) => {
            janitorFixtureStop = resolve
          })
          return reply(command, janitorFixtureReport('partial'))
        }
        return reply(command, janitorFixtureReport())
      }
      case 'dev.resources.janitorMeasure':
        return reply(command, {
          items: ((command.body as { ids?: string[] }).ids ?? [])
            .map((id) => janitorFixtureAllItems().find((item) => item.id === id))
            .filter((item): item is NonNullable<typeof item> => item !== undefined)
            .map((item) => ({
              ...janitorFixtureWithFacts(item),
              state: 'measured',
              bytes: janitorFixtureBytes[item.id],
              modifiedAt: JANITOR_EPOCH,
            })),
          observedAt: JANITOR_EPOCH,
        })
      case 'dev.resources.janitorPlan':
        return reply(
          command,
          janitorFixturePlan(
            (command.body as { itemIds?: string[] }).itemIds ?? [],
            (command.body as { quickClean?: boolean }).quickClean === true
          )
        )
      case 'dev.resources.janitorCommit':
        return reply(command, {
          outcomes: janitorFixtureAllItems()
            .filter((item) => janitorFixtureLastPlan.includes(item.id))
            .map((item) => {
              janitorFixtureCleaned.add(item.id)
              if (janitorFixtureLastQuick) return { itemId: item.id, outcome: 'deleted' }
              return {
                itemId: item.id,
                outcome: item.disposal === 'prune' ? 'pruned' : 'trashed',
                ...(item.disposal === 'prune'
                  ? {}
                  : {
                      detail: `~/.Trash/${item.label.replaceAll('/', '-')}${item.section === 'worktree' ? ' · unregistered from Git' : ''}`,
                    }),
              }
            }),
          observedAt: JANITOR_EPOCH,
        })
      case 'dev.resources.usage':
        return reply(command, { items: [] })
      case 'dev.device.list':
        if (new URLSearchParams(window.location.search).get('inventory') === 'failed') {
          return errorReply(command, {
            code: 'unavailable',
            message: 'fixture inventory read failed',
            retryable: true,
          })
        }
        if (new URLSearchParams(window.location.search).get('inventory') === 'pending') {
          return await new Promise<DevReply>((resolve) => {
            deferredInventory = { command, resolve }
          })
        }
        const simulatorInventory = {
          id: 'ios:probe-simulator',
          kind: 'ios_simulator',
          name: 'iPhone 16 Pro (iOS 18.2)',
          platform: 'ios',
          state: 'available',
          generation: 3,
          observedAt: new Date(0).toISOString(),
        } satisfies import('@adea-ai/types/dev-runtime').DeviceInventoryItem
        return reply(command, {
          items: [
            {
              id: 'adea:responsive',
              kind: 'responsive',
              name: 'Responsive viewport',
              platform: 'responsive',
              state: 'available',
              generation: 1,
              observedAt: new Date(0).toISOString(),
            },
            // `inventory=devices` adds a simulator row so the device-row
            // layout assertions have an action control to measure.
            ...(new URLSearchParams(window.location.search).get('inventory') === 'devices'
              ? [simulatorInventory]
              : []),
          ],
        })
      case 'dev.device.sessions':
        return reply(command, { items: [] })
      case 'dev.device.capabilities': {
        const available =
          new URLSearchParams(window.location.search).get('capabilities') === 'available'
        const observedAt = new Date(0).toISOString()
        return reply(command, {
          items: [
            {
              platform: 'ios',
              state: available ? 'available' : 'unavailable',
              ...(!available ? { missingPiece: 'xcrun_simctl' } : {}),
              observedAt,
            },
            { platform: 'android', state: 'available', observedAt },
          ],
          observedAt,
        })
      }
      case 'dev.browser.diagnostics':
        return reply(command, { items: [] })
      case 'dev.browser.cookieSources':
        return cookieSourcesReply(command, cookiesFixtureMode())
      case 'dev.browser.cookieSourceDomains':
        return cookieSourceDomainsReply(command)
      case 'dev.browser.cookieImportPlan': {
        if (nextDeferredCookiePlanId !== undefined) {
          const requestId = nextDeferredCookiePlanId
          nextDeferredCookiePlanId = undefined
          const laneSnapshot = cookieLaneSnapshot()
          const mode = cookiesFixtureMode()
          return await new Promise<DevReply>((resolve) => {
            deferredCookiePlans.set(requestId, {
              command,
              lane: laneSnapshot,
              mode,
              resolve,
            })
          })
        }
        return cookieImportPlanReply(command, lane, cookiesFixtureMode())
      }
      case 'dev.browser.cookieImportCommit': {
        if (nextDeferredCookieCommitId !== undefined) {
          const requestId = nextDeferredCookieCommitId
          nextDeferredCookieCommitId = undefined
          const laneSnapshot = cookieLaneSnapshot()
          const mode = cookiesFixtureMode()
          return await new Promise<DevReply>((resolve) => {
            deferredCookieCommits.set(requestId, {
              command,
              lane: laneSnapshot,
              mode,
              resolve,
            })
          })
        }
        return cookieImportCommitReply(command, lane, cookiesFixtureMode())
      }
      case 'dev.browser.navigate': {
        const url = command.body.url
        if (typeof url === 'string') currentUrl = url
        return reply(command, {
          browserLaneId: lane.id,
          targetId: 'browser-pane-fixture-target',
          finalUrl: currentUrl,
          status: 200,
        })
      }
      case 'dev.browser.inspect':
        return reply(command, {
          targetId: 'browser-pane-fixture-target',
          nodeId: '42',
          role: 'button',
          name: 'Submit request',
          bounds: { x: 12, y: 24, width: 80, height: 32 },
          observedAt: new Date(0).toISOString(),
        })
      case 'dev.browser.screenshot': {
        if (nextScreenshotError) {
          const error = nextScreenshotError
          nextScreenshotError = undefined
          return errorReply(command, error)
        }
        if (nextDeferredScreenshotId !== undefined) {
          const requestId = nextDeferredScreenshotId
          nextDeferredScreenshotId = undefined
          return await new Promise<DevReply>((resolve) => {
            deferredScreenshots.set(requestId, { command, resolve })
          })
        }
        return reply(command, screenshotRef())
      }
      case 'dev.browser.viewport': {
        const requestId = queuedViewportIds.shift()
        if (requestId !== undefined) {
          return await new Promise<DevReply>((resolve) => {
            deferredViewports.set(requestId, { command, resolve })
          })
        }
        return reply(command, {})
      }
      case 'dev.browser.annotate': {
        if (nextDeferredAnnotateId !== undefined) {
          const requestId = nextDeferredAnnotateId
          nextDeferredAnnotateId = undefined
          return await new Promise<DevReply>((resolve) => {
            deferredAnnotations.set(requestId, { command, resolve })
          })
        }
        const annotation = command.body.annotation as {
          kind: string
          x: number
          y: number
          width?: number
          height?: number
          text?: string
        }
        return reply(command, {
          targetId: command.body.targetId,
          kind: annotation.kind,
          x: annotation.x,
          y: annotation.y,
          ...(annotation.width === undefined ? {} : { width: annotation.width }),
          ...(annotation.height === undefined ? {} : { height: annotation.height }),
          ...(annotation.text === undefined ? {} : { text: annotation.text }),
          id: '00000000-0000-4000-8000-00000000a001',
          screenshotId: '00000000-0000-4000-8000-00000000b002',
          createdAt: new Date(0).toISOString(),
        })
      }
      case 'dev.browser.takeover':
      case 'dev.browser.release': {
        if (nextLaneControlError) {
          const error = nextLaneControlError
          nextLaneControlError = undefined
          return errorReply(command, error)
        }
        lane = {
          ...lane,
          automationOwner: command.operation === 'dev.browser.release' ? 'agent' : 'human_takeover',
          generation: lane.generation + 1,
        }
        return reply(command, lane)
      }
      default:
        return reply(command, {})
    }
  },
} as unknown as DevRuntimeService

const utilityContext: DevUtilityContextReader = () => {
  const session = canonicalSession()
  return {
    view: 'dev',
    runtime,
    scope,
    projectId: 'browser-pane-fixture-project',
    runtimeSessionId: session.runtimeSessionId,
    sessionGeneration: session.sessionGeneration,
    worktreeId: 'browser-pane-fixture-worktree',
    revision: session.revision,
  }
}

let dispose: (() => void) | undefined

const harness = {
  setFonts(settings: AppearanceEditorFontSettings): void {
    applyAppearanceFontSettings(document.documentElement, settings)
  },
  resetFonts(): void {
    applyAppearanceFontSettings(document.documentElement, DEFAULT_APPEARANCE_EDITOR_FONT_SETTINGS)
  },
  report(): BrowserPaneHarnessReport {
    return {
      commands: commands.map(({ operation, body, resource }) => ({
        operation,
        body,
        ...(resource ? { resource } : {}),
      })),
    }
  },
  resolvePendingInventory(): void {
    if (!deferredInventory) throw new Error('device inventory request is not pending')
    const { command, resolve } = deferredInventory
    deferredInventory = undefined
    resolve(
      reply(command, {
        items: [
          {
            id: 'adea:responsive',
            kind: 'responsive',
            name: 'Responsive viewport',
            platform: 'responsive',
            state: 'available',
            generation: 1,
            observedAt: new Date(0).toISOString(),
          },
        ],
      })
    )
  },
  ...deferredControls,
  unmount(): void {
    dispose?.()
    dispose = undefined
  },
}

declare global {
  interface Window {
    browserPaneHarness: typeof harness
  }
}

const root = document.getElementById('harness-root')
if (!root) throw new Error('browser pane harness root missing')
const showContextControl =
  new URLSearchParams(window.location.search).get('context-control') === 'enabled'

dispose = render(() => {
  const pane = new URLSearchParams(window.location.search).get('pane')
  if (pane?.startsWith('layout-'))
    return (
      <DevLayoutView
        state={createLayoutState({
          kind: 'leaf',
          id: 'placeholder',
          pane: pane === 'layout-editor' ? 'editor' : 'terminal',
        })}
        unavailable={pane !== 'layout-terminal-available'}
        onClose={() => 'placeholder'}
        onFocus={() => {}}
        onResize={() => {}}
        onMoveTo={() => {}}
      />
    )
  return (
    <>
      {showContextControl && (
        <>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => deferredControls.switchSession()}
          >
            Switch runtime session
          </Button>
          <output data-testid="canonical-session">{canonicalSession().runtimeSessionId}</output>
        </>
      )}
      {pane === 'devices' ? (
        <DevicesPane context={utilityContext} />
      ) : pane === 'machines' ? (
        // The Agents tab's Machines section sits directly in the utility panel's
        // unpadded content area, so the harness mounts it in the same container.
        <div class="dev-utility-panel__content" data-testid="utility-content">
          <MachinesPane
            machines={[
              {
                name: 'build-box',
                hostname: 'build-box.local',
                state: 'connected',
                version: '1.4.0',
                temporary: false,
              },
            ]}
            roots={[
              {
                id: 'root-1',
                machine: 'build-box',
                path: '/srv/work',
                label: 'work',
                addedAt: '2026-11-03T00:00:00.000Z',
                runtimeSessionId: 'session-1',
              },
            ]}
            busy={false}
            add={{ step: 'idle' }}
            configHosts={[
              { alias: 'devbox', hostname: '10.0.0.4', port: 22, user: 'dev', known: true },
              { alias: 'gpu', hostname: 'gpu.internal', port: 2222, user: 'ops', known: false },
              { alias: 'build-box', hostname: 'build-box.local', port: 22, known: true },
              {
                alias: 'nas.tail1234.ts.net',
                hostname: 'nas.tail1234.ts.net',
                port: 22,
                known: false,
                source: 'tailscale',
                label: 'nas',
              },
            ]}
            gitStatus={() => undefined}
            onStartAdd={() => {}}
            onApproveHostKey={() => {}}
            onInstall={() => {}}
            onCancelAdd={() => {}}
            onReconnect={() => {}}
            onRemove={() => {}}
            onAddRoot={() => {}}
            onRemoveRoot={() => {}}
            onCheckGit={() => {}}
          />
        </div>
      ) : pane === 'resources' ? (
        // ResourcesPane renders the sheet content itself (pinned bands +
        // scrolling body), so the harness mounts the same Sheet root the real
        // host uses.
        <Sheet open onOpenChange={() => {}}>
          <ResourcesPane
            runtime={runtime}
            runtimeSessionId={lane.runtimeSessionId}
            {...(new URLSearchParams(window.location.search).get('pick') === '1'
              ? { pickFolder: async () => '/Users/fixture/Documents' }
              : {})}
          />
        </Sheet>
      ) : (
        // Inside a Loading boundary, as the utility host mounts it: the pane's reads are async.
        <Loading fallback={null}>
          <BrowserPane context={utilityContext} />
        </Loading>
      )}
      <Toaster position="bottom-right" />
    </>
  )
}, root)
window.browserPaneHarness = harness
