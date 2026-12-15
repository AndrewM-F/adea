import { createFileRoute } from '@tanstack/solid-router'
import {
  desktopCorsPreflight,
  desktopExchangeResponseEffect,
  runDesktopAuthEffectRequest,
  runDesktopAuthRequest,
} from '../../../../../server/desktop-auth'
function post(request: Request) {
  return runDesktopAuthEffectRequest(request, (ports) =>
    desktopExchangeResponseEffect(request, ports)
  )
}

function options(request: Request) {
  return runDesktopAuthRequest(request, ({ environment }) =>
    desktopCorsPreflight(request, environment)
  )
}
export const Route = createFileRoute('/api/auth/desktop/exchange')({
  server: {
    handlers: {
      POST: ({ request }) => post(request),
      OPTIONS: ({ request }) => options(request),
    },
  },
})
