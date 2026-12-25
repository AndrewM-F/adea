/*
 * Project header and pull request inbox. Inbox groups open pull requests by
 * what each needs next; All open, Merged and Closed are flat lists. Filters
 * narrow by text, author, reviewer, label, and agent authorship. Each row's
 * single action routes or opens the matching confirmation.
 */
import { MenuSearch } from '@adea-ai/app-ui/components/menu-search'
import { cn } from '@adea-ai/app-ui/lib/utils'
import { Badge } from '@adea-ai/ui/components/ui/badge'
import { ActionButton } from '@adea-ai/ui/components/composites/action-button'
import { Button } from '@adea-ai/ui/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from '@adea-ai/ui/components/ui/dropdown-menu'
import { Input } from '@adea-ai/ui/components/ui/input'
import { Switch } from '@adea-ai/ui/components/ui/switch'
import { Tabs, TabsList, TabsTrigger } from '@adea-ai/ui/components/ui/tabs'
import { Heading, Text } from '@adea-ai/ui/components/ui/typography'
import {
  ChevronDown,
  GitBranch,
  GitMerge,
  GitPullRequest,
  GitPullRequestClosed,
  GitPullRequestDraft,
  Plus,
  type LucideIcon,
} from '@lucide/solid'
import { For, Show, createMemo, createSignal } from 'solid-js'
import { type JSX } from '@solidjs/web'
import { Dynamic } from '@solidjs/web'

import { createReadResource } from '../resource'
import { errorText, readRequestPages } from '../client'
import { prRef, relativeTime, shortSha } from '../model/format'
import {
  classifyPullRequest,
  filterOptions,
  filterPullRequests,
  groupInbox,
  needsViewer,
  rowActionLabel,
  type InboxFilter,
  type InboxGroup,
  type InboxScope,
} from '../model/inbox'
import { keepEqual } from '../model/keep-equal'
import { checksFacet, reviewFacet } from '../model/status'
import type { TreeProject } from '../model/tree'
import { termsFor, type PullRequestView, type RowAction } from '../model/types'
import type { SourceControlState } from '../state'
import type { AppActions } from './actions'
import { ChangeCounts, FacetChip, LoadingRows, Person, RollupChip, StateMessage } from './bits'

const actionVariant: Record<RowAction, 'success' | 'outline' | 'ghost'> = {
  merge: 'success',
  review: 'outline',
  update_branch: 'outline',
  open: 'outline',
  open_session: 'ghost',
}

