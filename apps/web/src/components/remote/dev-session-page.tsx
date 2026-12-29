import {
  createEffect,
  createMemo,
  createSignal,
  For,
  Match,
  onCleanup,
  onSettled,
  Show,
  Switch,
} from 'solid-js'
import { Link, useNavigate } from '@tanstack/solid-router'
import { ChevronLeft, Ellipsis } from '@lucide/solid'
import { ChoiceGroup } from '@adea-ai/app-ui/components/choice-group'
import { LoadingIndicator } from '@adea-ai/app-ui/components/loading-indicator'
import { cn } from '@adea-ai/app-ui/lib/utils'
import { ActionButton } from '@adea-ai/ui/components/composites/action-button'
import { Button } from '@adea-ai/ui/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@adea-ai/ui/components/ui/dropdown-menu'
import { EmptyState } from '@adea-ai/ui/components/ui/empty'
import {
  ItemDescription,
  ItemGroup,
  ItemGroupEntry,
  ItemTitle,
} from '@adea-ai/ui/components/ui/item'
import { ModalDialog } from '@adea-ai/ui/components/ui/modal-dialog'
import { StatusChip } from '@adea-ai/ui/components/ui/status-chip'
import { toast } from '@adea-ai/ui/components/ui/toast'

import { keepFocus } from '@adea-ai/workspace-ui/roam/keep-place'
import { createAsyncResource } from '@adea-ai/state/async-resource'
import {
  answerRemoteApproval,
  interruptRemoteSession,
  isStale,
  loadRemoteDevMachine,
  readRemoteApprovals,
  type RemoteDevApproval,
  type RemoteDevMachine,
  type RemoteDevSession,
} from '../../lib/remote-dev'
import {
  remoteDevSessionHref,
  remoteDevTargetOf,
  remoteMachineHref,
} from '../../lib/remote-dev-link'
import type { RemoteDevTarget } from '../../lib/remote-dev-link'
import { createRemoteDraft } from '../../lib/remote-draft'
import { refreshWhileVisible } from '../../lib/remote-dev-watch'
import { isPlainClick, useRemoteBack } from '../../lib/remote-back'
import { RemoteSignedOutError, seenAgo } from '../../lib/remote-machines'
import { DevChanges } from './dev-changes'
import { DevChat } from './dev-chat'
import { sessionAgentName, sessionChip, useAction } from './dev-session-status'
import { DevTerminal } from './dev-terminal'
import { SignedOut } from './signed-out'
import { RemotePage } from './shell/remote-page'

/** An open session reads its state more often than a list does, so a new prompt shows soon. */
const SESSION_REFRESH_MS = 8_000

type Panel = 'terminal' | 'chat' | 'changes'

/**
 * One Dev session at full size (adea#407): its terminal, its conversation and its changes, with
 * what it waits on above them. The session belongs to one machine. A machine that is offline, a
 * session that ended or a grant that was taken away is said so; nothing moves to another machine.
 */
export function DevSessionPage(props: {
  workspaceId: string
  deviceId: string
  sessionId: string
}) {
  const target = createMemo(() =>
    remoteDevTargetOf({
      workspaceId: props.workspaceId,
      deviceId: props.deviceId,
      sessionId: props.sessionId,
    })
  )
  return (
    <Show when={target()} keyed fallback={<Missing back="/machines" />}>
      {(found) => <Session target={found} />}
    </Show>
  )
}

function Missing(props: { back: string; detail?: string }) {
  const navigate = useNavigate()
  return (
    <RemotePage title="Session" back={props.back}>
      <EmptyState
        title="Session not found"
        detail={props.detail ?? 'It ended, or its machine does not show it to this browser.'}
        actionLabel="All machines"
        action={() => void navigate({ to: '/machines' })}
      />
    </RemotePage>
  )
}

