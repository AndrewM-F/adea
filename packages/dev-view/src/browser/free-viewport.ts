/*
 * The browser's free-size viewport, laid out like Zed's: one device kind (phone, tablet, desktop
 * or slide), a width and a height the person can type, and a display zoom (fit to the pane, or a
 * fixed percentage). Off, the page fills the pane and follows its size.
 */

export type FreeViewportKind = 'phone' | 'tablet' | 'desktop' | 'slide'

export type FreeViewportKindSpec = Readonly<{
  id: FreeViewportKind
  label: string
  width: number
  height: number
  deviceScaleFactor: number
  mobile: boolean
}>

export const FREE_VIEWPORT_KINDS: readonly FreeViewportKindSpec[] = Object.freeze([
  { id: 'phone', label: 'Phone', width: 390, height: 844, deviceScaleFactor: 3, mobile: true },
  { id: 'tablet', label: 'Tablet', width: 820, height: 1180, deviceScaleFactor: 2, mobile: true },
  {
    id: 'desktop',
    label: 'Desktop',
    width: 1440,
    height: 900,
    deviceScaleFactor: 1,
    mobile: false,
  },
  { id: 'slide', label: 'Slide', width: 1920, height: 1080, deviceScaleFactor: 1, mobile: false },
])

/** The display zoom: fit the page into the pane, or draw it at a fixed scale. */
export type FreeViewportZoom = 'fit' | 0.5 | 0.75 | 1 | 1.25 | 1.5 | 2

export const FREE_VIEWPORT_ZOOMS: readonly Readonly<{ value: FreeViewportZoom; label: string }>[] =
  Object.freeze([
    { value: 'fit', label: 'Fit to window' },
    { value: 0.5, label: '50%' },
    { value: 0.75, label: '75%' },
    { value: 1, label: '100%' },
    { value: 1.25, label: '125%' },
    { value: 1.5, label: '150%' },
    { value: 2, label: '200%' },
  ])

export type FreeViewport = Readonly<{
  kind: FreeViewportKind
  width: number
  height: number
  zoom: FreeViewportZoom
}>

/** The runtime caps a lane's viewport at 4096 on each side. */
export const FREE_VIEWPORT_MAX = 4096
export const FREE_VIEWPORT_MIN = 64

export function freeViewportKind(id: FreeViewportKind): FreeViewportKindSpec {
  return FREE_VIEWPORT_KINDS.find((kind) => kind.id === id) ?? FREE_VIEWPORT_KINDS[0]!
}

/** A kind's own size, fitted to the pane. */
export function freeViewportFor(kind: FreeViewportKind): FreeViewport {
  const spec = freeViewportKind(kind)
  return { kind, width: spec.width, height: spec.height, zoom: 'fit' }
}

/** A typed width or height, whole and inside the runtime's bounds; undefined when not a number. */
export function clampFreeViewportSide(value: string | number): number | undefined {
  const parsed = typeof value === 'number' ? value : Number.parseInt(value.trim(), 10)
  if (!Number.isFinite(parsed)) return undefined
  return Math.min(FREE_VIEWPORT_MAX, Math.max(FREE_VIEWPORT_MIN, Math.round(parsed)))
}

/** What the lane is asked for: the size, with the kind's pixel ratio and user agent. */
export function freeViewportRequest(viewport: FreeViewport): Readonly<{
  width: number
  height: number
  deviceScaleFactor: number
  mobile: boolean
}> {
  const spec = freeViewportKind(viewport.kind)
  return {
    width: viewport.width,
    height: viewport.height,
    deviceScaleFactor: spec.deviceScaleFactor,
    mobile: spec.mobile,
  }
}

/** Parses the zoom select's value back to a zoom. */
export function parseFreeViewportZoom(value: string): FreeViewportZoom {
  if (value === 'fit') return 'fit'
  const match = FREE_VIEWPORT_ZOOMS.find((zoom) => String(zoom.value) === value)
  return match?.value ?? 'fit'
}
