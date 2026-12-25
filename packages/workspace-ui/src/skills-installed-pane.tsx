// Installed skills for one scope: ADEA's first, then the ones found on the computer, each with
// who owns it, what state its bytes are in and which harnesses read it. Only ADEA's skills offer
// Update and Remove; an external skill is left as it is unless the person adopts it, which records
// it as ADEA's after a plan they confirm.
import { LoadingSkeleton } from '@adea-ai/app-ui/components/loading-skeleton'
import { ActionButton } from '@adea-ai/ui/components/composites/action-button'
import {
  CatalogDetail,
  CatalogDetailSection,
} from '@adea-ai/ui/components/composites/catalog-browser'
import { createNoticeToast } from '@adea-ai/app-ui/lib/notify'
import { Spinner } from '@adea-ai/ui/components/ui/spinner'
import { Badge } from '@adea-ai/ui/components/ui/badge'
import { Button } from '@adea-ai/ui/components/ui/button'
import { Checkbox } from '@adea-ai/ui/components/ui/checkbox'
import { Empty, EmptyDescription, EmptyHeader } from '@adea-ai/ui/components/ui/empty'
import type { SkillsClient } from '@adea-ai/dev-view/skills-client'
import type {
  SkillHarness,
  SkillInventoryEntry,
  SkillPlanRequest,
} from '@adea-ai/types/dev-runtime'
import { ArrowLeft, ChevronRight, RefreshCw } from '@lucide/solid'
import { For, Show, createEffect, createSignal, flush } from 'solid-js'

import {
  SKILL_HARNESS_LABELS,
  canAdopt,
  groupSkillEntries,
  harnessNames,
  managedHarnessesOf,
  provenanceRows,
  skillBadges,
  skillsErrorCopy,
} from './skills-model'
import type { SkillsTarget } from './skills-pane'
import { createAsyncResource } from '@adea-ai/state/async-resource'

type Failure = { code?: string; retryAfterMs?: number }
const failureOf = (error: unknown): Failure =>
  typeof error === 'object' && error !== null ? (error as Failure) : {}

function EntryBadges(props: { entry: SkillInventoryEntry }) {
  return (
    <For each={skillBadges(props.entry)}>
      {(badge) => (
        <Badge variant={badge.tone} size="sm">
          {badge.label}
        </Badge>
      )}
    </For>
  )
}

/** The source to preview for an update: a relative local source is under its project. */
export function updateSource(entry: SkillInventoryEntry): string | undefined {
  const provenance = entry.provenance
  if (!provenance) return undefined
  if (provenance.sourceType !== 'local' || provenance.source.startsWith('/'))
    return provenance.source
  return entry.projectRoot
    ? `${entry.projectRoot}/${provenance.source.replace(/^\.\//u, '')}`
    : undefined
}

function SkillRow(props: { entry: SkillInventoryEntry; onOpen: () => void }) {
  return (
    <li class="min-w-0">
      <Button
        variant="outline"
        size="lg"
        data-skill-entry={props.entry.name}
        data-skill-entry-id={props.entry.id}
        title={props.entry.realPath}
        class="h-auto! w-full min-w-0 justify-start whitespace-normal"
        onClick={() => props.onOpen()}
      >
        <span class="my-2 flex min-w-0 flex-1 flex-col gap-1 text-left">
          <span class="flex min-w-0 flex-wrap items-center gap-1.5">
            <strong class="min-w-0 truncate">{props.entry.name}</strong>
            <EntryBadges entry={props.entry} />
          </span>
          <Show when={props.entry.description}>
            <span class="line-clamp-2 min-w-0 text-xs font-normal text-muted-foreground">
              {props.entry.description}
            </span>
          </Show>
          <Show when={props.entry.presence.visibleTo.length > 0}>
            <span class="text-xs font-normal text-muted-foreground">
              {harnessNames(props.entry.presence.visibleTo)}
            </span>
          </Show>
        </span>
        <ChevronRight aria-hidden="true" />
      </Button>
    </li>
  )
}

