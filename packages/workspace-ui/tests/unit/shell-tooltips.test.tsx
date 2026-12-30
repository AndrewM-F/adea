import { afterAll, afterEach, beforeEach, expect, jest, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()
await import('../fixtures/built-in-apps')

const { render } = await import('@solidjs/web')
const { createSignal, flush } = await import('solid-js')
const { ApplicationShell } = await import('@adea-ai/app-framework/app-shell')
const { TooltipProvider } = await import('@adea-ai/ui/components/ui/tooltip')
const { AccountMenu } = await import('@adea-ai/ui/components/composites/account-menu')
const { resetShortcuts, setShortcutChord } = await import('@adea-ai/dev-view/shortcut-settings')
const { shortcutTooltip } = await import('@adea-ai/dev-view/shortcut-tooltip')
const { globalWorkspaceRailSlots, RailHomeMark } = await import('../../src/global-workspace-rail')

// Timers run on a fake clock the tests move, so nothing here waits in real time.
beforeEach(() => {
  jest.useFakeTimers()
})
afterEach(() => {
  jest.useRealTimers()
})

/*
 * The guard for "every button in the shell explains itself": the rail's rows, the rail's mark and
 * footer, and the top bar's sidebar toggle are rendered the way the app composes them (the rail's
 * rows built by `globalWorkspaceRailSlots` and handed to the framework shell), then hovered one by
 * one. Every control must open a tip naming it, and a row whose action has a shortcut must draw
 * the person's current keys for it.
 */

let dispose: (() => void) | undefined
afterEach(() => {
  dispose?.()
  dispose = undefined
  document.body.innerHTML = ''
  resetShortcuts()
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const wait = (ms: number) => jest.advanceTimersByTimeAsync(ms)
const pointer = (target: Element, type: string) =>
  target.dispatchEvent(
    new PointerEvent(type, {
      bubbles: type !== 'pointerenter' && type !== 'pointerleave',
      pointerType: 'mouse',
    })
  )

/** The text of whatever tip the control opened: the rail's own tip or the shared tooltip. */
async function tipFor(control: HTMLElement): Promise<string | null> {
  pointer(control, 'pointerenter')
  pointer(control, 'pointermove')
  flush()
  await wait(40)
  const railTip = document.querySelector('[data-slot="side-rail-tip"]')
  const tooltip = document.querySelector('[role="tooltip"]:not([hidden])')
  const text = railTip?.textContent ?? tooltip?.textContent ?? null
  pointer(control, 'pointerleave')
  flush()
  await wait(40)
  return text
}

function mountShell(paneOpen: boolean, sidebarToggleKeys?: () => readonly string[]) {
  const [open, setOpen] = createSignal(paneOpen)
  dispose = render(() => {
    const slots = globalWorkspaceRailSlots({
      // The account menu as the framework's ApplicationUtilities composes it: a rail-row trigger
      // that warms Settings on hover and focus (its intent handlers rode over the row's tip).
      get accountMenu() {
        return (
          <AccountMenu
            items={[]}
            authenticated={false}
            label="User settings"
            railTrigger
            placement="right-end"
            onIntent={() => {}}
          />
        )
      },
      activeWorkspace: { id: 'w', name: 'W' } as never,
      views: ['agent', 'dev'],
      view: 'agent',
      onOpenHome: () => {},
      onOpenPlugins: () => {},
      onOpenAppLibrary: () => {},
      onViewChange: () => {},
    })
    return (
      <TooltipProvider openDelay={0} closeDelay={0}>
        <ApplicationShell
          name="ADEA"
          mark={
            <RailHomeMark onOpenHome={() => {}}>
              <svg />
            </RailHomeMark>
          }
          destinations={[]}
          activeDestination="agent"
          onNavigate={() => {}}
          rail={slots.rail}
          footer={slots.footer}
          onSearch={() => {}}
          searchKeys={['⌘', 'K']}
          sidebarToggleKeys={sidebarToggleKeys?.()}
          title="Workspace"
          content={<p />}
          pane={{ open: open(), onOpenChange: setOpen, id: 'pane', label: 'sidebar' }}
        />
      </TooltipProvider>
    )
  }, document.body)
}

const NAMED_CONTROLS = [
  'Home',
  'Search',
  'Agent view',
  'Dev view',
  'App Library',
  'Plugins',
  'User settings',
]

async function expectEveryButtonExplained() {
  // The sidebar toggle's control loads lazily; wait for it.
  for (let tries = 0; tries < 50 && !document.querySelector('[aria-label$=" sidebar"]'); tries++)
    await wait(10)
  const buttons = [...document.querySelectorAll<HTMLElement>('button')]
  const names = buttons.map((button) => button.getAttribute('aria-label'))
  expect(names).toEqual(
    expect.arrayContaining([...NAMED_CONTROLS, expect.stringMatching(/ sidebar$/)])
  )
  const missing: string[] = []
  for (const button of buttons) {
    const name = button.getAttribute('aria-label') ?? button.textContent ?? ''
    const tip = await tipFor(button)
    if (!tip?.includes(name)) missing.push(`${name}: ${tip ?? 'no tip'}`)
  }
  expect(missing).toEqual([])
}

test('every shell button explains itself in a tip (sidebar collapsed)', async () => {
  mountShell(false)
  await expectEveryButtonExplained()
})

// Up to @adea-ai/ui 0.171.x ActionButton held back the tip of any control marked
// aria-expanded="true", taking the sidebar toggle for a popup trigger: "Collapse sidebar" never
// showed while the sidebar did. The disclosure keeps its tip from 0.172.0. Drop this gate once
// the pin is there.
const { version: uiVersion } = (await import('@adea-ai/ui/package.json')) as { version: string }
const uiHasDisclosureTips = Bun.semver.satisfies(uiVersion, '>=0.172.0')

test.skipIf(!uiHasDisclosureTips)(
  'every shell button explains itself in a tip (sidebar expanded)',
  async () => {
    mountShell(true)
    await expectEveryButtonExplained()
  }
)

test('every rail row opens its tip, built by the app ahead of the rail', async () => {
  mountShell(false)
  await wait(20)
  for (const name of NAMED_CONTROLS) {
    const row = document.querySelector<HTMLElement>(
      `[data-slot="shell-rail-content"] button[aria-label="${name}"], [data-slot="shell-rail-footer"] button[aria-label="${name}"]`
    )!
    expect(await tipFor(row)).toContain(name)
  }
})

/** The rail's Home row (the mark above it is a separate, untabbable control). */
const homeRow = () =>
  document.querySelector<HTMLElement>('[data-slot="shell-rail-content"] button[aria-label="Home"]')!

test("a rail row's tip draws the person's current keys, and none once the shortcut is off", async () => {
  mountShell(false)
  await wait(20)
  const keys = shortcutTooltip('app.rail-1')!
  expect(keys.length).toBeGreaterThan(0)
  expect(await tipFor(homeRow())).toBe(`Home${keys.join('')}`)
  expect(setShortcutChord('app.rail-1', null).ok).toBe(true)
  flush()
  expect(await tipFor(homeRow())).toBe('Home')
})

/** The top bar's sidebar toggle. */
const toggle = () => document.querySelector<HTMLElement>('[aria-label$=" sidebar"]')!

test("the sidebar toggle's tip draws the person's chord for it, and none once it is off", async () => {
  mountShell(false, () => shortcutTooltip('app.sidebar') ?? [])
  for (let tries = 0; tries < 50 && !document.querySelector('[aria-label$=" sidebar"]'); tries++)
    await wait(10)
  const keys = shortcutTooltip('app.sidebar')!
  expect(keys.at(-1)).toBe('B')
  expect(await tipFor(toggle())).toBe(`Expand sidebar${keys.join('')}`)
  expect(toggle().getAttribute('aria-keyshortcuts')).toBeTruthy()
  expect(setShortcutChord('app.sidebar', { key: 'e', mod: true, shift: true }).ok).toBe(true)
  flush()
  const moved = shortcutTooltip('app.sidebar')!
  expect(moved.at(-1)).toBe('E')
  expect(await tipFor(toggle())).toBe(`Expand sidebar${moved.join('')}`)
  expect(setShortcutChord('app.sidebar', null).ok).toBe(true)
  flush()
  expect(await tipFor(toggle())).toBe('Expand sidebar')
  expect(toggle().hasAttribute('aria-keyshortcuts')).toBe(false)
})

// Andrew, Dec 4: the product mark's tip differed from the rows'. It now says what the Home row
// says, with the Home glyph and the person's chord for it (and from @adea-ai/ui 0.173 it is the
// same rail tip component; see the post-bump test).
test("the mark's tip carries the Home row's glyph and chord", async () => {
  mountShell(false)
  await wait(20)
  const keys = shortcutTooltip('app.rail-1')!
  const mark = document.querySelector<HTMLElement>('[data-slot="rail-home-mark"]')!
  pointer(mark, 'pointerenter')
  pointer(mark, 'pointermove')
  flush()
  await wait(40)
  const tip =
    document.querySelector('[data-slot="side-rail-tip"]') ??
    document.querySelector('[role="tooltip"]:not([hidden])')
  expect(tip?.textContent).toBe(`Home${keys.join('')}`)
  expect(tip?.querySelector('svg')).not.toBeNull()
  pointer(mark, 'pointerleave')
  flush()
  await wait(40)
  expect(await tipFor(homeRow())).toBe(`Home${keys.join('')}`)
})

/** The rail tip a control opened, and whether a floating tooltip opened instead or as well. */
async function railTipFor(control: HTMLElement) {
  pointer(control, 'pointerenter')
  pointer(control, 'pointermove')
  flush()
  await wait(40)
  const railTips = [...document.querySelectorAll('[data-slot="side-rail-tip"]')]
  const floating = document.querySelector('[role="tooltip"]:not([hidden])')
  const result = { railTips: railTips.map((tip) => tip.textContent), floating: !!floating }
  pointer(control, 'pointerleave')
  flush()
  await wait(40)
  return result
}

// Andrew, Dec 4: the rail's Settings row had no tip, and the product mark used a floating tooltip
// unlike every row under it. Every control in the rail (the mark, Search, the views, App Library,
// Plugins and the account row that leads to Settings) opens the rail's one tip component.
test('every rail control, the mark and the Settings row included, opens the same rail tip', async () => {
  mountShell(false)
  await wait(20)
  const rail = document.querySelector('[data-slot="shell-rail"]')!
  const controls = [...rail.querySelectorAll<HTMLElement>('button')]
  const names = controls.map((control) => control.getAttribute('aria-label'))
  expect(names).toEqual(expect.arrayContaining(NAMED_CONTROLS))
  expect(rail.querySelector('[data-slot="rail-home-mark"]')).not.toBeNull()
  const wrong: string[] = []
  for (const control of controls) {
    const name = control.getAttribute('aria-label') ?? ''
    const { railTips, floating } = await railTipFor(control)
    if (railTips.length !== 1 || !railTips[0]?.includes(name) || floating)
      wrong.push(`${name}: ${JSON.stringify(railTips)}${floating ? ' + floating tooltip' : ''}`)
  }
  expect(wrong).toEqual([])
})
