// The UI rows of the installed-desktop acceptance lane, against a fake page.
//
// No browser starts here and no application is launched. The rows drive a
// `Page`; this file hands them a fake one whose `evaluate` runs the rows' own
// in-page functions against a small scripted document, so the code that reads
// the rendered view, clicks a control and inspects the bridge is the code that
// ships. What the fake can change is only what the installed application
// could change: which controls exist, what a view renders, and what the bridge
// exposes.
//
// What these cases pin:
//   - a healthy application passes every row the rows can prove, and the rows
//     that cannot be proved from the page stay pending;
//   - a missing control, a view that does not change, a reload that does not
//     come back, an uncaught client error and a stopped run are each recorded
//     as a failure of the row they belong to, never as a pass;
//   - the browser is always closed, and the default launcher is Chromium.
import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  FOLDER_PICK_COMMAND,
  INSTALLED_APP_UI_ROW_IDS,
  runInstalledAppUiRows,
  type UiBrowser,
  type UiRow,
} from './installed-app/installed-app-ui-rows'

type View = 'home' | 'chat' | 'dev' | 'library'

type Scenario = Readonly<{
  /** Rail controls that exist; everything not listed is absent. */
  controls?: readonly string[]
  /** Whether the dev view renders the same content as the chat view. */
  devLooksLikeChat?: boolean
  /** Whether a second request issued before the first settled is dropped. */
  dropsOverlappingRequest?: boolean
  /** Whether repeating a request for the current view changes the view. */
  driftsOnRepeat?: boolean
  /** Whether the rail ever renders (false: the page stays blank). */
  rail?: boolean
  /** Whether the library names its defaults and optional destinations. */
  libraryNamesDefaults?: boolean
  libraryOptional?: readonly string[]
  /** Whether a reload brings the workspace back. */
  reloadReturns?: boolean
  /** The bridge the page carries. */
  bridge?: 'absent' | 'no-invoke' | 'no-list' | 'with-folder-pick' | 'without-folder-pick'
  /** Uncaught client errors the page raises. */
  pageErrors?: readonly string[]
  /** Whether a screenshot can be written. */
  screenshots?: boolean
  /** Fail `goto` with this message. */
  gotoError?: string
  /** Throw a non-Error value from `goto`. */
  gotoThrowsString?: boolean
  /** The view the first run lands on (default: a home view). */
  firstView?: View
  /** Whether the rail marks its active entry `aria-pressed` (default: true). */
  railMarksActive?: boolean
}>

const ALL_CONTROLS = ['Agent view', 'Dev view', 'App Library', 'Back', 'Forward']
const RAIL = ['Agent view', 'Dev view', 'App Library']

type FakeElement = {
  getAttribute: (name: string) => string | null
  textContent: string
  click: () => void
}

const element = (text: string): FakeElement => ({
  getAttribute: () => null,
  textContent: text,
  click: () => undefined,
})

