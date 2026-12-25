import { createSignal, For, Match, Show, Switch } from 'solid-js'
import { Link, useNavigate } from '@tanstack/solid-router'
import { Folder, Plus, ShieldCheck } from '@lucide/solid'
import type { JSX } from '@solidjs/web'
import { HarnessMark } from '@adea-ai/dev-view/harness-mark'
import { cn } from '@adea-ai/app-ui/lib/utils'
import { LoadingSkeleton } from '@adea-ai/app-ui/components/loading-skeleton'
import { Button, buttonVariants } from '@adea-ai/ui/components/ui/button'
import { EmptyState } from '@adea-ai/ui/components/ui/empty'
import { itemVariants } from '@adea-ai/ui/components/ui/item'
import { StatusChip } from '@adea-ai/ui/components/ui/status-chip'
import { toast } from '@adea-ai/ui/components/ui/toast'

import { createAsyncResource } from '@adea-ai/state/async-resource'
import {
  isStale,
  loadRemoteDevMachine,
  readRemoteAgents,
  readRemoteCheckouts,
  type RemoteDevCheckout,
  type RemoteDevMachine,
} from '../../../lib/remote-dev'
import { REMOTE_DEV_REFRESH_MS, refreshWhileVisible } from '../../../lib/remote-dev-watch'
import { machineDiagnostics } from '../../../lib/remote-diagnostics'
import { seenAgo, type RemoteMachine } from '../../../lib/remote-machines'
import { isActiveSession } from '../../../lib/remote-session-list'
import { SessionRow } from '../dev-session-status'
import { LinkList } from '../link-row'
import {
  MACHINE_STATE,
  MachineActionsButton,
  MachinesState,
  RefreshButton,
  useRemoteMachines,
} from '../remote-machines-view'
import { RemotePage, RemoteSection } from '../shell/remote-page'

/**
 * One machine (adea#429): whether it answers, what this device may do there, its sessions, and what
 * it has to work with. Everything under "Sessions" and "Setup" is the machine's own answer; while it
 * is offline the page says so and shows only what the account knows about it.
 */
export function MachinePage(props: { workspaceId: string; deviceId: string }) {
  const { machines, refetch } = useRemoteMachines()
  const [dev, { refetch: refetchDev }] = createAsyncResource(() =>
    loadRemoteDevMachine(props.workspaceId, `account:${props.deviceId}`)
  )
  refreshWhileVisible(refetchDev, () => dev.loading, REMOTE_DEV_REFRESH_MS)
  const machine = () =>
    machines.latest?.find(
      (entry) => entry.id === props.deviceId && entry.workspaceId === props.workspaceId
    )
  const refresh = () => {
    refetch()
    refetchDev()
  }
  return (
    <RemotePage
      title={machine()?.name ?? 'Machine'}
      back="/machines"
      actions={
        <>
          <RefreshButton busy={machines.loading || dev.loading} onRefresh={refresh} />
          <Show when={machine()}>
            {(found) => <MachineActionsButton machine={found()} onChanged={refresh} />}
          </Show>
        </>
      }
    >
      <MachinesState machines={machines} refetch={refetch}>
        {() => (
          <Show when={machine()} fallback={<NotFound />}>
            {(found) => (
              <MachineDetail
                machine={found()}
                access={dev.latest?.access}
                dev={dev.latest?.machine}
                loading={dev.loading && !dev.latest}
              />
            )}
          </Show>
        )}
      </MachinesState>
    </RemotePage>
  )
}

function NotFound() {
  const navigate = useNavigate()
  return (
    <EmptyState
      title="Machine not found"
      detail="It was removed, or it belongs to another account."
      actionLabel="All machines"
      action={() => void navigate({ to: '/machines' })}
    />
  )
}

