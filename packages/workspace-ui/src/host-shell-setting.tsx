// Settings › Machines › Execution › Default shell (adea#337): the shell new terminals start on
// This computer, from the shells this computer's runtime advertises. It is the same saved choice
// as Appearance › Terminal's Default shell row (one value, `defaultShellProfileId`); the shell is a
// fact of the host, so the machine's Execution page shows it too.
import type { DevRuntimeService } from '@adea-ai/dev-view/platform'
import {
  listShellProfiles,
  resolveDefaultShellProfileId,
  setDefaultShellProfile,
  toolbarPreferences,
  updateToolbarPreferences,
} from '@adea-ai/dev-view/terminal-preferences'
import type { ShellProfile } from '@adea-ai/types/dev-runtime'
import { MenuSearch } from '@adea-ai/app-ui/components/menu-search'
import { SettingsRow } from '@adea-ai/ui/components/composites/settings'
import { Button } from '@adea-ai/ui/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@adea-ai/ui/components/ui/dropdown-menu'
import { Check, ChevronDown } from '@lucide/solid'
import { createSignal, For, onSettled, Show } from 'solid-js'

const LOGIN_SHELL = ''

export function HostShellSetting(props: { runtime?: DevRuntimeService }) {
  const [profiles, setProfiles] = createSignal<readonly ShellProfile[] | undefined>()
  onSettled(() => {
    const runtime = props.runtime
    const scope = runtime?.preferenceScope?.()
    if (!runtime || !scope) {
      setProfiles([])
      return
    }
    void listShellProfiles({ execute: (command) => runtime.execute(command), scope }).then(
      setProfiles,
      () => setProfiles([])
    )
  })
  const loginShell = () => profiles()?.find((profile) => profile.login)
  const choices = () => [
    {
      value: LOGIN_SHELL,
      label: loginShell() ? `Login shell (${loginShell()!.label})` : 'Login shell',
    },
    ...(profiles() ?? []).map((profile) => ({
      value: profile.id,
      label: profile.integration === false ? `${profile.label} (no blocks)` : profile.label,
    })),
  ]
  const saved = () =>
    resolveDefaultShellProfileId(profiles() ?? [], toolbarPreferences().defaultShellProfileId) ??
    LOGIN_SHELL
  const savedLabel = () => choices().find((choice) => choice.value === saved())?.label ?? ''
  return (
    <Show when={(profiles()?.length ?? 0) > 0}>
      <SettingsRow label="Default shell" description="New terminals on this computer start it.">
        <DropdownMenu placement="bottom-end" gutter={4}>
          <DropdownMenuTrigger
            as={Button}
            type="button"
            variant="outline"
            size="sm"
            aria-label={`Default shell: ${savedLabel()}`}
          >
            {savedLabel()}
            <ChevronDown aria-hidden="true" />
          </DropdownMenuTrigger>
          <DropdownMenuContent hideArrow>
            <MenuSearch items={choices()} text={(choice) => choice.label}>
              {(shown) => (
                <For each={shown()} keyed={(choice) => choice.value}>
                  {(choice) => (
                    <DropdownMenuItem
                      data-shell-profile={choice().value}
                      onSelect={() =>
                        updateToolbarPreferences((current) =>
                          setDefaultShellProfile(
                            current,
                            choice().value === LOGIN_SHELL ? undefined : choice().value
                          )
                        )
                      }
                    >
                      <span class="truncate">{choice().label}</span>
                      <Show when={choice().value === saved()}>
                        <Check class="ms-auto size-4" aria-hidden="true" />
                        <span class="sr-only">(selected)</span>
                      </Show>
                    </DropdownMenuItem>
                  )}
                </For>
              )}
            </MenuSearch>
          </DropdownMenuContent>
        </DropdownMenu>
      </SettingsRow>
    </Show>
  )
}
