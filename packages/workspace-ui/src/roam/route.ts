// The part of the app's address that names a Roam view. The host's router owns the address; the
// views in here read it and ask for another one, so Back, Forward and links stay the router's.
import type { RoamAddress } from '@adea-ai/types/roam/views'
import { createContext, useContext, type Accessor } from 'solid-js'

import { readRoamAddress, withRoamAddress } from './views/address'

export type RoamRoute = Readonly<{
  /** The value of the address's `roam` parameter. */
  view: Accessor<string | undefined>
  /** `replace` when it is no step for Back to return from. */
  setView: (view: string | undefined, options: Readonly<{ replace: boolean }>) => void
}>

const RoamRouteContext = createContext<Accessor<RoamRoute | undefined>>(() => undefined)
export const RoamRouteProvider = RoamRouteContext
export const useRoamRoute = () => useContext(RoamRouteContext)

export const routeAddress = (route: RoamRoute | undefined): RoamAddress | undefined => {
  const view = route?.view()
  return view ? readRoamAddress(new URLSearchParams({ roam: view })) : undefined
}

export const setRouteAddress = (
  route: RoamRoute | undefined,
  address: RoamAddress | undefined,
  options: Readonly<{ replace: boolean }>
) =>
  route?.setView(
    new URLSearchParams(withRoamAddress('', address)).get('roam') ?? undefined,
    options
  )
