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
import { createCurrentSignal } from '../current-signal'
import { createDebouncedRefresh } from '../polling'
import { executeOperation, fileErrorText, type WorktreeContext } from '../files/worktree-context'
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
import {
  dropEditorDraft,
  editorDraft,
  editorDraftKey,
  keepEditorDraft,
  storeSoon,
  trackOpenEditor,
} from './editor-drafts'
import {
  editorDocumentKey,
  joinDocument,
  savesSettled,
  saveInTurn,
  type DocumentHold,
  type DocumentMembership,
} from './editor-sync'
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
  /** The Sandbox session whose guest holds the file, not the worktree on this computer. */
  guestSessionId?: string
  /** The paired machine that owns this file. */
  machineLabel?: string
  /** Shows a close button; the tabbed editor closes from its tab instead. */
  onClose?(): void
  /** The open file has another name on the machine that owns it: show it under that name. */
  onMoved?(relativePath: string, identity: FileIdentity): void
  /** Reports unsaved edits, so the tab can mark them and pin itself. */
  onDirtyChange?(dirty: boolean): void
  /** The session the tab belongs to: text not saved yet is kept for it while it is off screen. */
  sessionId?: string | undefined
  /** The tab holds unsaved edits: show the text kept when its session left the screen. */
  restoreUnsaved?: boolean
  /** Moves the cursor here once the file is ready; a new `serial` moves it again. */
  reveal?: Readonly<{ line: number; column: number; serial: number }> | undefined
}>

