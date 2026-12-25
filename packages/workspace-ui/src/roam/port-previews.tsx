/**
 * Private previews of what runs on a machine's ports (`pi.ports.forwards`). Adea opens them private
 * and has no way to make one public; one made public elsewhere is shown as such and can be taken
 * back. A port on this computer needs none of this: the Dev View browser opens it directly.
 */
import type { RoamConnection } from '@adea-ai/types/roam/core'
import type { PortMachine, PortPreview, PortsEvent, RoamPortsOps } from '@adea-ai/types/roam/ports'
import { ActionButton } from '@adea-ai/ui/components/composites/action-button'
import { Badge } from '@adea-ai/ui/components/ui/badge'
import { Button } from '@adea-ai/ui/components/ui/button'
import { EmptyState } from '@adea-ai/ui/components/ui/empty'
import { Input } from '@adea-ai/ui/components/ui/input'
import {
  ItemDescription,
  ItemGroup,
  ItemGroupEntry,
  ItemTitle,
} from '@adea-ai/ui/components/ui/item'
import { LoadingBar } from '@adea-ai/ui/components/ui/progress'
import { Heading } from '@adea-ai/ui/components/ui/typography'
import { ExternalLink, Globe, LockKeyhole, Radio, X } from '@lucide/solid'
import { createSignal, For, onSettled, Show } from 'solid-js'

import { keepFocus, typeOn } from './keep-place'
import { roamNotice } from './roam-notice'
import { webAddress } from './web-address'

export const previewUrl = (preview: PortPreview): string | undefined => webAddress(preview.url)

/** The machines after an event, in the order they first came. */
export function portMachines(
  before: readonly PortMachine[],
  event: PortsEvent
): readonly PortMachine[] {
  if (event.kind === 'gone') return before.filter(({ machine }) => machine !== event.machine)
  if (event.kind !== 'machine') return before
  const { kind: _, ...next } = event
  return before.some(({ machine }) => machine === next.machine)
    ? before.map((one) => (one.machine === next.machine ? next : one))
    : [...before, next]
}

export function unavailableReason(machine: PortMachine): string | undefined {
  const { status } = machine
  if (status.kind === 'none') return 'This kind of machine has no previews.'
  if (status.kind === 'ready') return undefined
  switch (status.problem.message.key) {
    case 'forwardsSignedOut':
      return 'Previews need Pi Roam to be signed in to Radius. Its owner can sign it in.'
    case 'forwardsRemoteOff':
      return 'Previews need remote access to be on in Pi Roam. Its owner can turn it on.'
    default:
      return 'This machine cannot open previews right now.'
  }
}

export function PortPreviews(props: {
  roam: RoamConnection<RoamPortsOps>
  workspace: string
  openPreview(url: string): void
}) {
  const [machines, setMachines] = createSignal<readonly PortMachine[]>([])
  const [access, setAccess] = createSignal<{ ports: string; manage: boolean }>()
  const [ended, setEnded] = createSignal<'revoked' | 'failed'>()

  onSettled(() =>
    props.roam.watch(
      'ports.watchPorts',
      { workspace: props.workspace },
      {
        onEvent(event) {
          if (event.kind === 'access') {
            // A watch that starts over tells the machines anew, and none that left meanwhile.
            if (event.reset) setMachines([])
            setAccess({ ports: event.ports, manage: event.manage })
          } else setMachines((before) => portMachines(before, event))
        },
        onEnd(error) {
          setMachines([])
          setEnded(
            error?.code === 'forbidden' || error?.code === 'not_found' ? 'revoked' : 'failed'
          )
        },
      }
    )
  )

  return (
    <section ref={keepFocus} class="relative h-full min-h-0 overflow-y-auto" aria-label="Previews">
      <Show when={!access() && !ended()}>
        <LoadingBar label="Reading the previews" />
      </Show>
      <Show
        when={!ended()}
        fallback={
          <EmptyState
            icon={<LockKeyhole aria-hidden="true" />}
            title={ended() === 'revoked' ? 'You cannot see previews here' : 'The previews closed'}
            detail={
              ended() === 'revoked'
                ? 'Your role in this session does not include them. Ask its owner.'
                : 'Pi Roam ended the connection. Open the previews again to go on.'
            }
          />
        }
      >
        <div class="mx-auto flex w-full max-w-2xl flex-col gap-6 p-4">
          <For each={machines().map(({ machine }) => machine)}>
            {(id) => (
              <Show when={machines().find(({ machine }) => machine === id)}>
                {(machine) => (
                  <MachinePreviews
                    roam={props.roam}
                    workspace={props.workspace}
                    openPreview={props.openPreview}
                    machine={machine()}
                    ports={access()?.ports}
                    manage={!!access()?.manage && machine().use}
                  />
                )}
              </Show>
            )}
          </For>
        </div>
      </Show>
    </section>
  )
}

