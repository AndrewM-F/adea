/*
 * Agents pane status surface (#400): the session's harness status rendered
 * from the pure model. All state distinctions come from canonical run facts
 * (HarnessRun/AcpConnection through the gate); the pane owns no authority and
 * never fabricates a state — an `unknown` run says unknown, a fallback-only
 * transport offers jump-to-terminal instead of implying structured events.
 */
import { createEffect, For, Show } from 'solid-js'
import { createNoticeToast } from '@adea-ai/app-ui/lib/notify'
import { type JSX } from '@solidjs/web'

import {
  capabilityLabel,
  deriveHarnessStatus,
  harnessResume,
  INSTALLATION_STATE_LABELS,
  installationDisplayState,
  isGlobalDefault,
  type HarnessDefaultSummary,
  type HarnessInventoryRow,
  type InstallationDisplayState,
  type HarnessStatusTone,
} from './harness-status-model'
import type { HarnessPreference, HarnessRun } from '@adea-ai/types/dev-runtime'
import { Button } from '@adea-ai/ui/components/ui/button'
import { Badge } from '@adea-ai/ui/components/ui/badge'
import { StatusChip, type StatusTone } from '@adea-ai/ui/components/ui/status-chip'
import { ListRowControl } from '@adea-ai/ui/components/composites/list-row'

const SHARED_STATUS_TONES: Record<HarnessStatusTone, StatusTone> = {
  neutral: 'neutral',
  progress: 'info',
  success: 'success',
  failure: 'danger',
  unknown: 'unknown',
}

const preferenceState = (preference: HarnessPreference): InstallationDisplayState =>
  installationDisplayState({
    preference,
    installationId: preference.harnessInstallationId,
  })

