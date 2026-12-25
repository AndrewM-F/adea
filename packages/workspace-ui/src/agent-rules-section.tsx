// An Agent's standing rules (#448), in its Customize dialog: what it may do without asking, each a
// grant the Control Plane keeps and checks when an action is admitted. An approval's Always allow
// adds one here; Add rule makes one by hand; each can be edited or removed. Below them, what always
// asks whatever the rules say. Shown only where the workspace's client can reach the rules.
import type { AgentSummary } from '@adea-ai/types'
import { LoadingSkeleton } from '@adea-ai/app-ui/components/loading-skeleton'
import { createNoticeToast } from '@adea-ai/app-ui/lib/notify'
import { ActionButton } from '@adea-ai/ui/components/composites/action-button'
import { Badge } from '@adea-ai/ui/components/ui/badge'
import { Button } from '@adea-ai/ui/components/ui/button'
import { FormField } from '@adea-ai/ui/components/ui/field'
import { Input } from '@adea-ai/ui/components/ui/input'
import {
  ItemDescription,
  ItemGroup,
  ItemGroupEntry,
  ItemTitle,
} from '@adea-ai/ui/components/ui/item'
import { Check, Pencil, Plus, X } from '@lucide/solid'
import { createSignal, For, onCleanup, onSettled, Show } from 'solid-js'

import {
  ALWAYS_ASK_SUMMARY,
  ruleDetail,
  ruleDraftProblem,
  type OctyRule,
  type OctyRuleDraft,
  type OctyRulesAgent,
  type OctyRulesService,
} from './octy-rules-model'

type Editing = Readonly<{ ruleId?: string; draft: OctyRuleDraft; revision?: number }>

const EMPTY: OctyRuleDraft = { tool: '', action: '', scope: '', label: '' }

