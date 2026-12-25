import './harness.css'
import { ApiClientError } from '@adea-ai/api-client'
import { ThemeProvider } from '@adea-ai/app-framework/appearance-host'
import { AgentHqQueryProvider } from '@adea-ai/data/provider'
import type { DevRuntimeService } from '@adea-ai/dev-view/platform'
import { createSharedDevUtilityOwner } from '@adea-ai/dev-view/utility-owner'
import { workspaceStore } from '@adea-ai/state'
import type { WorkspacePlatformServices } from '@adea-ai/workspace-ui/platform'
import {
  createMemoryHistory,
  createRoute,
  createRootRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from '@tanstack/solid-router'
import { createRoot } from 'solid-js'
import { render } from '@solidjs/web'

import { WorkspaceNavigation } from '../../src/components/workspace-navigation'
import type { WorkspaceShellProps } from '@adea-ai/apps/services'

const calls: Array<{ command: string; sessionId: string | null }> = []
const runtimeCalls: string[] = []
const devCommands: Array<{
  operation: string
  scope: unknown
  body: Record<string, unknown>
  resource?: unknown
}> = []
// A test may set `window.__harnessNoDesktop` before importing this module to
// boot as a plain web host: no desktop bridge, so `isDesktopRuntime()` reads
// false and desktop-only host hooks stay undefined.
if (!(window as unknown as { __harnessNoDesktop?: boolean }).__harnessNoDesktop) {
  window.__adeaDesktop = {
    invoke: async (command, args) => {
      calls.push({
        command,
        sessionId: typeof args?.focusedSessionId === 'string' ? args.focusedSessionId : null,
      })
      // The native picker answers with the fixture checkout so a threaded
      // pick visibly fills the add surface's path input.
      if (command === 'desktop_folder_pick') return { paths: ['/srv/checkout'] }
      return null
    },
    listen: async () => () => undefined,
  }
}

const scope = {
  accountId: '00000000-0000-4000-8000-000000000001',
  workspaceId: '00000000-0000-4000-8000-000000000002',
  runtimeNodeId: '00000000-0000-4000-8000-000000000003',
}
const workspace = {
  id: scope.workspaceId,
  name: 'Contextual sidebar workspace',
  scene: 'home' as const,
  accent: null,
  logo: { kind: 'monogram' as const },
  sortOrder: 0,
  version: 1,
  updatedAt: new Date(0).toISOString(),
}
// The geometry profile starts with the same active workspace and scene fact
// that the real host supplies after its asynchronous bootstrap.
const scmGeometry =
  (window as unknown as { workspaceNavigationScmGeometry?: boolean })
    .workspaceNavigationScmGeometry === true
// Real desktop Chat loads this shared frame stylesheet; this fallback entry does not.
if (scmGeometry) await import('@adea-ai/app-ui/dev-view.css')
// A test may set `window.workspaceNavigationDeviceLocal` to mount the desktop's signed-out
// device-local Home: the host's bootstrap is seeded, and the hosted bootstrap route refuses the
// guest the way the cloud did in the live run (adea #270).
const deviceLocal =
  (window as unknown as { workspaceNavigationDeviceLocal?: boolean })
    .workspaceNavigationDeviceLocal === true
// A test may set `window.workspaceNavigationHosted` to mount a hosted workspace that can be saved.
// The host keeps the copy it started with, as the desktop entry does; the list has the saved one.
const hosted =
  (window as unknown as { workspaceNavigationHosted?: boolean }).workspaceNavigationHosted === true
let savedWorkspace: Record<string, unknown> = workspace
const hasActiveWorkspace = scmGeometry || deviceLocal || hosted
let hostedBootstrapRequests = 0
let archivedSessionAvailable = true
let delayNextArchiveList = false
let waitingForArchiveList = false
let resolveArchiveList: (() => void) | undefined
const runtime = {
  state: () => ({ status: 'ready' as const }),
  preferenceScope: () => scope,
  capabilitySnapshot: async () => ({
    scope,
    granted: [],
    unavailable: [],
    channelGeneration: 0,
    observedAt: new Date().toISOString(),
  }),
  execute: async (command: Parameters<DevRuntimeService['execute']>[0]) => {
    runtimeCalls.push(command.operation)
    devCommands.push({
      operation: command.operation,
      scope: command.scope,
      body: command.body,
      ...(command.resource ? { resource: command.resource } : {}),
    })
    let staleChatArchivePage = false
    if (
      command.operation === 'dev.session.list' &&
      command.body.archived === true &&
      delayNextArchiveList
    ) {
      delayNextArchiveList = false
      staleChatArchivePage = true
      waitingForArchiveList = true
      await new Promise<void>((resolve) => {
        resolveArchiveList = () => {
          waitingForArchiveList = false
          resolveArchiveList = undefined
          resolve()
        }
      })
    }
    const session = {
      id: 'archived-e2e-session',
      scope,
      projectId: 'archived-e2e-project',
      repoId: 'archived-e2e-repo',
      worktreeId: 'archived-e2e-worktree',
      displayName: 'Archived cross-view session',
      archived: true,
      projection: 'structured',
      generation: 7,
      version: 1,
    }
    let value: unknown = {}
    if (
      scmGeometry &&
      (command.operation === 'dev.project.list' || command.operation === 'dev.repo.list')
    ) {
      value = { items: [], observedAt: new Date().toISOString() }
    } else if (command.operation === 'dev.session.list') {
      const listedSession = staleChatArchivePage
        ? {
            ...session,
            id: 'stale-chat-archive-session',
            displayName: 'Stale Chat archive result',
          }
        : session
      value = { items: archivedSessionAvailable ? [listedSession] : [] }
    } else if (command.operation === 'dev.session.get') {
      value = session
    } else if (command.operation === 'dev.session.unarchive') {
      archivedSessionAvailable = false
      value = {
        id: 'archive-e2e-record',
        scope,
        runtimeSessionId: 'archived-e2e-session',
        worktreeId: 'archived-e2e-worktree',
        state: 'restored',
        archivedAt: new Date(0).toISOString(),
        archivedBy: 'e2e',
        generation: 7,
        restoredAt: new Date(0).toISOString(),
      }
    } else if (command.operation === 'dev.device.list') {
      value = {
        items: [
          {
            id: 'scope-device',
            kind: 'ios_simulator',
            name: 'Scope-only simulator',
            platform: 'ios',
            state: 'available',
            generation: 1,
            observedAt: new Date().toISOString(),
          },
        ],
      }
    } else if (command.operation === 'dev.worktree.list') {
      // The source control pane resolves its worktree context here; the
      // fixture worktree carries the repository id its remote section reads.
      value = {
        items: [
          {
            id: 'fixture-adea-example',
            repoId: 'fixture-repo-adea',
            headRef: 'feature/example',
            lifecycle: 'ready',
            generation: 1,
            rootIdentity: { mtimeNs: '0', size: '0' },
          },
        ],
        observedAt: new Date().toISOString(),
      }
    } else if (command.operation === 'dev.git.status') {
      value = {
        worktreeId: String(command.body.worktreeId),
        headRef: 'feature/example',
        indexSha: '0'.repeat(40),
        entries: [],
        observedAt: new Date().toISOString(),
      }
    } else if (command.operation === 'dev.github.account') {
      value = {
        provider: 'github',
        host: 'github.com',
        login: 'octocat',
        observedAt: new Date().toISOString(),
      }
    } else if (command.operation === 'dev.github.repository') {
      value = {
        repoId: command.body.repoId,
        provider: 'github',
        host: 'github.com',
        owner: 'example',
        name: 'repository',
        fullName: 'example/repository',
        defaultBranch: 'main',
        url: 'https://github.com/example/repository',
        visibility: 'private',
        fork: false,
        freshness: 'fresh',
        observedAt: new Date().toISOString(),
        defaultBranchHead: { sha: 'a'.repeat(40), checks: 'success' },
      }
    } else if (command.operation === 'dev.github.pullRequests') {
      value = {
        items: [
          {
            id: 'gh:example/repository#7',
            repoId: command.body.repoId,
            number: 7,
            title: 'Dev View foundation',
            url: 'https://github.com/example/repository/pull/7',
            state: 'open',
            draft: false,
            author: { login: 'juno', kind: 'bot' },
            headRef: 'feature/example',
            headSha: 'b'.repeat(40),
            baseRef: 'main',
            crossRepository: false,
            additions: 12,
            deletions: 4,
            changedFiles: 2,
            commitCount: 1,
            labels: [],
            assignees: [],
            requestedReviewers: [],
            reviews: [],
            mergeable: 'mergeable',
            mergeState: 'clean',
            checks: { state: 'success', passing: 2, failing: 0, running: 0, skipped: 0, total: 2 },
            mergeMethods: ['merge', 'squash'],
            autoMergeAllowed: false,
            viewerCanUpdateBranch: true,
            linkedIssues: [],
            createdAt: new Date(Date.now() - 3_600_000).toISOString(),
            updatedAt: new Date(Date.now() - 600_000).toISOString(),
            observedAt: new Date().toISOString(),
          },
        ],
        observedAt: new Date().toISOString(),
      }
    } else if (command.operation === 'dev.github.checks') {
      value = {
        items: [
          {
            id: '201',
            name: 'unit-tests',
            status: 'completed',
            conclusion: 'success',
            title: 'All green',
            startedAt: new Date(Date.now() - 900_000).toISOString(),
            completedAt: new Date(Date.now() - 800_000).toISOString(),
          },
          {
            id: '202',
            name: 'typecheck',
            status: 'completed',
            conclusion: 'failure',
            title: '1 error',
            startedAt: new Date(Date.now() - 900_000).toISOString(),
            completedAt: new Date(Date.now() - 790_000).toISOString(),
          },
        ],
        observedAt: new Date().toISOString(),
      }
    } else if (command.operation === 'dev.project.bookmarks') {
      // The project picker loads authorized roots as a paged item list.
      value = { items: [] }
    } else if (command.operation === 'dev.project.browse') {
      // The picker's folder typeahead: one fixture folder under every path.
      const parentPath = String(command.body.partialPath).replace(/^~/, '/srv').replace(/\/$/, '')
      value = { parentPath, entries: [{ name: 'checkout', fullPath: `${parentPath}/checkout` }] }
    } else if (command.operation === 'dev.project.authorizeRoot') {
      const absolutePath = String(command.body.absolutePath)
      value = {
        id: `bookmark:${absolutePath}`,
        label: absolutePath.split('/').at(-1),
        kind: 'repository',
        canonicalRoot: absolutePath,
        state: 'active',
      }
    } else if (command.operation === 'dev.project.import') {
      value = { id: command.body.projectId }
    } else if (command.operation === 'dev.device.capabilities') {
      value = {
        items: [
          { platform: 'ios', state: 'available', observedAt: new Date().toISOString() },
          { platform: 'android', state: 'unavailable', observedAt: new Date().toISOString() },
        ],
        observedAt: new Date().toISOString(),
      }
    }
    return {
      schemaVersion: 1 as const,
      operation: command.operation,
      requestId: command.requestId,
      ok: true as const,
      value,
    } as never
  },
} satisfies Partial<DevRuntimeService> as DevRuntimeService
let disposeUtilityOwner: () => void = () => undefined
const utilityOwner = createRoot((dispose) => {
  disposeUtilityOwner = dispose
  return createSharedDevUtilityOwner(runtime)
})

const hostedBootstrap = () => ({
  activeWorkspace: workspace,
  principal: { displayName: 'E2E', temporary: true, userId: 'e2e-user' },
  sessionRotated: false,
  workspaces: [workspace],
})

const client = {
  // The machine connection asks whether this device serves the Agent view itself (adea 8d1958f);
  // the harness has no local agent, so it keeps the hosted path.
  hasLocalAgent: () => false,
  // Nor does it link agents that live with a provider, so the shell starts no external-agent
  // carrier (adea !1781).
  canLinkExternalAgents: () => false,
  canImportAgentSetup: () => false,
  localAgentPort: () => undefined,
  onLocalAgentChange: () => () => undefined,
  messagingConnections: () => undefined,
  eventStreamHeaders: () => ({}),
  workspaceEventStreamUrl: () => undefined,
  bootstrapWorkspace: async () => {
    hostedBootstrapRequests += 1
    if (deviceLocal) throw new ApiClientError('Workspace unavailable', 403, 'workspace_unavailable')
    return hostedBootstrap()
  },
  ...(hosted
    ? {
        listWorkspaces: async () => [savedWorkspace],
        updateWorkspace: async (
          _workspaceId: string,
          { expectedVersion, ...update }: Readonly<{ expectedVersion: number }>
        ) => {
          savedWorkspace = { ...savedWorkspace, ...update, version: expectedVersion + 1 }
          return { workspace: savedWorkspace }
        },
      }
    : {}),
  getWorkspace: async () => ({ workspace, agents: [], tasks: [] }),
  // The Dev sidebar's New project flow names the cloud project first; the
  // production host resolves that through the mutation's client call.
  createProject: async (
    workspaceId: string,
    input: Readonly<{ id: string; name: string; iconKey?: string; sourceKind?: string }>
  ) => {
    // A test may set `window.harnessCreateProjectFails` to model an unreachable workspace service.
    if ((window as unknown as { harnessCreateProjectFails?: boolean }).harnessCreateProjectFails)
      throw new Error('workspace service unreachable')
    return {
      project: {
        id: input.id,
        workspaceId,
        name: input.name,
        iconKey: input.iconKey ?? 'folder',
        sourceKind: input.sourceKind ?? 'none',
        lifecycleState: 'active',
        sortOrder: 0,
        createdAt: new Date(0).toISOString(),
        updatedAt: new Date(0).toISOString(),
      },
    }
  },
  listProjects: async () => [],
  listChannels: async () => [],
  listAgents: async () => [],
  listAgentModelProfiles: async () => [],
  listTasks: async () => [],
  listArtifacts: async () => [],
  listArtifactsPage: async () => ({ artifacts: [] }),
  getReadState: async () => ({ readState: [] }),
}

const rootRoute = createRootRoute({ component: () => <Outlet /> })
const appRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/',
  component: () => {
    return (
      <AgentHqQueryProvider>
        <WorkspaceNavigation
          account={{
            authenticated: false,
            busy: false,
            label: 'Not signed in',
            onSignIn: () => undefined,
            onSignOut: () => undefined,
          }}
          client={client as never}
          platform={
            scmGeometry &&
            (window as unknown as { workspaceNavigationScmPlatform?: string })
              .workspaceNavigationScmPlatform === 'web'
              ? 'web'
              : 'desktop'
          }
          services={{ devRuntime: runtime } as WorkspacePlatformServices}
          virtual={false}
          virtualProps={{} as WorkspaceShellProps}
          utilityOwner={utilityOwner}
          activeWorkspace={hasActiveWorkspace ? workspace : undefined}
          workspaces={hasActiveWorkspace ? [workspace] : []}
          {...(deviceLocal
            ? {
                deviceLocal: true,
                accountPrincipalId: () => null,
                initialBootstrap: () => ({
                  activeWorkspace: workspace,
                  principal: { temporary: true },
                  sessionRotated: false,
                  workspaces: [workspace],
                }),
              }
            : {})}
        />
      </AgentHqQueryProvider>
    )
  },
})
const routeTree = rootRoute.addChildren([appRoute])
// A test may set `window.__harnessInitialEntry` before importing this module:
// the default fixture entry keeps the presentation lanes on their fixture
// selection, while a bare `/?view=dev` boots the production path (no fixture
// projects, nothing seeded in the store) for host-wiring assertions.
const initialEntry =
  (window as unknown as { __harnessInitialEntry?: string }).__harnessInitialEntry ??
  (scmGeometry
    ? '/?view=agent&scene=home'
    : '/?view=dev&devProject=fixture-adea&devSession=fixture-shell&devE2e=preserved')
