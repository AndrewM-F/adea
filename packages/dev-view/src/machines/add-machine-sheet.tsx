/*
 * The Add machine sheet: pick how the other machine is reached, which way
 * control goes, then the machine. Four ways in:
 *
 *   - Your account: the other machine signs in and is approved there; this
 *     sheet only says so and points at the Paired list.
 *   - SSH: the hosts the person's SSH config and known_hosts name (Add, or Add
 *     all), or a host typed as SSH would take it.
 *   - Tailscale: the machines on their tailnet.
 *   - Pairing code: the line `adea pair` prints on the other machine.
 *
 * An SSH or tailnet machine can only be controlled from here, so the other two
 * directions are shown but off. Host keys, passwords and installing Core are
 * the pane's existing steps, drawn inside the sheet while it is open. Pure
 * rendering: the controller owns every operation.
 */
import type { MachineDirection, MachineKind, SshConfigHost } from '@adea-ai/types/dev-runtime'
import { ArrowLeft, Link, Network, SquareTerminal, UserRound } from '@lucide/solid'
import { ActionButton } from '@adea-ai/ui/components/composites/action-button'
import { ListRowControl } from '@adea-ai/ui/components/composites/list-row'
import { Badge } from '@adea-ai/ui/components/ui/badge'
import { Button } from '@adea-ai/ui/components/ui/button'
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from '@adea-ai/ui/components/ui/collapsible'
import { Input } from '@adea-ai/ui/components/ui/input'
import { Label } from '@adea-ai/ui/components/ui/label'
import { NativeSelect } from '@adea-ai/ui/components/ui/native-select'
import { RadioGroup, RadioGroupItem } from '@adea-ai/ui/components/ui/radio-group'
import {
  Sheet,
  SheetBody,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle,
} from '@adea-ai/ui/components/ui/sheet'
import { For, Match, Show, Switch, createMemo, createSignal, createUniqueId } from 'solid-js'
import { type JSX } from '@solidjs/web'

import { PathPicker } from '../path-picker/path-picker'
import type { PathBrowse } from '../path-picker/path-browser'
import {
  isPairInvite,
  machineNameFor,
  pairNameFor,
  parseMachineInput,
  type MachineDraft,
} from './machines-controller'
import { KIND_LABEL } from './machine-kind'

export type AddMethod = 'account' | 'ssh' | 'tailscale' | 'pairing'

const METHODS: readonly {
  method: AddMethod
  title: string
  description: string
  icon: () => JSX.Element
}[] = [
  {
    method: 'account',
    title: 'Your account',
    description: 'Sign in on the other machine.',
    icon: () => <UserRound aria-hidden="true" />,
  },
  {
    method: 'ssh',
    title: 'SSH',
    description: 'A host your SSH config knows.',
    icon: () => <SquareTerminal aria-hidden="true" />,
  },
  {
    method: 'tailscale',
    title: 'Tailscale',
    description: 'A machine on your tailnet.',
    icon: () => <Network aria-hidden="true" />,
  },
  {
    method: 'pairing',
    title: 'Pairing code',
    description: 'The line adea pair prints.',
    icon: () => <Link aria-hidden="true" />,
  },
]

const DIRECTIONS: readonly { direction: MachineDirection; label: string }[] = [
  { direction: 'this-controls-it', label: 'This machine controls it' },
  { direction: 'it-controls-this', label: 'It controls this machine' },
  { direction: 'both', label: 'Both ways' },
]

/** Over SSH (and so over Tailscale) Adea runs things there; nothing there can reach back. */
const ONE_WAY_NOTE = 'Two-way needs Adea on the host.'

/** The name a host is shown and added under: a tailnet machine's short name, else the alias. */
export function hostTitle(host: SshConfigHost): string {
  return host.label ?? host.alias
}

