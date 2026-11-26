import { Button } from '@adea-ai/ui/components/ui/button'
import {
  createRenderEffect,
  createRoot,
  createSignal,
  flush,
  untrack,
  type Accessor,
} from 'solid-js'
import { insert, type JSX } from '@solidjs/web'

/**
 * Row actions that mount on first use.
 *
 * A sidebar row's actions are `ActionButton`s with their `Tooltip`s and, for
 * the options menu, a `DropdownMenu`: a positioned popup root, presence and a
 * handful of contexts for each control. A workspace with hundreds of
 * conversations spent most of its sidebar mount building controls nobody had
 * touched (about 6 s of a 4x-throttled switch into Virtual view at 500 rows,
 * measured on the Kobalte-era controls).
 *
 * Until a row is used, each action renders as a placeholder: the same `button`
 * with the same classes, icon, accessible name and popup state, so it looks,
 * lays out and announces like the real control. The row mounts the real
 * controls when a mouse moves over it or anything in it takes focus. A
 * placeholder pressed directly (a tap, or a click with no hover first) mounts
 * them and hands its press over, so the first press still opens the menu or
 * runs the action. Focus that lands on a placeholder moves to the real control
 * that replaces it.
 */
export type RowActions = Readonly<{
  /** Whether the row's real controls are mounted. */
  mounted: Accessor<boolean>
  /** Mounts the real controls. */
  mount: () => void
  /** Mounts the real controls for a press on the placeholder of `action`. */
  press: (action: string) => void
  /**
   * Whether the placeholder of `action` was pressed to mount the controls. True
   * once: the real control reads it as it mounts, and a menu then opens.
   */
  takePress: (action: string) => boolean
  /** For the row element: a mouse over the row mounts its controls. */
  onPointerOver: (event: PointerEvent) => void
  /** For the row element: focus anywhere in the row mounts its controls. */
  onFocusIn: (event: FocusEvent) => void
  /**
   * For the row element: focus moving to another control of the same row keeps the actions
   * shown while it moves (see `FOCUS_MOVING_ATTRIBUTE`).
   */
  onFocusOut: (event: FocusEvent) => void
}>

/** Pairs a placeholder with the real control that replaces it. */
const ACTION_ATTRIBUTE = 'data-row-action'
const PLACEHOLDER_ATTRIBUTE = 'data-row-action-placeholder'

/**
 * Set on the row while focus moves between two of its own controls. The actions are
 * `display: none` unless the row has `:focus-within` (workspace-nav.css), and a focus move blurs
 * the old control before it focuses the new one. WebKit checks the new control again in between,
 * finds it no longer rendered and drops focus to the body, so Tab from the row to its first action,
 * or from one action to the next, ended the walk. The attribute keeps the actions shown across
 * that moment and goes once focus has landed.
 */
const FOCUS_MOVING_ATTRIBUTE = 'data-row-focus-moving'

/** Focuses the real control for `action` inside `container`. */
function focusControl(container: Element, action: string) {
  container
    .querySelector<HTMLElement>(`[${ACTION_ATTRIBUTE}="${action}"]:not([${PLACEHOLDER_ATTRIBUTE}])`)
    ?.focus()
}

export function createRowActions(): RowActions {
  const [mounted, setMounted] = createSignal(false)
  let pressed: string | undefined
  const mount = () => {
    if (!mounted()) setMounted(true)
  }
  return {
    mounted,
    mount,
    press(action) {
      pressed = action
      mount()
    },
    takePress(action) {
      if (pressed !== action) return false
      pressed = undefined
      return true
    },
    onPointerOver(event) {
      // A mouse hovers before it presses, so the real control is there for
      // the press. Touch and pen report `over` with the press itself, which
      // the placeholder's own click hands over instead.
      if (event.pointerType === 'mouse') mount()
    },
    onFocusIn(event) {
      ;(event.currentTarget as Element | null)?.removeAttribute(FOCUS_MOVING_ATTRIBUTE)
      if (mounted()) return
      const target = event.target
      if (!(target instanceof HTMLElement) || !target.hasAttribute(PLACEHOLDER_ATTRIBUTE)) {
        mount()
        return
      }
      // Focus on a placeholder is keyboard focus, or the focus a tap gives
      // just before its click. Let a click land on the placeholder first (it
      // mounts and activates), then move focus that is left behind.
      const row = event.currentTarget as Element
      const action = target.getAttribute(ACTION_ATTRIBUTE) ?? ''
      setTimeout(() => {
        const active = document.activeElement
        const stranded = !active || active === target || active === document.body
        if (mounted() && !stranded) return
        mount()
        // The real controls draw on the next flush; apply it so there is a control to focus.
        flush()
        focusControl(row, action)
      }, 0)
    },
    onFocusOut(event) {
      const row = event.currentTarget as Element | null
      if (!row?.contains(event.relatedTarget as Node | null)) return
      row.setAttribute(FOCUS_MOVING_ATTRIBUTE, '')
      // Normally the focus that lands clears it; a focus move that is refused must not leave the
      // actions shown.
      setTimeout(() => row.removeAttribute(FOCUS_MOVING_ATTRIBUTE), 0)
    },
  }
}

