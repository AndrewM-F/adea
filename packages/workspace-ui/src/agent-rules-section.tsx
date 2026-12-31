// An Agent's standing rules (#448), in its Customize dialog: what it may do without asking, each a
// grant the Control Plane keeps and checks when an action is admitted. An approval's Always allow
// adds one here; Add rule makes one by hand; each can be edited or removed. Below them, what always
// asks whatever the rules say. Shown only where the workspace's client can reach the rules.
import { focusWithAttentionOnMount } from './focus-attention'
import { focusWhenDrawn, keepFocusWhile } from '@adea-ai/app-ui/lib/focus-when-drawn'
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
import { createMemo, createSignal, For, onCleanup, onSettled, Show, untrack } from 'solid-js'

import {
  createRuleDetailCache,
  indexRules,
  reconcileActiveRules,
} from './agent-sections-projection'
import {
  ALWAYS_ASK_SUMMARY,
  ruleDraftProblem,
  type OctyRule,
  type OctyRuleDraft,
  type OctyRulesAgent,
  type OctyRulesService,
} from './octy-rules-model'

type Editing = Readonly<{ ruleId?: string; draft: OctyRuleDraft; revision?: number }>

const LOAD_FAILED = 'Rules could not be loaded. Try again.'

const EMPTY: OctyRuleDraft = { tool: '', action: '', scope: '', label: '' }

