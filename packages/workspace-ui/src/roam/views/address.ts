// The link to one Roam view. The host's router owns the page's address; these only read and write
// the one search parameter that names the view, so there is no second place that decides a route.
import type { RoamAddress } from '@adea-ai/types/roam/views'

const PARAM = 'roam'
const MAX_ID = 256

const valid = (id: string) => id.length > 0 && id.length <= MAX_ID

export const sameAddress = (a: RoamAddress | null | undefined, b: RoamAddress | null | undefined) =>
  a === b || (!!a && !!b && a.workspace === b.workspace && a.thing === b.thing)

/** The view an address bar names, or undefined when it names none. */
export function readRoamAddress(search: string | URLSearchParams): RoamAddress | undefined {
  const text = new URLSearchParams(search).get(PARAM)
  if (!text) return undefined
  const [workspace, thing, ...rest] = text.split('/').map(decode)
  if (!workspace || !valid(workspace) || rest.length > 0) return undefined
  if (thing === undefined) return text.includes('/') ? undefined : { workspace }
  return valid(thing) ? { workspace, thing } : undefined
}

/** `search` with the view set, or with none. Every other parameter stays. */
export function withRoamAddress(
  search: string | URLSearchParams,
  address: RoamAddress | undefined
): string {
  const next = new URLSearchParams(search)
  if (!address) next.delete(PARAM)
  else
    next.set(
      PARAM,
      [address.workspace, address.thing]
        .filter((id) => id !== undefined)
        .map(encodeURIComponent)
        .join('/')
    )
  return next.toString()
}

function decode(part: string): string | undefined {
  try {
    return decodeURIComponent(part)
  } catch {
    return undefined
  }
}
