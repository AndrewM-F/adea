/*
 * Which agents do you use? (adea#334). Each machine in the setup is scanned by the per-machine
 * harness controller (#332): its installed harnesses, one-click installs from the same catalog,
 * and its sandboxes listed apart (a host install does not reach a guest). A harness offered on
 * several machines installs on all of them at once, each through its own machine's installer, so
 * one machine's failure never holds back another. Agents are optional: a plain shell works.
 *
 * Workspace model-provider keys and model policy stay under the workspace's Providers; this is
 * only what is installed on each machine.
 */
import type { MachineHarnessesController } from '@adea-ai/dev-view/machines'
import type { MachineTarget } from '@adea-ai/dev-view/machine-execution'
import { preferredHarnesses } from '@adea-ai/dev-view/harness-install'
import type { FolderHostId } from '@adea-ai/types/machine-host'
import { ChoiceGroup } from '@adea-ai/app-ui/components/choice-group'
import { Button } from '@adea-ai/ui/components/ui/button'
import { LoadingSkeleton } from '@adea-ai/app-ui/components/loading-skeleton'
import { StatusChip, type StatusTone } from '@adea-ai/ui/components/ui/status-chip'
import { createEffect, createSignal, For, Loading, onSettled, Show } from 'solid-js'
import { lazy } from '@adea-ai/app-ui/lib/lazy-surface'
import { type JSX } from '@solidjs/web'

import { StageActions } from './stage-actions'

const MachineHarnessesPanel = lazy(() =>
  import('@adea-ai/dev-view/machines').then((module) => ({ default: module.MachineHarnessesPanel }))
)

/** One machine's agents in a word: how many are installed, or why it cannot say. */
export function agentStatus(
  controller: MachineHarnessesController,
  machineId: FolderHostId
): { label: string; tone: StatusTone } {
  const view = controller.viewFor(machineId)
  if (view.target?.kind === 'unavailable') return { label: 'Not reachable', tone: 'danger' }
  const host = view.inventory?.machineId === machineId ? view.inventory.host : undefined
  if (!host) return { label: 'Checking', tone: 'pending' }
  if (!host.scanned) return { label: view.scanning ? 'Scanning' : 'Not scanned', tone: 'pending' }
  // Installs found on disk but never run are being checked: a neutral wait, never a fault.
  if (view.scanning && host.entries.some((entry) => entry.unchecked))
    return { label: 'Checking', tone: 'pending' }
  const installed = host.entries.filter((entry) => entry.state !== 'available').length
  return installed === 0
    ? { label: 'None yet', tone: 'neutral' }
    : { label: `${installed} installed`, tone: 'success' }
}

/**
 * Whether onboarding runs a machine's check when it shows: never scanned, or an install there was
 * only found on disk (startup discovery does not run CLIs), which would otherwise wait on Rescan.
 */
export function needsCheck(
  controller: MachineHarnessesController,
  machineId: FolderHostId
): boolean {
  const view = controller.viewFor(machineId)
  if (view.target?.kind !== 'ready' || !view.inventory) return false
  if (view.inventory.machineId !== machineId) return false
  const host = view.inventory.host
  // Rescan runs installs, so only where the person may change that machine.
  return (
    !host.scanned ||
    (view.target.access === 'full' && host.entries.some((entry) => entry.unchecked === true))
  )
}

/** Preferred harnesses that one click would install on more than one machine. */
export function bulkInstallable(
  controller: MachineHarnessesController,
  machineIds: readonly FolderHostId[]
): readonly Readonly<{ harnessId: string; name: string; machines: readonly FolderHostId[] }>[] {
  return preferredHarnesses().flatMap((harness) => {
    const machines = machineIds.filter((machineId) => {
      const view = controller.viewFor(machineId)
      if (view.target?.kind !== 'ready' || view.target.access !== 'full') return false
      const entry = view.inventory?.host.entries.find((item) => item.harnessId === harness.id)
      return entry?.state === 'available' && entry.install === 'one_click'
    })
    return machines.length > 1
      ? [{ harnessId: harness.id, name: harness.displayName, machines }]
      : []
  })
}

export function AgentsStage(props: {
  targets: readonly MachineTarget[]
  controller: MachineHarnessesController
  openLink?: (url: string) => void
  onDone: () => void
  onSkip: () => void
  onBack: () => void
}): JSX.Element {
  const [shown, setShown] = createSignal<FolderHostId>(props.targets[0]!.id)
  const ids = () => props.targets.map((target) => target.id)
  onSettled(() => {
    // Every machine reads its inventory; one never scanned, or with installs found on disk but
    // never run, is scanned once (a recheck, not an install), so no row waits on a Rescan press.
    for (const id of ids())
      void props.controller.load(id).then(() => {
        if (needsCheck(props.controller, id)) void props.controller.rescan(id)
      })
  })
  let bulkButtons: HTMLDivElement | undefined
  let continueButton: HTMLButtonElement | undefined
  let bulkPressed = false
  const installOnAll = (harnessId: string, machines: readonly FolderHostId[]) => {
    bulkPressed = bulkButtons?.contains(document.activeElement) === true
    for (const machineId of machines) void props.controller.install(harnessId, machineId)
  }
  // An install that lands takes its button away: focus goes to the next one, or on to Continue.
  createEffect(
    () =>
      bulkInstallable(props.controller, ids())
        .map((entry) => entry.harnessId)
        .join(' '),
    () => {
      const active = document.activeElement
      if (!bulkPressed || (active && active !== document.body)) return
      bulkPressed = false
      const next = bulkButtons?.isConnected ? bulkButtons.querySelector('button') : undefined
      ;(next ?? continueButton)?.focus()
    },
    { defer: true }
  )
  return (
    <div class="flex flex-col gap-4" data-onboarding-agents>
      <ul class="flex flex-col gap-1" aria-label="Agents on each machine">
        <For each={props.targets}>
          {(target) => (
            <li class="flex items-center gap-2" data-agents-machine={target.id}>
              <span class="min-w-0 flex-1 truncate text-sm font-medium">{target.title}</span>
              <StatusChip
                tone={agentStatus(props.controller, target.id).tone}
                label={agentStatus(props.controller, target.id).label}
              />
            </li>
          )}
        </For>
      </ul>
      <Show when={bulkInstallable(props.controller, ids()).length > 0}>
        <div
          ref={(element) => (bulkButtons = element)}
          class="flex flex-wrap gap-2"
          data-onboarding-bulk-agents
        >
          <For each={bulkInstallable(props.controller, ids())} keyed={(entry) => entry.harnessId}>
            {(entry) => (
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => installOnAll(entry().harnessId, entry().machines)}
              >
                Install {entry().name} on all
              </Button>
            )}
          </For>
        </div>
      </Show>
      <Show when={props.targets.length > 1}>
        <ChoiceGroup
          aria-label="Machine"
          size="xs"
          value={shown()}
          options={props.targets.map((target) => ({ value: target.id, label: target.title }))}
          onChange={(id) => setShown(() => id)}
        />
      </Show>
      <Loading fallback={<LoadingSkeleton label="Loading agents" />}>
        <MachineHarnessesPanel
          machineId={shown()}
          controller={props.controller}
          {...(props.openLink ? { openLink: props.openLink } : {})}
        />
      </Loading>
      <StageActions
        onBack={props.onBack}
        onSkip={props.onSkip}
        primary="Continue"
        note="A plain shell works without one."
        primaryRef={(element) => (continueButton = element)}
        onPrimary={props.onDone}
      />
    </div>
  )
}
