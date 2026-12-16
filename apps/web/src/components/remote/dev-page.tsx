import {
  createEffect,
  createSignal,
  For,
  Match,
  onCleanup,
  onSettled,
  Show,
  Switch,
} from 'solid-js'
import { type JSX } from '@solidjs/web'
import { SquareTerminal } from '@lucide/solid'
import { Button } from '@adea-ai/ui/components/ui/button'
import { Callout, CalloutTitle } from '@adea-ai/ui/components/ui/callout'
import { EmptyState } from '@adea-ai/ui/components/ui/empty'
import {
  ItemDescription,
  ItemGroup,
  ItemGroupEntry,
  ItemTitle,
} from '@adea-ai/ui/components/ui/item'
import { ModalDialog } from '@adea-ai/ui/components/ui/modal-dialog'
import { Skeleton } from '@adea-ai/ui/components/ui/skeleton'
import { Spinner } from '@adea-ai/ui/components/ui/spinner'
import { StatusChip, type StatusTone } from '@adea-ai/ui/components/ui/status-chip'
import { RelaySessionPanel } from '@adea-ai/workspace-ui/relay-session-panel'
import type { DiffHunk } from '@adea-ai/types/dev-runtime'

import { createAsyncResource } from '../../lib/async-resource'
import { remoteClient } from '../../lib/remote-client'
import {
  interruptRemoteSession,
  isStale,
  loadRemoteDev,
  readRemoteDiff,
  readRemoteExcerpt,
  type RemoteDevMachine,
  type RemoteDevSession,
  type RemoteDevWorkspace,
} from '../../lib/remote-dev'
import { RemoteSignedOutError, seenAgo } from '../../lib/remote-machines'
import {
  parseRemoteDevTarget,
  REMOTE_DEV_PATH,
  remoteDevAlerts,
  remoteDevSessionHref,
  type RemoteDevTarget,
} from '../../lib/remote-dev-link'
import { SessionApprovals, SessionFollowUps, StartSessionDialog } from './dev-session-controls'
import { RefreshButton } from './remote-machines-view'
import { RemotePageHeader, RemoteSection } from './remote-shell'

/** How often a visible page reads again; a hidden tab or a locked phone reads nothing. */
const REFRESH_MS = 20_000

const LIFECYCLE: Record<RemoteDevSession['lifecycle'], { tone: StatusTone; label: string }> = {
  preparing: { tone: 'pending', label: 'Starting' },
  ready: { tone: 'neutral', label: 'Ready' },
  active: { tone: 'success', label: 'Running' },
  disconnected: { tone: 'warning', label: 'Disconnected' },
  completed: { tone: 'neutral', label: 'Done' },
  failed: { tone: 'danger', label: 'Failed' },
  cancelled: { tone: 'neutral', label: 'Stopped' },
}

const NEED: Record<NonNullable<RemoteDevSession['need']>, string> = {
  permission: 'Needs permission',
  question: 'Has a question',
  auth: 'Needs sign-in',
  blocked: 'Needs you',
}

/** What a session's chip says: a need first, then whether its program works, then its lifecycle. */
function sessionChip(session: RemoteDevSession): { tone: StatusTone; label: string } {
  if (session.need) return { tone: 'warning', label: NEED[session.need] }
  if (session.working) return { tone: 'success', label: 'Working' }
  return LIFECYCLE[session.lifecycle]
}

/** How often a hidden page reads while alerts are on, so a session that starts waiting is told. */
const ALERT_REFRESH_MS = 60_000
/** This browser's choice to be alerted; the browser's own permission is asked for separately. */
const ALERTS_KEY = 'adea.remote.dev.alerts'

const alertsSupported = () => typeof window !== 'undefined' && 'Notification' in window

function alertsWanted(): boolean {
  try {
    return (
      alertsSupported() &&
      Notification.permission === 'granted' &&
      window.localStorage.getItem(ALERTS_KEY) === 'on'
    )
  } catch {
    return false
  }
}

/** Puts the session's link in the address bar, or the page's own once the sheet closes. */
function showTarget(target: RemoteDevTarget | undefined) {
  const href = target ? remoteDevSessionHref(target) : REMOTE_DEV_PATH
  if (`${window.location.pathname}${window.location.search}` !== href)
    window.history.replaceState(window.history.state, '', href)
}