function Session(props: { target: RemoteDevTarget }) {
  const target = props.target
  const back = remoteMachineHref(target.workspaceId, target.machineId)
  const [read, { refetch }] = createAsyncResource(() =>
    loadRemoteDevMachine(target.workspaceId, target.machineId)
  )
  refreshWhileVisible(refetch, () => read.loading, SESSION_REFRESH_MS)
  const machine = () => read.latest?.machine
  const session = () => machine()?.sessions.find((entry) => entry.id === target.sessionId)
  // A session that leaves the list while it is open keeps its last look, marked as ended.
  const [kept, setKept] = createSignal<RemoteDevSession>()
  createEffect(session, (now) => {
    if (now) setKept(now)
  })
  const shown = () => session() ?? kept()
  // Read once here: the terminal reads it while it mounts, where no new computation may start.
  const gone = createMemo(
    () => session() === undefined && machine() !== undefined && !machine()!.unavailable
  )
  return (
    <Switch>
      <Match when={read.error instanceof RemoteSignedOutError}>
        <RemotePage title="Session" back={back}>
          <SignedOut detail="Sign in again to see this session." />
        </RemotePage>
      </Match>
      <Match when={shown() && machine()}>
        {(owner) => (
          <SessionView
            target={target}
            back={back}
            machine={owner()}
            session={shown()!}
            gone={gone()}
            onChanged={refetch}
          />
        )}
      </Match>
      <Match when={read.error}>
        <RemotePage title="Session" back={back}>
          <EmptyState
            announceAs="alert"
            title="Can't load this session"
            detail="Check your connection and try again."
            actionLabel="Try again"
            action={() => refetch()}
          />
        </RemotePage>
      </Match>
      <Match when={read.latest?.access === 'needs_approval'}>
        <NeedsApproval workspaceId={target.workspaceId} back={back} />
      </Match>
      <Match when={read.latest}>
        <Missing
          back={back}
          {...(machine()?.unavailable ? { detail: machine()!.unavailable! } : {})}
        />
      </Match>
      <Match when={true}>
        <RemotePage title="Session" back={back} layout="fill" immersive>
          <LoadingIndicator label="Loading the session" class="flex-1" />
        </RemotePage>
      </Match>
    </Switch>
  )
}

function NeedsApproval(props: { workspaceId: string; back: string }) {
  const navigate = useNavigate()
  return (
    <RemotePage title="Session" back={props.back}>
      <EmptyState
        title="Pair this device first"
        detail="One of your machines has to approve this browser before it can show sessions."
        actionLabel="Pair"
        action={() =>
          void navigate({ to: '/machines/pair', search: { workspace: props.workspaceId } })
        }
      />
    </RemotePage>
  )
}

