/*
 * The editor leaf's tabs (dev view). One line of tabs over the open files; each open file keeps
 * its own CodeEditor mounted, hidden while another tab is active, so switching tabs never reloads
 * a file or loses its edits. The preview tab is shown in italics (see `editor-tabs.ts`); a dot
 * marks unsaved edits, and closing such a tab asks once more before it discards them.
 */
import { matchShortcut } from '../shortcuts'
import { ActionButton } from '@adea-ai/ui/components/composites/action-button'
import { Button } from '@adea-ai/ui/components/ui/button'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@adea-ai/ui/components/ui/tabs'
import { X } from '@lucide/solid'
import {
  PANE_FOCUS_TARGET,
  rememberPaneFocus,
} from '@adea-ai/ui/components/layout/split-layout/pane-focus'
import { For, Show, createMemo, createSignal } from 'solid-js'
import { type JSX } from '@solidjs/web'

import { focusReturn } from '../focus-return'
import { SANDBOX_FILE_SAVE_MAX_BYTES } from '@adea-ai/types/sandbox-guest-operations'
import type { DevRuntimeService } from '../platform'
import { FileTypeIcon } from '../file-icons/file-icon'
import { CodeEditor } from './code-editor'
import {
  cycleEditorTab,
  requiresEditorDiscard,
  type EditorTab,
  type EditorTabsState,
} from './editor-tabs'

export { CodeEditor }

export type EditorDeckProps = Readonly<{
  runtime: DevRuntimeService
  /** Reads and saves the files of a Sandbox session in its guest. */
  guestRuntime(sessionId: string): DevRuntimeService
  state: EditorTabsState
  /** The session the open files belong to. */
  sessionId?: string | undefined
  onActivate(key: string): void
  onPin(key: string): void
  /** Removes the tab; the deck has already confirmed discarding unsaved edits. */
  onClose(key: string): void
  onDirtyChange(key: string, dirty: boolean): void
}>

/** A tab key as a Tabs value: the value ends up in element ids, which cannot hold spaces. */
const tabValue = (key: string) => encodeURIComponent(key)

function fileName(relativePath: string): string {
  return relativePath.slice(relativePath.lastIndexOf('/') + 1)
}

/**
 * Hover focus (Settings > Input) sends the keys back to the element a pane last had focus in, else
 * its first focus target. Every open file keeps its editor mounted, hidden while another tab is
 * shown, and a hidden editor cannot take focus: a file just opened from the sidebar would stay
 * out of reach of hover until it was clicked. Before the pane's own `pointermove` handler runs,
 * this points the pane at the shown file's editor, unless focus last sat in the shown file
 * already (its find field, say).
 */
function keepHoverFocusOnShownFile(root: HTMLElement): void {
  let last: Element | undefined
  const onFocusIn = (event: FocusEvent) => {
    if (event.target instanceof Element) last = event.target
  }
  const onPointerMove = () => {
    const pane = root.closest<HTMLElement>('[data-pane-id]')
    if (!pane || pane.contains(pane.ownerDocument.activeElement)) return
    const shown = root.querySelector<HTMLElement>('[role="tabpanel"][data-selected]')
    if (!shown) return
    if (last?.isConnected && shown.contains(last)) return
    // Until its editor loads, the shown file's panel takes the keys if it can be focused.
    const target =
      shown.querySelector<HTMLElement>(PANE_FOCUS_TARGET) ??
      (shown.hasAttribute('tabindex') ? shown : undefined)
    if (target) rememberPaneFocus(pane, target)
  }
  // The listeners go with the element when the deck unmounts.
  root.addEventListener('focusin', onFocusIn)
  root.addEventListener('pointermove', onPointerMove, { capture: true })
}

/**
 * One deck per session: two sessions can hold the same file in a pane with the same id, and the
 * editor of one, with its unsaved text, must not stay on screen as the other's.
 */
export function EditorDeck(props: EditorDeckProps): JSX.Element {
  return (
    <Show when={props.sessionId ?? 'none'} keyed>
      {(_sessionId) => <SessionEditorDeck {...props} />}
    </Show>
  )
}