/** A scripted document the in-page functions of the rows run against. */
function createApp(scenario: Scenario) {
  const controls = scenario.controls ?? ALL_CONTROLS
  const rail = scenario.rail ?? true
  let history: View[] = [scenario.firstView ?? 'home']
  let index = 0
  let drift = 0
  // True from a click until the page is next given time to settle.
  let settling = false
  const state = {
    closed: false,
    closeCount: 0,
    goto: [] as string[],
    reloads: 0,
    shots: [] as string[],
  }

  const current = (): View => history[index] ?? 'home'
  const go = (view: View) => {
    if (view === current()) {
      if (scenario.driftsOnRepeat) drift += 1
      return
    }
    history = [...history.slice(0, index + 1), view]
    index += 1
  }
  const viewText = (): string => {
    const view = current()
    if (view === 'library') {
      const defaults =
        (scenario.libraryNamesDefaults ?? true) ? 'Agent and Dev are on by default.' : ''
      const optional = (scenario.libraryOptional ?? ['Virtual', 'Kanban', 'Source control']).join(
        ' '
      )
      return `App Library ${defaults} ${optional}`
    }
    if (view === 'dev') return scenario.devLooksLikeChat ? 'Chat content' : 'Dev content'
    if (view === 'chat') return `Chat content${scenario.driftsOnRepeat ? ` ${drift}` : ''}`
    return 'Welcome'
  }
  const headings = (): string[] => {
    const view = current()
    if (view === 'dev' && scenario.devLooksLikeChat) return ['chat']
    return [view]
  }
  const VIEW_OF: Record<string, View> = {
    'Agent view': 'chat',
    'Dev view': 'dev',
    'App Library': 'library',
  }
  const control = (label: string): FakeElement => ({
    getAttribute: (name) => {
      if (name === 'aria-label') return label
      if (name === 'aria-pressed' && (scenario.railMarksActive ?? true))
        return VIEW_OF[label] === current() ? 'true' : null
      return null
    },
    textContent: label,
    click: () => {
      if (label === 'Agent view') {
        settling = true
        go('chat')
      } else if (label === 'Dev view') {
        if (settling && scenario.dropsOverlappingRequest) return
        settling = true
        go('dev')
      } else if (label === 'App Library') {
        settling = true
        go('library')
      } else if (label === 'Back') {
        if (index > 0) index -= 1
      } else if (label === 'Forward') {
        if (index < history.length - 1) index += 1
      }
    },
  })
  const rendered = () => (rail ? controls.map(control) : [])

  const bridge = (): unknown => {
    switch (scenario.bridge ?? 'with-folder-pick') {
      case 'absent':
        return undefined
      case 'no-invoke':
        return { version: 1 }
      case 'no-list':
        return { invoke: async () => undefined }
      case 'without-folder-pick':
        return { invoke: async () => undefined, commands: ['desktop_notify'] }
      default:
        return { invoke: async () => undefined, commands: [FOLDER_PICK_COMMAND, 'desktop_notify'] }
    }
  }

  const document = {
    get body() {
      return { innerText: rail ? `${RAIL.join('\n')}\n${viewText()}` : '' }
    },
    querySelectorAll: (selector: string): FakeElement[] => {
      if (selector === 'button' || selector.startsWith('button,')) return rendered()
      if (selector.startsWith('h1,')) return rail ? headings().map(element) : []
      if (selector.startsWith('[aria-current]')) return rail ? [element(headings()[0] ?? '')] : []
      if (selector.startsWith('main')) return rail ? [element(viewText())] : []
      return []
    },
  }
  const window = { __adeaDesktop: bridge() }

  /** Runs an in-page function with the scripted document installed. */
  function inPage<T>(run: () => T): T {
    const scope = globalThis as unknown as Record<string, unknown>
    const before = { document: scope.document, window: scope.window }
    scope.document = document
    scope.window = window
    try {
      return run()
    } finally {
      scope.document = before.document
      scope.window = before.window
    }
  }

  return { state, inPage, settle: () => (settling = false), current }
}

/** A fake browser around a scripted application, and what it observed. */
function fakeBrowser(scenario: Scenario, screenshotRoot: string) {
  const app = createApp(scenario)
  const listeners = new Map<string, (error: unknown) => void>()
  const page = {
    on: (event: string, listener: (error: unknown) => void) => {
      listeners.set(event, listener)
    },
    goto: async (url: string) => {
      app.state.goto.push(url)
      if (scenario.gotoThrowsString) throw 'the origin refused the connection'
      if (scenario.gotoError) throw new Error(scenario.gotoError)
      for (const message of scenario.pageErrors ?? [])
        listeners.get('pageerror')?.(new Error(message))
    },
    reload: async () => {
      app.state.reloads += 1
    },
    waitForTimeout: async () => {
      app.settle()
    },
    waitForFunction: async (fn: () => unknown) => {
      const isReload = app.state.reloads > 0
      if (isReload && scenario.reloadReturns === false) throw new Error('timed out')
      if (!app.inPage(fn)) throw new Error('timed out')
    },
    evaluate: async (fn: (arg?: unknown) => unknown, arg?: unknown) => app.inPage(() => fn(arg)),
    screenshot: async (options: { path: string }) => {
      if (scenario.screenshots === false) throw new Error('the screenshot could not be written')
      writeFileSync(options.path, 'png')
      app.state.shots.push(options.path.slice(screenshotRoot.length))
    },
  }
  const browser = {
    newPage: async () => page,
    close: async () => {
      app.state.closed = true
      app.state.closeCount += 1
    },
  } as unknown as UiBrowser
  return { browser, state: app.state }
}

