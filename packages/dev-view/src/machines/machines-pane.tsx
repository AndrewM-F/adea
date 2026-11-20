/*
 * Machines section of the Agents pane: the SSH machines this device can reach,
 * the folders a person approved on each, and the add flow that makes the person
 * look at a host key's fingerprint before it is trusted. Pure rendering: all
 * authority lives behind the controller's typed operations.
 */
import type {
  HostKeyOffer,
  Machine,
  MachineGitStatus,
  MachineRoot,
} from '@adea-ai/types/dev-runtime'
import { createNoticeToast } from '@adea-ai/app-ui/lib/notify'
import { Badge } from '@adea-ai/ui/components/ui/badge'
import { Button } from '@adea-ai/ui/components/ui/button'
import { StatusChip, type StatusTone } from '@adea-ai/ui/components/ui/status-chip'
import { ListRowControl } from '@adea-ai/ui/components/composites/list-row'
import { Input } from '@adea-ai/ui/components/ui/input'
import { Label } from '@adea-ai/ui/components/ui/label'
import { For, Show, createSignal, createUniqueId } from 'solid-js'
import { type JSX } from '@solidjs/web'

import type { AddStep, MachineDraft } from './machines-controller'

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

function gitSummary(status: MachineGitStatus | string | undefined): string | undefined {
  if (status === undefined) return undefined
  if (typeof status === 'string') return status
  const changed = status.entries.length
  const branch = status.branch ?? 'detached'
  return changed === 0 ? `${branch}, clean` : `${branch}, ${changed} changed`
}

function parseDraft(form: HTMLFormElement): MachineDraft | undefined {
  const data = new FormData(form)
  const text = (key: string) => String(data.get(key) ?? '').trim()
  const port = text('port')
  const identityFile = text('identityFile')
  if (!text('name') || !text('host') || !text('user')) return undefined
  const parsedPort = port ? Number(port) : undefined
  if (parsedPort !== undefined && !Number.isInteger(parsedPort)) return undefined
  return {
    name: text('name'),
    host: text('host'),
    user: text('user'),
    ...(parsedPort !== undefined ? { port: parsedPort } : {}),
    ...(identityFile ? { identityFile } : {}),
  }
}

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

export function MachinesPane(props: {
  machines: readonly Machine[]
  roots: readonly MachineRoot[]
  readError?: string | undefined
  actionError?: string | undefined
  busy: boolean
  add: AddStep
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
}) {
  createNoticeToast(() => props.actionError, { key: 'machines-action' })
  const [adding, setAdding] = createSignal(false)
  const [rootFor, setRootFor] = createSignal<string | undefined>()
  const rootsOf = (machine: string) => props.roots.filter((root) => root.machine === machine)
  const showForm = () => adding() && props.add.step === 'idle'

  return (
    <section aria-label="Machines" class="dev-machines">
      <p class="flex flex-wrap items-center gap-2">
        <strong>Machines</strong>
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={props.busy || props.add.step !== 'idle'}
          onClick={() => setAdding((open) => !open)}
        >
          Add machine
        </Button>
      </p>
      <Show when={props.readError}>
        <p role="status" class="text-xs">
          {props.readError}
        </p>
      </Show>

      <Show when={showForm()}>
        <form
          aria-label="Add machine"
          class="flex flex-col gap-1 text-xs"
          onSubmit={(event) => {
            event.preventDefault()
            const draft = parseDraft(event.currentTarget)
            if (draft) {
              setAdding(false)
              props.onStartAdd(draft)
            }
          }}
        >
          <TextField
            name="name"
            label="Name"
            required
            maxLength={32}
            pattern="[a-z0-9][a-z0-9_-]*"
          />
          <TextField name="host" label="Host" required maxLength={253} />
          <TextField name="user" label="User" required maxLength={32} />
          <TextField name="port" label="Port" inputMode="numeric" placeholder="22" />
          <TextField
            name="identityFile"
            label="Key file"
            placeholder="optional, a path with no spaces"
          />
          <span class="flex gap-2">
            <Button type="submit" size="sm" disabled={props.busy}>
              Check host key
            </Button>
            <Button type="button" variant="outline" size="sm" onClick={() => setAdding(false)}>
              Cancel
            </Button>
          </span>
        </form>
      </Show>

      <Show when={props.add.step === 'scanning'}>
        <p role="status" class="text-xs">
          Reading the host key from {(props.add as { draft: MachineDraft }).draft.host}…
        </p>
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

      <Show when={props.add.step === 'adding'}>
        <p role="status" class="text-xs">
          Adding {(props.add as { draft: MachineDraft }).draft.name}…
        </p>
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

      <Show
        when={props.machines.length > 0}
        fallback={<p class="text-xs text-muted-foreground">No machines yet.</p>}
      >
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
    </section>
  )
}