function SessionEditorDeck(props: EditorDeckProps): JSX.Element {
  // Keys are strings, so <For> keeps each editor mounted while its tab's flags change.
  const keys = createMemo(() => props.state.tabs.map((tab) => tab.key), {
    equals: (left, right) =>
      left.length === right.length && left.every((key, at) => key === right[at]),
  })
  const tabOf = (key: string): EditorTab | undefined =>
    props.state.tabs.find((tab) => tab.key === key)
  // The tab whose close is waiting for "Discard" because it holds unsaved edits.
  const [confirmingClose, setConfirmingClose] = createSignal<string | undefined>()

  const requestClose = (key: string, event: MouseEvent) => {
    const tab = tabOf(key)
    if (requiresEditorDiscard(tab)) {
      if (confirmingClose() !== key) {
        setConfirmingClose(key)
        return
      }
      // "Close anyway" sits where the close button was: the rest of a double click is no answer.
      if (event.detail > 1) return
    }
    // The tab takes its Close button along: the file shown next has the keys, by its tab.
    const returnFocus = focusReturn(() =>
      root?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')
    )
    setConfirmingClose(undefined)
    props.onClose(key)
    returnFocus()
  }
  let root: HTMLElement | undefined

  return (
    <Tabs
      ref={(element: HTMLElement) => {
        root = element
        keepHoverFocusOnShownFile(element)
      }}
      class="h-full overflow-hidden"
      aria-label="Editor"
      value={tabValue(props.state.activeKey ?? '')}
      onChange={(value) => props.onActivate(decodeURIComponent(value))}
      onKeyDown={(event: KeyboardEvent) => {
        // Ctrl+Tab and Ctrl+Shift+Tab step through the open files by default, as in Zed and VS Code.
        const confirming = confirmingClose()
        if (event.key === 'Escape' && confirming !== undefined) {
          const tab = (event.target as Element).closest('.dev-editor-tab')
          const returnFocus = focusReturn(() => tab?.querySelector<HTMLElement>('[data-tab-close]'))
          setConfirmingClose(undefined)
          returnFocus()
        }
        const step = matchShortcut(event, 'dev.editor-tab-next')
          ? 1
          : matchShortcut(event, 'dev.editor-tab-previous')
            ? -1
            : 0
        if (step === 0) return
        const next = cycleEditorTab(props.state, step).activeKey
        if (next === undefined || next === props.state.activeKey) return
        event.preventDefault()
        props.onActivate(next)
      }}
    >
      <TabsList scrollable aria-label="Open files">
        <For each={keys()}>
          {(key) => {
            const tab = () => tabOf(key)
            const relativePath = () => tab()?.file.relativePath ?? ''
            return (
              <div
                class="dev-editor-tab"
                data-preview={tab()?.preview ? '' : undefined}
                data-dirty={tab()?.dirty ? '' : undefined}
                onAuxClick={(event) => {
                  if (event.button !== 1) return
                  event.preventDefault()
                  requestClose(key, event)
                }}
              >
                <TabsTrigger
                  value={tabValue(key)}
                  title={relativePath()}
                  onDblClick={() => props.onPin(key)}
                >
                  <FileTypeIcon path={relativePath()} class="dev-files__icon" />
                  <span class="dev-files__name">{fileName(relativePath())}</span>
                  <Show when={tab()?.dirty}>
                    <span class="sr-only">, unsaved changes</span>
                  </Show>
                </TabsTrigger>
                <Show
                  when={confirmingClose() === key}
                  fallback={
                    <ActionButton
                      type="button"
                      variant="ghost"
                      size="icon-xs"
                      data-tab-close=""
                      tooltip={tab()?.dirty ? 'Unsaved changes. Close' : 'Close'}
                      aria-label={`Close ${relativePath()}`}
                      onClick={(event) => requestClose(key, event)}
                    >
                      <X aria-hidden="true" />
                    </ActionButton>
                  }
                >
                  <Button
                    type="button"
                    variant="destructive"
                    size="2xs"
                    aria-label={`Close ${relativePath()} with unsaved changes`}
                    onClick={(event) => requestClose(key, event)}
                    // Nor is the key still held from the close button.
                    onKeyDown={(event) => event.repeat && event.preventDefault()}
                    onBlur={() => setConfirmingClose(undefined)}
                    ref={(element) => queueMicrotask(() => element.focus())}
                  >
                    Close anyway
                  </Button>
                </Show>
              </div>
            )
          }}
        </For>
      </TabsList>
      <For each={keys()}>
        {(key) => {
          const tab = createMemo(() => tabOf(key))
          // The file a tab shows never changes after it opens: the editor keeps its own copy.
          const file = tab()?.file
          if (!file) return null
          const guest = file.guestSessionId
            ? {
                runtime: props.guestRuntime(file.guestSessionId),
                guestSessionId: file.guestSessionId,
                maxInlineWriteBytes: SANDBOX_FILE_SAVE_MAX_BYTES,
                requireContentIdentity: true,
              }
            : undefined
          return (
            // Every open file stays mounted, so switching tabs keeps its edits and scroll.
            <TabsContent value={tabValue(key)} forceMount class="hidden data-[selected]:block">
              <CodeEditor
                runtime={props.runtime}
                {...guest}
                worktree={{
                  worktreeId: file.worktreeId,
                  generation: file.generation,
                  rootIdentity: file.rootIdentity,
                }}
                relativePath={file.relativePath}
                identity={file.identity}
                sessionId={props.sessionId}
                restoreUnsaved={tab()?.dirty === true}
                onDirtyChange={(dirty) => props.onDirtyChange(key, dirty)}
                reveal={tab()?.reveal}
              />
            </TabsContent>
          )
        }}
      </For>
    </Tabs>
  )
}
