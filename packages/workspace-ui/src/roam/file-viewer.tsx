/*
 * One file on a Roam machine: an image, PDF, Markdown or table preview, else its text. A file's
 * content never becomes HTML here. The view follows the file, and when the person's access ends it
 * drops what it showed.
 */
import {
  FilePreview,
  isMediaPreview,
  previewKindFor,
  previewMimeType,
  type PreviewKind,
} from '@adea-ai/dev-view/file-preview'
import { type RoamConnection, RoamError } from '@adea-ai/types/roam/core'
import type { RoamFilesOps } from '@adea-ai/types/roam/files'
import { roamFileMention, type RoamMentionPart } from '@adea-ai/types/roam/mentions'
import { createNoticeToast } from '@adea-ai/app-ui/lib/notify'
import { ActionButton } from '@adea-ai/ui/components/composites/action-button'
import { formatAttachmentSize } from '@adea-ai/ui/components/ui/attachment'
import { CodeBlock } from '@adea-ai/ui/components/ui/code-block'
import { EmptyState } from '@adea-ai/ui/components/ui/empty'
import { LoadingBar } from '@adea-ai/ui/components/ui/progress'
import { Spinner } from '@adea-ai/ui/components/ui/spinner'
import { Text } from '@adea-ai/ui/components/ui/typography'
import { ArrowLeft, AtSign, Code, Download, Eye } from '@lucide/solid'
import { Match, Show, Switch, createEffect, createMemo, createSignal, onCleanup } from 'solid-js'

import { fileErrorText, readFile, saveBlob, wasCancelled, type FilesPlace } from './file-transfer'

/** The largest image or PDF that opens by itself; a larger one is for saving. */
const PREVIEW_BYTES_MAX = 25 * 1024 * 1024

type Shown =
  | Readonly<{ kind: 'reading' }>
  | Readonly<{ kind: 'media'; preview: PreviewKind; url: string }>
  | Readonly<{ kind: 'text'; preview?: PreviewKind; text: string }>
  | Readonly<{ kind: 'none'; detail: string; action?: 'download' | 'retry' }>

/** A machine that is away can come back, so that one offers another try. */
function refusal(why: unknown, otherwise?: 'download'): Shown {
  const action = why instanceof RoamError && why.code === 'unavailable' ? 'retry' : otherwise
  return { kind: 'none', detail: fileErrorText(why), ...(action ? { action } : {}) }
}