export function AgentRulesSection(props: { agent: AgentSummary; service: OctyRulesService }) {
  const owner = (): OctyRulesAgent => ({
    workspaceId: props.agent.workspaceId,
    profileId: props.agent.profile.id,
  })
  // Unknown until the host answers; a host without rules shows no section at all.
  const [available, setAvailable] = createSignal<boolean>()
  const [rules, setRules] = createSignal<readonly OctyRule[]>()
  const [editing, setEditing] = createSignal<Editing>()
  const [busy, setBusy] = createSignal(false)
  const [notice, setNotice] = createSignal<string>()
  createNoticeToast(() => notice(), { key: 'agent-rules' })
  let alive = true
  onCleanup(() => (alive = false))
  const run = async (work: () => Promise<unknown>, failed: string) => {
    setBusy(true)
    setNotice(undefined)
    try {
      await work()
      const next = await props.service.list(owner())
      if (alive) setRules(next.filter((rule) => rule.revokedAt === undefined))
      return true
    } catch {
      if (alive) setNotice(failed)
      return false
    } finally {
      if (alive) setBusy(false)
    }
  }
  onSettled(() => {
    void props.service
      .available(props.agent.workspaceId)
      .catch(() => false)
      .then((served) => {
        if (!alive) return
        setAvailable(served)
        if (served) void run(async () => undefined, 'Rules could not be loaded. Try again.')
      })
  })
  const save = async () => {
    const current = editing()
    if (!current) return
    const draft = {
      tool: current.draft.tool.trim(),
      action: current.draft.action.trim(),
      scope: current.draft.scope.trim(),
      label: current.draft.label.trim(),
    }
    const problem = ruleDraftProblem(draft)
    if (problem) {
      setNotice(problem)
      return
    }
    const done = await run(
      () =>
        current.ruleId && current.revision !== undefined
          ? props.service.edit(owner(), current.ruleId, {
              scope: draft.scope,
              label: draft.label,
              expectedRevision: current.revision,
            })
          : props.service.grant(owner(), draft),
      'The rule could not be saved. Try again.'
    )
    if (done && alive) setEditing(undefined)
  }
  const field = (key: keyof OctyRuleDraft) => (event: { currentTarget: HTMLInputElement }) =>
    setEditing((current) =>
      current
        ? { ...current, draft: { ...current.draft, [key]: event.currentTarget.value } }
        : current
    )
  return (
    <Show when={available() !== false}>
      <section class="flex min-w-0 flex-col gap-2" aria-label={`${props.agent.name}'s rules`}>
        <div class="flex min-w-0 items-center gap-2">
          <h3 class="min-w-0 flex-1 truncate text-sm font-medium">
            Rules · what {props.agent.name} may do without asking
          </h3>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={busy() || editing() !== undefined}
            onClick={() => setEditing({ draft: EMPTY })}
          >
            <Plus aria-hidden="true" />
            Add rule
          </Button>
        </div>
        <Show
          when={rules()}
          fallback={<LoadingSkeleton label="Loading rules" shape="lines" count={2} />}
        >
          {(list) => (
            <Show when={list().length}>
              <ItemGroup listLabel="Rules">
                <For each={list()}>
                  {(rule) => (
                    <ItemGroupEntry
                      stackTrailing
                      media={<Check aria-hidden="true" />}
                      trailing={
                        <span class="flex items-center gap-1">
                          <Badge variant="outline">Always allow</Badge>
                          <ActionButton
                            type="button"
                            variant="ghost"
                            size="icon-xs"
                            aria-label={`Edit rule: ${rule.label}`}
                            tooltip="Edit rule"
                            disabled={busy() || editing() !== undefined}
                            onClick={() =>
                              setEditing({
                                ruleId: rule.ruleId,
                                revision: rule.revision,
                                draft: {
                                  tool: rule.tool,
                                  action: rule.action,
                                  scope: rule.scope,
                                  label: rule.label,
                                },
                              })
                            }
                          >
                            <Pencil aria-hidden="true" />
                          </ActionButton>
                          <ActionButton
                            type="button"
                            variant="ghost"
                            size="icon-xs"
                            aria-label={`Remove rule: ${rule.label}`}
                            tooltip="Remove rule"
                            disabled={busy()}
                            onClick={() =>
                              void run(
                                () => props.service.revoke(owner(), rule.ruleId),
                                'The rule could not be removed. Try again.'
                              )
                            }
                          >
                            <X aria-hidden="true" />
                          </ActionButton>
                        </span>
                      }
                    >
                      <ItemTitle>{rule.label}</ItemTitle>
                      <ItemDescription>{ruleDetail(rule)}</ItemDescription>
                    </ItemGroupEntry>
                  )}
                </For>
              </ItemGroup>
            </Show>
          )}
        </Show>
        <Show when={editing()}>
          {(current) => (
            <div
              class="flex min-w-0 flex-col gap-2"
              aria-label={current().ruleId ? 'Edit rule' : 'New rule'}
              role="group"
            >
              <div class="grid grid-cols-1 gap-2 md:grid-cols-2">
                <FormField label="Tool">
                  <Input
                    value={current().draft.tool}
                    disabled={current().ruleId !== undefined}
                    placeholder="gitlab"
                    onInput={field('tool')}
                  />
                </FormField>
                <FormField label="Action">
                  <Input
                    value={current().draft.action}
                    disabled={current().ruleId !== undefined}
                    placeholder="merge-request.create-draft"
                    onInput={field('action')}
                  />
                </FormField>
                <FormField label="Scope">
                  <Input
                    value={current().draft.scope}
                    placeholder="project:adea"
                    onInput={field('scope')}
                  />
                </FormField>
                <FormField label="Describe it">
                  <Input
                    value={current().draft.label}
                    maxlength={160}
                    placeholder="Open draft merge requests in adea"
                    onInput={field('label')}
                  />
                </FormField>
              </div>
              <div class="flex items-center gap-2">
                <Button type="button" size="sm" disabled={busy()} onClick={() => void save()}>
                  Save rule
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={() => setEditing(undefined)}
                >
                  Cancel
                </Button>
              </div>
            </div>
          )}
        </Show>
        <h3 class="truncate text-sm font-medium">Always asks, whatever the rules say</h3>
        <p class="text-muted-foreground text-sm">{ALWAYS_ASK_SUMMARY}</p>
      </section>
    </Show>
  )
}
