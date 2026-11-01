/*
 * Files and changes of an approved folder on an SSH machine, read only: directories open in place,
 * a file or a change shows its text. Nothing here writes; the terminal is where work happens.
 */
import type { Scope } from '@adea-ai/types/dev-runtime'
import { Button } from '@adea-ai/ui/components/ui/button'
import { For, Show } from 'solid-js'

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

export function FolderPanel(props: {
  runtime: DevRuntimeService
  scope: Scope
  rootId: string
  disabled?: boolean
}) {
  const folder = createFolderController({
    runtime: props.runtime,
    scope: () => props.scope,
    rootId: () => props.rootId,
  })
  const changes = () => {
    const status = folder.git()
    return status && status !== 'not_git' ? status.entries : []
  }

  return (
    <details class="px-3 pb-2" aria-label="Files and changes">
      <summary class="cursor-pointer text-sm">
        Files and changes
        <Show when={changes().length > 0}>
          <span class="ms-1 text-xs text-muted-foreground">{changes().length} changed</span>
        </Show>
      </summary>
      <div class="mt-2 grid gap-3 md:grid-cols-2">
        <section aria-label="Files">
          <div class="flex items-center gap-2 text-xs text-muted-foreground">
            <span>/{folder.directory()}</span>
            <Show when={folder.directory() !== ''}>
              <Button type="button" size="sm" variant="ghost" onClick={() => void folder.up()}>
                Up
              </Button>
            </Show>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              disabled={props.disabled}
              onClick={() => void folder.refresh()}
            >
              Refresh
            </Button>
          </div>
          <ul class="max-h-48 overflow-auto text-sm">
            <For each={folder.entries()}>
              {(entry) => (
                <li>
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    disabled={entry.kind === 'symlink' || entry.kind === 'other'}
                    title={KIND_LABEL[entry.kind]}
                    onClick={() => void folder.open(entry.name, entry.kind)}
                  >
                    {entry.kind === 'directory' ? `${entry.name}/` : entry.name}
                  </Button>
                </li>
              )}
            </For>
          </ul>
          <Show when={!folder.loading() && folder.entries().length === 0 && !folder.error()}>
            <p class="text-xs text-muted-foreground">This folder is empty.</p>
          </Show>
        </section>

        <section aria-label="Changes">
          <Show
            when={folder.git() !== 'not_git'}
            fallback={
              <p class="text-xs text-muted-foreground">This folder is not a git repository.</p>
            }
          >
            <Show when={typeof folder.git() === 'object'}>
              <p class="text-xs text-muted-foreground">
                Branch {(folder.git() as { branch: string | null }).branch ?? 'detached'}
              </p>
            </Show>
            <ul class="max-h-48 overflow-auto text-sm">
              <For each={changes()}>
                {(entry) => (
                  <li>
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      onClick={() =>
                        void folder.showChange(
                          entry.path,
                          entry.index !== ' ' && entry.index !== '?'
                        )
                      }
                    >
                      <span class="me-1 text-xs text-muted-foreground">
                        {changeLabel(entry.index, entry.worktree)}
                      </span>
                      {entry.path}
                    </Button>
                  </li>
                )}
              </For>
            </ul>
            <Show when={typeof folder.git() === 'object' && changes().length === 0}>
              <p class="text-xs text-muted-foreground">No changes.</p>
            </Show>
          </Show>
        </section>
      </div>

      <Show when={folder.error()}>
        <p role="alert" class="mt-2 text-xs">
          {folder.error()}
        </p>
      </Show>

      <Show when={folder.preview()}>
        {(preview) => (
          <div class="mt-2">
            <div class="flex items-center gap-2 text-xs">
              <strong>{preview().title}</strong>
              <Show when={preview().note}>
                <span class="text-muted-foreground">{preview().note}</span>
              </Show>
              <Button type="button" size="sm" variant="ghost" onClick={() => folder.closePreview()}>
                Close
              </Button>
            </div>
            <pre
              class="max-h-64 overflow-auto text-xs"
              aria-label={`${preview().title} (read only)`}
            >
              {preview().text}
            </pre>
          </div>
        )}
      </Show>
    </details>
  )
}
