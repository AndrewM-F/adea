import { createSignal } from 'solid-js'
import { Button } from '@adea-ai/ui/components/ui/button'
import {
  ItemDescription,
  ItemGroup,
  ItemGroupEntry,
  ItemTitle,
} from '@adea-ai/ui/components/ui/item'
import { Switch as Toggle } from '@adea-ai/ui/components/ui/switch'
import { notifyError } from '@adea-ai/app-ui/lib/notify'
import { createAsyncResource } from '@adea-ai/state/async-resource'

import { browserSavesData, chooseLessData, sizeLabel, usesLessData } from '../../../lib/data-use'
import { offlineStore } from '../../../lib/offline/current'
import { useAction } from '../dev-session-status'
import { RemotePage, RemoteSection } from '../shell/remote-page'

/** What Octy downloads and what it keeps on this device to open without a network. */
export function DataPage() {
  const [less, setLess] = createSignal(usesLessData())
  const [kept, { refetch }] = createAsyncResource(() => offlineStore().answersSize())
  const [asked, setAsked] = createSignal(false)
  const action = useAction('Could not delete the offline copies. Try again.', 'octy-offline-copies')
  const followsBrowser = browserSavesData()

  function choose(on: boolean) {
    try {
      chooseLessData(on)
      setLess(on)
    } catch {
      notifyError('This browser did not keep that choice', { key: 'octy-less-data' })
    }
  }

  return (
    <RemotePage title="Data and storage" back="/settings">
      <RemoteSection title="Mobile data">
        <ItemGroup listLabel="Mobile data">
          <ItemGroupEntry
            size="lg"
            trailing={
              <Toggle
                checked={less()}
                disabled={followsBrowser}
                onChange={choose}
                aria-label="Use less data"
                children={false}
              />
            }
          >
            <ItemTitle>Use less data</ItemTitle>
            <ItemDescription>
              {followsBrowser
                ? 'On, because this browser saves data'
                : 'Lists refresh less often, and pages load only when opened'}
            </ItemDescription>
          </ItemGroupEntry>
        </ItemGroup>
      </RemoteSection>
      <RemoteSection title="On this device">
        <ItemGroup listLabel="On this device">
          <ItemGroupEntry
            size="lg"
            trailing={
              <Button
                type="button"
                variant={asked() ? 'destructive' : 'outline'}
                size="sm"
                touchTarget="comfortable"
                aria-label={asked() ? 'Confirm: delete offline copies' : 'Delete offline copies'}
                disabled={action.busy() || !kept.latest}
                onBlur={() => setAsked(false)}
                onClick={() => {
                  if (!asked()) {
                    setAsked(true)
                    return
                  }
                  void action.run(async () => {
                    await offlineStore().dropAnswers(() => true)
                    setAsked(false)
                    refetch()
                  })
                }}
              >
                {asked() ? 'Delete now' : 'Delete'}
              </Button>
            }
          >
            <ItemTitle>Offline copies</ItemTitle>
            <ItemDescription>
              {kept.latest === undefined ? 'Checking' : sizeLabel(kept.latest)}
            </ItemDescription>
          </ItemGroupEntry>
        </ItemGroup>
        <p class="text-muted-foreground text-xs">
          Lists and conversations you opened, encrypted, for up to 30 days. Drafts and unsent
          messages stay when you delete them.
        </p>
      </RemoteSection>
    </RemotePage>
  )
}
