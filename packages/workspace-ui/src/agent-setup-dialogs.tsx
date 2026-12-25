// Export setup (from an agent's Customize dialog) and Import setup (from the Agents roster), adea#443.
// An export writes only the parts the person picked; an import shows what comes over, what needs
// setup and what can't run here, and then makes an inactive draft that stays off until enabled.
import type { AgentSummary } from '@adea-ai/types'
import {
  AGENT_SETUP_MAX_BYTES,
  agentSetupFileName,
  exportAgentSetup,
  parseAgentSetup,
  planAgentSetupImport,
  previewAgentSetup,
  type AgentSetupBundle,
  type AgentSetupComponent,
  type AgentSetupContext,
  type AgentSetupItemStatus,
  type AgentSetupSource,
} from '@adea-ai/types/agent-setup'
import { LoadingSkeleton } from '@adea-ai/app-ui/components/loading-skeleton'
import { notifyError, notifySuccess } from '@adea-ai/app-ui/lib/notify'
import { Button } from '@adea-ai/ui/components/ui/button'
import { Checkbox } from '@adea-ai/ui/components/ui/checkbox'
import { Input } from '@adea-ai/ui/components/ui/input'
import { ModalDialog } from '@adea-ai/ui/components/ui/modal-dialog'
import { Spinner } from '@adea-ai/ui/components/ui/spinner'
import { FileUp } from '@lucide/solid'
import { createMemo, createSignal, For, onCleanup, onSettled, Show } from 'solid-js'

import {
  AGENT_SETUP_COMPONENT_LABELS,
  AGENT_SETUP_STATUS_LABELS,
  agentSetupIssueMessage,
  agentSetupWithheldMessage,
  type AgentSetupService,
} from './agent-setup-model'
import { createClientRequestId } from './request-id'
import { savePortableFile } from './workspace-portable-model'

/** The parts this agent has to export, in order. */
function sourceComponents(source: AgentSetupSource): AgentSetupComponent[] {
  return [
    ...(source.instructions?.trim() ? (['instructions'] as const) : []),
    ...(source.profile ? (['profile'] as const) : []),
    ...(source.automations?.length ? (['automations'] as const) : []),
    ...(source.notifications ? (['notifications'] as const) : []),
  ]
}

/** The set with one part turned on or off; from the latest set, so quick presses all count. */
function toggled(
  current: ReadonlySet<AgentSetupComponent>,
  component: AgentSetupComponent,
  checked: boolean
): ReadonlySet<AgentSetupComponent> {
  const next = new Set(current)
  if (checked) next.add(component)
  else next.delete(component)
  return next
}

function ComponentChoices(props: {
  components: readonly AgentSetupComponent[]
  chosen: ReadonlySet<AgentSetupComponent>
  disabled?: boolean
  onToggle: (component: AgentSetupComponent, checked: boolean) => void
}) {
  return (
    <div class="flex flex-col gap-2" role="group" aria-label="Parts to include">
      <For each={props.components}>
        {(component) => (
          <Checkbox
            class="items-center"
            checked={props.chosen.has(component)}
            disabled={props.disabled}
            onChange={(checked) => props.onToggle(component, checked)}
            label={AGENT_SETUP_COMPONENT_LABELS[component]}
          />
        )}
      </For>
    </div>
  )
}

