import { cn } from '@adea-ai/app-ui/lib/utils'
import { useOptionalTheme } from '@adea-ai/ui/components/theme/lazy'
import { createSignal, Show, untrack } from 'solid-js'
import { type JSX } from '@solidjs/web'

import type { IconEngine, IconMaps, IconPalette } from './engine'

// The icon set loads on first use. Until it arrives a same-size blank slot
// holds the place, so rows do not shift when the icons land.
const [engine, setEngine] = createSignal<IconEngine>()
let loading: Promise<void> | undefined

// Track `<html data-theme>` with one shared observer so live Appearance previews recolor icons
// immediately before Save (`theme.variant()` only reflects the committed selection).
const [documentThemeId, setDocumentThemeId] = createSignal<string | undefined>()
let observingTheme = false

function observeDocumentTheme(): void {
  if (observingTheme || typeof document === 'undefined') return
  observingTheme = true
  const root = document.documentElement
  setDocumentThemeId(root.getAttribute('data-theme') ?? undefined)
  if (typeof MutationObserver === 'undefined') return
  const observer = new MutationObserver(() => {
    setDocumentThemeId(root.getAttribute('data-theme') ?? undefined)
  })
  observer.observe(root, { attributes: true, attributeFilter: ['data-theme'] })
}

// Runs once at module load, never from a component body: a row's first render happens inside its
// owner, and Solid 2 throws REACTIVE_WRITE_IN_OWNED_SCOPE on a signal write made there.
observeDocumentTheme()

// Apps' file and folder icon mappings (the `files.icon` slot), set by the window from the app
// registry. They go before ADEA's own.
const [overrides, setOverrides] = createSignal<Partial<IconMaps>>({})

/** Sets the icon mappings apps give (the `files.icon` slot); they go before ADEA's own. */
export function setFileIconOverrides(maps: Partial<IconMaps>): void {
  setOverrides(() => maps)
}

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
  path?: string
  /** An exact Catppuccin icon name (e.g. `git`, `bash`, `powershell`, `python`). */
  icon?: string
  folder?: boolean
  /** An expanded folder. */
  open?: boolean
  class?: string
}): JSX.Element {
  void preloadFileIcons()
  const theme = useOptionalTheme()
  const palette = (): IconPalette | undefined => {
    const committed = theme?.variant()
    const shownId = documentThemeId()
    const variant =
      shownId && shownId !== committed?.id
        ? (theme?.allThemes().find((candidate) => candidate.id === shownId) ?? committed)
        : committed
    // `@iconify-json/catppuccin` ships in Macchiato natively; every other theme (Latte/light,
    // Mocha/dark, Frappé, and custom themes) maps onto that variant's own published palette.
    if (!variant || variant.id === 'catppuccin-macchiato') return undefined
    return {
      key: variant.id,
      foreground: variant.colors.foreground,
      muted: variant.colors.mutedForeground,
      red: variant.terminal.red,
      brightRed: variant.terminal.brightRed,
      yellow: variant.terminal.yellow,
      brightYellow: variant.terminal.brightYellow,
      green: variant.terminal.green,
      cyan: variant.terminal.cyan,
      brightCyan: variant.terminal.brightCyan,
      blue: variant.terminal.blue,
      brightBlue: variant.terminal.brightBlue,
      magenta: variant.terminal.magenta,
      brightMagenta: variant.terminal.brightMagenta,
    }
  }
  const url = () => {
    const icons = engine()
    if (!icons) return ''
    const activePalette = palette()
    if (props.icon) return icons.iconUrl(props.icon, activePalette)
    const name = baseName(props.path ?? '')
    const extra = overrides()
    return props.folder
      ? icons.folderIconUrl(name, props.open === true, activePalette, extra)
      : icons.fileIconUrl(name, activePalette, extra)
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