const roots: string[] = []
function artifactDirectory(): string {
  const root = mkdtempSync(join(tmpdir(), 'ui-rows-'))
  roots.push(root)
  return root
}
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

async function drive(scenario: Scenario = {}) {
  const directory = artifactDirectory()
  const fake = fakeBrowser(scenario, directory)
  const rows = await runInstalledAppUiRows(
    'http://127.0.0.1:4100',
    directory,
    async () => fake.browser
  )
  const byId = (id: string): UiRow => {
    const found = rows.find((entry) => entry.id === id)
    if (!found) throw new Error(`no row ${id}`)
    return found
  }
  return { rows, byId, directory, ...fake }
}

describe('a healthy installed application', () => {
  test('passes what the page can prove and leaves the rest pending', async () => {
    const { rows, byId, browser: _browser, state } = await drive()
    expect(rows.map((entry) => entry.id)).toEqual([...INSTALLED_APP_UI_ROW_IDS])
    expect(rows.filter((entry) => entry.status === 'fail')).toEqual([])
    expect(byId('ui-interrupted-navigation-leaves-no-half-open-view').status).toBe('pending')
    expect(byId('ui-first-run-opens-a-guest-workspace').status).toBe('pass')
    expect(byId('ui-chat-view-opens').status).toBe('pass')
    expect(byId('ui-dev-view-opens').status).toBe('pass')
    expect(byId('ui-app-library-opens').status).toBe('pass')
    expect(byId('ui-default-destinations-are-chat-and-dev').status).toBe('pass')
    expect(byId('ui-optional-destinations-are-offered').status).toBe('pass')
    expect(byId('ui-back-and-forward-navigate').status).toBe('pass')
    expect(byId('ui-repeated-navigation-is-idempotent').status).toBe('pass')
    expect(byId('ui-interrupted-navigation-settles-on-the-last-request').status).toBe('pass')
    expect(byId('ui-reload-returns-to-the-workspace').status).toBe('pass')
    expect(byId('ui-the-installed-bridge-is-present-in-the-page').status).toBe('pass')
    expect(byId('ui-folder-flow-command-is-offered').status).toBe('pass')
    expect(byId('ui-no-uncaught-client-error').status).toBe('pass')
    expect(state.goto).toEqual(['http://127.0.0.1:4100'])
    expect(state.reloads).toBe(1)
  })

  test('only a passing row has ok set, and a pending row is never ok', async () => {
    const { rows } = await drive()
    for (const entry of rows) expect(entry.ok).toBe(entry.status === 'pass')
    expect(rows.some((entry) => entry.status === 'pending' && entry.ok)).toBe(false)
  })

  test('leaves the screen each row produced under the artifact directory', async () => {
    const { rows, directory } = await drive()
    const files = readdirSync(join(directory, 'screenshots')).toSorted()
    const named = rows.flatMap((entry) => (entry.screenshot ? [entry.screenshot] : []))
    expect(named.length).toBeGreaterThan(8)
    expect(named.toSorted()).toEqual(files)
    expect(named[0]).toBe('01-first-run.png')
    for (const file of named) expect(existsSync(join(directory, 'screenshots', file))).toBe(true)
  })

  test('closes the browser exactly once', async () => {
    const { state } = await drive()
    expect(state.closed).toBe(true)
    expect(state.closeCount).toBe(1)
  })
})

