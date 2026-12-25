// The exact plan for an install, update, removal or adoption, and its receipt. Nothing is written until
// Apply: the dialog lists every path, the lock file, conflicts with their choices, harnesses that
// will see the change, and what to restart. Focus stays in the dialog and returns to the opener.
import { LoadingBar } from '@adea-ai/ui/components/ui/progress'
import { createNoticeToast } from '@adea-ai/app-ui/lib/notify'
import { Spinner } from '@adea-ai/ui/components/ui/spinner'
import { Badge } from '@adea-ai/ui/components/ui/badge'
import { Button } from '@adea-ai/ui/components/ui/button'
import { Empty, EmptyDescription, EmptyHeader } from '@adea-ai/ui/components/ui/empty'
import { ModalDialog } from '@adea-ai/ui/components/ui/modal-dialog'
import { RadioGroup, RadioGroupItem } from '@adea-ai/ui/components/ui/radio-group'
import type { SkillsClient } from '@adea-ai/dev-view/skills-client'
import type {
  SkillConflictChoice,
  SkillPlan,
  SkillPlanRequest,
  SkillReceipt,
} from '@adea-ai/types/dev-runtime'
import { For, Show, createSignal, onCleanup } from 'solid-js'

import {
  CONFLICT_CHOICE_LABELS,
  PLAN_VERBS,
  harnessNames,
  licenseLabel,
  planBlocked,
  planTitle,
  receiptSummary,
  reloadNotice,
  shortDigest,
  skillsErrorCopy,
  writeLabel,
} from './skills-model'
import { createAsyncResource } from '@adea-ai/state/async-resource'

type Failure = { code?: string; retryAfterMs?: number }
const failureOf = (error: unknown): Failure =>
  typeof error === 'object' && error !== null ? (error as Failure) : {}

let operations = 0
const operationId = (kind: string) => `skills-${kind}-${Date.now()}-${(operations += 1)}`

/** The plan body: every write, then conflicts, visibility, warnings and reloads. */
export function SkillPlanBody(props: {
  plan: SkillPlan
  choice?: SkillConflictChoice
  onChoose: (choice: SkillConflictChoice) => void
}) {
  const choices = () =>
    [
      ...new Set(
        props.plan.conflicts
          .filter((conflict) => conflict.kind === 'modified')
          .flatMap((conflict) => conflict.choices)
      ),
    ] as SkillConflictChoice[]
  return (
    <div class="flex min-w-0 flex-col gap-4" data-skill-plan={props.plan.action}>
      <section aria-label="Skills" class="flex flex-col gap-2">
        <For each={props.plan.skills}>
          {(skill) => (
            <div class="flex min-w-0 flex-wrap items-center gap-2" data-plan-skill={skill.name}>
              <strong class="min-w-0 truncate">{skill.name}</strong>
              <Show when={skill.digest}>
                <Badge variant="secondary" size="sm" title={skill.digest}>
                  {shortDigest(skill.digest)}
                </Badge>
              </Show>
              <Show when={props.plan.action === 'install' || props.plan.action === 'update'}>
                <Badge
                  variant={skill.license?.status === 'known' ? 'secondary' : 'warning'}
                  size="sm"
                >
                  {licenseLabel(skill.license)}
                </Badge>
              </Show>
              <Show when={skill.hasScripts}>
                <Badge variant="warning" size="sm">
                  Scripts
                </Badge>
              </Show>
            </div>
          )}
        </For>
      </section>
      <section aria-label="Changes" class="flex flex-col gap-1">
        <Show
          when={props.plan.writes.length > 0}
          fallback={<EmptyDescription role="status">No changes.</EmptyDescription>}
        >
          <ul class="flex min-w-0 flex-col gap-1 text-sm">
            <For each={props.plan.writes}>
              {(write) => (
                <li class="flex min-w-0 items-baseline gap-2" data-plan-write={write.kind}>
                  <span class="w-16 shrink-0 text-muted-foreground">{writeLabel(write.kind)}</span>
                  <code class="min-w-0 text-xs break-all">{write.path}</code>
                </li>
              )}
            </For>
          </ul>
        </Show>
      </section>
      <Show when={props.plan.conflicts.length > 0}>
        <section aria-label="Conflicts" class="flex flex-col gap-1">
          <strong class="text-sm">Conflicts</strong>
          <ul class="flex flex-col gap-1 text-sm">
            <For each={props.plan.conflicts}>
              {(conflict) => (
                <li data-plan-conflict={conflict.kind}>
                  {conflict.reason}: <code class="text-xs break-all">{conflict.path}</code>
                </li>
              )}
            </For>
          </ul>
        </section>
      </Show>
      <Show when={choices().length > 0}>
        <RadioGroup
          aria-label="Your changes"
          value={props.choice ?? ''}
          onChange={(value: string) => props.onChoose(value as SkillConflictChoice)}
        >
          <For each={choices()}>
            {(choice) => <RadioGroupItem value={choice} label={CONFLICT_CHOICE_LABELS[choice]} />}
          </For>
        </RadioGroup>
      </Show>
      <Show when={props.plan.alsoVisibleTo.length > 0}>
        <p class="text-sm text-muted-foreground">
          {`${harnessNames(props.plan.alsoVisibleTo)} also reads this folder.`}
        </p>
      </Show>
      <Show when={props.plan.warnings.length > 0}>
        <ul aria-label="Warnings" class="flex flex-col gap-1 text-sm text-muted-foreground">
          <For each={props.plan.warnings}>{(warning) => <li>{warning}</li>}</For>
        </ul>
      </Show>
      <Show when={reloadNotice(props.plan)}>
        {(notice) => <p class="text-sm text-muted-foreground">{notice()}</p>}
      </Show>
    </div>
  )
}

