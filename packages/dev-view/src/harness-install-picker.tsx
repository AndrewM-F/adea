// The harness install picker: Claude Code, Codex, Antigravity and Pi as four large tiles in one
// row that always fits the dialog, and the rest of the catalog behind a Discover more accordion as
// a carousel of small tiles that scrolls sideways on its own; the dialog never does. Each tile
// installs that harness with its own official installer; one ADEA cannot install unattended on
// this platform links to the harness's homepage instead. It encourages, it never forces: the
// dialog form always has Not now.
import { Button } from '@adea-ai/ui/components/ui/button'
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from '@adea-ai/ui/components/ui/collapsible'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@adea-ai/ui/components/ui/dialog'
import { harnessInstallable, type HarnessCatalogEntry } from '@adea-ai/types/harness-catalog'
import { ScrollArea } from '@adea-ai/ui/components/ui/scroll-area'
import { Spinner } from '@adea-ai/ui/components/ui/spinner'
import { ChevronDown } from '@lucide/solid'
import { createEffect, For, Show } from 'solid-js'
import { createNoticeToast } from '@adea-ai/app-ui/lib/notify'
import { type JSX } from '@solidjs/web'

import { HarnessMark } from './harness-mark'
import { moreHarnesses, preferredHarnesses, type HarnessInstallController } from './harness-install'

export {
  createHarnessInstallController,
  installFailureText,
  moreHarnesses,
  preferredHarnesses,
  runtimeHarnessInstallPort,
  type HarnessInstallController,
  type HarnessInstallPort,
  type HarnessInstallView,
} from './harness-install'

/** The platform as the desktop shell names it, read from the browser. */
export function browserPlatform(): string {
  if (typeof navigator === 'undefined') return 'darwin'
  const agent = navigator.userAgent
  if (/Windows/i.test(agent)) return 'win32'
  if (/Mac OS X|Macintosh/i.test(agent)) return 'darwin'
  return 'linux'
}

export type HarnessInstallPickerProps = Readonly<{
  controller: HarnessInstallController
  /** Harness ids already installed here; their tiles read Installed. */
  installed: ReadonlySet<string>
  /** Defaults to the browser's platform. */
  platform?: string
  /** Opens a homepage in the person's browser; defaults to a new window. */
  openLink?: (url: string) => void
}>

function InstallAction(
  props: HarnessInstallPickerProps & Readonly<{ entry: HarnessCatalogEntry; size: 'sm' | 'xs' }>
): JSX.Element {
  const view = () => props.controller.view(props.entry.id)
  const installed = () => props.installed.has(props.entry.id) || view()?.state === 'ready'
  const installable = () => harnessInstallable(props.entry.id, props.platform ?? browserPlatform())
  const open = () =>
    props.openLink
      ? props.openLink(props.entry.homepage)
      : window.open(props.entry.homepage, '_blank', 'noopener')
  const installing = () => view()?.state === 'installing'
  // The button gives way to "Installed" once done: a keyboard that waited on it goes there too.
  let done: HTMLSpanElement | undefined
  let waiting = false
  createEffect(installed, (ready) => {
    if (!ready || !waiting) return
    waiting = false
    done?.focus()
  })
  return (
    <Show
      when={!installed()}
      fallback={
        <span
          ref={(element) => (done = element)}
          tabindex={-1}
          class="text-xs text-muted-foreground"
        >
          Installed
        </span>
      }
    >
      <Show
        when={installable()}
        fallback={
          <Button
            type="button"
            variant="outline"
            size={props.size}
            aria-label={`Get ${props.entry.displayName}`}
            onClick={open}
          >
            Get
          </Button>
        }
      >
        <Button
          type="button"
          variant={props.size === 'sm' ? 'default' : 'outline'}
          size={props.size}
          // Not `disabled`: that drops the focus of the button just pressed.
          aria-disabled={installing() ? 'true' : undefined}
          aria-label={`${view()?.state === 'failed' ? 'Try again: install' : 'Install'} ${props.entry.displayName}`}
          onFocus={() => (waiting = true)}
          onBlur={(event: FocusEvent) => {
            // Taken out of the page (it is installed) is not the person moving on.
            if ((event.currentTarget as HTMLElement).isConnected) waiting = false
          }}
          onClick={() => {
            if (!installing()) void props.controller.install(props.entry.id)
          }}
        >
          <Show when={installing()} fallback={view()?.state === 'failed' ? 'Try again' : 'Install'}>
            <Spinner size="inline" label={`Installing ${props.entry.displayName}`} />
          </Show>
        </Button>
      </Show>
    </Show>
  )
}

