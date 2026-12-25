import { createEffect, createMemo, createSignal, For, Match, Show, Switch } from 'solid-js'
import { useNavigate } from '@tanstack/solid-router'
import { Folder, Laptop, Search, SquareTerminal } from '@lucide/solid'
import { HarnessMark } from '@adea-ai/dev-view/harness-mark'
import { LoadingSkeleton } from '@adea-ai/app-ui/components/loading-skeleton'
import { Button } from '@adea-ai/ui/components/ui/button'
import { EmptyState } from '@adea-ai/ui/components/ui/empty'
import { FormField } from '@adea-ai/ui/components/ui/field'
import { InputGroup, InputGroupAddon, InputGroupInput } from '@adea-ai/ui/components/ui/input-group'
import { RadioGroup, RadioGroupItem } from '@adea-ai/ui/components/ui/radio-group'
import { Switch as Toggle } from '@adea-ai/ui/components/ui/switch'
import { Textarea } from '@adea-ai/ui/components/ui/textarea'

import { createAsyncResource } from '@adea-ai/state/async-resource'
import { createOnce, keptRequestKeys } from '@adea-ai/workspace-ui/kept-request-keys'
import {
  readRemoteAgents,
  readRemoteCheckouts,
  startRemoteSession,
  type RemoteDevMachine,
  type RemoteStartAgent,
} from '../../../lib/remote-dev'
import { remoteDevSessionHref } from '../../../lib/remote-dev-link'
import { createRemoteDraft } from '../../../lib/remote-draft'
import { useRemoteDev } from '../../../lib/remote-dev-watch'
import { RemoteSignedOutError } from '../../../lib/remote-machines'
import { refusalText, useAction } from '../dev-session-status'
import { SignedOut } from '../signed-out'
import { RemotePage, RemoteSection } from '../shell/remote-page'

/** Projects shown before search is offered. */
const SEARCH_FROM = 6

type Host = Readonly<{ workspaceId: string; workspaceName: string; machine: RemoteDevMachine }>
type AgentChoice = 'default' | 'shell' | string

const hostKey = (host: Host) => `${host.workspaceId} ${host.machine.machineId}`

/**
 * A new Dev session (adea#407): which machine, which project, what runs in it and whether it works
 * in its own worktree. The person names the machine; it is never picked for them once there is more
 * than one, and a machine that stops answering is not swapped for another.
 */
