// Settings › Keyboard shortcuts. Every chord Adea binds, derived from the same registry the
// handlers and the Help Center read, so a chord that is listed is handled. The Agent and Dev view
// chords can be moved: Change listens for the next keys, a clash or an unusable key is refused with
// the reason, and Reset puts a chord (or all of them) back. The app-wide chords belong to the
// framework and the arrow-key groups read as one row, so those are listed without a Change button.
import {
  effectiveShortcuts,
  isRebindable,
  isShortcutChanged,
  resetShortcuts,
  setShortcutChord,
  shortcutConflicts,
  shortcutRows,
  shortcutScopeLabels,
  subscribeShortcuts,
  type ShortcutScope,
} from '@adea-ai/dev-view/shortcuts'
import { SettingsRow, SettingsSection } from '@adea-ai/ui/components/composites/settings'
import { Button } from '@adea-ai/ui/components/ui/button'
import { EmptyDescription } from '@adea-ai/ui/components/ui/empty'
import { Input } from '@adea-ai/ui/components/ui/input'
import { Kbd, KbdGroup, platformModifierKey } from '@adea-ai/ui/components/ui/kbd'
import { createEffect, createMemo, createSignal, For, Index, onCleanup, Show } from 'solid-js'

const scopes: readonly ShortcutScope[] = ['app', 'agent', 'dev']
const MODIFIER_KEYS = new Set(['Shift', 'Control', 'Alt', 'Meta'])

const labelOf = (id: string) => effectiveShortcuts().find((entry) => entry.id === id)?.label ?? id

export function KeyboardShortcutsSettings() {
  const [query, setQuery] = createSignal('')
  // Bumped on every change so the rows and the clash notes read the latest chords.
  const [revision, setRevision] = createSignal(0)
  onCleanup(subscribeShortcuts(() => setRevision((count) => count + 1)))
  const [listening, setListening] = createSignal<string | undefined>()
  const [refusal, setRefusal] = createSignal<string | undefined>()

  // While a row listens, the next chord is taken here in the capture phase so it neither triggers
  // the action nor reaches the page.
  createEffect(() => {
    const id = listening()
    if (id === undefined) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (MODIFIER_KEYS.has(event.key)) return
      event.preventDefault()
      event.stopPropagation()
      if (event.key === 'Escape') {
        setListening(undefined)
        setRefusal(undefined)
        return
      }
      const result = setShortcutChord(id, {
        mod: event.metaKey || event.ctrlKey,
        shift: event.shiftKey,
        alt: event.altKey,
        key: event.key.toLowerCase(),
      })
      if (result.ok) {
        setListening(undefined)
        setRefusal(undefined)
      } else setRefusal(result.reason)
    }
    window.addEventListener('keydown', onKeyDown, true)
    onCleanup(() => window.removeEventListener('keydown', onKeyDown, true))
  })

  const sections = createMemo(() => {
    revision()
    const needle = query().trim().toLowerCase()
    const entries = effectiveShortcuts()
    return scopes
      .map((scope) => ({
        scope,
        rows: shortcutRows(
          entries.filter((entry) => entry.scope === scope),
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
  const conflicts = createMemo(() => {
    revision()
    return shortcutConflicts()
  })
  const rebindable = (id: string) => {
    revision()
    const entry = effectiveShortcuts().find((candidate) => candidate.id === id)
    return entry !== undefined && isRebindable(entry)
  }
  const anyChanged = () => {
    revision()
    return effectiveShortcuts().some((entry) => isShortcutChanged(entry.id))
  }
  return (
    <>
      <Input
        type="search"
        aria-label="Search shortcuts"
        placeholder="Search shortcuts"
        value={query()}
        onInput={(event) => setQuery(event.currentTarget.value)}
      />
      {/* Index keeps each row's elements as the chords change, so the button you pressed keeps focus. */}
      <Index each={sections()}>
        {(sectionAccessor) => {
          const section = sectionAccessor
          return (
            <SettingsSection
              title={shortcutScopeLabels[section().scope]}
              help={
                section().scope === 'app'
                  ? 'These work everywhere and are set by the app, so they cannot be changed.'
                  : 'Change moves a shortcut to other keys. Press Escape while it listens to cancel.'
              }
              action={
                section().scope === 'dev' && anyChanged() ? (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => {
                      setListening(undefined)
                      setRefusal(undefined)
                      resetShortcuts()
                    }}
                  >
                    Reset all
                  </Button>
                ) : undefined
              }
            >
              <Index each={section().rows}>
                {(rowAccessor) => {
                  const row = rowAccessor
                  return (
                    <SettingsRow
                      label={row().label}
                      description={
                        listening() === row().id
                          ? (refusal() ?? 'Press the new keys, or Escape to cancel.')
                          : conflicts().has(row().id)
                            ? `Also used by ${conflicts().get(row().id)!.map(labelOf).join(', ')}.`
                            : undefined
                      }
                    >
                      <div class="flex items-center gap-2">
                        <KbdGroup aria-label={row().keys.join(' ')} role="img">
                          <For each={row().keys}>{(key) => <Kbd>{key}</Kbd>}</For>
                        </KbdGroup>
                        <Show when={rebindable(row().id)}>
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            aria-label={`Change the shortcut for ${row().label}`}
                            aria-pressed={listening() === row().id}
                            onClick={() => {
                              setRefusal(undefined)
                              setListening(listening() === row().id ? undefined : row().id)
                            }}
                          >
                            {listening() === row().id ? 'Listening…' : 'Change'}
                          </Button>
                          <Show when={revision() >= 0 && isShortcutChanged(row().id)}>
                            <Button
                              type="button"
                              variant="ghost"
                              size="sm"
                              aria-label={`Reset the shortcut for ${row().label}`}
                              onClick={() => {
                                setListening(undefined)
                                resetShortcuts(row().id)
                              }}
                            >
                              Reset
                            </Button>
                          </Show>
                        </Show>
                      </div>
                    </SettingsRow>
                  )
                }}
              </Index>
            </SettingsSection>
          )
        }}
      </Index>
      <Show when={sections().length === 0}>
        <EmptyDescription role="status">No shortcut matches.</EmptyDescription>
      </Show>
    </>
  )
}
