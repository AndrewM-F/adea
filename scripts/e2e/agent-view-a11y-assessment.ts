// Verdicts for the Agent view WCAG 2.2 AA audit (#536).
//
// The browser half lives in apps/web/e2e/agent-view-a11y-audit.spec.ts: it drives the served
// Agent view and the real transcript (ChatView over canonical RuntimeEvent windows), and records
// what it observed. This module turns those observations into verdicts, so the rules are pinned
// by unit tests (scripts/e2e/agent-view-a11y-assessment.test.ts) and cannot drift with the driver.
//
// What is checked, and the success criterion each check stands in for:
//   - axe-core with the WCAG 2.0/2.1/2.2 A and AA tags, on every surface and state: any serious
//     or critical violation fails the audit (the rule set axe automates).
//   - keyboard: Tab reaches every required control, and Tab keeps moving until it comes back
//     around, so focus is never trapped (2.1.1 Keyboard, 2.1.2 No Keyboard Trap).
//   - every focus stop shows a change of outline, box shadow, border or background on itself or
//     its nearest ancestors when focused (2.4.7 Focus Visible; a heuristic, not a contrast measure).
//   - every focus stop is on screen and not covered by another element (2.4.11 Focus Not
//     Obscured (Minimum)).
//   - streaming: every text change while a reply streams lands in a polite live region, never in
//     an assertive one or an alert, and the reply being written is marked busy (4.1.3 Status
//     Messages, with the transcript as a polite `log`).
//
// Manual assistive-technology passes (VoiceOver on the packaged app) are not automated here;
// the artifact says so in its `notCovered` list.

/** WCAG 2.x levels A through AA, including the 2.2 additions axe tags. */
export const WCAG_TAGS: readonly string[] = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa']

const BLOCKING_IMPACTS: ReadonlySet<string> = new Set(['critical', 'serious'])

/** One failing node axe reports. */
export interface AxeNode {
  readonly target?: unknown
}

/** One axe violation, as the driver records it. */
export interface AxeViolation {
  readonly id: string
  readonly impact?: string | null
  readonly help?: string
  readonly nodes?: readonly AxeNode[]
}

/** Violations counted by impact, one count per failing node. */
export interface AxeCounts {
  critical: number
  serious: number
  moderate: number
  minor: number
}

/** One axe rule, as the artifact records it. */
export interface AxeRule {
  id: string
  impact: string | null
  help: string
  nodeCount: number
  targets: (unknown | undefined)[]
}

/** The axe verdict of one surface. */
export interface AxeSummary {
  counts: AxeCounts
  rules: AxeRule[]
  blocking: number
  status: 'pass' | 'fail'
}

/** Whether an impact is one of the four the counts hold. */
function isCountedImpact(impact: string): impact is keyof AxeCounts {
  return (
    impact === 'critical' || impact === 'serious' || impact === 'moderate' || impact === 'minor'
  )
}

/**
 * Counts axe violations by impact. A violation counts once per failing node, as the
 * existing Dev View audit counts them.
 * @param violations the axe violations the driver collected on one surface
 */
export function summarizeAxe(violations: readonly AxeViolation[]): AxeSummary {
  const counts: AxeCounts = { critical: 0, serious: 0, moderate: 0, minor: 0 }
  const rules: AxeRule[] = []
  for (const violation of violations) {
    const nodes = violation.nodes?.length ?? 0
    const impact = violation.impact ?? null
    if (impact !== null && isCountedImpact(impact)) counts[impact] += nodes
    rules.push({
      id: violation.id,
      impact,
      help: violation.help ?? '',
      nodeCount: nodes,
      targets: (violation.nodes ?? []).slice(0, 5).map((node) => node.target),
    })
  }
  const blocking = rules.filter((rule) => rule.impact && BLOCKING_IMPACTS.has(rule.impact))
  return { counts, rules, blocking: blocking.length, status: blocking.length ? 'fail' : 'pass' }
}

/** One Tab stop the driver reached. */
export interface KeyboardStop {
  key: string
  name: string
}

/** The keyboard verdict over a Tab traversal. */
export interface KeyboardAssessment {
  status: 'pass' | 'fail'
  stops: string[]
  wrapped: boolean
  missing: string[]
  problems: string[]
}