function PullRequestRow(props: {
  pr: PullRequestView
  action?: RowAction
  state: SourceControlState
  actions: AppActions
}): JSX.Element {
  const updated = () => {
    if (props.pr.state === 'merged' && props.pr.mergedAt)
      return `Merged ${relativeTime(props.pr.mergedAt, props.state.tick())}`
    if (props.pr.state === 'closed' && props.pr.closedAt)
      return `Closed ${relativeTime(props.pr.closedAt, props.state.tick())}`
    return `Updated ${relativeTime(props.pr.updatedAt, props.state.tick())}`
  }
  // The row's state mark: one 20px icon for the first grid column, with the
  // icon and colour the pull request's actual state carries — merged rows are
  // not open rows, and a closed row is not a green open icon.
  const stateMark = createMemo(() => {
    const pr = props.pr
    // Open drafts only, as on the pull request's own page: a draft can be closed.
    if (pr.draft && pr.state === 'open')
      return {
        Icon: GitPullRequestDraft as LucideIcon,
        class: 'dev-scm-row__icon--draft',
        label: 'Draft',
      }
    if (pr.state === 'merged')
      return { Icon: GitMerge as LucideIcon, class: 'dev-scm-row__icon--merged', label: 'Merged' }
    if (pr.state === 'closed')
      return {
        Icon: GitPullRequestClosed as LucideIcon,
        class: 'dev-scm-row__icon--closed',
        label: 'Closed',
      }
    return { Icon: GitPullRequest as LucideIcon, class: 'dev-scm-row__icon--open', label: 'Open' }
  })
  const run = () => {
    const pr = props.pr
    switch (props.action ?? 'open') {
      case 'open_session':
        if (pr.session) props.actions.openSession(pr.session)
        else props.actions.openPullRequest(pr)
        return
      case 'review':
        props.actions.openPullRequest(pr, 'files')
        return
      case 'merge':
        props.actions.requestMerge(pr)
        return
      case 'update_branch':
        props.actions.requestUpdateBranch(pr, 'merge')
        return
      default:
        props.actions.openPullRequest(pr)
    }
  }
  return (
    <div class="dev-scm-row" data-pr={props.pr.number} data-pr-id={props.pr.id}>
      <Dynamic
        component={stateMark().Icon}
        class={cn('size-5', stateMark().class)}
        aria-label={stateMark().label}
      />
      <div class="dev-scm-row__main">
        {/* Quiet title text, like every other list row: the row's action
            button is its one coloured control. */}
        <Button
          type="button"
          variant="ghost"
          size="sm"
          class="-ms-2 h-auto max-w-full justify-start"
          onClick={() => props.actions.openPullRequest(props.pr)}
        >
          <span class="dev-scm-truncate" title={props.pr.title}>
            {props.pr.title}
          </span>
          <span class="dev-scm-muted">{prRef(props.pr)}</span>
        </Button>
        <span class="dev-scm-row__meta">
          <Person actor={props.pr.author} agent={props.pr.authorIsAgent} />
          <span aria-hidden="true">·</span>
          <span class="dev-scm-mono dev-scm-truncate">{props.pr.headRef}</span>
          <span aria-hidden="true">·</span>
          <span class="whitespace-nowrap">{updated()}</span>
        </span>
      </div>
      <span class="dev-scm-row__facet">
        <FacetChip facet={checksFacet(props.pr.checks)} />
      </span>
      <span class="dev-scm-row__facet">
        <FacetChip facet={reviewFacet(props.pr)} />
      </span>
      <span class="dev-scm-row__numbers">
        <ChangeCounts additions={props.pr.additions} deletions={props.pr.deletions} />
      </span>
      <div class="dev-scm-row__action">
        <Show when={props.action}>
          {(action) => (
            <Button
              type="button"
              size="sm"
              variant={actionVariant[action()]}
              aria-label={`${rowActionLabel[action()]}: ${props.pr.title}`}
              onClick={run}
            >
              {rowActionLabel[action()]}
            </Button>
          )}
        </Show>
      </div>
    </div>
  )
}

