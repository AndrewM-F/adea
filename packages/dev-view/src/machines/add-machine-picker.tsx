/*
 * The one add-machine picker (adea#331), used by Settings › Machines and by onboarding. This
 * computer is listed first and is always there; then one choice of how the other machine connects,
 * from the quickest to the fullest:
 *
 *   - SSH (optional, a quick start): nothing to install there. The hosts the person's SSH config,
 *     known_hosts and tailnet name, or one typed as SSH would take it. Only this computer controls
 *     it. Adea can be set up on it later over the same connection, which then stays to manage it.
 *   - Direct pair: the line `adea pair` prints on the other machine, or an ADEA machine advertising
 *     on this network (`adea serve --listen=lan --advertise`). Seeing one trusts nothing: pairing
 *     takes the code shown on it, and its key must match the machine code it advertised.
 *   - Adea Connect: the other machine signs in to the person's Adea account and is approved there.
 *
 * Every explainer sits behind an info button, so the choice itself is three short rows. Host keys,
 * passwords and installing Core are the pane's existing steps, drawn above the choices while an add
 * is under way. Pure rendering: the controller owns every operation.
 */
import { focusWhenDrawn } from '@adea-ai/app-ui/lib/focus-when-drawn'
import type {
  MachineDirection,
  MachineKind,
  NearbyMachine,
  NearbyMachines,
  SshConfigHost,
} from '@adea-ai/types/dev-runtime'
import {
  ArrowLeft,
  Info,
  Laptop,
  Link,
  Network,
  Radar,
  SquareTerminal,
  UserRound,
} from '@lucide/solid'
import { notifyError } from '@adea-ai/app-ui/lib/notify'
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
import { Spinner } from '@adea-ai/ui/components/ui/spinner'
import {
  For,
  Match,
  Show,
  Switch,
  createEffect,
  createMemo,
  createSignal,
  createUniqueId,
  untrack,
  type Accessor,
} from 'solid-js'
import { type JSX } from '@solidjs/web'

import { PathPicker } from '../path-picker/path-picker'
import type { PathBrowse } from '../path-picker/path-browser'
import {
  isPairCode,
  isPairInvite,
  machineNameFor,
  pairNameFor,
  parseMachineInput,
  type MachineDraft,
} from './machines-controller'
import { KIND_LABEL } from './machine-kind'

export type AddMethod = 'nearby' | 'ssh' | 'manual' | 'account' | 'tailscale' | 'pairing'

/** The three ways in; an older way (Nearby, a typed host, Tailscale) opens inside one of them. */
type AddWay = 'ssh' | 'pairing' | 'account'

const WAY_OF: Readonly<Record<AddMethod, AddWay>> = {
  ssh: 'ssh',
  manual: 'ssh',
  tailscale: 'ssh',
  nearby: 'pairing',
  pairing: 'pairing',
  account: 'account',
}

const METHODS: readonly {
  method: AddWay
  title: string
  description: string
  help: string
  icon: () => JSX.Element
}[] = [
  {
    method: 'ssh',
    title: 'SSH',
    description: 'Optional quick start. Nothing to install there.',
    help: 'This computer runs things there over SSH. Set up ADEA on it later for more; SSH stays to manage it.',
    icon: () => <SquareTerminal aria-hidden="true" />,
  },
  {
    method: 'pairing',
    title: 'Direct pair',
    description: 'A pairing code. No account.',
    help: 'For Dev sessions on a standalone server, run adea serve --listen --dev-runtime there, then adea pair. Works over Tailscale or your network.',
    icon: () => <Link aria-hidden="true" />,
  },
  {
    method: 'account',
    title: 'ADEA Connect',
    description: 'Through your ADEA account.',
    help: 'The other machine signs in to your ADEA account. Phone, web and Octy can reach it, and it can be recovered.',
    icon: () => <UserRound aria-hidden="true" />,
  },
]

/** An explainer behind an info button, the pattern Settings uses for help. */
export function InfoHint(props: { label: string; help: string }) {
  return (
    <ActionButton
      type="button"
      variant="ghost"
      size="icon-xs"
      aria-label={`About ${props.label}`}
      tooltip={props.help}
    >
      <Info aria-hidden="true" />
    </ActionButton>
  )
}