/**
 * The keyboard verdict over a Tab traversal.
 * @param stops one entry per Tab press, `key` identifying the element
 * @param required accessible names (or prefixes ending in `*`) Tab must reach
 */
export function assessKeyboard(
  stops: readonly KeyboardStop[],
  required: readonly string[]
): KeyboardAssessment {
  const names = stops.map((stop) => stop.name)
  const reaches = (wanted: string) =>
    wanted.endsWith('*')
      ? names.some((name) => name.startsWith(wanted.slice(0, -1)))
      : names.includes(wanted)
  const missing = required.filter((wanted) => !reaches(wanted))
  // Focus is trapped when the traversal stops moving (the same element twice in a row) before it
  // has come back to where it started.
  const first = stops[0]?.key
  let wrapped = false
  let stuckAt: string | undefined
  for (let index = 1; index < stops.length; index += 1) {
    if (stops[index].key === first) {
      wrapped = true
      break
    }
    if (stops[index].key === stops[index - 1].key) {
      stuckAt = stops[index].name
      break
    }
  }
  const problems: string[] = []
  if (stops.length === 0) problems.push('Tab moved focus nowhere')
  if (missing.length) problems.push(`Tab never reached ${missing.join(', ')}`)
  if (stuckAt !== undefined) problems.push(`focus stopped moving at ${stuckAt}`)
  if (stops.length > 0 && stuckAt === undefined && !wrapped)
    problems.push('Tab did not come back around within the traversal budget')
  return {
    status: problems.length ? 'fail' : 'pass',
    stops: names,
    wrapped,
    missing,
    problems,
  }
}

/** One operable control and whether Tab reached it. */
export interface ReachabilityControl {
  name: string
  reached: boolean
}

/** The reachability verdict of one region. */
export interface ReachabilityAssessment {
  status: 'pass' | 'fail'
  controls: number
  skipped: string[]
}

/**
 * Every operable control in a region must be a Tab stop (2.1.1 Keyboard). A control the person
 * can see and use but Tab skips is a failure, whatever its name.
 * @param controls every operable control the driver found
 */
export function assessReachability(
  controls: readonly ReachabilityControl[]
): ReachabilityAssessment {
  const skipped = controls.filter((control) => !control.reached).map((control) => control.name)
  return {
    status: skipped.length ? 'fail' : 'pass',
    controls: controls.length,
    skipped: [...new Set(skipped)],
  }
}

/** One focus stop's computed style, on itself and on its nearest ancestors. */
export interface FocusedStyleStop {
  name: string
  focused: readonly Record<string, string>[]
  unfocused: readonly Record<string, string>[]
}

/** The focus-visible verdict. */
export interface FocusVisibleAssessment {
  status: 'pass' | 'fail'
  checked: number
  withoutIndicator: string[]
}

/**
 * The focus-visible verdict: each stop's focused style must differ from its unfocused style on
 * the element or one of its recorded ancestors.
 * @param stops every focus stop the driver reached
 */
export function assessFocusVisible(stops: readonly FocusedStyleStop[]): FocusVisibleAssessment {
  const invisible: string[] = []
  for (const stop of stops) {
    const changed = stop.focused.some((style, level) => {
      const before = stop.unfocused[level] ?? {}
      return Object.keys(style).some((property) => style[property] !== before[property])
    })
    const outlined = stop.focused.some(
      (style) =>
        style.outlineStyle !== undefined &&
        style.outlineStyle !== 'none' &&
        Number.parseFloat(style.outlineWidth ?? '0') > 0
    )
    if (!changed && !outlined) invisible.push(stop.name)
  }
  return {
    status: invisible.length ? 'fail' : 'pass',
    checked: stops.length,
    withoutIndicator: [...new Set(invisible)],
  }
}

/** One focus stop's placement, as the driver observed it. */
export interface FocusObscuredStop {
  name: string
  inViewport: boolean
  unobstructed: boolean
}

/** The focus-not-obscured verdict. */
export interface FocusNotObscuredAssessment {
  status: 'pass' | 'fail'
  checked: number
  obscured: string[]
}

/**
 * The focus-not-obscured verdict.
 * @param stops every focus stop the driver reached
 */
export function assessFocusNotObscured(
  stops: readonly FocusObscuredStop[]
): FocusNotObscuredAssessment {
  const obscured = stops
    .filter((stop) => !stop.inViewport || !stop.unobstructed)
    .map((stop) => `${stop.name} (${stop.inViewport ? 'covered' : 'off screen'})`)
  return {
    status: obscured.length ? 'fail' : 'pass',
    checked: stops.length,
    obscured: [...new Set(obscured)],
  }
}

