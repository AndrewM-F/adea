/*
 * The GitButler consent card: offered once, when a person adds their first git repository and has
 * no GitButler. Install runs GitButler's official installer through the runtime; the card follows
 * its progress and can be hidden while it runs. Progress is followed by one module-level poller, so
 * a hidden install still reports its success (or failure) as a toast.
 *
 * Loaded on demand by the sidebar (it is never in the eager Dev bundle).
 */
import './consent-card.css'

import type { GitButlerState } from '@adea-ai/types/dev-runtime'
import {
  Accordion,
  AccordionContent,
  AccordionItem,
  AccordionTrigger,
} from '@adea-ai/ui/components/ui/accordion'
import { Alert, AlertDescription } from '@adea-ai/ui/components/ui/alert'
import {
  AlertDialog,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogTitle,
} from '@adea-ai/ui/components/ui/alert-dialog'
import { Button } from '@adea-ai/ui/components/ui/button'
import { Progress } from '@adea-ai/ui/components/ui/progress'
import { TextLink } from '@adea-ai/ui/components/ui/text-link'
import { toast } from '@adea-ai/ui/components/ui/toast'
import { Show, createSignal, onCleanup, onSettled, untrack } from 'solid-js'

import { GITBUTLER_CREDITS, GitButlerClientError, type GitButlerClient } from './client'
import { GitButlerMark } from './mark'
import { holdGitButlerOfferOpen } from './offer-open'
import { gitButlerUpdateNeeded } from './update-needed'

/** How often a running install is polled for progress. */
export const GITBUTLER_INSTALL_POLL_MS = 700
/** The longest wait between reads after failed ones. */
export const GITBUTLER_INSTALL_POLL_MAX_MS = 15_000
/** Consecutive failed reads after which the poll stops (a stopped runtime answers nothing). */
export const GITBUTLER_INSTALL_MAX_FAILURES = 10

/** The wait before the next read: the steady cadence, doubled per consecutive failure, capped. */
export function gitButlerPollDelay(failures: number): number {
  if (failures <= 0) return GITBUTLER_INSTALL_POLL_MS
  return Math.min(
    GITBUTLER_INSTALL_POLL_MS * 2 ** Math.min(failures, 16),
    GITBUTLER_INSTALL_POLL_MAX_MS
  )
}

export const GITBUTLER_INSTALLED_DESCRIPTION =
  'Sessions now share one checkout, each on its own branch.'

type InstallListener = (state: GitButlerState) => void

/** The one install poller: shared by every card, alive while an install runs. */
const tracker: {
  listeners: Set<InstallListener>
  client: GitButlerClient | undefined
  /** Bumped to start or stop the poll; a stale round never reports. */
  generation: number
  running: boolean
  /** Consecutive failed reads. */
  failures: number
} = { listeners: new Set(), client: undefined, generation: 0, running: false, failures: 0 }

const pageHidden = () => typeof document !== 'undefined' && document.visibilityState === 'hidden'

/** Runs `next` once the page is visible again. */
function whenVisible(next: () => void): void {
  const onVisibility = () => {
    if (pageHidden()) return
    document.removeEventListener('visibilitychange', onVisibility)
    next()
  }
  document.addEventListener('visibilitychange', onVisibility)
}

/** The success toast. */
export function announceGitButlerInstalled(state: GitButlerState): void {
  const version = state.gitbutler.state === 'installed' ? state.gitbutler.version : ''
  toast.success(`GitButler ${version}`.trim() + ' installed', {
    description: GITBUTLER_INSTALLED_DESCRIPTION,
  })
}

/** Whether a reported state means the install finished and GitButler is usable. */
export function gitButlerInstallSucceeded(state: GitButlerState): boolean {
  return (
    state.install.state === 'idle' &&
    state.gitbutler.state === 'installed' &&
    state.gitbutler.supported
  )
}

/**
 * Why a finished install left no usable GitButler: the only `but` found is older than ADEA needs.
 * Undefined while it runs, after a success, or when the install itself reported the failure.
 */
export function gitButlerInstallOutdated(state: GitButlerState): string | undefined {
  if (state.install.state !== 'idle' || state.gitbutler.state !== 'installed') return undefined
  return state.gitbutler.supported ? undefined : gitButlerUpdateNeeded(state.gitbutler.version)
}

