/*
 * Machines section of the Agents pane: the SSH machines this device can reach,
 * the folders a person approved on each, and the add flow. Adding is one host
 * field that suggests the person's `~/.ssh/config` hosts and tailnet machines; a host their
 * known_hosts already trusts connects at once, any other shows its key's
 * fingerprint before it is trusted. Pure rendering: all authority lives behind
 * the controller's typed operations.
 */
import type {
  AskpassPrompt,
  DirectMachine,
  HostKeyOffer,
  Machine,
  MachineGitStatus,
  MachineRoot,
  SshConfigHost,
} from '@adea-ai/types/dev-runtime'
import { createNoticeToast } from '@adea-ai/app-ui/lib/notify'
import { Check, Link, Network, SquareTerminal } from '@lucide/solid'
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from '@adea-ai/ui/components/ui/collapsible'
import { Badge } from '@adea-ai/ui/components/ui/badge'
import { Spinner } from '@adea-ai/ui/components/ui/spinner'
import { Button } from '@adea-ai/ui/components/ui/button'
import { StatusChip, type StatusTone } from '@adea-ai/ui/components/ui/status-chip'
import { ListRowControl } from '@adea-ai/ui/components/composites/list-row'
import { SettingsSection } from '@adea-ai/ui/components/composites/settings'
import { Input } from '@adea-ai/ui/components/ui/input'
import { Label } from '@adea-ai/ui/components/ui/label'
import { For, Show, createMemo, createSignal, createUniqueId } from 'solid-js'
import { type JSX } from '@solidjs/web'

import { PathPicker } from '../path-picker/path-picker'
import type { PathBrowse } from '../path-picker/path-browser'

import {
  isPairInvite,
  machineNameFor,
  pairNameFor,
  parseMachineInput,
  type AddStep,
  type MachineDraft,
} from './machines-controller'

const STATE_LABEL: Record<Machine['state'], string> = {
  connecting: 'Connecting',
  connected: 'Connected',
  needs_login: 'Needs login',
  unreachable: 'Unreachable',
}
const STATE_TONE: Record<Machine['state'], StatusTone> = {
  connecting: 'info',
  connected: 'success',
  needs_login: 'warning',
  unreachable: 'danger',
}

const DIRECT_LABEL: Record<DirectMachine['state'], string> = {
  paired: 'Paired',
  reachable: 'Reachable',
  unreachable: 'Unreachable',
  revoked: 'Revoked',
}
const DIRECT_TONE: Record<DirectMachine['state'], StatusTone> = {
  paired: 'info',
  reachable: 'success',
  unreachable: 'danger',
  revoked: 'danger',
}

function gitSummary(status: MachineGitStatus | string | undefined): string | undefined {
  if (status === undefined) return undefined
  if (typeof status === 'string') return status
  const changed = status.entries.length
  const branch = status.branch ?? 'detached'
  return changed === 0 ? `${branch}, clean` : `${branch}, ${changed} changed`
}

/** How a config host is shown beside its alias: where ssh will actually go. */
function resolvedLabel(host: SshConfigHost): string {
  const where = host.port === 22 ? host.hostname : `${host.hostname}:${host.port}`
  return host.user ? `${host.user}@${where}` : where
}

/** Where Settings opens on Machines, which lists SSH and paired machines together. */
const MACHINE_SETTINGS_HASH = '#settings/workspace-machines'

function openMachineSettings(): void {
  if (typeof window !== 'undefined') window.location.hash = MACHINE_SETTINGS_HASH
}

const SETTINGS_HELP =
  'Machines this Mac reaches over SSH, or paired directly with the line adea pair prints there. Hosts from your SSH config and your Tailscale network are suggested; Adea runs terminals and agents there in the folders you allow.'

/** The name a suggestion is shown and added under: a tailnet machine's short name, else the alias. */
function hostTitle(host: SshConfigHost): string {
  return host.label ?? host.alias
}

/** The config hosts a person would pick from: those matching what they typed, not yet added. */
const SUGGESTION_LIMIT = 6

/** A labelled text field; the label is tied to the input by id. */
function TextField(props: {
  name: string
  label: string
  required?: boolean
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
        required={props.required}
        placeholder={props.placeholder}
        maxlength={props.maxLength}
        pattern={props.pattern}
        inputmode={props.inputMode}
      />
    </span>
  )
}

