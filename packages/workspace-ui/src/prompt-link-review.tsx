// The review a prompt link opens (adea#398). A link only ever becomes a draft the person reads
// first: this dialog sends nothing, clones nothing, switches no branch and changes no permission.
// A draft already in the new conversation composer is kept unless the person says otherwise. The
// project a reference names is looked up only in this window's own authorized data, and a session
// the link names opens only if the person can already see it there.
import { Button } from '@adea-ai/ui/components/ui/button'
import { ModalDialog } from '@adea-ai/ui/components/ui/modal-dialog'
import { Spinner } from '@adea-ai/ui/components/ui/spinner'
import {
  matchPromptLinkProjects,
  promptLinkRefLabel,
  promptLooksLikeCredential,
  type PromptLink,
  type PromptLinkFailure,
  type PromptLinkProjectCandidate,
  type PromptLinkResult,
} from '@adea-ai/types/prompt-link'
import { modelDisplayName } from '@adea-ai/types/model-providers'
import { workspaceStore } from '@adea-ai/state'
import { createSignal, Match, onCleanup, onSettled, Show, Switch } from 'solid-js'

import { harnessDisplayName } from './harness-mark'
import { requestNewConversation } from './new-conversation-intent'
import { NEW_CONVERSATION_DRAFT } from './new-conversation-model'
import { createStandingToast } from './standing-toast'

const FAILURES: Record<PromptLinkFailure, string> = {
  malformed: 'The link is damaged or was changed after it was made.',
  too_large: 'The link carries more than a prompt link may.',
  unsupported_version: 'The link was made by a newer ADEA. Update ADEA, then open it again.',
  hidden_characters: 'The prompt holds hidden or reordering characters, so it is not shown.',
  unrecognized_reference:
    'The link names a page ADEA does not recognize. Only GitLab and GitHub links are read.',
  credential: 'The prompt looks like it holds a credential.',
}

/** How a link's draft joins one the person already has. */
export type PromptLinkDraftChoice = 'replace' | 'append'

/** The text the composer holds after the person chose how the link's prompt joins their draft. */
export function promptLinkDraft(
  existing: string,
  prompt: string,
  choice: PromptLinkDraftChoice
): string {
  if (choice === 'replace' || existing.trim() === '') return prompt
  return `${existing.trimEnd()}\n\n${prompt}`
}

/** The new conversation draft this window holds now. */
export function currentNewConversationDraft(): string {
  return workspaceStore.getState().drafts[NEW_CONVERSATION_DRAFT] ?? ''
}

/**
 * Writes the reviewed text to the new conversation draft and asks the Agent view to show the new
 * conversation composer, where the person reads it and sends it (or not) themselves.
 */
export function openNewConversationDraft(text: string): void {
  workspaceStore.getState().setDraft(NEW_CONVERSATION_DRAFT, text)
  requestNewConversation()
}

export type PromptLinkReviewProps = Readonly<{
  result: PromptLinkResult
  /** The new conversation draft this window already holds; read from the store when absent. */
  existingDraft?: string
  /** This window's own projects and the repositories bound to them; absent where there are none. */
  loadProjects?: () => Promise<readonly PromptLinkProjectCandidate[]>
  /**
   * Puts the text in the new conversation composer. It is never sent from here. A window with no
   * new conversation composer (Octy on the web) leaves it out and offers `onOpenInDesktop`.
   */
  onUseDraft?: (text: string) => void
  /** Hands the same link to the desktop app (`adea://prompt/v1/…`), where the draft opens. */
  onOpenInDesktop?: () => void
  /** Opens an existing session through the window's own authorization; absent where none can. */
  onOpenSession?: (sessionId: string) => void
  onClose: () => void
}>

export function PromptLinkReview(props: PromptLinkReviewProps) {
  return (
    // Keyed: a second link opened over this one starts its own review, with its own project.
    <Show
      keyed
      when={props.result.ok ? props.result.link : undefined}
      fallback={
        <ModalDialog open title="This link can’t be opened" onClose={() => props.onClose()}>
          <div class="flex flex-col gap-3 text-sm">
            <p>
              {props.result.ok ? '' : FAILURES[props.result.reason]} Nothing was opened or changed.
            </p>
            <div class="flex justify-end">
              <Button type="button" onClick={() => props.onClose()}>
                Close
              </Button>
            </div>
          </div>
        </ModalDialog>
      }
    >
      {(link) => <Review {...props} link={link} />}
    </Show>
  )
}

type Projects =
  | Readonly<{ state: 'idle' | 'loading' | 'failed' }>
  | Readonly<{ state: 'ready'; matches: readonly PromptLinkProjectCandidate[] }>

