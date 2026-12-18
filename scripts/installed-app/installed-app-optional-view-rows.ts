// The optional-view rows of the installed-desktop acceptance lane (#536,
// "2026-10-21 current stable artifact acceptance").
//
// The rows drive the client the installed application serves, over its own
// origin, the same way `installed-app-ui-rows.ts` does. Each scenario starts in
// a NEW browser context, so the client's storage starts empty or holds exactly
// the record the scenario seeds. That is a fresh client profile, not a fresh
// native install. The native install, its WebView profile and the shell's own
// network are proved only by the installed run that calls these rows.
//
// What the rows assert is what a person sees in the rail and the App Library:
//   - a first install shows only Agent and Dev;
//   - Virtual, Kanban and Source control appear only after an explicit Enable;
//   - disable, re-enable and reload keep the choice;
//   - a record an older build wrote keeps its explicit choices, and an
//     unreadable record falls back to Agent and Dev and is quarantined, not
//     erased;
//   - the client makes no Agent Sim request and opens no frame before Virtual
//     is enabled.
//
// A row that cannot be proved from the page is `pending`, never a pass.
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'

import { chromium, type Browser, type BrowserContext, type Page } from '@playwright/test'
import { Effect } from 'effect'
import {
  hostNative,
  hostSync,
  runHostEffect,
  type HostOperationFailure,
} from '../tooling/host-effect.ts'

import type { UiRow } from './installed-app-ui-rows'
import {
  CORE_VIEW_IDS,
  OPTIONAL_VIEW_IDS,
  OPTIONAL_VIEW_NAMES,
  RAIL_PREFERENCES_KEY,
  RAIL_QUARANTINE_KEY,
  assessRail,
  enabledOptionalViews,
  isAgentSimRequest,
} from './installed-app-optional-view-verdicts'

export { INSTALLED_APP_OPTIONAL_VIEW_ROW_IDS } from './installed-app-optional-view-verdicts'

function row(input: Omit<UiRow, 'ok' | 'evidence'>): UiRow {
  return { ...input, evidence: 'installed-app-origin', ok: input.status === 'pass' }
}

/** The part of a browser the rows use: one context per scenario. */
export type OptionalViewBrowser = Pick<Browser, 'newContext' | 'close'>
export type OptionalViewBrowserLauncher = () => Promise<OptionalViewBrowser>

export type OptionalViewRowsOptions = Readonly<{
  /** Defaults to Chromium. */
  launchBrowser?: OptionalViewBrowserLauncher
  /**
   * Installs what a non-installed rehearsal needs on each new context (the web dev build's
   * mocked workspace API). The installed run passes nothing: its origin answers for itself.
   */
  prepareContext?: (context: BrowserContext) => Promise<void>
  /** How long to wait for the rail after a navigation. */
  railTimeoutMs?: number
}>

/** The rail's view entries: the buttons of the `Workspace views` group, by their row id. */
async function railViews(page: Page, timeoutMs: number): Promise<string[]> {
  const entries = page.getByRole('group', { name: 'Workspace views' }).getByRole('button')
  await entries
    .first()
    .waitFor({ state: 'attached', timeout: timeoutMs })
    .catch(() => undefined)
  // One settle so a preference change that is still rendering is not read half done.
  await page.waitForTimeout(300)
  const ids = await entries.evaluateAll((elements) =>
    elements.map((element) => element.getAttribute('data-row-id') ?? '')
  )
  return ids.filter((id) => id.startsWith('rail-view:')).map((id) => id.slice('rail-view:'.length))
}

async function storedRecord(page: Page, key: string): Promise<string | null> {
  return page.evaluate((name) => {
    try {
      return localStorage.getItem(name)
    } catch {
      return null
    }
  }, key)
}

async function openLibrary(page: Page): Promise<boolean> {
  const control = page.getByRole('button', { name: 'App Library', exact: true }).first()
  if (!(await control.isVisible().catch(() => false))) return false
  await control.click()
  return page
    .getByRole('heading', { name: 'App Library' })
    .first()
    .waitFor({ state: 'visible', timeout: 15_000 })
    .then(() => true)
    .catch(() => false)
}

/** Clicks `Enable <name>` or `Disable <name>` on the library tile; false when it is not offered. */
async function toggleTile(page: Page, verb: 'Enable' | 'Disable', name: string): Promise<boolean> {
  const control = page.getByRole('button', { name: `${verb} ${name}`, exact: true }).first()
  if (!(await control.isVisible().catch(() => false))) return false
  await control.click()
  await page
    .getByRole('button', {
      name: `${verb === 'Enable' ? 'Disable' : 'Enable'} ${name}`,
      exact: true,
    })
    .first()
    .waitFor({ state: 'visible', timeout: 5_000 })
    .catch(() => undefined)
  return true
}