/** One streamed live-region change. */
export interface StreamMutation {
  role: string | null
  live: string | null
  text: string
}

/** What the streaming pass observed. */
export interface StreamObservation {
  appends: number
  mutations: readonly StreamMutation[]
  busyWhileStreaming: boolean
  finalTextInLog: boolean
}

/** The streaming announcement verdict. */
export interface StreamingAssessment {
  status: 'pass' | 'fail'
  appends: number
  announcedChanges: number
  politeLogChanges: number
  assertiveChanges: number
  problems: string[]
}

/**
 * The streaming announcement verdict.
 * @param observed what the streaming pass recorded
 */
export function assessStreamingAnnouncements(observed: StreamObservation): StreamingAssessment {
  const withText = observed.mutations.filter((mutation) => mutation.text.trim().length > 0)
  const assertive = withText.filter(
    (mutation) => mutation.live === 'assertive' || mutation.role === 'alert'
  )
  const inPoliteLog = withText.filter(
    (mutation) => mutation.role === 'log' && (mutation.live ?? 'polite') === 'polite'
  )
  const problems: string[] = []
  if (observed.appends === 0) problems.push('nothing was streamed')
  if (withText.length === 0) problems.push('no streamed text reached a live region')
  if (assertive.length)
    problems.push(`${assertive.length} streamed change(s) landed in an assertive region or alert`)
  if (withText.length && inPoliteLog.length === 0)
    problems.push('the streamed text never reached the polite transcript log')
  if (!observed.busyWhileStreaming) problems.push('the reply being written was not marked busy')
  if (!observed.finalTextInLog) problems.push('the streamed reply never appeared in the transcript')
  return {
    status: problems.length ? 'fail' : 'pass',
    appends: observed.appends,
    announcedChanges: withText.length,
    politeLogChanges: inPoliteLog.length,
    assertiveChanges: assertive.length,
    problems,
  }
}

/** One surface's recorded observations. */
export interface AuditSurface {
  surface: string
  axe?: AxeSummary
  checks?: Record<string, { status: string }>
}

/** What the audit run recorded. */
export interface AuditObservations {
  startedAt: string
  completedAt: string
  baseUrl: string
  axeVersion: string
  surfaces: readonly AuditSurface[]
}

/** The audit artifact and its verdict. */
export interface AuditArtifact {
  schemaVersion: number
  lane: string
  issue: string
  standard: string
  tags: readonly string[]
  axeVersion: string
  baseUrl: string
  startedAt: string
  completedAt: string
  surfaces: readonly AuditSurface[]
  notCovered: string[]
  verdict: 'pass' | 'fail'
  failures: string[]
}

/**
 * The audit artifact and its verdict. A surface fails on a blocking axe violation or any failed
 * interaction check; the audit passes only when every surface passes.
 * @param input what the audit run recorded
 */
export function buildAuditArtifact(input: AuditObservations): AuditArtifact {
  const failures: string[] = []
  for (const surface of input.surfaces) {
    if (surface.axe?.status === 'fail')
      failures.push(`${surface.surface}: ${surface.axe.blocking} blocking axe rule(s)`)
    for (const [name, check] of Object.entries(surface.checks ?? {}))
      if (check.status !== 'pass') failures.push(`${surface.surface}: ${name} ${check.status}`)
  }
  return {
    schemaVersion: 1,
    lane: 'audit-a11y-agent-view',
    issue: '#536',
    standard:
      'WCAG 2.2 AA: automated axe-core rules plus scripted keyboard, focus and live-region checks',
    tags: WCAG_TAGS,
    axeVersion: input.axeVersion,
    baseUrl: input.baseUrl,
    startedAt: input.startedAt,
    completedAt: input.completedAt,
    surfaces: input.surfaces,
    notCovered: [
      'a screen reader pass (VoiceOver) on the packaged macOS app',
      'colour contrast of focus indicators (2.4.13 is AAA; 1.4.11 is covered by axe only where it can compute it)',
      'the native window chrome, which the web build does not render',
    ],
    verdict: failures.length ? 'fail' : 'pass',
    failures,
  }
}
