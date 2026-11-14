/**
 * Home's bundled backgrounds. Each scene comes as a dark and a light looping
 * WebP under `apps/web/public/home/`; add the files and one entry here. The
 * light variant is optional until it is drawn: without it, light theme shows
 * the plain theme color. Home always paints the variant for the current theme.
 */
export type HomeCatalogEntry = Readonly<{
  id: string
  name: string
  /** Served path of the dark variant. */
  dark: string
  /** Served path of the light variant, once it exists. */
  light?: string
}>

export const homeCatalog: readonly HomeCatalogEntry[] = Object.freeze([
  { id: 'rainy-studio', name: 'Rainy studio', dark: '/home/rainy-studio.webp' },
])

/** The thumbnail for a catalog entry: its dark variant, which every entry has. */
export function homeCatalogThumbnail(entry: HomeCatalogEntry): string {
  return entry.dark
}