const router = createRouter({
  routeTree,
  history: createMemoryHistory({ initialEntries: [initialEntry] }),
})

if (initialEntry.includes('devE2e=preserved')) {
  workspaceStore.getState().setSelectedDevProjectId('fixture-adea')
  workspaceStore.getState().setSelectedRuntimeSessionId('fixture-shell')
}

const root = document.getElementById('harness-root')
if (!root) throw new Error('workspace navigation harness root missing')
render(
  () =>
    hosted ? (
      <ThemeProvider>
        <RouterProvider router={router} />
      </ThemeProvider>
    ) : (
      <RouterProvider router={router} />
    ),
  root
)
window.addEventListener('pagehide', () => {
  utilityOwner.dispose()
  disposeUtilityOwner()
})

window.workspaceNavigationPresentationHarness = {
  report: () => {
    const context = utilityOwner.context()
    return {
      calls: [...calls],
      hostedBootstrapRequests,
      runtimeCalls: [...runtimeCalls],
      devCommands: [...devCommands],
      pendingArchiveList: waitingForArchiveList,
      utility: {
        view: context.view,
        scope: context.scope,
        projectId: context.projectId,
        runtimeSessionId: context.runtimeSessionId,
        sessionGeneration: context.sessionGeneration,
        revision: context.revision,
      },
    }
  },
  delayNextArchiveList: () => {
    delayNextArchiveList = true
  },
  releaseArchiveList: () => resolveArchiveList?.(),
  showAgent: () =>
    router.navigate({
      search: { view: 'agent', ...(scmGeometry || deviceLocal ? { scene: 'home' } : {}) } as never,
      replace: true,
    }),
  showVirtual: () => {
    archivedSessionAvailable = true
    return router.navigate({ search: { view: 'virtual' } as never, replace: true })
  },
  showSourceControl: () =>
    router.navigate({ search: { view: 'agent', app: 'source-control' } as never, replace: true }),
}

declare global {
  interface Window {
    workspaceNavigationPresentationHarness: {
      report(): {
        calls: Array<{ command: string; sessionId: string | null }>
        hostedBootstrapRequests: number
        runtimeCalls: string[]
        devCommands: Array<{
          operation: string
          scope: unknown
          body: Record<string, unknown>
          resource?: unknown
        }>
        pendingArchiveList: boolean
        utility: {
          view: string
          scope?: { accountId: string; workspaceId: string; runtimeNodeId: string }
          projectId?: string
          runtimeSessionId?: string
          sessionGeneration?: number
          revision: number
        }
      }
      delayNextArchiveList(): void
      releaseArchiveList(): void
      showAgent(): Promise<void>
      showVirtual(): Promise<void>
      showSourceControl(): Promise<void>
    }
  }
}