describe('the Agent view row', () => {
  test('passes when the first run already lands on the Agent view', async () => {
    // Clicking the Agent view then changes nothing; the row must still pass.
    const { byId } = await drive({ firstView: 'chat' })
    const agent = byId('ui-chat-view-opens')
    expect(agent.status).toBe('pass')
    expect(agent.actual).toContain('the Agent view rendered')
  })

  test('fails when the clicked Agent view is not marked as shown', async () => {
    const { byId } = await drive({ railMarksActive: false })
    const agent = byId('ui-chat-view-opens')
    expect(agent.status).toBe('fail')
    expect(agent.actual).toContain('is not marked as shown')
  })
})

describe('a missing control is a failed row, not a pass', () => {
  test('a rail that never renders fails the first-run row and every dependent row', async () => {
    const { byId, rows } = await drive({ rail: false })
    const firstRun = byId('ui-first-run-opens-a-guest-workspace')
    expect(firstRun.status).toBe('fail')
    expect(firstRun.actual).toContain('the rail never appeared')
    expect(byId('ui-chat-view-opens').actual).toContain('control was not present')
    expect(byId('ui-dev-view-opens').actual).toContain('control was not present')
    expect(byId('ui-app-library-opens').actual).toContain('control was not present')
    expect(byId('ui-interrupted-navigation-settles-on-the-last-request').status).toBe('pending')
    expect(rows.filter((entry) => entry.status === 'pass').every((entry) => entry.ok)).toBe(true)
  })

  test('a missing Back or Forward control fails the history row', async () => {
    const { byId } = await drive({ controls: RAIL })
    const history = byId('ui-back-and-forward-navigate')
    expect(history.status).toBe('fail')
    expect(history.actual).toBe('the Back or Forward control was not present')
  })

  test('a library that does not state its defaults or optional entries fails both rows', async () => {
    const { byId } = await drive({ libraryNamesDefaults: false, libraryOptional: ['Virtual'] })
    expect(byId('ui-default-destinations-are-chat-and-dev').status).toBe('fail')
    const optional = byId('ui-optional-destinations-are-offered')
    expect(optional.status).toBe('fail')
    expect(optional.actual).toContain('Virtual: present')
    expect(optional.actual).toContain('Kanban: absent')
    expect(optional.actual).toContain('Source control: absent')
  })
})

describe('a view that did not change is not a navigation', () => {
  test('a Dev view that renders the Chat content fails its row and leaves the interruption pending', async () => {
    const { byId } = await drive({ devLooksLikeChat: true })
    expect(byId('ui-dev-view-opens').status).toBe('fail')
    const interruption = byId('ui-interrupted-navigation-settles-on-the-last-request')
    expect(interruption.status).toBe('pending')
    expect(interruption.actual).toContain('render the same content')
  })

  test('a repeated request that changes the view fails the idempotence row', async () => {
    const { byId } = await drive({ driftsOnRepeat: true })
    const repeated = byId('ui-repeated-navigation-is-idempotent')
    expect(repeated.status).toBe('fail')
    expect(repeated.actual).toContain('changed')
  })

  test('an overlapping request that is dropped fails the interruption row', async () => {
    const { byId } = await drive({ dropsOverlappingRequest: true })
    const interruption = byId('ui-interrupted-navigation-settles-on-the-last-request')
    expect(interruption.status).toBe('fail')
    expect(interruption.actual).toContain('did not settle on the view the second request named')
  })

  test('an interruption that cannot dispatch both requests stays pending', async () => {
    const { byId } = await drive({ controls: ['Agent view', 'App Library', 'Back', 'Forward'] })
    const interruption = byId('ui-interrupted-navigation-settles-on-the-last-request')
    expect(interruption.status).toBe('pending')
    expect(interruption.actual).toContain('not dispatched concurrently')
  })
})

