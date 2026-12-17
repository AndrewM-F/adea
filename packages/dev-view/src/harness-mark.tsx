import { cn } from '@adea-ai/app-ui/lib/utils'
import { useOptionalTheme } from '@adea-ai/ui/components/theme/lazy'
import { createSignal, Show } from 'solid-js'
import { type JSX } from '@solidjs/web'

import {
  colorIconUrl,
  colorTileUrl,
  glyphTileUrl,
  harnessTileUrl,
  logoNeedsTile,
  type ColorSvgIcon,
  type GlyphTile,
  type TileAppearance,
} from './harness-tile'

/**
 * Fallback inline marks for Pi (not in `thesvg-color`) and the four primary harnesses while the
 * lazy full-colour `thesvg-color` subset loads on first use.
 */
const marks: Readonly<Record<string, { viewBox: string; d: string; evenodd?: boolean }>> = {
  'claude-code': {
    viewBox: '0 0 256 257',
    d: 'm50.228 170.321 50.357-28.257.843-2.463-.843-1.361h-2.462l-8.426-.518-28.775-.778-24.952-1.037-24.175-1.296-6.092-1.297L0 125.796l.583-3.759 5.12-3.434 7.324.648 16.202 1.101 24.304 1.685 17.629 1.037 26.118 2.722h4.148l.583-1.685-1.426-1.037-1.101-1.037-25.147-17.045-27.22-18.017-14.258-10.37-7.713-5.25-3.888-4.925-1.685-10.758 7-7.713 9.397.649 2.398.648 9.527 7.323 20.35 15.75L94.817 91.9l3.889 3.24 1.555-1.102.195-.777-1.75-2.917-14.453-26.118-15.425-26.572-6.87-11.018-1.814-6.61c-.648-2.723-1.102-4.991-1.102-7.778l7.972-10.823L71.42 0 82.05 1.426l4.472 3.888 6.61 15.101 10.694 23.786 16.591 32.34 4.861 9.592 2.592 8.879.973 2.722h1.685v-1.556l1.36-18.211 2.528-22.36 2.463-28.776.843-8.1 4.018-9.722 7.971-5.25 6.222 2.981 5.12 7.324-.713 4.73-3.046 19.768-5.962 30.98-3.889 20.739h2.268l2.593-2.593 10.499-13.934 17.628-22.036 7.778-8.749 9.073-9.657 5.833-4.601h11.018l8.1 12.055-3.628 12.443-11.342 14.388-9.398 12.184-13.48 18.147-8.426 14.518.778 1.166 2.01-.194 30.46-6.481 16.462-2.982 19.637-3.37 8.88 4.148.971 4.213-3.5 8.62-20.998 5.184-24.628 4.926-36.682 8.685-.454.324.519.648 16.526 1.555 7.065.389h17.304l32.21 2.398 8.426 5.574 5.055 6.805-.843 5.184-12.962 6.611-17.498-4.148-40.83-9.721-14-3.5h-1.944v1.167l11.666 11.406 21.387 19.314 26.767 24.887 1.36 6.157-3.434 4.86-3.63-.518-23.526-17.693-9.073-7.972-20.545-17.304h-1.36v1.814l4.73 6.935 25.017 37.59 1.296 11.536-1.814 3.76-6.481 2.268-7.13-1.297-14.647-20.544-15.1-23.138-12.185-20.739-1.49.843-7.194 77.448-3.37 3.953-7.778 2.981-6.48-4.925-3.436-7.972 3.435-15.749 4.148-20.544 3.37-16.333 3.046-20.285 1.815-6.74-.13-.454-1.49.194-15.295 20.999-23.267 31.433-18.406 19.702-4.407 1.75-7.648-3.954.713-7.064 4.277-6.286 25.47-32.405 15.36-20.092 9.917-11.6-.065-1.686h-.583L44.07 198.125l-12.055 1.555-5.185-4.86.648-7.972 2.463-2.593 20.35-13.999-.064.065Z',
  },
  codex: {
    viewBox: '0 0 256 260',
    d: 'M239.184 106.203a64.716 64.716 0 0 0-5.576-53.103C219.452 28.459 191 15.784 163.213 21.74A65.586 65.586 0 0 0 52.096 45.22a64.716 64.716 0 0 0-43.23 31.36c-14.31 24.602-11.061 55.634 8.033 76.74a64.665 64.665 0 0 0 5.525 53.102c14.174 24.65 42.644 37.324 70.446 31.36a64.72 64.72 0 0 0 48.754 21.744c28.481.025 53.714-18.361 62.414-45.481a64.767 64.767 0 0 0 43.229-31.36c14.137-24.558 10.875-55.423-8.083-76.483Zm-97.56 136.338a48.397 48.397 0 0 1-31.105-11.255l1.535-.87 51.67-29.825a8.595 8.595 0 0 0 4.247-7.367v-72.85l21.845 12.636c.218.111.37.32.409.563v60.367c-.056 26.818-21.783 48.545-48.601 48.601Zm-104.466-44.61a48.345 48.345 0 0 1-5.781-32.589l1.534.921 51.722 29.826a8.339 8.339 0 0 0 8.441 0l63.181-36.425v25.221a.87.87 0 0 1-.358.665l-52.335 30.184c-23.257 13.398-52.97 5.431-66.404-17.803ZM23.549 85.38a48.499 48.499 0 0 1 25.58-21.333v61.39a8.288 8.288 0 0 0 4.195 7.316l62.874 36.272-21.845 12.636a.819.819 0 0 1-.767 0L41.353 151.53c-23.211-13.454-31.171-43.144-17.804-66.405v.256Zm179.466 41.695-63.08-36.63L161.73 77.86a.819.819 0 0 1 .768 0l52.233 30.184a48.6 48.6 0 0 1-7.316 87.635v-61.391a8.544 8.544 0 0 0-4.4-7.213Zm21.742-32.69-1.535-.922-51.619-30.081a8.39 8.39 0 0 0-8.492 0L99.98 99.808V74.587a.716.716 0 0 1 .307-.665l52.233-30.133a48.652 48.652 0 0 1 72.236 50.391v.205ZM88.061 139.097l-21.845-12.585a.87.87 0 0 1-.41-.614V65.685a48.652 48.652 0 0 1 79.757-37.346l-1.535.87-51.67 29.825a8.595 8.595 0 0 0-4.246 7.367l-.051 72.697Zm11.868-25.58 28.138-16.217 28.188 16.218v32.434l-28.086 16.218-28.188-16.218-.052-32.434Z',
  },
  antigravity: {
    viewBox: '0 0 24 24',
    d: 'M12.006 3.02q1.736-.02 2.682 1.303q.945 1.323 1.648 2.985q.612 1.46 1.212 3.288q.6 1.829 1.256 3.683q.65 1.779 1.387 3.342q.736 1.564 1.703 2.643q.123.148.118.323t-.13.284q-.142.129-.31.135t-.31-.117q-1.745-1.627-2.933-3.434q-1.189-1.807-2.296-3.02q-.85-.95-1.823-1.51q-.972-.56-2.204-.54q-1.233-.02-2.205.54t-1.822 1.51q-1.108 1.213-2.296 3.02T2.75 20.889q-.14.123-.31.117t-.311-.135q-.123-.11-.129-.284t.117-.323q.967-1.06 1.704-2.633t1.387-3.352q.655-1.854 1.255-3.683t1.212-3.288q.704-1.662 1.649-2.985t2.682-1.304',
  },
  opencode: {
    viewBox: '0 0 24 30',
    d: 'M24 0H0V30H24V0ZM18 6H6V24H18V6Z',
    evenodd: true,
  },
  pi: {
    viewBox: '0 0 800 800',
    d: 'M165.29 165.29H517.36V400H400V517.36H282.65V634.72H165.29ZM282.65 282.65V400H400V282.65ZM517.36 400H634.72V634.72H517.36Z',
    evenodd: true,
  },
}

