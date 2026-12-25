/*
 * Where do you want to work? (adea#333). This computer is in by default; other machines join
 * from the one machine directory (#331), added with the shared Add machine picker that Settings ›
 * Machines uses (SSH, Direct pair or Adea Connect). Each machine shows its nickname, how it is
 * reached and whether it answers. Only Add machine and its steps are drawn below the list; how the
 * ways differ is behind its info button. This computer can be left out to only control others.
 */
import type { DevRuntimeService } from '@adea-ai/dev-view/platform'
import type { MachineTarget } from '@adea-ai/dev-view/machine-execution'
import { LOCAL_FOLDER_HOST_ID, type FolderHostId } from '@adea-ai/types/machine-host'
import { Checkbox } from '@adea-ai/ui/components/ui/checkbox'
import { LoadingSkeleton } from '@adea-ai/app-ui/components/loading-skeleton'
import { Spinner } from '@adea-ai/ui/components/ui/spinner'
import { StatusChip, type StatusTone } from '@adea-ai/ui/components/ui/status-chip'
import { Text } from '@adea-ai/ui/components/ui/typography'
import { HostKindIcon } from '@adea-ai/workspace-nav/host-mark'
import { For, Loading, Show } from 'solid-js'
import { lazy } from '@adea-ai/app-ui/lib/lazy-surface'
import { type JSX } from '@solidjs/web'

import { toggleSetupMachine } from './model'

const MachinesSettings = lazy(() =>
  import('@adea-ai/dev-view/machines').then((module) => ({ default: module.MachinesSettings }))
)
const InfoHint = lazy(
  () =>
    import('@adea-ai/dev-view/machines').then((module) => ({
      default: module.InfoHint,
    })),
  { quiet: true }
)

/** The three ways in, behind the info button beside Add machine. */
const ADD_HELP =
  'SSH is an optional quick start: nothing to install there. Direct pair and ADEA Connect run ADEA on the other machine, for more access. No account is needed except for ADEA Connect.'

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
  const remoteOnly = () => !props.selected.includes(LOCAL_FOLDER_HOST_ID)
  return (
    <div class="flex flex-col gap-4" data-onboarding-machines>
      <Show
        when={props.targets}
        fallback={<LoadingSkeleton label="Finding your machines" count={2} />}
      >
        {(targets) => (
          <ul class="flex flex-col gap-2" aria-label="Machines">
            <For each={targets()} keyed={(target) => target.id}>
              {(target) => (
                <li
                  class="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-lg border border-border p-3"
                  data-machine-id={target().id}
                >
                  <span class="flex shrink-0 text-muted-foreground">
                    <HostKindIcon kind={target().kind} off={target().off} class="size-4" />
                  </span>
                  <span class="min-w-0 flex-1 basis-48">
                    <Checkbox
                      checked={props.selected.includes(target().id)}
                      onChange={() =>
                        props.onChange(toggleSetupMachine(props.selected, target().id))
                      }
                      label={
                        <span class="block truncate" title={target().title}>
                          {target().title}
                        </span>
                      }
                      description={target().descriptor ?? undefined}
                    />
                  </span>
                  <StatusChip
                    class="ms-auto"
                    tone={REACH[target().reach].tone}
                    label={REACH[target().reach].label}
                    data-machine-reach={target().reach}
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
        when={props.runtime}
        fallback={
          <Text variant="caption" tone="muted">
            Other machines need ADEA Desktop.
          </Text>
        }
      >
        {(runtime) => (
          <div class="flex flex-col gap-3" data-onboarding-add-machine>
            <Loading fallback={<Spinner size="inline" label="Loading machines" />}>
              {/* Only Add machine and its steps: the machines are listed above, to pick from. */}
              <MachinesSettings
                runtime={runtime()}
                hideEntry={() => true}
                frame={(parts) => (
                  <div class="flex flex-col gap-3">
                    <span class="flex items-center gap-1">
                      {parts.action}
                      <InfoHint label="Add machine" help={ADD_HELP} />
                    </span>
                    {parts.rows}
                  </div>
                )}
              />
            </Loading>
          </div>
        )}
      </Show>
    </div>
  )
}
