/*
 * New pull request and Git providers dialogs.
 *
 * New pull request opens a draft first (the repository policy default),
 * then applies what the dialog asked for: ready for review, reviewers and
 * labels, and merge when ready. A step that fails after the pull request
 * exists is reported without undoing the creation.
 *
 * Git providers reflects how Adea actually authenticates: GitHub through the
 * `gh` CLI's credential store and GitLab through `glab`'s. Adea stores no
 * provider token.
 */
import type { GitHubAccount, GitHubBranch, GitHubMergeMethod } from '@adea-ai/types/dev-runtime'
import { createNoticeToast } from '@adea-ai/app-ui/lib/notify'
import { ActionButton } from '@adea-ai/ui/components/composites/action-button'
import { Button } from '@adea-ai/ui/components/ui/button'
import { Spinner } from '@adea-ai/ui/components/ui/spinner'
import { FormField } from '@adea-ai/ui/components/ui/field'
import { Input } from '@adea-ai/ui/components/ui/input'
import { ModalDialog } from '@adea-ai/ui/components/ui/modal-dialog'
import { NativeSelect } from '@adea-ai/ui/components/ui/native-select'
import { StatusChip } from '@adea-ai/ui/components/ui/status-chip'
import { Switch } from '@adea-ai/ui/components/ui/switch'
import { Textarea } from '@adea-ai/ui/components/ui/textarea'
import { writeClipboardText } from '@adea-ai/ui/lib/clipboard'
import { ArrowLeft, Copy } from '@lucide/solid'
import { For, Show, createEffect, createSignal, onCleanup, untrack } from 'solid-js'
import { type JSX } from '@solidjs/web'

import { createReadResource } from '../resource'
import { errorText, type ScmClient } from '../client'
import { plural } from '../model/format'
import { mergeWhenReadyCopy, preferredMethod } from '../model/merge-dock'
import { providerLabel, termsFor, type ScmProvider } from '../model/types'
import { createUnsentText } from '../model/unsent'
import type { AccountState } from '../state'
import { ChangeCounts } from './bits'
import { GitHostMark } from './host-mark'
import { Picker, labelLoader, peopleLoader } from './picker'

/** A readable default title from a branch name: `agent/juno/fix-login` → "Fix login". */
function titleFromBranch(branch: string): string {
  const leaf = branch.split('/').at(-1) ?? branch
  const words = leaf.replace(/[-_]+/g, ' ').trim()
  return words.length > 0 ? words.charAt(0).toUpperCase() + words.slice(1) : branch
}

