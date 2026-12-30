// Settings › Keyboard shortcuts. Every shortcut Adea binds, derived from the same registry the
// handlers and the Help Center read, so a shortcut that is listed is handled. Every shortcut can be
// moved or turned off: Change listens for the next keys, a clash or an unusable key is refused with
// the reason, Turn off frees the keys, and Reset puts a shortcut (or all of them) back. A row that
// stands for a group (the pane-move arrows, Go to tab 1–9) takes the new modifiers and each
// shortcut in it keeps its key. Keys the operating system or the desktop takes first (Omarchy's
// Super chords, GNOME's workspace keys) are named on the row. Changes stay on this device, or
// follow the person to their other computers when Roam is in use (roam/commands/shortcut-sync.ts).
import {
  chordOfEvent,
  effectiveShortcuts,
  isShortcutChanged,
  subscribeShortcuts,
  type ShortcutScope,
} from '@adea-ai/dev-view/shortcuts'
import { shortcutRows } from '@adea-ai/dev-view/shortcuts'
import {
  isShortcutOff,
  resetShortcuts,
  setShortcutChord,
  setShortcutRecording,
  shortcutConflicts,
  shortcutScopeLabels,
  shortcutSystemConflict,
} from '@adea-ai/dev-view/shortcut-settings'
import { SettingsRow, SettingsSection } from '@adea-ai/ui/components/composites/settings'
import { Button } from '@adea-ai/ui/components/ui/button'
import { EmptyDescription } from '@adea-ai/ui/components/ui/empty'
import { Input } from '@adea-ai/ui/components/ui/input'
import { Kbd, KbdGroup, platformModifierKey } from '@adea-ai/ui/components/ui/kbd'
import { createEffect, createMemo, createSignal, For, onCleanup, Show } from 'solid-js'
import { focusAfterChange } from './settings-focus'
import { shortcutsSynced } from './roam/commands/shortcut-sync'

const scopes: readonly ShortcutScope[] = ['app', 'agent', 'dev', 'focus']
const MODIFIER_KEYS = new Set(['Shift', 'Control', 'Alt', 'AltGraph', 'Meta'])

// A row whose id names no single chord stands for a group.
const isGroup = (id: string) => !effectiveShortcuts().some((entry) => entry.id === id)

/** Keys as people type them, so ⇧ is found by its name and Ctrl+K as well as Ctrl K. */
const spelled = (text: string) =>
  text
    .toLowerCase()
    .replaceAll('⇧', 'shift')
    .replaceAll('⌘', 'cmd')
    .replaceAll('⌃', 'ctrl')
    .replaceAll('+', ' ')
/** The Change button of the row a pressed button is in: it stays when Turn off or Reset leaves. */
const changeButton = (pressed: HTMLElement) =>
  pressed
    .closest('[data-slot="settings-row"]')
    ?.querySelector<HTMLElement>('[data-shortcut-change]')

const labelOf = (id: string) => effectiveShortcuts().find((entry) => entry.id === id)?.label ?? id