function MachinePreviews(props: {
  roam: RoamConnection<RoamPortsOps>
  workspace: string
  machine: PortMachine
  ports: string | undefined
  manage: boolean
  openPreview(url: string): void
}) {
  const [port, setPort] = createSignal('')
  const [name, setName] = createSignal('')
  const [busy, setBusy] = createSignal<string>()
  const ready = () => props.machine.status.kind === 'ready' && !props.machine.stale
  const chosen = () => {
    const value = Number(port())
    return Number.isInteger(value) && value >= 1 && value <= 65535 ? value : undefined
  }
  const act = async (what: string, failed: string, run: (at: At) => Promise<unknown>) => {
    if (!props.ports || busy()) return
    setBusy(what)
    try {
      await run({ workspace: props.workspace, ports: props.ports, machine: props.machine.machine })
    } catch (error) {
      roamNotice(failed, error)
    } finally {
      setBusy(undefined)
    }
  }
  const open = (form: HTMLElement) => {
    const picked = chosen()
    if (picked === undefined) return
    const label = name().trim()
    return act('open', 'The preview was not opened.', async (at) => {
      await props.roam.call('ports.open', {
        ...at,
        port: picked,
        ...(label ? { name: label } : {}),
      })
      setPort('')
      setName('')
      typeOn(form)
    })
  }

  return (
    <section class="flex flex-col gap-3">
      <div class="flex items-center gap-2">
        <Heading as="h2" size="subsection" class="min-w-0">
          <span class="block truncate" title={props.machine.name}>
            {props.machine.name}
          </span>
        </Heading>
        <Show when={props.machine.stale}>
          <Badge variant="warning">Reconnecting</Badge>
        </Show>
      </div>
      <Show when={unavailableReason(props.machine)}>
        {(reason) => <p class="text-sm text-muted-foreground">{reason()}</p>}
      </Show>
      <ItemGroup aria-label={`Previews on ${props.machine.name}`}>
        <For
          each={props.machine.forwards}
          keyed={(preview) => preview.forward}
          fallback={
            <Show when={ready()}>
              <ItemGroupEntry variant="outline" media={<Radio aria-hidden="true" />}>
                <ItemTitle>No previews are open</ItemTitle>
                <ItemDescription>Open a port to see what runs on it from here.</ItemDescription>
              </ItemGroupEntry>
            </Show>
          }
        >
          {(preview) => (
            <ItemGroupEntry
              variant="outline"
              stackTrailing
              media={
                preview().public ? <Globe aria-hidden="true" /> : <LockKeyhole aria-hidden="true" />
              }
              trailing={
                <>
                  <Badge variant={preview().public ? 'warning' : 'secondary'}>
                    {preview().public ? 'Public' : 'Private'}
                  </Badge>
                  <Show when={preview().public && props.manage}>
                    <Button
                      variant="outline"
                      size="sm"
                      disabled={props.machine.stale || !!busy()}
                      aria-label={`Make private, port ${preview().port}`}
                      onClick={() =>
                        void act(preview().forward, 'The preview is still public.', (at) =>
                          props.roam.call('ports.makePrivate', {
                            ...at,
                            forward: preview().forward,
                          })
                        )
                      }
                    >
                      Make private
                    </Button>
                  </Show>
                  <Show when={previewUrl(preview())}>
                    {(url) => (
                      <ActionButton
                        variant="ghost"
                        size="icon-sm"
                        tooltip="Open the preview"
                        aria-label={`Open the preview of port ${preview().port}`}
                        disabled={!ready()}
                        onClick={() => props.openPreview(url())}
                      >
                        <ExternalLink aria-hidden="true" />
                      </ActionButton>
                    )}
                  </Show>
                  <Show when={props.manage}>
                    <ActionButton
                      variant="ghost"
                      size="icon-sm"
                      tooltip="Close the preview for everyone"
                      aria-label={`Close the preview of port ${preview().port}`}
                      loading={busy() === preview().forward}
                      disabled={props.machine.stale}
                      onClick={() =>
                        void act(preview().forward, 'The preview was not closed.', (at) =>
                          props.roam.call('ports.close', { ...at, forward: preview().forward })
                        )
                      }
                    >
                      <X aria-hidden="true" />
                    </ActionButton>
                  </Show>
                </>
              }
            >
              <ItemTitle>{preview().name || `Port ${preview().port}`}</ItemTitle>
              <ItemDescription>
                {preview().name ? `Port ${preview().port}, opened` : 'Opened'}{' '}
                {preview().opened?.kind === 'agent'
                  ? 'by an agent'
                  : preview().opened
                    ? 'by a person'
                    : 'on the machine'}
              </ItemDescription>
            </ItemGroupEntry>
          )}
        </For>
      </ItemGroup>
      <Show when={ready() && props.manage}>
        <form
          class="flex flex-wrap items-center gap-2"
          onSubmit={(event) => {
            event.preventDefault()
            void open(event.currentTarget)
          }}
        >
          <Input
            class="w-28"
            inputmode="numeric"
            aria-label="Port"
            placeholder="Port"
            value={port()}
            onInput={(event) => setPort(event.currentTarget.value)}
          />
          <Input
            class="min-w-32 flex-1"
            aria-label="Name (optional)"
            placeholder="Name (optional)"
            maxlength={40}
            value={name()}
            onInput={(event) => setName(event.currentTarget.value)}
          />
          <Button type="submit" disabled={chosen() === undefined || !!busy()}>
            Open private preview
          </Button>
        </form>
      </Show>
    </section>
  )
}

type At = { workspace: string; ports: string; machine: string }
