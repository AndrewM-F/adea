// The full-colour tile a harness shows as, like its app's icon in a dock: its brand colour with
// its mark on top, drawn as an SVG image. A plain shell gets a dark terminal tile with a green
// prompt. The colours are data (harness-tile-colors.json), as the file icons' palette is.
import tileColors from './harness-tile-colors.json'

type TileColors = Readonly<{ background: string; mark: string }>
type TileMark = Readonly<{ viewBox: string; paths: readonly string[]; evenodd: boolean }>

const colors = tileColors as Readonly<{
  default: TileColors
  shell: TileColors
  harnesses: Readonly<Record<string, TileColors>>
}>

const escape = (value: string) =>
  value.replace(/[&<>"]/g, (char) => `&${{ '&': 'amp', '<': 'lt', '>': 'gt', '"': 'quot' }[char]};`)

const urls = new Map<string, string>()

/**
 * A data URL for the tile of `harnessId` (undefined: a plain shell). `mark` is the harness's mark;
 * without one the tile shows `initial`.
 */
export function harnessTileUrl(
  harnessId: string | undefined,
  mark: TileMark | undefined,
  initial?: string
): string {
  const key = `${harnessId ?? ''}|${mark ? 'm' : (initial ?? '')}`
  const cached = urls.get(key)
  if (cached) return cached
  const palette =
    harnessId === undefined
      ? colors.shell
      : Object.hasOwn(colors.harnesses, harnessId)
        ? colors.harnesses[harnessId]!
        : colors.default
  const fill = escape(palette.mark)
  const glyph =
    harnessId === undefined
      ? `<path d="m6 8 4 4-4 4M12 17h6" fill="none" stroke="${fill}" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/>`
      : mark
        ? `<svg x="5" y="5" width="14" height="14" viewBox="${escape(mark.viewBox)}">${mark.paths
            .map(
              (d) =>
                `<path d="${escape(d)}" fill="${fill}"${mark.evenodd ? ' fill-rule="evenodd"' : ''}/>`
            )
            .join('')}</svg>`
        : `<text x="12" y="16.5" text-anchor="middle" font-family="system-ui,sans-serif" font-size="12" font-weight="600" fill="${fill}">${escape(initial ?? '')}</text>`
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><rect width="24" height="24" fill="${escape(palette.background)}"/>${glyph}</svg>`
  const url = `data:image/svg+xml;utf8,${encodeURIComponent(svg)}`
  urls.set(key, url)
  return url
}