export function NewSessionPage(props: {
  workspaceId?: string | undefined
  machineId?: string | undefined
}) {
  const navigate = useNavigate()
  const { dev, refetch } = useRemoteDev()
  // A machine offered here stays while it does not answer: what was chosen and typed for it is on
  // this page, and starting says it did not answer.
  const offered = new Set<string>()
  const offers = (workspaceId: string, machine: RemoteDevMachine) => {
    const key = `${workspaceId} ${machine.machineId}`
    if (machine.state !== 'online' || machine.unavailable) return offered.has(key)
    if (machine.access !== 'full') return false
    offered.add(key)
    return true
  }
  const hosts = createMemo((): Host[] =>
    (dev.latest?.workspaces ?? []).flatMap((workspace) =>
      workspace.machines
        .filter((machine) => offers(workspace.workspaceId, machine))
        .map((machine) => ({
          workspaceId: workspace.workspaceId,
          workspaceName: workspace.workspaceName,
          machine,
        }))
    )
  )
  const [picked, setPicked] = createSignal<string | undefined>(
    props.workspaceId && props.machineId ? `${props.workspaceId} ${props.machineId}` : undefined
  )
  /** The machine answered this read, so `hosts` says whether it may start a session. */
  const answered = (key: string) =>
    (dev.latest?.workspaces ?? []).some((workspace) =>
      workspace.machines.some(
        (machine) =>
          machine.state === 'online' &&
          !machine.unavailable &&
          hostKey({ ...workspace, machine }) === key
      )
    )
  // The machine being filled in stays while it misses a read: what was written for it is kept, and
  // it says itself when it cannot start.
  const host = createMemo((before: Host | undefined): Host | undefined => {
    const wanted = picked() ?? (before && hostKey(before))
    if (wanted === undefined) return hosts().length === 1 ? hosts()[0] : undefined
    return (
      hosts().find((entry) => hostKey(entry) === wanted) ??
      (before && hostKey(before) === wanted && !answered(wanted) ? before : undefined)
    )
  })
  const listed = () => {
    const kept = host()
    return !kept || hosts().includes(kept) ? hosts() : [...hosts(), kept]
  }
  const several = () => new Set(hosts().map((entry) => entry.workspaceId)).size > 1
  return (
    <RemotePage title="New session" back="/machines">
      <Switch>
        <Match when={dev.error instanceof RemoteSignedOutError}>
          <SignedOut detail="Sign in again to start a session." />
        </Match>
        <Match when={dev.error && !dev.latest}>
          <EmptyState
            announceAs="alert"
            title="Can't load your machines"
            detail="Check your connection and try again."
            actionLabel="Try again"
            action={() => refetch()}
          />
        </Match>
        <Match when={!dev.latest}>
          <LoadingSkeleton label="Loading machines" count={3} />
        </Match>
        <Match when={listed().length === 0}>
          <EmptyState
            title="No machine can start one"
            detail="A machine has to be online and let this device control it."
            actionLabel="See machines"
            action={() => void navigate({ to: '/machines' })}
          />
        </Match>
        <Match when={dev.latest}>
          <RemoteSection title="Machine">
            <RadioGroup
              aria-label="Machine"
              value={host() ? hostKey(host()!) : ''}
              onChange={setPicked}
            >
              <For each={listed()} keyed={hostKey}>
                {(entry) => (
                  <RadioGroupItem
                    variant="card"
                    value={hostKey(entry())}
                    media={<Laptop class="size-5" aria-hidden="true" />}
                    label={entry().machine.name}
                    {...(several() ? { description: entry().workspaceName } : {})}
                  />
                )}
              </For>
            </RadioGroup>
          </RemoteSection>
          <Show when={host() && hostKey(host()!)} keyed>
            {(key) => (
              <StartOn
                host={listed().find((entry) => hostKey(entry) === key)!}
                onStarted={(sessionId) => {
                  const chosen = host()
                  if (!chosen) return
                  void navigate({
                    to: remoteDevSessionHref({
                      workspaceId: chosen.workspaceId,
                      machineId: chosen.machine.machineId,
                      sessionId,
                    }),
                    replace: true,
                  })
                }}
              />
            )}
          </Show>
        </Match>
      </Switch>
    </RemotePage>
  )
}