type MirrorHandle = {
  getText(): string
  applyRemoteChanges(changes: import('@codemirror/state').ChangeSet): void
  setText(text: string): void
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
// A save carries its bytes as base64 inside the 256 KiB command, so it holds about 190 KiB of file;
// the rest goes through the write stream.
const CONTROL_SAVE_MAX = 180 * 1024
const FILE_STREAM_MAX = 64 * 1024 * 1024
/** Pins "no file here", as the host reports a path with nothing at it. */
const ABSENT_IDENTITY: FileIdentity = { mtimeNs: '0', size: '0' }
/** How often an open re-reads a file that keeps changing while it is read. */
const READ_ATTEMPTS = 3
/** A burst of changes on disk (a checkout, an agent's edits) is looked at once. */
const FOLLOW_DISK_DEBOUNCE_MS = 150

/** The host stream transport, when this runtime can attach minted grants. */
function streamTransportOf(runtime: DevRuntimeService) {
  return runtime.streams?.() ?? undefined
}

/** For a refused read: undefined when nothing is at the path. */
function absent(reply: unknown): undefined {
  const code = (reply as { error?: { code?: string } } | undefined)?.error?.code
  if (code !== 'not_found') throw reply
}

export function CodeEditor(props: CodeEditorProps): JSX.Element {
  // What the save, load and reload flows below decide with is read right after it is written.
  const [mirror, setMirror] = createCurrentSignal<MirrorHandle>()
  const [document, setDocument] = createCurrentSignal<EditorDocument>()
  // The compare-and-swap chain (#677): the identity the next save pins and
  // whether a conflict against an external writer is being surfaced — one
  // model state, transitioned only through the save-conflict records.
  const [cas, setCas] = createCurrentSignal<EditorCasState>(
    untrack(() => initialEditorCas(props.identity))
  )
  // The same file open in another pane is the same document (editor-sync.ts).
  const documentKey = editorDocumentKey(props.runtime.preferenceScope?.(), {
    worktreeId: props.worktree.worktreeId,
    relativePath: props.relativePath,
    guestSessionId: props.guestSessionId,
  })
  const draftKey = untrack(() => editorDraftKey(props.sessionId, documentKey))
  /** The text kept when this tab's session left the screen, until an editor shows it. */
  const keptDraft = () => (untrack(() => props.restoreUnsaved) ? editorDraft(draftKey) : undefined)
  const [dirty, setDirty] = createCurrentSignal(keptDraft() !== undefined)
  const [readOnlyReason, setReadOnlyReason] = createCurrentSignal<string>()
  /** The file is gone from the disk; the text shown is all there is of it here. */
  const [deleted, setDeleted] = createCurrentSignal(false)
  const [notice, setNotice] = createSignal<string | undefined>()
  const [status, setStatus] = createCurrentSignal<'loading' | 'ready' | 'failed'>('loading')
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

  /** Everything this editor knows about the file, once it shows it. */
  const held = (): DocumentHold<FileIdentity> | undefined => {
    const text = mirror()?.getText()
    const current = document()
    if (text === undefined || !current) return undefined
    const { pinnedIdentity: identity, conflict } = cas()
    return { text, document: current, savedText, identity, conflict, dirty: dirty() }
  }
  /** Shows `next` in the open editor, in place; what was there is one undo away. */
  const show = (handle: MirrorHandle, next: DocumentHold<FileIdentity>): void => {
    setDocument(next.document)
    setCas({ pinnedIdentity: next.identity, conflict: next.conflict })
    savedText = next.savedText
    handle.setText(next.text)
    setDirty(next.dirty)
    if (savedText !== undefined) void loadGitBase(handle, savedText)
  }
  const membership: DocumentMembership<FileIdentity> = joinDocument(documentKey, {
    held,
    applyChanges: (changes) => mirror()?.applyRemoteChanges(changes),
    shown: (next) => {
      const handle = mirror()
      if (handle) show(handle, next)
    },
    saved: (text, identity) => {
      setCas((current) => editorCasAfterSave(current, { kind: 'saved' }, identity))
      setDirty(mirror()?.getText() !== text)
      // Another pane saved this file and recorded its own evidence.
      savedText = text
      setDeleted(false)
    },
  })
  const stopTracking = trackOpenEditor({ draftKey, held })

  // Autosave follows the Settings choice live; it never writes a file with nothing to save, one in
  // a conflict (that needs the person's choice), or one that is read-only.
  const autosave: AutosaveController = createAutosave({
    mode: editorPreferences().autosave,
    delayMs: AUTOSAVE_DELAY_MS,
    canSave: () =>
      // Writing would bring a deleted file back, which is the person's to decide.
      dirty() && !deleted() && !cas().conflict && !readOnlyReason() && mirror() !== undefined,
    save: () => save(),
  })

  // A load is superseded by a newer one (Reload) or by closing the editor; a
  // superseded load must not mount a CodeMirror view nothing would destroy.
  let loads = 0
  let disposed = false

  const scheduleFollowDisk = createDebouncedRefresh(followDisk, FOLLOW_DISK_DEBOUNCE_MS)

  onSettled(() => {
    void load(props.identity)
    const stopPreferences = subscribeEditorPreferences(() => {
      const preferences = editorPreferences()
      mirror()?.setLineWrapping(preferences.wordWrap)
      mirror()?.setLineNumbers(preferences.lineNumbers)
      mirror()?.setHighlightActiveLine(preferences.highlightActiveLine)
      autosave.setMode(preferences.autosave)
    })
    // An open file follows the disk while it has no unsaved edits; with some, the save finds out.
    const scope = props.runtime.preferenceScope?.()
    const stopEvents =
      scope &&
      props.runtime.events?.()?.on('git.statusInvalidated', scope, (event) => {
        // The files pane's rule, written out: importing it loads the utility panes with the editor.
        if (event.worktreeId !== props.worktree.worktreeId) return
        if (event.reason === 'refreshed' || event.reason === 'stopped') return
        const { directories } = event
        const folder = props.relativePath.slice(0, Math.max(0, props.relativePath.lastIndexOf('/')))
        // A commit in a terminal changes Git's folder only.
        if (Array.isArray(directories) && !directories.some((at) => at === folder || at === '.git'))
          return
        scheduleFollowDisk()
      })
    // A paired machine pushes no events here: it is asked.
    let stopWatch: (() => void) | undefined
    if (scope && props.runtime.peerWorktreeWatch?.() === true)
      void import('./paired-file')
        .then(({ watchPeerWorktree }) => {
          if (disposed) return
          stopWatch = watchPeerWorktree(
            props.runtime,
            scope,
            props.worktree,
            scheduleFollowDisk,
            () => undefined
          )
        })
        .catch(() => undefined)
    return () => {
      stopPreferences()
      stopEvents?.()
      stopWatch?.()
    }
  })

  onCleanup(() => {
    disposed = true
    autosave.dispose()
    membership.leave()
    stopTracking()
    // Another pane that shows the file still has the text. A draft no editor has shown yet stays.
    const mine = held()
    if (mine?.dirty && !membership.existing()) keepEditorDraft(draftKey, mine)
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

  // A file that was kept or jumped to moves the person into its pane before the text is there: the
  // pane itself holds the keys until then, and hands them over.
  createEffect(
    () => mirror() !== undefined && !showingPreview(),
    (shown) => {
      const pane = surfaceElement?.closest('[data-pane-id]')
      if (shown && pane && pane === pane.ownerDocument.activeElement)
        surfaceElement?.querySelector<HTMLElement>('.cm-content')?.focus()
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

  /** Whether a file this large is read through the bulk stream. */
  const streams = ({ size }: FileIdentity) =>
    Number(size) > CONTROL_INLINE_MAX &&
    Number(size) <= FILE_STREAM_MAX &&
    props.maxInlineWriteBytes === undefined &&
    props.previewOnlyReason === undefined

  /** The whole file as it is now. `identity` is what the caller last saw, whose size picks the read
   *  path; a file that changed since is looked at again rather than refused or cut short. */
  async function readFile(identity: FileIdentity): Promise<FileReadReply> {
    let seen = identity
    for (let attempt = 1; ; attempt += 1) {
      if (!streams(seen)) {
        const read = await onFile<FileReadReply>('dev.files.read')
        if (read.eof || attempt === READ_ATTEMPTS || !streamTransportOf(props.runtime)) return read
        if (!streams(read.entry.identity)) return read
        seen = read.entry.identity
      }
      try {
        return await streamOpen(seen)
      } catch (reply) {
        if (attempt === READ_ATTEMPTS || classifySaveReply(reply).kind !== 'conflict') throw reply
        seen = await liveIdentity()
      }
    }
  }

  /**
   * Reads the file and shows it. `purpose`: the first `open` starts from the text another pane shows
   * or the draft kept for this tab, a `reload` drops local edits, and to `follow` the disk is given
   * up as soon as there are edits to lose. Until the read succeeds nothing on screen changes.
   */
  async function load(
    identity: FileIdentity,
    purpose: 'open' | 'reload' | 'follow' = 'open'
  ): Promise<void> {
    const ticket = (loads += 1)
    const current = () => !disposed && ticket === loads
    // A file already shown stays on screen, and stays editable, while it is read again.
    const showsFile = status() === 'ready'
    try {
      if (!showsFile) setStatus('loading')
      // A save still running when the tab left the screen settles what its draft is based on.
      if (keptDraft()) await savesSettled(documentKey)
      const read = await readFile(identity).catch((reply: unknown) => {
        // The text kept for this tab needs no disk to be shown.
        if (!keptDraft()) throw reply
        if (current()) setNotice(fileErrorText(reply))
        return undefined
      })
      if (!current()) return
      if (!read) return await mount(undefined, current)
      if (purpose === 'follow' && (dirty() || cas().conflict)) return
      setDeleted(false)
      if (isMediaPreview(previewKind)) {
        setCas(editorCasAfterReload(read.entry.identity))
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
      if ((!readiness.editable || previewReason) && !(purpose === 'open' && keptDraft())) {
        mirror()?.destroy()
        setMirror(undefined)
        setDirty(false)
        setCas(editorCasAfterReload(read.entry.identity))
        setReadOnlyReason(readiness.editable ? previewReason : readiness.reason)
        setPreviewText(new TextDecoder('utf-8', { fatal: false }).decode(read.bytes))
        setStatus('ready')
        return
      }
      const parsed = documentFromRead(read)
      const disk: DocumentHold<FileIdentity> = {
        text: parsed.text,
        document: parsed,
        savedText: parsed.text,
        identity: read.entry.identity,
        conflict: false,
        dirty: false,
      }
      const open = mirror()
      if (!open) return await mount(disk, current)
      show(open, disk)
      membership.show(disk)
    } catch (reply) {
      if (!current() || purpose === 'follow') return
      setNotice(fileErrorText(reply))
      if (!showsFile) setStatus('failed')
    }
  }

  /**
   * Puts the editor on screen. It starts from the text another pane shows, else the draft kept for
   * this tab, else the disk (undefined when it could not be read). Unsaved text comes with the file
   * it was typed on, so a save still finds an outside change.
   */
  async function mount(
    disk: DocumentHold<FileIdentity> | undefined,
    current: () => boolean
  ): Promise<void> {
    const { createMirror } = await import('./editor-mirror')
    if (!current()) return
    const container = surfaceElement
    const other = membership.existing()
    const kept = keptDraft()
    // A draft the disk already has is saved.
    const draft = kept && kept.text !== disk?.text ? kept : undefined
    const next = draft && !other?.dirty ? draft : (other ?? disk)
    setReadOnlyReason(undefined)
    setStatus(next ? 'ready' : 'failed')
    if (!container || !next) return
    // An empty file has nothing to preview: it was opened to be written.
    if (next.text === '') setView('source')
    container.innerHTML = ''
    const handle = createMirror({
      parent: container,
      initialText: next.text,
      editable: true,
      onDocChanged: (edited, local) => {
        setDirty(edited)
        setTextVersion((version) => version + 1)
        storeSoon()
        // Only the pane typed in saves on its own; the other follows its save.
        if (local) autosave.edited()
      },
      onLocalChanges: (changes) => membership.changed(changes),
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
    show(handle, next)
    if (kept) dropEditorDraft(draftKey)
    if (next === draft) membership.show(next)
    // The other pane saved after this read, or the disk changed since that pane read it.
    else if (next === other && !next.dirty) void followDisk().catch(() => undefined)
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

  const save = (): Promise<void> => saveInTurn(documentKey, saveNow)

  async function saveNow(waited: boolean): Promise<void> {
    // The save before this one wrote the same text, or the editor closed while this one waited.
    if (waited && (disposed || !dirty())) return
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
      if (content.byteLength > CONTROL_SAVE_MAX && streamTransportOf(props.runtime)) {
        savedIdentity = await streamSave(content)
      } else {
        savedIdentity = await controlSave(content)
      }
      setCas((current) => editorCasAfterSave(current, { kind: 'saved' }, savedIdentity))
      recordSave(savedText, text)
      savedText = text
      // Typing during the write leaves the file edited: only a still-matching text is clean.
      setDirty(mirror()?.getText() !== text)
      setDeleted(false)
      setNotice(undefined)
      membership.saved(text, savedIdentity)
      // The tab left the screen during the write: its draft now builds on what was written.
      const draft = disposed ? editorDraft(draftKey) : undefined
      if (draft)
        keepEditorDraft(draftKey, {
          ...draft,
          savedText: text,
          identity: savedIdentity,
          conflict: false,
        })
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
        : await liveIdentity().catch((reply: unknown) => {
            // Deleted since it was opened: the write creates it again.
            const code = (reply as { error?: { code?: string } } | undefined)?.error?.code
            if (code === 'not_found') return ABSENT_IDENTITY
            throw reply
          })
      setCas(editorCasAfterOverwritePin(identity))
      // The save below pins what `cas()` reads, which is the refused identity until a flush.
      flush()
      await save()
    } catch (reply) {
      setNotice(fileErrorText(reply))
    }
  }

  /** Drops local edits and reads the file again, in every pane that shows it. When the file cannot
   *  be read, the edits stay. */
  async function reload(): Promise<void> {
    setNotice(undefined)
    try {
      await savesSettled(documentKey)
      const identity = await liveIdentity()
      if (!disposed) await load(identity, mirror() ? 'reload' : 'open')
    } catch (reply) {
      // The file cannot be read now, so the edits stay.
      setNotice(fileErrorText(reply))
    }
  }

  /** The new path of this file, when it was renamed on disk. */
  async function movedTo(identity: FileIdentity): Promise<string | undefined> {
    const { movedFilePath } = await import('./paired-file')
    const at = (relativePath: string) => ({
      path: {
        worktreeId: props.worktree.worktreeId,
        rootIdentity: props.worktree.rootIdentity,
        relativePath,
      },
    })
    return movedFilePath(
      {
        stat: (path) =>
          onFile<{ identity: FileIdentity }>('dev.files.stat', at(path)).then(
            ({ identity: found }) => found,
            absent
          ),
        list: async (folder) => {
          const entries: FileEntry[] = []
          let cursor: string | undefined
          do {
            const page = await onFile<{ items: readonly FileEntry[]; nextCursor?: string }>(
              'dev.files.list',
              { ...at(folder || '.'), limit: 500, ...(cursor === undefined ? {} : { cursor }) }
            ).catch(absent)
            if (!page) return undefined
            entries.push(...page.items)
            cursor = page.nextCursor
          } while (cursor !== undefined)
          return entries
        },
      },
      props.relativePath,
      identity
    )
  }

  /** Shows a change made on disk by something else, when there are no edits here to lose. A file
   *  that did not change may still have been staged or committed: its change marks are read again. */
  async function followDisk(): Promise<void> {
    await savesSettled(documentKey)
    if (disposed || cas().conflict || status() !== 'ready') return
    const live = await liveIdentity().catch(absent)
    if (disposed) return
    if (!live) {
      const { pinnedIdentity } = cas()
      const moved = props.onMoved && (await movedTo(pinnedIdentity).catch(() => undefined))
      if (disposed) return
      if (moved !== undefined) {
        props.onMoved?.(moved, pinnedIdentity)
        return
      }
      setDeleted(true)
      // Saving puts the file back, as it would write a new one; not over one made there since.
      if (!props.requireContentIdentity) setCas(editorCasAfterOverwritePin(ABSENT_IDENTITY))
      return
    }
    // Back as the person knows it, or made anew: with edits here, the save finds out.
    setDeleted(false)
    const pinned = cas().pinnedIdentity
    const handle = mirror()
    if (live.mtimeNs !== pinned.mtimeNs || live.size !== pinned.size) {
      if (!dirty()) await load(live, 'follow')
    } else if (handle && savedText !== undefined) await loadGitBase(handle, savedText)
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
        <Show when={deleted()}>
          <span class="dev-terminal-muted" role="status">
            {readOnlyReason() ? 'deleted on disk' : 'deleted on disk, Save puts it back'}
          </span>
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
            disabled={(!dirty() && !deleted()) || !!readOnlyReason()}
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
