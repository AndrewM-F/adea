import { useService } from '@adea-ai/app-sdk/host'
import { useWidgetFrame } from '@adea-ai/app-sdk/shell'
import { Button } from '@adea-ai/ui/components/ui/button'
import {
  Empty,
  hiddenItems,
  Rows,
  ToneBar,
  toneSummary,
} from '@adea-ai/workspace-ui/home-widget-kit'
import { Show } from 'solid-js'

import '../services'

/** Home's Pull requests card: the open pull requests across the forges the person connected. */
export function PullRequestsWidget() {
  const home = useService('home')
  const frame = useWidgetFrame()
  const rows = () => home?.data?.pullRequests
  const open = () => home?.open('source-control')
  frame.header(() => ({
    count: rows()?.length,
    hidden: hiddenItems(rows()?.length ?? 0, frame.rows()),
    opens: 'Source control',
    onOpen: open,
    pending: home?.pending.includes('pull-requests'),
  }))
  return (
    <Show
      when={!home?.data?.pullRequestsDisconnected}
      fallback={
        <div class="flex min-w-0 items-center gap-2">
          <Empty>Not connected</Empty>
          <Button class="ms-auto" size="xs" variant="outline" onClick={open}>
            Connect
          </Button>
        </div>
      }
    >
      <Show when={rows()?.length}>
        <ToneBar rows={rows()!} label={toneSummary(rows()!)} />
      </Show>
      <Rows
        rows={rows()}
        visible={frame.rows()}
        empty={
          home?.data?.pullRequestsUnavailable
            ? 'Couldn’t load pull requests'
            : 'No open pull requests'
        }
        onOpen={(row) => home?.openRow('pull-requests', row)}
      />
    </Show>
  )
}