export function HarnessInstallPicker(props: HarnessInstallPickerProps): JSX.Element {
  const progress = () =>
    [...preferredHarnesses(), ...moreHarnesses()]
      .flatMap((entry) => {
        const state = props.controller.view(entry.id)?.state
        if (state === 'installing') return [`Installing ${entry.displayName}`]
        return state === 'ready' ? [`${entry.displayName} installed`] : []
      })
      .join('. ')
  return (
    // min-w-0: the dialog lays its body out on a grid, where a wide row would otherwise widen the
    // dialog itself and scroll it sideways.
    <div class="flex min-w-0 flex-col gap-4" data-harness-install-picker>
      <span class="visually-hidden" role="status">
        {progress()}
      </span>
      <ul class="grid grid-cols-2 gap-3 sm:grid-cols-4" aria-label="Recommended harnesses">
        <For each={preferredHarnesses()}>
          {(entry) => (
            <li class="flex min-w-0 flex-col items-center gap-2 rounded-lg border border-border p-3 text-center">
              <HarnessMark harnessId={entry.id} name={entry.displayName} class="size-10" />
              <span class="w-full truncate text-sm font-medium" title={entry.displayName}>
                {entry.displayName}
              </span>
              <InstallAction {...props} entry={entry} size="sm" />
            </li>
          )}
        </For>
      </ul>
      <Collapsible>
        <CollapsibleTrigger
          class="group self-start"
          // The trigger is drawn as a Button and keeps the Button's slot, as it did under Kobalte.
          render={(part) => <Button {...part} data-slot="button" variant="ghost" size="sm" />}
        >
          Discover more
          <ChevronDown class="size-3.5 transition-transform group-data-[open]:rotate-180" />
        </CollapsibleTrigger>
        <CollapsibleContent class="min-w-0">
          {/* A carousel: its own sideways scroll, snapping tile by tile. */}
          <ScrollArea
            orientation="horizontal"
            class="mt-3 snap-x snap-mandatory"
            aria-label="More harnesses carousel"
          >
            <ul class="flex w-max gap-2 px-1 pb-2" aria-label="More harnesses">
              <For each={moreHarnesses()}>
                {(entry) => (
                  <li
                    class="flex w-20 shrink-0 snap-start flex-col items-center gap-1 rounded-md border border-border p-2 text-center"
                    data-harness-tile=""
                  >
                    <HarnessMark harnessId={entry.id} name={entry.displayName} class="size-6" />
                    <span class="w-full truncate text-xs" title={entry.displayName}>
                      {entry.displayName}
                    </span>
                    <InstallAction {...props} entry={entry} size="xs" />
                  </li>
                )}
              </For>
            </ul>
          </ScrollArea>
        </CollapsibleContent>
      </Collapsible>
    </div>
  )
}

/**
 * The picker as a dialog: what the dev view shows when this device has no harness. It encourages
 * an install and always lets the person close it.
 */
export function HarnessInstallDialog(
  props: HarnessInstallPickerProps &
    Readonly<{
      open: boolean
      onOpenChange: (open: boolean) => void
      /** Absent when the device already has a harness and the person opened this to add one. */
      noHarness?: boolean
      /** Leave the dialog dismissible without offering actions on stale inventory. */
      refreshing?: boolean
    }>
): JSX.Element {
  // Here, not in the picker: an install started from a menu, or left running when the dialog
  // closed, fails with the picker unmounted, and still has to say so.
  // One toast per harness, so a second failure does not repeat the first one's.
  for (const entry of [...preferredHarnesses(), ...moreHarnesses()])
    createNoticeToast(() => props.controller.view(entry.id)?.error, {
      key: `harness-install-error:${entry.id}`,
    })
  return (
    <Dialog open={props.open} onOpenChange={props.onOpenChange}>
      <DialogContent size="lg">
        <DialogHeader>
          <DialogTitle>
            {props.noHarness ? 'Install a harness to start' : 'Add a harness'}
          </DialogTitle>
          <DialogDescription>
            Sessions run on a coding agent on this device. It installs the usual way, so it works in
            your terminal too.
          </DialogDescription>
        </DialogHeader>
        <Show
          when={!props.refreshing}
          fallback={
            // The status names itself in its text, so it is read out (and found) by what it says,
            // whichever element of the spinner carries the role.
            <div role="status" class="flex justify-center py-6">
              <Spinner label={false} />
              <span class="visually-hidden">Refreshing harness availability</span>
            </div>
          }
        >
          <HarnessInstallPicker {...props} />
        </Show>
        <DialogFooter>
          <Button type="button" variant="outline" onClick={() => props.onOpenChange(false)}>
            {props.noHarness ? 'Not now' : 'Done'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
