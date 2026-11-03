import '../../src/start/globals.css'
import { AgentHqApiClient } from '@adea-ai/api-client'
import { AgentHqQueryProvider } from '@adea-ai/data/provider'
import type { WorkspacePlatformServices } from '@adea-ai/workspace-ui/platform'
import {
  createMemoryHistory,
  createRoute,
  createRootRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from '@tanstack/solid-router'
import { render } from 'solid-js/web'

import { WorkspaceNavigation } from '../../src/components/workspace-navigation'
import type { WorkspaceShellProps } from '../../src/components/workspace-shell'
import { createDesktopLocalAgentPort } from '../../src/lib/desktop-local-agent'

// The Agent view of an unsigned desktop, as the app mounts it: the production host
// (WorkspaceNavigation, with its top bar, Settings and Threads) over a real API client in local
// mode. The only stand-ins are the shell (the bridge below forwards `local_agent_*` to the Bun
// sidecar that runs the shell's own local agent on a real Pi host) and the signed-out Adea
// workspace list the spec answers on the network. Nothing is scripted in the page; the spec starts
// the sidecar and exposes `window.agentViewLocalBridge`.

declare global {
  interface Window {
    agentViewLocalBridge(command: string, args: unknown): Promise<unknown>
    agentViewLocalWorkspaceId: string
  }
}

window.__adeaDesktop = {
  invoke: async (command, args) =>
    command.startsWith('local_agent_') ? window.agentViewLocalBridge(command, args ?? {}) : null,
  listen: async () => () => undefined,
}

const workspaceId = window.agentViewLocalWorkspaceId
const workspace = {
  id: workspaceId,
  name: 'Home',
  scene: 'home' as const,
  accent: null,
  logo: { kind: 'monogram' as const },
  sortOrder: 0,
  version: 1,
  updatedAt: new Date(0).toISOString(),
}

const client = new AgentHqApiClient()
client.useLocalAgent(workspaceId, createDesktopLocalAgentPort())

const rootRoute = createRootRoute({ component: () => <Outlet /> })
const appRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/',
  component: () => (
    <AgentHqQueryProvider>
      <WorkspaceNavigation
        account={{
          authenticated: false,
          busy: false,
          label: 'Not signed in',
          onSignIn: () => undefined,
          onSignOut: () => undefined,
        }}
        client={client}
        platform="desktop"
        services={
          { client, app: { name: 'Adea', platform: 'desktop' } } as WorkspacePlatformServices
        }
        virtual={false}
        virtualProps={{} as WorkspaceShellProps}
        activeWorkspace={workspace}
        workspaces={[workspace]}
      />
    </AgentHqQueryProvider>
  ),
})
const router = createRouter({
  routeTree: rootRoute.addChildren([appRoute]),
  history: createMemoryHistory({ initialEntries: ['/?view=agent&scene=home'] }),
})

const root = document.querySelector('#harness-root')
if (!root) throw new Error('Agent view harness root missing')
render(() => <RouterProvider router={router} />, root)
