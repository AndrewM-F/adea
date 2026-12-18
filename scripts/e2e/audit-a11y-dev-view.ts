// WCAG 2.2 AA automated accessibility audit for the Dev View and workspace
// surfaces (#426 / #541 acceptance: "Accessibility audit meets WCAG 2.2 AA").
//
// The lane drives the real served app with Playwright, injects axe-core, and
// scans the guest-reachable surfaces the M12 owner journey crosses: the chat
// workspace, the Dev View (including the integrated terminal pane, in the
// deterministic `devE2e=preserved` fixture mode), the narrow-viewport Dev View
// layout, and the Settings dialog with every tab (including Permissions).
//
// Scope note: this is automated axe coverage only — the accepted v1 evidence
// for the M12 gate. Manual screen-reader/keyboard certification stays a
// recorded gap; violations are recorded with impact and repro selectors and
// each class is tracked as its own GitHub issue.
//
// Boot the dev server exactly like the E2E lane does, then run this lane:
//   cd apps/web && DATABASE_URL=… PORT=3123 bun run dev
//   bun scripts/e2e/audit-a11y-dev-view.ts \
//     --base-url http://127.0.0.1:3123 \
//     --artifact artifacts/a11y/axe-dev-view.json
//
// Exit codes: 0 = audit completed (findings are evidence, not lane failure);
// 1 = lane/infrastructure failure; 2 = completed with `--strict` and at least
// one serious/critical violation remains.

import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, resolve } from 'node:path'
import type { Page } from '@playwright/test'
import { Effect } from 'effect'
import { HostOperationFailure, hostNative, hostSync, runHostMain } from '../tooling/host-effect.ts'

const require = createRequire(import.meta.url)
// `@playwright/test` is the workspace's pinned Playwright entry point; its
// chromium re-export keeps the audit on the same browser build as the E2E lane.
const { chromium } = require('@playwright/test') as typeof import('@playwright/test')

/** The four axe impact levels, most severe first. */
type Impact = 'critical' | 'serious' | 'moderate' | 'minor'

/** Failing nodes counted per impact level. */
type ImpactCounts = Record<Impact, number>

/** What axe reports about one failing node. */
interface AxeNode {
  readonly target: readonly (string | readonly string[])[]
  readonly html: string
}

/** One rule axe found failing on a surface. */
interface AxeViolation {
  readonly id: string
  readonly impact: Impact | null
  readonly help: string
  readonly tags: readonly string[]
  readonly nodes: readonly AxeNode[]
}

/** The part of axe's answer this audit reads. */
interface AxeResults {
  readonly violations: readonly AxeViolation[]
}

/** The subset of axe options this audit sets. */
interface AxeRunOptions {
  readonly runOnly: { readonly type: 'tag'; readonly values: readonly string[] }
  readonly resultTypes: readonly string[]
}

/** The axe-core entry point this audit drives, as wide as axe itself is. */
interface AxeRunner {
  run(context: Document | Element, options: AxeRunOptions): Promise<AxeResults>
}

/** The answer of one scan: axe's violations, or why the scope could not be found. */
type AxeRunOutcome = { readonly error: string } | { readonly violations: readonly AxeViolation[] }

/** WCAG 2.x levels A through AA, including the 2.2 additions axe tags. */
const WCAG_TAGS: readonly string[] = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa']

/** Highest number of failing-node selectors recorded per violation. */
const MAX_NODES_PER_VIOLATION = 5

const IMPACT_ORDER: readonly (Impact | null)[] = ['critical', 'serious', 'moderate', 'minor', null]

function argValue(name: string, fallback: string): string {
  const index = process.argv.indexOf(name)
  if (index >= 0 && process.argv[index + 1]) return process.argv[index + 1]
  return fallback
}

function slug(text: string): string {
  return text
    .toLowerCase()
    .replace(/&/g, 'and')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
}

/** One surface's scan result. */
interface SurfaceResult {
  surface: string
  url: string
  violationCount: number
  counts: ImpactCounts
  violations: ViolationRecord[]
}

/** One recorded violation rule of one surface. */
interface ViolationRecord {
  id: string
  impact: Impact | null
  help: string
  wcag: string[]
  nodes: { target: AxeNode['target']; html: string }[]
  nodeCount: number
}

/** One violation rule across every surface that showed it. */
interface RuleClass {
  id: string
  impact: Impact | null
  help: string
  wcag: string[]
  nodeCount: number
  surfaces: string[]
}

