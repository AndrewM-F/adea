/*
 * Settings › Machines › Harnesses (#332, #337): the selected machine's harnesses. Installed ones show
 * their version, an update when one is published, and a sign-in when their own sign-in is
 * missing; the rest of the one-click catalog installs on that machine. Rescan runs discovery
 * there. Sandbox guests are listed apart: a host install does not reach them.
 *
 * The page takes a machine id; the Machines group around it owns the machine picker. Workspace
 * model-provider keys, model policy and agent definitions stay under the workspace's Providers.
 */
import { keepFocus } from '@adea-ai/app-ui/lib/focus-when-drawn'
import '@adea-ai/app-ui/dev-view.css'
import { harnessInstallable } from '@adea-ai/types/harness-catalog'
import type { MachineHarnessEntry } from '@adea-ai/types/machine-harness'
import type { FolderHostId } from '@adea-ai/types/machine-host'
import { SettingsSection } from '@adea-ai/ui/components/composites/settings'
import { createNoticeToast } from '@adea-ai/app-ui/lib/notify'
import { Button } from '@adea-ai/ui/components/ui/button'
import { Empty, EmptyContent, EmptyDescription } from '@adea-ai/ui/components/ui/empty'
import { Spinner } from '@adea-ai/ui/components/ui/spinner'
import { LoadingSkeleton } from '@adea-ai/app-ui/components/loading-skeleton'
import { createEffect, createSignal, For, Show } from 'solid-js'
import { type JSX } from '@solidjs/web'

import { preferredHarnesses } from '../harness-install'
import { browserPlatform } from '../harness-install-picker'
import { HarnessMark } from '../harness-mark'
import type { DevRuntimeService } from '../platform'
import {
  createMachineHarnessesController,
  type MachineHarnessesController,
  type MachineHarnessTarget,
} from './machine-harnesses-controller'

export type MachineHarnessesPanelProps = Readonly<{
  /** The machine's stable host id: `local`, `direct:<id>`, `device:<runtimeNodeId>`. */
  machineId: FolderHostId
  runtime?: DevRuntimeService | undefined
  /** Opens a homepage in the person's browser; defaults to a new window. */
  openLink?: (url: string) => void
  /** Overrides the controller (tests, or onboarding sharing one across steps). */
  controller?: MachineHarnessesController
}>

/**
 * Runs a row's action and gives focus back once it ends: its button is disabled while it runs, and
 * an installed harness moves to the other list, to a row that may hold no button.
 */
function runInPlace(work: () => Promise<unknown>, harnessId: string): void {
  const restoreFocus = keepFocus(() =>
    document.querySelector<HTMLElement>(`[data-harness-id="${CSS.escape(harnessId)}"]`)
  )
  void work().finally(restoreFocus)
}

function Row(props: { entry: MachineHarnessEntry; children?: JSX.Element }): JSX.Element {
  return (
    <li
      class="flex flex-wrap items-center justify-between gap-3 p-3 outline-none"
      tabindex={-1}
      data-harness-id={props.entry.harnessId}
      data-harness-state={props.entry.state}
    >
      {/* The name's side is as wide as its text, so controls that do not fit beside it move under
          it instead of covering it. */}
      <div class="flex min-w-0 flex-auto items-center gap-3">
        <span class="inline-flex size-8 shrink-0 items-center justify-center rounded-lg border border-border bg-muted text-foreground">
          <HarnessMark
            harnessId={props.entry.harnessId}
            name={props.entry.displayName}
            class="size-4"
          />
        </span>
        <div class="flex min-w-0 flex-auto items-center gap-2">
          <span
            class="max-w-full shrink-0 truncate text-sm font-medium"
            title={props.entry.displayName}
          >
            {props.entry.displayName}
          </span>
          <Show when={props.entry.version}>
            {(version) => (
              <span class="min-w-0 truncate font-mono text-xs text-muted-foreground tabular-nums">
                {version()}
              </span>
            )}
          </Show>
        </div>
      </div>
      <div class="ms-auto flex max-w-full min-w-0 flex-wrap items-center justify-end gap-2">
        {props.children}
      </div>
    </li>
  )
}

