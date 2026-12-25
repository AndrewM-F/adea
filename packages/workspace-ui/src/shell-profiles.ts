// The shells this computer's runtime offers, for the two Default shell rows (Appearance › Terminal
// and Machines › Execution).
import type { DevRuntimeService } from '@adea-ai/dev-view/platform'
import { listShellProfiles } from '@adea-ai/dev-view/terminal-preferences'
import type { ShellProfile } from '@adea-ai/types/dev-runtime'
import { createEffect, createSignal, type Accessor } from 'solid-js'

/**
 * The runtime's shells, undefined until known. The scope is tracked: a row drawn while the runtime
 * still starts lists the shells once it can.
 */
export function createShellProfiles(
  runtime: Accessor<DevRuntimeService | undefined>
): Accessor<readonly ShellProfile[] | undefined> {
  const [profiles, setProfiles] = createSignal<readonly ShellProfile[] | undefined>()
  createEffect(
    () => ({ service: runtime(), scope: runtime()?.preferenceScope?.() }),
    ({ service, scope }) => {
      if (!service || !scope) {
        setProfiles(undefined)
        return
      }
      let current = true
      void listShellProfiles({ execute: (command) => service.execute(command), scope }).then(
        (listed) => {
          if (current) setProfiles(listed)
        }
      )
      return () => {
        current = false
      }
    }
  )
  return profiles
}
