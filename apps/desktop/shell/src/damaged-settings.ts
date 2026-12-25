import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'

/** Larger files are not settings, and are not read just to say so. */
const MAX_BYTES = 1024 * 1024
const KEPT = /\.json\.corrupt-(\d+)$/

function reads(path: string): boolean {
  try {
    if (statSync(path).size <= MAX_BYTES) JSON.parse(readFileSync(path, 'utf8'))
    return true
  } catch (error) {
    // One that cannot be read just now may be whole.
    return !(error instanceof SyntaxError)
  }
}

/**
 * The saved settings files that turned out damaged, so their defaults apply: those kept aside since
 * `since`, and those still in place because nothing was saved over them yet.
 */
export function damagedSettings(
  stateDir: string,
  since: number = performance.timeOrigin
): readonly string[] {
  let names: string[]
  try {
    names = readdirSync(stateDir).toSorted()
  } catch {
    return []
  }
  return names
    .filter((name) => {
      const kept = KEPT.exec(name)
      return kept
        ? Number(kept[1]) >= since
        : name.endsWith('.json') && !reads(join(stateDir, name))
    })
    .map((name) => join(stateDir, name))
}
