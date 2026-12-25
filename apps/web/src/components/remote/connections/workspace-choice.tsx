import { Show } from 'solid-js'
import { NativeSelect } from '@adea-ai/ui/components/ui/native-select'

import type { RemoteWorkspace } from '../../../lib/remote-connections'

/** Which workspace a page is about. With one workspace there is nothing to choose. */
export function WorkspaceChoice(props: {
  workspaces: readonly RemoteWorkspace[]
  value: string
  onChange: (workspaceId: string) => void
}) {
  return (
    <Show when={props.workspaces.length > 1}>
      <div class="mb-4 flex flex-col md:items-start">
        <NativeSelect
          aria-label="Workspace"
          class="w-full md:w-auto"
          options={props.workspaces.map(({ id, name }) => ({ value: id, label: name }))}
          value={props.value}
          onChange={(event) => props.onChange(event.currentTarget.value)}
        />
      </div>
    </Show>
  )
}
