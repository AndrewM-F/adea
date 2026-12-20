import { Button } from '@adea-ai/ui/components/ui/button'
import { createNoticeToast } from '@adea-ai/app-ui/lib/notify'
import {
  LEAD_TURN_SPEND_CAP_COPY,
  LEAD_TURN_SPEND_SETTINGS_SECTION,
} from './lead-turn-presentation'
import { settingsSectionHash } from './settings-section'

/** Opens Settings › Octy, where the lead's model and who pays for it are chosen. */
export function openLeadTurnSpendSettings(): void {
  const hash = settingsSectionHash(LEAD_TURN_SPEND_SETTINGS_SECTION)
  if (globalThis.location && globalThis.location.hash !== hash) globalThis.location.hash = hash
}

/**
 * A turn the spend cap refused says so in a toast, with the way to change what it runs on and who
 * pays: never a line inside the card, and never the machine's code (Dec 20 omarchy run).
 */
export function LeadTurnSpendCapToast(props: { shown: boolean; workspaceId: string }) {
  createNoticeToast(() => (props.shown ? LEAD_TURN_SPEND_CAP_COPY : null), {
    key: `lead-turn-spend:${props.workspaceId}`,
    tone: 'error',
    action: () => (
      <Button size="xs" variant="outline" onClick={openLeadTurnSpendSettings}>
        Octy settings
      </Button>
    ),
  })
  return null
}
