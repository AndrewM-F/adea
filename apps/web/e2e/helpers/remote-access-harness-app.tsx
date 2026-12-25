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
import { AgentsPage } from '../../src/components/remote/agents-page'
import { ConnectionsPage } from '../../src/components/remote/connections/connections-page'
import { ConversationPage } from '../../src/components/remote/conversation-page'
import { MachinesPage } from '../../src/components/remote/machines-page'
import { NativeApp } from '../../src/components/remote/native/native-app'
import { RemoteShell } from '../../src/components/remote/remote-shell'
import { SettingsPage } from '../../src/components/remote/settings-page'
import { TasksPage } from '../../src/components/remote/tasks-page'
import { TeamPage } from '../../src/components/remote/team-page'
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
  }
}

const client = remoteClient()
const realEvents = client.leadTurnEvents.bind(client)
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
const routeTree = root.addChildren([
  createRoute({ getParentRoute: () => root, path: '/home', component: HomePage }),
  createRoute({ getParentRoute: () => root, path: '/approvals', component: ApprovalsPage }),
  createRoute({ getParentRoute: () => root, path: '/agents', component: AgentsPage }),
  conversation,
  createRoute({ getParentRoute: () => root, path: '/settings/team', component: TeamPage }),
  createRoute({ getParentRoute: () => root, path: '/machines', component: MachinesPage }),
  createRoute({ getParentRoute: () => root, path: '/settings', component: SettingsPage }),
  createRoute({ getParentRoute: () => root, path: '/tasks', component: TasksPage }),
  createRoute({ getParentRoute: () => root, path: '/connections', component: ConnectionsPage }),
])
const start = new URLSearchParams(window.location.search).get('page') ?? '/home'
const router = createRouter({
  routeTree,
  history: createMemoryHistory({ initialEntries: [start] }),
})
render(() => <RouterProvider router={router} />, document.getElementById('harness-root')!)