/** Where ssh will actually go, shown muted beside the alias. */
export function resolvedLabel(host: SshConfigHost): string {
  const where = host.port === 22 ? host.hostname : `${host.hostname}:${host.port}`
  return host.user ? `${host.user}@${where}` : where
}

/** The draft for adding a listed host: named after it, nicknamed as listed, one way. */
function draftFor(host: SshConfigHost, taken: readonly string[]): MachineDraft | undefined {
  const draft = parseMachineInput(
    {
      host: host.alias,
      ...(host.label ? { name: machineNameFor(host.label, taken) } : {}),
    },
    taken
  )
  return draft ? { ...draft, nickname: hostTitle(host), direction: 'this-controls-it' } : undefined
}

/** What a search is matched against: the alias, the short name and where the host resolves. */
function searchFields(host: SshConfigHost): string[] {
  return [host.alias, hostTitle(host), host.hostname].map((field) => field.toLowerCase())
}

/** A host matches a search by its alias, its short name or where it resolves; prefixes first. */
export function filterHosts(
  hosts: readonly SshConfigHost[],
  query: string
): readonly SshConfigHost[] {
  const wanted = query.trim().toLowerCase()
  if (wanted === '') return hosts
  const matching = hosts.filter((host) =>
    searchFields(host).some((field) => field.includes(wanted))
  )
  const prefix = (host: SshConfigHost) =>
    searchFields(host).some((field) => field.startsWith(wanted))
  return [...matching.filter(prefix), ...matching.filter((host) => !prefix(host))]
}

/** Text field tied to its label. */
function Field(props: {
  name: string
  label: string
  placeholder?: string
  maxLength?: number
  pattern?: string
  inputMode?: JSX.InputHTMLAttributes<HTMLInputElement>['inputmode']
}) {
  const id = createUniqueId()
  return (
    <span class="flex flex-col gap-1">
      <Label for={id}>{props.label}</Label>
      <Input
        id={id}
        name={props.name}
        placeholder={props.placeholder}
        maxlength={props.maxLength}
        pattern={props.pattern}
        inputmode={props.inputMode}
        autocomplete="off"
        spellcheck={false}
      />
    </span>
  )
}

/** The machine kinds as a select; a new machine starts as a server. */
export function KindField(props: { name: string; value?: MachineKind | undefined }) {
  const id = createUniqueId()
  return (
    <span class="flex flex-col gap-1">
      <Label for={id}>Kind</Label>
      <NativeSelect
        id={id}
        name={props.name}
        size="sm"
        value={props.value ?? 'server'}
        options={(Object.keys(KIND_LABEL) as MachineKind[]).map((kind) => ({
          value: kind,
          label: KIND_LABEL[kind],
        }))}
      />
    </span>
  )
}

function KeyFileField(props: { browse?: PathBrowse }) {
  const id = createUniqueId()
  const [value, setValue] = createSignal('')
  return (
    <span class="flex flex-col gap-1">
      <Label for={id}>Key file</Label>
      <PathPicker
        id={id}
        name="identityFile"
        mode="file"
        placeholder="/path/to/key"
        value={value()}
        onValueChange={setValue}
        {...(props.browse ? { browse: props.browse } : {})}
      />
    </span>
  )
}

export type AddMachineSheetProps = {
  configHosts: readonly SshConfigHost[]
  /** Names already taken by SSH and paired machines. */
  taken: readonly string[]
  busy: boolean
  /** Host keys, passwords and Install Core while an add is under way; empty otherwise. */
  progress: () => JSX.Element
  /** Whether an add is under way: the choices wait until it ends. */
  inProgress: boolean
  /** Pairing is offered only where the runtime pairs directly. */
  canPair: boolean
  browse?: PathBrowse
  onStartAdd: (draft: MachineDraft) => void
  onAddAll: (drafts: readonly MachineDraft[]) => void
  onPair: (
    invite: string,
    name: string,
    options: { direction: MachineDirection; kind?: MachineKind }
  ) => void
  /** Shows the account-paired machines; the sheet closes first. */
  onShowPaired: () => void
  onClose: () => void
}

