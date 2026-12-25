/*
 * The editor leaf's preview surface: an image, a PDF, rendered Markdown or a table. Markdown goes
 * through the Source Control reader, which builds Solid text nodes only, so a file never becomes
 * HTML. SVG renders through `<img>`, where its scripts do not run.
 */
import { For, Match, Show, Switch, createMemo, createSignal, createEffect } from 'solid-js'
import type { JSX } from '@solidjs/web'
import { ScrollArea } from '@adea-ai/ui/components/ui/scroll-area'
import {
  Table,
  TableBody,
  TableCaption,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@adea-ai/ui/components/ui/table'

import { RichText } from '../source-control-app/components/rich-text'
import '../source-control-app/source-control-app.css'
import { TABLE_PREVIEW_ROWS, parseDelimited, type PreviewKind } from './file-preview'

export type FilePreviewProps = Readonly<{
  kind: PreviewKind
  relativePath: string
  /** The file's bytes as a blob URL, for an image or a PDF. */
  url?: string | undefined
  /** The current source, for Markdown, a table or SVG. */
  text: string
}>

export function FilePreview(props: FilePreviewProps): JSX.Element {
  const name = () => props.relativePath.slice(props.relativePath.lastIndexOf('/') + 1)
  return (
    // ScrollArea takes focus: the macOS app and Safari cannot scroll it by key otherwise.
    <ScrollArea
      orientation="both"
      class="flex flex-1 flex-col"
      role="region"
      aria-label={`Preview: ${name()}`}
    >
      <div class="dev-preview" data-preview-kind={props.kind}>
        <Switch>
          <Match when={props.kind === 'image' && props.url}>
            {(url) => <img class="dev-preview__image" src={url()} alt={name()} />}
          </Match>
          <Match when={props.kind === 'svg'}>
            <SvgPreview text={props.text} name={name()} />
          </Match>
          <Match when={props.kind === 'pdf' && props.url}>
            {(url) => (
              <object
                class="dev-preview__pdf"
                data={url()}
                type="application/pdf"
                aria-label={name()}
              >
                <p class="dev-empty-state">No PDF viewer here</p>
              </object>
            )}
          </Match>
          <Match when={props.kind === 'markdown'}>
            <div class="dev-preview__doc">
              <RichText text={props.text} />
            </div>
          </Match>
          <Match when={props.kind === 'table'}>
            <TablePreview text={props.text} relativePath={props.relativePath} />
          </Match>
        </Switch>
      </div>
    </ScrollArea>
  )
}

function SvgPreview(props: { text: string; name: string }): JSX.Element {
  const [url, setUrl] = createSignal<string>()
  createEffect(
    () => props.text,
    (text) => {
      const next = URL.createObjectURL(new Blob([text], { type: 'image/svg+xml' }))
      setUrl(next)
      return () => URL.revokeObjectURL(next)
    }
  )
  return (
    <Show when={url()}>
      {(src) => <img class="dev-preview__image" src={src()} alt={props.name} />}
    </Show>
  )
}

function TablePreview(props: { text: string; relativePath: string }): JSX.Element {
  const table = createMemo(() => parseDelimited(props.text, props.relativePath))
  const header = () => table().rows[0] ?? []
  const body = () => table().rows.slice(1)
  return (
    <Show when={table().rows.length > 0} fallback={<p class="dev-empty-state">Empty</p>}>
      <Table>
        <Show when={table().truncated}>
          <TableCaption>First {TABLE_PREVIEW_ROWS.toLocaleString()} rows</TableCaption>
        </Show>
        <TableHeader>
          <TableRow>
            <For each={header()}>{(cell) => <TableHead>{cell}</TableHead>}</For>
          </TableRow>
        </TableHeader>
        <TableBody>
          <For each={body()}>
            {(row) => (
              <TableRow>
                <For each={row}>{(cell) => <TableCell>{cell}</TableCell>}</For>
              </TableRow>
            )}
          </For>
        </TableBody>
      </Table>
    </Show>
  )
}