/** What one scan is asked for: the tags to run and the element to scope it to. */
interface AxeScanArgs {
  readonly tags: readonly string[]
  readonly scopeSelector: string | null
}

/** Runs one axe scan in the page: the tags given, scoped to one element or the whole document. */
function scanAxe({ tags, scopeSelector }: AxeScanArgs): AxeRunOutcome | Promise<AxeRunOutcome> {
  const context = scopeSelector ? document.querySelector(scopeSelector) : document
  if (!context) return { error: `scope not found: ${scopeSelector}` }
  // axe-core defines `axe` on the page it is injected into. A project that runs this audit does not
  // always declare that global, and the ones that do declare a narrower answer than axe's own, so
  // the runner is read through the shape this audit drives.
  const axe = (window as unknown as { readonly axe: AxeRunner }).axe
  return axe.run(context, {
    runOnly: { type: 'tag', values: tags },
    resultTypes: ['violations'],
  })
}

function runAxe(
  page: Page,
  label: string,
  options: { scopeSelector?: string } = {}
): Effect.Effect<SurfaceResult, HostOperationFailure> {
  return Effect.gen(function* () {
    const result: AxeRunOutcome = yield* hostNative(() =>
      page.evaluate(scanAxe, {
        tags: WCAG_TAGS,
        scopeSelector: options.scopeSelector ?? null,
      })
    )
    if ('error' in result)
      return yield* Effect.fail(new HostOperationFailure(new Error(`${label}: ${result.error}`)))

    const violations = result.violations.map((violation) => ({
      id: violation.id,
      impact: violation.impact ?? null,
      help: violation.help,
      wcag: violation.tags.filter((tag) => tag.startsWith('wcag')),
      nodes: violation.nodes.slice(0, MAX_NODES_PER_VIOLATION).map((node) => ({
        target: node.target,
        html: node.html.slice(0, 300),
      })),
      nodeCount: violation.nodes.length,
    }))

    const counts: ImpactCounts = { critical: 0, serious: 0, moderate: 0, minor: 0 }
    for (const violation of violations) {
      if (violation.impact && counts[violation.impact] !== undefined)
        counts[violation.impact] += violation.nodeCount
    }
    return {
      surface: label,
      url: page.url(),
      violationCount: violations.length,
      counts,
      violations,
    }
  })
}

/** axe injects per document: every `goto` needs a fresh injection. */
function injectAxe(page: Page, axeBundle: string): Effect.Effect<void, HostOperationFailure> {
  return Effect.gen(function* () {
    if (!(yield* hostSync(() => existsSync(axeBundle))))
      return yield* Effect.fail(
        new HostOperationFailure(new Error(`axe-core bundle not found at ${axeBundle}`))
      )
    yield* hostNative(async () => {
      await page.addScriptTag({ path: axeBundle })
      await page.evaluate(() => (window as unknown as { readonly axe: AxeRunner }).axe)
    })
  })
}

function gotoAndWait(
  page: Page,
  path: string,
  readySelector: string,
  axeBundle: string
): Effect.Effect<void, HostOperationFailure> {
  return Effect.gen(function* () {
    yield* hostNative(async () => {
      await page.goto(path)
      await page.locator(readySelector).first().waitFor({ state: 'visible', timeout: 60_000 })
      // Give lazy panes a moment to mount so axe sees the settled surface; the
      // wait is bounded so a chatty HMR socket cannot stall the lane.
      await page.waitForLoadState('networkidle', { timeout: 4_000 }).catch(() => {})
    })
    yield* injectAxe(page, axeBundle)
  })
}

