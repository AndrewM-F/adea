import { Type } from '@lucide/solid'

import { LinkList, LinkRow } from '../link-row'
import { RemotePage } from '../shell/remote-page'

const follows = (query: string) => (window.matchMedia(query).matches ? 'On' : 'Off')

/** What Octy sets itself (text size), and what it takes from the device. */
export function AccessibilityPage() {
  return (
    <RemotePage title="Accessibility" back="/settings">
      <LinkList label="Accessibility">
        <LinkRow
          to="/settings/appearance"
          icon={<Type aria-hidden="true" />}
          title="Text size and typefaces"
          description="In Appearance"
        />
      </LinkList>
      <dl class="mt-6 flex flex-col gap-3 text-sm">
        <div class="flex justify-between gap-4">
          <dt>Reduce motion</dt>
          <dd class="text-muted-foreground">{follows('(prefers-reduced-motion: reduce)')}</dd>
        </div>
        <div class="flex justify-between gap-4">
          <dt>More contrast</dt>
          <dd class="text-muted-foreground">{follows('(prefers-contrast: more)')}</dd>
        </div>
      </dl>
      <p class="text-muted-foreground mt-3 text-xs">
        Octy follows these from your device. Change them in its settings.
      </p>
    </RemotePage>
  )
}
