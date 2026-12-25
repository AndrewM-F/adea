// The terminal of a remote Dev session at full size (adea#407): the machine's own terminal followed
// live, with the keys a phone keyboard lacks, a paste that asks before it runs several lines, and
// the output as selectable text. It reads only while it is on screen.
import {
  createEffect,
  createSignal,
  createUniqueId,
  For,
  onCleanup,
  onSettled,
  Show,
} from 'solid-js'
import { ArrowDown, ArrowLeft, ArrowRight, ArrowUp, Keyboard } from '@lucide/solid'
import { LoadingIndicator } from '@adea-ai/app-ui/components/loading-indicator'
import { createNoticeToast } from '@adea-ai/app-ui/lib/notify'
import { ActionButton } from '@adea-ai/ui/components/composites/action-button'
import { Button } from '@adea-ai/ui/components/ui/button'
import { EmptyState } from '@adea-ai/ui/components/ui/empty'
import { FormField } from '@adea-ai/ui/components/ui/field'
import { ModalDialog } from '@adea-ai/ui/components/ui/modal-dialog'
import { Textarea } from '@adea-ai/ui/components/ui/textarea'
import { toast } from '@adea-ai/ui/components/ui/toast'
import { Toolbar, ToolbarButton } from '@adea-ai/ui/components/ui/toolbar'
import { Toggle } from '@adea-ai/ui/components/ui/toggle'
import type { RemoteTerminalSurface } from '@adea-ai/dev-view/remote-terminal'

import { askRemote, peerLink, type RemoteDevMachine } from '../../lib/remote-dev'
import {
  modifiedInput,
  openRemoteTerminal,
  pasteInput,
  pasteNeedsConfirmation,
  touchKeyInput,
  type RemoteTerminal,
  type RemoteTerminalState,
  type TouchKey,
} from '../../lib/remote-terminal'
import lazyComponent from '../lazy-component'

const TerminalView = lazyComponent(
  async () => (await import('@adea-ai/dev-view/remote-terminal')).RemoteTerminalView,
  { loading: () => <LoadingIndicator label="Opening the terminal" class="flex-1" /> }
)

const STATE_WORDS: Partial<Record<RemoteTerminalState, string>> = {
  connecting: 'Connecting…',
  reconnecting: 'Reconnecting…',
  ended: 'This terminal ended',
}

const ARROWS = [
  { key: 'up', label: 'Up', icon: ArrowUp },
  { key: 'down', label: 'Down', icon: ArrowDown },
  { key: 'left', label: 'Left', icon: ArrowLeft },
  { key: 'right', label: 'Right', icon: ArrowRight },
] as const

/** A press on a key row button must not take the keyboard away from the terminal. */
const keepFocus = (event: PointerEvent) => event.preventDefault()

