// The harness install picker: Claude Code, Codex and Pi as three large tiles in one row, and the
// rest of the catalog behind a Discover more accordion as one row of small tiles. Each tile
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
import { ChevronDown } from '@lucide/solid'
import { For, Show } from 'solid-js'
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
  return (
    <Show
      when={!installed()}
      fallback={<span class="text-xs text-muted-foreground">Installed</span>}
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
          disabled={view()?.state === 'installing'}
          aria-label={`Install ${props.entry.displayName}`}
          onClick={() => void props.controller.install(props.entry.id)}
        >
          {view()?.state === 'installing'
            ? 'Installing…'
            : view()?.state === 'failed'
              ? 'Try again'
              : 'Install'}
        </Button>
      </Show>
    </Show>
  )
}

export function HarnessInstallPicker(props: HarnessInstallPickerProps): JSX.Element {
  const errors = () =>
    [...preferredHarnesses(), ...moreHarnesses()].flatMap((entry) => {
      const error = props.controller.view(entry.id)?.error
      return error ? [error] : []
    })
  return (
    <div class="flex flex-col gap-4" data-harness-install-picker>
      <ul class="grid grid-cols-3 gap-3" aria-label="Recommended harnesses">
        <For each={preferredHarnesses()}>
          {(entry) => (
            <li class="flex flex-col items-center gap-2 rounded-lg border border-border p-4 text-center">
              <HarnessMark harnessId={entry.id} name={entry.displayName} class="size-12" />
              <span class="text-sm font-medium">{entry.displayName}</span>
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
        <CollapsibleContent>
          <ul class="flex gap-2 overflow-x-auto pt-3 pb-1" aria-label="More harnesses">
            <For each={moreHarnesses()}>
              {(entry) => (
                <li class="flex w-20 shrink-0 flex-col items-center gap-1 rounded-md border border-border p-2 text-center">
                  <HarnessMark harnessId={entry.id} name={entry.displayName} class="size-6" />
                  <span class="w-full truncate text-xs" title={entry.displayName}>
                    {entry.displayName}
                  </span>
                  <InstallAction {...props} entry={entry} size="xs" />
                </li>
              )}
            </For>
          </ul>
        </CollapsibleContent>
      </Collapsible>
      <Show when={errors().length > 0}>
        <p class="text-sm text-destructive" role="alert">
          {errors().join(' ')}
        </p>
      </Show>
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
          fallback={<p role="status">Refreshing harness availability…</p>}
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
