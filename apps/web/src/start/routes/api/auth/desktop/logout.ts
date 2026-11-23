import { createFileRoute } from '@tanstack/solid-router'
import {
  desktopCorsPreflight,
  desktopSessionResponse,
  runDesktopAuthRequest,
} from '../../../../../server/desktop-auth'
function post(request: Request) {
  return runDesktopAuthRequest(request, (ports) => desktopSessionResponse(request, 'logout', ports))
}

function options(request: Request) {
  return runDesktopAuthRequest(request, ({ environment }) =>
    desktopCorsPreflight(request, environment)
  )
}
export const Route = createFileRoute('/api/auth/desktop/logout')({
  server: {
    handlers: {
      POST: ({ request }) => post(request),
      OPTIONS: ({ request }) => options(request),
    },
  },
})
