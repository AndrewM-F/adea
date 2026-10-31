/**
 * Remembered transcript row sizes, by message id.
 *
 * The shared `Message` primitive skips layout for off-screen turns
 * (`content-visibility: auto`) and reserves `contain-intrinsic-size: auto 6rem`
 * for them. The `auto` keyword makes the engine remember each turn's real size
 * once it has rendered, but only for that element: when a conversation's rows
 * are rebuilt (switching away and back), every turn starts again at the 6rem
 * estimate. A restored scroll offset is then applied against a different layout
 * than the one it was read from, and rows above the reader growing back to
 * their real size moves the reader's place.
 *
 * This keeps the last laid-out block size of each row outside the element, so
 * a rebuilt row can reserve the size it actually had. The layout a saved offset
 * is restored into is then the layout it was read from: the same content sits at
 * the top of the viewport, and nothing above it changes size as it renders.
 */
export type RowSizes = ReadonlyMap<string, number>

export type RowSizeMemory = Readonly<{
  /** The row's last measured content-box block size in px, if it has one. */
  size: (id: string) => number | undefined
  /** Track an element's size under `id`; the returned function stops tracking it. */
  observe: (element: Element, id: string) => () => void
  /** A copy of the sizes measured so far, to hand to a later rebuild. */
  snapshot: () => RowSizes
  /** Replace the remembered sizes, e.g. with the snapshot of the incoming conversation. */
  adopt: (sizes: RowSizes | undefined) => void
  dispose: () => void
}>

export function createRowSizeMemory(initial?: RowSizes): RowSizeMemory {
  let sizes = new Map(initial)
  const ids = new WeakMap<Element, string>()
  const observer =
    typeof ResizeObserver === 'undefined'
      ? undefined
      : new ResizeObserver((entries) => {
          for (const entry of entries) {
            const id = ids.get(entry.target)
            const blockSize = entry.contentBoxSize?.[0]?.blockSize ?? entry.contentRect.height
            // A detached or undisplayed row reports zero; that is not its size.
            if (id !== undefined && blockSize > 0) sizes.set(id, blockSize)
          }
        })
  return {
    size: (id) => sizes.get(id),
    observe(element, id) {
      if (!observer) return () => {}
      ids.set(element, id)
      observer.observe(element)
      return () => {
        ids.delete(element)
        observer.unobserve(element)
      }
    },
    snapshot: () => new Map(sizes),
    adopt(next) {
      sizes = new Map(next)
    },
    dispose: () => observer?.disconnect(),
  }
}