function SkillDetail(props: {
  entry: SkillInventoryEntry
  target: SkillsTarget
  client: SkillsClient
  onBack: () => void
  onPlan: (request: SkillPlanRequest) => void
}) {
  const managed = () => props.entry.presence.managedByAdea
  const installedFor = () => managedHarnessesOf(props.entry)
  const [removeFrom, setRemoveFrom] = createSignal<SkillHarness[]>(installedFor())
  const [preparing, setPreparing] = createSignal(false)
  const [failure, setFailure] = createSignal<Failure>()
  createNoticeToast(
    () => {
      const current = failure()
      return current && skillsErrorCopy(current.code, current.retryAfterMs)
    },
    { key: 'skills-update-error' }
  )
  const base = () => ({
    entryIds: [props.entry.id],
    skillScope: props.target.scope,
    ...(props.target.projectRoot ? { projectRoot: props.target.projectRoot } : {}),
  })
  const update = async () => {
    const source = updateSource(props.entry)
    if (!source) return
    setPreparing(true)
    setFailure(undefined)
    try {
      const ref = props.entry.provenance?.ref
      const preview = await props.client.preview({ source, ...(ref ? { ref } : {}) })
      props.onPlan({
        action: 'update',
        previewId: preview.previewId,
        harnesses: installedFor(),
        ...base(),
      })
    } catch (error) {
      setFailure(failureOf(error))
    } finally {
      setPreparing(false)
    }
  }
  const toggle = (harness: SkillHarness) =>
    setRemoveFrom((current) =>
      current.includes(harness) ? current.filter((item) => item !== harness) : [...current, harness]
    )

  return (
    <div class="grid min-w-0 gap-2" data-skill-detail={props.entry.name}>
      <div>
        <Button
          ref={(button) => queueMicrotask(() => button.focus())}
          variant="ghost"
          size="sm"
          onClick={() => props.onBack()}
        >
          <ArrowLeft data-icon="inline-start" aria-hidden="true" />
          Back to skills
        </Button>
      </div>
      <CatalogDetail
        title={props.entry.name}
        description={props.entry.description ?? ''}
        category={props.entry.scope === 'global' ? 'Global' : 'Project'}
        publisher={props.entry.provenance?.source ?? 'Unknown source'}
        publishedByLabel={(source) => `From ${source}`}
        badges={<EntryBadges entry={props.entry} />}
      >
        <CatalogDetailSection title="Provenance">
          <dl class="flex min-w-0 flex-col gap-1 text-xs">
            <For each={provenanceRows(props.entry)}>
              {([label, value]) => (
                <div class="flex min-w-0 gap-3">
                  <dt class="w-20 shrink-0 text-muted-foreground">{label}</dt>
                  <dd class="min-w-0 break-all">{value}</dd>
                </div>
              )}
            </For>
          </dl>
        </CatalogDetailSection>
        <CatalogDetailSection title="Location">
          <code class="text-xs break-all">{props.entry.realPath}</code>
          <For each={props.entry.linkPaths.filter((path) => path !== props.entry.realPath)}>
            {(path) => <code class="text-xs break-all text-muted-foreground">{path}</code>}
          </For>
        </CatalogDetailSection>
        <Show when={props.entry.presence.visibleTo.length > 0}>
          <CatalogDetailSection title="Read by">
            <span class="text-sm">{harnessNames(props.entry.presence.visibleTo)}</span>
          </CatalogDetailSection>
        </Show>
        <Show
          when={managed()}
          fallback={
            <CatalogDetailSection title="Changes">
              <p class="text-sm text-muted-foreground">
                Found on this computer. ADEA leaves it as it is.
              </p>
              <Show when={canAdopt(props.entry)}>
                <div>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() =>
                      props.onPlan({ action: 'adopt', harnesses: installedFor(), ...base() })
                    }
                  >
                    Adopt
                  </Button>
                </div>
              </Show>
            </CatalogDetailSection>
          }
        >
          <CatalogDetailSection title="Changes">
            <div role="group" aria-label="Remove from" class="flex flex-wrap gap-3">
              <For each={installedFor()}>
                {(harness) => (
                  <Checkbox
                    label={SKILL_HARNESS_LABELS[harness]}
                    checked={removeFrom().includes(harness)}
                    onChange={() => toggle(harness)}
                  />
                )}
              </For>
            </div>
            <div class="flex flex-wrap gap-2">
              <Show when={updateSource(props.entry)}>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  // Not `disabled`: it keeps the keyboard focus it was pressed with.
                  aria-disabled={preparing() ? 'true' : undefined}
                  onClick={() => {
                    if (!preparing()) void update()
                  }}
                >
                  <Show when={preparing()}>
                    <Spinner size="inline" label={false} />
                  </Show>
                  Update
                </Button>
              </Show>
              <Button
                type="button"
                variant="destructive"
                size="sm"
                disabled={removeFrom().length === 0}
                onClick={() =>
                  props.onPlan({ action: 'remove', harnesses: removeFrom(), ...base() })
                }
              >
                Remove
              </Button>
            </div>
          </CatalogDetailSection>
        </Show>
      </CatalogDetail>
    </div>
  )
}

