import { cn } from '@adea-ai/app-ui/lib/utils'
import { createSignal, Show, untrack } from 'solid-js'
import { type JSX } from '@solidjs/web'

import type { IconEngine } from './engine'

// The icon set loads on first use. Until it arrives a same-size blank slot
// holds the place, so rows do not shift when the icons land.
const [engine, setEngine] = createSignal<IconEngine>()
let loading: Promise<void> | undefined

/** Starts loading the icon set once; resolves when lookups are ready. */
function preloadFileIcons(): Promise<void> {
  // A point-in-time check from a component body, not a dependency.
  if (untrack(engine)) return Promise.resolve()
  loading ??= import('./engine').then(
    (module) => {
      setEngine(() => module.iconEngine)
    },
    () => {
      // Try again on the next row that asks.
      loading = undefined
    }
  )
  return loading
}

/** A path's last segment. */
function baseName(path: string): string {
  const trimmed = path.replace(/[/\\]+$/, '')
  return trimmed.slice(Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\')) + 1)
}

/**
 * A file's or folder's icon, colored by type (Catppuccin icon theme). Decorative:
 * the row beside it names the file.
 */
export function FileTypeIcon(props: {
  /** A file name or path; only the last segment is read. */
  path: string
  folder?: boolean
  /** An expanded folder. */
  open?: boolean
  class?: string
}): JSX.Element {
  void preloadFileIcons()
  const url = () => {
    const icons = engine()
    if (!icons) return ''
    const name = baseName(props.path)
    return props.folder ? icons.folderIconUrl(name, props.open === true) : icons.fileIconUrl(name)
  }
  return (
    <Show
      when={url()}
      fallback={
        <span aria-hidden="true" class={cn('inline-block shrink-0', props.class ?? 'size-4')} />
      }
    >
      {(src) => (
        <img
          src={src()}
          alt=""
          aria-hidden="true"
          draggable={false}
          data-file-icon=""
          class={cn('shrink-0', props.class ?? 'size-4')}
        />
      )}
    </Show>
  )
}