export function KeyboardShortcutsSettings() {
  const [query, setQuery] = createSignal('')
  // Bumped on every change so the rows and the clash notes read the latest chords.
  const [revision, setRevision] = createSignal(0)
  onCleanup(subscribeShortcuts(() => setRevision((count) => count + 1)))
  const [listening, setListening] = createSignal<string | undefined>()
  const [refusal, setRefusal] = createSignal<string | undefined>()

  let searchInput: HTMLInputElement | undefined
  const stopListening = () => {
    setListening(undefined)
    setRefusal(undefined)
  }
  // Focus moved to another control (a click in the search field): its keys are its own.
  const onFocusIn = (event: FocusEvent) => {
    if (!(event.target instanceof Element && event.target.matches('[data-shortcut-change]')))
      stopListening()
  }
  /** What the listening row asks for, or why it refused the last keys. */
  const prompt = (id: string) =>
    refusal() ??
    (isGroup(id)
      ? 'Press the new modifiers with any key, or Escape to cancel.'
      : 'Press the new keys, or Escape to cancel.')

  // While a row listens, the next chord is taken here in the capture phase so it neither triggers
  // the action nor reaches the page. Tab and Shift+Tab are not taken: they leave the row, as from
  // any other control, and leaving it stops the listening.
  createEffect(listening, (id) => {
    if (id === undefined) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (MODIFIER_KEYS.has(event.key)) return
      if (event.key === 'Tab' && !event.ctrlKey && !event.altKey && !event.metaKey) {
        stopListening()
        return
      }
      event.preventDefault()
      event.stopImmediatePropagation()
      if (event.key === 'Escape') {
        stopListening()
        return
      }
      const result = setShortcutChord(id, chordOfEvent(event))
      if (result.ok) stopListening()
      else setRefusal(result.reason)
    }
    setShortcutRecording(true)
    window.addEventListener('keydown', onKeyDown, true)
    window.addEventListener('focusin', onFocusIn)
    return () => {
      setShortcutRecording(false)
      window.removeEventListener('keydown', onKeyDown, true)
      window.removeEventListener('focusin', onFocusIn)
    }
  })

  const sections = createMemo(() => {
    revision()
    const needle = query().trim().toLowerCase()
    const keys = spelled(query()).trim()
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
            row.keys.join(' ').toLowerCase().includes(needle) ||
            (keys !== '' && spelled(row.keys.join(' ')).includes(keys))
        ),
      }))
      .filter((section) => section.rows.length > 0)
  })
  const conflicts = createMemo(() => {
    revision()
    return shortcutConflicts()
  })
  /** What else uses a row's keys; a group's row names what any of its shortcuts shares keys with. */
  const sharedWith = (row: string) =>
    effectiveShortcuts()
      .filter((entry) => entry.id === row || entry.group?.id === row)
      .flatMap((entry) => conflicts().get(entry.id) ?? [])
  const anyChanged = () => {
    revision()
    return effectiveShortcuts().some((entry) => isShortcutChanged(entry.id))
  }
  return (
    <>
      <Input
        ref={(element: HTMLInputElement) => (searchInput = element)}
        type="search"
        aria-label="Search shortcuts"
        placeholder="Search shortcuts"
        value={query()}
        onInput={(event) => setQuery(event.currentTarget.value)}
      />
      {/* Index keeps each row's elements as the chords change, so the button you pressed keeps focus. */}
      <For keyed={false} each={sections()}>
        {(sectionAccessor) => {
          const section = sectionAccessor
          return (
            <SettingsSection
              title={shortcutScopeLabels[section().scope]}
              help={`${
                shortcutsSynced()
                  ? 'Saved for you on every computer with this system.'
                  : 'Saved on this computer only.'
              } Press Escape to cancel a change.`}
              action={
                section().scope === sections()[0]?.scope && anyChanged() ? (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => {
                      stopListening()
                      resetShortcuts()
                      focusAfterChange(() => searchInput)
                    }}
                  >
                    Reset all
                  </Button>
                ) : undefined
              }
            >
              <For keyed={false} each={section().rows}>
                {(rowAccessor) => {
                  const row = rowAccessor
                  return (
                    <SettingsRow
                      label={row().label}
                      description={
                        listening() === row().id
                          ? prompt(row().id)
                          : sharedWith(row().id).length > 0
                            ? `Also used by ${sharedWith(row().id).map(labelOf).join(', ')}.`
                            : (revision() >= 0 && shortcutSystemConflict(row().id)) || undefined
                      }
                    >
                      <div class="flex flex-wrap items-center justify-end gap-2">
                        <Show
                          when={row().keys.length > 0}
                          fallback={<span class="text-sm text-muted-foreground">Off</span>}
                        >
                          <KbdGroup aria-label={row().keys.join(' ')} role="img">
                            <For each={row().keys}>{(key) => <Kbd>{key}</Kbd>}</For>
                          </KbdGroup>
                        </Show>
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          data-shortcut-change=""
                          aria-label={`Change the shortcut for ${row().label}`}
                          aria-pressed={listening() === row().id ? 'true' : 'false'}
                          onClick={() => {
                            setRefusal(undefined)
                            setListening(listening() === row().id ? undefined : row().id)
                          }}
                        >
                          {listening() === row().id ? 'Press keys' : 'Change'}
                        </Button>
                        <Show when={revision() >= 0 && !isShortcutOff(row().id)}>
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            aria-label={`Turn off the shortcut for ${row().label}`}
                            onClick={(event) => {
                              const next = changeButton(event.currentTarget)
                              stopListening()
                              setShortcutChord(row().id, null)
                              focusAfterChange(() => next)
                            }}
                          >
                            Turn off
                          </Button>
                        </Show>
                        <Show when={revision() >= 0 && isShortcutChanged(row().id)}>
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            aria-label={`Reset the shortcut for ${row().label}`}
                            onClick={(event) => {
                              const next = changeButton(event.currentTarget)
                              stopListening()
                              resetShortcuts(row().id)
                              focusAfterChange(() => next)
                            }}
                          >
                            Reset
                          </Button>
                        </Show>
                      </div>
                    </SettingsRow>
                  )
                }}
              </For>
            </SettingsSection>
          )
        }}
      </For>
      <div class="visually-hidden" role="status">
        {listening() === undefined ? '' : prompt(listening()!)}
      </div>
      <Show when={sections().length === 0}>
        <EmptyDescription role="status">No shortcut matches.</EmptyDescription>
      </Show>
    </>
  )
}