export default function SkillsInstalledPane(props: {
  client: SkillsClient
  target: SkillsTarget
  /** Bumped after a change is applied. */
  version: number
  onPlan: (request: SkillPlanRequest) => void
}) {
  const [rescans, setRescans] = createSignal(0)
  const [snapshot] = createAsyncResource(
    () => ({ ...props.target, version: props.version, rescans: rescans() }),
    (key) =>
      props.client.inventory({
        scopes: [key.scope],
        ...(key.projectRoot ? { projectRoot: key.projectRoot } : {}),
        refresh: key.version > 0 || key.rescans > 0,
      })
  )
  const [openedId, setOpenedId] = createSignal<string>()
  // A rescan or applied change can drop the opened skill; the list shows again.
  const opened = () => snapshot.latest?.entries.find((entry) => entry.id === openedId())
  createEffect(
    () => [props.target.scope, props.target.projectRoot],
    () => setOpenedId(undefined),
    { defer: true }
  )
  let pane: HTMLDivElement | undefined
  /** Back to the list, on the skill that was open. */
  const back = () => {
    const id = openedId()
    setOpenedId(undefined)
    flush()
    if (id) pane?.querySelector<HTMLElement>(`[data-skill-entry-id="${CSS.escape(id)}"]`)?.focus()
  }
  const groups = () => groupSkillEntries(snapshot.latest?.entries ?? [])
  // A rescan that fails over a list already shown is a toast; with no list, the pane says why.
  createNoticeToast(
    () =>
      snapshot.error && snapshot.latest
        ? skillsErrorCopy(failureOf(snapshot.error).code)
        : undefined,
    { key: 'skills-inventory-error' }
  )

  return (
    <div
      ref={(element) => (pane = element)}
      class="@container flex min-w-0 flex-col gap-2"
      data-skills-installed
    >
      <Show
        when={opened()}
        fallback={
          <>
            <div class="flex min-w-0 items-center justify-end gap-2">
              <ActionButton
                type="button"
                variant="ghost"
                size="icon-sm"
                tooltip="Rescan"
                aria-label="Rescan installed skills"
                disabled={snapshot.loading}
                onClick={() => setRescans((value) => value + 1)}
              >
                <RefreshCw aria-hidden="true" />
              </ActionButton>
            </div>
            <Show
              when={snapshot.latest}
              fallback={
                <Show
                  when={!snapshot.error}
                  fallback={
                    <Empty>
                      <EmptyHeader>
                        <EmptyDescription>
                          {skillsErrorCopy(failureOf(snapshot.error).code)}
                        </EmptyDescription>
                      </EmptyHeader>
                    </Empty>
                  }
                >
                  <LoadingSkeleton label="Loading skills" count={4} />
                </Show>
              }
            >
              {(current) => (
                <Show
                  when={groups().length > 0}
                  fallback={<EmptyDescription role="status">No skills installed.</EmptyDescription>}
                >
                  <Show when={current().truncated}>
                    <p class="text-xs text-muted-foreground">
                      Some folders were too large to read.
                    </p>
                  </Show>
                  <For each={groups()}>
                    {(group) => (
                      <section
                        aria-label={`${group.title} skills`}
                        data-skill-group={group.id}
                        class="flex min-w-0 flex-col gap-2"
                      >
                        <h3 class="text-2xs font-semibold tracking-wider text-muted-foreground uppercase">
                          {group.title}
                        </h3>
                        <ul class="grid min-w-0 grid-cols-1 gap-2 @lg:grid-cols-2 @3xl:grid-cols-3">
                          <For each={group.entries}>
                            {(entry) => (
                              <SkillRow entry={entry} onOpen={() => setOpenedId(entry.id)} />
                            )}
                          </For>
                        </ul>
                      </section>
                    )}
                  </For>
                </Show>
              )}
            </Show>
          </>
        }
      >
        {(entry) => (
          <SkillDetail
            entry={entry()}
            target={props.target}
            client={props.client}
            onBack={back}
            onPlan={props.onPlan}
          />
        )}
      </Show>
    </div>
  )
}