function InstalledActions(props: {
  entry: MachineHarnessEntry
  controller: MachineHarnessesController
  target: Extract<MachineHarnessTarget, { kind: 'ready' }>
}): JSX.Element {
  const view = () => props.controller.view()
  const writable = () => props.target.access === 'full'
  return (
    <>
      <Show when={props.entry.state === 'auth_required'}>
        <Show
          when={props.controller.canSignIn(props.entry.harnessId)}
          fallback={<span class="text-xs text-muted-foreground">Sign in on that machine</span>}
        >
          <Button
            type="button"
            variant="outline"
            size="sm"
            aria-label={`Sign in to ${props.entry.displayName}`}
            onClick={() =>
              runInPlace(
                () => props.controller.signIn(props.entry.harnessId),
                props.entry.harnessId
              )
            }
          >
            {/* Still pressable while it waits: a closed browser page is opened again. */}
            <Show when={view().signingIn === props.entry.harnessId}>
              <Spinner size="inline" label={false} />
            </Show>
            Sign in
          </Button>
        </Show>
      </Show>
      {/* An install found on disk but never run is not checked yet, never a fault: it reads
          Checking while a scan runs it, then what the check found. */}
      <Show when={props.entry.unchecked}>
        <Show
          when={view().scanning}
          fallback={
            <span class="text-xs text-muted-foreground" data-harness-unchecked="">
              Not checked yet
            </span>
          }
        >
          <Spinner size="inline" label={`Checking ${props.entry.displayName}`} />
        </Show>
      </Show>
      <Show
        when={props.entry.state === 'installed' && !props.entry.unchecked && props.entry.health}
      >
        <span class="text-xs text-muted-foreground">Unhealthy</span>
      </Show>
      <Show when={props.entry.update && props.entry.latestVersion && writable()}>
        <Button
          type="button"
          variant="outline"
          size="sm"
          title={props.entry.update?.command}
          disabled={view().updating?.includes(props.entry.harnessId) === true}
          aria-label={`Update ${props.entry.displayName} to ${props.entry.latestVersion}`}
          onClick={() =>
            runInPlace(() => props.controller.update(props.entry.harnessId), props.entry.harnessId)
          }
        >
          <Show
            when={view().updating?.includes(props.entry.harnessId)}
            fallback={`Update to ${props.entry.latestVersion}`}
          >
            <Spinner size="inline" label={`Updating ${props.entry.displayName}`} />
          </Show>
        </Button>
      </Show>
    </>
  )
}

function InstallAction(props: {
  entry: MachineHarnessEntry
  controller: MachineHarnessesController
  target: Extract<MachineHarnessTarget, { kind: 'ready' }>
  openLink?: ((url: string) => void) | undefined
}): JSX.Element {
  const installer = () => props.controller.installer()
  const state = () => installer()?.view(props.entry.harnessId)?.state
  // The browser's platform is this computer's; another machine's own installer decides there.
  const oneClick = () =>
    props.entry.install === 'one_click' &&
    (!props.target.local || harnessInstallable(props.entry.harnessId, browserPlatform()))
  const open = () => {
    const url = props.entry.homepage
    if (!url) return
    if (props.openLink) props.openLink(url)
    else window.open(url, '_blank', 'noopener')
  }
  return (
    <Show
      when={oneClick() && props.target.access === 'full'}
      fallback={
        <Show when={props.entry.homepage}>
          <Button
            type="button"
            variant="outline"
            size="sm"
            aria-label={`Get ${props.entry.displayName}`}
            onClick={open}
          >
            Get
          </Button>
        </Show>
      }
    >
      <Button
        type="button"
        variant="outline"
        size="sm"
        disabled={state() === 'installing'}
        aria-label={`${
          state() === 'installing' ? 'Installing' : state() === 'failed' ? 'Try again:' : 'Install'
        } ${props.entry.displayName}`}
        onClick={() =>
          runInPlace(() => props.controller.install(props.entry.harnessId), props.entry.harnessId)
        }
      >
        <Show
          when={state() === 'installing'}
          fallback={state() === 'failed' ? 'Try again' : 'Install'}
        >
          <Spinner size="inline" label={`Installing ${props.entry.displayName}`} />
        </Show>
      </Button>
    </Show>
  )
}

export function MachineHarnessesPanel(props: MachineHarnessesPanelProps): JSX.Element {
  const unavailable = (
    <SettingsSection title="Harnesses" bodyLayout="content">
      <EmptyDescription role="status">Agents need the local runtime.</EmptyDescription>
    </SettingsSection>
  )
  return (
    <Show when={props.controller ?? props.runtime} fallback={unavailable}>
      <MachineHarnessesBody
        {...props}
        controller={
          props.controller ?? createMachineHarnessesController({ runtime: props.runtime! })
        }
      />
    </Show>
  )
}