export function NewPullRequestDialog(props: {
  open: boolean
  repoId: string
  repoLabel: string
  defaultBranch?: string
  headRef?: string
  /** The merge method the viewer last chose, in any repository. */
  mergeMethod?: GitHubMergeMethod
  /** The methods this repository allows, once a pull request of it has told them. */
  mergeMethods?: readonly GitHubMergeMethod[]
  viewer?: string
  /** Where the pull request is created: GitHub or GitLab. */
  providerName: string
  /** The host's provider, which names the change (pull or merge request). */
  provider?: ScmProvider
  client: ScmClient
  onClose(): void
  onCreated(pullRequestId: string): void
  notify(message: string, tone?: 'success' | 'error'): void
}): JSX.Element {
  const terms = () => termsFor(props.provider)
  const [base, setBase] = createSignal('')
  const [head, setHead] = createSignal('')
  const [title, setTitle] = createSignal('')
  const [titleEdited, setTitleEdited] = createSignal(false)
  // Kept while the window lives, so closing the dialog by accident does not lose it.
  const body = createUnsentText(untrack(() => `new:${props.repoId}`))
  const [reviewers, setReviewers] = createSignal<readonly string[]>([])
  const [labels, setLabels] = createSignal<readonly string[]>([])
  const [draft, setDraft] = createSignal(true)
  const [autoMerge, setAutoMerge] = createSignal(false)
  const [creating, setCreating] = createSignal(false)
  const [failure, setFailure] = createSignal<string>()
  createNoticeToast(failure, { key: 'scm-new-pull-request' })

  const [branches] = createReadResource(
    () => (props.open ? props.repoId : undefined),
    (repoId) => props.client.branches(repoId)
  )
  createEffect(
    () => [props.open, branches()] as const,
    ([open, list]) => {
      if (!open || !list) return
      // The defaults are read as the list lands, not followed.
      untrack(() => {
        const defaultBranch =
          props.defaultBranch ??
          list.find((branch) => branch.name === 'main')?.name ??
          list[0]?.name ??
          ''
        if (!base()) setBase(defaultBranch)
        if (!head())
          setHead(
            props.headRef ??
              list.find((branch: GitHubBranch) => branch.name !== defaultBranch)?.name ??
              ''
          )
      })
    }
  )
  createEffect(
    () => props.open,
    (open) => {
      if (open) return
      setBase('')
      setHead('')
      setTitle('')
      setTitleEdited(false)
      setReviewers([])
      setLabels([])
      setDraft(true)
      setAutoMerge(false)
      setFailure(undefined)
    }
  )
  createEffect(
    () => (!titleEdited() && head() ? titleFromBranch(head()) : undefined),
    (branchTitle) => {
      if (branchTitle !== undefined) setTitle(branchTitle)
    }
  )

  const [compare] = createReadResource(
    () =>
      props.open && base() && head() && base() !== head()
        ? { base: base(), head: head() }
        : undefined,
    (source) => props.client.compare(props.repoId, source.base, source.head),
    { identity: (source) => `${source.base}\n${source.head}` }
  )

  const options = () =>
    (branches() ?? []).map((branch) => ({ value: branch.name, label: branch.name }))
  const canCreate = () =>
    !creating() &&
    base().length > 0 &&
    head().length > 0 &&
    base() !== head() &&
    title().trim().length > 0 &&
    compare()?.aheadBy !== 0

  const create = async () => {
    setCreating(true)
    setFailure(undefined)
    let created: string | undefined
    try {
      const pr = await props.client.createPullRequest(
        props.repoId,
        head(),
        base(),
        title().trim(),
        body.text()
      )
      created = pr.id
      body.set('')
      const followUps: string[] = []
      if (!draft())
        await props.client
          .update(pr.id, { draft: false })
          .catch((error) => followUps.push(`ready for review (${errorText(error)})`))
      if (reviewers().length > 0 || labels().length > 0)
        await props.client
          .metadataUpdate(pr.id, {
            ...(reviewers().length > 0 ? { reviewers: { add: [...reviewers()], remove: [] } } : {}),
            ...(labels().length > 0 ? { labels: { add: [...labels()], remove: [] } } : {}),
          })
          .catch((error) => followUps.push(`reviewers and labels (${errorText(error)})`))
      if (!draft() && autoMerge())
        // Reading the head is part of the step: its failure is reported with it.
        await props.client
          .summary(pr.id, true)
          .then((summary) =>
            props.client.autoMerge(
              pr.id,
              summary.headSha,
              true,
              preferredMethod(summary.mergeMethods, props.mergeMethod)
            )
          )
          .catch((error) => followUps.push(`merge when ready (${errorText(error)})`))
      props.notify(
        pr.reconciled
          ? `Opened the existing ${terms().noun}.`
          : followUps.length > 0
            ? `${terms().Noun} created, but some settings did not apply: ${followUps.join('; ')}.`
            : `${terms().Noun} created.`,
        followUps.length > 0 ? 'error' : 'success'
      )
      props.onCreated(pr.id)
    } catch (error) {
      if (created) props.onCreated(created)
      else setFailure(errorText(error))
    } finally {
      setCreating(false)
    }
  }

  return (
    <ModalDialog
      open={props.open}
      // Closing unmounts the dialog, and what the creation reports would be lost with it.
      onClose={() => !creating() && props.onClose()}
      title={`New ${terms().noun}`}
      description={props.repoLabel}
      class="max-h-full overflow-y-auto"
    >
      <div class="dev-scm-form">
        <div class="dev-scm-form__branches">
          <FormField label="Into" controlId="dev-scm-new-base">
            {/* w-full: the FormField column stretches the wrapper, and without
               a filling select the intrinsic-width box strands the absolute
               chevron outside it on short branch lists. The published
               NativeSelect owns this seam — its select carries no w-full — so
               consumers stretch it until the component does. */}
            <NativeSelect
              class="w-full"
              id="dev-scm-new-base"
              value={base()}
              options={options()}
              disabled={branches.loading}
              onChange={(event) => setBase(event.currentTarget.value)}
            />
          </FormField>
          <ArrowLeft class="mb-2 size-5" aria-hidden="true" />
          <FormField label="From" controlId="dev-scm-new-head">
            <NativeSelect
              class="w-full"
              id="dev-scm-new-head"
              value={head()}
              options={options()}
              disabled={branches.loading}
              onChange={(event) => setHead(event.currentTarget.value)}
            />
          </FormField>
        </div>
        <div class="dev-scm-summary" role="status" aria-live="polite">
          <Show
            // A pair that is not compared keeps the last answer, which is about other branches.
            when={base() !== head() && compare()}
            fallback={
              <span class="dev-scm-caption">
                {branches.error ? (
                  `Branches could not be loaded: ${errorText(branches.error)}`
                ) : base() && head() && base() === head() ? (
                  'Choose two different branches.'
                ) : compare.loading ? (
                  <Spinner size="inline" label="Comparing branches" />
                ) : compare.error ? (
                  errorText(compare.error)
                ) : (
                  'Choose the branches to compare.'
                )}
              </span>
            }
          >
            {(result) => (
              <>
                <StatusChip
                  tone={
                    result().aheadBy === 0
                      ? 'neutral'
                      : result().behindBy > 0
                        ? 'warning'
                        : 'success'
                  }
                  label={
                    result().aheadBy === 0
                      ? 'Nothing to merge'
                      : result().behindBy > 0
                        ? `${result().behindBy} behind ${base()}`
                        : `Up to date with ${base()}`
                  }
                />
                <span class="dev-scm-caption flex-1">
                  {plural(result().commitCount, 'commit')} · {plural(result().changedFiles, 'file')}
                </span>
                <ChangeCounts additions={result().additions} deletions={result().deletions} />
              </>
            )}
          </Show>
        </div>
        <FormField label="Title" controlId="dev-scm-new-title">
          <Input
            id="dev-scm-new-title"
            value={title()}
            maxlength={256}
            onInput={(event) => {
              setTitle(event.currentTarget.value)
              setTitleEdited(true)
            }}
          />
        </FormField>
        <FormField label="Description" controlId="dev-scm-new-body">
          <Textarea
            id="dev-scm-new-body"
            rows={5}
            value={body.text()}
            onInput={(event) => body.set(event.currentTarget.value)}
          />
        </FormField>
        <div class="dev-scm-form__grid">
          <FormField label="Reviewers" group>
            <Picker
              noun="reviewers"
              searchLabel="Search people"
              trigger="field"
              selected={reviewers()}
              load={peopleLoader(
                (query) => props.client.assignableUsers(props.repoId, query),
                props.viewer
              )}
              onToggle={(value, add) =>
                setReviewers((current) =>
                  add ? [...current, value] : current.filter((item) => item !== value)
                )
              }
            />
          </FormField>
          <FormField label="Labels" group>
            <Picker
              noun="labels"
              searchLabel="Filter labels"
              trigger="field"
              selected={labels()}
              load={labelLoader(() => props.client.labels(props.repoId))}
              onToggle={(value, add) =>
                setLabels((current) =>
                  add ? [...current, value] : current.filter((item) => item !== value)
                )
              }
            />
          </FormField>
        </div>
        <Switch
          checked={draft()}
          onChange={(value: boolean) => {
            setDraft(value)
            if (value) setAutoMerge(false)
          }}
          label="Open as draft"
          description="Reviewers are not notified until you mark it ready."
        />
        <Switch
          checked={autoMerge()}
          disabled={draft()}
          onChange={setAutoMerge}
          label="Merge when ready"
          description={
            draft()
              ? `Available once the ${terms().noun} is not a draft.`
              : mergeWhenReadyCopy(
                  props.mergeMethods && preferredMethod(props.mergeMethods, props.mergeMethod)
                )
          }
        />
        <div class="dev-scm-form__footer">
          <span class="dev-scm-caption flex-1">
            Creates the {terms().noun} on {props.providerName}.
          </span>
          <Button
            type="button"
            variant="ghost"
            disabled={creating()}
            onClick={() => {
              body.set('')
              props.onClose()
            }}
          >
            Cancel
          </Button>
          <ActionButton
            type="button"
            busy={creating()}
            busyLabel="Creating"
            disabled={!canCreate()}
            onClick={() => void create()}
          >
            Create {terms().noun}
          </ActionButton>
        </div>
      </div>
    </ModalDialog>
  )
}