function poll(generation: number, delay = GITBUTLER_INSTALL_POLL_MS): void {
  setTimeout(() => {
    const client = tracker.client
    if (generation !== tracker.generation || !client) return
    // A hidden window does not poll; it reads again (and reports) when it comes back.
    if (pageHidden()) {
      whenVisible(() => poll(generation, 0))
      return
    }
    void client.status().then(
      (state) => {
        if (generation !== tracker.generation) return
        tracker.failures = 0
        // Read before notifying: a card that hears the outcome closes and leaves the set.
        const watched = tracker.listeners.size > 0
        for (const listener of tracker.listeners) listener(state)
        if (state.install.state === 'installing') {
          poll(generation)
          return
        }
        stopGitButlerInstallTracking()
        // A card that is open reports the outcome itself; a hidden install reports it here.
        if (watched) return
        const outdated = gitButlerInstallOutdated(state)
        if (gitButlerInstallSucceeded(state)) announceGitButlerInstalled(state)
        else if (outdated) toast.warning(outdated)
        else if (state.install.state === 'failed')
          toast.error('GitButler could not be installed', {
            description: state.install.message,
            persistent: false,
          })
      },
      () => {
        // A missed read is retried with a growing wait; the runtime keeps the install's state.
        // A runtime that stopped answering ends the poll; the next card that tracks restarts it.
        if (generation !== tracker.generation) return
        tracker.failures += 1
        if (tracker.failures >= GITBUTLER_INSTALL_MAX_FAILURES) {
          stopGitButlerInstallTracking()
          return
        }
        poll(generation, gitButlerPollDelay(tracker.failures))
      }
    )
  }, delay)
}

/**
 * Follow a running install until it ends; `listener` hears every polled state until the returned
 * function is called. The poll keeps going when every listener has left.
 */
export function trackGitButlerInstall(
  client: GitButlerClient,
  listener?: InstallListener
): () => void {
  if (listener) tracker.listeners.add(listener)
  tracker.client = client
  if (!tracker.running) {
    tracker.running = true
    poll(++tracker.generation)
  }
  return () => {
    if (listener) tracker.listeners.delete(listener)
  }
}

/** Stop following the install (it ended, or the person cancelled it). */
export function stopGitButlerInstallTracking(): void {
  tracker.generation += 1
  tracker.running = false
  tracker.failures = 0
  tracker.client = undefined
}

function errorMessage(error: unknown): string {
  if (error instanceof GitButlerClientError || error instanceof Error) return error.message
  return 'GitButler could not be installed.'
}

export type GitButlerConsentCardProps = {
  client: GitButlerClient
  state: GitButlerState
  onClose(): void
}

