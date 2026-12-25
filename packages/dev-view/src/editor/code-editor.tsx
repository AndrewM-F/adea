/*
 * Central editor leaf (#399): a framework-thin CodeMirror surface reached
 * through a dynamic import (the lazy boundary), windowed reads through the
 * gate, EOL/BOM/final-newline-preserving saves with compare-and-swap
 * identity, and deterministic save-conflict handling — Reload (discard local
 * edits) or explicit Overwrite, never a silent clobber.
 */
import type { DevStreamGrant, FileEntry, FileIdentity } from '@adea-ai/types/dev-runtime'
import { cn } from '@adea-ai/app-ui/lib/utils'
import { RefreshCw, Save } from '@lucide/solid'
import {
  For,
  Show,
  createEffect,
  createSignal,
  createUniqueId,
  flush,
  onCleanup,
  onSettled,
  untrack,
} from 'solid-js'
import { createNoticeToast } from '@adea-ai/app-ui/lib/notify'
import { type JSX } from '@solidjs/web'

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
import { LoadingSkeleton } from '@adea-ai/app-ui/components/loading-skeleton'

export type CodeEditorProps = Readonly<{
  runtime: DevRuntimeService
  worktree: WorktreeContext
  relativePath: string
  /** The identity the file had when it was opened (the first CAS pin). */
  identity: FileIdentity
  /** A bounded control-only host can save at most this many text bytes. */
  maxInlineWriteBytes?: number
  /** Forces the bounded preview surface even for a small text file. */
  previewOnlyReason?: string | undefined
  /** Saving on this provider requires the identity of a complete file read. */
  requireContentIdentity?: boolean
  /** The paired machine that owns this file. */
  machineLabel?: string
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
  const [cas, setCas] = createSignal<EditorCasState>(
    untrack(() => initialEditorCas(props.identity))
  )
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
  const documentScope = props.runtime.preferenceScope?.()
  const documentKey =
    `${documentScope?.accountId ?? ''}\u0000${documentScope?.workspaceId ?? ''}\u0000` +
    `${documentScope?.runtimeNodeId ?? ''}\u0000${props.worktree.worktreeId}\u0000${props.relativePath}`
  let membership: DocumentMembership<FileIdentity> | undefined
  const peer: DocumentPeer<FileIdentity> = {
    text: () => mirror()?.getText(),
    identity: () => cas().pinnedIdentity,
    applyChanges: (changes) => mirror()?.applyRemoteChanges(changes),
    baselineChanged: (baseline) => {
      if (baseline.kind === 'reloaded') {
        void reload({ broadcast: false })
        return
      }
      setCas((current) => editorCasAfterSave(current, { kind: 'saved' }, baseline.identity))
      setDirty(mirror()?.getText() !== baseline.text)
      // Another pane saved this file and recorded its own evidence.
      savedText = baseline.text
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

  // A load is superseded by a newer one (Reload) or by closing the editor; a
  // superseded load must not mount a CodeMirror view nothing would destroy.
  let loads = 0
  let disposed = false

  onSettled(() => {
    void load(props.identity)
    const stopPreferences = subscribeEditorPreferences(() => {
      const preferences = editorPreferences()
      mirror()?.setLineWrapping(preferences.wordWrap)
      mirror()?.setLineNumbers(preferences.lineNumbers)
      mirror()?.setHighlightActiveLine(preferences.highlightActiveLine)
      autosave.setMode(preferences.autosave)
    })
    return stopPreferences
  })

  onCleanup(() => {
    disposed = true
    autosave.dispose()
    membership?.leave()
    mirror()?.destroy()
    revokeMedia()
  })

  function revokeMedia(): void {
    const url = mediaUrl()
    if (url) URL.revokeObjectURL(url)
  }

  createEffect(
    () => ({ notify: props.onDirtyChange, isDirty: dirty() }),
    ({ notify, isDirty }) => {
      notify?.(isDirty)
    }
  )

  // A search hit opens at its line; opening the same hit again moves there again.
  let revealedSerial: number | undefined
  createEffect(
    () => ({ handle: mirror(), reveal: props.reveal }),
    ({ handle, reveal }) => {
      if (!handle || !reveal || reveal.serial === revealedSerial) return
      revealedSerial = reveal.serial
      // A line only means something in the source.
      setView('source')
      handle.revealLine(reveal.line, reveal.column)
    }
  )

  function scopeOf() {
    const scope = props.runtime.preferenceScope?.()
    if (!scope) throw { error: { code: 'unauthenticated', message: 'runtime scope missing' } }
    return scope
  }

  function transportOf() {
    const transport = streamTransportOf(props.runtime)
    if (!transport)
      throw {
        error: { code: 'capability_unavailable', retryable: false, message: 'no stream transport' },
      }
    return transport
  }

  /** The operation on this file: its worktree path and the worktree resource. */
  function onFile<T>(
    operation: Parameters<typeof executeOperation>[2],
    body: Record<string, unknown> = {}
  ): Promise<T> {
    return executeOperation<T>(
      props.runtime,
      scopeOf(),
      operation,
      {
        worktreeId: props.worktree.worktreeId,
        path: {
          worktreeId: props.worktree.worktreeId,
          rootIdentity: props.worktree.rootIdentity,
          relativePath: props.relativePath,
        },
        ...body,
      },
      {
        kind: 'workspace_root',
        id: props.worktree.worktreeId,
        generation: props.worktree.generation,
      }
    )
  }

  /** The file's identity on disk now. */
  async function liveIdentity(): Promise<FileIdentity> {
    return (await onFile<{ identity: FileIdentity }>('dev.files.stat')).identity
  }

  /** Opens the file as `identity` describes it: its size picks the read path. */
  async function load(identity: FileIdentity, fromPeer = true): Promise<void> {
    const ticket = (loads += 1)
    const current = () => !disposed && ticket === loads
    try {
      setStatus('loading')
      const size = Number(identity.size)
      const read =
        size > CONTROL_INLINE_MAX &&
        size <= FILE_STREAM_MAX &&
        props.maxInlineWriteBytes === undefined &&
        props.previewOnlyReason === undefined
          ? await streamOpen(identity)
          : await onFile<FileReadReply>('dev.files.read')
      if (!current()) return
      // (Re)loading pins the disk identity and clears any conflict — the
      // Reload resolution's model transition; local edits are dropped here.
      setCas(editorCasAfterReload(read.entry.identity))
      if (isMediaPreview(previewKind)) {
        revokeMedia()
        setMediaUrl(undefined)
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
      const tooLargeToSave =
        props.maxInlineWriteBytes !== undefined && read.bytes.byteLength > props.maxInlineWriteBytes
      const previewReason =
        props.previewOnlyReason ??
        (tooLargeToSave
          ? 'file exceeds this machine’s save limit'
          : props.requireContentIdentity && !read.entry.identity.contentSha256
            ? 'this host cannot save Sandbox files'
            : undefined)
      if (!readiness.editable || previewReason) {
        setReadOnlyReason(readiness.editable ? previewReason : readiness.reason)
        setPreviewText(new TextDecoder('utf-8', { fatal: false }).decode(read.bytes))
        setStatus('ready')
        return
      }
      const parsed = documentFromRead(read)
      setDocument(parsed)
      savedText = parsed.text
      setReadOnlyReason(undefined)
      const { createMirror } = await import('./editor-mirror')
      if (!current()) return
      setStatus('ready')
      const container = surfaceElement
      if (!container) return
      container.innerHTML = ''
      membership?.leave()
      membership = joinDocument(documentKey, peer)
      const other = fromPeer ? membership.existing() : undefined
      const sharedText = other?.text()
      // The other pane's text belongs to the disk copy that pane saw, not to the one just read:
      // pinning the newer one would let a save silently replace an outside change.
      const sharedIdentity = other?.identity?.()
      if (sharedIdentity) setCas(editorCasAfterReload(sharedIdentity))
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
        label: props.relativePath,
        describedBy: keysHintId,
      })
      setMirror(handle)
      if (sharedText !== undefined && sharedText !== parsed.text) setDirty(true)
      void loadGitBase(handle, parsed.text)
    } catch (reply) {
      if (!current()) return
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

  /** Bulk open: mint a file-bytes-v1 read grant pinned to `identity`, pump the
   *  bytes through the lazy stream model, and feed them through the same
   *  document pipeline. The read is refused if the file is no longer `identity`. */
  async function streamOpen(identity: FileIdentity): Promise<FileReadReply> {
    const transport = transportOf()
    const grant = await onFile<DevStreamGrant>('dev.files.readStream', {
      expectedIdentity: identity,
      direction: 'read',
    })
    const { readFileViaStream } = await import('../files/file-stream')
    const bytes = await readFileViaStream(transport, grant)
    const entry: FileEntry = {
      path: {
        worktreeId: props.worktree.worktreeId,
        rootIdentity: props.worktree.rootIdentity,
        relativePath: props.relativePath,
      },
      identity,
      kind: 'file',
      size: String(bytes.byteLength),
      observedAt: new Date().toISOString(),
    }
    return readResultFromBytes(bytes, { entry })
  }

  /** The text last loaded or saved: what a save's added lines are measured against. */
  let savedText: string | undefined

  /** Line attribution (#405): a save from this editor is evidence of the lines it added. */
  function recordSave(before: string | undefined, after: string): void {
    const scope = props.runtime.preferenceScope?.()
    if (!scope || before === after) return
    void import('../source-control/attribution-model')
      .then((model) => {
        let storage: Storage | undefined
        try {
          storage = window.localStorage
        } catch {
          storage = undefined
        }
        return model.recordEditorSave({
          storage,
          key: model.humanLedgerKey(scope, props.worktree.worktreeId),
          path: props.relativePath,
          before,
          after,
          now: new Date(),
        })
      })
      .catch(() => undefined)
  }

  let lastSave: Promise<void> | undefined

  /** One save at a time: a second one beside it would be refused for the first one's own write. */
  function save(): Promise<void> {
    const next = lastSave
      ? lastSave.then(() => (disposed || !dirty() || cas().conflict ? undefined : writeNow()))
      : writeNow()
    const running = next.finally(() => {
      if (lastSave === running) lastSave = undefined
    })
    lastSave = running
    return running
  }

  async function writeNow(): Promise<void> {
    const currentDocument = document()
    const handle = mirror()
    const scope = props.runtime.preferenceScope?.()
    if (!currentDocument || !handle || !scope) return
    const text = handle.getText()
    const content = documentToBytes(currentDocument, text, 'preserve')
    if (props.maxInlineWriteBytes !== undefined && content.byteLength > props.maxInlineWriteBytes) {
      setNotice(`This machine can save files up to ${props.maxInlineWriteBytes / 1024} KiB.`)
      return
    }
    try {
      let savedIdentity: FileIdentity | undefined
      if (content.byteLength > CONTROL_INLINE_MAX && streamTransportOf(props.runtime)) {
        savedIdentity = await streamSave(content)
      } else {
        savedIdentity = await controlSave(content)
      }
      setCas((current) => editorCasAfterSave(current, { kind: 'saved' }, savedIdentity))
      recordSave(savedText, text)
      savedText = text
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
    const written = await onFile<{ entry: { identity: FileIdentity } }>('dev.files.write', {
      expectedIdentity: cas().pinnedIdentity,
      content,
      eolPolicy: 'preserve',
    })
    return written.entry.identity
  }

  /** Bulk save: the grant pins the identity and declares length + digest;
   *  the provider's atomic rename replaces the file only after a byte-exact,
   *  digest-exact transfer. Returns the live identity for the next CAS. */
  async function streamSave(content: Uint8Array): Promise<FileIdentity> {
    const transport = transportOf()
    const grant = await onFile<DevStreamGrant>('dev.files.writeStream', {
      expectedIdentity: cas().pinnedIdentity,
      byteLength: String(content.byteLength),
      contentSha256: await sha256Hex(content),
      eolPolicy: 'preserve',
      direction: 'write',
    })
    const { writeFileViaStream } = await import('../files/file-stream')
    await writeFileViaStream(transport, grant, content)
    return liveIdentity()
  }

  /** The explicit overwrite resolution: observe the live identity, pin it,
   *  then retry the save as a fresh compare-and-swap. */
  async function overwrite(): Promise<void> {
    if (!props.runtime.preferenceScope?.()) return
    try {
      const identity = props.requireContentIdentity
        ? (await onFile<FileReadReply>('dev.files.read')).entry.identity
        : await liveIdentity()
      setCas(editorCasAfterOverwritePin(identity))
      // The save below pins what `cas()` reads, which is the refused identity until a flush.
      flush()
      await save()
    } catch (reply) {
      setNotice(describeError(reply))
    }
  }

  /** Drops local edits and reads the file again, in every pane that shows it. */
  async function reload(options: Readonly<{ broadcast?: boolean }> = {}): Promise<void> {
    const followsPeer = options.broadcast === false
    const dropEdits = () => {
      mirror()?.destroy()
      setMirror(undefined)
      setDirty(false)
      setNotice(undefined)
    }
    if (followsPeer) dropEdits()
    let identity: FileIdentity
    try {
      identity = await liveIdentity()
    } catch (reply) {
      // The file cannot be read now, so the edits stay.
      setNotice(describeError(reply))
      return
    }
    if (disposed) return
    if (!followsPeer) dropEdits()
    // Another pane still holds the edits being dropped here, so only a pane that follows one starts
    // from its text.
    await load(identity, followsPeer)
    const handle = mirror()
    if (options.broadcast !== false && handle)
      membership?.baseline({
        kind: 'reloaded',
        text: handle.getText(),
        identity: cas().pinnedIdentity,
      })
  }

  const keysHintId = createUniqueId()
  let surfaceElement: HTMLDivElement | undefined
  createNoticeToast(() => (cas().conflict ? conflictBannerCopy() : undefined), {
    key: `editor-conflict-${props.relativePath}`,
    tone: 'warning',
    persistent: true,
  })
  createNoticeToast(notice, { key: `editor-notice-${props.relativePath}` })

  return (
    <section class="dev-editor" aria-label={`Editor: ${props.relativePath}`}>
      <div class="dev-editor__banner">
        <FileTypeIcon path={props.relativePath} class="dev-files__icon" />
        <span class="dev-files__name" title={props.relativePath}>
          {props.relativePath}
        </span>
        <Show when={props.machineLabel}>
          {(label) => <span class="dev-terminal-muted">on {label()}</span>}
        </Show>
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
        <Show
          when={
            !isMediaPreview(previewKind) &&
            !props.previewOnlyReason &&
            !(props.requireContentIdentity && readOnlyReason())
          }
        >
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
        {/* A save conflict is a toast; its two ways out sit here, beside Save and Reload. */}
        <Show when={cas().conflict}>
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
      <Show when={status() !== 'ready' || !!readOnlyReason()}>
        <Show
          when={!readOnlyReason()}
          fallback={
            <div class="dev-sc__diff" aria-label="Read-only preview">
              {previewText()}
            </div>
          }
        >
          <Show
            when={status() !== 'loading'}
            fallback={<LoadingSkeleton label="Loading file" shape="lines" count={8} class="m-4" />}
          >
            <p class="dev-empty-state">The file could not be opened.</p>
          </Show>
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
      {/* Tab indents, so the way out has to be said (CodeMirror's own Escape, then Tab). */}
      <p id={keysHintId} class="sr-only">
        Tab indents. Press Escape, then Tab, to leave the editor.
      </p>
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