/**
 * Runs the optional-view rows against an origin the installed application serves.
 * Screenshots go under `<artifactDirectory>/screenshots/optional-*.png`.
 */
export function runInstalledAppOptionalViewRows(
  origin: string,
  artifactDirectory: string,
  options: OptionalViewRowsOptions = {}
): Promise<UiRow[]> {
  return runHostEffect(runInstalledAppOptionalViewRowsEffect(origin, artifactDirectory, options))
}

/** The optional-view rows as one scoped program: the screenshot directory, the browser and the rows. */
export const runInstalledAppOptionalViewRowsEffect = (
  origin: string,
  artifactDirectory: string,
  options: OptionalViewRowsOptions = {}
): Effect.Effect<UiRow[], HostOperationFailure> =>
  Effect.scoped(
    Effect.gen(function* () {
      const screenshotDirectory = join(artifactDirectory, 'screenshots')
      yield* hostSync(() => mkdirSync(screenshotDirectory, { recursive: true }))
      const launch = options.launchBrowser ?? (() => chromium.launch())
      // The browser, and with it every scenario's context, is closed however the rows end; a
      // failed close is reported as the original error.
      const browser = yield* Effect.acquireRelease(
        hostNative(() => launch()),
        (opened) => Effect.promise(() => opened.close())
      )
      return yield* hostNative(() =>
        driveOptionalViewRows(browser, origin, screenshotDirectory, options)
      )
    })
  )

