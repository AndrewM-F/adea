/*
 * Where do you want to work? (adea#333). This computer is in by default; other machines join
 * from the one machine directory (#331), added with the shared Add machine picker that Settings ›
 * Machines uses. Each machine shows its nickname, how it is reached and whether it answers. No
 * account is needed (SSH and nearby machines work without one), and This computer can be left
 * out to only control other machines.
 */
import type { DevRuntimeService } from '@adea-ai/dev-view/platform'
import type { MachineTarget } from '@adea-ai/dev-view/machine-execution'
import { LOCAL_FOLDER_HOST_ID, type FolderHostId } from '@adea-ai/types/machine-host'
import { Button } from '@adea-ai/ui/components/ui/button'
import { Checkbox } from '@adea-ai/ui/components/ui/checkbox'
import { Spinner } from '@adea-ai/ui/components/ui/spinner'
import { StatusChip, type StatusTone } from '@adea-ai/ui/components/ui/status-chip'
import { Text } from '@adea-ai/ui/components/ui/typography'
import { HostKindIcon } from '@adea-ai/workspace-nav/host-mark'
import { Plus } from '@lucide/solid'
import { createSignal, For, lazy, Loading, Show } from 'solid-js'
import { type JSX } from '@solidjs/web'

import { toggleSetupMachine } from './model'

const MachinesSettings = lazy(() =>
  import('@adea-ai/dev-view/machines').then((module) => ({ default: module.MachinesSettings }))
)

const REACH: Readonly<Record<MachineTarget['reach'], { label: string; tone: StatusTone }>> = {
  here: { label: 'Ready', tone: 'success' },
  reachable: { label: 'Connected', tone: 'success' },
  connecting: { label: 'Connecting', tone: 'info' },
  needs_login: { label: 'Needs login', tone: 'warning' },
  unreachable: { label: 'Offline', tone: 'danger' },
  unknown: { label: 'Unknown', tone: 'unknown' },
}

export function MachinesStage(props: {
  targets: readonly MachineTarget[] | undefined
  selected: readonly FolderHostId[]
  runtime?: DevRuntimeService
  onChange: (machines: readonly FolderHostId[]) => void
}): JSX.Element {
  const [adding, setAdding] = createSignal(false)
  const remoteOnly = () => !props.selected.includes(LOCAL_FOLDER_HOST_ID)
  return (
    <div class="flex flex-col gap-4" data-onboarding-machines>
      <Show when={props.targets} fallback={<Spinner size="inline" label="Finding your machines" />}>
        {(targets) => (
          <ul class="flex flex-col gap-2" aria-label="Machines">
            <For each={targets()}>
              {(target) => (
                <li
                  class="flex items-center gap-3 rounded-lg border border-border p-3"
                  data-machine-id={target.id}
                >
                  <span class="flex shrink-0 text-muted-foreground">
                    <HostKindIcon kind={target.kind} off={target.off} class="size-4" />
                  </span>
                  <span class="min-w-0 flex-1">
                    <Checkbox
                      checked={props.selected.includes(target.id)}
                      onChange={() => props.onChange(toggleSetupMachine(props.selected, target.id))}
                      label={target.title}
                      description={target.descriptor ?? undefined}
                    />
                  </span>
                  <StatusChip
                    tone={REACH[target.reach].tone}
                    label={REACH[target.reach].label}
                    data-machine-reach={target.reach}
                  />
                </li>
              )}
            </For>
          </ul>
        )}
      </Show>
      <Show when={remoteOnly()}>
        <Text variant="caption" tone="muted" data-onboarding-remote-only>
          This computer only controls the others.
        </Text>
      </Show>
      <Show
        when={adding()}
        fallback={
          <div class="flex flex-wrap items-center gap-3">
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={!props.runtime}
              onClick={() => setAdding(true)}
            >
              <Plus aria-hidden="true" />
              Add a machine
            </Button>
            <Text variant="caption" tone="muted">
              {props.runtime ? 'No account needed.' : 'Other machines need the desktop app.'}
            </Text>
          </div>
        }
      >
        <div class="flex flex-col gap-3" data-onboarding-add-machine>
          <Loading fallback={<Spinner size="inline" label="Loading machines" />}>
            <MachinesSettings runtime={props.runtime} />
          </Loading>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            class="self-start"
            onClick={() => setAdding(false)}
          >
            Done adding
          </Button>
        </div>
      </Show>
    </div>
  )
}
