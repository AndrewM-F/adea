import {
  SANDBOX_HARNESSES,
  SANDBOX_SOURCES,
  sandboxKitsFor,
  type SandboxSource,
} from '@adea-ai/types/sandbox-preferences'
import { SettingsRow } from '@adea-ai/ui/components/composites/settings'
import { NativeSelect } from '@adea-ai/ui/components/ui/native-select'
import { Switch } from '@adea-ai/ui/components/ui/switch'
import { For, Show } from 'solid-js'

import { HarnessMark } from './harness-mark'

const SOURCE_LABELS: Readonly<Record<SandboxSource, string>> = {
  clone: 'Private clone',
  folder: 'Project folder',
  worktree: 'New worktree',
  forge: 'Clone from remote',
}

const SOURCE_HELP: Readonly<Record<SandboxSource, string>> = {
  clone: 'A copy inside the sandbox. Your folder is read-only to it.',
  folder:
    'The sandbox edits your project folder directly, its Git settings and hooks included. Use it only with agents you trust.',
  worktree:
    'A copy inside the sandbox. Its commits go to a new worktree on this computer when Source control refreshes or the sandbox stops; other changes stay in the sandbox, with a backup in the project.',
  forge: 'Nothing from this computer. The sandbox clones from the remote.',
}

/**
 * Settings › Machines › Execution › This computer: how a new sandbox gets the project's code, and
 * which harnesses every sandbox has (installed once).
 */
export function SandboxSettings(props: {
  source: SandboxSource
  harnesses: readonly string[]
  onSourceChange: (source: SandboxSource) => void
  onHarnessesChange: (harnesses: readonly string[]) => void
}) {
  const left = () => sandboxKitsFor(props.harnesses).left
  const toggle = (id: string, on: boolean) =>
    props.onHarnessesChange(
      on
        ? SANDBOX_HARNESSES.map((harness) => harness.id).filter(
            (entry) => entry === id || props.harnesses.includes(entry)
          )
        : props.harnesses.filter((entry) => entry !== id)
    )
  return (
    <>
      <SettingsRow label="Sandbox code" description={SOURCE_HELP[props.source]}>
        <NativeSelect
          aria-label="Sandbox code"
          size="sm"
          value={props.source}
          options={SANDBOX_SOURCES.map((source) => ({
            value: source,
            label: SOURCE_LABELS[source],
          }))}
          onChange={(event) => props.onSourceChange(event.currentTarget.value as SandboxSource)}
        />
      </SettingsRow>
      <SettingsRow
        // Holds the screen-reader status below, which would otherwise lengthen the Settings dialog.
        class="relative"
        label="Sandbox agents"
        help="Docker's prebuilt agent kits, added to every new sandbox. Sign in once on this computer: sbx secret set openai --oauth for Codex, sbx secret set anthropic for an Anthropic API key, or /login in a sandbox, once for each project, for a Claude subscription."
        orientation="vertical"
      >
        <div class="@container">
          <div
            class="grid grid-cols-1 gap-x-4 gap-y-2 @xs:grid-cols-2 @lg:grid-cols-3"
            data-sandbox-harnesses
          >
            <For each={SANDBOX_HARNESSES}>
              {(harness) => (
                <Switch
                  // Its own id: the row lends one id to every control inside it, so each label would
                  // name and toggle the first switch.
                  inputId={`sandbox-agent-${harness.id}`}
                  checked={props.harnesses.includes(harness.id)}
                  onChange={(checked: boolean) => toggle(harness.id, checked)}
                  label={
                    <span class="inline-flex min-w-0 items-center gap-1.5">
                      <HarnessMark
                        harnessId={harness.id}
                        name={harness.name}
                        class="size-4 shrink-0"
                      />
                      <span class="truncate leading-tight">{harness.name}</span>
                    </span>
                  }
                  data-sandbox-harness={harness.id}
                />
              )}
            </For>
          </div>
        </div>
        <p
          role="status"
          class={left().length > 0 ? 'text-xs text-muted-foreground' : 'sr-only'}
          data-sandbox-harness-left={left().length > 0 ? '' : undefined}
        >
          <Show when={left().length > 0}>
            {left()
              .map((id) => SANDBOX_HARNESSES.find((harness) => harness.id === id)!.name)
              .join(', ')}{' '}
            shares a sign-in with an agent above, so it is left out of sandboxes.
          </Show>
        </p>
      </SettingsRow>
    </>
  )
}