export function SkillReceiptBody(props: { receipt: SkillReceipt }) {
  const left = () =>
    props.receipt.status === 'partial'
      ? [
          ...props.receipt.written,
          ...props.receipt.removed,
          ...props.receipt.failures.map((f) => f.path),
        ]
      : []
  return (
    <div class="flex flex-col gap-2" data-skill-receipt={props.receipt.status}>
      <p role="status">{receiptSummary(props.receipt)}</p>
      <Show when={left().length > 0}>
        <ul class="flex flex-col gap-1">
          <For each={[...new Set(left())]}>
            {(path) => <code class="text-xs break-all">{path}</code>}
          </For>
        </ul>
      </Show>
    </div>
  )
}

/** Plans `request`, shows it, and applies it on request. */
export default function SkillsPlanDialog(props: {
  client: SkillsClient
  request: SkillPlanRequest
  onClose: () => void
  onApplied: () => void
}) {
  const [choice, setChoice] = createSignal<SkillConflictChoice>()
  const [planOperation, setPlanOperation] = createSignal<string>()
  const [plan] = createAsyncResource(
    () => ({ ...props.request, ...(choice() ? { onConflict: choice() } : {}) }),
    (request) => {
      const id = operationId('plan')
      setPlanOperation(id)
      return props.client.plan({ ...request, operationId: id })
    }
  )
  const [applying, setApplying] = createSignal<string>()
  const [receipt, setReceipt] = createSignal<SkillReceipt>()
  const [failure, setFailure] = createSignal<Failure>()
  // A failed apply is a toast; the plan stays in view to review or apply again.
  createNoticeToast(() => failure() && skillsErrorCopy(failure()!.code), {
    key: 'skills-apply-error',
  })

  const cancelRunning = () => {
    const running = applying() ?? (plan.loading ? planOperation() : undefined)
    if (running) void props.client.cancel(running).catch(() => {})
  }
  onCleanup(cancelRunning)

  const apply = async () => {
    const current = plan()
    if (!current || planBlocked(current)) return
    const id = operationId('apply')
    setApplying(id)
    setFailure(undefined)
    try {
      setReceipt(await props.client.apply({ planId: current.planId, operationId: id }))
      props.onApplied()
    } catch (error) {
      setFailure(failureOf(error))
    } finally {
      setApplying(undefined)
    }
  }
  const close = () => {
    cancelRunning()
    props.onClose()
  }
  const title = () =>
    plan.latest
      ? planTitle(plan.latest)
      : props.request.action === 'install' || props.request.action === 'update'
        ? 'Review'
        : PLAN_VERBS[props.request.action]

  return (
    <ModalDialog
      open
      onClose={close}
      title={title()}
      size="fit"
      footer={
        <Show
          when={!receipt()}
          fallback={
            // It takes the place of the pressed Apply, so it takes its focus too.
            <Button
              ref={(button) => queueMicrotask(() => button.focus())}
              type="button"
              onClick={close}
            >
              Done
            </Button>
          }
        >
          <Button type="button" variant="ghost" onClick={close}>
            Cancel
          </Button>
          <Button
            type="button"
            variant={props.request.action === 'remove' ? 'destructive' : 'default'}
            disabled={plan.loading || !!plan.error || !plan() || planBlocked(plan()!)}
            // Not `disabled` while it works: it keeps the keyboard focus it was pressed with.
            aria-disabled={applying() ? 'true' : undefined}
            onClick={() => {
              if (!applying()) void apply()
            }}
          >
            <Show when={applying()}>
              <Spinner size="inline" label={false} />
            </Show>
            {props.request.action === 'install' || props.request.action === 'update'
              ? 'Apply'
              : PLAN_VERBS[props.request.action]}
          </Button>
        </Show>
      }
    >
      <Show when={!receipt()} fallback={<SkillReceiptBody receipt={receipt()!} />}>
        <Show
          when={!plan.error}
          fallback={
            <Empty role="status">
              <EmptyHeader>
                <EmptyDescription>{skillsErrorCopy(failureOf(plan.error).code)}</EmptyDescription>
              </EmptyHeader>
            </Empty>
          }
        >
          <Show
            when={plan.latest && !plan.loading}
            fallback={<LoadingBar label="Checking skills" />}
          >
            <SkillPlanBody plan={plan.latest!} choice={choice()} onChoose={setChoice} />
          </Show>
        </Show>
      </Show>
    </ModalDialog>
  )
}
