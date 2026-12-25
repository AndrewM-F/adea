/*
 * Machines section of the Agents pane: the SSH machines this device can reach,
 * the folders a person approved on each, and the add flow. Add machine opens a
 * sheet (add-machine-sheet.tsx) that offers the person's SSH hosts, tailnet
 * machines and a pairing line; a host their known_hosts already trusts
 * connects at once, any other shows its key's fingerprint before it is trusted.
 * Each machine shows its nickname and kind, which the person can change. Pure
 * rendering: all authority lives behind the controller's typed operations.
 */
import { focusWhenDrawn } from '@adea-ai/app-ui/lib/focus-when-drawn'
import type {
  AdeaInstall,
  AskpassPrompt,
  DirectMachine,
  HostKeyOffer,
  Machine,
  MachineAdeaAction,
  MachineAdeaService,
  MachineAdeaStep,
  MachineDescription,
  MachineDirection,
  MachineKind,
  MachineGitStatus,
  MachineRoot,
  NearbyMachine,
  NearbyMachines,
  PeerMachine,
  SshConfigHost,
} from '@adea-ai/types/dev-runtime'
import { createNoticeToast } from '@adea-ai/app-ui/lib/notify'
import { Link } from '@lucide/solid'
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

import type { PathBrowse } from '../path-picker/path-browser'

import { AdeaSetupDialog } from './adea-setup-dialog'
import { KindField, type AddMethod } from './add-machine-picker'
import { AddMachineSheet } from './add-machine-sheet'
import {
  buildMachineDirectory,
  type DirectoryEntry,
  type DirectoryRoute,
  type MachinePage,
} from './machine-directory'
import { MachineDirectoryList } from './machine-directory-list'
import { localOsName } from './host-display'
import { KindIcon } from './machine-kind'
import { type AddStep, type MachineDraft, type MachineRef } from './machines-controller'
import { SshAdeaMenu } from './ssh-adea-menu'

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

/** Settings › Machines › Your machines, where SSH and direct machines are managed (adea#337). */
const MACHINE_SETTINGS_HASH = '#settings/machines'

function openMachineSettings(): void {
  if (typeof window !== 'undefined') window.location.hash = MACHINE_SETTINGS_HASH
}

const SETTINGS_HELP =
  'This computer and the machines it reaches: over SSH, paired directly or nearby, or on your account. ADEA runs terminals and agents there in the folders you allow.'

/** Where the account-paired machines are listed, beside this section in Settings › Machines. */
const PAIRED_SECTION_ID = 'machines-paired'

/** Shows the Paired list: scrolled to in Settings, opened from anywhere else. */
function showPairedMachines(): void {
  if (typeof document === 'undefined') return
  const section = document.getElementById(PAIRED_SECTION_ID)
  if (section) section.scrollIntoView({ block: 'start' })
  else if (typeof window !== 'undefined') window.location.hash = MACHINE_SETTINGS_HASH
}

/**
 * The person's nickname and kind for one machine. The nickname field starts empty with the
 * current one as its placeholder, so saving with it empty keeps it.
 */