/**
 * Dev sessions (adea#407): a focused companion, not the desktop IDE. Each machine's sessions,
 * what waits on the person, a bounded look at a session's recent output and changes, and, where
 * the machine lets this browser control it, a new session, answers to its permission prompts, its
 * follow-ups and Stop. Every read and change crosses the relay sealed to that machine, which
 * checks its own grant for this browser. A link (`/dev?workspace=…&machine=…&session=…`) opens one
 * session's sheet, and the alerts this page shows carry one.
 */
export function DevPage() {
  const [dev, { refetch }] = createAsyncResource(() => loadRemoteDev())
  const [target, setTarget] = createSignal(parseRemoteDevTarget(window.location.search))
  const [alertsOn, setAlertsOn] = createSignal(alertsWanted())
  let seen: ReadonlySet<string> | undefined
  const open = (next: RemoteDevTarget | undefined) => {
    setTarget(next)
    showTarget(next)
  }
  onSettled(() => {
    const timer = setInterval(() => {
      if (document.visibilityState === 'visible' && !dev.loading) refetch()
    }, REFRESH_MS)
    // While alerts are on, a hidden page still reads now and then, so it can tell the person.
    const hidden = setInterval(() => {
      if (document.visibilityState !== 'visible' && alertsOn() && !dev.loading) refetch()
    }, ALERT_REFRESH_MS)
    onCleanup(() => {
      clearInterval(timer)
      clearInterval(hidden)
    })
  })
  createEffect(
    () => dev.latest,
    (read) => {
      if (!read) return
      const next = remoteDevAlerts(
        seen,
        read.workspaces.flatMap((workspace) =>
          workspace.machines.flatMap((machine) =>
            machine.sessions.map((session) => ({
              workspaceId: workspace.workspaceId,
              machineId: machine.machineId,
              machineName: machine.name,
              sessionId: session.id,
              title: session.title,
              ...(session.need ? { need: session.need } : {}),
            }))
          )
        )
      )
      seen = next.seen
      if (!alertsOn() || document.visibilityState === 'visible') return
      for (const alert of next.alerts) {
        try {
          const shown = new Notification(alert.title, { body: alert.body, tag: alert.tag })
          shown.addEventListener(
            'click',
            () => {
              window.focus()
              open(alert.target)
              shown.close()
            },
            { once: true }
          )
        } catch {
          // A browser that offers notifications only from a service worker shows none here.
        }
      }
    }
  )
  const toggleAlerts = async () => {
    if (alertsOn()) {
      window.localStorage.removeItem(ALERTS_KEY)
      setAlertsOn(false)
      return
    }
    const permission =
      Notification.permission === 'granted' ? 'granted' : await Notification.requestPermission()
    if (permission !== 'granted') return
    window.localStorage.setItem(ALERTS_KEY, 'on')
    setAlertsOn(true)
  }
  const missing = () => {
    const wanted = target()
    const read = dev.latest
    if (!wanted || !read) return false
    return !read.workspaces.some(
      (workspace) =>
        workspace.workspaceId === wanted.workspaceId &&
        workspace.machines.some(
          (machine) =>
            machine.machineId === wanted.machineId &&
            machine.sessions.some((session) => session.id === wanted.sessionId)
        )
    )
  }
  return (
    <>
      <RemotePageHeader
        title="Dev sessions"
        action={<RefreshButton busy={dev.loading} onRefresh={() => refetch()} />}
      />
      <div class="mb-5 flex flex-wrap items-start justify-between gap-2">
        <p class="text-muted-foreground text-sm">
          Your Dev sessions, read from each machine. A machine shows only what it lets this browser
          see or change.
        </p>
        <Show when={alertsSupported()}>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            aria-pressed={alertsOn() ? 'true' : 'false'}
            onClick={() => void toggleAlerts()}
          >
            {alertsOn() ? 'Alerts on' : 'Alert me when a session needs me'}
          </Button>
        </Show>
      </div>
      <Show when={missing()}>
        <Callout variant="warning" size="sm" class="mb-4">
          <CalloutTitle>That session is not here</CalloutTitle>
          It ended, or its machine does not show it to this browser.
        </Callout>
      </Show>
      <Switch>
        <Match when={dev.error instanceof RemoteSignedOutError}>
          <EmptyState
            announceAs="alert"
            title="Signed out"
            detail="Sign in again to see your Dev sessions."
            actionLabel="Sign in"
            action={() =>
              window.location.assign(
                `/auth/sign-in?returnTo=${encodeURIComponent(window.location.pathname)}`
              )
            }
          />
        </Match>
        <Match when={dev.error && !dev.latest}>
          <EmptyState
            announceAs="alert"
            title="Can't load Dev sessions"
            detail="Check your connection and try again."
            actionLabel="Try again"
            action={() => refetch()}
          />
        </Match>
        <Match when={dev.loading && !dev.latest}>
          <div class="flex flex-col gap-2" aria-busy="true" aria-label="Loading Dev sessions">
            <For each={[0, 1]}>{() => <Skeleton class="h-16 w-full" />}</For>
          </div>
        </Match>
        <Match when={dev.latest}>
          {(read) => (
            <For each={read().workspaces}>
              {(workspace) => (
                <WorkspaceSessions
                  workspace={workspace}
                  target={target()}
                  onOpen={open}
                  onChanged={refetch}
                />
              )}
            </For>
          )}
        </Match>
      </Switch>
    </>
  )
}

