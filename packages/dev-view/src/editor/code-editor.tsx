/*
 * Central editor leaf (#399): a framework-thin CodeMirror surface reached
 * through a dynamic import (the lazy boundary), windowed reads through the
 * gate, EOL/BOM/final-newline-preserving saves with compare-and-swap
 * identity, and deterministic save-conflict handling — Reload (discard local
 * edits) or explicit Overwrite, never a silent clobber.
 */
import type { FileEntry, FileIdentity } from '@adea-ai/types/dev-runtime'
import { cn } from '@adea-ai/app-ui/lib/utils'
import { RefreshCw, Save } from 'lucide-solid'
import { For, Show, createEffect, onCleanup, onMount, createSignal, type JSX } from 'solid-js'

import { createAutosave, type AutosaveController } from './editor-autosave'
import {
  AUTOSAVE_DELAY_MS,
  editorPreferences,
  subscribeEditorPreferences,
} from './editor-preferences'
import { executeOperation, type WorktreeContext } from '../files/worktree-context'
import type { DevRuntimeService } from '../platform'
import {
  classifySaveReply,
  conflictBannerCopy,
  CONFLICT_RESOLUTIONS,
  editorCasAfterOverwritePin,
  editorCasAfterReload,
  editorCasAfterSave,
  initialEditorCas,
  type EditorCasState,
} from './save-conflict'
import {
  documentFromRead,
  documentToBytes,
  editingReadiness,
  readResultFromBytes,
  sha256Hex,
  type EditorDocument,
} from './editor-document'
import '../files/files-pane.css'
import { Button } from '@adea-ai/ui/components/ui/button'
import { ActionButton } from '@adea-ai/ui/components/composites/action-button'
import { FileTypeIcon } from '../file-icons/file-icon'
import { ToggleGroup, ToggleGroupItem } from '@adea-ai/ui/components/ui/toggle-group'
import {
  isMediaPreview,
  previewKindFor,
  previewMimeType,
  type TextPreviewKind,
} from './file-preview'
import { FilePreview } from './file-preview-view'
import { joinDocument, type DocumentMembership, type DocumentPeer } from './editor-sync'
import { baseTextFromHunks, type GutterHunk } from './git-gutter'

export type CodeEditorProps = Readonly<{
  runtime: DevRuntimeService
  worktree: WorktreeContext
  relativePath: string
  /** The identity the file had when it was opened (the first CAS pin). */
  identity: FileIdentity
  /** Shows a close button; the tabbed editor closes from its tab instead. */
  onClose?(): void
  /** Reports unsaved edits, so the tab can mark them and pin itself. */
  onDirtyChange?(dirty: boolean): void
  /** Moves the cursor here once the file is ready; a new `serial` moves it again. */
  reveal?: Readonly<{ line: number; column: number; serial: number }> | undefined
}>

type MirrorHandle = {
  getText(): string
  applyRemoteChanges(changes: import('@codemirror/state').ChangeSet): void
  setGitBase(text: string | undefined): void
  setEditable(editable: boolean): void
  setLineWrapping(wrapping: boolean): void
  setLineNumbers(shown: boolean): void
  setHighlightActiveLine(highlighted: boolean): void
  revealLine(line: number, column: number): void
  destroy(): void
}

type FileReadReply = {
  entry: FileEntry
  offset: string
  bytes: Uint8Array
  eof: boolean
  eol: 'lf' | 'crlf' | 'mixed' | 'none'
  encoding: 'utf8' | 'binary'
}

// Inline control-path content is capped at 256 KiB (the control payload
// limit); larger files open and save through the file-bytes-v1 bulk stream
// when the host exposes a stream transport, and stay bounded read-only
// previews otherwise (#399 residue).
const CONTROL_INLINE_MAX = 256 * 1024
const FILE_STREAM_MAX = 64 * 1024 * 1024

/** The host stream transport, when this runtime can attach minted grants. */
function streamTransportOf(runtime: DevRuntimeService) {
  return runtime.streams?.() ?? undefined
}

