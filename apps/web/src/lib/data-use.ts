/** How much of a mobile data plan Octy may use here (adea#430). One choice per device. */
const LESS_DATA_KEY = 'octy:less-data'

/** Refreshes at least this far apart are for lists; closer ones follow something open now. */
const LIST_REFRESH_MS = 20_000
const LESS_DATA_FACTOR = 3

/** The person's choice, or the browser's own data saver, which Octy always follows. */
export function usesLessData(): boolean {
  return choseLessData() || browserSavesData()
}

function choseLessData(): boolean {
  try {
    return localStorage.getItem(LESS_DATA_KEY) === 'on'
  } catch {
    return false
  }
}

export function browserSavesData(): boolean {
  const { connection } = navigator as { connection?: { saveData?: boolean } }
  return connection?.saveData === true
}

export function chooseLessData(on: boolean): void {
  if (on) localStorage.setItem(LESS_DATA_KEY, 'on')
  else localStorage.removeItem(LESS_DATA_KEY)
}

/** How long to wait before the next refresh of what is asked for every `everyMs`. */
export function refreshGap(everyMs: number, lessData = usesLessData()): number {
  return lessData && everyMs >= LIST_REFRESH_MS ? everyMs * LESS_DATA_FACTOR : everyMs
}

/** `820 KB`, `3.4 MB`; characters kept stand in for bytes. */
export function sizeLabel(size: number): string {
  if (size < 1000) return size === 0 ? 'Nothing' : 'Under 1 KB'
  if (size < 1_000_000) return `${Math.round(size / 1000)} KB`
  return `${(size / 1_000_000).toFixed(1)} MB`
}
