import { SettingsRow, SettingsSection } from '@adea-ai/ui/components/composites/settings'
import { Button } from '@adea-ai/ui/components/ui/button'
import { Input } from '@adea-ai/ui/components/ui/input'
import { NativeSelect } from '@adea-ai/ui/components/ui/native-select'
import { Text } from '@adea-ai/ui/components/ui/typography'
import { createSignal, For, onSettled, Show } from 'solid-js'

import { ExternalAppIcon } from './external-app-icon'
import type { DefaultEditorService, DefaultEditorState } from './platform'

const DEFAULT = ''

const choices = (current: DefaultEditorState) =>
  current.installed.map((editor) => ({ value: editor.id, label: editor.label }))

/**
 * Which editor opens which file type from the Files pane's "Open externally". A type with no entry
 * uses the default editor, or the system's default app when none is chosen. Shown only where the
 * shell found at least one editor.
 */
export function FileOpenersSetting(props: { service: DefaultEditorService }) {
  const [state, setState] = createSignal<DefaultEditorState | undefined>()
  const [busy, setBusy] = createSignal(false)
  const [failed, setFailed] = createSignal(false)
  const [extension, setExtension] = createSignal('')
  const [pending, setPending] = createSignal(DEFAULT)
  onSettled(() => {
    void props.service.get().then(setState, () => setState(undefined))
  })
  const change = async (run: () => Promise<DefaultEditorState>, onError?: () => void) => {
    setBusy(true)
    setFailed(false)
    try {
      setState(await run())
      return true
    } catch {
      setFailed(true)
      onError?.()
      return false
    } finally {
      setBusy(false)
    }
  }
  const add = async () => {
    const type = extension().trim().replace(/^\./, '').toLowerCase()
    if (!type || pending() === DEFAULT) return
    if (await change(() => props.service.setFileOpener(type, pending()))) {
      setExtension('')
      setPending(DEFAULT)
    }
  }
  return (
    <Show when={state()?.installed.length ? state() : undefined}>
      {(current) => (
        <SettingsSection
          title="File openers"
          help="Choose the editor for a file type. “Open externally” in the Files pane uses it; other types use the default editor, or the system's default app."
          action={
            <Show when={failed()}>
              <Text variant="caption" tone="muted" role="status">
                Could not change this.
              </Text>
            </Show>
          }
        >
          <For
            each={Object.entries(current().byExtension).toSorted(([a], [b]) => a.localeCompare(b))}
          >
            {([type, editorId]) => (
              <SettingsRow label={`.${type} files`}>
                <div class="flex items-center gap-2">
                  <ExternalAppIcon
                    app={current().installed.find((editor) => editor.id === editorId)}
                  />
                  <NativeSelect
                    aria-label={`Opener for .${type} files`}
                    value={editorId}
                    disabled={busy()}
                    options={choices(current())}
                    onChange={(event) => {
                      const select = event.currentTarget
                      void change(
                        () => props.service.setFileOpener(type, select.value),
                        () => {
                          select.value = editorId
                        }
                      )
                    }}
                  />
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={busy()}
                    aria-label={`Remove the opener for .${type} files`}
                    onClick={() => void change(() => props.service.setFileOpener(type, null))}
                  >
                    Remove
                  </Button>
                </div>
              </SettingsRow>
            )}
          </For>
          <SettingsRow label="Add a file type">
            <div class="flex items-center gap-2">
              <Input
                class="w-24"
                aria-label="File type"
                placeholder="ts"
                maxlength={16}
                value={extension()}
                disabled={busy()}
                onInput={(event) => setExtension(event.currentTarget.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') void add()
                }}
              />
              <NativeSelect
                aria-label="Editor for the new file type"
                value={pending()}
                disabled={busy()}
                options={[{ value: DEFAULT, label: 'Choose an editor' }, ...choices(current())]}
                onChange={(event) => setPending(event.currentTarget.value)}
              />
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={busy() || extension().trim() === '' || pending() === DEFAULT}
                onClick={() => void add()}
              >
                Add
              </Button>
            </div>
          </SettingsRow>
        </SettingsSection>
      )}
    </Show>
  )
}