function SessionView(props: {
  target: RemoteDevTarget
  back: string
  machine: RemoteDevMachine
  session: RemoteDevSession
  /** The machine answered without this session: it ended or is no longer shared. */
  gone: boolean
  onChanged: () => void
}) {
  const [panel, setPanel] = createSignal<Panel>(props.session.terminal ? 'terminal' : 'chat')
  const [draft, setDraft] = createRemoteDraft(
    () => `follow-up:${props.target.workspaceId}:${props.machine.machineId}:${props.session.id}`
  )
  const [stopping, setStopping] = createSignal(false)
  const online = () => props.machine.state === 'online' && !props.machine.unavailable
  const canControl = createMemo(() => online() && !props.gone && props.machine.access === 'full')
  const canStop = () => canControl() && props.session.terminal?.running === true
  const chip = () => {
    if (props.gone) return { tone: 'neutral', label: 'Ended' } as const
    if (!online()) return { tone: 'neutral', label: 'Offline' } as const
    return sessionChip(props.session)
  }
  const subtitle = () =>
    [props.machine.name, sessionAgentName(props.session), props.session.branch]
      .filter(Boolean)
      .join(' · ')
  const lastRead = () =>
    props.machine.readAt === undefined
      ? undefined
      : seenAgo(new Date(props.machine.readAt).toISOString())
  const terminalKey = () => {
    const terminal = props.session.terminal
    return terminal ? `${terminal.id}:${terminal.generation}` : undefined
  }
  const terminal = createMemo(
    () => {
      const key = terminalKey()
      return key && props.session.terminal
        ? { key, id: props.session.terminal.id, generation: props.session.terminal.generation }
        : undefined
    },
    { equals: (left, right) => left?.key === right?.key }
  )
  const goBack = useRemoteBack()
  const copyLink = () => {
    const link = new URL(remoteDevSessionHref(props.target), window.location.origin).toString()
    navigator.clipboard.writeText(link).then(
      () => toast.success('Link copied'),
      () => toast.error('This browser did not allow the copy.')
    )
  }
  return (
    <RemotePage title={props.session.title} back={props.back} layout="fill" immersive>
      <header class="border-border @container flex shrink-0 flex-col border-b max-md:pt-safe">
        <div class="flex min-h-14 items-center gap-2 px-3">
          <ActionButton
            as={Link}
            to={props.back}
            onClick={(event: MouseEvent) => {
              if (!isPlainClick(event)) return
              event.preventDefault()
              goBack(props.back)
            }}
            variant="ghost"
            size="icon-sm"
            touchTarget="comfortable"
            class="md:hidden"
            aria-label="Back"
            tooltip="Back"
          >
            <ChevronLeft aria-hidden="true" />
          </ActionButton>
          <div class="flex min-w-0 flex-1 flex-col">
            <h1 class="truncate text-base font-semibold md:hidden">{props.session.title}</h1>
            <p class="text-muted-foreground truncate text-xs">
              {/* Large text leaves no room beside the title, so the state goes below it. */}
              <span class="hidden @max-[18rem]:inline">{chip().label} · </span>
              {subtitle()}
            </p>
          </div>
          <StatusChip role="status" class="@max-[18rem]:hidden" {...chip()} />
          <DropdownMenu>
            <DropdownMenuTrigger
              as={ActionButton}
              variant="ghost"
              size="icon-sm"
              touchTarget="comfortable"
              aria-label="Session actions"
              tooltip="More"
            >
              <Ellipsis aria-hidden="true" />
            </DropdownMenuTrigger>
            <DropdownMenuContent>
              <DropdownMenuItem onSelect={() => props.onChanged()}>Refresh</DropdownMenuItem>
              <DropdownMenuItem onSelect={copyLink}>Copy link</DropdownMenuItem>
              <Show when={canStop()}>
                <DropdownMenuItem onSelectAfterClose={() => setStopping(true)}>
                  Stop…
                </DropdownMenuItem>
              </Show>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
        <div class="flex items-center justify-between gap-2 overflow-x-auto px-3 pb-2">
          <ChoiceGroup
            touchTarget="comfortable"
            aria-label="Session view"
            value={panel()}
            size="md"
            options={[
              { value: 'terminal', label: 'Terminal' },
              { value: 'chat', label: 'Chat' },
              { value: 'changes', label: 'Changes' },
            ]}
            onChange={setPanel}
          />
          <Show when={(!online() || isStale(props.machine)) && lastRead()}>
            {(ago) => (
              <span class="text-muted-foreground min-w-0 truncate text-xs">Last read {ago()}</span>
            )}
          </Show>
        </div>
      </header>
      <Show when={online() && !props.gone}>
        <Approvals
          workspaceId={props.target.workspaceId}
          machine={props.machine}
          session={props.session}
          canControl={canControl()}
          onChanged={props.onChanged}
        />
      </Show>
      <Show
        when={online()}
        fallback={
          <div class="flex-1 p-4">
            <EmptyState
              title={`${props.machine.name} is not answering`}
              detail={`${props.machine.unavailable ?? 'It is offline.'} The session stays there and opens when it is back.`}
              actionLabel="Try again"
              action={() => props.onChanged()}
            />
          </div>
        }
      >
        <div class={cn('flex min-h-0 flex-1 flex-col', { hidden: panel() !== 'terminal' })}>
          <Show
            when={terminal()}
            keyed
            fallback={
              <div class="flex-1 p-4">
                <EmptyState
                  title="No terminal open"
                  detail="This session has no running terminal. Its conversation and changes are still here."
                />
              </div>
            }
          >
            {(open) => (
              <DevTerminal
                workspaceId={props.target.workspaceId}
                machine={props.machine}
                terminal={open}
                label={`${props.session.title} terminal`}
                canControl={canControl()}
                active={panel() === 'terminal'}
              />
            )}
          </Show>
        </div>
        <Show when={panel() === 'chat' && `run-${props.session.generation}`} keyed>
          {(_run) => (
            <DevChat
              workspaceId={props.target.workspaceId}
              machine={props.machine}
              session={props.session}
              canControl={canControl()}
              draft={draft()}
              onDraft={setDraft}
              onOpenTerminal={() => setPanel('terminal')}
              onAnswered={props.onChanged}
            />
          )}
        </Show>
        <Show when={panel() === 'changes'}>
          <DevChanges
            workspaceId={props.target.workspaceId}
            machine={props.machine}
            session={props.session}
            canControl={canControl()}
          />
        </Show>
      </Show>
      <Show when={stopping()}>
        <StopDialog
          machineName={props.machine.name}
          stop={async () => {
            const running = props.session.terminal
            if (running)
              await interruptRemoteSession(props.target.workspaceId, props.machine, running)
          }}
          onClose={() => setStopping(false)}
          onDone={() => {
            setStopping(false)
            props.onChanged()
          }}
        />
      </Show>
    </RemotePage>
  )
}