/** The five scenarios, each in a fresh context of a browser the caller owns. */
async function driveOptionalViewRows(
  browser: OptionalViewBrowser,
  origin: string,
  screenshotDirectory: string,
  options: OptionalViewRowsOptions
): Promise<UiRow[]> {
  const rows: UiRow[] = []
  const railTimeoutMs = options.railTimeoutMs ?? 60_000
  let shot = 0
  const shoot = async (page: Page, name: string) => {
    shot += 1
    const file = `optional-${String(shot).padStart(2, '0')}-${name}.png`
    try {
      await page.screenshot({ path: join(screenshotDirectory, file) })
      return file
    } catch {
      return undefined
    }
  }
  const fresh = async (seed?: string) => {
    const context = await browser.newContext({ viewport: { width: 1280, height: 840 } })
    await options.prepareContext?.(context)
    if (seed !== undefined)
      // Seeds once per context: a reload must read what the client wrote, not the seed again.
      await context.addInitScript(
        ({ key, value }) => {
          if (sessionStorage.getItem('adea:optional-view-rows:seeded')) return
          localStorage.setItem(key, value)
          sessionStorage.setItem('adea:optional-view-rows:seeded', '1')
        },
        { key: RAIL_PREFERENCES_KEY, value: seed }
      )
    const page = await context.newPage()
    return { context, page }
  }
  const reload = async (page: Page) => {
    await page.reload({ waitUntil: 'domcontentloaded', timeout: 60_000 })
    return railViews(page, railTimeoutMs)
  }

  try {
    // ── Scenario 1: a first install, then opt in, disable, re-enable. ──────
    {
      const { context, page } = await fresh()
      const simRequests: string[] = []
      let optedIn = false
      page.on('request', (request) => {
        if (!optedIn && isAgentSimRequest(request.url(), origin))
          simRequests.push(request.url().slice(0, 200))
      })
      await page.goto(origin, { waitUntil: 'domcontentloaded', timeout: 60_000 })
      const firstRail = await railViews(page, railTimeoutMs)
      const first = assessRail(firstRail, CORE_VIEW_IDS)
      rows.push(
        row({
          id: 'ui-first-install-rail-shows-only-agent-and-dev',
          expected: 'a first install shows exactly the Agent and Dev views in the rail',
          ...first,
          screenshot: await shoot(page, 'first-install'),
        })
      )
      const firstRecord = enabledOptionalViews(await storedRecord(page, RAIL_PREFERENCES_KEY))
      rows.push(
        row({
          id: 'ui-first-install-enables-no-optional-view',
          expected: 'a first install stores no preference that enables an optional view',
          status: firstRecord !== 'unreadable' && firstRecord.length === 0 ? 'pass' : 'fail',
          actual:
            firstRecord === 'unreadable'
              ? 'the stored rail record was unreadable'
              : firstRecord.length === 0
                ? 'no stored record enables Virtual, Kanban or Source control'
                : `the stored record enables ${firstRecord.join(', ')}`,
        })
      )

      // Walk the defaults before opting in, so the no-Sim observation covers them.
      for (const name of ['Agent view', 'Dev view']) {
        const control = page.getByRole('button', { name, exact: true }).first()
        if (await control.isVisible().catch(() => false)) {
          await control.click()
          await page.waitForTimeout(1_000)
        }
      }
      const libraryOpen = await openLibrary(page)
      const offered: string[] = []
      const alreadyOn: string[] = []
      for (const id of OPTIONAL_VIEW_IDS) {
        const name = OPTIONAL_VIEW_NAMES[id]
        if (
          await page
            .getByRole('button', { name: `Enable ${name}`, exact: true })
            .first()
            .isVisible()
            .catch(() => false)
        )
          offered.push(id)
        if (
          await page
            .getByRole('button', { name: `Disable ${name}`, exact: true })
            .first()
            .isVisible()
            .catch(() => false)
        )
          alreadyOn.push(id)
      }
      const railWithLibrary = await railViews(page, railTimeoutMs)
      const explicit =
        libraryOpen &&
        offered.length === OPTIONAL_VIEW_IDS.length &&
        alreadyOn.length === 0 &&
        assessRail(railWithLibrary, CORE_VIEW_IDS).status === 'pass'
      rows.push(
        row({
          id: 'ui-optional-views-need-an-explicit-enable',
          expected:
            'the App Library offers Enable for Virtual, Kanban and Source control, none is on, and browsing the library adds nothing to the rail',
          status: explicit ? 'pass' : 'fail',
          actual: libraryOpen
            ? `Enable offered for ${offered.join(', ') || 'none'}; already on: ${alreadyOn.join(', ') || 'none'}; rail ${railWithLibrary.join(', ')}`
            : 'the App Library did not open',
          screenshot: await shoot(page, 'library-before-opt-in'),
        })
      )
      const frames = page.frames().length
      rows.push(
        row({
          id: 'ui-no-agent-sim-request-before-opt-in',
          expected:
            'before Virtual is enabled the client requests no Agent Sim payload, route or other origin, and opens no frame',
          status: simRequests.length === 0 && frames === 1 ? 'pass' : 'fail',
          actual:
            simRequests.length === 0 && frames === 1
              ? 'no Agent Sim request and no child frame while loading, opening Agent, Dev and the App Library (client network only; the native shell network is not observed here)'
              : `${simRequests.length} Agent Sim request(s)${simRequests[0] ? `, first ${simRequests[0]}` : ''}; ${frames - 1} child frame(s)`,
        })
      )

      optedIn = true
      const enabled: string[] = []
      for (const id of OPTIONAL_VIEW_IDS)
        if (await toggleTile(page, 'Enable', OPTIONAL_VIEW_NAMES[id])) enabled.push(id)
      const allViews = [...CORE_VIEW_IDS, ...OPTIONAL_VIEW_IDS]
      const afterEnable = assessRail(await railViews(page, railTimeoutMs), allViews)
      rows.push(
        row({
          id: 'ui-enabling-adds-each-optional-view',
          expected: 'Enable on each optional tile adds that view to the rail',
          status: enabled.length === OPTIONAL_VIEW_IDS.length ? afterEnable.status : 'fail',
          actual: `enabled ${enabled.join(', ') || 'none'}; ${afterEnable.actual}`,
          screenshot: await shoot(page, 'opted-in'),
        })
      )
      const afterReload = assessRail(await reload(page), allViews)
      rows.push(
        row({
          id: 'ui-enabled-views-survive-reload',
          expected: 'the enabled views are still in the rail after a reload',
          ...afterReload,
          screenshot: await shoot(page, 'opted-in-reloaded'),
        })
      )

      await openLibrary(page)
      const disabled: string[] = []
      for (const id of OPTIONAL_VIEW_IDS)
        if (await toggleTile(page, 'Disable', OPTIONAL_VIEW_NAMES[id])) disabled.push(id)
      const afterDisable = assessRail(await railViews(page, railTimeoutMs), CORE_VIEW_IDS)
      const afterDisableReload = assessRail(await reload(page), CORE_VIEW_IDS)
      rows.push(
        row({
          id: 'ui-disabling-removes-each-optional-view-across-reload',
          expected: 'Disable removes each optional view, and a reload does not bring it back',
          status:
            disabled.length === OPTIONAL_VIEW_IDS.length &&
            afterDisable.status === 'pass' &&
            afterDisableReload.status === 'pass'
              ? 'pass'
              : 'fail',
          actual: `disabled ${disabled.join(', ') || 'none'}; before reload ${afterDisable.actual}; after reload ${afterDisableReload.actual}`,
          screenshot: await shoot(page, 'disabled-reloaded'),
        })
      )

      await openLibrary(page)
      const reEnabled = await toggleTile(page, 'Enable', OPTIONAL_VIEW_NAMES.virtual)
      const afterReEnable = assessRail(await reload(page), [...CORE_VIEW_IDS, 'virtual'])
      rows.push(
        row({
          id: 'ui-re-enabling-restores-the-view-across-reload',
          expected: 'enabling Virtual again puts it back in the rail, and it stays after a reload',
          status: reEnabled ? afterReEnable.status : 'fail',
          actual: reEnabled ? afterReEnable.actual : 'Enable Virtual was not offered again',
          screenshot: await shoot(page, 're-enabled-reloaded'),
        })
      )
      await context.close()
    }

    // ── Scenario 2: a record an older build wrote while Virtual was a default. ──
    {
      const { context, page } = await fresh(
        JSON.stringify({ version: 1, order: ['virtual', 'agent', 'dev', 'kanban'], hidden: [] })
      )
      await page.goto(origin, { waitUntil: 'domcontentloaded', timeout: 60_000 })
      const kept = assessRail(await railViews(page, railTimeoutMs), [
        'virtual',
        'agent',
        'dev',
        'kanban',
      ])
      rows.push(
        row({
          id: 'ui-older-record-keeps-its-explicit-views',
          expected:
            'a record an older build wrote (Virtual and Kanban listed and not hidden) keeps those views; the new defaults do not take them away',
          ...kept,
          screenshot: await shoot(page, 'older-record'),
        })
      )
      await context.close()
    }

    // ── Scenario 3: an older record that lacks a core view. ────────────────
    {
      const { context, page } = await fresh(
        JSON.stringify({ version: 1, order: ['dev'], hidden: [] })
      )
      await page.goto(origin, { waitUntil: 'domcontentloaded', timeout: 60_000 })
      const completed = assessRail(await railViews(page, railTimeoutMs), CORE_VIEW_IDS)
      rows.push(
        row({
          id: 'ui-older-record-missing-a-core-view-is-completed',
          expected:
            'a record that lists only Dev gains Agent from the defaults and enables no optional view',
          ...completed,
        })
      )
      await context.close()
    }

    // ── Scenario 4: unknown ids survive the next write. ─────────────────────
    {
      const { context, page } = await fresh(
        JSON.stringify({
          version: 1,
          order: ['app:future', 'agent', 'dev'],
          hidden: ['app:retired'],
        })
      )
      await page.goto(origin, { waitUntil: 'domcontentloaded', timeout: 60_000 })
      await railViews(page, railTimeoutMs)
      const libraryOpen = await openLibrary(page)
      const wrote = libraryOpen && (await toggleTile(page, 'Enable', OPTIONAL_VIEW_NAMES.kanban))
      const raw = await storedRecord(page, RAIL_PREFERENCES_KEY)
      let preserved = false
      let kanbanOn = false
      try {
        const record = JSON.parse(raw ?? 'null') as { order: string[]; hidden: string[] }
        preserved = record.order.includes('app:future') && record.hidden.includes('app:retired')
        kanbanOn = record.order.includes('kanban') && !record.hidden.includes('kanban')
      } catch {
        preserved = false
      }
      rows.push(
        row({
          id: 'ui-unknown-view-ids-survive-a-write',
          expected:
            'enabling Kanban rewrites the record and keeps the ids this build does not know (app:future in the order, app:retired hidden)',
          status: wrote && preserved && kanbanOn ? 'pass' : 'fail',
          actual: !wrote
            ? 'Enable Kanban was not offered'
            : `stored record ${String(raw).slice(0, 200)}`,
        })
      )
      await context.close()
    }

    // ── Scenario 5: an unreadable record. ──────────────────────────────────
    {
      const unreadable = '{"version":1,"order":["virtual"'
      const { context, page } = await fresh(unreadable)
      await page.goto(origin, { waitUntil: 'domcontentloaded', timeout: 60_000 })
      const fallback = assessRail(await railViews(page, railTimeoutMs), CORE_VIEW_IDS)
      const quarantined = await storedRecord(page, RAIL_QUARANTINE_KEY)
      rows.push(
        row({
          id: 'ui-unreadable-record-falls-back-and-is-quarantined',
          expected:
            'an unreadable record shows only Agent and Dev and is kept, byte for byte, under the quarantine key',
          status: fallback.status === 'pass' && quarantined === unreadable ? 'pass' : 'fail',
          actual: `${fallback.actual}; quarantine ${quarantined === unreadable ? 'holds the exact record' : `holds ${String(quarantined).slice(0, 80)}`}`,
        })
      )
      await context.close()
    }
  } catch (error) {
    rows.push(
      row({
        id: 'ui-optional-view-rows-completed',
        expected: 'the optional-view rows ran against the installed application origin',
        status: 'fail',
        actual: `the optional-view run stopped early: ${error instanceof Error ? error.message : String(error)}`,
      })
    )
  }
  return rows
}