export function AgentSetupExportDialog(props: {
  agent: AgentSummary
  service: AgentSetupService
  onClose: () => void
}) {
  const [source, setSource] = createSignal<AgentSetupSource>()
  const [chosen, setChosen] = createSignal<ReadonlySet<AgentSetupComponent>>(new Set())
  let alive = true
  onCleanup(() => (alive = false))
  onSettled(() => {
    props.service.source(props.agent).then(
      (next) => {
        if (!alive) return
        setSource(next)
        setChosen(new Set(sourceComponents(next)))
      },
      () => {
        if (!alive) return
        notifyError('Couldn’t read this setup. Try again.', {
          key: 'agent-setup-export',
        })
        props.onClose()
      }
    )
  })
  const components = createMemo(() => {
    const current = source()
    return current ? sourceComponents(current) : []
  })
  const save = () => {
    const current = source()
    if (!current) return
    const exported = exportAgentSetup(current, chosen())
    if (!exported.ok) {
      notifyError(
        exported.reason === 'too_large'
          ? 'That setup is too large to export. Leave something out.'
          : 'Couldn’t export this setup.',
        { key: 'agent-setup-export' }
      )
      return
    }
    savePortableFile(agentSetupFileName(current.name), exported.text)
    notifySuccess('Setup exported', {
      key: 'agent-setup-export',
      ...(exported.withheld.length
        ? { description: agentSetupWithheldMessage(exported.withheld) }
        : {}),
    })
    props.onClose()
  }
  return (
    <ModalDialog
      open
      onClose={() => props.onClose()}
      title={`Export ${props.agent.name}’s setup`}
      size="fit"
      class="max-w-md"
      footer={
        <>
          <Button type="button" variant="ghost" onClick={() => props.onClose()}>
            Cancel
          </Button>
          <Button type="button" disabled={!source()} onClick={save}>
            Export
          </Button>
        </>
      }
    >
      <div class="flex min-w-0 flex-col gap-4" data-slot="agent-setup-export">
        <p class="text-sm text-muted-foreground">
          The name always comes along. Secrets, connections, memory and history never do.
        </p>
        <Show when={source()} fallback={<LoadingSkeleton label="Reading setup" count={3} />}>
          <ComponentChoices
            components={components()}
            chosen={chosen()}
            onToggle={(component, checked) =>
              setChosen((current) => toggled(current, component, checked))
            }
          />
        </Show>
      </div>
    </ModalDialog>
  )
}

const STATUS_ORDER: readonly AgentSetupItemStatus[] = ['comes_over', 'needs_setup', 'cannot_run']

type Review = Readonly<{
  bundle: AgentSetupBundle
  context: AgentSetupContext
  /** One key per reviewed file, so a repeated Create makes one draft. */
  requestId: string
}>

