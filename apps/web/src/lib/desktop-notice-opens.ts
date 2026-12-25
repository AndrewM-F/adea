// Where a clicked system notice opens: the desktop shell holds the place
// (apps/desktop/shell/src/notifications/desktop-notices.ts) and announces it; the window takes it
// once, also when it comes up after the click.
import type { NoticeOpenTarget, NoticeOpensService } from '@adea-ai/workspace-ui/platform'
import { invoke, listen } from './desktop-bridge'

const EVENT = 'desktop-notice-open'

export function createNoticeOpens(shell: {
  invoke: (command: string) => Promise<unknown>
  listen: (event: string, handler: () => void) => Promise<() => void>
}): NoticeOpensService {
  return Object.freeze({
    watch(open: (target: NoticeOpenTarget) => void) {
      let stopped = false
      let unlisten: (() => void) | undefined
      const take = () =>
        void shell
          .invoke('desktop_notice_open_take')
          .then((target) => {
            if (target && !stopped) open(target as NoticeOpenTarget)
          })
          .catch(() => undefined)
      void shell
        .listen(EVENT, take)
        .then((dispose) => {
          if (stopped) return dispose()
          unlisten = dispose
          take()
        })
        .catch(() => undefined)
      return () => {
        stopped = true
        unlisten?.()
      }
    },
  })
}

export const desktopNoticeOpens = createNoticeOpens({ invoke, listen })