export function HarnessStatusPane(props: {
  runs: readonly HarnessRun[]
  preferences: readonly HarnessPreference[]
  /** The backend-confirmed installations (`dev.harness.inventory`). */
  inventoryRows?: readonly HarnessInventoryRow[]
  /** True once the installed-harness read succeeded, so an empty list is real. */
  inventoryChecked?: boolean
  /** Reads that failed, shown beside a single retry; the rest of the pane stays usable. */
  readErrors?: readonly string[]
  onRetry?: () => void
  /** True while a rescan or a default change is in flight. */
  busy?: boolean
  /** The last typed failure of a rescan or default change. */
  actionError?: string
  /** Which rule decides a new session's harness, from the backend-confirmed rows. */
  defaultSummary?: HarnessDefaultSummary
  /** Device first: every workspace without its own default uses this one. */
  onMakeDeviceDefault?: (row: HarnessInventoryRow) => void
  /** The quieter per-workspace override. */
  onUseInWorkspace?: (row: HarnessInventoryRow) => void
  /** Opts this workspace in to, or out of, the person's own Claude settings. */
  onSetNativeSettings?: (row: HarnessInventoryRow, nativeSettings: boolean) => void
  /** Drops this workspace's override so it follows the device default again. */
  onUseDeviceDefault?: () => void
  onRescan?: () => void
  onJumpToTerminal?: () => void
  onResume?: (run: HarnessRun) => void
}) {
  const status = () => deriveHarnessStatus(props.runs)
  // Not `disabled`: that drops the focus of the button just pressed.
  const busyAttr = () => (props.busy ? 'true' : undefined)
  let pressed: Element | null | undefined
  const press = (act: () => void) => (event: MouseEvent) => {
    if (props.busy) return
    pressed = (event.currentTarget as HTMLElement).closest('li, section')
    act()
  }
  // A button goes once its choice is made: the keys that pressed it stay in its row.
  createEffect(
    () => ({ busy: props.busy, rows: props.inventoryRows, summary: props.defaultSummary }),
    ({ busy }) => {
      if (busy || !pressed) return
      const active = document.activeElement
      if (active && active !== document.body) return
      const place = pressed.isConnected ? pressed : undefined
      const next =
        place?.querySelector('button') ?? place?.closest('section')?.querySelector('button')
      next?.focus()
      pressed = undefined
    }
  )
  const hasReadErrors = () => (props.readErrors?.length ?? 0) > 0
  createNoticeToast(() => props.readErrors?.join('\n'), { key: 'harness-status-read-error' })
  createNoticeToast(() => props.actionError, { key: 'harness-status-action-error' })
  const resume = () => harnessResume(status().run, props.inventoryRows)
  const globalDefault = () => props.preferences.find((preference) => isGlobalDefault(preference))
  const defaultLabel = (): string => {
    const preference = globalDefault()
    if (props.defaultSummary) {
      if (props.defaultSummary.workspaceOverrideUnavailable && !props.defaultSummary.name) {
        return 'Not installed on this computer'
      }
      return props.defaultSummary.name ?? 'No default set'
    }
    if (!preference) return 'No default set'
    return 'Discovered harness'
  }

  const rows = (): JSX.Element => (
    <For each={props.preferences}>
      {(preference) => (
        <ListRowControl
          as="li"
          description={INSTALLATION_STATE_LABELS[preferenceState(preference)]}
          trailing={
            <Show when={isGlobalDefault(preference)}>
              <Badge variant="secondary">default</Badge>
            </Show>
          }
        >
          {preference.projectId === undefined ? 'Global' : 'Project'}
        </ListRowControl>
      )}
    </For>
  )

  const showEmptyInventory = () =>
    props.inventoryChecked &&
    (props.inventoryRows?.length ?? 0) === 0 &&
    (props.readErrors?.length ?? 0) === 0

  return (
    <section aria-label="Harness status" class="dev-harness-status">
      <p class="flex flex-wrap items-center gap-2">
        <StatusChip label={status().label} tone={SHARED_STATUS_TONES[status().tone]} />
        <Show when={status().run}>
          {(run) => (
            <Badge variant="outline" title="Harness run generation">
              gen {run().generation}
            </Badge>
          )}
        </Show>
        <Show when={status().run?.terminalId}>
          {(terminalId) => (
            <Badge
              variant="outline"
              title={`Harness process runs in terminal ${terminalId()} (attachTerminal launch)`}
            >
              in terminal
            </Badge>
          )}
        </Show>
      </p>
      <p>
        Default harness: {defaultLabel()}
        <Show when={props.defaultSummary?.source === 'device'}>
          <span class="text-muted-foreground"> (computer default)</span>
        </Show>
        <Show when={props.defaultSummary?.source === 'workspace'}>
          <span class="text-muted-foreground"> (this workspace)</span>
        </Show>
        <Show when={props.defaultSummary?.source === 'fallback'}>
          <span class="text-muted-foreground"> (until you choose a computer default)</span>
        </Show>
      </p>
      <Show when={props.defaultSummary?.source === 'workspace' && props.onUseDeviceDefault}>
        <p class="flex flex-wrap items-center gap-2 text-xs">
          <span class="text-muted-foreground">
            <Show
              when={props.defaultSummary?.workspaceOverrideUnavailable}
              fallback={
                <Show
                  when={props.defaultSummary?.overriddenDeviceName}
                  fallback="This workspace has its own default."
                >
                  {(name) => <>Workspace default overrides this computer ({name()}).</>}
                </Show>
              }
            >
              Workspace default isn't installed on this computer.
            </Show>
          </span>
          <Button
            type="button"
            variant="outline"
            size="sm"
            aria-disabled={busyAttr()}
            onClick={press(() => props.onUseDeviceDefault?.())}
          >
            Use computer default
          </Button>
        </p>
      </Show>
      <p role="status" class={props.defaultSummary?.deviceDefaultMissing ? 'text-xs' : 'sr-only'}>
        <Show when={props.defaultSummary?.deviceDefaultMissing}>
          Computer default isn't installed. Rescan or pick another.
        </Show>
      </p>
      <Show when={status().terminalFallback}>
        <p>
          Showing the terminal transcript.
          <Show when={props.onJumpToTerminal}>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => props.onJumpToTerminal?.()}
            >
              Jump to terminal
            </Button>
          </Show>
        </p>
      </Show>
      <Show when={props.onResume && resume()?.kind === 'available'}>
        <p>
          <Button
            type="button"
            variant="outline"
            size="sm"
            aria-disabled={busyAttr()}
            onClick={press(() => props.onResume?.(status().run!))}
          >
            Resume
          </Button>
        </p>
      </Show>
      <Show when={resume()?.kind === 'unavailable' && resume()}>
        {(unavailable) => <p>{(unavailable() as { reason: string }).reason}</p>}
      </Show>
      <Show
        when={(props.inventoryRows?.length ?? 0) > 0}
        fallback={
          <Show when={props.preferences.length > 0}>
            <ul aria-label="Harness preferences" class="flex flex-col gap-1">
              {rows()}
            </ul>
          </Show>
        }
      >
        <ul aria-label="Installed harnesses" class="flex flex-col gap-1">
          <For each={props.inventoryRows} keyed={(row) => row.installationId}>
            {(row) => (
              <ListRowControl
                as="li"
                description={[
                  row().version ? `v${row().version}` : undefined,
                  row().stale ? `${row().stateLabel} (last scan is stale)` : row().stateLabel,
                  ...row().blockers,
                  row().unsupported,
                ]
                  .filter(Boolean)
                  .join(' · ')}
                trailing={
                  <span class="flex flex-wrap items-center justify-end gap-1">
                    <For each={row().capabilities}>
                      {(capability) => (
                        <Badge variant="outline">{capabilityLabel(capability)}</Badge>
                      )}
                    </For>
                    <Show when={row().isDeviceDefault}>
                      <Badge variant="secondary">Computer default</Badge>
                    </Show>
                    <Show when={row().isWorkspaceDefault}>
                      <Badge variant="secondary">This workspace</Badge>
                    </Show>
                    <Show when={props.onMakeDeviceDefault && row().canMakeDeviceDefault}>
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        aria-disabled={busyAttr()}
                        aria-label={`Make computer default: ${row().name}`}
                        onClick={press(() => props.onMakeDeviceDefault?.(row()))}
                      >
                        Make computer default
                      </Button>
                    </Show>
                    <Show when={props.onUseInWorkspace && row().canUseInWorkspace}>
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        aria-disabled={busyAttr()}
                        aria-label={`Use for this workspace: ${row().name}`}
                        onClick={press(() => props.onUseInWorkspace?.(row()))}
                      >
                        Use for this workspace
                      </Button>
                    </Show>
                    <Show when={props.onSetNativeSettings && row().offersNativeSettings}>
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        aria-disabled={busyAttr()}
                        aria-pressed={row().nativeSettings ? 'true' : 'false'}
                        aria-label={`${row().nativeSettings ? 'Using my Claude settings' : 'Use my Claude settings'}: ${row().name}`}
                        title="Your Claude hooks, MCP servers and permission rules. Off by default."
                        onClick={press(() =>
                          props.onSetNativeSettings?.(row(), !row().nativeSettings)
                        )}
                      >
                        {row().nativeSettings
                          ? 'Using my Claude settings'
                          : 'Use my Claude settings'}
                      </Button>
                    </Show>
                  </span>
                }
              >
                {row().name}
              </ListRowControl>
            )}
          </For>
        </ul>
      </Show>
      <p role="status" class={showEmptyInventory() ? 'text-muted-foreground text-xs' : 'sr-only'}>
        {showEmptyInventory() ? 'No harnesses found. Rescan to look again.' : ''}
      </p>
      <Show when={props.onRescan || (hasReadErrors() && props.onRetry)}>
        <p class="flex flex-wrap items-center gap-2">
          <Show when={props.onRescan}>
            <Button
              type="button"
              variant="outline"
              size="sm"
              aria-disabled={busyAttr()}
              onClick={press(() => props.onRescan?.())}
            >
              Rescan this computer
            </Button>
          </Show>
          <Show when={hasReadErrors() && props.onRetry}>
            <Button
              type="button"
              variant="outline"
              size="sm"
              aria-disabled={busyAttr()}
              onClick={press(() => props.onRetry?.())}
            >
              Try again
            </Button>
          </Show>
          <Show when={props.onRescan}>
            <span class="text-muted-foreground text-xs">Detected on this computer only.</span>
          </Show>
        </p>
      </Show>
    </section>
  )
}