function MachineDetail(props: {
  machine: RemoteMachine
  access: 'connected' | 'needs_approval' | 'no_machine' | undefined
  dev: RemoteDevMachine | undefined
  loading: boolean
}) {
  const navigate = useNavigate()
  const answers = () => props.dev?.state === 'online' && !props.dev.unavailable
  const what = () =>
    [
      props.machine.platform,
      props.machine.softwareVersion && `ADEA ${props.machine.softwareVersion}`,
      props.machine.workspaceName,
    ]
      .filter(Boolean)
      .join(' · ')
  const seen = () => (props.machine.state === 'online' ? null : seenAgo(props.machine.lastSeenAt))
  const readAgo = () =>
    props.dev && isStale(props.dev) && props.dev.readAt !== undefined
      ? seenAgo(new Date(props.dev.readAt).toISOString())
      : null
  return (
    <>
      <div class="mb-6 flex items-center gap-3">
        <div class="flex min-w-0 flex-1 flex-col gap-0.5">
          <p class="truncate text-sm">{what()}</p>
          <Show when={seen()}>
            {(ago) => <p class="text-muted-foreground truncate text-xs">Last seen {ago()}</p>}
          </Show>
        </div>
        <StatusChip {...MACHINE_STATE[props.machine.state]} />
      </div>
      <Switch>
        <Match when={props.machine.state === 'revoked'}>
          <EmptyState
            title="Revoked"
            detail="Nothing reaches this machine through Octy. Pair it again from that machine to use it."
          />
        </Match>
        <Match when={props.access === 'needs_approval'}>
          <EmptyState
            title="Pair this device first"
            detail="One of your machines has to approve this browser before it can show sessions."
            actionLabel="Pair"
            action={() =>
              void navigate({
                to: '/machines/pair',
                search: { workspace: props.machine.workspaceId },
              })
            }
          />
        </Match>
        <Match when={props.loading}>
          <LoadingSkeleton label="Asking the machine" count={3} />
        </Match>
        <Match when={props.dev}>
          {(dev) => (
            <>
              <RemoteSection title="Sessions" count={dev().sessions.filter(isActiveSession).length}>
                <Show when={dev().unavailable}>
                  {(why) => (
                    <p class="text-muted-foreground text-sm">
                      {why()}
                      {readAgo() ? `. Last read ${readAgo()}.` : '.'}
                    </p>
                  )}
                </Show>
                <Show
                  when={dev().sessions.length > 0}
                  fallback={
                    <Show when={answers()}>
                      <p class="text-muted-foreground text-sm">Nothing is open here.</p>
                    </Show>
                  }
                >
                  <LinkList label={`Sessions on ${props.machine.name}`}>
                    <For each={dev().sessions} keyed={(session) => session.id}>
                      {(session) => (
                        <SessionRow
                          workspaceId={props.machine.workspaceId}
                          machineId={dev().machineId}
                          session={session()}
                        />
                      )}
                    </For>
                  </LinkList>
                </Show>
                <Show when={answers() && dev().access === 'full'}>
                  <Link
                    to="/machines/new"
                    search={{ workspace: props.machine.workspaceId, machine: dev().machineId }}
                    class={cn(buttonVariants({ size: 'lg' }), 'w-full')}
                  >
                    <Plus aria-hidden="true" />
                    New session here
                  </Link>
                </Show>
              </RemoteSection>
              <Show when={answers()}>
                <Setup workspaceId={props.machine.workspaceId} machine={dev()} />
              </Show>
            </>
          )}
        </Match>
        <Match when={props.access}>
          <EmptyState
            title={`${props.machine.name} does not share sessions here`}
            detail="Open ADEA on that machine and let this device see or control it, under Settings and Machines."
          />
        </Match>
      </Switch>
      <Diagnostics machine={props.machine} dev={props.dev} access={props.access} />
    </>
  )
}

/** One fact about the machine: a label and its value on one line. */
function Fact(props: { icon?: JSX.Element; label: string; value: JSX.Element }) {
  return (
    <li class={itemVariants({ variant: 'outline', size: 'lg' })}>
      <Show when={props.icon}>
        {(icon) => (
          <span class="flex size-8 shrink-0 items-center justify-center [&_svg]:size-5">
            {icon()}
          </span>
        )}
      </Show>
      <span class="min-w-0 flex-1 font-medium">{props.label}</span>
      <span class="text-muted-foreground max-w-3/5 text-end text-sm">{props.value}</span>
    </li>
  )
}

