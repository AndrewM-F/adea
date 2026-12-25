import { createAsyncResource } from '@adea-ai/state/async-resource'
import { For, Match, Show, Switch } from 'solid-js'
import { Users } from '@lucide/solid'
import { Avatar, AvatarFallback } from '@adea-ai/ui/components/ui/avatar'
import { Badge } from '@adea-ai/ui/components/ui/badge'
import { EmptyState } from '@adea-ai/ui/components/ui/empty'
import {
  ItemDescription,
  ItemGroup,
  ItemGroupEntry,
  ItemTitle,
} from '@adea-ai/ui/components/ui/item'
import { LoadingSkeleton } from '@adea-ai/app-ui/components/loading-skeleton'

import { RemoteSignedOutError } from '../../lib/remote-machines'
import { loadRemoteTeams, type RemoteTeam } from '../../lib/remote-team'
import { RefreshButton } from './remote-machines-view'
import { RemotePage, RemoteSection } from './shell/remote-page'

const ROLE_LABEL = { owner: 'Owner', admin: 'Admin', member: 'Member' } as const

function WorkspaceTeam(props: { team: RemoteTeam }) {
  const count = () => props.team.agents.length + props.team.people.length
  return (
    <RemoteSection title={props.team.workspaceName} count={count()}>
      <ItemGroup listLabel={`${props.team.workspaceName} team`}>
        <For each={props.team.agents}>
          {(agent) => (
            <ItemGroupEntry
              variant="outline"
              size="lg"
              media={
                <Avatar size="md">
                  <AvatarFallback name={agent.name} />
                </Avatar>
              }
              trailing={
                <Show when={agent.lead}>
                  <Badge variant="outline">Lead</Badge>
                </Show>
              }
            >
              <ItemTitle>{agent.name}</ItemTitle>
              <ItemDescription>{agent.role ?? 'Agent'}</ItemDescription>
            </ItemGroupEntry>
          )}
        </For>
        <For each={props.team.people}>
          {(person) => (
            <ItemGroupEntry
              variant="outline"
              size="lg"
              media={
                <Avatar size="md">
                  <AvatarFallback name={person.name} />
                </Avatar>
              }
            >
              <ItemTitle>{person.name}</ItemTitle>
              <ItemDescription>{ROLE_LABEL[person.role]}</ItemDescription>
            </ItemGroupEntry>
          )}
        </For>
      </ItemGroup>
    </RemoteSection>
  )
}

/**
 * Team (Octy Mobile R1). Each workspace's agents, lead first, then its people. Polls, XP and
 * mission mode stay post-MVP, as on the canvas.
 */
export function TeamPage() {
  const [teams, { refetch }] = createAsyncResource(loadRemoteTeams)
  return (
    <RemotePage
      title="People and agents"
      back="/settings"
      actions={<RefreshButton busy={teams.loading} onRefresh={() => void refetch()} />}
    >
      <Switch>
        <Match when={teams.error instanceof RemoteSignedOutError}>
          <EmptyState
            announceAs="alert"
            title="Signed out"
            detail="Sign in again to see your team."
            actionLabel="Sign in"
            action={() => window.location.assign('/auth/sign-in?returnTo=%2Fsettings%2Fteam')}
          />
        </Match>
        <Match when={teams.error}>
          <EmptyState
            announceAs="alert"
            title="Can't load your team"
            detail="Check your connection and try again."
            actionLabel="Try again"
            action={() => void refetch()}
          />
        </Match>
        <Match when={teams.loading && !teams.latest}>
          <LoadingSkeleton label="Loading team" />
        </Match>
        <Match when={teams.latest?.every((team) => team.agents.length + team.people.length === 0)}>
          <EmptyState
            icon={<Users aria-hidden="true" />}
            title="No one here yet"
            detail="Agents and people you add in ADEA show here."
          />
        </Match>
        <Match when={teams.latest}>
          {(list) => (
            <For each={list().filter((team) => team.agents.length + team.people.length > 0)}>
              {(team) => <WorkspaceTeam team={team} />}
            </For>
          )}
        </Match>
      </Switch>
    </RemotePage>
  )
}