function FilterMenu(props: {
  label: string
  value?: string
  options: readonly string[]
  onChange(value: string | undefined): void
}): JSX.Element {
  const optionLabel = (option: string) => option || `Any ${props.label.toLowerCase()}`
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        as={Button}
        type="button"
        variant="outline"
        size="sm"
        disabled={props.options.length === 0 && props.value === undefined}
      >
        {props.value ? `${props.label}: ${props.value}` : props.label}
        <ChevronDown aria-hidden="true" />
      </DropdownMenuTrigger>
      <DropdownMenuContent hideArrow>
        <MenuSearch items={['', ...props.options]} text={optionLabel}>
          {(shown) => (
            <DropdownMenuRadioGroup
              value={props.value ?? ''}
              onChange={(value: unknown) =>
                props.onChange(value === '' || typeof value !== 'string' ? undefined : value)
              }
            >
              <For each={shown()}>
                {(option) => (
                  <DropdownMenuRadioItem value={option} closeOnSelect>
                    {optionLabel(option)}
                  </DropdownMenuRadioItem>
                )}
              </For>
            </DropdownMenuRadioGroup>
          )}
        </MenuSearch>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

export function ProjectInbox(props: {
  project: TreeProject
  state: SourceControlState
  actions: AppActions
}): JSX.Element {
  // Held by the app's state: opening a pull request takes this list off the screen.
  const view = () => props.state.inboxView(props.project.repoId)
  const scope = () => view().scope
  const setScope = (next: InboxScope) =>
    props.state.setInboxView(props.project.repoId, { scope: next, historyPages: 1 })
  const filter = () => view().filter
  const setFilter = (update: (current: InboxFilter) => InboxFilter) =>
    props.state.setInboxView(props.project.repoId, { filter: update(filter()) })
  const entry = () => props.state.pulls().get(props.project.repoId)
  const terms = () => termsFor(props.project.provider)
  const meta = () => props.state.repoMeta().get(props.project.repoId)
  const open = () => props.state.openPulls(props.project.repoId)

  const [history, { refetch: refetchHistory }] = createReadResource(
    () =>
      scope() === 'merged' || scope() === 'closed'
        ? { repoId: props.project.repoId, state: scope(), pages: view().historyPages }
        : undefined,
    async (source) => {
      const { items, more } = await readRequestPages(
        props.state.client,
        source.repoId,
        source.state as 'merged' | 'closed',
        source.pages
      )
      return { items: items.map((pr) => props.state.link(pr)), more }
    },
    { identity: (source) => `${source.repoId}\n${source.state}` }
  )

  const filtering = () => {
    const { text, author, reviewer, label, agentsOnly } = filter()
    return Boolean(text || author || reviewer || label || agentsOnly)
  }
  const past = () => scope() === 'merged' || scope() === 'closed'
  const scoped = () => (past() ? (history()?.items ?? []) : open())
  const [readingOlder, setReadingOlder] = createSignal(false)
  /** Older ones the provider holds and this list does not. */
  const older = () => (past() ? history()?.more : entry()?.more) === true
  const showOlder = async () => {
    if (past()) {
      props.state.setInboxView(props.project.repoId, { historyPages: view().historyPages + 1 })
      return
    }
    setReadingOlder(true)
    try {
      await props.state.loadOlder(props.project.repoId)
    } finally {
      setReadingOlder(false)
    }
  }
  const listed = createMemo(() => filterPullRequests(scoped(), filter()))
  const options = createMemo(() => filterOptions(scoped()))
  // Kept where unchanged: rebuilt groups and rows redrew every row on each
  // sync of any repository and each filter keystroke.
  const groups = createMemo<readonly InboxGroup[] | undefined>((previous) =>
    keepEqual(
      previous,
      groupInbox(listed(), (pr) => props.state.viewerFor(pr.id))
    )
  )

  return (
    <>
      <div class="dev-scm-header">
        <div class="dev-scm-header__row">
          <Heading
            as="h1"
            size="section"
            data-scm-title=""
            title={`${props.project.owner} / ${props.project.name}`}
          >
            <span class="dev-scm-header__owner">{props.project.owner} / </span>
            {props.project.name}
          </Heading>
          <Show when={meta()}>
            {(repository) => (
              <>
                <Badge variant="outline" size="sm">
                  <GitBranch aria-hidden="true" />
                  <span class="dev-scm-truncate" title={repository().defaultBranch}>
                    {repository().defaultBranch}
                  </span>
                </Badge>
                <Show when={repository().defaultBranchHead}>
                  {(head) => (
                    <>
                      <RollupChip state={head().checks} subject={repository().defaultBranch} />
                      <span class="dev-scm-mono dev-scm-muted">{shortSha(head().sha)}</span>
                    </>
                  )}
                </Show>
              </>
            )}
          </Show>
          <span class="dev-scm-spacer" />
          <Button type="button" onClick={() => props.actions.newPullRequest(props.project.repoId)}>
            <Plus aria-hidden="true" />
            New {terms().noun}
          </Button>
        </div>
      </div>

      <div class="dev-scm-toolbar">
        <Tabs value={scope()} onChange={(value) => setScope(value as InboxScope)}>
          <TabsList appearance="segmented" scrollable aria-label={`${terms().Noun} scope`}>
            <TabsTrigger appearance="segmented" value="inbox">
              Inbox
            </TabsTrigger>
            <TabsTrigger appearance="segmented" value="open">
              All open
            </TabsTrigger>
            <TabsTrigger appearance="segmented" value="merged">
              Merged
            </TabsTrigger>
            <TabsTrigger appearance="segmented" value="closed">
              Closed
            </TabsTrigger>
          </TabsList>
        </Tabs>
        <Input
          type="search"
          class="w-full max-w-70"
          placeholder="Filter by title, branch or number"
          aria-label={`Filter ${terms().nouns}`}
          value={filter().text}
          onInput={(event) =>
            setFilter((current) => ({ ...current, text: event.currentTarget.value }))
          }
        />
        <FilterMenu
          label="Author"
          {...(filter().author ? { value: filter().author } : {})}
          options={options().authors}
          onChange={(author) => setFilter((current) => ({ ...current, author }))}
        />
        <FilterMenu
          label="Reviewer"
          {...(filter().reviewer ? { value: filter().reviewer } : {})}
          options={options().reviewers}
          onChange={(reviewer) => setFilter((current) => ({ ...current, reviewer }))}
        />
        <FilterMenu
          label="Label"
          {...(filter().label ? { value: filter().label } : {})}
          options={options().labels}
          onChange={(label) => setFilter((current) => ({ ...current, label }))}
        />
        <span class="dev-scm-spacer" />
        <Switch
          checked={filter().agentsOnly}
          onChange={(agentsOnly: boolean) => setFilter((current) => ({ ...current, agentsOnly }))}
          label="Opened by agents only"
        />
      </div>

      <div class="dev-scm__scroll">
        <Show when={entry()?.error && scope() !== 'merged' && scope() !== 'closed'}>
          <StateMessage title={`${terms().Nouns} could not be loaded`} description={entry()?.error}>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => void props.state.loadRepo(props.project.repoId)}
            >
              Try again
            </Button>
          </StateMessage>
        </Show>
        <Show
          when={past() ? !history.loading || history() !== undefined : entry() !== undefined}
          fallback={<LoadingRows label={`Loading ${terms().nouns}`} />}
        >
          <Show when={history.error && (scope() === 'merged' || scope() === 'closed')}>
            <StateMessage
              title={`${terms().Nouns} could not be loaded`}
              description={errorText(history.error)}
            >
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => void refetchHistory()}
              >
                Try again
              </Button>
            </StateMessage>
          </Show>
          <Show
            when={listed().length > 0}
            fallback={
              <Show
                when={
                  scope() === 'merged' || scope() === 'closed' ? !history.error : !entry()?.error
                }
              >
                <StateMessage
                  title={
                    filtering()
                      ? `No ${terms().nouns} match these filters`
                      : scope() === 'merged'
                        ? `No merged ${terms().nouns}`
                        : scope() === 'closed'
                          ? `No closed ${terms().nouns}`
                          : `No open ${terms().nouns}`
                  }
                  description={
                    !filtering() && (scope() === 'inbox' || scope() === 'open')
                      ? 'Push a branch and open one to see it here.'
                      : undefined
                  }
                />
              </Show>
            }
          >
            <div class="dev-scm-inbox">
              <Show
                when={scope() === 'inbox'}
                fallback={
                  <div class="dev-scm-rows">
                    <For each={listed()}>
                      {(pr) => (
                        <PullRequestRow
                          pr={pr}
                          {...(pr.state === 'open'
                            ? {
                                action: classifyPullRequest(pr, props.state.viewerFor(pr.id))
                                  .action,
                              }
                            : {})}
                          state={props.state}
                          actions={props.actions}
                        />
                      )}
                    </For>
                  </div>
                }
              >
                <For each={groups() ?? []}>
                  {(group) => (
                    <section aria-labelledby={`dev-scm-group-${group.id}`}>
                      <div class="dev-scm-group__head">
                        <Heading as="h2" size="subsection" id={`dev-scm-group-${group.id}`}>
                          {group.label}
                        </Heading>
                        <span class="text-xs text-muted-foreground tabular-nums">
                          {group.items.length}
                        </span>
                        <span class="dev-scm-caption">{group.hint}</span>
                      </div>
                      <div class="dev-scm-rows">
                        <For each={group.items}>
                          {(item) => (
                            <PullRequestRow
                              pr={item.pr}
                              action={item.action}
                              state={props.state}
                              actions={props.actions}
                            />
                          )}
                        </For>
                      </div>
                    </section>
                  )}
                </For>
              </Show>
            </div>
          </Show>
          <Show when={older()}>
            <div class="flex justify-center p-4">
              <ActionButton
                type="button"
                variant="outline"
                size="sm"
                busy={readingOlder() || history.loading}
                busyLabel="Loading"
                onClick={() => void showOlder()}
              >
                Show older {terms().nouns}
              </ActionButton>
            </div>
          </Show>
        </Show>
      </div>
    </>
  )
}

