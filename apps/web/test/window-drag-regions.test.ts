import { afterAll, afterEach, describe, expect, mock, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

// The top bar's history arrows read the router; these tests render the bar alone.
const history = {
  location: { state: { __TSR_index: 0 } },
  subscribe: () => () => {},
  back() {},
  forward() {},
}
mock.module('@tanstack/solid-router', () => ({ useRouter: () => ({ history }) }))

const { render } = await import('@solidjs/web')
const { createComponent, createSignal, flush } = await import('solid-js')
const { ApplicationShell } = await import('@adea-ai/app-framework/app-shell')
const { workspaceTopBarSlots } = await import('../src/components/workspace-top-bar')
const { WINDOW_DRAG_REGION_ATTRIBUTE, WINDOW_DRAG_REGION_CSS, installWindowDragRegions } =
  await import('../src/lib/window-drag-regions')

const disposers: (() => void)[] = []
afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose()
  document.body.innerHTML = ''
  document.head.innerHTML = ''
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

/** The selectors of the drag stylesheet's two rules: drag first, then no-drag. */
function regionSelectors(): { drag: string; noDrag: string } {
  const rules = [...WINDOW_DRAG_REGION_CSS.matchAll(/([^{}]+)\{([^}]*)\}/g)].map((match) => ({
    selector: match[1]!.replace(/\s+/g, ' ').trim(),
    body: match[2]!,
  }))
  const drag = rules.find((rule) => /app-region:\s*drag/.test(rule.body))
  const noDrag = rules.find((rule) => /app-region:\s*no-drag/.test(rule.body))
  if (!drag || !noDrag) throw new Error('the drag stylesheet lost a rule')
  return { drag: drag.selector, noDrag: noDrag.selector }
}

/**
 * The region an element declares on macOS. The drag stylesheet is unlayered, so where one of its
 * rules matches it outranks the shared bar's layered utilities; otherwise those utilities apply
 * (`window-drag`, `window-no-drag` and the breadcrumb slot's `[&_:is(a,button)]:window-no-drag`).
 */
function declaredRegion(element: Element): 'drag' | 'no-drag' | null {
  const { drag, noDrag } = regionSelectors()
  if (element.matches(noDrag)) return 'no-drag'
  if (element.matches(drag)) return 'drag'
  if (element.classList.contains('window-no-drag')) return 'no-drag'
  if (element.classList.contains('window-drag')) return 'drag'
  if (
    element.matches('a, button') &&
    element.closest('[class*="[&_:is(a,button)]:window-no-drag"]')
  ) {
    return 'no-drag'
  }
  return null
}

/**
 * Electrobun's preload test for a press (`isAppRegionDragTarget`, preload/dragRegions.ts): walk
 * from the target to the root; any `no-drag` on the way refuses the move, and at least one `drag`
 * is needed. The region is an inherited custom property there, so an element without a rule of
 * its own reads its nearest ancestor's, which this walk covers by visiting every ancestor.
 */
function pressMovesWindow(target: Element): boolean {
  let found = false
  for (let element: Element | null = target; element; element = element.parentElement) {
    const region = declaredRegion(element)
    if (region === 'no-drag') return false
    if (region === 'drag') found = true
  }
  return found
}

type View = {
  name: string
  title?: string
  breadcrumbs?: { label: string; href?: string }[]
  dev?: boolean
  titleControl?: boolean
}

const VIEWS: View[] = [
  { name: 'Home' },
  { name: 'App Library', title: 'App Library' },
  { name: 'Agent', breadcrumbs: [{ label: 'Project' }, { label: 'Session' }] },
  { name: 'Dev', dev: true },
  { name: 'Source control', titleControl: true },
]

// The product styles that size the content row and its title (the bar's own slots size with the
// shared bar's Tailwind classes).
const PRODUCT_STYLES = await Bun.file(
  new URL('../../../packages/ui/src/styles/conventional-workspace.css', import.meta.url)
).text()

