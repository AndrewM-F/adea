// Settings › Workspaces › Machines: which of the person's machines this workspace uses. Machines
// are added and set up under Settings › Machines; here a workspace only turns one off, which takes
// it out of this workspace's sidebar and Add folder choices and changes nothing on the machine.
// This computer is always on. Lazy: loaded only when the section opens.
import {
  listMachines,
  machineTargets,
  type MachineTarget,
} from '@adea-ai/dev-view/machine-execution'
import type { DevRuntimeService } from '@adea-ai/dev-view/platform'
import { workspaceMachines } from '@adea-ai/dev-view/workspace-machines'
import { LOCAL_FOLDER_HOST_ID } from '@adea-ai/types/machine-host'
import { SettingsRow, SettingsSection } from '@adea-ai/ui/components/composites/settings'
import { Button } from '@adea-ai/ui/components/ui/button'
import { LoadingSkeleton } from '@adea-ai/app-ui/components/loading-skeleton'
import { Switch } from '@adea-ai/ui/components/ui/switch'
import { HostKindIcon } from '@adea-ai/workspace-nav/host-mark'
import { createEffect, createSignal, For, onCleanup, Show } from 'solid-js'

const ready = (runtime: DevRuntimeService | undefined) =>
  runtime?.state().status === 'ready' && runtime.preferenceScope?.() !== undefined

/** Every id a machine goes by, so a machine reached two ways is one choice. */
const ids = (target: MachineTarget) => [target.id, ...target.aliases]

export function WorkspaceMachinesPane(props: {
  runtime?: DevRuntimeService
  workspaceId: string
  /** Opens Settings › Machines › Your machines. */
  onOpenMachines?: () => void
}) {
  const [targets, setTargets] = createSignal<readonly MachineTarget[]>()
  let disposed = false
  onCleanup(() => {
    disposed = true
  })
  // Read again when the runtime becomes ready: Settings can open while it is still connecting.
  createEffect(
    () => (ready(props.runtime) ? props.runtime : undefined),
    (runtime) => {
      const platform = typeof navigator !== 'undefined' ? { localPlatform: navigator.platform } : {}
      if (!runtime) {
        setTargets(machineTargets(platform))
        return
      }
      void listMachines(runtime)
        .catch(() => ({ ssh: [], direct: [], peers: [] }))
        .then((found) => {
          if (!disposed) setTargets(machineTargets({ ...found, ...platform }))
        })
    }
  )
  return (
    <SettingsSection
      title="Machines in this workspace"
      help="Turn a machine off to keep it out of this workspace."
      action={
        <Show when={props.onOpenMachines}>
          {(open) => (
            <Button type="button" variant="outline" size="sm" onClick={() => open()()}>
              Manage machines
            </Button>
          )}
        </Show>
      }
    >
      <Show
        when={targets()}
        fallback={
          <div class="p-4">
            <LoadingSkeleton label="Reading machines" count={2} />
          </div>
        }
      >
        {(listed) => (
          <For each={listed()} keyed={(target) => target.id}>
            {(target) => (
              <SettingsRow
                label={target().title}
                description={
                  target().id === LOCAL_FOLDER_HOST_ID
                    ? 'Always on.'
                    : (target().descriptor ?? undefined)
                }
                data-workspace-machine={target().id}
              >
                <span class="flex items-center gap-3">
                  <span class="flex text-muted-foreground">
                    <HostKindIcon kind={target().kind} off={target().off} class="size-4" />
                  </span>
                  <Switch
                    checked={workspaceMachines.uses(props.workspaceId, ids(target()))}
                    disabled={target().id === LOCAL_FOLDER_HOST_ID}
                    onChange={(checked: boolean) =>
                      workspaceMachines.set(props.workspaceId, ids(target()), checked)
                    }
                    aria-label={`Use ${target().title} in this workspace`}
                    children={false}
                  />
                </span>
              </SettingsRow>
            )}
          </For>
        )}
      </Show>
    </SettingsSection>
  )
}