export function DevTerminal(props: {
  workspaceId: string
  machine: Pick<RemoteDevMachine, 'machineId' | 'name'>
  terminal: Readonly<{ id: string; generation: number }>
  label: string
  /** This browser may type there; otherwise the terminal is only shown. */
  canControl: boolean
  /** On screen now. Hidden, it stops reading and reads on from the same place after. */
  active: boolean
}) {
  const leaveHint = createUniqueId()
  const [inGrid, setInGrid] = createSignal(false)
  const [state, setState] = createSignal<RemoteTerminalState>('connecting')
  const [why, setWhy] = createSignal<string>()
  const [ctrl, setCtrl] = createSignal(false)
  const [alt, setAlt] = createSignal(false)
  const [paste, setPaste] = createSignal<string>()
  const [selectable, setSelectable] = createSignal<string>()
  const [notSent, setNotSent] = createSignal<string>()
  createNoticeToast(notSent, { key: 'remote-terminal-input' })
  let surface: RemoteTerminalSurface | undefined
  let keys: HTMLElement | undefined
  let connection: RemoteTerminal | undefined
  let alive = true

  const ready = (next: RemoteTerminalSurface) => {
    surface = next
    const { workspaceId, machine, terminal } = props
    connection = openRemoteTerminal({
      send: async (request) => askRemote(await peerLink(workspaceId), machine, request),
      terminal,
      onOutput: (bytes) => next.write(bytes),
      onState: (now, reason) => {
        setState(now)
        setWhy(reason)
      },
      onWriteFailed: (message) => {
        // A lost answer leaves it open whether the machine typed it.
        const words = `That may not have been typed: ${message}`
        if (alive) setNotSent(words)
        else toast.error(words)
      },
    })
    connection.pause(!props.active || document.visibilityState !== 'visible')
  }
  onCleanup(() => {
    alive = false
    connection?.close()
  })
  const follow = () => connection?.pause(!props.active || document.visibilityState !== 'visible')
  createEffect(
    () => props.active,
    () => {
      follow()
    }
  )
  onSettled(() => {
    document.addEventListener('visibilitychange', follow)
    return () => document.removeEventListener('visibilitychange', follow)
  })

  const send = (text: string) => {
    setNotSent(undefined)
    connection?.write(text)
  }
  const typed = (text: string) => {
    // The terminal's own answers to a program start with an escape; a held key is for typed text.
    if (text.startsWith('\u001b') || (!ctrl() && !alt())) return send(text)
    send(modifiedInput(text, { ctrl: ctrl(), alt: alt() }))
    setCtrl(false)
    setAlt(false)
  }
  const press = (key: TouchKey) => send(touchKeyInput(key, surface?.applicationCursor() ?? false))
  const pasted = (text: string) => {
    if (pasteNeedsConfirmation(text)) setPaste(text)
    else send(pasteInput(text, surface?.bracketedPaste() ?? false))
  }
  const pasteFromClipboard = async () => {
    try {
      const text = await navigator.clipboard.readText()
      if (text) return pasted(text)
    } catch {
      // The browser keeps the clipboard to itself: the dialog takes a paste by hand.
    }
    setPaste('')
  }
  const canType = () => props.canControl && state() !== 'ended'
  return (
    <div
      class="relative flex min-h-0 min-w-0 flex-1 flex-col"
      onFocusIn={(event) => setInGrid(event.target.matches('.dev-remote-terminal *'))}
      onFocusOut={() => setInGrid(false)}
    >
      <TerminalView
        label={props.label}
        describedBy={leaveHint}
        readOnly={!props.canControl}
        onReady={ready}
        onInput={typed}
        onPaste={pasted}
        onResize={(cols, rows) => {
          if (props.canControl) connection?.resize(cols, rows)
        }}
        onLeave={() => keys?.querySelector('button')?.focus()}
      />
      <Show when={STATE_WORDS[state()]}>
        {(words) => (
          <p
            role="status"
            class="bg-card border-border text-muted-foreground absolute end-3 top-3 rounded-md border px-2 py-1 text-xs"
          >
            {words()}
          </p>
        )}
      </Show>
      <Show when={state() === 'lost'}>
        <div class="bg-background/95 absolute inset-0 flex items-center justify-center p-4">
          <EmptyState
            announceAs="alert"
            title="Terminal disconnected"
            detail={`${why() ?? `${props.machine.name} did not answer.`} The session keeps running there.`}
            actionLabel="Reconnect"
            action={() => connection?.retry()}
          />
        </div>
      </Show>
      <div
        ref={(element) => {
          keys = element
        }}
        class="border-border bg-background shrink-0 overflow-x-auto border-t px-2 py-1.5"
      >
        <Toolbar
          data-touch-target="comfortable"
          aria-label="Terminal keys"
          class="w-max min-w-full"
        >
          <Show when={canType()}>
            <ToolbarButton
              type="button"
              variant="secondary"
              size="sm"
              touchTarget="comfortable"
              onPointerDown={keepFocus}
              onClick={() => press('esc')}
            >
              Esc
            </ToolbarButton>
            <Toggle
              variant="subtle"
              size="sm"
              pressed={ctrl()}
              onChange={setCtrl}
              onPointerDown={keepFocus}
            >
              Ctrl
            </Toggle>
            <Toggle
              variant="subtle"
              size="sm"
              pressed={alt()}
              onChange={setAlt}
              onPointerDown={keepFocus}
            >
              Alt
            </Toggle>
            <ToolbarButton
              type="button"
              variant="secondary"
              size="sm"
              touchTarget="comfortable"
              onPointerDown={keepFocus}
              onClick={() => press('tab')}
            >
              Tab
            </ToolbarButton>
            <For each={ARROWS}>
              {(arrow) => (
                <ToolbarButton
                  as={ActionButton}
                  type="button"
                  variant="secondary"
                  size="icon-sm"
                  touchTarget="comfortable"
                  aria-label={arrow.label}
                  tooltip={arrow.label}
                  onPointerDown={keepFocus}
                  onClick={() => press(arrow.key)}
                >
                  <arrow.icon aria-hidden="true" />
                </ToolbarButton>
              )}
            </For>
            <ToolbarButton
              type="button"
              variant="ghost"
              size="sm"
              touchTarget="comfortable"
              onClick={() => void pasteFromClipboard()}
            >
              Paste
            </ToolbarButton>
          </Show>
          <ToolbarButton
            type="button"
            variant="ghost"
            size="sm"
            touchTarget="comfortable"
            onClick={() => setSelectable(surface?.text() ?? '')}
          >
            Select
          </ToolbarButton>
          <Show when={canType()}>
            <ToolbarButton
              as={ActionButton}
              type="button"
              variant="ghost"
              size="icon-sm"
              touchTarget="comfortable"
              class="ms-auto lg:hidden"
              aria-label="Show keyboard"
              tooltip="Show keyboard"
              onClick={() => surface?.focus()}
            >
              <Keyboard aria-hidden="true" />
            </ToolbarButton>
          </Show>
          {/* Shown to a keyboard in the grid, which has no other way out of it. */}
          <span
            id={leaveHint}
            class={
              inGrid()
                ? 'text-muted-foreground ms-auto hidden px-2 text-xs whitespace-nowrap lg:inline'
                : 'hidden'
            }
          >
            Ctrl+Shift+M leaves the terminal
          </span>
        </Toolbar>
      </div>
      <Show when={paste() !== undefined}>
        <PasteDialog
          text={paste()!}
          onClose={() => setPaste(undefined)}
          onPaste={(text) => {
            setPaste(undefined)
            send(pasteInput(text, surface?.bracketedPaste() ?? false))
          }}
        />
      </Show>
      <Show when={selectable() !== undefined}>
        <ModalDialog
          open
          size="fit"
          title="Select text"
          onClose={() => setSelectable(undefined)}
          footer={
            <div class="flex justify-end gap-2">
              <Button
                type="button"
                onClick={() => {
                  navigator.clipboard.writeText(selectable() ?? '').then(
                    () => {
                      toast.success('Copied')
                      setSelectable(undefined)
                    },
                    () =>
                      setNotSent('This browser did not allow the copy. Select the text instead.')
                  )
                }}
              >
                Copy all
              </Button>
            </div>
          }
        >
          <pre class="bg-muted rounded-md p-3 font-mono text-xs break-all whitespace-pre-wrap select-text">
            {selectable() || 'No output yet.'}
          </pre>
        </ModalDialog>
      </Show>
    </div>
  )
}

/** Shows what is about to be pasted: several lines can each run as a command. */
function PasteDialog(props: {
  text: string
  onClose: () => void
  onPaste: (text: string) => void
}) {
  const [text, setText] = createSignal(props.text)
  const lines = () => text().split(/\r\n|\r|\n/).length
  return (
    <ModalDialog
      open
      size="fit"
      title={lines() > 1 ? `Paste ${lines()} lines?` : 'Paste into the terminal'}
      onClose={() => props.onClose()}
      footer={
        <div class="flex justify-end gap-2">
          <Button type="button" variant="ghost" onClick={() => props.onClose()}>
            Cancel
          </Button>
          <Button type="button" disabled={!text()} onClick={() => props.onPaste(text())}>
            Paste
          </Button>
        </div>
      }
    >
      <p class="text-muted-foreground mb-3 text-sm">Each line can run as a command as it lands.</p>
      <FormField label="Text">
        <Textarea
          name="remote-terminal-paste"
          size="comfortable"
          variant="code"
          value={text()}
          onInput={(event) => setText(event.currentTarget.value)}
        />
      </FormField>
    </ModalDialog>
  )
}