type IconLookups = Readonly<{
  /** A brand's full-colour logo. */
  colorIcon: (appId: string, appearance: TileAppearance) => ColorSvgIcon | undefined
  /** Our own glyph tile for an app with no logo of its own. */
  glyph: (appId: string) => GlyphTile | undefined
}>

const [colorLookup, setColorLookup] = createSignal<IconLookups>()
let colorLookupRequested = false

function loadColorLookup(): IconLookups | undefined {
  const loaded = colorLookup()
  if (loaded) return loaded
  if (!colorLookupRequested) {
    colorLookupRequested = true
    void import('./harness-mark-more').then(
      (module) =>
        setColorLookup(() => ({ colorIcon: module.thesvgColorIcon, glyph: module.appGlyphTile })),
      () => {
        colorLookupRequested = false
      }
    )
  }
  return undefined
}

const [documentAppearance, setDocumentAppearance] = createSignal<TileAppearance | undefined>()
let observingAppearance = false

function observeDocumentAppearance(): void {
  if (observingAppearance || typeof document === 'undefined') return
  observingAppearance = true
  const root = document.documentElement
  const read = (): TileAppearance | undefined => {
    const value = root.getAttribute('data-appearance')
    if (value === 'light' || value === 'dark') return value
    return root.classList.contains('dark') ? 'dark' : undefined
  }
  setDocumentAppearance(read())
  if (typeof MutationObserver === 'undefined') return
  const observer = new MutationObserver(() => setDocumentAppearance(read()))
  observer.observe(root, { attributes: true, attributeFilter: ['data-appearance', 'class'] })
}