function Review(props: PromptLinkReviewProps & { link: PromptLink }) {
  const [step, setStep] = createSignal<'review' | 'conflict'>('review')
  const [projects, setProjects] = createSignal<Projects>({ state: 'idle' })
  let alive = true
  onCleanup(() => (alive = false))
  onSettled(() => {
    const ref = props.link.ref
    if (!ref || !props.loadProjects) return
    setProjects({ state: 'loading' })
    props.loadProjects().then(
      (candidates) => {
        if (alive)
          setProjects({ state: 'ready', matches: matchPromptLinkProjects(ref, candidates) })
      },
      () => {
        if (alive) setProjects({ state: 'failed' })
      }
    )
  })
  const matches = () => {
    const current = projects()
    return current.state === 'ready' ? current.matches : undefined
  }
  createStandingToast(
    () =>
      promptLooksLikeCredential(props.link.prompt) && {
        tone: 'warning',
        title:
          'This prompt looks like it holds a token or key. Check it before you send it anywhere.',
      }
  )
  const preference = () =>
    [
      props.link.harness && harnessDisplayName(props.link.harness),
      props.link.model && modelDisplayName(props.link.model),
    ].filter((part): part is string => Boolean(part))
  const existing = () => props.existingDraft ?? currentNewConversationDraft()
  const use = (choice: PromptLinkDraftChoice) => {
    props.onUseDraft?.(promptLinkDraft(existing(), props.link.prompt, choice))
    props.onClose()
  }
  const open = () => {
    const draft = existing()
    if (draft.trim() !== '' && draft !== props.link.prompt) setStep('conflict')
    else use('replace')
  }
  return (
    <ModalDialog
      open
      size="fit"
      title={step() === 'conflict' ? 'You already have a draft' : 'Open prompt link'}
      onClose={() => props.onClose()}
      footer={
        <div class="flex flex-wrap justify-end gap-2">
          <Switch>
            <Match when={step() === 'review'}>
              <Button type="button" variant="ghost" onClick={() => props.onClose()}>
                Cancel
              </Button>
              <Show when={props.onUseDraft}>
                <Button type="button" onClick={open}>
                  Open as draft
                </Button>
              </Show>
              <Show when={!props.onUseDraft && props.onOpenInDesktop}>
                {(openInDesktop) => (
                  <Button
                    type="button"
                    onClick={() => {
                      openInDesktop()()
                      props.onClose()
                    }}
                  >
                    Open in ADEA
                  </Button>
                )}
              </Show>
            </Match>
            <Match when={step() === 'conflict'}>
              <Button type="button" variant="ghost" onClick={() => props.onClose()}>
                Keep mine
              </Button>
              <Button type="button" variant="outline" onClick={() => use('append')}>
                Add below mine
              </Button>
              <Button type="button" variant="destructive" onClick={() => use('replace')}>
                Replace
              </Button>
            </Match>
          </Switch>
        </div>
      }
    >
      <Show
        when={step() === 'review'}
        fallback={
          <p class="text-sm">
            The new conversation composer already holds a draft. Replace it with the link’s prompt,
            add the prompt below it, or keep yours and close the link.
          </p>
        }
      >
        <div class="flex min-w-0 flex-col gap-3 text-sm">
          <p class="text-muted-foreground">
            {props.onUseDraft
              ? 'The prompt opens as a draft in a new conversation.'
              : 'The prompt opens as a draft in ADEA on this computer.'}{' '}
            Nothing is sent, cloned or run until you send it yourself.
          </p>
          <Show when={props.link.ref}>
            {(ref) => (
              <p>
                <span class="text-muted-foreground">About </span>
                <span class="font-medium">{promptLinkRefLabel(ref())}</span>
                <span class="text-muted-foreground">
                  {' '}
                  on {ref().provider === 'gitlab' ? 'GitLab' : 'GitHub'}
                </span>
              </p>
            )}
          </Show>
          <section aria-label="Prompt" class="rounded-md border border-border p-3 text-sm">
            <p class="max-h-60 overflow-y-auto break-words whitespace-pre-wrap">
              {props.link.prompt}
            </p>
          </section>
          <Show when={props.link.ref}>
            {(ref) => (
              <Switch>
                <Match when={projects().state === 'loading'}>
                  <Spinner size="inline" label="Looking for the project" />
                </Match>
                <Match when={matches()}>
                  {(found) => (
                    <Show
                      when={found().length > 0}
                      fallback={
                        <p>
                          No project here holds {ref().repository}. Add it in Dev first, then open
                          the link again. ADEA never clones from a link.
                        </p>
                      }
                    >
                      <p>
                        <span class="text-muted-foreground">Project </span>
                        <span class="font-medium">
                          {found()
                            .map((match) => match.name)
                            .join(', ')}
                        </span>
                      </p>
                    </Show>
                  )}
                </Match>
                <Match when={projects().state === 'failed'}>
                  <p class="text-muted-foreground">
                    Your projects could not be read, so no project was chosen.
                  </p>
                </Match>
              </Switch>
            )}
          </Show>
          <Show when={preference().length > 0}>
            <p class="text-muted-foreground">
              The link asks for {preference().join(' · ')}. Your agent and model stay as they are;
              pick another in the composer before you send if you want it.
            </p>
          </Show>
          <Show when={props.link.session}>
            {(session) => (
              <div class="flex flex-wrap items-center justify-between gap-2">
                <p class="text-muted-foreground">
                  The link names a session. It opens only if you can already see it.
                </p>
                <Show when={props.onOpenSession}>
                  {(openSession) => (
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={() => {
                        openSession()(session())
                        props.onClose()
                      }}
                    >
                      Open session
                    </Button>
                  )}
                </Show>
              </div>
            )}
          </Show>
        </div>
      </Show>
    </ModalDialog>
  )
}
