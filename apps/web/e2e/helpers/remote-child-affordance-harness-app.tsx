import { createSignal } from 'solid-js'
import { render } from 'solid-js/web'
import { Button } from '@adea-ai/ui/components/ui/button'
import {
  DirectSessionHandoffControls,
  deriveDirectSessionHandoff,
  deriveHandoffInputFromConversation,
} from '@adea-ai/dev-view/chat'
import type { ChatConversation } from '@adea-ai/dev-view/chat/model'
import type { AgentHqApiClient } from '@adea-ai/api-client'
import { remoteChildAvailable } from '../../src/lib/remote-child-availability'
const delegationId = 'dlg_01ARZ3NDEKTSV4RRFFQ69G5FAV'
const scope = { workspaceId: 'workspace', intentId: 'intent', dispatchId: 'dispatch', delegationId }
const owner = {
  delegationId,
  childExecutionId: 'exe_01ARZ3NDEKTSV4RRFFQ69G5FAV',
  childAttemptId: 'att_01ARZ3NDEKTSV4RRFFQ69G5FAV',
  runtimeConnectionId: 'rtc_01ARZ3NDEKTSV4RRFFQ69G5FAV',
  nativeSessionId: 'ses_01ARZ3NDEKTSV4RRFFQ69G5FAV',
  ownerInstanceId: '00000000-0000-4000-8000-000000000005',
  permission: 'none',
}
const target = {
  availability: 'available',
  delegationId,
  childExecutionId: owner.childExecutionId,
  childAttemptId: owner.childAttemptId,
  target: {
    runtimeConnectionId: owner.runtimeConnectionId,
    nativeSessionId: owner.nativeSessionId,
  },
}
const conversation = {
  runtimeSessionId: 'session',
  scope: { accountId: 'account', workspaceId: 'workspace', runtimeNodeId: 'node' },
  projectId: 'project',
  repoId: 'repo',
  worktreeId: 'worktree',
  title: 'Session',
  status: 'active',
  archived: false,
  projection: 'structured',
  generation: 1,
  version: 1,
  draft: '',
  draftBlocks: [],
  events: [],
  retention: { maxEvents: 100, complete: true },
} as ChatConversation
const view = deriveDirectSessionHandoff(
  deriveHandoffInputFromConversation({
    conversation,
    connected: true,
    childObservations: {
      availability: 'available',
      children: [
        {
          delegationId,
          role: 'reviewer',
          state: 'running',
          awaitingInput: false,
          stopRequested: false,
          updatedAt: '2026-10-28T00:00:00.000Z',
        },
      ],
      totalChildren: 1,
      complete: true,
    },
  })
)
const [openable, setOpenable] = createSignal<readonly string[]>([])
const [opened, setOpened] = createSignal('')
const check = async (supported: boolean) => {
  const response = {
    leadTurn: { availability: 'available', intentId: scope.intentId, dispatchId: scope.dispatchId },
    childTarget: target,
    ...(supported ? { childRemoteOwner: owner } : {}),
  }
  const reader = { getLeadTurnChildTarget: async () => response } as unknown as Pick<
    AgentHqApiClient,
    'getLeadTurnChildTarget'
  >
  setOpenable((await remoteChildAvailable(reader, scope)) ? [delegationId] : [])
}
render(
  () => (
    <>
      <Button onClick={() => void check(false)}>Old SDK</Button>
      <Button onClick={() => void check(true)}>Verified owner</Button>
      <DirectSessionHandoffControls
        view={view}
        onOpenChild={setOpened}
        openableChildIds={openable()}
      />
      <p data-testid="opened">{opened()}</p>
    </>
  ),
  document.getElementById('app')!
)
