/**
 * Home's bundled backgrounds: looping WebP scenes under `apps/web/public/home/`.
 * Each scene belongs to one theme, so dark and light each have their own list
 * and their own pick; the first scene of a theme is its default. Add the file
 * and one entry here.
 */
export type HomeTheme = 'dark' | 'light'

export type HomeCatalogEntry = Readonly<{
  id: string
  name: string
  theme: HomeTheme
  /** Served path of the looping WebP. */
  src: string
}>

export const homeCatalog: readonly HomeCatalogEntry[] = Object.freeze([
  { id: 'rainy-studio', name: 'Rainy studio', theme: 'dark', src: '/home/rainy-studio.webp' },
  { id: 'moonlit-harbor', name: 'Moonlit harbor', theme: 'dark', src: '/home/moonlit-harbor.webp' },
  { id: 'koi-garden', name: 'Koi garden', theme: 'light', src: '/home/koi-garden.webp' },
  {
    id: 'seaside-balcony',
    name: 'Seaside balcony',
    theme: 'light',
    src: '/home/seaside-balcony.webp',
  },
])

/** The scenes drawn for a theme, default first. */
export function homeCatalogFor(theme: HomeTheme): readonly HomeCatalogEntry[] {
  return homeCatalog.filter((entry) => entry.theme === theme)
}
