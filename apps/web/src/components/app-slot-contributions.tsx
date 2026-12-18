// What installed apps add to ADEA's own chrome through slots (component-tree.ts in the App SDK):
// `topbar.end` buttons, which run the app's own command (in its frame for a downloaded app), and
// `files.icon` mappings, which the file lists draw before ADEA's own. Both are data ADEA draws with
// its own components; no app code runs in this page for them.
import { ActionButton } from '@adea-ai/ui/components/composites/action-button'
import { toast } from '@adea-ai/ui/components/ui/toast'
import { fileIconContributions, topbarContributions } from '@adea-ai/app-sdk/registry'
import { setFileIconOverrides } from '@adea-ai/dev-view/file-icons'
import { Dynamic, type JSX } from '@solidjs/web'
import { createEffect, For } from 'solid-js'

/** The top-bar buttons apps add while `activeAppId`'s view is open. */
export function AppTopbarButtons(props: { activeAppId?: string }): JSX.Element {
  return (
    <For each={topbarContributions(props.activeAppId)}>
      {(item) => (
        <ActionButton
          variant="ghost"
          size="icon-sm"
          tooltip={item.label}
          aria-label={item.label}
          data-app-topbar={item.key}
          onClick={() =>
            void Promise.resolve()
              .then(() => item.run())
              .catch(() => toast.error(`${item.app.name} couldn't run ${item.label}.`))
          }
        >
          <Dynamic component={item.app.icon} class="size-4" />
        </ActionButton>
      )}
    </For>
  )
}

/** Keeps the file lists' icon mappings in step with the installed apps. */
export function syncFileIconSlot(): void {
  createEffect(
    () => fileIconContributions(),
    (maps) => setFileIconOverrides(maps)
  )
}