function WorkspaceSessions(props: {
  workspace: RemoteDevWorkspace
  target: RemoteDevTarget | undefined
  onOpen: (target: RemoteDevTarget | undefined) => void
  onChanged: () => void
}) {
  return (
    <RemoteSection title={props.workspace.workspaceName}>
      <Switch>
        <Match when={props.workspace.access === 'needs_approval'}>
          <div class="-mx-5 -mt-5 mb-1">
            <RelaySessionPanel
              client={remoteClient()}
              workspaceId={props.workspace.workspaceId}
              title={props.workspace.workspaceName}
            />
          </div>
        </Match>
        <Match when={props.workspace.access === 'no_machine'}>
          <Callout variant="warning" size="sm">
            <CalloutTitle>No machine is online</CalloutTitle>
            Dev sessions show here when one wakes.
          </Callout>
        </Match>
        <Match when={props.workspace.machines.length === 0}>
          <p class="text-muted-foreground text-sm">
            No machine lets this browser see its Dev sessions yet. Allow it on the machine.
          </p>
        </Match>
        <Match when={props.workspace.machines.length > 0}>
          <div class="flex flex-col gap-4">
            <For each={props.workspace.machines}>
              {(machine) => (
                <MachineSessions
                  workspaceId={props.workspace.workspaceId}
                  machine={machine}
                  open={
                    props.target?.workspaceId === props.workspace.workspaceId &&
                    props.target.machineId === machine.machineId
                      ? props.target.sessionId
                      : undefined
                  }
                  onOpen={(sessionId) =>
                    props.onOpen(
                      sessionId === undefined
                        ? undefined
                        : {
                            workspaceId: props.workspace.workspaceId,
                            machineId: machine.machineId,
                            sessionId,
                          }
                    )
                  }
                  onChanged={props.onChanged}
                />
              )}
            </For>
          </div>
        </Match>
      </Switch>
    </RemoteSection>
  )
}

function MachineSessions(props: {
  workspaceId: string
  machine: RemoteDevMachine
  /** The session whose sheet is open, from a tap or a link. */
  open: string | undefined
  onOpen: (sessionId: string | undefined) => void
  onChanged: () => void
}) {
  const [starting, setStarting] = createSignal(false)
  const opened = () => props.machine.sessions.find((session) => session.id === props.open)
  const canStart = () =>
    props.machine.state === 'online' &&
    !props.machine.unavailable &&
    props.machine.access === 'full'
  const readAgo = () =>
    props.machine.readAt === undefined
      ? undefined
      : seenAgo(new Date(props.machine.readAt).toISOString())
  return (
    <div class="flex flex-col gap-2">
      <div class="flex flex-wrap items-center gap-2 text-sm">
        <span class="font-medium">{props.machine.name}</span>
        <StatusChip
          tone={props.machine.state === 'online' ? 'success' : 'neutral'}
          label={props.machine.state === 'online' ? 'Online' : 'Offline'}
        />
        <Show when={props.machine.access === 'view'}>
          <StatusChip tone="info" label="View only" />
        </Show>
        <Show when={isStale(props.machine) && readAgo()}>
          {(ago) => <span class="text-muted-foreground text-xs">Last read {ago()}</span>}
        </Show>
        <Show when={canStart()}>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            class="ms-auto"
            onClick={() => setStarting(true)}
          >
            New session
          </Button>
        </Show>
      </div>
      <Show when={starting()}>
        <StartSessionDialog
          workspaceId={props.workspaceId}
          machine={props.machine}
          onClose={() => setStarting(false)}
          onStarted={(sessionId) => {
            setStarting(false)
            props.onOpen(sessionId)
            props.onChanged()
          }}
        />
      </Show>
      <Show when={props.machine.unavailable}>
        {(why) => <p class="text-muted-foreground text-xs">{why()}</p>}
      </Show>
      <Show
        when={props.machine.sessions.length > 0}
        fallback={
          <Show when={!props.machine.unavailable}>
            <EmptyState
              icon={<SquareTerminal aria-hidden="true" />}
              title="No Dev sessions"
              detail={`Nothing is open in Dev on ${props.machine.name}.`}
            />
          </Show>
        }
      >
        <ItemGroup listLabel={`Dev sessions on ${props.machine.name}`}>
          <For each={props.machine.sessions}>
            {(session) => (
              <ItemGroupEntry
                variant="outline"
                size="lg"
                media={<SquareTerminal aria-hidden="true" />}
                trailing={
                  <div class="flex items-center gap-2">
                    <StatusChip {...sessionChip(session)} />
                    <Button
                      variant="outline"
                      size="sm"
                      touchTarget="comfortable"
                      onClick={() => props.onOpen(session.id)}
                    >
                      Open
                    </Button>
                  </div>
                }
              >
                <ItemTitle>{session.title}</ItemTitle>
                <ItemDescription>
                  {session.needMessage ?? session.branch ?? LIFECYCLE[session.lifecycle].label}
                </ItemDescription>
              </ItemGroupEntry>
            )}
          </For>
        </ItemGroup>
      </Show>
      <Show when={opened()}>
        {(session) => (
          <SessionSheet
            workspaceId={props.workspaceId}
            machine={props.machine}
            session={session()}
            onClose={() => props.onOpen(undefined)}
            onChanged={props.onChanged}
          />
        )}
      </Show>
    </div>
  )
}

