// An Agent's memory, in its Customize dialog: the facts the person saved for it, given to it in
// every one of its conversations and in no other Agent's. Shown only for an Agent that keeps memory
// (`keepsMemory`); its conversations' transcripts stay separate whatever is saved here.
import type { ApiAgentMemoryEntry } from '@adea-ai/api-client'
import type { AgentSummary } from '@adea-ai/types'
import { ActionButton } from '@adea-ai/ui/components/composites/action-button'
import { Alert, AlertDescription } from '@adea-ai/ui/components/ui/alert'
import { Button } from '@adea-ai/ui/components/ui/button'
import { FormField } from '@adea-ai/ui/components/ui/field'
import { ItemGroup, ItemGroupEntry } from '@adea-ai/ui/components/ui/item'
import { Spinner } from '@adea-ai/ui/components/ui/spinner'
import { Textarea } from '@adea-ai/ui/components/ui/textarea'
import { Trash2 } from '@lucide/solid'
import { createSignal, For, onCleanup, onSettled, Show } from 'solid-js'

import { createClientRequestId } from './request-id'

/** The longest fact one Agent keeps, as the store bounds it. */
export const AGENT_MEMORY_TEXT_MAX = 2_000

/** What the section needs of the workspace's client. */
export type AgentMemoryService = Readonly<{
  list(agentId: string): Promise<readonly ApiAgentMemoryEntry[]>
  save(agentId: string, text: string, requestId: string): Promise<readonly ApiAgentMemoryEntry[]>
  forget(agentId: string, entryId: string): Promise<readonly ApiAgentMemoryEntry[]>
}>

export function AgentMemorySection(props: { agent: AgentSummary; service: AgentMemoryService }) {
  const [entries, setEntries] = createSignal<readonly ApiAgentMemoryEntry[]>()
  const [draft, setDraft] = createSignal('')
  const [busy, setBusy] = createSignal(false)
  const [failed, setFailed] = createSignal(false)
  // One key per unchanged draft, so a retry after a lost answer saves the fact once.
  let requestId = createClientRequestId()
  let alive = true
  onCleanup(() => (alive = false))
  const run = async (work: () => Promise<readonly ApiAgentMemoryEntry[]>) => {
    setBusy(true)
    setFailed(false)
    try {
      const next = await work()
      if (alive) setEntries(next)
      return true
    } catch {
      if (alive) setFailed(true)
      return false
    } finally {
      if (alive) setBusy(false)
    }
  }
  onSettled(() => void run(() => props.service.list(props.agent.id)))
  const save = async () => {
    const text = draft().trim()
    if (!text) return
    if (await run(() => props.service.save(props.agent.id, text, requestId))) {
      setDraft('')
      requestId = createClientRequestId()
    }
  }
  return (
    <section class="flex min-w-0 flex-col gap-2" aria-label={`${props.agent.name}'s memory`}>
      <h3 class="text-sm font-medium">Memory</h3>
      <Show when={entries()} fallback={<Spinner size="inline" label="Loading memory" />}>
        {(list) => (
          <Show when={list().length}>
            <ItemGroup>
              <For each={list()}>
                {(entry) => (
                  <ItemGroupEntry
                    trailing={
                      <ActionButton
                        type="button"
                        variant="ghost"
                        size="icon-xs"
                        aria-label="Forget"
                        tooltip="Forget"
                        disabled={busy()}
                        onClick={() =>
                          void run(() => props.service.forget(props.agent.id, entry.id))
                        }
                      >
                        <Trash2 aria-hidden="true" />
                      </ActionButton>
                    }
                  >
                    <p class="min-w-0 text-sm break-words whitespace-pre-wrap">{entry.text}</p>
                  </ItemGroupEntry>
                )}
              </For>
            </ItemGroup>
          </Show>
        )}
      </Show>
      <FormField label={`Something ${props.agent.name} should remember in every chat`}>
        <Textarea
          rows={2}
          maxlength={AGENT_MEMORY_TEXT_MAX}
          value={draft()}
          onInput={(event) => {
            setDraft(event.currentTarget.value)
            requestId = createClientRequestId()
          }}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
              event.preventDefault()
              void save()
            }
          }}
        />
      </FormField>
      <div class="flex items-center gap-2">
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={busy() || !draft().trim()}
          onClick={() => void save()}
        >
          Remember
        </Button>
      </div>
      <Show when={failed()}>
        <Alert variant="destructive">
          <AlertDescription>Memory could not be updated. Try again.</AlertDescription>
        </Alert>
      </Show>
    </section>
  )
}