/**
 * The SSH key on this device: the shared path field in file mode, so typing `/` or `~/` walks the
 * folders to the key. The form reads it by name like the other fields.
 */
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

const ASKPASS_TITLE: Record<AskpassPrompt['kind'], string> = {
  password: 'Password',
  passphrase: 'Key passphrase',
  code: 'Code',
}

/**
 * One question ssh is waiting on. The field is cleared as soon as it is sent, and the answer is
 * never kept here or shown again.
 */
function AskpassForm(props: {
  prompt: AskpassPrompt
  onAnswer: (secret: string | undefined) => void
}) {
  const id = createUniqueId()
  const title = () => `${ASKPASS_TITLE[props.prompt.kind]} for ${props.prompt.machine}`
  return (
    <form
      aria-label={title()}
      class="dev-machines-askpass flex flex-col gap-1 text-xs"
      onSubmit={(event) => {
        event.preventDefault()
        const field = event.currentTarget.elements.namedItem('secret') as HTMLInputElement
        const secret = field.value
        field.value = ''
        props.onAnswer(secret)
      }}
    >
      <Label for={id}>{title()}</Label>
      <span class="truncate text-muted-foreground">{props.prompt.prompt}</span>
      <span class="flex items-center gap-2">
        <span class="flex min-w-0 flex-1 flex-col">
          <Input
            id={id}
            name="secret"
            type="password"
            autocomplete="off"
            autofocus
            spellcheck={false}
            maxlength={1024}
          />
        </span>
        <Button type="submit" size="sm">
          Continue
        </Button>
        <Button type="button" variant="ghost" size="sm" onClick={() => props.onAnswer(undefined)}>
          Cancel
        </Button>
      </span>
    </form>
  )
}