type ProviderRow = Readonly<{
  provider: ScmProvider
  cli: string
  login: string
}>

const PROVIDER_ROWS: readonly ProviderRow[] = [
  { provider: 'github', cli: 'GitHub CLI', login: 'gh auth login' },
  { provider: 'gitlab', cli: 'GitLab CLI', login: 'glab auth login' },
]

function ProviderAccountRow(props: {
  row: ProviderRow
  account: AccountState
  /** The last settled account, kept across a check so the row renders
   *  through it in place: the chip, caption, and control announce the check
   *  while the sign-in help beneath them stays mounted instead of vanishing
   *  and returning — a teardown the eye reads as the menu flickering. */
  settled: AccountState | undefined
  projectCount: number
  checking: boolean
  onCheck(): void
}): JSX.Element {
  const [copied, setCopied] = createSignal(false)
  const [copyError, setCopyError] = createSignal('')
  let copyGeneration = 0
  let copiedTimer: ReturnType<typeof setTimeout> | undefined
  onCleanup(() => {
    copyGeneration++
    clearTimeout(copiedTimer)
  })
  const name = () => providerLabel[props.row.provider]
  const connected = (): GitHubAccount | undefined =>
    props.settled?.status === 'connected' ? props.settled.account : undefined
  const copy = () => {
    const generation = ++copyGeneration
    clearTimeout(copiedTimer)
    setCopied(false)
    setCopyError('')
    void writeClipboardText(props.row.login).then(
      () => {
        if (generation !== copyGeneration) return
        setCopied(true)
        copiedTimer = setTimeout(() => setCopied(false), 2000)
      },
      () => {
        if (generation !== copyGeneration) return
        setCopyError('Command could not be copied.')
      }
    )
  }
  return (
    <>
      <div class="dev-scm-card">
        <div class="dev-scm-provider-row">
          <span class="dev-scm-mark" aria-hidden="true">
            <GitHostMark host={props.row.provider} class="size-6" />
          </span>
          <div class="dev-scm-provider-row__text">
            <span class="font-medium">{name()}</span>
            <span class="dev-scm-caption">
              <Show
                when={connected()}
                fallback={
                  props.account.status === 'loading' ? (
                    <Spinner size="inline" label={`Checking the ${props.row.cli}`} />
                  ) : props.settled?.status === 'disconnected' ? (
                    props.settled.reason
                  ) : (
                    ''
                  )
                }
              >
                {(account) =>
                  `Signed in as ${account().login} on ${account().host} · ${plural(props.projectCount, 'project')}`
                }
              </Show>
            </span>
          </div>
          <StatusChip
            tone={
              connected() ? 'success' : props.account.status === 'loading' ? 'unknown' : 'warning'
            }
            label={
              connected()
                ? 'Connected'
                : props.account.status === 'loading'
                  ? 'Checking'
                  : 'Not connected'
            }
          />
          <ActionButton
            type="button"
            variant="outline"
            busy={props.checking}
            busyLabel="Checking"
            aria-label={`Check ${name()} again`}
            onClick={() => props.onCheck()}
          >
            Check again
          </ActionButton>
        </div>
      </div>
      <Show when={props.settled?.status === 'disconnected'}>
        <div class="dev-scm-summary">
          <span class="dev-scm-caption flex-1">
            ADEA uses the {props.row.cli}'s sign-in and never stores a {name()} token. Install the{' '}
            {props.row.cli}, then run this in a terminal:
          </span>
          <span class="dev-scm-owner">{props.row.login}</span>
          <ActionButton
            type="button"
            variant="ghost"
            size="icon-sm"
            tooltip={copied() ? 'Copied' : 'Copy the command'}
            aria-label={`${copied() ? 'Copied' : 'Copy'} ${props.row.login}`}
            onClick={copy}
          >
            <Copy aria-hidden="true" />
          </ActionButton>
          <span class="dev-scm-caption" role="status">
            {copyError()}
            <Show when={copied()}>
              <span class="sr-only">Command copied.</span>
            </Show>
          </span>
        </div>
      </Show>
    </>
  )
}

