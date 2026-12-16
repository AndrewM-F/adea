import './harness.css'
import { createMemo, createSignal } from 'solid-js'
import { Toaster } from '@adea-ai/ui/components/ui/toast'
import { render } from '@solidjs/web'
import {
  DirectSessionHandoffControls,
  deriveDirectSessionHandoff,
  deriveHandoffInputFromConversation,
  type HandoffChildObservations,
} from '@adea-ai/dev-view/chat'
import type { ChatConversation } from '@adea-ai/dev-view/chat/model'

/**
 * Cancel job on a lead's child from the Dev view session (#1177). The real handoff controls render
 * the children read with the child cancel wired, as DevSessionChat wires it to the lead-turn child
 * cancel command. The command is an in-page fake that records each call and answers as the
 * control plane would: the child goes to stop requested and the read is taken again.
 */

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

type Child = Extract<HandoffChildObservations, { availability: 'available' }>['children'][number]
const child = (delegationId: string, role: string, state: Child['state']): Child => ({
  delegationId,
  role,
  state,
  awaitingInput: false,
  stopRequested: false,
  updatedAt: '2026-11-07T00:00:00.000Z',
})

const [children, setChildren] = createSignal<readonly Child[]>([
  child('dlg_01ARZ3NDEKTSV4RRFFQ69G5FA1', 'researcher', 'running'),
  child('dlg_01ARZ3NDEKTSV4RRFFQ69G5FA2', 'reviewer', 'completed'),
])
const [pending, setPending] = createSignal<readonly string[]>([])
const [notice, setNotice] = createSignal<string>()
const calls: string[] = []
let release: (() => void) | undefined

const view = createMemo(() =>
  deriveDirectSessionHandoff(
    deriveHandoffInputFromConversation({
      conversation,
      connected: true,
      childCancelWired: true,
      childObservations: {
        availability: 'available',
        children: children(),
        totalChildren: children().length,
        complete: true,
      },
    })
  )
)

const cancelChild = async (delegationId: string, role: string): Promise<void> => {
  calls.push(delegationId)
  setPending([...pending(), delegationId])
  await new Promise<void>((resolve) => {
    release = resolve
  })
  setChildren(
    children().map((item) =>
      item.delegationId === delegationId ? { ...item, stopRequested: true } : item
    )
  )
  setPending(pending().filter((id) => id !== delegationId))
  setNotice(`Cancellation of ${role} is requested. It stays pending until the runtime confirms it.`)
}

render(
  () => (
    <>
      <DirectSessionHandoffControls
        view={view()}
        onCancelChild={cancelChild}
        childCancelPending={pending()}
        childCancelNotice={notice()}
      />
      <Toaster position="bottom-right" />
    </>
  ),
  document.getElementById('harness-root')!
)

window.devChildCancel = {
  calls: () => [...calls],
  answer: () => release?.(),
}

declare global {
  interface Window {
    devChildCancel: { calls(): string[]; answer(): void }
  }
}