export function RoamFileViewer(props: {
  roam: RoamConnection<RoamFilesOps>
  place: FilesPlace
  path: string
  onBack?: () => void
  /** Puts a mention of the file into the message being written. */
  onMention?: (part: RoamMentionPart) => void
  /** The machine is asked about the file again each time this changes. */
  runs?: number
}) {
  const name = () => props.path.slice(props.path.lastIndexOf('/') + 1)
  const [shown, setShown] = createSignal<Shown>({ kind: 'reading' })
  const [size, setSize] = createSignal<number>()
  const [source, setSource] = createSignal(false)
  const [saving, setSaving] = createSignal<AbortController>()
  const [error, setError] = createSignal<string>()
  createNoticeToast(error, { key: 'roam-file-error' })

  // The file as the machine names it now; a change to it changes this, and it is read again.
  const [version, setVersion] = createSignal<string>()
  const [tries, setTries] = createSignal(0)
  const target = createMemo(() => ({ ...props.place, path: props.path }))
  createEffect(
    () => ({ at: target(), via: props.roam, tries: tries() }),
    ({ at, via, tries: again }) => {
      setShown({ kind: 'reading' })
      setSize(undefined)
      setVersion(undefined)
      setSource(false)
      return via.watch('files.shown', again > 0 ? { ...at, refresh: true } : at, {
        onEvent(event) {
          if (event.kind === 'failed') {
            setVersion(undefined)
            setShown(refusal(new RoamError(event.why)))
            return
          }
          if (event.entry.kind === 'directory') {
            setVersion(undefined)
            setShown({ kind: 'none', detail: 'This is a folder now.' })
            return
          }
          setSize(event.entry.size)
          setVersion(`${event.entry.path}\n${event.entry.size}\n${event.entry.modified}`)
        },
        onEnd(ended) {
          setVersion(undefined)
          setShown(refusal(ended))
        },
      })
    }
  )

  // The watch above hears the answer too, and keeps what is shown when nothing changed.
  createEffect(
    () => ({ at: target(), via: props.roam, runs: props.runs }),
    ({ at, via, runs }, before) => {
      if (before === undefined || runs === before.runs) return
      return via.watch('files.shown', { ...at, refresh: true }, { onEvent() {} })
    }
  )

  createEffect(
    () => ({ at: target(), via: props.roam, version: version() }),
    ({ at, via, version: now }) => {
      if (now === undefined) return
      const controller = new AbortController()
      const { signal } = controller
      let url: string | undefined
      const read = async (): Promise<Shown> => {
        const preview = previewKindFor(at.path)
        if (preview && isMediaPreview(preview)) {
          const blob = await readFile(via, { ...at, max: PREVIEW_BYTES_MAX }, { signal })
          signal.throwIfAborted()
          // The type comes from the name, so bytes that claim to be a page never open as one.
          url = URL.createObjectURL(new Blob([blob], { type: previewMimeType(at.path) }))
          return { kind: 'media', preview, url }
        }
        const content = await via.call('files.read', at, { signal })
        return content.kind === 'text'
          ? { kind: 'text', text: content.text, ...(preview ? { preview } : {}) }
          : { kind: 'none', detail: 'This file cannot be shown here.', action: 'download' }
      }
      read().then(
        (next) => {
          if (!signal.aborted) setShown(next)
        },
        (failure: unknown) => {
          if (signal.aborted || wasCancelled(failure)) return
          setShown(refusal(failure, 'download'))
        }
      )
      return () => {
        controller.abort()
        if (url !== undefined) URL.revokeObjectURL(url)
      }
    }
  )

  onCleanup(() => saving()?.abort())
  const save = async () => {
    if (saving()) return
    const controller = new AbortController()
    setSaving(controller)
    setError(undefined)
    const as = name()
    try {
      const blob = await readFile(props.roam, target(), { signal: controller.signal })
      if (!controller.signal.aborted) saveBlob(as, blob)
    } catch (failure) {
      if (!wasCancelled(failure)) setError(fileErrorText(failure))
    } finally {
      setSaving(undefined)
    }
  }

  const text = () => {
    const now = shown()
    return now.kind === 'text' ? now : undefined
  }
  const media = () => {
    const now = shown()
    return now.kind === 'media' ? now : undefined
  }
  const none = () => {
    const now = shown()
    return now.kind === 'none' ? now : undefined
  }

  return (
    <section class="flex min-h-0 min-w-0 flex-1 flex-col" aria-label={name()} data-roam-file>
      <header class="flex min-w-0 shrink-0 items-center gap-1 border-b border-border px-2 py-1.5">
        <Show when={props.onBack}>
          {(back) => (
            <ActionButton
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-label="Back to the folder"
              tooltip="Back to the folder"
              onClick={() => back()()}
            >
              <ArrowLeft aria-hidden="true" />
            </ActionButton>
          )}
        </Show>
        <span class="min-w-0 truncate text-sm font-medium" title={props.path}>
          {name()}
        </span>
        <Text variant="caption" tone="muted" class="shrink-0">
          {formatAttachmentSize(size())}
        </Text>
        <div class="ms-auto flex shrink-0 items-center gap-1">
          <Show when={text()?.preview}>
            <ActionButton
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-label={source() ? 'Show the preview' : 'Show the source'}
              tooltip={source() ? 'Show the preview' : 'Show the source'}
              onClick={() => setSource((now) => !now)}
            >
              <Show when={source()} fallback={<Code aria-hidden="true" />}>
                <Eye aria-hidden="true" />
              </Show>
            </ActionButton>
          </Show>
          <Show when={props.onMention}>
            {(mention) => (
              <ActionButton
                type="button"
                variant="ghost"
                size="icon-sm"
                aria-label="Mention in the message"
                tooltip="Mention in the message"
                disabled={version() === undefined}
                onClick={() => mention()(roamFileMention(props.place.machine, props.path, name()))}
              >
                <AtSign aria-hidden="true" />
              </ActionButton>
            )}
          </Show>
          <ActionButton
            type="button"
            variant="ghost"
            size="icon-sm"
            aria-label={`Download ${name()}`}
            tooltip="Download"
            disabled={version() === undefined || saving() !== undefined}
            onClick={() => void save()}
          >
            <Show when={saving()} fallback={<Download aria-hidden="true" />}>
              <Spinner size="inline" label="Downloading" />
            </Show>
          </ActionButton>
        </div>
      </header>
      <Switch>
        <Match when={shown().kind === 'reading'}>
          <LoadingBar label={`Loading ${name()}`} />
        </Match>
        <Match when={media()}>
          {(now) => (
            <FilePreview kind={now().preview} relativePath={props.path} url={now().url} text="" />
          )}
        </Match>
        <Match when={text()}>
          {(now) => (
            <Show
              when={source() ? undefined : now().preview}
              fallback={
                <div class="min-h-0 flex-1 overflow-auto p-2">
                  <CodeBlock code={now().text} title={name()} showLineNumbers complete />
                </div>
              }
            >
              {(kind) => <FilePreview kind={kind()} relativePath={props.path} text={now().text} />}
            </Show>
          )}
        </Match>
        <Match when={none()}>
          {(now) => (
            <EmptyState
              title="No preview"
              detail={now().detail}
              {...(now().action === 'download'
                ? { action: () => void save(), actionLabel: 'Download' }
                : now().action === 'retry'
                  ? { action: () => setTries((count) => count + 1), actionLabel: 'Try again' }
                  : {})}
            />
          )}
        </Match>
      </Switch>
    </section>
  )
}
