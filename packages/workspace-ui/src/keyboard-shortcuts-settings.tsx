// Settings › Keyboard shortcuts. A read-only list of every chord Adea binds, derived from the
// same registry the handlers and the Help Center read, so a chord that is listed is handled.
import {
  shortcutConflicts,
  shortcutRegistry,
  shortcutRows,
  shortcutScopeLabels,
  type ShortcutScope,
} from '@adea-ai/dev-view/shortcuts'
import { SettingsRow, SettingsSection } from '@adea-ai/ui/components/composites/settings'
import { EmptyDescription } from '@adea-ai/ui/components/ui/empty'
import { Input } from '@adea-ai/ui/components/ui/input'
import { Kbd, KbdGroup, platformModifierKey } from '@adea-ai/ui/components/ui/kbd'
import { createMemo, createSignal, For, Show } from 'solid-js'

const scopes: readonly ShortcutScope[] = ['app', 'agent', 'dev']

const labelOf = (id: string) => shortcutRegistry.find((entry) => entry.id === id)?.label ?? id

export function KeyboardShortcutsSettings() {
  const [query, setQuery] = createSignal('')
  const conflicts = shortcutConflicts()
  const sections = createMemo(() => {
    const needle = query().trim().toLowerCase()
    return scopes
      .map((scope) => ({
        scope,
        rows: shortcutRows(
          shortcutRegistry.filter((entry) => entry.scope === scope),
          platformModifierKey()
        ).filter(
          (row) =>
            needle === '' ||
            row.label.toLowerCase().includes(needle) ||
            row.keys.join(' ').toLowerCase().includes(needle)
        ),
      }))
      .filter((section) => section.rows.length > 0)
  })
  return (
    <>
      <Input
        type="search"
        aria-label="Search shortcuts"
        placeholder="Search shortcuts"
        value={query()}
        onInput={(event) => setQuery(event.currentTarget.value)}
      />
      <For each={sections()}>
        {(section) => (
          <SettingsSection title={shortcutScopeLabels[section.scope]}>
            <For each={section.rows}>
              {(row) => (
                <SettingsRow
                  label={row.label}
                  description={
                    conflicts.has(row.id)
                      ? `Also used by ${conflicts.get(row.id)!.map(labelOf).join(', ')}.`
                      : undefined
                  }
                >
                  <KbdGroup aria-label={row.keys.join(' ')} role="img">
                    <For each={row.keys}>{(key) => <Kbd>{key}</Kbd>}</For>
                  </KbdGroup>
                </SettingsRow>
              )}
            </For>
          </SettingsSection>
        )}
      </For>
      <Show when={sections().length === 0}>
        <EmptyDescription role="status">No shortcut matches.</EmptyDescription>
      </Show>
    </>
  )
}
