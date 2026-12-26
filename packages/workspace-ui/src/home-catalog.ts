/**
 * Home's backgrounds: looping WebP scenes under `apps/web/public/home/`, each with a still of its
 * first frame beside it (`<id>-still.webp`). Each scene belongs to one theme, so dark and light
 * each have their own list and their own pick; the first scene of a theme is its default. The
 * desktop app ships only the stills and downloads a loop when it is first shown, checked against
 * the file its build saw, so never change a published loop: add a new file and entry instead.
 */
export type HomeTheme = 'dark' | 'light'

export type HomeCatalogEntry = Readonly<{
  id: string
  name: string
  theme: HomeTheme
  /** Served path of the looping WebP. */
  src: string
  /** Served path of its first frame, always in the app. */
  still: string
}>

const scene = (id: string, name: string, theme: HomeTheme): HomeCatalogEntry => ({
  id,
  name,
  theme,
  src: `/home/${id}.webp`,
  still: `/home/${id}-still.webp`,
})

export const homeCatalog: readonly HomeCatalogEntry[] = Object.freeze([
  scene('rainy-studio', 'Rainy studio', 'dark'),
  scene('moonlit-harbor', 'Moonlit harbor', 'dark'),
  scene('koi-garden', 'Koi garden', 'light'),
  scene('seaside-balcony', 'Seaside balcony', 'light'),
])

const darkScenes = Object.freeze(homeCatalog.filter((entry) => entry.theme === 'dark'))
const lightScenes = Object.freeze(homeCatalog.filter((entry) => entry.theme === 'light'))

/** The scenes drawn for a theme, default first. */
export function homeCatalogFor(theme: HomeTheme): readonly HomeCatalogEntry[] {
  return theme === 'dark' ? darkScenes : theme === 'light' ? lightScenes : []
}