export function GitButlerConsentCard(props: GitButlerConsentCardProps) {
  // The props are the state when the card opened; the card follows the runtime from there.
  const [state, setState] = createSignal<GitButlerState>(untrack(() => props.state))
  const [failure, setFailure] = createSignal<string>()
  const [busy, setBusy] = createSignal(false)
  let stopTracking: (() => void) | undefined
  let closed = false

  const close = () => {
    if (closed) return
    closed = true
    stopTracking?.()
    props.onClose()
  }

  const follow = (next: GitButlerState) => {
    setState(next)
    if (gitButlerInstallSucceeded(next)) {
      announceGitButlerInstalled(next)
      close()
    } else if (next.install.state === 'failed') {
      setFailure(next.install.message)
    } else {
      const outdated = gitButlerInstallOutdated(next)
      if (outdated) setFailure(outdated)
    }
  }

  const startTracking = () => {
    stopTracking?.()
    stopTracking = trackGitButlerInstall(props.client, follow)
  }

  // Held from the first render, so a modal that would open by itself waits for this one.
  onCleanup(holdGitButlerOfferOpen())
  onSettled(() => {
    if (props.state.install.state === 'installing') startTracking()
    else if (props.state.install.state === 'failed') setFailure(props.state.install.message)
  })
  onCleanup(() => stopTracking?.())

  const install = async () => {
    if (busy()) return
    setBusy(true)
    setFailure(undefined)
    try {
      const next = await props.client.install()
      setState(next)
      const outdated = gitButlerInstallOutdated(next)
      if (gitButlerInstallSucceeded(next)) follow(next)
      else if (next.install.state === 'failed') setFailure(next.install.message)
      else if (outdated) setFailure(outdated)
      else startTracking()
    } catch (error) {
      setFailure(errorMessage(error))
    } finally {
      setBusy(false)
    }
  }

  const skip = async () => {
    if (busy()) return
    setBusy(true)
    try {
      await props.client.skip()
    } catch {
      // Consent stays pending; the card is offered again next time, which is the safe outcome.
    } finally {
      setBusy(false)
      close()
    }
  }

  const cancelInstall = async () => {
    if (busy()) return
    setBusy(true)
    try {
      const next = await props.client.cancelInstall()
      stopTracking?.()
      stopGitButlerInstallTracking()
      setState(next)
    } catch (error) {
      setFailure(errorMessage(error))
    } finally {
      setBusy(false)
    }
  }

  const installing = () => state().install.state === 'installing' && !failure()
  const progress = () => {
    const current = state().install
    return current.state === 'installing' ? current : undefined
  }

  return (
    <AlertDialog
      open
      onOpenChange={(open) => {
        if (!open) close()
      }}
    >
      <AlertDialogContent>
        <div class="dev-gitbutler-consent" data-slot="dev-gitbutler-consent">
          <div class="dev-gitbutler-consent__hero">
            <GitButlerMark size={80} decorative class="dev-gitbutler-consent__mark" />
          </div>
          <AlertDialogTitle>
            <span class="dev-gitbutler-consent__title">
              <span>Hate worktrees?</span>
              <span class="dev-gitbutler-consent__accent">Install GitButler.</span>
            </span>
          </AlertDialogTitle>
          <AlertDialogDescription>
            <span class="dev-gitbutler-consent__subtitle">
              Work on multiple branches simultaneously without switching.
            </span>
          </AlertDialogDescription>

          <div class="dev-gitbutler-consent__body">
            <Show when={!installing() && !failure()}>
              <Accordion collapsible>
                <AccordionItem value="learn-more">
                  <AccordionTrigger>Learn more</AccordionTrigger>
                  <AccordionContent>
                    <ul class="dev-gitbutler-consent__points">
                      <li>Agents work side by side on their own branches.</li>
                      <li>Stack branches without merge conflicts.</li>
                      <li>Undo any operation.</li>
                    </ul>
                    <p class="dev-gitbutler-consent__note">
                      <Show
                        when={state().installSource === 'flathub'}
                        fallback={
                          <>
                            Uses GitButler’s official installer (about {state().downloadMb} MB). It
                            adds GitButler.app.
                          </>
                        }
                      >
                        Installs GitButler’s verified Flathub app with Flatpak, for your user only
                        (about {state().downloadMb} MB).
                      </Show>{' '}
                      ADEA never bundles or modifies GitButler.
                    </p>
                    <p class="dev-gitbutler-consent__credits">
                      <TextLink
                        href={GITBUTLER_CREDITS.repository}
                        target="_blank"
                        rel="noreferrer"
                      >
                        github.com/gitbutlerapp/gitbutler
                      </TextLink>
                      <TextLink href={GITBUTLER_CREDITS.website} target="_blank" rel="noreferrer">
                        gitbutler.com
                      </TextLink>
                      <TextLink href={GITBUTLER_CREDITS.license} target="_blank" rel="noreferrer">
                        LICENSE ({GITBUTLER_CREDITS.licenseName})
                      </TextLink>
                    </p>
                  </AccordionContent>
                </AccordionItem>
              </Accordion>
              <div class="dev-gitbutler-consent__actions">
                <Button size="xl" class="flex-1" disabled={busy()} onClick={() => void install()}>
                  Install GitButler
                </Button>
                <Button size="xl" variant="ghost" disabled={busy()} onClick={() => void skip()}>
                  Skip
                </Button>
              </div>
              <p class="dev-gitbutler-consent__caption">
                <Show
                  when={state().installSource === 'flathub'}
                  fallback={
                    <>
                      Version {state().testedVersion} · {state().downloadMb} MB download from
                      gitbutler.com
                    </>
                  }
                >
                  Latest version · {state().downloadMb} MB download from Flathub
                </Show>
              </p>
            </Show>

            <Show when={installing() ? progress() : undefined}>
              {(running) => (
                <>
                  <div class="dev-gitbutler-consent__progress">
                    <Progress
                      label="Installing GitButler"
                      value={running().percent}
                      minValue={0}
                      maxValue={100}
                    />
                    <Show when={running().line}>
                      {(line) => (
                        <span class="dev-gitbutler-consent__line" title={line()}>
                          {line()}
                        </span>
                      )}
                    </Show>
                  </div>
                  <div class="dev-gitbutler-consent__actions">
                    <Button
                      size="xl"
                      variant="outline"
                      class="flex-1"
                      disabled={busy()}
                      onClick={() => void cancelInstall()}
                    >
                      Cancel install
                    </Button>
                    <Button size="xl" variant="ghost" onClick={close}>
                      Hide
                    </Button>
                  </div>
                </>
              )}
            </Show>

            <Show when={failure()}>
              {(message) => (
                <>
                  <Alert variant="destructive">
                    <AlertDescription>{message()}</AlertDescription>
                  </Alert>
                  <div class="dev-gitbutler-consent__actions">
                    <Button
                      size="xl"
                      variant="outline"
                      class="flex-1"
                      disabled={busy()}
                      onClick={() => void skip()}
                    >
                      Use worktrees
                    </Button>
                    <Button size="xl" disabled={busy()} onClick={() => void install()}>
                      Try again
                    </Button>
                  </div>
                </>
              )}
            </Show>
          </div>
        </div>
      </AlertDialogContent>
    </AlertDialog>
  )
}