export function MachinesPane(props: {
  /**
   * `pane` draws the section with its own heading (the Agents pane, harnesses); `settings` draws it
   * as a Settings section with Add machine as the section's action.
   */
  variant?: 'pane' | 'settings'
  machines: readonly Machine[]
  /** Machines paired directly with `adea serve --listen`, listed after the SSH ones. */
  direct?: readonly DirectMachine[]
  roots: readonly MachineRoot[]
  readError?: string | undefined
  actionError?: string | undefined
  busy: boolean
  add: AddStep
  /** The hosts the person's SSH config names; suggested while they type. */
  configHosts?: readonly SshConfigHost[]
  /** Called when the add form opens, so the suggestions are read fresh. */
  onOpenAdd?: () => void
  gitStatus: (rootId: string) => MachineGitStatus | string | undefined
  onStartAdd: (draft: MachineDraft) => void
  onApproveHostKey: (draft: MachineDraft, offer: HostKeyOffer) => void
  onInstall: (draft: MachineDraft) => void
  onCancelAdd: () => void
  onReconnect: (name: string) => void
  onRemove: (name: string) => void
  onAddRoot: (machine: string, path: string) => void
  onRemoveRoot: (rootId: string) => void
  onCheckGit: (rootId: string) => void
  onPair?: (invite: string, name: string) => void
  onCheckDirect?: (id: string) => void
  onRemoveDirect?: (id: string) => void
  /** Runs agent turns on this paired machine; `undefined` runs them on this Mac again. */
  onUseDirect?: (id: string | undefined) => void
  /** Questions ssh is waiting on while it dials a machine. */
  prompts?: readonly AskpassPrompt[]
  /** Answers one, or cancels it with `undefined`. */
  onAnswerPrompt?: (id: string, secret: string | undefined) => void
  /** Lists folders on this device for the Key file field's typeahead. */
  browse?: PathBrowse
}) {
  createNoticeToast(() => props.actionError, { key: 'machines-action' })
  const [adding, setAdding] = createSignal(false)
  const [typed, setTyped] = createSignal('')
  const [rootFor, setRootFor] = createSignal<string | undefined>()
  const rootsOf = (machine: string) => props.roots.filter((root) => root.machine === machine)
  const showForm = () => adding() && props.add.step === 'idle'
  const taken = () => [
    ...props.machines.map((machine) => machine.name),
    ...(props.direct ?? []).map((machine) => machine.name),
  ]
  const pairing = () => props.onPair !== undefined && isPairInvite(typed())
  const suggestions = createMemo(() => {
    if (pairing()) return []
    const query = typed().trim().toLowerCase()
    // A machine added from an alias is named after it.
    const added = new Set(taken())
    return (props.configHosts ?? [])
      .filter(
        (host) =>
          !added.has(machineNameFor(hostTitle(host))) &&
          (query === '' ||
            host.alias.toLowerCase().includes(query) ||
            hostTitle(host).toLowerCase().includes(query) ||
            host.hostname.toLowerCase().includes(query))
      )
      .slice(0, SUGGESTION_LIMIT)
  })
  const openAdd = () => {
    setTyped('')
    setAdding(true)
    props.onOpenAdd?.()
  }
  const submit = (draft: MachineDraft | undefined) => {
    if (!draft) return
    setAdding(false)
    props.onStartAdd(draft)
  }

  const addButton = () => (
    <Button
      type="button"
      variant="outline"
      size="sm"
      disabled={props.busy || props.add.step !== 'idle'}
      onClick={() => (adding() ? setAdding(false) : openAdd())}
    >
      Add machine
    </Button>
  )

  const body = () => (
    <>
      <Show when={props.readError}>
        <p role="status" class="text-xs">
          {props.readError}
        </p>
      </Show>

      <Show when={props.onAnswerPrompt}>
        <For each={props.prompts ?? []}>
          {(prompt) => (
            <AskpassForm
              prompt={prompt}
              onAnswer={(secret) => props.onAnswerPrompt?.(prompt.id, secret)}
            />
          )}
        </For>
      </Show>

      <Show when={showForm()}>
        <form
          aria-label="Add machine"
          class="dev-machines-add flex flex-col gap-2 text-xs"
          onSubmit={(event) => {
            event.preventDefault()
            const data = new FormData(event.currentTarget)
            const text = (key: string) => String(data.get(key) ?? '')
            if (props.onPair && isPairInvite(text('host'))) {
              setAdding(false)
              props.onPair(
                text('host').trim(),
                text('name').trim() || pairNameFor(text('host'), taken())
              )
              return
            }
            submit(
              parseMachineInput(
                {
                  host: text('host'),
                  name: text('name'),
                  user: text('user'),
                  port: text('port'),
                  identityFile: text('identityFile'),
                },
                taken()
              )
            )
          }}
        >
          <span class="flex items-center gap-2">
            <span class="flex min-w-0 flex-1 flex-col">
              <Input
                name="host"
                aria-label="Host"
                required
                autofocus
                autocomplete="off"
                spellcheck={false}
                maxlength={1024}
                placeholder={
                  props.onPair ? 'devbox, user@host or adea-pair:…' : 'devbox or user@host'
                }
                value={typed()}
                onInput={(event) => setTyped(event.currentTarget.value)}
              />
            </span>
            <Button type="submit" size="sm" disabled={props.busy}>
              {pairing() ? 'Pair' : 'Connect'}
            </Button>
            <Button type="button" variant="ghost" size="sm" onClick={() => setAdding(false)}>
              Cancel
            </Button>
          </span>
          <Show when={suggestions().length > 0}>
            <ul aria-label="Suggested hosts" class="dev-machines-suggestions">
              <For each={suggestions()}>
                {(host) => (
                  <li>
                    <ListRowControl
                      as="button"
                      dense
                      leading={
                        host.source === 'tailscale' ? (
                          <Network aria-label="On your tailnet" />
                        ) : (
                          <SquareTerminal aria-hidden="true" />
                        )
                      }
                      trailing={
                        <Show when={host.known}>
                          <Check aria-label="Already trusted" class="size-3.5 text-success" />
                        </Show>
                      }
                      disabled={props.busy}
                      onClick={() =>
                        submit(
                          parseMachineInput(
                            {
                              host: host.alias,
                              ...(host.label ? { name: machineNameFor(host.label, taken()) } : {}),
                            },
                            taken()
                          )
                        )
                      }
                    >
                      <span class="flex min-w-0 items-baseline gap-2">
                        <span class="truncate">{hostTitle(host)}</span>
                        <span class="truncate text-muted-foreground">{resolvedLabel(host)}</span>
                      </span>
                    </ListRowControl>
                  </li>
                )}
              </For>
            </ul>
          </Show>
          <Collapsible>
            <CollapsibleTrigger
              render={(part) => <Button {...part} variant="ghost" size="sm" class="self-start" />}
            >
              More
            </CollapsibleTrigger>
            <CollapsibleContent>
              <span class="grid grid-cols-2 gap-2 pt-1">
                <TextField
                  name="name"
                  label="Name"
                  maxLength={32}
                  pattern="[a-z0-9][a-z0-9_-]*"
                  placeholder={
                    pairing()
                      ? pairNameFor(typed(), taken())
                      : (parseMachineInput({ host: typed() }, taken())?.name ?? '')
                  }
                />
                <Show when={!pairing()}>
                  <TextField name="user" label="User" maxLength={32} />
                  <TextField name="port" label="Port" inputMode="numeric" placeholder="22" />
                  <KeyFileField {...(props.browse ? { browse: props.browse } : {})} />
                </Show>
              </span>
            </CollapsibleContent>
          </Collapsible>
        </form>
      </Show>

      <Show when={props.add.step === 'scanning'}>
        <Spinner
          size="sm"
          label={`Reading the host key from ${(props.add as { draft: MachineDraft }).draft.host}`}
        />
      </Show>

      <Show when={props.add.step === 'confirm' ? props.add : undefined}>
        {(step) => (
          <div role="group" aria-label="Confirm host key" class="text-xs">
            <p>
              {step().draft.host} presented these keys. Trust one only if its fingerprint matches
              what the machine's owner gave you.
            </p>
            <For each={step().offers}>
              {(offer) => (
                <ListRowControl
                  as="div"
                  description={offer.fingerprint}
                  trailing={
                    <Button
                      type="button"
                      size="sm"
                      disabled={props.busy}
                      onClick={() => props.onApproveHostKey(step().draft, offer)}
                    >
                      Trust this key
                    </Button>
                  }
                >
                  {offer.keyType}
                </ListRowControl>
              )}
            </For>
            <Button type="button" variant="outline" size="sm" onClick={() => props.onCancelAdd()}>
              Cancel
            </Button>
          </div>
        )}
      </Show>

      <Show when={props.add.step === 'pairing'}>
        <Spinner size="sm" label={`Pairing ${(props.add as { name: string }).name}`} />
      </Show>

      <Show when={props.add.step === 'adding'}>
        <Spinner size="sm" label={`Adding ${(props.add as { draft: MachineDraft }).draft.name}`} />
      </Show>

      <Show when={props.add.step === 'install' ? props.add : undefined}>
        {(step) => (
          <div role="group" aria-label="Install Herdr Core" class="text-xs">
            <p>
              {step().why} ADEA can install Herdr Core under your account on {step().draft.host}.
              This changes that machine, so it only happens if you say so.
            </p>
            <span class="flex gap-2">
              <Button
                type="button"
                size="sm"
                disabled={props.busy}
                onClick={() => props.onInstall(step().draft)}
              >
                Install Herdr Core
              </Button>
              <Button type="button" variant="outline" size="sm" onClick={() => props.onCancelAdd()}>
                Cancel
              </Button>
            </span>
          </div>
        )}
      </Show>

      <Show when={props.machines.length === 0 && (props.direct ?? []).length === 0}>
        <p class="text-xs text-muted-foreground">No machines yet.</p>
      </Show>
      <Show when={props.machines.length > 0}>
        <ul>
          <For each={props.machines}>
            {(machine) => (
              <li>
                <ListRowControl
                  as="div"
                  description={machine.why ?? machine.hostname}
                  trailing={
                    <span class="flex items-center gap-1">
                      <Show when={machine.temporary}>
                        <Badge variant="outline">temporary</Badge>
                      </Show>
                      <Show when={machine.state !== 'connected'}>
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          disabled={props.busy}
                          onClick={() => props.onReconnect(machine.name)}
                        >
                          Reconnect
                        </Button>
                      </Show>
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        disabled={props.busy}
                        onClick={() => props.onRemove(machine.name)}
                      >
                        Remove
                      </Button>
                    </span>
                  }
                >
                  <span class="flex items-center gap-2">
                    {machine.name}
                    <StatusChip
                      label={STATE_LABEL[machine.state]}
                      tone={STATE_TONE[machine.state]}
                    />
                  </span>
                </ListRowControl>
                <ul aria-label={`Approved folders on ${machine.name}`}>
                  <For each={rootsOf(machine.name)}>
                    {(root) => (
                      <li class="text-xs">
                        <ListRowControl
                          as="div"
                          description={gitSummary(props.gitStatus(root.id)) ?? root.path}
                          trailing={
                            <span class="flex gap-1">
                              <Button
                                type="button"
                                variant="outline"
                                size="sm"
                                onClick={() => props.onCheckGit(root.id)}
                              >
                                Git status
                              </Button>
                              <Button
                                type="button"
                                variant="outline"
                                size="sm"
                                disabled={props.busy}
                                onClick={() => props.onRemoveRoot(root.id)}
                              >
                                Stop allowing
                              </Button>
                            </span>
                          }
                        >
                          {root.label}
                        </ListRowControl>
                      </li>
                    )}
                  </For>
                </ul>
                <Show
                  when={rootFor() === machine.name}
                  fallback={
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={props.busy || machine.state !== 'connected'}
                      onClick={() => setRootFor(machine.name)}
                    >
                      Allow a folder
                    </Button>
                  }
                >
                  <form
                    aria-label={`Allow a folder on ${machine.name}`}
                    class="flex gap-2 text-xs"
                    onSubmit={(event) => {
                      event.preventDefault()
                      const path = String(
                        new FormData(event.currentTarget).get('path') ?? ''
                      ).trim()
                      if (path) {
                        props.onAddRoot(machine.name, path)
                        setRootFor(undefined)
                      }
                    }}
                  >
                    <Input
                      name="path"
                      required
                      aria-label={`Folder on ${machine.name}`}
                      placeholder="/home/you/project"
                    />
                    <Button type="submit" size="sm" disabled={props.busy}>
                      Allow
                    </Button>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={() => setRootFor(undefined)}
                    >
                      Cancel
                    </Button>
                  </form>
                </Show>
              </li>
            )}
          </For>
        </ul>
      </Show>
      <Show when={(props.direct ?? []).length > 0}>
        <ul aria-label="Paired directly">
          <For each={props.direct}>
            {(machine) => (
              <li>
                <ListRowControl
                  as="div"
                  leading={<Link aria-label="Paired directly" />}
                  description={machine.addresses[0]}
                  trailing={
                    <span class="flex items-center gap-1">
                      <Show when={props.onUseDirect && machine.state !== 'revoked'}>
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          disabled={props.busy}
                          aria-pressed={machine.runsAgents ? 'true' : 'false'}
                          onClick={() =>
                            props.onUseDirect?.(machine.runsAgents ? undefined : machine.id)
                          }
                        >
                          {machine.runsAgents ? 'Run locally' : 'Run agents here'}
                        </Button>
                      </Show>
                      <Show when={machine.state !== 'revoked'}>
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          disabled={props.busy}
                          onClick={() => props.onCheckDirect?.(machine.id)}
                        >
                          Check
                        </Button>
                      </Show>
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        disabled={props.busy}
                        onClick={() => props.onRemoveDirect?.(machine.id)}
                      >
                        Remove
                      </Button>
                    </span>
                  }
                >
                  <span class="flex items-center gap-2">
                    {machine.name}
                    <StatusChip
                      label={DIRECT_LABEL[machine.state]}
                      tone={DIRECT_TONE[machine.state]}
                    />
                    <Show when={machine.runsAgents && machine.state !== 'revoked'}>
                      <StatusChip label="Runs agents" tone="info" />
                    </Show>
                  </span>
                </ListRowControl>
              </li>
            )}
          </For>
        </ul>
      </Show>
    </>
  )

  return (
    <Show
      when={props.variant === 'settings'}
      fallback={
        <section aria-label="Machines" class="dev-machines">
          <p class="flex flex-wrap items-center gap-2">
            <strong>Machines</strong>
            {addButton()}
            <Button type="button" variant="ghost" size="sm" onClick={openMachineSettings}>
              Manage
            </Button>
          </p>
          {body()}
        </section>
      }
    >
      <SettingsSection
        title="SSH and direct"
        help={SETTINGS_HELP}
        action={addButton()}
        bodyLayout="content"
        aria-label="SSH and direct machines"
      >
        <div class="dev-machines dev-machines--settings">{body()}</div>
      </SettingsSection>
    </Show>
  )
}