function StartOn(props: { host: Host; onStarted: (sessionId: string) => void }) {
  const { workspaceId, machine } = props.host
  const [checkouts, { refetch }] = createAsyncResource(() =>
    readRemoteCheckouts(workspaceId, machine)
  )
  // A machine that cannot list its agents still starts its default one.
  const [agents] = createAsyncResource(() => readRemoteAgents(workspaceId, machine).catch(() => []))
  const [choice, setChoice] = createSignal<string>()
  const [query, setQuery] = createSignal('')
  const [agent, setAgent] = createSignal<AgentChoice>('default')
  const [worktree, setWorktree] = createSignal(false)
  const [prompt, setPrompt, clearSent] = createRemoteDraft(
    () => `prompt:${workspaceId}:${machine.machineId}`
  )
  createEffect(
    () => checkouts.latest,
    (list) => {
      if (list && choice() === undefined) setChoice(list[0]?.worktreeId)
    }
  )
  const chosen = () => checkouts.latest?.find((entry) => entry.worktreeId === choice())
  const shown = () => {
    const words = query().trim().toLowerCase()
    return (checkouts.latest ?? []).filter((entry) =>
      `${entry.label} ${entry.branch ?? ''}`.toLowerCase().includes(words)
    )
  }
  const canWorktree = () => machine.modes?.worktree === true && chosen()?.headSha !== undefined
  const { busy, run } = useAction('The session did not start.', 'remote-dev-start-error')
  const start = () => {
    const checkout = chosen()
    if (!checkout) return
    const wanted = agent()
    const written = prompt()
    const runs: RemoteStartAgent =
      wanted === 'default' || wanted === 'shell' ? wanted : { installationId: wanted }
    void run(async () => {
      const wants = {
        checkout,
        agent: runs,
        newWorktree: worktree() && canWorktree(),
        ...(wanted === 'shell' ? {} : { prompt: written }),
      }
      const content = [workspaceId, machine.machineId, { ...wants, checkout: checkout.worktreeId }]
      const started = await createOnce('remote-session', content, (requestKey) =>
        startRemoteSession(workspaceId, machine, {
          ...wants,
          requestKey,
          // The next try is a new session: the machine would answer this key with the one it lost.
          onTakenBack: () => keptRequestKeys.done('remote-session', content),
        })
      )
      clearSent(written)
      props.onStarted(started.runtimeSessionId)
    })
  }
  return (
    <Switch>
      <Match when={checkouts.latest?.length === 0}>
        <EmptyState
          title="No project to work in"
          detail={`Add a project in ADEA on ${machine.name} first.`}
        />
      </Match>
      <Match when={checkouts.latest}>
        {(list) => (
          <>
            <RemoteSection title="Project">
              <Show when={list().length > SEARCH_FROM}>
                <InputGroup>
                  <InputGroupAddon>
                    <Search aria-hidden="true" />
                  </InputGroupAddon>
                  <InputGroupInput
                    type="search"
                    aria-label="Search projects"
                    placeholder="Search projects"
                    value={query()}
                    onInput={(event) => setQuery(event.currentTarget.value)}
                  />
                </InputGroup>
              </Show>
              <Show
                when={shown().length > 0}
                fallback={
                  <p role="status" class="text-muted-foreground text-sm">
                    No project matches.
                  </p>
                }
              >
                <RadioGroup aria-label="Project" value={choice() ?? ''} onChange={setChoice}>
                  <For each={shown()}>
                    {(entry) => (
                      <RadioGroupItem
                        variant="card"
                        value={entry.worktreeId}
                        media={<Folder class="size-5" aria-hidden="true" />}
                        label={entry.label}
                        {...(entry.branch ? { description: entry.branch } : {})}
                      />
                    )}
                  </For>
                </RadioGroup>
              </Show>
            </RemoteSection>
            <RemoteSection title="Agent">
              <RadioGroup aria-label="Agent" value={agent()} onChange={setAgent}>
                <RadioGroupItem
                  variant="card"
                  value="default"
                  media={<Laptop class="size-5" aria-hidden="true" />}
                  label="Default agent"
                  description={`The one ${machine.name} starts on its own`}
                />
                <For each={agents.latest ?? []}>
                  {(entry) => (
                    <RadioGroupItem
                      variant="card"
                      value={entry.installationId}
                      disabled={entry.blocked !== undefined}
                      media={<HarnessMark harnessId={entry.family} class="size-5" />}
                      label={entry.name}
                      {...((entry.blocked ?? entry.version)
                        ? { description: (entry.blocked ?? entry.version)! }
                        : {})}
                    />
                  )}
                </For>
                <RadioGroupItem
                  variant="card"
                  value="shell"
                  media={<SquareTerminal class="size-5" aria-hidden="true" />}
                  label="Shell"
                  description="A terminal with no agent"
                />
              </RadioGroup>
            </RemoteSection>
            <Show when={canWorktree()}>
              <div class="mb-6">
                <Toggle
                  checked={worktree()}
                  onChange={setWorktree}
                  label="New worktree"
                  description="Work on its own branch, apart from the project’s folder."
                />
              </div>
            </Show>
            <Show when={agent() !== 'shell'}>
              <div class="mb-6">
                <FormField label="First message (optional)">
                  <Textarea
                    name="new-session-prompt"
                    size="comfortable"
                    value={prompt()}
                    placeholder="What should the agent do?"
                    onInput={(event) => setPrompt(event.currentTarget.value)}
                  />
                </FormField>
              </div>
            </Show>
            <Button
              type="button"
              size="lg"
              class="w-full"
              disabled={busy() || !chosen()}
              onClick={start}
            >
              {busy() ? 'Starting…' : 'Start session'}
            </Button>
          </>
        )}
      </Match>
      <Match when={checkouts.error}>
        {(error) => (
          <EmptyState
            announceAs="alert"
            title={`Can't read the projects on ${machine.name}`}
            detail={refusalText(error(), 'It did not answer.')}
            actionLabel="Try again"
            action={() => refetch()}
          />
        )}
      </Match>
      <Match when={checkouts.loading}>
        <LoadingSkeleton label="Loading projects" count={3} />
      </Match>
    </Switch>
  )
}
