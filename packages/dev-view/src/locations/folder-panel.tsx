/*
 * The Files and Source Control panes for an approved folder on an SSH machine, read only:
 * directories open in place, a file or a change shows its text. They stand in for the worktree
 * panes while a folder is the selected location. Nothing here writes; the terminal is where work
 * happens.
 */
import type { Scope } from '@adea-ai/types/dev-runtime'
import { Button } from '@adea-ai/ui/components/ui/button'
import { For, Show } from 'solid-js'
import { focusWhenDrawn } from '@adea-ai/app-ui/lib/focus-when-drawn'
import { createNoticeToast } from '@adea-ai/app-ui/lib/notify'

import type { DevRuntimeService } from '../platform'
import { createFolderController } from './folder-controller'

const KIND_LABEL = { file: 'file', directory: 'folder', symlink: 'link', other: 'other' } as const

/** One short word for a porcelain status letter pair. */
function changeLabel(index: string, worktree: string): string {
  if (index === '?' && worktree === '?') return 'New'
  if (worktree === 'D' || index === 'D') return 'Deleted'
  if (index === 'A') return 'Added'
  if (index === 'R') return 'Renamed'
  return 'Changed'
}

/** The row that opened what is on show, by its name. */
function rowNamed(list: HTMLElement | undefined, name: string): HTMLElement | undefined {
  return [...(list?.querySelectorAll<HTMLElement>('[data-row]') ?? [])].find(
    (row) => row.dataset.row === name
  )
}

type FolderController = ReturnType<typeof createFolderController>

function createController(props: { runtime: DevRuntimeService; scope: Scope; rootId: string }) {
  return createFolderController({
    runtime: props.runtime,
    scope: () => props.scope,
    rootId: () => props.rootId,
  })
}

function FolderText(props: {
  folder: FolderController
  error: string | undefined
  noticeKey: string
  /** Where the keyboard goes when the preview closes: the row that opened it. */
  opener: (title: string) => HTMLElement | undefined
}) {
  createNoticeToast(() => props.error, { key: props.noticeKey })
  return (
    <>
      <Show when={props.folder.preview()}>
        {(preview) => (
          <div class="flex max-h-1/2 shrink-0 flex-col px-3 pt-2">
            <div class="flex flex-wrap items-center gap-2 text-xs">
              <strong class="max-w-full truncate" title={preview().title}>
                {preview().title}
              </strong>
              <Show when={preview().note}>
                <span class="min-w-0 text-muted-foreground">{preview().note}</span>
              </Show>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                onClick={() => {
                  const title = preview().title
                  props.folder.closePreview()
                  focusWhenDrawn(() => props.opener(title))
                }}
              >
                Close
              </Button>
            </div>
            <pre
              class="max-h-64 min-h-0 overflow-auto text-xs"
              role="region"
              tabindex={0}
              aria-label={`${preview().title} (read only)`}
            >
              {preview().text}
            </pre>
          </div>
        )}
      </Show>
    </>
  )
}