async function renderTopBar(view: View): Promise<HTMLElement> {
  const styles = document.createElement('style')
  styles.textContent = PRODUCT_STYLES
  document.head.append(styles)
  const root = document.createElement('div')
  document.body.append(root)
  const [actionsMount, setActionsMount] = createSignal<HTMLDivElement>()
  const [titleMount, setTitleMount] = createSignal<HTMLDivElement>()
  const [sidebarMount, setSidebarMount] = createSignal<HTMLDivElement>()
  disposers.push(
    render(() => {
      const slots = workspaceTopBarSlots({
        workspaces: [
          {
            id: 'personal',
            name: 'Personal',
            isPersonal: true,
            accent: 'blue',
            logo: { kind: 'initial' },
          } as never,
        ],
        activeWorkspaceId: 'personal',
        onSwitchWorkspace() {},
        onCreateWorkspace() {},
        async onReorderWorkspaces() {},
        onManageWorkspace() {},
        title: view.title,
        breadcrumbs: view.breadcrumbs as never,
        actionsMount: setActionsMount,
        showDevActions: view.dev === true,
        titleMount: setTitleMount,
        showTitleControls: view.titleControl === true,
        sidebarMount: setSidebarMount,
        showSidebarDivider: view.dev === true,
      })
      return createComponent(ApplicationShell, {
        class: 'workspace-frame workspace-frame--macos',
        name: 'ADEA',
        mark: document.createElement('span'),
        destinations: [],
        activeDestination: '',
        onNavigate: () => {},
        draggable: true,
        macosInset: true,
        navigation: slots.navigation,
        workspace: slots.workspace,
        title: slots.title,
        actions: slots.actions,
        content: document.createElement('p'),
        pane: view.dev ? { open: true, onOpenChange() {}, label: 'contextual sidebar' } : undefined,
      } as never)
    }, root)
  )
  flush()
  const bar = await eventually(() =>
    root.querySelector<HTMLElement>('.workspace-frame [data-slot="shell-top-bar"]')
  )
  // What the views portal into the bar: Dev its session tabs and utility toggle, source control
  // its pull-request search. The markup matches DevSessionTabs and the views' mounts.
  if (view.dev) {
    actionsMount()!.innerHTML =
      '<div class="workspace-topbar__view-actions-group dev-session-tabs-mount" data-dev-topbar-tabs="">' +
      '<div class="dev-session-tabs"><div role="tablist" data-slot="tabs-list">' +
      '<span data-dev-session-tab-wrap=""><button role="tab" data-dev-session-tab="a">One</button>' +
      '<button aria-label="Close One">x</button></span>' +
      '<span data-dev-session-tab-wrap=""><button role="tab" data-dev-session-tab="b">Two</button></span>' +
      '</div><span data-dev-session-tab-new-group=""><button aria-label="New session">+</button></span></div></div>'
    sidebarMount()!.innerHTML = '<button aria-label="Toggle utilities">u</button>'
  }
  if (view.titleControl) titleMount()!.innerHTML = '<input aria-label="Search pull requests" />'
  return bar
}

async function eventually<T>(find: () => T | null | undefined): Promise<T> {
  const deadline = Date.now() + 2000
  for (;;) {
    const found = find()
    if (found) return found
    if (Date.now() > deadline) throw new Error('the top bar did not render')
    await new Promise((resolve) => setTimeout(resolve, 5))
    flush()
  }
}