function MachineHarnessesBody(
  props: MachineHarnessesPanelProps & { controller: MachineHarnessesController }
): JSX.Element {
  const controller = props.controller
  createEffect(
    () => props.machineId,
    (machineId) => controller.select(machineId)
  )
  const [showMore, setShowMore] = createSignal(false)
  const view = () => controller.view()
  const ready = () => {
    const target = view().target
    return target?.kind === 'ready' && target.machineId === props.machineId ? target : undefined
  }
  const host = () => {
    const inventory = view().inventory
    return inventory?.machineId === props.machineId ? inventory.host : undefined
  }
  const installed = () => host()?.entries.filter((entry) => entry.state !== 'available') ?? []
  const available = () => host()?.entries.filter((entry) => entry.state === 'available') ?? []
  const preferred = () => available().filter((entry) => isPreferred(entry.harnessId))
  const more = () => available().filter((entry) => !isPreferred(entry.harnessId))
  // Outcomes are toasts, so the sections never move. A read that failed with nothing listed
  // keeps its Try again in the Harnesses section instead.
  createNoticeToast(() => (ready() && host() ? view().readError : undefined), {
    key: 'machine-harnesses-read',
  })
  createNoticeToast(() => (ready() ? view().actionError : undefined), {
    key: 'machine-harnesses-action',
  })

  const rescanButton = (
    <Show when={ready()?.access === 'full'}>
      <Button
        type="button"
        variant="outline"
        size="sm"
        disabled={view().scanning}
        onClick={() => {
          const restoreFocus = keepFocus()
          void controller.rescan().finally(restoreFocus)
        }}
      >
        <Show when={view().scanning} fallback="Rescan">
          <Spinner size="inline" label="Rescanning" />
        </Show>
      </Button>
    </Show>
  )

  return (
    <div class="flex flex-col gap-6" data-machine-harnesses={props.machineId}>
      <SettingsSection
        title="Harnesses"
        action={rescanButton}
        bodyLayout="content"
        aria-label="Harnesses on this computer"
        aria-busy={view().loading ? 'true' : undefined}
      >
        <Show
          when={ready()}
          fallback={
            <Show
              when={view().target?.kind === 'unavailable' ? view().target : undefined}
              fallback={<LoadingSkeleton label="Loading" count={2} />}
            >
              {(target) => (
                <EmptyDescription role="status">
                  {(target() as { message: string }).message}
                </EmptyDescription>
              )}
            </Show>
          }
        >
          {(target) => (
            <>
              <Show
                when={host()?.scanned}
                fallback={
                  <Show
                    when={host()}
                    fallback={
                      // Nothing is listed until the first read settles: the rows' skeleton, not a
                      // blank section, while it runs.
                      <Show
                        when={view().readError}
                        fallback={<LoadingSkeleton label="Reading harnesses" count={2} />}
                      >
                        {(error) => (
                          <Empty data-machine-harnesses-read-error>
                            <EmptyDescription>{error()}</EmptyDescription>
                            <EmptyContent>
                              <Button
                                type="button"
                                variant="outline"
                                size="sm"
                                onClick={() => void controller.refresh()}
                              >
                                Try again
                              </Button>
                            </EmptyContent>
                          </Empty>
                        )}
                      </Show>
                    }
                  >
                    <EmptyDescription role="status">Not scanned yet.</EmptyDescription>
                  </Show>
                }
              >
                <Show
                  when={installed().length > 0}
                  fallback={
                    <EmptyDescription role="status">
                      No harness installed. A plain shell still works.
                    </EmptyDescription>
                  }
                >
                  <ul class="divide-y divide-border" aria-label="Installed">
                    <For each={installed()} keyed={(entry) => entry.harnessId}>
                      {(entry) => (
                        <Row entry={entry()}>
                          <InstalledActions
                            entry={entry()}
                            controller={controller}
                            target={target()}
                          />
                        </Row>
                      )}
                    </For>
                  </ul>
                </Show>
              </Show>
            </>
          )}
        </Show>
      </SettingsSection>
      <Show when={ready() && host() ? ready() : undefined}>
        {(target) => (
          <SettingsSection title="Available" bodyLayout="content" aria-label="Available harnesses">
            <ul class="divide-y divide-border" aria-label="Available">
              <For
                each={showMore() ? [...preferred(), ...more()] : preferred()}
                keyed={(entry) => entry.harnessId}
              >
                {(entry) => (
                  <Row entry={entry()}>
                    <InstallAction
                      entry={entry()}
                      controller={controller}
                      target={target()}
                      openLink={props.openLink}
                    />
                  </Row>
                )}
              </For>
            </ul>
            <Show when={more().length > 0}>
              <div class="flex flex-col gap-2 p-3">
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  class="self-start"
                  aria-expanded={showMore() ? 'true' : 'false'}
                  onClick={() => setShowMore((value) => !value)}
                >
                  {showMore() ? 'Show fewer' : 'Discover more'}
                </Button>
              </div>
            </Show>
          </SettingsSection>
        )}
      </Show>
      <Show when={ready()}>
        <SettingsSection title="Sandboxes" bodyLayout="content" aria-label="Sandbox harnesses">
          <EmptyDescription role="status" data-guest-inventory="not_available">
            Sandboxes have their own harnesses. Not available yet.
          </EmptyDescription>
        </SettingsSection>
      </Show>
    </div>
  )
}

const isPreferred = (harnessId: string) =>
  preferredHarnesses().some((entry) => entry.id === harnessId)
