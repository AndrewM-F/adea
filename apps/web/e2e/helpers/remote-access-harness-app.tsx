import './harness.css'
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from '@tanstack/solid-router'
import type { RuntimeEvent } from '@adea-ai/types/dev-runtime'
import { render } from '@solidjs/web'

import { ApprovalsPage } from '../../src/components/remote/approvals-page'
import { NewConversationPage } from '../../src/components/remote/agents/new-conversation-page'
import { AgentsPage } from '../../src/components/remote/agents-page'
import { ConnectionsPage } from '../../src/components/remote/connections/connections-page'
import { ConversationPage } from '../../src/components/remote/conversation-page'
import { LinkedAgentsPage } from '../../src/components/remote/connections/agents-page'
import { PluginsPage } from '../../src/components/remote/connections/plugins-page'
import { ProvidersPage } from '../../src/components/remote/connections/providers-page'
import { DevPage } from '../../src/components/remote/dev-page'
import { DevSessionPage } from '../../src/components/remote/dev-session-page'
import { MachinePage } from '../../src/components/remote/machines/machine-page'
import { NewSessionPage } from '../../src/components/remote/machines/new-session-page'
import { PairPage } from '../../src/components/remote/machines/pair-page'
import { AccessibilityPage } from '../../src/components/remote/settings/accessibility-page'
import { DataPage } from '../../src/components/remote/settings/data-page'
import { DiagnosticsPage } from '../../src/components/remote/settings/diagnostics-page'
import { NotificationsPage } from '../../src/components/remote/settings/notifications-page'
import { SecurityPage } from '../../src/components/remote/settings/security-page'
import {
  AppearanceSettingsPage,
  VoiceSettingsPage,
} from '../../src/components/remote/settings/subpages'
import { pluginView } from '../../src/lib/remote-connections'
import { MachinesPage } from '../../src/components/remote/machines-page'
import { NativeApp } from '../../src/components/remote/native/native-app'
import { RemoteShell } from '../../src/components/remote/remote-shell'
import { SettingsPage } from '../../src/components/remote/settings-page'
import { TasksPage } from '../../src/components/remote/tasks/tasks-page'
import { TeamPage } from '../../src/components/remote/team-page'
import { UsagePage } from '../../src/components/remote/home/usage-page'
import { HomePage } from '../../src/components/remote/home-page'
import { remoteClient } from '../../src/lib/remote-client'

/**
 * The remote access pages under their frame, at the path in `?page=`, with the real API client.
 * The spec mocks Adea's routes. The machine itself is simulated here, behind the same client
 * methods the relay lead client answers through once a workspace is connected: `window.remoteMachine`
 * holds each turn's events and how the machine answers a decision.
 */
type SimulatedMachine = {
  /** Events per dispatch id, as the machine would return them for the turn. */
  events: Record<string, RuntimeEvent[]>
  /** A refusal code the machine answers the next decision with, once. */
  refuseNext?: string
  /** Every decision the page sent, in order. */
  decisions: Array<{ dispatchId: string; approvalId: string; decision: string }>
}

declare global {
  interface Window {
    remoteMachine?: SimulatedMachine
    /** Moves the harness to another page without loading it again. */
    remoteOpen?: (href: string) => void
  }
}

const client = remoteClient()
const realEvents = client.leadTurnEvents.bind(client)
const realStatus = client.getLeadTurnStatus.bind(client)
const realChildren = client.getLeadTurnChildren.bind(client)
const realAnswer = client.answerLeadApproval.bind(client)
client.leadTurnEvents = (workspaceId, turn) => {
  const machine = window.remoteMachine
  // Only a connected workspace reads events; the real method says whether it is.
  if (!machine || !realEvents(workspaceId, turn)) return realEvents(workspaceId, turn)
  return {
    // The turn's whole log in one complete page; the page reads a turn once per load.
    events: async (afterSeq) => {
      const events = machine.events[turn.dispatchId] ?? []
      return { events, nextSeq: afterSeq + events.length, complete: true }
    },
  }
}
// The simulated machine's turns wait on the person for as long as it holds events for them.
client.getLeadTurnStatus = async (workspaceId, intentId) =>
  window.remoteMachine && Object.keys(window.remoteMachine.events).length > 0
    ? ({ leadTurn: { intentId, state: 'awaiting_input' } } as unknown as Awaited<
        ReturnType<typeof realStatus>
      >)
    : realStatus(workspaceId, intentId)
// They left no jobs running.
client.getLeadTurnChildren = async (...asked) =>
  window.remoteMachine
    ? ({ children: [] } as unknown as Awaited<ReturnType<typeof realChildren>>)
    : realChildren(...asked)
client.answerLeadApproval = async (workspaceId, request) => {
  const machine = window.remoteMachine
  if (!machine) return realAnswer(workspaceId, request)
  machine.decisions.push({
    dispatchId: request.dispatchId,
    approvalId: request.approvalId,
    decision: request.decision,
  })
  if (machine.refuseNext) {
    const code = machine.refuseNext
    machine.refuseNext = undefined
    throw Object.assign(new Error(code), { code })
  }
  // A decided approval is settled on the machine, so the next read leaves it out.
  machine.events[request.dispatchId] = [
    ...(machine.events[request.dispatchId] ?? []),
    {
      kind: 'approval.resolved',
      payload: { requestId: request.approvalId },
    } as unknown as RuntimeEvent,
  ]
  return { state: 'accepted' } as unknown as Awaited<ReturnType<typeof realAnswer>>
}