type PlaceholderSize = 'icon-xs' | 'icon-md'

type PlaceholderShape = Readonly<{
  size: PlaceholderSize
  touchTarget: 'comfortable' | undefined
  tooltip: boolean
  /** The popup the real control opens, which it announces. */
  popup: 'menu' | 'dialog' | undefined
}>

/**
 * One drawn `Button` per shape, copied for every placeholder of that shape: a
 * `Button` is a polymorphic component (a dynamic element, merged and split
 * props, a spread), and drawing one per placeholder cost about as much as the
 * rest of the row. The copy is exactly the markup the component draws.
 */
const templates = new Map<string, HTMLElement>()
function placeholderTemplate(shape: PlaceholderShape): HTMLElement {
  const key = `${shape.size}:${shape.touchTarget ?? ''}:${shape.tooltip}:${shape.popup ?? ''}`
  let template = templates.get(key)
  if (!template) {
    template = createRoot((dispose) => {
      let node: unknown = (
        <Button
          variant="ghost"
          size={shape.size}
          touchTarget={shape.touchTarget}
          // The ui-sdk menu trigger stamps its own slot and names its popup a menu.
          data-slot={shape.popup === 'menu' ? 'menu-trigger' : 'action-button'}
          data-row-action-placeholder=""
          data-closed={shape.popup ? '' : undefined}
          tabindex={shape.tooltip ? 0 : undefined}
          aria-haspopup={shape.popup}
          aria-expanded={shape.popup ? 'false' : undefined}
        />
      )
      while (typeof node === 'function') node = (node as () => unknown)()
      dispose()
      return node as HTMLElement
    })
    templates.set(key, template)
  }
  return template
}

/**
 * A row action before it mounts: the plain `Button` inside a ghost icon
 * `ActionButton`, with the attributes the tooltip (and, with `menu` or `dialog`,
 * the popup trigger) would add. Pressing it mounts the row's real controls and
 * hands the press over: a menu opens as it mounts, any other action runs through
 * `onActivate`. Its shape (size, touch target, tooltip, popup) is read once.
 */
export function RowActionPlaceholder(props: {
  actions: RowActions
  /** Pairs this placeholder with the real control, which carries `data-row-action` too. */
  action: string
  'aria-label': string
  /** The real control has a tooltip, which makes it an explicit tab stop. */
  tooltip: boolean
  /** The real control opens a menu, which opens as it mounts. */
  menu?: boolean
  /**
   * The real control opens a dialog, such as a popover. The placeholder announces it; its press
   * runs `onActivate`, which opens it.
   */
  dialog?: boolean
  size?: PlaceholderSize
  touchTarget?: 'comfortable'
  /** Runs the action of a placeholder that is not a menu. */
  onActivate?: () => void
  children: JSX.Element
}) {
  const button = untrack(
    () =>
      placeholderTemplate({
        size: props.size ?? 'icon-xs',
        touchTarget: props.touchTarget,
        tooltip: props.tooltip,
        popup: props.menu ? 'menu' : props.dialog ? 'dialog' : undefined,
      }).cloneNode(true) as HTMLElement
  )
  button.setAttribute(
    ACTION_ATTRIBUTE,
    untrack(() => props.action)
  )
  createRenderEffect(
    () => props['aria-label'],
    (label) => {
      button.setAttribute('aria-label', label)
    }
  )
  insert(button, () => props.children)
  button.addEventListener('click', () => {
    // The controls replace their placeholders inside the same container.
    const container = button.parentElement
    if (props.menu) {
      props.actions.press(props.action)
      return
    }
    props.actions.mount()
    // The real controls draw on the next flush; apply it so the press can hand over to them.
    flush()
    // The press focused the placeholder, which is gone now. Focus moves to the real control
    // before the action runs, so a dialog or popover the action opens keeps the focus it takes.
    if (container?.isConnected) focusControl(container, props.action)
    props.onActivate?.()
  })
  return button
}