describe('the drag stylesheet', () => {
  // Electrobun's macOS preload mirrors app-region rules by scanning the CSS text, and an escaped
  // quote (or any quote it cannot pair) makes it skip every rule after it. Keep this sheet plain.
  test('has no quotes or backslashes for the preload mirror to trip on', () => {
    expect(WINDOW_DRAG_REGION_CSS).not.toMatch(/['"\\]/)
  })

  test('declares each region for both property spellings the preload rewrites', () => {
    expect(WINDOW_DRAG_REGION_CSS.match(/-webkit-app-region:\s*drag;/g)?.length).toBe(1)
    expect(WINDOW_DRAG_REGION_CSS.match(/(?<!-webkit-)app-region:\s*drag;/g)?.length).toBe(1)
    expect(WINDOW_DRAG_REGION_CSS.match(/-webkit-app-region:\s*no-drag;/g)?.length).toBe(1)
    expect(WINDOW_DRAG_REGION_CSS.match(/(?<!-webkit-)app-region:\s*no-drag;/g)?.length).toBe(1)
  })

  test('installs once, as its own style element, and removes itself', () => {
    const remove = installWindowDragRegions()
    const again = installWindowDragRegions()
    const sheets = document.head.querySelectorAll(`style[${WINDOW_DRAG_REGION_ATTRIBUTE}]`)
    expect(sheets.length).toBe(1)
    expect(sheets[0]!.textContent).toBe(WINDOW_DRAG_REGION_CSS)
    again()
    expect(document.head.querySelectorAll(`style[${WINDOW_DRAG_REGION_ATTRIBUTE}]`).length).toBe(1)
    remove()
    expect(document.head.querySelectorAll(`style[${WINDOW_DRAG_REGION_ATTRIBUTE}]`).length).toBe(0)
  })
})

describe('every view keeps a window drag region in its top bar', () => {
  for (const view of VIEWS) {
    test(view.name, async () => {
      const bar = await renderTopBar(view)
      const slot = (name: string) => bar.querySelector<HTMLElement>(`[data-slot="${name}"]`)!

      // The content half is the bar's flexible slot, and its empty space moves the window: the
      // slot itself, the content row and the title after the view's controls.
      const breadcrumb = slot('shell-top-bar-breadcrumb')
      expect(breadcrumb).not.toBeNull()
      expect(breadcrumb.classList.contains('flex-1')).toBe(true)
      expect(pressMovesWindow(breadcrumb)).toBe(true)
      const content = breadcrumb.querySelector<HTMLElement>('.workspace-topbar__content')!
      expect(pressMovesWindow(content)).toBe(true)
      const title = breadcrumb.querySelector<HTMLElement>('[data-topbar-title]')!
      expect(title).not.toBeNull()
      expect(getComputedStyle(content).flexGrow).toBe('1')
      expect(getComputedStyle(title).flexGrow).toBe('1')
      expect(pressMovesWindow(title)).toBe(true)

      // So do the bar's own inset and the space around the leading and trailing controls.
      expect(pressMovesWindow(bar)).toBe(true)
      expect(pressMovesWindow(slot('shell-top-bar-leading'))).toBe(true)
      expect(pressMovesWindow(slot('shell-top-bar-actions'))).toBe(true)

      // Every control presses instead of moving the window.
      const controls = bar.querySelectorAll<HTMLElement>(
        'a, button, input, [role="button"], [role="tab"], [role="combobox"]'
      )
      expect(controls.length).toBeGreaterThan(0)
      for (const control of controls) {
        expect({
          control: control.outerHTML.slice(0, 80),
          moves: pressMovesWindow(control),
        }).toEqual({ control: control.outerHTML.slice(0, 80), moves: false })
        for (const child of control.querySelectorAll('*'))
          expect(pressMovesWindow(child)).toBe(false)
      }
    })
  }

  test('Dev: the session tab strip is one control; the row after it stays drag area', async () => {
    const bar = await renderTopBar({ name: 'Dev', dev: true })
    const strip = bar.querySelector<HTMLElement>('.workspace-topbar__view-actions')!
    expect(pressMovesWindow(strip)).toBe(false)
    expect(pressMovesWindow(strip.querySelector('[role="tablist"]')!)).toBe(false)
    for (const tab of strip.querySelectorAll('[role="tab"]'))
      expect(pressMovesWindow(tab)).toBe(false)
    // The empty title follows the strip in the same row and keeps the rest of the width.
    const title = strip.nextElementSibling as HTMLElement
    expect(title.hasAttribute('data-topbar-title')).toBe(true)
    expect(title.childElementCount).toBe(0)
    expect(pressMovesWindow(title)).toBe(true)
    // The trailing utility toggle presses; the group around it is a control too.
    const sidebar = bar.querySelector<HTMLElement>('.workspace-topbar__sidebar')!
    expect(pressMovesWindow(sidebar)).toBe(false)
  })
})