function Setup(props: { workspaceId: string; machine: RemoteDevMachine }) {
  const [agents] = createAsyncResource(() =>
    readRemoteAgents(props.workspaceId, props.machine).catch(() => undefined)
  )
  const [checkouts] = createAsyncResource(() =>
    readRemoteCheckouts(props.workspaceId, props.machine).catch(() => undefined)
  )
  const projects = () => projectsOf(checkouts.latest ?? [])
  const ways = () =>
    [
      'Project folder',
      props.machine.modes?.worktree && 'Worktree',
      props.machine.modes?.sandbox && 'Sandbox',
    ]
      .filter(Boolean)
      .join(', ')
  return (
    <>
      <RemoteSection title="Access">
        <ul aria-label="Access" class="flex flex-col gap-2">
          <Fact
            icon={<ShieldCheck aria-hidden="true" />}
            label="This device"
            value={props.machine.access === 'full' ? 'Can view and control' : 'Can view'}
          />
          <Fact label="Sessions can run in" value={ways()} />
          <Fact label="Connection" value="Encrypted, through ADEA" />
        </ul>
        <p class="text-muted-foreground text-xs">
          Change what this device may do on {props.machine.name}, in Settings and Machines there.
        </p>
      </RemoteSection>
      <RemoteSection title="Agents" {...(agents.latest ? { count: agents.latest.length } : {})}>
        <Switch>
          <Match when={agents.loading && !agents.latest}>
            <LoadingSkeleton label="Loading agents" count={2} />
          </Match>
          <Match when={agents.latest === undefined}>
            <p class="text-muted-foreground text-sm">The machine did not list its agents.</p>
          </Match>
          <Match when={agents.latest!.length === 0}>
            <p class="text-muted-foreground text-sm">No agent is installed there.</p>
          </Match>
          <Match when={agents.latest}>
            {(list) => (
              <ul aria-label="Agents" class="flex flex-col gap-2">
                <For each={list()}>
                  {(agent) => (
                    <Fact
                      icon={<HarnessMark harnessId={agent.family} class="size-5" />}
                      label={agent.name}
                      value={agent.blocked ?? agent.version ?? 'Ready'}
                    />
                  )}
                </For>
              </ul>
            )}
          </Match>
        </Switch>
      </RemoteSection>
      <RemoteSection title="Projects" {...(checkouts.latest ? { count: projects().length } : {})}>
        <Switch>
          <Match when={checkouts.loading && !checkouts.latest}>
            <LoadingSkeleton label="Loading projects" count={2} />
          </Match>
          <Match when={checkouts.latest === undefined}>
            <p class="text-muted-foreground text-sm">The machine did not list its projects.</p>
          </Match>
          <Match when={projects().length === 0}>
            <p class="text-muted-foreground text-sm">No project is shared with this device.</p>
          </Match>
          <Match when={checkouts.latest}>
            <ul aria-label="Projects" class="flex flex-col gap-2">
              <For each={projects()}>
                {(project) => (
                  <Fact
                    icon={<Folder aria-hidden="true" />}
                    label={project.label}
                    value={
                      project.worktrees > 0
                        ? `${project.worktrees} ${project.worktrees === 1 ? 'worktree' : 'worktrees'}`
                        : (project.branch ?? '')
                    }
                  />
                )}
              </For>
            </ul>
          </Match>
        </Switch>
      </RemoteSection>
    </>
  )
}

/** A machine's checkouts as projects: the folder itself, with how many worktrees it has. */
function projectsOf(checkouts: readonly RemoteDevCheckout[]) {
  const projects = new Map<string, { label: string; branch?: string; worktrees: number }>()
  for (const checkout of checkouts) {
    const project = projects.get(checkout.projectId)
    if (project) project.worktrees += 1
    else
      projects.set(checkout.projectId, {
        label: checkout.label,
        ...(checkout.branch ? { branch: checkout.branch } : {}),
        worktrees: checkout.primary ? 0 : 1,
      })
  }
  return [...projects.values()]
}

/** What to send when something is wrong: states and versions, with no names, keys or content. */
function Diagnostics(props: {
  machine: RemoteMachine
  dev: RemoteDevMachine | undefined
  access: string | undefined
}) {
  const [copied, setCopied] = createSignal(false)
  const copy = () =>
    navigator.clipboard.writeText(machineDiagnostics(props.machine, props.dev, props.access)).then(
      () => setCopied(true),
      () => toast.error('This browser did not allow the copy.')
    )
  return (
    <Button
      type="button"
      variant="outline"
      size="sm"
      touchTarget="comfortable"
      onClick={() => void copy()}
    >
      {copied() ? 'Diagnostics copied' : 'Copy diagnostics'}
    </Button>
  )
}
