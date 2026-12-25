// What Agent view keeps running while Roam is on and draws nothing for: the person's shortcuts
// stay the same on their computers, and an address that names a view opens it.
import type { RoamCommandOps } from '@adea-ai/types/roam/commands'
import type { RoamConnection } from '@adea-ai/types/roam/core'
import { createEffect, createMemo, untrack } from 'solid-js'

import { createShortcutSync } from './commands/shortcut-sync'
import { createRoamPerson } from './person'
import { routeAddress, setRouteAddress, type RoamRoute } from './route'
import type { RoamHost, RoamOpened } from './session-host'
import { ROAM_VIEWS_ID } from './views/session-views-id'

export function RoamShellLink(props: {
  host: RoamHost
  route: RoamRoute | undefined
  /** Makes room for the session in Agent view and opens it. */
  onOpen: (opened: RoamOpened) => void
}) {
  const { roam, opened, open } = untrack(() => props.host)
  const { person } = createRoamPerson(roam)
  createShortcutSync(() => {
    const connection = roam()
    const id = person()
    return connection && id
      ? { connection: connection as unknown as RoamConnection<RoamCommandOps>, person: id }
      : undefined
  })
  const linked = createMemo(() => routeAddress(props.route)?.workspace)
  createEffect(linked, (session) => {
    const now = untrack(opened)
    const shown = now?.kind === 'session' ? now : undefined
    if (!session) {
      // The next link to the same session opens its views again.
      if (shown?.side === ROAM_VIEWS_ID) open({ ...shown, side: undefined })
    } else if (shown?.session === session) open({ ...shown, side: ROAM_VIEWS_ID })
    else props.onOpen({ kind: 'session', session, side: ROAM_VIEWS_ID })
  })
  // The views clear the address when they close, but a session that is gone never showed them: a
  // reload would go back to it.
  const current = createMemo(() => {
    const now = opened()
    return now?.kind === 'session' ? now.session : undefined
  })
  createEffect(current, (session, before) => {
    if (before && session !== before && before === untrack(linked))
      setRouteAddress(props.route, undefined, { replace: true })
  })
  return null
}
