import { hydrate } from '@solidjs/web'
import { StartClient, hydrateStart } from '@tanstack/solid-start/client'
import { startupMark } from '../lib/startup-marks'
// First, so a Shift held while ADEA opens is seen (safe mode for this start).
import '../lib/startup-shift'

startupMark('client-start')

// Rehydrate the router's server state, then hydrate the document Solid rendered
// on the server. Both steps are required: hydrateStart only restores router
// data, it does not mount the app.
void hydrateStart().then((router) => {
  hydrate(() => <StartClient router={router} />, document)
})