export function ProvidersDialog(props: {
  open: boolean
  accounts: Readonly<Record<ScmProvider, AccountState>>
  /** Last settled account per provider; rows render through a check from
   *  this so a re-check never rebuilds the dialog. */
  settledAccounts: Readonly<Record<ScmProvider, AccountState | undefined>>
  projectCounts: Readonly<Record<ScmProvider, number>>
  onCheck(provider: ScmProvider): void
  onClose(): void
}): JSX.Element {
  return (
    <ModalDialog
      open={props.open}
      onClose={() => props.onClose()}
      title="Git providers"
      description="Checks the CLI sign-in ADEA uses for pull and merge requests."
      class="max-h-full overflow-y-auto"
    >
      <div class="dev-scm-form">
        <For each={PROVIDER_ROWS}>
          {(row) => (
            <ProviderAccountRow
              row={row}
              account={props.accounts[row.provider]}
              settled={props.settledAccounts[row.provider]}
              projectCount={props.projectCounts[row.provider]}
              checking={props.accounts[row.provider].status === 'loading'}
              onCheck={() => props.onCheck(row.provider)}
            />
          )}
        </For>
        <p class="dev-scm-caption">Projects with a GitHub or GitLab origin show up here.</p>
        <div class="dev-scm-form__footer">
          <span class="flex-1" />
          <Button type="button" variant="secondary" onClick={() => props.onClose()}>
            Done
          </Button>
        </div>
      </div>
    </ModalDialog>
  )
}