type Load<T> =
  | Readonly<{ state: 'idle' | 'loading' }>
  | Readonly<{ state: 'ready'; value: T }>
  | Readonly<{ state: 'failed'; message: string }>

function useLoad<T>() {
  const [value, setValue] = createSignal<Load<T>>({ state: 'idle' })
  let alive = true
  onCleanup(() => (alive = false))
  const run = (work: () => Promise<T>) => {
    if (value().state === 'loading') return
    setValue({ state: 'loading' })
    work().then(
      (result) => alive && setValue({ state: 'ready', value: result }),
      (error: unknown) =>
        alive &&
        setValue({
          state: 'failed',
          message: error instanceof Error ? error.message : 'That did not work. Try again.',
        })
    )
  }
  return [value, run] as const
}

function LoadView<T>(props: { load: Load<T>; label: string; children: (value: T) => JSX.Element }) {
  return (
    <Switch>
      <Match when={props.load.state === 'loading'}>
        <Spinner size="inline" label={props.label} />
      </Match>
      <Match when={props.load.state === 'failed' ? props.load : undefined}>
        {(failed) => (
          <p role="alert" class="text-destructive text-xs">
            {(failed() as { message: string }).message}
          </p>
        )}
      </Match>
      <Match when={props.load.state === 'ready' ? props.load : undefined}>
        {(ready) => props.children((ready() as { value: T }).value)}
      </Match>
    </Switch>
  )
}