/** Cross-project shortcuts: Needs you, and Ready to merge. */
export function ShortcutInbox(props: {
  id: 'needs_you' | 'ready'
  state: SourceControlState
  actions: AppActions
}): JSX.Element {
  const rows = createMemo(() =>
    props.state
      .everyOpen()
      .filter(({ pr }) =>
        props.id === 'ready'
          ? classifyPullRequest(pr, props.state.viewerFor(pr.id)).group === 'ready'
          : needsViewer(pr, props.state.viewerFor(pr.id))
      )
  )
  type ProjectGroup = { key: string; project: TreeProject; prs: PullRequestView[] }
  const byProject = createMemo<readonly ProjectGroup[] | undefined>((previous) => {
    const groups = new Map<string, ProjectGroup>()
    for (const { pr, project } of rows()) {
      const group = groups.get(project.key) ?? { key: project.key, project, prs: [] }
      group.prs.push(pr)
      groups.set(project.key, group)
    }
    // Kept where unchanged, so a sync that moved nothing redraws no row.
    return keepEqual(previous, [...groups.values()])
  })
  return (
    <>
      <div class="dev-scm-header">
        <div class="dev-scm-header__row">
          <Heading as="h1" size="section">
            {props.id === 'ready' ? 'Ready to merge' : 'Needs you'}
          </Heading>
          <span class="dev-scm-caption">
            {props.id === 'ready'
              ? 'Approved, green and up to date'
              : `Reviews for you, and your ready or blocked ${props.state.terms().short}s`}
          </span>
        </div>
      </div>
      <div class={cn('dev-scm__scroll', 'mt-3')}>
        <Show
          when={props.state.syncedAt() !== undefined || rows().length > 0}
          fallback={<LoadingRows label={`Loading ${props.state.terms().nouns}`} />}
        >
          <Show
            when={rows().length > 0}
            fallback={
              <StateMessage
                title={
                  props.id === 'ready' ? 'Nothing is ready to merge' : 'Nothing needs you right now'
                }
                description={`${props.state.terms().Nouns} appear here as their state changes.`}
              />
            }
          >
            <div class="dev-scm-inbox">
              <For each={byProject() ?? []}>
                {(group) => (
                  <section aria-label={`${group.project.owner}/${group.project.name}`}>
                    <Text as="h2" variant="overline" class="mt-2 mb-1">
                      {group.project.owner} / {group.project.name}
                    </Text>
                    <div class="dev-scm-rows">
                      <For each={group.prs}>
                        {(pr) => (
                          <PullRequestRow
                            pr={pr}
                            action={classifyPullRequest(pr, props.state.viewerFor(pr.id)).action}
                            state={props.state}
                            actions={props.actions}
                          />
                        )}
                      </For>
                    </div>
                  </section>
                )}
              </For>
            </div>
          </Show>
        </Show>
      </div>
    </>
  )
}
