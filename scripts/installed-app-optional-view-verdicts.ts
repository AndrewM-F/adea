// The verdicts of the installed-app optional-view rows (#536), kept apart from the browser
// driver in installed-app-optional-view-rows.ts so the unit lane can pin them without a browser.
import type { UiStatus } from './installed-app-ui-rows'

/** The rail entries, by view id. */
export const CORE_VIEW_IDS = ['agent', 'dev'] as const
export const OPTIONAL_VIEW_IDS = ['virtual', 'kanban', 'source-control'] as const
/** The App Library names the optional views this way on their tiles. */
export const OPTIONAL_VIEW_NAMES: Readonly<Record<(typeof OPTIONAL_VIEW_IDS)[number], string>> = {
  virtual: 'Virtual',
  kanban: 'Kanban',
  'source-control': 'Source control',
}
export const RAIL_PREFERENCES_KEY = 'adea:rail-preferences:v1'
export const RAIL_QUARANTINE_KEY = 'adea:rail-preferences:quarantine:v1'

/** Every row this module produces, in order, so a lane that cannot run them records each as pending. */
export const INSTALLED_APP_OPTIONAL_VIEW_ROW_IDS = [
  'ui-first-install-rail-shows-only-agent-and-dev',
  'ui-first-install-enables-no-optional-view',
  'ui-optional-views-need-an-explicit-enable',
  'ui-no-agent-sim-request-before-opt-in',
  'ui-enabling-adds-each-optional-view',
  'ui-enabled-views-survive-reload',
  'ui-disabling-removes-each-optional-view-across-reload',
  'ui-re-enabling-restores-the-view-across-reload',
  'ui-older-record-keeps-its-explicit-views',
  'ui-older-record-missing-a-core-view-is-completed',
  'ui-unknown-view-ids-survive-a-write',
  'ui-unreadable-record-falls-back-and-is-quarantined',
] as const

/** A request is an Agent Sim request when it targets Sim payload, a Sim route, or another origin. */
export function isAgentSimRequest(url: string, origin: string): boolean {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return false
  }
  if (parsed.protocol === 'data:' || parsed.protocol === 'blob:') return false
  // Every request a first install makes is to the installed application's own origin. Anything
  // else is counted, because the hosted Sim is the only other origin the client could reach.
  if (parsed.origin !== new URL(origin).origin) return true
  const path = parsed.pathname.toLowerCase()
  return (
    /(^|\/)assets\/agent-sim(\/|$)/.test(path) ||
    /(^|\/)api\/scene-editor(\/|$)/.test(path) ||
    // The Sim's own entry points as the desktop payload check names them, at the client root or
    // under assets/. A dependency that happens to ship an `engine.js` (the dev server serves
    // node_modules by path) is not Sim payload.
    /^\/(assets\/)?(engine|character-designer|room-designer)\.(js|css)$/.test(path) ||
    /(^|\/)agent-sim(\/|$)/.test(path) ||
    /\.(glb|gltf|fbx|obj|blend|ktx2|basis)$/.test(path) ||
    /(^|\/)basis_transcoder\.(js|wasm)$/.test(path)
  )
}

/** Compares the rail with the set a row expects; the order of the rail is not the question. */
export function assessRail(
  observed: readonly string[],
  expected: readonly string[]
): { status: UiStatus; actual: string } {
  if (observed.length === 0)
    return { status: 'fail', actual: 'the rail showed no view entries at all' }
  const missing = expected.filter((id) => !observed.includes(id))
  const extra = observed.filter((id) => !expected.includes(id))
  if (missing.length === 0 && extra.length === 0)
    return { status: 'pass', actual: `the rail showed ${observed.join(', ')}` }
  return {
    status: 'fail',
    actual: `the rail showed ${observed.join(', ')}${missing.length ? `; missing ${missing.join(', ')}` : ''}${
      extra.length ? `; not expected ${extra.join(', ')}` : ''
    }`,
  }
}

/** The optional views a stored record enables: listed in its order and not hidden. */
export function enabledOptionalViews(raw: string | null): readonly string[] | 'unreadable' {
  if (raw === null) return []
  try {
    const record = JSON.parse(raw) as { order?: unknown; hidden?: unknown }
    const order = Array.isArray(record.order) ? record.order : []
    const hidden = Array.isArray(record.hidden) ? record.hidden : []
    return OPTIONAL_VIEW_IDS.filter((id) => order.includes(id) && !hidden.includes(id))
  } catch {
    return 'unreadable'
  }
}
