import { createSignal, For, Show } from 'solid-js'
import { render } from 'solid-js/web'
import { useWorkspaceState, workspaceStore } from '@adea-ai/state'
import { Button } from '@adea-ai/ui/components/ui/button'
import { Label } from '@adea-ai/ui/components/ui/label'
import { Textarea } from '@adea-ai/ui/components/ui/textarea'
import {
  readWorkspacePersistenceSnapshot,
  resolveWorkspacePersistenceOwner,
  useWorkspacePersistence,
  useWorkspacePersistenceStatus,
  WorkspacePersistenceGate,
  WorkspacePersistenceProvider,
} from '@adea-ai/workspace-ui/use-workspace-persistence'

const DRAFT_CHANNEL = 'shared-browser-channel'
const search = new URLSearchParams(window.location.search)
const ownerId = search.get('owner') ?? 'principal-a'

declare global {
  interface Window {
    workspacePersistenceBrowser?: Readonly<{
      snapshot(ownerId: string): Readonly<{
        candidates: readonly string[]
        conflicts: readonly string[]
        draft: string
        ownerId: string
      }>
    }>
  }
}

window.workspacePersistenceBrowser = {
  snapshot(requestedOwnerId) {
    const requestedOwner = resolveWorkspacePersistenceOwner({ principalId: requestedOwnerId })
    if (!requestedOwner) throw new Error('A persistence owner is required')
    const snapshot = readWorkspacePersistenceSnapshot(window.localStorage, requestedOwner)
    return {
      candidates: (snapshot.draftCandidates[DRAFT_CHANNEL] ?? []).map(({ value }) => value),
      conflicts: (snapshot.conflicts[DRAFT_CHANNEL] ?? []).map(({ value }) => value),
      draft: snapshot.state.drafts[DRAFT_CHANNEL] ?? '',
      ownerId: requestedOwnerId,
    }
  },
}

function WorkspacePersistenceProbe() {
  const ready = useWorkspacePersistence()
  const status = useWorkspacePersistenceStatus()
  const draft = useWorkspaceState((state) => state.drafts[DRAFT_CHANNEL] ?? '')

  return (
    <Show when={ready()} fallback={<p data-testid="persistence-ready">loading</p>}>
      <p data-testid="persistence-ready">ready</p>
      <Label for="shared-channel-draft">Shared channel draft</Label>
      <Textarea
        id="shared-channel-draft"
        aria-label="Shared channel draft"
        value={draft()}
        onInput={(event) =>
          workspaceStore.getState().setDraft(DRAFT_CHANNEL, event.currentTarget.value)
        }
      />
      <output data-testid="record-count">{status().recordCount}</output>
      <ul data-testid="draft-conflicts" aria-label="Preserved draft versions">
        <For each={status().conflicts[DRAFT_CHANNEL] ?? []}>
          {(candidate) => <li>{candidate.value}</li>}
        </For>
      </ul>
    </Show>
  )
}

function WorkspacePersistenceBrowser() {
  const [activeOwnerId, setActiveOwnerId] = createSignal(ownerId)
  const activeOwner = () => resolveWorkspacePersistenceOwner({ principalId: activeOwnerId() })

  return (
    <WorkspacePersistenceProvider owner={activeOwner}>
      <output data-testid="active-owner">{activeOwnerId()}</output>
      <Button onClick={() => setActiveOwnerId('principal-b')}>Switch owner to principal B</Button>
      <WorkspacePersistenceGate fallback={<p data-testid="persistence-ready">loading</p>}>
        <WorkspacePersistenceProbe />
      </WorkspacePersistenceGate>
    </WorkspacePersistenceProvider>
  )
}

render(() => <WorkspacePersistenceBrowser />, document.getElementById('root')!)