// Runs once at module load, never from a component body: Solid 2 throws
// REACTIVE_WRITE_IN_OWNED_SCOPE on a signal write made during render.
observeDocumentAppearance()

/** The light/dark appearance icons draw for: the document's, else the theme's. */
export function useIconAppearance(): () => TileAppearance {
  const theme = useOptionalTheme()
  return () => documentAppearance() ?? theme?.variant().appearance ?? 'dark'
}

/** The harness or app's full-colour mark (without a tile), sized by `class` (default 1rem). */
export function HarnessMark(props: {
  harnessId: string
  name?: string
  class?: string
}): JSX.Element {
  const appearance = useIconAppearance()
  const coloredUrl = () => {
    const lookup = loadColorLookup()
    if (!lookup) return undefined
    const mode = appearance()
    const icon = lookup.colorIcon(props.harnessId, mode)
    // A logo that would vanish on this surface (white-only in light mode) shows on its tile.
    if (icon && logoNeedsTile(props.harnessId, mode))
      return colorTileUrl(props.harnessId, icon, mode)
    if (icon) return colorIconUrl(props.harnessId, icon, mode)
    // An app with no logo shows its tile, small: the glyph alone would read as a plain icon.
    const glyph = lookup.glyph(props.harnessId)
    return glyph ? glyphTileUrl(props.harnessId, glyph) : undefined
  }
  const fallbackMark = () => marks[props.harnessId]
  return (
    <Show
      when={coloredUrl()}
      fallback={
        <Show
          when={fallbackMark()}
          fallback={
            <span aria-hidden="true" class="text-xs font-semibold uppercase">
              {(props.name ?? props.harnessId).charAt(0)}
            </span>
          }
        >
          {(known) => (
            <svg
              viewBox={known().viewBox}
              fill="currentColor"
              class={props.class ?? 'size-4'}
              aria-hidden="true"
              data-harness-mark={props.harnessId}
            >
              <path d={known().d} fill-rule={known().evenodd ? 'evenodd' : undefined} />
            </svg>
          )}
        </Show>
      }
    >
      {(src) => (
        <img
          src={src()}
          alt=""
          aria-hidden="true"
          draggable={false}
          class={cn('shrink-0 object-contain', props.class ?? 'size-4')}
          data-harness-mark={props.harnessId}
          data-file-icon=""
        />
      )}
    </Show>
  )
}

const displayNames: Readonly<Record<string, string>> = {
  aider: 'Aider',
  amp: 'Amp',
  crush: 'Crush',
  droid: 'Droid',
  kimi: 'Kimi CLI',
  'claude-code': 'Claude Code',
  codex: 'Codex',
  antigravity: 'Antigravity',
  opencode: 'OpenCode',
  pi: 'Pi',
  cursor: 'Cursor',
  kiro: 'Kiro',
  devin: 'Devin',
  hermes: 'Hermes',
  kilo: 'Kilo',
  gemini: 'Gemini CLI',
  qwen: 'Qwen Code',
  goose: 'Goose',
  copilot: 'Copilot CLI',
  auggie: 'Auggie',
}

/** The harness's name as a person says it; an unknown id is shown as it is. */
export function harnessDisplayName(harnessId: string): string {
  return displayNames[harnessId] ?? harnessId
}

/**
 * A full-colour squircle tile for a harness or running TUI/CLI app (from `@iconify-json/thesvg-color`),
 * or a plain shell's dark green-prompt tile when `harnessId` is absent, filling the `EntityIcon` it
 * sits in.
 */
export function HarnessTile(props: { harnessId?: string; name?: string }): JSX.Element {
  const appearance = useIconAppearance()
  const url = () => {
    const id = props.harnessId
    if (id === undefined) return harnessTileUrl(undefined, undefined)
    const lookup = loadColorLookup()
    if (lookup) {
      const mode = appearance()
      const icon = lookup.colorIcon(id, mode)
      if (icon) return colorTileUrl(id, icon, mode)
      const glyph = lookup.glyph(id)
      if (glyph) return glyphTileUrl(id, glyph)
    }
    const known = marks[id]
    if (known)
      return harnessTileUrl(id, {
        viewBox: known.viewBox,
        paths: [known.d],
        evenodd: known.evenodd === true,
      })
    return harnessTileUrl(id, undefined, (props.name ?? id).charAt(0).toUpperCase())
  }
  return (
    <img
      src={url()}
      alt=""
      aria-hidden="true"
      draggable={false}
      class="pointer-events-none absolute inset-0 size-full"
      data-harness-tile={props.harnessId ?? 'shell'}
      data-harness-mark={props.harnessId}
    />
  )
}