export function CodeEditor(props: CodeEditorProps): JSX.Element {
  const [mirror, setMirror] = createSignal<MirrorHandle | undefined>()
  const [document, setDocument] = createSignal<EditorDocument | undefined>()
  // The compare-and-swap chain (#677): the identity the next save pins and
  // whether a conflict against an external writer is being surfaced — one
  // model state, transitioned only through the save-conflict records.
  const [cas, setCas] = createSignal<EditorCasState>(initialEditorCas(props.identity))
  const [dirty, setDirty] = createSignal(false)
  const [readOnlyReason, setReadOnlyReason] = createSignal<string | undefined>()
  const [notice, setNotice] = createSignal<string | undefined>()
  const [status, setStatus] = createSignal<'loading' | 'ready' | 'failed'>('loading')
  const [previewText, setPreviewText] = createSignal<string | undefined>()
  // Images and PDFs show as themselves; Markdown, tables and SVG open on their preview and switch
  // to the editable source (T3 Code's file viewer).
  const previewKind = previewKindFor(props.relativePath)
  const textPreview = (): TextPreviewKind | undefined =>
    previewKind && !isMediaPreview(previewKind) ? previewKind : undefined
  const [mediaUrl, setMediaUrl] = createSignal<string | undefined>()
  const [view, setView] = createSignal<'preview' | 'source'>('preview')
  // Bumped on every edit, so an open preview re-reads the text it shows.
  const [textVersion, setTextVersion] = createSignal(0)
  const showingPreview = () => textPreview() !== undefined && view() === 'preview'
  const previewSource = () => {
    void textVersion()
    return mirror()?.getText() ?? document()?.text ?? ''
  }

  // The same file open in another pane is the same document (editor-sync.ts).
  const documentKey = `${props.worktree.worktreeId}\u0000${props.relativePath}`
  let membership: DocumentMembership<FileIdentity> | undefined
  const peer: DocumentPeer<FileIdentity> = {
    text: () => mirror()?.getText(),
    applyChanges: (changes) => mirror()?.applyRemoteChanges(changes),
    baselineChanged: (baseline) => {
      if (baseline.kind === 'reloaded') {
        void reload({ broadcast: false })
        return
      }
      setCas((current) => editorCasAfterSave(current, { kind: 'saved' }, baseline.identity))
      setDirty(mirror()?.getText() !== baseline.text)
    },
  }

  // Autosave follows the Settings choice live; it never writes a file with nothing to save, one in
  // a conflict (that needs the person's choice), or one that is read-only.
  const autosave: AutosaveController = createAutosave({
    mode: editorPreferences().autosave,
    delayMs: AUTOSAVE_DELAY_MS,
    canSave: () => dirty() && !cas().conflict && !readOnlyReason() && mirror() !== undefined,
    save: () => save(),
  })

  onMount(() => {
    void load()
    const stopPreferences = subscribeEditorPreferences(() => {
      const preferences = editorPreferences()
      mirror()?.setLineWrapping(preferences.wordWrap)
      mirror()?.setLineNumbers(preferences.lineNumbers)
      mirror()?.setHighlightActiveLine(preferences.highlightActiveLine)
      autosave.setMode(preferences.autosave)
    })
    onCleanup(stopPreferences)
  })

  onCleanup(() => {
    autosave.dispose()
    membership?.leave()
    mirror()?.destroy()
    revokeMedia()
  })

  function revokeMedia(): void {
    const url = mediaUrl()
    if (url) URL.revokeObjectURL(url)
    setMediaUrl(undefined)
  }

  createEffect(() => props.onDirtyChange?.(dirty()))

  // A search hit opens at its line; opening the same hit again moves there again.
  let revealedSerial: number | undefined
  createEffect(() => {
    const handle = mirror()
    const reveal = props.reveal
    if (!handle || !reveal || reveal.serial === revealedSerial) return
    revealedSerial = reveal.serial
    // A line only means something in the source.
    setView('source')
    handle.revealLine(reveal.line, reveal.column)
  })

  async function readWindow(): Promise<FileReadReply> {
    return executeOperation<FileReadReply>(
      props.runtime,
      scopeOf(),
      'dev.files.read',
      {
        worktreeId: props.worktree.worktreeId,
        path: {
          worktreeId: props.worktree.worktreeId,
          rootIdentity: props.worktree.rootIdentity,
          relativePath: props.relativePath,
        },
      },
      {
        kind: 'workspace_root',
        id: props.worktree.worktreeId,
        generation: props.worktree.generation,
      }
    )
  }

  function scopeOf() {
    const scope = props.runtime.preferenceScope?.()
    if (!scope) throw { error: { code: 'unauthenticated', message: 'runtime scope missing' } }
    return scope
  }

  /** `fromPeer`: start from the text another pane already holds for this file. */
  async function load(fromPeer = true): Promise<void> {
    try {
      setStatus('loading')
      const streamSized = Number(props.identity.size) > CONTROL_INLINE_MAX
      const read =
        streamSized && Number(props.identity.size) <= FILE_STREAM_MAX
          ? await streamOpen()
          : await readWindow()
      // (Re)loading pins the disk identity and clears any conflict — the
      // Reload resolution's model transition; local edits are dropped here.
      setCas(editorCasAfterReload(read.entry.identity))
      if (isMediaPreview(previewKind)) {
        revokeMedia()
        if (!read.eof) {
          setReadOnlyReason('too large to preview here')
          setStatus('ready')
          return
        }
        const bytes = new Uint8Array(read.bytes.byteLength)
        bytes.set(read.bytes)
        setMediaUrl(
          URL.createObjectURL(new Blob([bytes], { type: previewMimeType(props.relativePath) }))
        )
        setReadOnlyReason(undefined)
        setStatus('ready')
        return
      }
      const readiness = editingReadiness(read)
      if (!readiness.editable) {
        setReadOnlyReason(readiness.reason)
        setPreviewText(new TextDecoder('utf-8', { fatal: false }).decode(read.bytes))
        setStatus('ready')
        return
      }
      const parsed = documentFromRead(read)
      setDocument(parsed)
      setReadOnlyReason(undefined)
      const { createMirror } = await import('./editor-mirror')
      setStatus('ready')
      const container = surfaceElement
      if (!container) return
      container.innerHTML = ''
      membership?.leave()
      membership = joinDocument(documentKey, peer)
      const sharedText = fromPeer ? membership.existing()?.text() : undefined
      const shared = membership
      const handle = createMirror({
        parent: container,
        initialText: sharedText ?? parsed.text,
        editable: true,
        onDocChanged: (edited, local) => {
          setDirty(edited)
          setTextVersion((version) => version + 1)
          // Only the pane typed in saves on its own; the other follows its save.
          if (local) autosave.edited()
        },
        onLocalChanges: (changes) => shared.changed(changes),
        onSave: () => void save(),
        lineWrapping: editorPreferences().wordWrap,
        lineNumbers: editorPreferences().lineNumbers,
        highlightActiveLine: editorPreferences().highlightActiveLine,
        onBlur: () => autosave.blurred(),
        restoreKey: documentKey,
        filename: props.relativePath,
      })
      setMirror(handle)
      if (sharedText !== undefined && sharedText !== parsed.text) setDirty(true)
      void loadGitBase(handle, parsed.text)
    } catch (reply) {
      setNotice(describeError(reply))
      setStatus('failed')
    }
  }

  /**
   * The change gutter's base: the file's index text, rebuilt from its unstaged hunks over the text
   * just read. Outside a repository, or when the diff fails, the gutter stays empty.
   */
  async function loadGitBase(handle: MirrorHandle, diskText: string): Promise<void> {
    const scope = props.runtime.preferenceScope?.()
    if (!scope) return
    try {
      const page = await executeOperation<{ items: readonly GutterHunk[] }>(
        props.runtime,
        scope,
        'dev.git.diff',
        {
          worktreeId: props.worktree.worktreeId,
          mode: 'worktree',
          path: {
            worktreeId: props.worktree.worktreeId,
            rootIdentity: props.worktree.rootIdentity,
            relativePath: props.relativePath,
          },
          limit: 2000,
        },
        { kind: 'worktree', id: props.worktree.worktreeId, generation: props.worktree.generation }
      )
      if (mirror() !== handle) return
      handle.setGitBase(baseTextFromHunks(diskText, page.items))
    } catch {
      // No repository, or no git access: no gutter.
    }
  }

  /** Bulk open: mint a file-bytes-v1 read grant, pump the bytes through the
   *  lazy stream model, and feed them through the same document pipeline. */
  async function streamOpen(): Promise<FileReadReply> {
    const scope = props.runtime.preferenceScope?.()
    if (!scope) throw { error: { code: 'unauthenticated', message: 'runtime scope missing' } }
    const transport = streamTransportOf(props.runtime)
    if (!transport)
      throw {
        error: { code: 'capability_unavailable', retryable: false, message: 'no stream transport' },
      }
    const grant = await executeOperation<import('@adea-ai/types/dev-runtime').DevStreamGrant>(
      props.runtime,
      scope,
      'dev.files.readStream',
      {
        worktreeId: props.worktree.worktreeId,
        path: {
          worktreeId: props.worktree.worktreeId,
          rootIdentity: props.worktree.rootIdentity,
          relativePath: props.relativePath,
        },
        expectedIdentity: cas().pinnedIdentity,
        direction: 'read',
      },
      {
        kind: 'workspace_root',
        id: props.worktree.worktreeId,
        generation: props.worktree.generation,
      }
    )
    const { readFileViaStream } = await import('../files/file-stream')
    const bytes = await readFileViaStream(transport, grant)
    const entry: FileEntry = {
      path: {
        worktreeId: props.worktree.worktreeId,
        rootIdentity: props.worktree.rootIdentity,
        relativePath: props.relativePath,
      },
      identity: props.identity,
      kind: 'file',
      size: String(bytes.byteLength),
      observedAt: new Date().toISOString(),
    }
    return readResultFromBytes(bytes, { entry })
  }

  async function save(): Promise<void> {
    const currentDocument = document()
    const handle = mirror()
    const scope = props.runtime.preferenceScope?.()
    if (!currentDocument || !handle || !scope) return
    const text = handle.getText()
    const content = documentToBytes(currentDocument, text, 'preserve')
    try {
      let savedIdentity: FileIdentity | undefined
      if (content.byteLength > CONTROL_INLINE_MAX && streamTransportOf(props.runtime)) {
        savedIdentity = await streamSave(content)
      } else {
        savedIdentity = await controlSave(content)
      }
      setCas((current) => editorCasAfterSave(current, { kind: 'saved' }, savedIdentity))
      // Typing during the write leaves the file edited: only a still-matching text is clean.
      setDirty(mirror()?.getText() !== text)
      setNotice(undefined)
      membership?.baseline({ kind: 'saved', text, identity: savedIdentity })
    } catch (reply) {
      const decision = classifySaveReply(reply)
      setCas((current) => editorCasAfterSave(current, decision))
      if (decision.kind === 'error') {
        setNotice(`${decision.code}: ${decision.message}`)
      }
    }
  }

  async function controlSave(content: Uint8Array): Promise<FileIdentity> {
    const scope = props.runtime.preferenceScope?.()
    if (!scope) throw { error: { code: 'unauthenticated', message: 'runtime scope missing' } }
    const written = await executeOperation<{ entry: { identity: FileIdentity } }>(
      props.runtime,
      scope,
      'dev.files.write',
      {
        worktreeId: props.worktree.worktreeId,
        path: {
          worktreeId: props.worktree.worktreeId,
          rootIdentity: props.worktree.rootIdentity,
          relativePath: props.relativePath,
        },
        expectedIdentity: cas().pinnedIdentity,
        content,
        eolPolicy: 'preserve',
      },
      {
        kind: 'workspace_root',
        id: props.worktree.worktreeId,
        generation: props.worktree.generation,
      }
    )
    return written.entry.identity
  }

  /** Bulk save: the grant pins the identity and declares length + digest;
   *  the provider's atomic rename replaces the file only after a byte-exact,
   *  digest-exact transfer. Returns the live identity for the next CAS. */
  async function streamSave(content: Uint8Array): Promise<FileIdentity> {
    const scope = props.runtime.preferenceScope?.()
    if (!scope) throw { error: { code: 'unauthenticated', message: 'runtime scope missing' } }
    const transport = streamTransportOf(props.runtime)
    if (!transport)
      throw {
        error: { code: 'capability_unavailable', retryable: false, message: 'no stream transport' },
      }
    const grant = await executeOperation<import('@adea-ai/types/dev-runtime').DevStreamGrant>(
      props.runtime,
      scope,
      'dev.files.writeStream',
      {
        worktreeId: props.worktree.worktreeId,
        path: {
          worktreeId: props.worktree.worktreeId,
          rootIdentity: props.worktree.rootIdentity,
          relativePath: props.relativePath,
        },
        expectedIdentity: cas().pinnedIdentity,
        byteLength: String(content.byteLength),
        contentSha256: await sha256Hex(content),
        eolPolicy: 'preserve',
        direction: 'write',
      },
      {
        kind: 'workspace_root',
        id: props.worktree.worktreeId,
        generation: props.worktree.generation,
      }
    )
    const { writeFileViaStream } = await import('../files/file-stream')
    await writeFileViaStream(transport, grant, content)
    const live = await executeOperation<{ identity: FileIdentity }>(
      props.runtime,
      scope,
      'dev.files.stat',
      {
        worktreeId: props.worktree.worktreeId,
        path: {
          worktreeId: props.worktree.worktreeId,
          rootIdentity: props.worktree.rootIdentity,
          relativePath: props.relativePath,
        },
      },
      {
        kind: 'workspace_root',
        id: props.worktree.worktreeId,
        generation: props.worktree.generation,
      }
    )
    return live.identity
  }

  /** The explicit overwrite resolution: observe the live identity, pin it,
   *  then retry the save as a fresh compare-and-swap. */
  async function overwrite(): Promise<void> {
    const scope = props.runtime.preferenceScope?.()
    if (!scope) return
    try {
      const stat = await executeOperation<{ identity: FileIdentity }>(
        props.runtime,
        scope,
        'dev.files.stat',
        {
          worktreeId: props.worktree.worktreeId,
          path: {
            worktreeId: props.worktree.worktreeId,
            rootIdentity: props.worktree.rootIdentity,
            relativePath: props.relativePath,
          },
        },
        {
          kind: 'workspace_root',
          id: props.worktree.worktreeId,
          generation: props.worktree.generation,
        }
      )
      setCas(editorCasAfterOverwritePin(stat.identity))
      await save()
    } catch (reply) {
      setNotice(describeError(reply))
    }
  }

  /** Drops local edits and reads the file again, in every pane that shows it. */
  async function reload(options: Readonly<{ broadcast?: boolean }> = {}): Promise<void> {
    mirror()?.destroy()
    setMirror(undefined)
    setDirty(false)
    setNotice(undefined)
    await load(false)
    const handle = mirror()
    if (options.broadcast !== false && handle)
      membership?.baseline({
        kind: 'reloaded',
        text: handle.getText(),
        identity: cas().pinnedIdentity,
      })
  }

  let surfaceElement: HTMLDivElement | undefined

  return (
    <section class="dev-editor" aria-label={`Editor: ${props.relativePath}`}>
      <div class="dev-editor__banner">
        <FileTypeIcon path={props.relativePath} class="dev-files__icon" />
        <span class="dev-files__name">{props.relativePath}</span>
        <Show when={dirty() && !props.onDirtyChange}>
          <span class="dev-files__badge">edited</span>
        </Show>
        <Show when={readOnlyReason()}>
          <span class="dev-terminal-muted">read-only — {readOnlyReason()}</span>
        </Show>
        <Show when={textPreview()}>
          <ToggleGroup
            size="sm"
            aria-label="View"
            value={view()}
            onChange={(value: string | null) => value && setView(value as 'preview' | 'source')}
          >
            <ToggleGroupItem value="preview">Preview</ToggleGroupItem>
            <ToggleGroupItem value="source">Source</ToggleGroupItem>
          </ToggleGroup>
        </Show>
        <Show when={!isMediaPreview(previewKind)}>
          <ActionButton
            type="button"
            variant="outline"
            size="icon-sm"
            tooltip="Save file"
            aria-label="Save file"
            disabled={!dirty() || !!readOnlyReason()}
            onClick={() => void save()}
          >
            <Save aria-hidden="true" />
          </ActionButton>
        </Show>
        <ActionButton
          type="button"
          variant="outline"
          size="icon-sm"
          tooltip="Reload file"
          aria-label="Reload file"
          onClick={() => void reload()}
        >
          <RefreshCw aria-hidden="true" />
        </ActionButton>
        <Show when={props.onClose}>
          {(close) => (
            <ActionButton
              type="button"
              variant="outline"
              size="icon-sm"
              tooltip="Close editor"
              aria-label="Close editor"
              onClick={() => close()()}
            >
              ✕
            </ActionButton>
          )}
        </Show>
      </div>
      <Show when={cas().conflict}>
        <div class="dev-editor__banner dev-editor__banner--conflict" role="alert">
          <span>{conflictBannerCopy()}</span>
          <For each={CONFLICT_RESOLUTIONS}>
            {(resolution) => (
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => {
                  if (resolution.action === 'reload') void reload()
                  else void overwrite()
                }}
              >
                {resolution.label}
              </Button>
            )}
          </For>
        </div>
      </Show>
      <Show when={notice()}>
        {(shown) => (
          <p class="dev-terminal-muted dev-editor__banner" role="status">
            {shown()}
          </p>
        )}
      </Show>
      <Show when={status() !== 'ready' || !!readOnlyReason()}>
        <Show
          when={!readOnlyReason()}
          fallback={
            <div class="dev-sc__diff" aria-label="Read-only preview">
              {previewText()}
            </div>
          }
        >
          <p class="dev-empty-state">
            {status() === 'loading' ? 'Loading file…' : 'The file could not be opened.'}
          </p>
        </Show>
      </Show>
      <Show when={mediaUrl() ?? (showingPreview() && mirror() ? true : undefined)}>
        <FilePreview
          kind={previewKind!}
          relativePath={props.relativePath}
          url={mediaUrl()}
          text={previewSource()}
        />
      </Show>
      <div
        class={cn('dev-editor__surface', {
          'dev-editor__surface--hidden': !mirror() || showingPreview(),
        })}
        ref={(element) => (surfaceElement = element)}
      />
    </section>
  )
}

function describeError(reply: unknown): string {
  const error = reply as { error?: { code?: string; message?: string } }
  return `${error?.error?.code ?? 'error'}: ${error?.error?.message ?? 'operation failed'}`
}
