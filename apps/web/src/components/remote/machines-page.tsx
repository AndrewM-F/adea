import { createMemo, createSignal, For, Match, Show, Switch } from 'solid-js'
import { Link, useNavigate } from '@tanstack/solid-router'
import { Bell, BellRing, Laptop, Plus, Search, Smartphone } from '@lucide/solid'
import { ChoiceGroup } from '@adea-ai/app-ui/components/choice-group'
import { LoadingSkeleton } from '@adea-ai/app-ui/components/loading-skeleton'
import { ActionButton } from '@adea-ai/ui/components/composites/action-button'
import { Button } from '@adea-ai/ui/components/ui/button'
import { InputGroup, InputGroupAddon, InputGroupInput } from '@adea-ai/ui/components/ui/input-group'
import { StatusChip } from '@adea-ai/ui/components/ui/status-chip'

import type { RemoteDevMachine } from '../../lib/remote-dev'
import { remoteDevSessionHref, remoteMachineHref } from '../../lib/remote-dev-link'
import { useRemoteDev, useRemoteDevAlerts } from '../../lib/remote-dev-watch'
import {
  filterSessions,
  isActiveSession,
  machineSummary,
  remoteSessionRows,
  type SessionFilter,
} from '../../lib/remote-session-list'
import { RemoteSignedOutError, type RemoteMachine } from '../../lib/remote-machines'
import { sessionAgentName, SessionRow } from './dev-session-status'
import { LinkList, LinkRow } from './link-row'
import {
  MACHINE_STATE,
  MachinesState,
  RefreshButton,
  useRemoteMachines,
} from './remote-machines-view'
import { SignedOut } from './signed-out'
import { RemotePage, RemoteSection } from './shell/remote-page'

const FILTERS = [
  { value: 'active', label: 'Active' },
  { value: 'needs', label: 'Needs you' },
  { value: 'all', label: 'All' },
] as const

/**
 * Machines (adea#429, adea#407): every machine of the account with whether it is reachable now, and
 * the Dev sessions on all of them in one list. What a machine shows depends on its own grant for
 * this phone; one that is offline keeps its last known sessions, marked as such.
 */
export function MachinesPage() {
  const navigate = useNavigate()
  const { machines, refetch: refetchMachines } = useRemoteMachines()
  const { dev, refetch: refetchDev } = useRemoteDev()
  const alerts = useRemoteDevAlerts(
    dev,
    refetchDev,
    (target) => void navigate({ to: remoteDevSessionHref(target) })
  )
  const refresh = () => {
    refetchMachines()
    refetchDev()
  }
  const devMachine = (machine: RemoteMachine): RemoteDevMachine | undefined =>
    dev.latest?.workspaces
      .find((workspace) => workspace.workspaceId === machine.workspaceId)
      ?.machines.find((entry) => entry.machineId === `account:${machine.id}`)
  const unpaired = () =>
    dev.latest?.workspaces.filter((workspace) => workspace.access === 'needs_approval') ?? []
  const canStart = () =>
    dev.latest?.workspaces.some((workspace) =>
      workspace.machines.some(
        (machine) => machine.state === 'online' && !machine.unavailable && machine.access === 'full'
      )
    )
  return (
    <RemotePage
      title="Machines"
      actions={
        <>
          <RefreshButton busy={machines.loading || dev.loading} onRefresh={refresh} />
          <Show when={alerts.supported}>
            <ActionButton
              variant="ghost"
              size="icon-sm"
              touchTarget="comfortable"
              aria-pressed={alerts.on() ? 'true' : 'false'}
              aria-label="Alert me when a session needs me"
              tooltip={alerts.on() ? 'Alerts on' : 'Alert me when a session needs me'}
              onClick={() => void alerts.toggle()}
            >
              <Show when={alerts.on()} fallback={<Bell aria-hidden="true" />}>
                <BellRing aria-hidden="true" />
              </Show>
            </ActionButton>
          </Show>
          <Button
            as={Link}
            to="/machines/pair"
            variant="outline"
            size="sm"
            touchTarget="comfortable"
          >
            Pair
          </Button>
          <Show when={canStart()}>
            <Button as={Link} to="/machines/new" size="sm" touchTarget="comfortable">
              <Plus aria-hidden="true" />
              New session
            </Button>
          </Show>
        </>
      }
    >
      <Show when={unpaired().length > 0}>
        <div class="mb-6">
          <LinkList label="Workspaces to pair with">
            <For each={unpaired()}>
              {(workspace) => (
                <LinkRow
                  to="/machines/pair"
                  search={{ workspace: workspace.workspaceId }}
                  icon={<Smartphone aria-hidden="true" />}
                  title={`Pair with ${workspace.workspaceName}`}
                  description="To see sessions and work on its machines from here"
                />
              )}
            </For>
          </LinkList>
        </div>
      </Show>
      <Show
        when={
          dev.error instanceof RemoteSignedOutError &&
          !(machines.error instanceof RemoteSignedOutError)
        }
      >
        <SignedOut detail="Sign in again to see your sessions." />
      </Show>
      <MachinesState machines={machines} refetch={refetchMachines}>
        {(list) => (
          <RemoteSection title="Your machines" count={list().length}>
            <LinkList label="Machines">
              <For each={list()} keyed={(machine) => machine.id}>
                {(machine) => (
                  <LinkRow
                    to={remoteMachineHref(machine().workspaceId, machine().id)}
                    icon={<Laptop aria-hidden="true" />}
                    title={machine().name}
                    description={machineSummary(machine(), devMachine(machine()), sessionAgentName)}
                    trailing={<StatusChip {...MACHINE_STATE[machine().state]} />}
                  />
                )}
              </For>
            </LinkList>
          </RemoteSection>
        )}
      </MachinesState>
      <Sessions
        read={dev.latest?.workspaces}
        loading={dev.loading && !dev.latest}
        show={(machines.latest?.length ?? 0) > 0}
      />
    </RemotePage>
  )
}