export function AgentRulesSection(props: {
  agent: AgentSummary
  service: OctyRulesService
  /** Hands the form around this section a check for edits it has not saved yet. */
  onUnsaved?: (check: () => boolean) => void
}) {
  const owner = createMemo<OctyRulesAgent>(() => ({
    workspaceId: props.agent.workspaceId,
    profileId: props.agent.profile.id,
  }))
  // Unknown until the host answers; a host without rules shows no section at all.
  const [available, setAvailable] = createSignal<boolean>()
  const [rules, setRules] = createSignal<readonly OctyRule[]>()
  const [editing, setEditing] = createSignal<Editing>()
  const formOpen = createMemo(() => editing() !== undefined)
  const rulesById = createMemo(() => indexRules(rules() ?? []))
  const details = createRuleDetailCache()
  const [detailContext, setDetailContext] = createSignal(0)
  const detail = (rule: OctyRule) => {
    detailContext()
    return details.detail(rule)
  }
  const [busy, markBusy] = createSignal(false)
  let addButton: HTMLButtonElement | undefined
  const setBusy = keepFocusWhile(markBusy, () => addButton)
  const [notice, setNotice] = createSignal<string>()
  createNoticeToast(() => notice(), { key: 'agent-rules' })
  let alive = true
  onCleanup(() => (alive = false))
  /** Shows the rules as just read, and closes the editor of one that is gone. */
  const show = (next: readonly OctyRule[]) => {
    if (details.refreshContext()) setDetailContext((value) => value + 1)
    const previous = untrack(rules)
    const result = reconcileActiveRules(
      previous,
      previous ? untrack(rulesById) : undefined,
      next,
      untrack(editing)?.ruleId
    )
    if (!result.unchanged) {
      details.retain(result.rules)
      setRules(result.rules)
    }
    setEditing((current) => (!current?.ruleId || result.keepsEditing ? current : undefined))
  }
  const load = async () => {
    setBusy(true)
    setNotice(undefined)
    try {
      const next = await props.service.list(owner())
      if (alive) show(next)
    } catch {
      if (alive) setNotice(LOAD_FAILED)
    } finally {
      if (alive) setBusy(false)
    }
  }
  /** Makes one change. What it answers is shown even when the list cannot be read after it. */
  const run = async (change: () => Promise<OctyRule>, failed: string) => {
    setBusy(true)
    setNotice(undefined)
    try {
      const changed = await change()
      const next = await props.service.list(owner()).catch(() => undefined)
      if (!alive) return changed
      const current = rules()
      if (next) show(next)
      else if (!current) setNotice(LOAD_FAILED)
      else
        show(
          current.some((rule) => rule.ruleId === changed.ruleId)
            ? current.map((rule) => (rule.ruleId === changed.ruleId ? changed : rule))
            : [...current, changed]
        )
      return changed
    } catch {
      // The rules may have changed elsewhere since they were read: the next try needs the revision
      // they are at now, or it is refused the same way.
      const before = untrack(editing)
      const next = await props.service.list(owner()).catch(() => undefined)
      if (!alive) return undefined
      if (next) show(next)
      const now = next?.find((rule) => rule.ruleId === before?.ruleId && !rule.revokedAt)
      if (now) setEditing((current) => current && { ...current, revision: now.revision })
      setNotice(
        !next || !before?.ruleId
          ? failed
          : !now
            ? 'This rule was removed.'
            : now.revision !== before.revision
              ? 'This rule changed. Check the newer one, then save again.'
              : failed
      )
      return undefined
    } finally {
      if (alive) setBusy(false)
    }
  }
  const unsaved = () => {
    const current = editing()
    if (!current) return false
    const from =
      (current.ruleId !== undefined ? rulesById().get(current.ruleId) : undefined) ?? EMPTY
    return (
      current.draft.scope !== from.scope ||
      current.draft.label !== from.label ||
      (!current.ruleId && Boolean(current.draft.tool || current.draft.action))
    )
  }
  onSettled(() => {
    props.onUnsaved?.(unsaved)
    void props.service
      .available(props.agent.workspaceId)
      .catch(() => false)
      .then((served) => {
        if (!alive) return
        setAvailable(served)
        if (served) void load()
      })
  })
  /** Closes the form and returns to the button that opened it. */
  const stopEditing = (ruleId: string | undefined) => {
    setEditing(undefined)
    focusWhenDrawn(
      () =>
        (ruleId
          ? document.querySelector<HTMLElement>(`[data-rule-edit="${CSS.escape(ruleId)}"]`)
          : null) ?? addButton
    )
  }
  const save = async () => {
    const current = editing()
    if (!current || busy()) return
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
    const saved = await run(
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
    if (!saved || !alive) return
    const now = editing()
    if (!now || now.draft === current.draft) {
      stopEditing(current.ruleId)
      return
    }
    // What was typed since the save began is kept: it changes the rule just saved, or adds another
    // one where it names another tool or action.
    const same = now.draft.tool.trim() === draft.tool && now.draft.action.trim() === draft.action
    setEditing(
      same
        ? { ruleId: saved.ruleId, revision: saved.revision, draft: now.draft }
        : { draft: now.draft }
    )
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
            ref={(element) => (addButton = element)}
            type="button"
            variant="outline"
            size="sm"
            disabled={busy() || formOpen()}
            onClick={() => setEditing({ draft: EMPTY })}
          >
            <Plus aria-hidden="true" />
            Add rule
          </Button>
        </div>
        <Show
          when={rules()}
          fallback={
            <Show
              when={notice() && !busy()}
              fallback={<LoadingSkeleton label="Loading rules" shape="lines" count={2} />}
            >
              <Button
                type="button"
                variant="outline"
                size="sm"
                class="self-start"
                onClick={() => void load()}
              >
                Try again
              </Button>
            </Show>
          }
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
                            data-rule-edit={rule.ruleId}
                            tooltip="Edit rule"
                            disabled={busy() || formOpen()}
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
                      <ItemDescription>{detail(rule)}</ItemDescription>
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
              onKeyDown={(event) => {
                // Unprevented, Enter in a field submits the Customize form around this section,
                // which closes it and drops the rule.
                if (event.key !== 'Enter' || !(event.target instanceof HTMLInputElement)) return
                event.preventDefault()
                if (!event.isComposing) void save()
              }}
            >
              <div class="grid grid-cols-1 gap-2 md:grid-cols-2">
                <FormField label="Tool">
                  <Input
                    ref={current().ruleId ? undefined : focusWithAttentionOnMount}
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
                    ref={current().ruleId ? focusWithAttentionOnMount : undefined}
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
                  onClick={() => stopEditing(current().ruleId)}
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