export function AgentSetupImportDialog(props: {
  service: NonNullable<AgentSetupService['importing']>
  onClose: () => void
  onImported: (agent: AgentSummary) => void
}) {
  const [review, setReview] = createSignal<Review>()
  const [kept, setKept] = createSignal<ReadonlySet<AgentSetupComponent>>(new Set())
  const [reading, setReading] = createSignal(false)
  const [busy, setBusy] = createSignal(false)
  const [fileInput, setFileInput] = createSignal<HTMLInputElement>()
  // What a create already finished, so a retry after a partial failure never repeats it.
  let created: AgentSummary | undefined
  let savedAutomations = 0
  // A plain flag, not the signal: a second press in the same turn must see the first one.
  let submitting = false
  let alive = true
  onCleanup(() => (alive = false))

  const choose = async (file: File | undefined) => {
    if (!file) return
    if (file.size > AGENT_SETUP_MAX_BYTES) {
      notifyError(agentSetupIssueMessage([{ code: 'too_large', path: '' }]), {
        key: 'agent-setup-import',
      })
      return
    }
    setReading(true)
    try {
      const [text, context] = await Promise.all([file.text(), props.service.context()])
      if (!alive) return
      const parsed = parseAgentSetup(text)
      if (!parsed.ok) {
        notifyError(agentSetupIssueMessage(parsed.issues), {
          key: 'agent-setup-import',
        })
        return
      }
      created = undefined
      savedAutomations = 0
      const next = {
        bundle: parsed.bundle,
        context,
        requestId: createClientRequestId(),
      }
      setReview(next)
      setKept(new Set(previewAgentSetup(next.bundle, next.context).components))
    } catch {
      if (alive)
        notifyError('Couldn’t read the file. Choose it again.', {
          key: 'agent-setup-import',
        })
    } finally {
      if (alive) setReading(false)
    }
  }

  const preview = createMemo(() => {
    const current = review()
    return current ? previewAgentSetup(current.bundle, current.context) : undefined
  })
  const shown = createMemo(() =>
    (preview()?.items ?? []).filter(
      (item) => item.component === 'name' || kept().has(item.component)
    )
  )

  const create = async () => {
    const current = review()
    if (!current || submitting) return
    submitting = true
    setBusy(true)
    // Read before the first wait: closing the dialog does not stop an import that has started.
    const { service, onImported } = props
    try {
      const plan = planAgentSetupImport(current.bundle, kept(), current.context)
      if (!created) {
        created = await service.createDraft(plan, current.requestId)
        // Listed as soon as it exists, whatever becomes of its automations or this dialog.
        onImported(created)
      }
      for (; savedAutomations < plan.automations.length; savedAutomations++)
        await service.saveAutomation(plan.automations[savedAutomations]!)
      notifySuccess(`${created.name} was added as a draft`, {
        key: 'agent-setup-import',
        description: 'It stays off until you enable it in Customize.',
      })
      if (alive) props.onClose()
    } catch {
      notifyError(
        created
          ? 'The draft was added, but an automation wasn’t saved. Try again.'
          : 'Couldn’t add the draft. Try again.',
        { key: 'agent-setup-import' }
      )
    } finally {
      submitting = false
      if (alive) setBusy(false)
    }
  }

  return (
    <ModalDialog
      open
      onClose={() => props.onClose()}
      title={review() ? `Review ${review()!.bundle.agent.name}` : 'Import setup'}
      size="fit"
      class="max-w-lg"
      footer={
        <>
          <Button type="button" variant="ghost" onClick={() => props.onClose()}>
            Cancel
          </Button>
          <Show when={review()}>
            <Button type="button" disabled={busy()} onClick={() => void create()}>
              <Show when={busy()}>
                <Spinner size="inline" label={false} />
              </Show>
              Add as draft
            </Button>
          </Show>
        </>
      }
    >
      <div class="flex min-w-0 flex-col gap-4" data-slot="agent-setup-import">
        <Input
          ref={setFileInput}
          type="file"
          accept="application/json,.json"
          class="sr-only w-px"
          tabindex={-1}
          aria-label="Setup file"
          onChange={(event) => {
            const input = event.currentTarget
            void choose(input.files?.[0]).finally(() => (input.value = ''))
          }}
        />
        <Show
          when={review()}
          fallback={
            <div class="flex flex-col items-start gap-3">
              <p class="text-sm text-muted-foreground">
                Choose a setup exported from ADEA. You review it before anything is added.
              </p>
              <Button
                type="button"
                variant="outline"
                disabled={reading()}
                onClick={() => fileInput()?.click()}
              >
                <Show when={reading()} fallback={<FileUp aria-hidden="true" />}>
                  <Spinner size="inline" label={false} />
                </Show>
                Choose file
              </Button>
            </div>
          }
        >
          <Show when={preview()!.components.length}>
            <ComponentChoices
              components={preview()!.components}
              chosen={kept()}
              disabled={busy()}
              onToggle={(component, checked) =>
                setKept((current) => toggled(current, component, checked))
              }
            />
          </Show>
          <For each={STATUS_ORDER}>
            {(status) => {
              const items = () => shown().filter((item) => item.status === status)
              return (
                <Show when={items().length}>
                  <section
                    class="flex min-w-0 flex-col gap-1.5"
                    aria-label={AGENT_SETUP_STATUS_LABELS[status]}
                    data-setup-status={status}
                  >
                    <h3 class="truncate text-sm font-medium">
                      {AGENT_SETUP_STATUS_LABELS[status]}
                    </h3>
                    <ul class="flex min-w-0 flex-col gap-1">
                      <For each={items()}>
                        {(item) => (
                          <li class="flex min-w-0 flex-col">
                            <span class="truncate text-sm" title={item.label}>
                              {item.label}
                            </span>
                            <span class="line-clamp-2 text-xs text-muted-foreground">
                              {item.detail}
                            </span>
                          </li>
                        )}
                      </For>
                    </ul>
                  </section>
                </Show>
              )
            }}
          </For>
        </Show>
      </div>
    </ModalDialog>
  )
}