function StopDialog(props: {
  machineName: string
  stop: () => Promise<void>
  onClose: () => void
  onDone: () => void
}) {
  const { busy, run } = useAction('Stop did not reach the session.', 'remote-dev-stop')
  return (
    <ModalDialog
      open
      size="fit"
      title="Stop what is running?"
      onClose={() => props.onClose()}
      footer={
        <div class="flex justify-end gap-2">
          <Button type="button" variant="ghost" onClick={() => props.onClose()}>
            Keep running
          </Button>
          <Button
            type="button"
            variant="destructive"
            disabled={busy()}
            onClick={() => void run(props.stop).then((done) => done && props.onDone())}
          >
            Stop
          </Button>
        </div>
      }
    >
      <p class="text-sm">
        This stops what the session is doing on {props.machineName}. What it already changed stays.
      </p>
    </ModalDialog>
  )
}

/**
 * The permission prompts the session's agent waits on, above whichever view is open. The machine's
 * own approval authority decides; an answer to a prompt that moved on is refused there and re-read.
 */
function Approvals(props: {
  workspaceId: string
  machine: RemoteDevMachine
  session: RemoteDevSession
  canControl: boolean
  onChanged: () => void
}) {
  const [items, setItems] = createSignal<readonly RemoteDevApproval[]>([])
  const { busy, run } = useAction('The answer was not taken.', 'remote-dev-approval-error')
  let alive = true
  onCleanup(() => (alive = false))
  const read = async () => {
    try {
      const next = await readRemoteApprovals(props.workspaceId, props.machine, props.session)
      if (alive) setItems(next)
    } catch {
      // The session's own chip still says it waits; the next read tries again.
    }
  }
  onSettled(() => void read())
  refreshWhileVisible(() => void read(), busy, SESSION_REFRESH_MS)
  createEffect(
    () => props.session.need,
    () => {
      void read()
    }
  )
  const answer = async (approval: RemoteDevApproval, decision: 'approved' | 'denied') => {
    if (
      await run(() =>
        answerRemoteApproval(props.workspaceId, props.machine, props.session, approval, decision)
      )
    )
      props.onChanged()
    await read()
  }
  return (
    <div ref={keepFocus} class="contents">
      <Show when={items().length > 0}>
        <div class="border-border shrink-0 border-b p-3">
          <ItemGroup listLabel="Waiting for you">
            <For
              each={items()}
              keyed={(approval) =>
                `${approval.harnessRunId}:${approval.requestId}:${approval.effectDigest}`
              }
            >
              {(approval) => (
                <ItemGroupEntry
                  variant="outline"
                  size="lg"
                  stackTrailing
                  trailing={
                    <Show
                      when={props.canControl}
                      fallback={<span class="text-muted-foreground text-xs">View only</span>}
                    >
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        touchTarget="comfortable"
                        disabled={busy()}
                        aria-label={`Deny: ${approval().prompt.slice(0, 80)}`}
                        onClick={() => void answer(approval(), 'denied')}
                      >
                        Deny
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        touchTarget="comfortable"
                        disabled={busy()}
                        aria-label={`Allow once: ${approval().prompt.slice(0, 80)}`}
                        onClick={() => void answer(approval(), 'approved')}
                      >
                        Allow once
                      </Button>
                    </Show>
                  }
                >
                  <ItemTitle>Allow this?</ItemTitle>
                  <ItemDescription clamp={false} class="break-words">
                    {approval().prompt}
                  </ItemDescription>
                </ItemGroupEntry>
              )}
            </For>
          </ItemGroup>
        </div>
      </Show>
    </div>
  )
}