const root = createRootRoute({
  component: () => (
    <NativeApp>
      <RemoteShell>
        <Outlet />
      </RemoteShell>
    </NativeApp>
  ),
})
const conversation = createRoute({
  getParentRoute: () => root,
  path: '/agents/$workspaceId/$channelId',
  component: () => {
    const params = conversation.useParams()
    return <ConversationPage workspaceId={params().workspaceId} channelId={params().channelId} />
  },
})
// One page over both addresses, as in the app's routes.
const tasks = createRoute({ getParentRoute: () => root, path: '/tasks', component: TasksPage })
tasks.addChildren([
  createRoute({ getParentRoute: () => tasks, path: '/' }),
  createRoute({ getParentRoute: () => tasks, path: '/$workspaceId/$taskId' }),
])
const newConversation = createRoute({
  getParentRoute: () => root,
  path: '/agents/new',
  component: () => {
    const search = newConversation.useSearch() as () => { workspace?: string; agent?: string }
    return <NewConversationPage workspaceId={search().workspace} agentId={search().agent} />
  },
})
const machine = createRoute({
  getParentRoute: () => root,
  path: '/machines/$workspaceId/$deviceId',
  component: () => {
    const params = machine.useParams()
    return <MachinePage workspaceId={params().workspaceId} deviceId={params().deviceId} />
  },
})
const session = createRoute({
  getParentRoute: () => root,
  path: '/machines/$workspaceId/$deviceId/$sessionId',
  component: () => {
    const params = session.useParams()
    return (
      <DevSessionPage
        workspaceId={params().workspaceId}
        deviceId={params().deviceId}
        sessionId={params().sessionId}
      />
    )
  },
})
type Search = { workspace?: string; machine?: string; view?: string }
const pair = createRoute({
  getParentRoute: () => root,
  path: '/machines/pair',
  validateSearch: (search: Record<string, unknown>) => search as Search,
  component: () => <PairPage workspaceId={pair.useSearch()().workspace} />,
})
const newSession = createRoute({
  getParentRoute: () => root,
  path: '/machines/new',
  validateSearch: (search: Record<string, unknown>) => search as Search,
  component: () => {
    const search = newSession.useSearch()
    return <NewSessionPage workspaceId={search().workspace} machineId={search().machine} />
  },
})
const plugins = createRoute({
  getParentRoute: () => root,
  path: '/connections/plugins',
  validateSearch: (search: Record<string, unknown>) => search as Search,
  component: () => <PluginsPage view={pluginView(plugins.useSearch()().view)} />,
})
const routeTree = root.addChildren([
  machine,
  session,
  pair,
  newSession,
  plugins,
  createRoute({ getParentRoute: () => root, path: '/dev', component: DevPage }),
  createRoute({
    getParentRoute: () => root,
    path: '/connections/agents',
    component: LinkedAgentsPage,
  }),
  createRoute({
    getParentRoute: () => root,
    path: '/connections/providers',
    component: ProvidersPage,
  }),
  createRoute({
    getParentRoute: () => root,
    path: '/settings/appearance',
    component: AppearanceSettingsPage,
  }),
  createRoute({
    getParentRoute: () => root,
    path: '/settings/notifications',
    component: NotificationsPage,
  }),
  createRoute({
    getParentRoute: () => root,
    path: '/settings/voice',
    component: VoiceSettingsPage,
  }),
  createRoute({ getParentRoute: () => root, path: '/settings/data', component: DataPage }),
  createRoute({ getParentRoute: () => root, path: '/settings/security', component: SecurityPage }),
  createRoute({
    getParentRoute: () => root,
    path: '/settings/accessibility',
    component: AccessibilityPage,
  }),
  createRoute({
    getParentRoute: () => root,
    path: '/settings/diagnostics',
    component: DiagnosticsPage,
  }),
  createRoute({ getParentRoute: () => root, path: '/home', component: HomePage }),
  createRoute({ getParentRoute: () => root, path: '/approvals', component: ApprovalsPage }),
  createRoute({ getParentRoute: () => root, path: '/agents', component: AgentsPage }),
  newConversation,
  conversation,
  createRoute({ getParentRoute: () => root, path: '/home/usage', component: UsagePage }),
  createRoute({ getParentRoute: () => root, path: '/settings/team', component: TeamPage }),
  createRoute({ getParentRoute: () => root, path: '/machines', component: MachinesPage }),
  createRoute({ getParentRoute: () => root, path: '/settings', component: SettingsPage }),
  tasks,
  createRoute({ getParentRoute: () => root, path: '/connections', component: ConnectionsPage }),
])
const start = new URLSearchParams(window.location.search).get('page') ?? '/home'
const router = createRouter({
  routeTree,
  history: createMemoryHistory({ initialEntries: [start] }),
})
window.remoteOpen = (href) => router.history.push(href)
render(() => <RouterProvider router={router} />, document.getElementById('harness-root')!)