/** One session: its state, a bounded look at its output and its changes, and Stop. */
function SessionSheet(props: {
  workspaceId: string
  machine: RemoteDevMachine
  session: RemoteDevSession
  onClose: () => void
  onChanged: () => void
}) {
  const [excerpt, readExcerpt] = useLoad<string>()
  const [diff, readDiff] = useLoad<readonly DiffHunk[]>()
  const [stop, runStop] = useLoad<true>()
  const [confirming, setConfirming] = createSignal(false)
  const online = () => props.machine.state === 'online' && !props.machine.unavailable
  const canControl = () => online() && props.machine.access === 'full'
  const canStop = () =>
    canControl() && props.session.terminal?.running === true && stop().state !== 'ready'
  return (
    <ModalDialog
      open
      size="fit"
      title={props.session.title}
      onClose={() => props.onClose()}
      footer={
        <div class="flex flex-wrap justify-end gap-2">
          <Show
            when={confirming()}
            fallback={
              <>
                <Show when={canStop()}>
                  <Button type="button" variant="outline" onClick={() => setConfirming(true)}>
                    Stop…
                  </Button>
                </Show>
                <Button type="button" onClick={() => props.onClose()}>
                  Done
                </Button>
              </>
            }
          >
            <Button type="button" variant="ghost" onClick={() => setConfirming(false)}>
              Keep running
            </Button>
            <Button
              type="button"
              variant="destructive"
              disabled={stop().state === 'loading'}
              onClick={() => {
                const terminal = props.session.terminal
                if (!terminal) return
                setConfirming(false)
                runStop(async () => {
                  await interruptRemoteSession(props.workspaceId, props.machine, terminal)
                  props.onChanged()
                  return true as const
                })
              }}
            >
              Stop
            </Button>
          </Show>
        </div>
      }
    >
      <div class="flex min-w-0 flex-col gap-4 text-sm">
        <div class="flex flex-wrap items-center gap-2">
          <StatusChip {...sessionChip(props.session)} />
          <span class="text-muted-foreground">
            {[props.machine.name, props.session.branch].filter(Boolean).join(' · ')}
          </span>
        </div>
        <Show when={props.session.needMessage}>
          {(message) => (
            <Callout size="sm" variant="warning">
              {message()}
            </Callout>
          )}
        </Show>
        <Show when={!online()}>
          <p class="text-muted-foreground">
            {props.machine.name} is not answering, so this is what was read last.
          </p>
        </Show>
        <Show when={confirming()}>
          <p>
            Stop sends Ctrl-C to the program in this session on {props.machine.name}, as its own
            window’s Stop does. What it already changed stays.
          </p>
        </Show>
        <LoadView load={stop()} label="Stopping">
          {() => <p>Stop was sent. The session updates on the next read.</p>}
        </LoadView>
        <Show when={online()}>
          <SessionApprovals
            workspaceId={props.workspaceId}
            machine={props.machine}
            session={props.session}
            canControl={canControl()}
            onChanged={props.onChanged}
          />
        </Show>
        <Show when={canControl()}>
          <SessionFollowUps
            workspaceId={props.workspaceId}
            machine={props.machine}
            session={props.session}
          />
        </Show>
        <section class="flex flex-col gap-2" aria-label="Recent output">
          <div class="flex items-center justify-between gap-2">
            <h3 class="font-medium">Recent output</h3>
            <Show when={online() && props.session.terminal}>
              {(terminal) => (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={() =>
                    readExcerpt(() =>
                      readRemoteExcerpt(props.workspaceId, props.machine, terminal())
                    )
                  }
                >
                  {excerpt().state === 'ready' ? 'Read again' : 'Show'}
                </Button>
              )}
            </Show>
          </div>
          <LoadView load={excerpt()} label="Reading output">
            {(text) => (
              <pre class="bg-muted max-h-72 overflow-auto rounded-md p-3 font-mono text-xs whitespace-pre-wrap">
                {text || 'No output yet.'}
              </pre>
            )}
          </LoadView>
        </section>
        <section class="flex flex-col gap-2" aria-label="Changes">
          <div class="flex items-center justify-between gap-2">
            <h3 class="font-medium">Changes</h3>
            <Show when={online()}>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={() =>
                  readDiff(() => readRemoteDiff(props.workspaceId, props.machine, props.session))
                }
              >
                {diff().state === 'ready' ? 'Read again' : 'Show'}
              </Button>
            </Show>
          </div>
          <LoadView load={diff()} label="Reading changes">
            {(hunks) => (
              <Show
                when={hunks.length > 0}
                fallback={<p class="text-muted-foreground">No changes.</p>}
              >
                <div class="flex flex-col gap-3">
                  <For each={hunks}>
                    {(hunk) => (
                      <div class="flex min-w-0 flex-col gap-1">
                        <p class="truncate font-mono text-xs font-medium">
                          {hunkPath(hunk)} @@ -{hunk.oldStart},{hunk.oldLines} +{hunk.newStart},
                          {hunk.newLines}
                        </p>
                        <pre class="bg-muted max-h-60 overflow-auto rounded-md p-2 font-mono text-xs">
                          {hunk.lines
                            .map(
                              (line) =>
                                `${line.kind === 'add' ? '+' : line.kind === 'delete' ? '-' : ' '}${line.text}`
                            )
                            .join('\n')}
                        </pre>
                      </div>
                    )}
                  </For>
                </div>
              </Show>
            )}
          </LoadView>
        </section>
      </div>
    </ModalDialog>
  )
}

/** A hunk's file as the person reads it: its path relative to the checkout. */
function hunkPath(hunk: DiffHunk): string {
  const path = hunk.path as unknown
  if (typeof path === 'string') return path
  if (path && typeof path === 'object' && 'relativePath' in path)
    return String((path as { relativePath: unknown }).relativePath)
  return 'file'
}