/** Files: the folder's directories and files; a file opens as read-only text. */
export function LocationFilesPane(props: {
  runtime: DevRuntimeService
  scope: Scope
  rootId: string
  label: string
}) {
  const folder = createController(props)
  let list: HTMLUListElement | undefined
  let upButton: HTMLButtonElement | undefined
  // A folder's rows replace the ones before them, the pressed one included: opening a folder goes
  // to its first row, and Up goes to the folder just left.
  const open = async (name: string, kind: Parameters<typeof folder.open>[1]) => {
    await folder.open(name, kind)
    if (kind === 'directory')
      focusWhenDrawn(
        () => list?.querySelector<HTMLElement>('[data-row]:not(:disabled)') ?? upButton
      )
  }
  const up = async () => {
    const left = folder.directory().split('/').at(-1) ?? ''
    await folder.up()
    focusWhenDrawn(() => rowNamed(list, left))
  }
  return (
    <section class="dev-pane-state flex h-full flex-col" aria-label={`Files in ${props.label}`}>
      <div class="flex items-center gap-2 px-3 pt-2 text-xs text-muted-foreground">
        <span class="min-w-0 truncate" title={`${props.label} /${folder.directory()}`}>
          {props.label} /{folder.directory()}
        </span>
        <Show when={folder.directory() !== ''}>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            ref={(element: HTMLButtonElement) => {
              upButton = element
            }}
            onClick={() => void up()}
          >
            Up
          </Button>
        </Show>
        <Button type="button" size="sm" variant="ghost" onClick={() => void folder.refresh()}>
          Refresh
        </Button>
      </div>
      <ul
        class="min-h-0 flex-auto overflow-y-auto px-1 text-sm"
        ref={(element) => {
          list = element
        }}
      >
        <For each={folder.entries()}>
          {(entry) => (
            <li>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                class="max-w-full"
                disabled={entry.kind === 'symlink' || entry.kind === 'other'}
                title={KIND_LABEL[entry.kind]}
                data-row={entry.name}
                onClick={() => void open(entry.name, entry.kind)}
              >
                <span class="min-w-0 truncate" title={entry.name}>
                  {entry.kind === 'directory' ? `${entry.name}/` : entry.name}
                </span>
              </Button>
            </li>
          )}
        </For>
      </ul>
      <Show when={!folder.loading() && folder.entries().length === 0 && !folder.error()}>
        <p class="px-3 text-xs text-muted-foreground">This folder is empty.</p>
      </Show>
      <FolderText
        folder={folder}
        error={folder.error()}
        noticeKey="location-files-error"
        opener={(title) => rowNamed(list, title.split('/').at(-1) ?? '')}
      />
    </section>
  )
}

/** Source control: the branch and changed files; a change opens as a read-only diff. */
export function LocationChangesPane(props: {
  runtime: DevRuntimeService
  scope: Scope
  rootId: string
  label: string
}) {
  const folder = createController(props)
  let list: HTMLUListElement | undefined
  const status = () => {
    const git = folder.git()
    return git && git !== 'not_git' ? git : undefined
  }
  return (
    <section class="dev-pane-state flex h-full flex-col" aria-label={`Changes in ${props.label}`}>
      <Show
        when={folder.git() !== 'not_git'}
        fallback={
          <p class="px-3 pt-2 text-xs text-muted-foreground">
            {props.label} is not a git repository.
          </p>
        }
      >
        <div class="flex items-center gap-2 px-3 pt-2 text-xs text-muted-foreground">
          <Show when={status()}>
            {(git) => (
              <span class="min-w-0 truncate" title={git().branch ?? undefined}>
                Branch {git().branch ?? 'detached'}
              </span>
            )}
          </Show>
          <Button type="button" size="sm" variant="ghost" onClick={() => void folder.refresh()}>
            Refresh
          </Button>
        </div>
        <ul
          class="min-h-0 flex-auto overflow-y-auto px-1 text-sm"
          ref={(element) => {
            list = element
          }}
        >
          <For each={status()?.entries ?? []}>
            {(entry) => (
              <li>
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  class="max-w-full"
                  data-row={entry.path}
                  onClick={() => void folder.showChange(entry)}
                >
                  <span class="me-1 shrink-0 text-xs text-muted-foreground">
                    {changeLabel(entry.index, entry.worktree)}
                  </span>
                  <span class="min-w-0 truncate" title={entry.path}>
                    {entry.path}
                  </span>
                </Button>
              </li>
            )}
          </For>
        </ul>
        <Show when={status() && status()!.entries.length === 0}>
          <p class="px-3 text-xs text-muted-foreground">No changes.</p>
        </Show>
      </Show>
      <FolderText
        folder={folder}
        error={folder.error() ?? folder.gitError()}
        noticeKey="location-changes-error"
        opener={(title) => rowNamed(list, title)}
      />
    </section>
  )
}