export function AddMachineSheet(props: AddMachineSheetProps) {
  const [method, setMethod] = createSignal<AddMethod | undefined>()
  const [direction, setDirection] = createSignal<MachineDirection>('this-controls-it')
  const [directionChosen, setDirectionChosen] = createSignal(false)
  const [query, setQuery] = createSignal('')
  const [typed, setTyped] = createSignal('')
  const oneWay = () => method() === 'ssh' || method() === 'tailscale'
  const step = () => {
    const chosen = method()
    if (!chosen) return 'method' as const
    if (chosen === 'account') return 'account' as const
    if (!directionChosen()) return 'direction' as const
    return chosen
  }
  const back = () => {
    if (directionChosen() && method() !== 'account') setDirectionChosen(false)
    else setMethod(undefined)
  }
  const choose = (next: AddMethod) => {
    setMethod(next)
    setDirectionChosen(false)
    setQuery('')
    setTyped('')
    // SSH and tailnet machines are only ever controlled from here.
    if (next === 'ssh' || next === 'tailscale') setDirection('this-controls-it')
  }

  const added = (host: SshConfigHost) =>
    host.alreadyAdded === true || props.taken.includes(machineNameFor(hostTitle(host)))
  const sshHosts = createMemo(() =>
    filterHosts(
      props.configHosts.filter((host) => host.source !== 'tailscale'),
      query()
    )
  )
  const tailnetHosts = createMemo(() =>
    props.configHosts.filter((host) => host.source === 'tailscale')
  )
  /** Add all skips hosts already added and hosts the person removed. */
  const addable = createMemo(() =>
    sshHosts().filter((host) => !added(host) && host.previouslyRemoved !== true)
  )

  const addOne = (host: SshConfigHost) => {
    const draft = draftFor(host, props.taken)
    if (draft) props.onStartAdd(draft)
  }
  const addAll = () => {
    const taken = [...props.taken]
    const drafts: MachineDraft[] = []
    for (const host of addable()) {
      const draft = draftFor(host, taken)
      if (!draft) continue
      taken.push(draft.name)
      drafts.push(draft)
    }
    props.onAddAll(drafts)
  }

  const hostRow = (host: SshConfigHost) => (
    <li>
      <ListRowControl
        as="div"
        dense
        leading={
          host.source === 'tailscale' ? (
            <Network aria-hidden="true" />
          ) : (
            <SquareTerminal aria-hidden="true" />
          )
        }
        trailing={
          <Show when={!added(host)} fallback={<Badge variant="outline">Added</Badge>}>
            <span class="flex items-center gap-1">
              <Show when={host.previouslyRemoved}>
                <Badge variant="outline">Removed</Badge>
              </Show>
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={props.busy || props.inProgress}
                aria-label={`Add ${hostTitle(host)}`}
                onClick={() => addOne(host)}
              >
                Add
              </Button>
            </span>
          </Show>
        }
      >
        <span class="flex min-w-0 items-baseline gap-2">
          <span class="truncate">{hostTitle(host)}</span>
          <span class="truncate text-muted-foreground">{resolvedLabel(host)}</span>
        </span>
      </ListRowControl>
    </li>
  )

  const typedId = createUniqueId()
  const inviteId = createUniqueId()
  const typedForm = () => (
    <form
      aria-label="Type a host"
      class="flex flex-col gap-2"
      onSubmit={(event) => {
        event.preventDefault()
        const data = new FormData(event.currentTarget)
        const text = (key: string) => String(data.get(key) ?? '')
        const draft = parseMachineInput(
          {
            host: text('host'),
            name: text('name'),
            user: text('user'),
            port: text('port'),
            identityFile: text('identityFile'),
          },
          props.taken
        )
        if (!draft) return
        const nickname = text('nickname').trim()
        const kind = text('kind') as MachineKind
        props.onStartAdd({
          ...draft,
          ...(nickname ? { nickname } : {}),
          ...(kind ? { kind } : {}),
          direction: 'this-controls-it',
        })
        setTyped('')
      }}
    >
      <Label for={typedId}>Or type how SSH reaches it</Label>
      <span class="flex items-center gap-2">
        <span class="flex min-w-0 flex-1 flex-col">
          <Input
            id={typedId}
            name="host"
            required
            autocomplete="off"
            spellcheck={false}
            maxlength={1024}
            placeholder="devbox or user@host"
            value={typed()}
            onInput={(event) => setTyped(event.currentTarget.value)}
          />
        </span>
        <Button type="submit" size="sm" disabled={props.busy || props.inProgress}>
          Connect
        </Button>
      </span>
      <Collapsible>
        <CollapsibleTrigger
          render={(part) => <Button {...part} variant="ghost" size="sm" class="self-start" />}
        >
          More
        </CollapsibleTrigger>
        <CollapsibleContent>
          <span class="grid grid-cols-2 gap-2 pt-1">
            <Field
              name="nickname"
              label="Nickname"
              maxLength={64}
              placeholder={typed().trim() || 'devbox'}
            />
            <KindField name="kind" />
            <Field
              name="name"
              label="Name"
              maxLength={32}
              pattern="[a-z0-9][a-z0-9_-]*"
              placeholder={parseMachineInput({ host: typed() }, props.taken)?.name ?? ''}
            />
            <Field name="user" label="User" maxLength={32} />
            <Field name="port" label="Port" inputMode="numeric" placeholder="22" />
            <KeyFileField {...(props.browse ? { browse: props.browse } : {})} />
          </span>
        </CollapsibleContent>
      </Collapsible>
    </form>
  )

  const pairForm = () => (
    <form
      aria-label="Pair with a code"
      class="flex flex-col gap-2"
      onSubmit={(event) => {
        event.preventDefault()
        const data = new FormData(event.currentTarget)
        const invite = String(data.get('invite') ?? '').trim()
        if (!isPairInvite(invite)) return
        const name = String(data.get('name') ?? '').trim() || pairNameFor(invite, props.taken)
        const kind = String(data.get('kind') ?? '') as MachineKind
        props.onPair(invite, name, { direction: direction(), ...(kind ? { kind } : {}) })
      }}
    >
      <Label for={inviteId}>Pairing line</Label>
      <Input
        id={inviteId}
        name="invite"
        required
        autocomplete="off"
        spellcheck={false}
        maxlength={1024}
        placeholder="adea-pair:…"
        value={typed()}
        onInput={(event) => setTyped(event.currentTarget.value)}
      />
      <span class="grid grid-cols-2 gap-2">
        <Field
          name="name"
          label="Name"
          maxLength={32}
          pattern="[a-z0-9][a-z0-9_-]*"
          placeholder={isPairInvite(typed()) ? pairNameFor(typed(), props.taken) : ''}
        />
        <KindField name="kind" />
      </span>
      <Button
        type="submit"
        size="sm"
        class="self-end"
        disabled={props.busy || props.inProgress || !isPairInvite(typed())}
      >
        Pair
      </Button>
    </form>
  )

  const title = () => {
    switch (step()) {
      case 'method':
        return 'Add machine'
      case 'account':
        return 'Your account'
      case 'direction':
        return 'Direction'
      case 'ssh':
        return 'SSH'
      case 'tailscale':
        return 'Tailscale'
      case 'pairing':
        return 'Pairing code'
    }
  }

  return (
    <Sheet
      open
      onOpenChange={(open) => {
        if (!open) props.onClose()
      }}
    >
      <SheetContent side="end" class="w-120" closeLabel="Close add machine">
        <SheetHeader>
          <span class="flex items-center gap-2">
            <Show when={step() !== 'method'}>
              <ActionButton
                type="button"
                variant="ghost"
                size="icon-sm"
                tooltip="Back"
                aria-label="Back"
                disabled={props.inProgress}
                onClick={back}
              >
                <ArrowLeft aria-hidden="true" />
              </ActionButton>
            </Show>
            <SheetTitle>{title()}</SheetTitle>
          </span>
        </SheetHeader>
        <SheetBody>
          <div class="dev-machines-sheet flex flex-col gap-4 text-xs">
            {props.progress()}
            <Switch>
              <Match when={step() === 'method'}>
                <ul aria-label="Ways to add a machine" class="flex flex-col gap-1">
                  <For
                    each={METHODS.filter((entry) => entry.method !== 'pairing' || props.canPair)}
                  >
                    {(entry) => (
                      <li>
                        {/* A button sizes to its content, not its row: without w-full the row
                            shrinks to its icon and its words stack one letter per line. */}
                        <ListRowControl
                          as="button"
                          class="w-full"
                          leading={entry.icon()}
                          description={entry.description}
                          disabled={props.inProgress}
                          onClick={() => choose(entry.method)}
                        >
                          {entry.title}
                        </ListRowControl>
                      </li>
                    )}
                  </For>
                </ul>
              </Match>

              <Match when={step() === 'account'}>
                <SheetDescription>
                  Sign in to Adea on the other machine with this account, then approve it there.
                </SheetDescription>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  class="self-start"
                  onClick={() => props.onShowPaired()}
                >
                  Show paired machines
                </Button>
              </Match>

              <Match when={step() === 'direction'}>
                <RadioGroup
                  aria-label="Direction"
                  value={direction()}
                  onChange={(value) => setDirection(value as MachineDirection)}
                >
                  <For each={DIRECTIONS}>
                    {(entry) => (
                      <RadioGroupItem
                        variant="card"
                        value={entry.direction}
                        label={entry.label}
                        disabled={oneWay() && entry.direction !== 'this-controls-it'}
                      />
                    )}
                  </For>
                </RadioGroup>
                <Show when={oneWay()}>
                  <p class="text-muted-foreground">{ONE_WAY_NOTE}</p>
                </Show>
              </Match>

              <Match when={step() === 'ssh'}>
                <section aria-label="From your SSH config" class="flex flex-col gap-2">
                  <span class="flex items-center justify-between gap-2">
                    <strong>From your SSH config</strong>
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      disabled={props.busy || props.inProgress || addable().length === 0}
                      onClick={addAll}
                    >
                      Add all ({addable().length})
                    </Button>
                  </span>
                  <Input
                    aria-label="Search hosts"
                    placeholder="Search hosts"
                    autocomplete="off"
                    spellcheck={false}
                    value={query()}
                    onInput={(event) => setQuery(event.currentTarget.value)}
                  />
                  <Show
                    when={sshHosts().length > 0}
                    fallback={
                      <p class="text-muted-foreground">
                        {query().trim() ? 'No matching hosts.' : 'No hosts in your SSH config.'}
                      </p>
                    }
                  >
                    <ul aria-label="SSH hosts">
                      <For each={sshHosts()}>{hostRow}</For>
                    </ul>
                  </Show>
                </section>
                {typedForm()}
              </Match>

              <Match when={step() === 'tailscale'}>
                <Show
                  when={tailnetHosts().length > 0}
                  fallback={<p class="text-muted-foreground">No machines on your tailnet.</p>}
                >
                  <ul aria-label="Tailnet machines">
                    <For each={tailnetHosts()}>{hostRow}</For>
                  </ul>
                </Show>
              </Match>

              <Match when={step() === 'pairing'}>{pairForm()}</Match>
            </Switch>
          </div>
        </SheetBody>
        <Show when={step() === 'direction'}>
          <SheetFooter>
            <Button type="button" size="sm" onClick={() => setDirectionChosen(true)}>
              Continue
            </Button>
          </SheetFooter>
        </Show>
      </SheetContent>
    </Sheet>
  )
}
