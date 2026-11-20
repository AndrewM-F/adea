import { createContext, useContext, type Accessor } from 'solid-js'

/**
 * Whether the view around a component is the one on screen. A host that keeps a
 * visited view mounted while another is showing (so switching back is instant)
 * provides `false` while it is hidden: window shortcuts, global panel requests,
 * deep links and read marks then belong to the view the user is looking at.
 * Without a provider every view is active, as before.
 */
const ViewActiveContext = createContext<Accessor<boolean>>(() => true)

// A Solid 2 context is its own provider: `<ViewActiveProvider value={...}>`.
export const ViewActiveProvider = ViewActiveContext

export function useViewActive(): Accessor<boolean> {
  return useContext(ViewActiveContext)
}
