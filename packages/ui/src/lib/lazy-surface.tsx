import { createComponent } from '@solidjs/web'
import {
  createContext,
  createEffect,
  createSignal,
  lazy as solidLazy,
  onSettled,
  Show,
  useContext,
  type Component,
  type ComponentProps,
} from 'solid-js'

import { dismissNotice, notifyError } from './notify'

const FAILURE_TOAST = 'surface-load'
/** The part the toast on screen is about (its `load`), so that only its own load takes it down. */
let toldAbout: unknown

/**
 * Says that part of the app did not load: the connection dropped, or a deploy replaced the file.
 * One toast however many parts of a view miss their file at once. A replaced file needs a reload,
 * but not every draft outlives one, so the person picks the moment: no button here reloads.
 */
export function notifyLoadFailed(): void {
  toldAbout = undefined
  const offline = typeof navigator !== 'undefined' && navigator.onLine === false
  notifyError('Couldn’t open that', {
    key: FAILURE_TOAST,
    description: offline ? 'Check your connection.' : 'Save unsent text, then reload ADEA.',
  })
}

/** Takes the failure toast down once the part it is about has loaded. */
export function loadSucceeded(part: unknown): void {
  if (toldAbout !== part) return
  toldAbout = undefined
  dismissNotice(FAILURE_TOAST)
}

export type LoadFailureProps = Readonly<{
  /** What identifies the part to `loadSucceeded`: its `load`. */
  part: unknown
  /** The surface's own `open`, where it has one: a closed surface fails quietly. */
  open?: boolean | undefined
  /** Nobody asked for this surface (a background notice): its failure is not worth a toast. */
  quiet?: boolean | undefined
  /** Loads the surface again. */
  retry(): void
  /** Tells the opener the surface is closed, so its next press opens it again. */
  dismiss?: (() => void) | undefined
}>

/**
 * Stands in for a surface that did not load. It draws nothing, says so once the surface was asked
 * for, closes it for its opener, and loads again when the device is back online or it is opened
 * again.
 */
export function LoadFailure(props: LoadFailureProps) {
  let waiting = false
  createEffect(
    () => props.open !== false,
    (wanted) => {
      if (!wanted) {
        waiting = true
        return
      }
      if (waiting) {
        props.retry()
        return
      }
      if (!props.quiet) {
        notifyLoadFailed()
        toldAbout = props.part
      }
      props.dismiss?.()
    }
  )
  const online = () => props.retry()
  onSettled(() => {
    window.addEventListener('online', online)
    return () => window.removeEventListener('online', online)
  })
  return null
}

/** What an opener passes to a surface that can be closed. */
type Closable = { onOpenChange?: (open: boolean) => void }

/** Closes a surface that did not load: its own `dismiss`, or `onOpenChange(false)`. */
export function dismissSurface<Props extends object>(
  props: Props,
  dismiss?: (props: Props) => void
): void {
  if (dismiss) dismiss(props)
  else (props as Closable).onOpenChange?.(false)
}

const RetryContext = createContext<() => void>(() => undefined)

export type LazyOptions<T extends Component<any>> = Readonly<{
  /**
   * Closes the surface for its opener when it could not load. `onOpenChange(false)` is called
   * without being asked; name another callback here only when it does nothing but close.
   */
  dismiss?: (props: ComponentProps<T>) => void
  /** Nobody asks for this surface (a background notice), so a failure draws nothing, silently. */
  quiet?: boolean
  /**
   * Drawn in place of a surface that fills its own space and stays open: it says what happened, so
   * no toast does and nothing is closed. `retry` loads the surface again.
   */
  failed?: Component<{ retry(): void }>
}>

/**
 * Solid's `lazy()` for a surface of the app. Solid hands a failed import to the nearest error
 * boundary, which here is the route's: one missing file replaced the whole app. This costs only the
 * surface: the rest stays, a toast says so, and mounting it again loads it again.
 */
export function lazy<T extends Component<any>>(
  load: () => Promise<{ default: T }>,
  options: LazyOptions<T> = {}
): T & { preload(): Promise<void> } {
  const Failed = (props: ComponentProps<T>) => {
    const retry = useContext(RetryContext)
    return (
      <>
        <LoadFailure
          part={load}
          open={props.open}
          quiet={options.quiet || options.failed !== undefined}
          retry={retry}
          dismiss={options.failed ? undefined : () => dismissSurface(props, options.dismiss)}
        />
        {options.failed && createComponent(options.failed, { retry })}
      </>
    )
  }
  const attempt = () => {
    const view = solidLazy<Component<any>>(() =>
      Promise.resolve()
        .then(load)
        .then((loaded) => {
          loadSucceeded(load)
          return loaded
        })
        .catch((error: unknown) => {
          console.warn('A part of ADEA did not load.', error)
          // Later mounts start over; the ones already waiting on this attempt draw the failure.
          if (latest === view) latest = attempt()
          return { default: Failed }
        })
    )
    return view
  }
  let latest = attempt()
  const Surface = (props: ComponentProps<T>) => {
    const [view, setView] = createSignal({ component: latest })
    return (
      <RetryContext value={() => setView({ component: latest })}>
        <Show when={view()} keyed>
          {(current) => createComponent(current.component, props)}
        </Show>
      </RetryContext>
    )
  }
  return Object.assign(Surface as unknown as T, {
    preload: async () => void (await latest.preload()),
  })
}
