import { useRouter } from '@tanstack/solid-router'

/** The page at each step of this tab's history. Empty after a reload, when the past is not known. */
const pages = new Map<number, string>()

type HistoryState = Readonly<{ __TSR_index?: number }>

const stepOf = (state: unknown) => (state as HistoryState | undefined)?.__TSR_index ?? 0

/** A click that means "go there", not "open it in another tab". */
export const isPlainClick = (event: MouseEvent) =>
  event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey

/** Notes where the history stands; the frame calls it as the address changes. */
export function noteRemotePage(state: unknown, pathname: string): void {
  pages.set(stepOf(state), pathname)
}

/** The page one step back, when this tab knows it. */
export function previousRemotePage(state: unknown): string | undefined {
  return pages.get(stepOf(state) - 1)
}

/**
 * Goes up to a page's parent. When that is where the person came from it is a step back, so the
 * browser's and Android's Back do not return to the page just left; otherwise it takes its place.
 */
export function useRemoteBack(): (to: string) => void {
  const router = useRouter()
  return (to) => {
    if (previousRemotePage(router.history.location.state) === to) router.history.back()
    else void router.navigate({ to, replace: true })
  }
}