/** Every machine's sessions together, searched and narrowed; what needs the person comes first. */
function Sessions(props: {
  read: Parameters<typeof remoteSessionRows>[0] | undefined
  loading: boolean
  show: boolean
}) {
  const [filter, setFilter] = createSignal<SessionFilter>('active')
  const [query, setQuery] = createSignal('')
  const rows = createMemo(() => remoteSessionRows(props.read ?? []))
  const shown = createMemo(() => filterSessions(rows(), filter(), query()))
  const active = () => rows().filter((row) => isActiveSession(row.session)).length
  return (
    <Switch>
      <Match when={props.loading && props.show}>
        <RemoteSection title="Sessions">
          <LoadingSkeleton label="Loading sessions" count={3} />
        </RemoteSection>
      </Match>
      <Match when={rows().length > 0}>
        <RemoteSection title="Active sessions" count={active()}>
          <div class="flex flex-wrap items-center gap-2">
            <ChoiceGroup
              touchTarget="comfortable"
              aria-label="Sessions to show"
              value={filter()}
              options={FILTERS}
              onChange={setFilter}
            />
            <InputGroup class="min-w-40 flex-1">
              <InputGroupAddon>
                <Search aria-hidden="true" />
              </InputGroupAddon>
              <InputGroupInput
                type="search"
                aria-label="Search sessions"
                placeholder="Search"
                value={query()}
                onInput={(event) => setQuery(event.currentTarget.value)}
              />
            </InputGroup>
          </div>
          <Show
            when={shown().length > 0}
            fallback={
              <p role="status" class="text-muted-foreground py-4 text-sm">
                {query().trim()
                  ? 'No session matches.'
                  : filter() === 'needs'
                    ? 'Nothing needs you.'
                    : 'Nothing is running.'}
              </p>
            }
          >
            <LinkList label="Sessions">
              {/* By session: a list read again keeps the row a finger or the keyboard is on. */}
              <For
                each={shown()}
                keyed={(row) => `${row.workspaceId} ${row.machineId} ${row.session.id}`}
              >
                {(row) => (
                  <SessionRow
                    workspaceId={row().workspaceId}
                    machineId={row().machineId}
                    machineName={row().machineName}
                    session={row().session}
                  />
                )}
              </For>
            </LinkList>
          </Show>
        </RemoteSection>
      </Match>
    </Switch>
  )
}