const mainEffect = Effect.gen(function* () {
  const baseUrl = argValue('--base-url', 'http://127.0.0.1:3123').replace(/\/$/, '')
  const artifactPath = argValue('--artifact', 'artifacts/a11y/axe-dev-view.json')
  const strict = process.argv.includes('--strict')
  const headless = process.env.PLAYWRIGHT_HEADLESS !== '0'

  const axeBundle = resolve(dirname(require.resolve('axe-core')), 'axe.min.js')
  const axeVersion = require('axe-core/package.json').version

  const results: SurfaceResult[] = []
  const startedAt = new Date().toISOString()
  // The browser is this lane's own: it is closed however the scans end.
  yield* Effect.scoped(
    Effect.gen(function* () {
      const browser = yield* Effect.acquireRelease(
        hostNative(() => chromium.launch({ headless })),
        (launched) => hostNative(() => launched.close()).pipe(Effect.ignore)
      )
      const page = yield* hostNative(async () => {
        const context = await browser.newContext({ viewport: { width: 1280, height: 900 } })
        return context.newPage()
      })
      // Surface 1 — chat workspace (the default view, guest mode).
      yield* gotoAndWait(page, `${baseUrl}/?view=agent`, 'main', axeBundle)
      results.push(yield* runAxe(page, 'chat'))

      // Surface 2 — Dev View with the integrated terminal pane (fixture mode).
      yield* gotoAndWait(page, `${baseUrl}/?view=dev&devE2e=preserved`, 'main', axeBundle)
      yield* hostNative(async () => {
        await page
          .getByRole('region', { name: 'Developer workspace panes' })
          .waitFor({ state: 'visible', timeout: 60_000 })
        await page
          .getByRole('region', { name: /Integrated terminal/ })
          .first()
          .waitFor({ state: 'visible', timeout: 60_000 })
      })
      results.push(yield* runAxe(page, 'dev-view-terminal'))

      // Surface 3 — Dev View at the narrow end of the viewport matrix, sidebar
      // visible. The narrow layout may start with the sidebar collapsed. The
      // toggle renames between its expand and collapse variants the moment the
      // store flips, so match the variant-agnostic anchored name.
      yield* hostNative(async () => {
        await page.setViewportSize({ width: 320, height: 900 })
        // The shared workspace sidebar (ADR 0011): workspace › project › checkout
        // and worktrees, presented as the contextual sheet at this width.
        const sidebar = page.getByRole('complementary', { name: 'Workspace navigation' })
        if (!(await sidebar.isVisible().catch(() => false))) {
          await page
            .getByRole('button', { name: /^(Expand|Collapse) contextual sidebar$/ })
            .click({ timeout: 15_000 })
        }
        await sidebar.waitFor({ state: 'visible', timeout: 15_000 })
        // The sidebar and topbar controls animate (transform/size transitions);
        // an axe snapshot taken mid-transition measures a control at its
        // in-flight geometry and reports a target-size violation the settled
        // layout does not have. Let the transitions finish before scanning.
        //
        // Only animations that can end are waited for. A looping one, such as the
        // status spinner on a running worktree row (`animate-spin`, infinite), has
        // no settled state and changes no layout, so waiting for it hangs the lane
        // forever. The wait is also bounded: if a finite animation does not end,
        // the lane fails and names it instead of scanning an unsettled surface.
        await page.evaluate(
          () =>
            new Promise((done, fail) => {
              const deadline = performance.now() + 10_000
              const settled = () => {
                const pending = document
                  .getAnimations()
                  .filter(
                    (animation) =>
                      animation.playState === 'running' &&
                      animation.effect?.getComputedTiming().endTime !== Infinity
                  )
                if (pending.length === 0) {
                  done(undefined)
                  return
                }
                if (performance.now() > deadline) {
                  fail(
                    new Error(
                      `animations still running after 10 s: ${pending
                        .map(
                          (animation) =>
                            (animation as CSSAnimation).animationName ??
                            (animation as CSSTransition).transitionProperty ??
                            animation.id
                        )
                        .join(', ')}`
                    )
                  )
                  return
                }
                requestAnimationFrame(settled)
              }
              requestAnimationFrame(settled)
            })
        )
        await page.waitForTimeout(400)
      })
      results.push(yield* runAxe(page, 'dev-view-narrow-320'))

      // Surface 4 — Settings dialog, every rendered tab, including Permissions.
      // Scoped to the dialog so findings name the settings surface, not the page
      // behind it (already covered above).
      //
      // Interaction defect observed while automating this (#filed): clicking the
      // already-selected "Account & app" tab trigger dismisses the whole dialog,
      // so the lane audits the selected tab as rendered and only clicks the
      // other tab triggers. The dialog can also dismiss mid-scan, so each step
      // re-opens it when needed instead of failing the lane.
      yield* hostNative(() => page.setViewportSize({ width: 1280, height: 900 }))
      yield* gotoAndWait(page, `${baseUrl}/?view=agent`, 'main', axeBundle)
      const dialog = page.getByRole('dialog', { name: 'Settings' })
      const openSettings = async () => {
        await page.getByRole('button', { name: 'User settings' }).click()
        await page.getByRole('menuitem', { name: 'Settings' }).click()
        await dialog.waitFor({ state: 'visible', timeout: 15_000 })
      }
      yield* hostNative(() => openSettings())
      const auditSettingsTab = (name: string) =>
        Effect.gen(function* () {
          yield* hostNative(async () => {
            const tab = dialog.getByRole('tab', { name })
            const selected = (await tab.getAttribute('aria-selected')) === 'true'
            if (!selected) await tab.click()
            await page.waitForTimeout(400)
            if (!(await dialog.isVisible().catch(() => false))) {
              await openSettings()
              if (!selected) await dialog.getByRole('tab', { name }).click()
              await page.waitForTimeout(400)
            }
          })
          results.push(
            yield* runAxe(page, `settings/${slug(name)}`, { scopeSelector: '[role="dialog"]' })
          )
        })
      const renderedTabs = yield* hostNative(async () => {
        const tabLocators = await dialog.getByRole('tab').all()
        const names = []
        for (const tab of tabLocators) names.push((await tab.textContent())?.trim() ?? '')
        return names
      })
      for (const name of renderedTabs.filter(Boolean)) yield* auditSettingsTab(name)
    })
  )

  const completedAt = new Date().toISOString()
  const totals = { critical: 0, serious: 0, moderate: 0, minor: 0 }
  const ruleClasses = new Map<string, RuleClass>()
  for (const entry of results) {
    for (const impact of IMPACT_ORDER) {
      if (impact && entry.counts[impact]) totals[impact] += entry.counts[impact]
    }
    for (const violation of entry.violations) {
      const existing = ruleClasses.get(violation.id)
      if (!existing) {
        ruleClasses.set(violation.id, {
          id: violation.id,
          impact: violation.impact,
          help: violation.help,
          wcag: violation.wcag,
          nodeCount: violation.nodeCount,
          surfaces: [entry.surface],
        })
      } else {
        existing.nodeCount += violation.nodeCount
        if (!existing.surfaces.includes(entry.surface)) existing.surfaces.push(entry.surface)
      }
    }
  }
  // oxlint-disable-next-line unicorn/no-array-sort -- ES2022 library target; a fresh copy
  const ruleList = [...ruleClasses.values()].sort(
    (a, b) =>
      IMPACT_ORDER.indexOf(a.impact) - IMPACT_ORDER.indexOf(b.impact) || a.id.localeCompare(b.id)
  )
  const blocking = totals.critical + totals.serious

  const artifact = {
    schemaVersion: 1,
    lane: 'audit-a11y-dev-view',
    issue: '#426/#541',
    standard:
      'WCAG 2.2 AA (automated axe-core coverage; manual assistive-technology audit out of scope)',
    tags: WCAG_TAGS,
    axeVersion,
    baseUrl,
    startedAt,
    completedAt,
    surfaces: results.map((entry) => ({
      surface: entry.surface,
      url: entry.url,
      counts: entry.counts,
      violations: entry.violations,
    })),
    totals,
    violationClasses: ruleList,
    strict,
    blockingViolations: blocking,
  }

  yield* hostSync(() => {
    mkdirSync(resolve(artifactPath, '..'), { recursive: true })
    writeFileSync(artifactPath, `${JSON.stringify(artifact, null, 2)}\n`)
  })

  console.log(`A11Y-AXE ${blocking > 0 ? 'FINDINGS' : 'CLEAN'}`)
  console.log(`artifact: ${artifactPath}`)
  for (const entry of results) {
    const summary = IMPACT_ORDER.filter(
      (impact): impact is Impact => impact !== null && Boolean(entry.counts[impact])
    )
      .map((impact) => `${entry.counts[impact]} ${impact}`)
      .join(', ')
    console.log(
      `${entry.surface}: ${entry.violationCount} violation rule(s)${summary ? ` — ${summary}` : ''}`
    )
  }
  console.log(`totals: ${JSON.stringify(totals)}`)
  for (const rule of ruleList)
    console.log(
      `class: [${rule.impact ?? 'unknown'}] ${rule.id} — ${rule.help} (${rule.nodeCount} node(s) across ${rule.surfaces.join(', ')})`
    )

  if (strict && blocking > 0) return 2
  return 0
})

await runHostMain(mainEffect.pipe(Effect.flatMap((code) => Effect.sync(() => process.exit(code)))))