const DIRECTIONS: readonly { direction: MachineDirection; label: string }[] = [
  { direction: 'this-controls-it', label: 'This computer controls it' },
  { direction: 'it-controls-this', label: 'It controls this computer' },
  { direction: 'both', label: 'Both ways' },
]

const NEARBY_OS: Readonly<Record<NonNullable<NearbyMachine['os']>, string>> = {
  macos: 'macOS',
  linux: 'Linux',
  windows: 'Windows',
}

/** A nearby machine's host name and OS, muted beside its name. */
function nearbyDetail(machine: NearbyMachine): string {
  return [machine.hostname, machine.os ? NEARBY_OS[machine.os] : undefined]
    .filter(Boolean)
    .join(' · ')
}

/** The name a host is shown and added under: a tailnet machine's short name, else the alias. */
export function hostTitle(host: SshConfigHost): string {
  return host.label ?? host.alias
}

/** Where ssh will actually go, shown muted beside the alias; a jump host says so. */
export function resolvedLabel(host: SshConfigHost): string {
  const where = host.port === 22 ? host.hostname : `${host.hostname}:${host.port}`
  const target = host.user ? `${host.user}@${where}` : where
  return host.proxied ? `${target} via jump host` : target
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
  required?: boolean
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
        required={props.required}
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

export type AddMachinePickerProps = {
  configHosts: readonly SshConfigHost[]
  /** Names already taken by SSH and paired machines. */
  taken: readonly string[]
  busy: boolean
  /** Host keys, passwords and Install Core while an add is under way; empty otherwise. */
  progress: () => JSX.Element
  /** Whether an add is under way: the choices wait until it ends. */
  inProgress: boolean
  /** Pairing (by code and nearby) is offered only where the runtime pairs directly. */
  canPair: boolean
  /** The running desktop only offers outbound Direct pairing in this mode. */
  clientOnly?: boolean
  /** This computer's OS, shown on its row. */
  thisComputerOs?: string | undefined
  /** What local discovery sees; undefined until first read. */
  nearby?: NearbyMachines | undefined
  /** Starts reading nearby machines; the returned function stops it. */
  watchNearby?: (() => () => void) | undefined
  browse?: PathBrowse
  onStartAdd: (draft: MachineDraft) => void
  onAddAll: (drafts: readonly MachineDraft[]) => void
  onPair: (
    invite: string,
    name: string,
    options: { direction: MachineDirection; kind?: MachineKind }
  ) => void
  onPairNearby?:
    | ((
        machine: NearbyMachine,
        code: string,
        name: string,
        options: { direction: MachineDirection; kind?: MachineKind }
      ) => void)
    | undefined
  /** Shows the account-paired machines. */
  onShowPaired: () => void
  /** Opens at one way in (Pair from the directory opens Direct pair, with the nearby machines). */
  initialMethod?: AddMethod
  /**
   * Offers Set up Adea for an SSH machine just added here (the machine's Core name). Without it the
   * SSH step offers nothing after an add.
   */
  onSetUpAdea?: (machine: string) => void
  /**
   * Lays out the title row and the body. The sheet puts the title in its header and the body in
   * its scrolling body; inline (onboarding) the title is a plain row above the choices.
   */
  frame?: (
    parts: Readonly<{ title: () => string; back: JSX.Element; body: JSX.Element }>
  ) => JSX.Element
}

export function AddMachinePicker(props: AddMachinePickerProps) {
  const [method, setMethod] = createSignal<AddWay | undefined>(
    untrack(() => (props.initialMethod ? WAY_OF[props.initialMethod] : undefined))
  )
  const [direction, setDirection] = createSignal<MachineDirection>('this-controls-it')
  const [directionChosen, setDirectionChosen] = createSignal(false)
  const pairingDirection = () => (props.clientOnly ? 'this-controls-it' : direction())
  const [query, setQuery] = createSignal('')
  const [typed, setTyped] = createSignal('')
  const [pairingWith, setPairingWith] = createSignal<string | undefined>()
  /** The names taken when SSH opened: one added since is offered Set up Adea. */
  const [takenBefore, setTakenBefore] = createSignal<readonly string[]>(untrack(() => props.taken))
  const step = () => {
    const chosen = method()
    if (!chosen || (props.clientOnly && chosen !== 'pairing')) return 'method' as const
    // SSH only ever goes one way (this computer controls it), so it asks no direction.
    if (chosen === 'account' || chosen === 'ssh') return chosen
    if (!props.clientOnly && !directionChosen()) return 'direction' as const
    return chosen
  }
  // Each step replaces the one before, the pressed button included, so the keyboard moves into
  // the step now on show. Back returns to the way that was open.
  let stepBody: HTMLDivElement | undefined
  const find = (selector: string) => stepBody?.querySelector<HTMLElement>(selector)
  const enterStep = (from?: AddWay) =>
    focusWhenDrawn(
      () =>
        (from ? find(`[data-add-way="${from}"]`) : undefined) ??
        find('[role="radio"][aria-checked="true"]') ??
        find('input:not(:disabled)') ??
        find('button:not(:disabled)')
    )
  const back = () => {
    const from = method()
    if (!props.clientOnly && directionChosen() && method() === 'pairing') setDirectionChosen(false)
    else setMethod(undefined)
    enterStep(from)
  }
  const choose = (next: AddWay) => {
    setMethod(next)
    setDirectionChosen(false)
    setQuery('')
    setTyped('')
    setPairingWith(undefined)
    setTakenBefore(props.taken)
    if (next === 'ssh') setDirection('this-controls-it')
    enterStep()
  }
  const justAdded = createMemo(() =>
    step() === 'ssh' && !props.inProgress && props.onSetUpAdea
      ? props.taken.filter((name) => !takenBefore().includes(name))
      : []
  )
  const nearbyOffered = () => props.canPair && props.onPairNearby !== undefined

  // Nearby machines are read only while Direct pair is open.
  createEffect(
    () => step() === 'pairing' && nearbyOffered() && props.watchNearby !== undefined,
    (watching) => {
      if (!watching) return
      return untrack(() => props.watchNearby!())
    }
  )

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
          <span class="max-w-full shrink-0 truncate" title={hostTitle(host)}>
            {hostTitle(host)}
          </span>
          <span class="min-w-0 truncate text-muted-foreground">{resolvedLabel(host)}</span>
        </span>
      </ListRowControl>
    </li>
  )

  const typedId = createUniqueId()
  const inviteId = createUniqueId()
  /** What was typed for the add under way: cleared once it is added, kept when it fails. */
  let connecting: { name: string; text: string } | undefined
  createEffect(
    () => props.taken,
    (taken) => {
      if (!connecting || !taken.includes(connecting.name)) return
      if (untrack(typed) === connecting.text) setTyped('')
      connecting = undefined
    }
  )
  const typedForm = (label: string) => (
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
        if (!draft) {
          notifyError('Check the host and the port (1 to 65535).', { key: 'machines-typed-host' })
          return
        }
        const nickname = text('nickname').trim()
        const kind = text('kind') as MachineKind
        props.onStartAdd({
          ...draft,
          ...(nickname ? { nickname } : {}),
          ...(kind ? { kind } : {}),
          direction: 'this-controls-it',
        })
        connecting = { name: draft.name, text: typed() }
      }}
    >
      <Label for={typedId}>{label}</Label>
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
        props.onPair(invite, name, { direction: pairingDirection(), ...(kind ? { kind } : {}) })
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

  /** The code shown on a nearby machine, typed here; the routes come from its advert. */
  const nearbyPairForm = (machine: Accessor<NearbyMachine>) => {
    const codeId = createUniqueId()
    const [code, setCode] = createSignal('')
    return (
      <form
        aria-label={`Pair ${machine().label}`}
        class="flex flex-col gap-2 pt-1"
        onSubmit={(event) => {
          event.preventDefault()
          const data = new FormData(event.currentTarget)
          const typedCode = String(data.get('code') ?? '').trim()
          if (!isPairCode(typedCode)) return
          const name =
            String(data.get('name') ?? '').trim() || machineNameFor(machine().label, props.taken)
          const kind = String(data.get('kind') ?? '') as MachineKind
          props.onPairNearby?.(machine(), typedCode, name, {
            direction: pairingDirection(),
            ...(kind ? { kind } : {}),
          })
        }}
      >
        <Label for={codeId}>
          <span class="min-w-0 truncate leading-tight" title={`Code shown on ${machine().label}`}>
            Code shown on {machine().label}
          </span>
        </Label>
        <Input
          id={codeId}
          name="code"
          required
          autocomplete="off"
          spellcheck={false}
          maxlength={16}
          placeholder="XXXXX-XXXXX"
          value={code()}
          onInput={(event) => setCode(event.currentTarget.value)}
        />
        <span class="grid grid-cols-2 gap-2">
          <Field
            name="name"
            label="Name"
            maxLength={32}
            pattern="[a-z0-9][a-z0-9_-]*"
            placeholder={machineNameFor(machine().label, props.taken)}
          />
          <KindField name="kind" />
        </span>
        <span class="flex justify-end gap-2">
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={() => {
              setPairingWith(undefined)
              focusWhenDrawn(() =>
                document.querySelector<HTMLElement>(
                  `[data-pair-nearby="${CSS.escape(machine().id)}"]`
                )
              )
            }}
          >
            Cancel
          </Button>
          <Button
            type="submit"
            size="sm"
            disabled={props.busy || props.inProgress || !isPairCode(code())}
          >
            Pair
          </Button>
        </span>
      </form>
    )
  }

  const nearbyView = () => (
    <section aria-label="Nearby machines" class="flex flex-col gap-2">
      <span class="flex items-center gap-1">
        <strong>Nearby</strong>
        <InfoHint
          label="Nearby"
          help="To advertise a standalone Dev server on this network, run adea serve --listen=lan --advertise --dev-runtime there, then adea pair."
        />
      </span>
      <Switch>
        <Match when={props.nearby?.status === 'unavailable'}>
          <p role="status" class="text-muted-foreground">
            {props.nearby?.reason ?? 'Local discovery is not available here.'}
          </p>
        </Match>
        <Match when={(props.nearby?.items.length ?? 0) > 0}>
          <ul aria-label="Machines on this network">
            {/* Read again every few seconds: by id, so the open form keeps its text and focus. */}
            <For each={props.nearby?.items ?? []} keyed={(machine) => machine.id}>
              {(machine) => (
                <li>
                  <ListRowControl
                    as="div"
                    dense
                    leading={<Radar aria-hidden="true" />}
                    description={`Code ${machine().machineCode}`}
                    trailing={
                      <Show
                        when={machine().pairedId === undefined}
                        fallback={<Badge variant="outline">Added</Badge>}
                      >
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          disabled={props.busy || props.inProgress}
                          aria-label={`Pair ${machine().label}`}
                          aria-expanded={pairingWith() === machine().id ? 'true' : 'false'}
                          data-pair-nearby={machine().id}
                          onClick={() => setPairingWith(machine().id)}
                        >
                          Pair
                        </Button>
                      </Show>
                    }
                  >
                    <span class="flex min-w-0 items-baseline gap-2">
                      <span class="max-w-full shrink-0 truncate" title={machine().label}>
                        {machine().label}
                      </span>
                      <span class="min-w-0 truncate text-muted-foreground">
                        {nearbyDetail(machine())}
                      </span>
                    </span>
                  </ListRowControl>
                  <Show when={pairingWith() === machine().id}>{nearbyPairForm(machine)}</Show>
                </li>
              )}
            </For>
          </ul>
          <p class="text-muted-foreground">Check the code matches adea status on that machine.</p>
        </Match>
        <Match when={props.nearby === undefined || props.nearby.status === 'starting'}>
          <Spinner size="inline" label="Looking for machines nearby" />
        </Match>
        <Match when={true}>
          <p class="text-muted-foreground">No ADEA machines nearby.</p>
        </Match>
      </Switch>
    </section>
  )

  const title = () => {
    switch (step()) {
      case 'method':
        return 'Add machine'
      case 'direction':
        return 'Direction'
      default:
        return METHODS.find((entry) => entry.method === step())?.title ?? 'Add machine'
    }
  }

  const backButton = (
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
  )

  const available = () =>
    METHODS.filter((entry) => (entry.method === 'pairing' ? props.canPair : !props.clientOnly))

  const body = (
    <div
      class="dev-machines-sheet flex flex-col gap-4 text-xs"
      ref={(element) => {
        stepBody = element
      }}
    >
      {props.progress()}
      <Switch>
        <Match when={step() === 'method'}>
          <ul aria-label="This computer" class="flex flex-col gap-1">
            <li>
              <ListRowControl
                as="div"
                class="w-full"
                leading={<Laptop aria-hidden="true" />}
                {...(props.thisComputerOs ? { description: props.thisComputerOs } : {})}
                trailing={<Badge variant="outline">Added</Badge>}
              >
                This computer
              </ListRowControl>
            </li>
          </ul>
          <Show when={props.clientOnly}>
            <p class="text-muted-foreground">
              Client-only mode supports Direct pairing. Restart in full mode to use SSH or ADEA
              Connect.
            </p>
          </Show>
          <ul aria-label="Ways to add a machine" class="flex flex-col gap-1">
            <For each={available()}>
              {(entry) => (
                <li class="flex items-center gap-1">
                  {/* A button sizes to its content, not its row: without the flex share the row
                        shrinks to its icon and its words stack one letter per line. */}
                  <ListRowControl
                    as="button"
                    class="min-w-0 flex-1 text-start"
                    leading={entry.icon()}
                    description={entry.description}
                    disabled={props.inProgress}
                    data-add-way={entry.method}
                    onClick={() => choose(entry.method)}
                  >
                    {entry.title}
                  </ListRowControl>
                  <InfoHint label={entry.title} help={entry.help} />
                </li>
              )}
            </For>
          </ul>
        </Match>

        <Match when={step() === 'account'}>
          <p class="text-muted-foreground">
            Sign in to ADEA on the other machine with this account, then approve it here.
          </p>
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
                <RadioGroupItem variant="card" value={entry.direction} label={entry.label} />
              )}
            </For>
          </RadioGroup>
          <Button
            type="button"
            size="sm"
            class="self-end"
            onClick={() => {
              setDirectionChosen(true)
              enterStep()
            }}
          >
            Continue
          </Button>
        </Match>

        <Match when={step() === 'ssh'}>
          <For each={justAdded()}>
            {(name) => (
              <section
                aria-label={`${name} added`}
                class="flex flex-wrap items-center justify-between gap-2"
                data-ssh-just-added={name}
              >
                <span class="flex min-w-0 items-center gap-1">
                  <strong class="truncate" title={`${name} added`}>
                    {name} added
                  </strong>
                  <InfoHint
                    label="Set up ADEA"
                    help="Install ADEA there over this SSH connection, for phone, web and Octy. SSH stays to manage it."
                  />
                </span>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={() => props.onSetUpAdea?.(name)}
                >
                  Set up ADEA
                </Button>
              </section>
            )}
          </For>
          <section aria-label="From your SSH config" class="flex flex-col gap-2">
            <span class="flex flex-wrap items-center justify-between gap-2">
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
            <p role="status" class={sshHosts().length > 0 ? 'sr-only' : 'text-muted-foreground'}>
              {sshHosts().length > 0
                ? ''
                : query().trim()
                  ? 'No matching hosts.'
                  : 'No hosts in your SSH config.'}
            </p>
            <Show when={sshHosts().length > 0}>
              <ul aria-label="SSH hosts">
                <For each={sshHosts()}>{hostRow}</For>
              </ul>
            </Show>
          </section>
          <Show when={tailnetHosts().length > 0}>
            <section aria-label="On your tailnet" class="flex flex-col gap-2">
              <strong>On your tailnet</strong>
              <ul aria-label="Tailnet machines">
                <For each={tailnetHosts()}>{hostRow}</For>
              </ul>
            </section>
          </Show>
          {typedForm('Or type how SSH reaches it')}
        </Match>

        <Match when={step() === 'pairing'}>
          {pairForm()}
          <Show when={nearbyOffered()}>{nearbyView()}</Show>
        </Match>
      </Switch>
    </div>
  )

  if (props.frame) return props.frame({ title, back: backButton, body })
  return (
    <section aria-label="Add machine" class="flex flex-col gap-3">
      <span class="flex items-center gap-2">
        {backButton}
        <strong>{title()}</strong>
      </span>
      {body}
    </section>
  )
}