describe('a reload that does not come back is a failed row', () => {
  test('records the failure and still reports the rows after it', async () => {
    const { byId } = await drive({ reloadReturns: false })
    expect(byId('ui-reload-returns-to-the-workspace').status).toBe('fail')
    expect(byId('ui-reload-returns-to-the-workspace').actual).toBe(
      'the application did not return to the workspace'
    )
    expect(byId('ui-no-uncaught-client-error').status).toBe('pass')
  })
})

describe('the desktop bridge is read from the page', () => {
  test('a page with no bridge fails the bridge row and the folder row', async () => {
    const { byId } = await drive({ bridge: 'absent' })
    expect(byId('ui-the-installed-bridge-is-present-in-the-page').status).toBe('fail')
    const folder = byId('ui-folder-flow-command-is-offered')
    expect(folder.status).toBe('fail')
    expect(folder.actual).toContain('no invoke surface')
  })

  test('a bridge with no invoke surface fails the folder row', async () => {
    const { byId } = await drive({ bridge: 'no-invoke' })
    expect(byId('ui-the-installed-bridge-is-present-in-the-page').status).toBe('pass')
    expect(byId('ui-folder-flow-command-is-offered').status).toBe('fail')
  })

  test('an invoke surface with no command list leaves the folder row pending', async () => {
    const { byId } = await drive({ bridge: 'no-list' })
    const folder = byId('ui-folder-flow-command-is-offered')
    expect(folder.status).toBe('pending')
    expect(folder.ok).toBe(false)
  })

  test('a command list without the exact folder pick fails the folder row', async () => {
    const { byId } = await drive({ bridge: 'without-folder-pick' })
    const folder = byId('ui-folder-flow-command-is-offered')
    expect(folder.status).toBe('fail')
    expect(folder.actual).toContain('1 command(s)')
  })
})

describe('an uncaught client error is a failed row', () => {
  test('names the first error and counts them', async () => {
    const { byId } = await drive({ pageErrors: ['boom', 'bang'] })
    const errors = byId('ui-no-uncaught-client-error')
    expect(errors.status).toBe('fail')
    expect(errors.actual).toContain('2 uncaught errors')
    expect(errors.actual).toContain('boom')
  })

  test('truncates a very long error', async () => {
    const { byId } = await drive({ pageErrors: ['x'.repeat(5_000)] })
    expect(byId('ui-no-uncaught-client-error').actual.length).toBeLessThan(400)
  })
})

describe('a run that cannot take a screenshot or reach the origin', () => {
  test('a screenshot that cannot be written leaves the row without one', async () => {
    const { rows } = await drive({ screenshots: false })
    expect(rows.every((entry) => entry.screenshot === undefined)).toBe(true)
    expect(rows.filter((entry) => entry.status === 'fail')).toEqual([])
  })

  test('an unreachable origin records one failed row and closes the browser', async () => {
    const { rows, state } = await drive({ gotoError: 'net::ERR_CONNECTION_REFUSED' })
    expect(rows).toHaveLength(1)
    expect(rows[0]?.id).toBe('ui-rows-completed')
    expect(rows[0]?.status).toBe('fail')
    expect(rows[0]?.actual).toBe('the UI run stopped early: net::ERR_CONNECTION_REFUSED')
    expect(state.closed).toBe(true)
  })

  test('a thrown value that is not an Error is still recorded', async () => {
    const { rows, state } = await drive({ gotoThrowsString: true })
    expect(rows[0]?.actual).toBe('the UI run stopped early: the origin refused the connection')
    expect(state.closeCount).toBe(1)
  })
})

describe('the browser launcher', () => {
  test('a launcher that fails is not swallowed', async () => {
    const directory = artifactDirectory()
    await expect(
      runInstalledAppUiRows('http://127.0.0.1:4100', directory, async () => {
        throw new Error('no browser here')
      })
    ).rejects.toThrow('no browser here')
  })
})