function DescribeForm(props: {
  label: string
  description: MachineDescription
  busy: boolean
  onSave: (patch: { nickname?: string; kind?: MachineKind }) => void
  onCancel: () => void
}) {
  const id = createUniqueId()
  return (
    <form
      aria-label={`Edit ${props.label}`}
      class="flex flex-wrap items-end gap-2 text-xs"
      onSubmit={(event) => {
        event.preventDefault()
        const data = new FormData(event.currentTarget)
        const nickname = String(data.get('nickname') ?? '').trim()
        const kind = String(data.get('kind') ?? '') as MachineKind
        props.onSave({ ...(nickname ? { nickname } : {}), ...(kind ? { kind } : {}) })
      }}
    >
      <span class="flex flex-col gap-1">
        <Label for={id}>Nickname</Label>
        <Input
          id={id}
          name="nickname"
          maxlength={64}
          autocomplete="off"
          placeholder={props.description.nickname ?? props.label}
        />
      </span>
      <KindField name="kind" value={props.description.kind} />
      <Button type="submit" size="sm" disabled={props.busy}>
        Save
      </Button>
      <Button type="button" variant="outline" size="sm" onClick={() => props.onCancel()}>
        Cancel
      </Button>
    </form>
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
      <Label for={id}>
        <span class="min-w-0 truncate leading-tight" title={title()}>
          {title()}
        </span>
      </Label>
      <span class="truncate text-muted-foreground" title={props.prompt.prompt}>
        {props.prompt.prompt}
      </span>
      <span class="flex flex-wrap items-center gap-2">
        <span class="flex min-w-0 flex-1 basis-40 flex-col">
          <Input
            ref={(element) => focusWhenDrawn(() => element)}
            id={id}
            name="secret"
            type="password"
            autocomplete="off"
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

/** How long a nearby machine stays in the directory after Nearby was last read. */
const NEARBY_FRESH_MS = 90_000

/** The nearby machines from a recent read: a list nobody refreshed is not shown as current. */
function freshNearby(nearby: NearbyMachines | undefined): readonly NearbyMachine[] {
  if (nearby?.status !== 'on') return []
  return Date.now() - Date.parse(nearby.observedAt) < NEARBY_FRESH_MS ? nearby.items : []
}

/** This computer's OS, from the browser's platform string. */
function thisComputerOs(): string | undefined {
  return localOsName(typeof navigator === 'undefined' ? undefined : navigator.platform)
}

/** The SSH machine a directory row is reached through, if any. */
const sshOf = (entry: DirectoryEntry) =>
  entry.routes.find(
    (route): route is Extract<DirectoryRoute, { via: 'ssh' }> => route.via === 'ssh'
  )?.machine

/** The direct pairing a directory row is reached through, if any. */
const directOf = (entry: DirectoryEntry) =>
  entry.routes.find(
    (route): route is Extract<DirectoryRoute, { via: 'direct' }> => route.via === 'direct'
  )?.machine

/** Adea is connected on a row's machine: it is paired directly or on the account. */
const hasAdea = (entry: DirectoryEntry) =>
  entry.routes.some((route) => route.via === 'direct' || route.via === 'account')

/** What Settings › Machines › Your machines is drawn from: its Add machine button and its rows. */
export type MachinesSectionParts = Readonly<{
  action: JSX.Element
  rows: JSX.Element
  clientOnly: () => boolean
  /**
   * Every directory row, the ones the frame draws itself included, so a frame that draws an SSH or
   * direct machine as a way into one of its own machines can still offer that way's controls.
   */
  entries?: () => readonly DirectoryEntry[]
  /** Reconnect or remove one way into a machine, as the directory's own rows do. */
  onReconnectRoute?: (route: DirectoryRoute) => void
  onRemoveRoute?: (route: DirectoryRoute) => void
}>

/**
 * The Your machines section: one padded table, like every Settings table, with Add machine (and
 * any other section action) in its header.
 */
export function MachinesSection(props: { action?: JSX.Element; children?: JSX.Element }) {
  return (
    <SettingsSection
      title="Your machines"
      help={SETTINGS_HELP}
      action={props.action}
      aria-label="Your machines"
      data-slot="machines-section"
    >
      {props.children}
    </SettingsSection>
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
  /** The hosts the person's SSH config, known_hosts and tailnet name; offered in the sheet. */
  configHosts?: readonly SshConfigHost[]
  /** Called when the add sheet opens, so the hosts are read fresh. */
  onOpenAdd?: () => void
  /** Adds several hosts in turn (Add all). */
  onAddAll?: (drafts: readonly MachineDraft[]) => void
  /** Sets a machine's nickname or kind, on every way into it that keeps its own. */
  onDescribe?: (
    refs: readonly MachineRef[],
    patch: { nickname?: string; kind?: MachineKind }
  ) => void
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
  onPair?: (
    invite: string,
    name: string,
    options?: { direction: MachineDirection; kind?: MachineKind }
  ) => void
  onCheckDirect?: (id: string) => void
  onRemoveDirect?: (id: string) => void
  /** Runs agent turns on this paired machine; `undefined` runs them on this Mac again. */
  onUseDirect?: (id: string | undefined) => void
  /** Questions ssh is waiting on while it dials a machine. */
  prompts?: readonly AskpassPrompt[]
  /** Whether the running desktop can add only outbound Direct pairings. */
  clientOnly?: boolean
  /** Answers one, or cancels it with `undefined`. */
  onAnswerPrompt?: (id: string, secret: string | undefined) => void
  /** Lists folders on this device for the Key file field's typeahead. */
  browse?: PathBrowse
  /** The person's account machines (`dev.peer.list`), for the directory. */
  peers?: readonly PeerMachine[]
  /** The install of Adea this computer runs (this app and its version), for its row's chip. */
  thisInstall?: AdeaInstall | undefined
  /** Re-reads the account machines (Reconnect on one). */
  onRefreshPeers?: () => void
  /** What local discovery sees, and how to keep reading it while Nearby is open. */
  nearby?: NearbyMachines | undefined
  watchNearby?: () => () => void
  onPairNearby?: (
    machine: NearbyMachine,
    code: string,
    name: string,
    options: { direction: MachineDirection; kind?: MachineKind }
  ) => void
  /**
   * Opens one machine's Execution or Agents page in Settings (adea#337 owns the pages). The id is
   * the directory's: `local`, `ssh:<name>`, `direct:<id>` or `device:<runtime node>`.
   */
  onOpenMachinePage?: (machineId: string, page: MachinePage) => void
  /**
   * Settings only: draws the Your machines section around its parts, so the machines the
   * workspace lists (Settings › Machines, workspace-ui) join the same table. Without it the
   * section is drawn here with these rows alone.
   */
  frame?: (parts: MachinesSectionParts) => JSX.Element
  /** Settings only: rows to leave out, because the frame draws that machine itself. */
  hideEntry?: (entry: DirectoryEntry) => boolean
  /** Runs one step of setting Adea up on an SSH machine (dev.machine.adeaSetup). */
  adeaSetup?: (body: Record<string, unknown>) => Promise<MachineAdeaStep>
  /** Starts, stops, restarts, updates or reads the logs of Adea on an SSH machine. */
  adeaService?: (machine: string, action: MachineAdeaAction) => Promise<MachineAdeaService>
  /** Called after Adea was set up on a machine, so its new route is read. */
  onAdeaChanged?: () => void
}) {
  createNoticeToast(() => props.actionError, { key: 'machines-action' })
  createNoticeToast(() => props.readError, { key: 'machines-read' })
  const questionId = createUniqueId()
  const [sheetOpen, setSheetOpen] = createSignal(false)
  const [sheetMethod, setSheetMethod] = createSignal<AddMethod | undefined>()
  const [setUpFor, setSetUpFor] = createSignal<{ machine: string; title: string } | undefined>()
  const directory = createMemo(() =>
    buildMachineDirectory({
      thisComputer: {
        ...(thisComputerOs() ? { os: thisComputerOs()! } : {}),
        ...(props.thisInstall ? { install: props.thisInstall } : {}),
      },
      ssh: props.machines,
      direct: props.direct ?? [],
      peers: props.peers ?? [],
      nearby: freshNearby(props.nearby),
    })
  )
  const [rootFor, setRootFor] = createSignal<string | undefined>()
  /** What the person calls an SSH machine: its row's title, else its name. */
  const titleOf = (name: string) =>
    directory().find((entry) => sshOf(entry)?.name === name)?.title ?? name
  const [editing, setEditing] = createSignal<string | undefined>()
  const rootsOf = (machine: string) => props.roots.filter((root) => root.machine === machine)
  const taken = () => [
    ...props.machines.map((machine) => machine.name),
    ...(props.direct ?? []).map((machine) => machine.name),
  ]
  const openAdd = (method?: AddMethod) => {
    setSheetMethod(method)
    setSheetOpen(true)
    props.onOpenAdd?.()
  }

  const addButton = () => (
    <Button
      type="button"
      variant="outline"
      size="sm"
      disabled={props.busy || props.add.step !== 'idle'}
      data-machines-add=""
      onClick={() => openAdd()}
    >
      Add machine
    </Button>
  )

  /** The steps of an add under way and any question ssh asks: in the sheet while it is open. */
  const progress = () => (
    <>
      <Show when={props.onAnswerPrompt}>
        {/* Keyed: the questions are read every second, and a form drawn again each time emptied the
            password as it was typed. */}
        <For each={props.prompts ?? []} keyed={(prompt) => prompt.id}>
          {(prompt) => (
            <AskpassForm
              prompt={prompt()}
              onAnswer={(secret) => props.onAnswerPrompt?.(prompt().id, secret)}
            />
          )}
        </For>
      </Show>

      <Show when={props.add.step === 'scanning'}>
        <Spinner
          size="sm"
          label={`Reading the host key from ${(props.add as { draft: MachineDraft }).draft.host}`}
        />
      </Show>

      <Show when={props.add.step === 'confirm' ? props.add : undefined}>
        {(step) => (
          <div
            // The press that asked for this is disabled while it waits: the question has focus.
            ref={(element) => focusWhenDrawn(() => element)}
            role="group"
            aria-label="Confirm host key"
            aria-describedby={questionId}
            tabindex={-1}
            class="text-xs outline-none"
          >
            <p id={questionId}>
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
                      aria-label={`Trust this key: ${offer.keyType}`}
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
          <div
            ref={(element) => focusWhenDrawn(() => element)}
            role="group"
            aria-label="Install Herdr Core"
            aria-describedby={questionId}
            tabindex={-1}
            class="text-xs outline-none"
          >
            <p id={questionId}>
              {step().why} ADEA can install Herdr Core under your account on {step().draft.host}.
              This changes that machine, so it only happens if you say so.
            </p>
            <span class="flex flex-wrap gap-2">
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
    </>
  )

  // Rows are keyed and read their machine through an accessor: each new reading (a machine that drops
  // or answers again) brings new objects, and a redrawn row would lose what is typed in its forms.
  /** Edit beside a machine's other actions, and the form it opens in place of them. */
  const editButton = (key: () => string, label: () => string) => (
    <Show when={props.onDescribe}>
      <Button
        type="button"
        variant="outline"
        size="sm"
        disabled={props.busy}
        aria-label={`Edit ${label()}`}
        aria-expanded={editing() === key() ? 'true' : 'false'}
        data-machine-edit={key()}
        onClick={() => setEditing(editing() === key() ? undefined : key())}
      >
        Edit
      </Button>
    </Show>
  )
  /** Closes a machine's Edit form and returns to the Edit button that opened it. */
  const stopEditing = (key: string) => {
    setEditing(undefined)
    focusWhenDrawn(() =>
      document.querySelector<HTMLElement>(`[data-machine-edit="${CSS.escape(key)}"]`)
    )
  }
  // Accessors: a value read while the form is drawn would draw it again, empty, on the next read.
  const describeForm = (
    key: () => string,
    label: () => string,
    refs: () => readonly MachineRef[],
    current: () => MachineDescription
  ) => (
    <Show when={editing() === key()}>
      <DescribeForm
        label={label()}
        description={current()}
        busy={props.busy}
        onSave={(patch) => {
          props.onDescribe?.(refs(), patch)
          stopEditing(key())
        }}
        onCancel={() => stopEditing(key())}
      />
    </Show>
  )

  /** Closes the Allow a folder form and returns to its button. */
  const stopAllowing = (machine: string) => {
    setRootFor(undefined)
    focusWhenDrawn(() =>
      document.querySelector<HTMLElement>(`[data-allow-folder="${CSS.escape(machine)}"]`)
    )
  }
  /** The folders a person allowed on an SSH machine, and Allow a folder. */
  const folders = (machine: () => Machine) => (
    <>
      <ul aria-label={`Approved folders on ${machine().name}`}>
        <For each={rootsOf(machine().name)} keyed={(root) => root.id}>
          {(root) => (
            <li class="text-xs">
              <ListRowControl
                as="div"
                description={gitSummary(props.gitStatus(root().id)) ?? root().path}
                trailing={
                  <span class="flex flex-wrap justify-end gap-1">
                    <span role="status" class="sr-only">
                      {gitSummary(props.gitStatus(root().id)) ?? ''}
                    </span>
                    {/* One button in both states, so it keeps focus when the folder is allowed. */}
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={
                        root().needsApproval && (props.busy || machine().state !== 'connected')
                      }
                      aria-label={`${root().needsApproval ? 'Allow again' : 'Git status of'} ${root().label}`}
                      onClick={() =>
                        root().needsApproval
                          ? props.onAddRoot(root().machine, root().path)
                          : props.onCheckGit(root().id)
                      }
                    >
                      {root().needsApproval ? 'Allow again' : 'Git status'}
                    </Button>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={props.busy}
                      aria-label={`${root().needsApproval ? 'Remove' : 'Stop allowing'} ${root().label}`}
                      onClick={() => props.onRemoveRoot(root().id)}
                    >
                      {root().needsApproval ? 'Remove' : 'Stop allowing'}
                    </Button>
                  </span>
                }
              >
                {root().label}
              </ListRowControl>
            </li>
          )}
        </For>
      </ul>
      <Show
        when={rootFor() === machine().name}
        fallback={
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={props.busy || machine().state !== 'connected'}
            aria-label={`Allow a folder on ${machine().name}`}
            data-allow-folder={machine().name}
            onClick={() => setRootFor(machine().name)}
          >
            Allow a folder
          </Button>
        }
      >
        <form
          aria-label={`Allow a folder on ${machine().name}`}
          class="flex flex-wrap gap-2 text-xs"
          onSubmit={(event) => {
            event.preventDefault()
            const path = String(new FormData(event.currentTarget).get('path') ?? '').trim()
            if (path) {
              props.onAddRoot(machine().name, path)
              stopAllowing(machine().name)
            }
          }}
        >
          <span class="flex min-w-0 flex-1 basis-40 flex-col">
            <Input
              ref={(element) => focusWhenDrawn(() => element)}
              name="path"
              required
              aria-label={`Folder on ${machine().name}`}
              placeholder="/home/you/project"
            />
          </span>
          <Button type="submit" size="sm" disabled={props.busy}>
            Allow
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => stopAllowing(machine().name)}
          >
            Cancel
          </Button>
        </form>
      </Show>
    </>
  )

  const reconnectRoute = (route: DirectoryRoute) => {
    if (route.via === 'ssh') props.onReconnect(route.machine.name)
    else if (route.via === 'direct') props.onCheckDirect?.(route.machine.id)
    else if (route.via === 'account') props.onRefreshPeers?.()
  }
  const removeRoute = (route: DirectoryRoute) => {
    if (route.via === 'ssh') props.onRemove(route.machine.name)
    else if (route.via === 'direct') props.onRemoveDirect?.(route.machine.id)
    else if (route.via === 'account') showPairedMachines()
  }

  /** Settings: one row per machine, this computer first, with its folders and Edit under it. */
  const directoryView = () => (
    <MachineDirectoryList
      entries={
        props.hideEntry ? directory().filter((entry) => !props.hideEntry!(entry)) : directory()
      }
      busy={props.busy}
      onOpenMachinePage={props.onOpenMachinePage}
      onReconnect={reconnectRoute}
      onRemove={removeRoute}
      {...(props.onPairNearby ? { onPairNearby: () => openAdd('nearby') } : {})}
      actions={(entry) => {
        const ssh = () => sshOf(entry())
        const direct = () => directOf(entry())
        return (
          <>
            <Show when={props.adeaSetup && props.adeaService ? ssh() : undefined}>
              {(machine) => (
                <SshAdeaMenu
                  machine={machine().name}
                  title={entry().title}
                  connected={hasAdea(entry())}
                  disabled={props.busy}
                  onSetUp={() => setSetUpFor({ machine: machine().name, title: entry().title })}
                  service={props.adeaService!}
                />
              )}
            </Show>
            <Show when={props.onUseDirect && direct()?.state !== 'revoked' ? direct() : undefined}>
              {(machine) => (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={props.busy}
                  aria-label={`${machine().runsAgents ? 'Run locally' : 'Run agents here'}: ${entry().title}`}
                  onClick={() =>
                    props.onUseDirect?.(machine().runsAgents ? undefined : machine().id)
                  }
                >
                  {machine().runsAgents ? 'Run locally' : 'Run agents here'}
                </Button>
              )}
            </Show>
            <Show when={ssh()}>
              {(machine) =>
                editButton(
                  () => `ssh:${machine().name}`,
                  () => entry().title
                )
              }
            </Show>
            <Show when={!ssh() && direct()}>
              {(machine) =>
                editButton(
                  () => `direct:${machine().id}`,
                  () => entry().title
                )
              }
            </Show>
          </>
        )
      }}
      details={(entry) => {
        const ssh = () => sshOf(entry())
        const direct = () => directOf(entry())
        return (
          <>
            <Show when={ssh()}>
              {(machine) => (
                <>
                  {describeForm(
                    () => `ssh:${machine().name}`,
                    () => entry().title,
                    () => {
                      // Set up over SSH, it is also paired: the row shows the pairing's name.
                      const paired = direct()
                      return [
                        { name: machine().name },
                        ...(paired ? [{ directId: paired.id }] : []),
                      ]
                    },
                    () => ({ nickname: entry().title, kind: entry().kind })
                  )}
                  <div class="dev-machines-folders">{folders(machine)}</div>
                </>
              )}
            </Show>
            <Show when={!ssh() && direct()}>
              {(machine) =>
                describeForm(
                  () => `direct:${machine().id}`,
                  () => entry().title,
                  () => [{ directId: machine().id }],
                  machine
                )
              }
            </Show>
          </>
        )
      }}
    />
  )

  const body = () => (
    <>
      <Show when={!sheetOpen() && (props.add.step !== 'idle' || (props.prompts ?? []).length > 0)}>
        <div class={props.variant === 'settings' ? 'flex flex-col gap-2 p-4' : 'contents'}>
          {progress()}
        </div>
      </Show>

      <Show when={sheetOpen()}>
        <AddMachineSheet
          configHosts={props.configHosts ?? []}
          taken={taken()}
          busy={props.busy}
          inProgress={props.add.step !== 'idle'}
          progress={progress}
          canPair={props.onPair !== undefined}
          clientOnly={props.clientOnly ?? false}
          thisComputerOs={thisComputerOs()}
          {...(sheetMethod() ? { initialMethod: sheetMethod()! } : {})}
          nearby={props.nearby}
          watchNearby={props.watchNearby}
          onPairNearby={props.onPairNearby}
          {...(props.browse ? { browse: props.browse } : {})}
          {...(props.adeaSetup
            ? {
                onSetUpAdea: (machine: string) => {
                  setSheetOpen(false)
                  setSetUpFor({ machine, title: titleOf(machine) })
                },
              }
            : {})}
          onStartAdd={(draft) => props.onStartAdd(draft)}
          onAddAll={(drafts) =>
            props.onAddAll ? props.onAddAll(drafts) : drafts[0] && props.onStartAdd(drafts[0])
          }
          onPair={(invite, name, options) => props.onPair?.(invite, name, options)}
          onShowPaired={() => {
            setSheetOpen(false)
            showPairedMachines()
          }}
          onClose={() => setSheetOpen(false)}
        />
      </Show>

      <Show when={props.adeaSetup ? setUpFor() : undefined}>
        {(target) => (
          <AdeaSetupDialog
            machine={target().machine}
            title={target().title}
            run={props.adeaSetup!}
            onClose={(finished) => {
              setSetUpFor(undefined)
              if (finished) props.onAdeaChanged?.()
            }}
          />
        )}
      </Show>

      <Show when={props.variant !== 'settings'} fallback={directoryView()}>
        <Show when={props.machines.length === 0 && (props.direct ?? []).length === 0}>
          <p class="text-xs text-muted-foreground">No machines yet.</p>
        </Show>
        <Show when={props.machines.length > 0}>
          <ul>
            <For each={props.machines} keyed={(machine) => machine.name}>
              {(machine) => (
                <li>
                  <ListRowControl
                    as="div"
                    leading={<KindIcon kind={machine().kind} />}
                    description={machine().why ?? machine().hostname}
                    trailing={
                      <span class="flex flex-wrap items-center justify-end gap-1">
                        <Show when={machine().temporary}>
                          <Badge variant="outline">temporary</Badge>
                        </Show>
                        <Show when={machine().state !== 'connected'}>
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            disabled={props.busy}
                            aria-label={`Reconnect ${machine().nickname ?? machine().name}`}
                            onClick={() => props.onReconnect(machine().name)}
                          >
                            Reconnect
                          </Button>
                        </Show>
                        {editButton(
                          () => `ssh:${machine().name}`,
                          () => machine().nickname ?? machine().name
                        )}
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          disabled={props.busy}
                          aria-label={`Remove ${machine().nickname ?? machine().name}`}
                          onClick={() => props.onRemove(machine().name)}
                        >
                          Remove
                        </Button>
                      </span>
                    }
                  >
                    <span class="flex min-w-0 flex-wrap items-center gap-x-2">
                      <span
                        class="max-w-full truncate"
                        title={machine().nickname ?? machine().name}
                      >
                        {machine().nickname ?? machine().name}
                      </span>
                      <StatusChip
                        label={STATE_LABEL[machine().state]}
                        tone={STATE_TONE[machine().state]}
                      />
                    </span>
                  </ListRowControl>
                  {describeForm(
                    () => `ssh:${machine().name}`,
                    () => machine().nickname ?? machine().name,
                    () => [{ name: machine().name }],
                    machine
                  )}
                  {folders(machine)}
                </li>
              )}
            </For>
          </ul>
        </Show>
        <Show when={(props.direct ?? []).length > 0}>
          <ul aria-label="Paired directly">
            <For each={props.direct ?? []} keyed={(machine) => machine.id}>
              {(machine) => (
                <li>
                  <ListRowControl
                    as="div"
                    leading={<Link aria-label="Paired directly" />}
                    description={machine().addresses[0]}
                    trailing={
                      <span class="flex flex-wrap items-center justify-end gap-1">
                        <Show when={props.onUseDirect && machine().state !== 'revoked'}>
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            disabled={props.busy}
                            aria-label={`${machine().runsAgents ? 'Run locally' : 'Run agents here'}: ${machine().nickname ?? machine().name}`}
                            onClick={() =>
                              props.onUseDirect?.(machine().runsAgents ? undefined : machine().id)
                            }
                          >
                            {machine().runsAgents ? 'Run locally' : 'Run agents here'}
                          </Button>
                        </Show>
                        <Show when={machine().state !== 'revoked'}>
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            disabled={props.busy}
                            aria-label={`Check ${machine().nickname ?? machine().name}`}
                            onClick={() => props.onCheckDirect?.(machine().id)}
                          >
                            Check
                          </Button>
                        </Show>
                        {editButton(
                          () => `direct:${machine().id}`,
                          () => machine().nickname ?? machine().name
                        )}
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          disabled={props.busy}
                          aria-label={`Remove ${machine().nickname ?? machine().name}`}
                          onClick={() => props.onRemoveDirect?.(machine().id)}
                        >
                          Remove
                        </Button>
                      </span>
                    }
                  >
                    <span class="flex min-w-0 flex-wrap items-center gap-x-2">
                      <span
                        class="max-w-full truncate"
                        title={machine().nickname ?? machine().name}
                      >
                        {machine().nickname ?? machine().name}
                      </span>
                      <StatusChip
                        label={DIRECT_LABEL[machine().state]}
                        tone={DIRECT_TONE[machine().state]}
                      />
                      <Show when={machine().runsAgents && machine().state !== 'revoked'}>
                        <StatusChip label="Runs agents" tone="info" />
                      </Show>
                    </span>
                  </ListRowControl>
                  {describeForm(
                    () => `direct:${machine().id}`,
                    () => machine().nickname ?? machine().name,
                    () => [{ directId: machine().id }],
                    machine
                  )}
                </li>
              )}
            </For>
          </ul>
        </Show>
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
      <Show
        when={props.frame}
        fallback={<MachinesSection action={addButton()}>{body()}</MachinesSection>}
      >
        {(frame) =>
          frame()({
            action: addButton(),
            rows: body(),
            clientOnly: () => props.clientOnly === true,
            entries: directory,
            onReconnectRoute: reconnectRoute,
            onRemoveRoute: removeRoute,
          })
        }
      </Show>
    </Show>
  )
}
