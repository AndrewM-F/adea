import { ActionButton } from '@adea-ai/ui/components/composites/action-button'
import { ToolbarButton } from '@adea-ai/ui/components/ui/toolbar'
import type { ComponentProps, JSX } from '@solidjs/web'

/**
 * An `ActionButton` (tooltip, busy state) that takes part in its `Toolbar`'s arrow keys. A menu
 * trigger joins the same way, `<DropdownMenuTrigger as={ToolbarActionButton} tooltip="More">`,
 * since the trigger's `as` leaves no room for ToolbarButton's own. Render it only inside a Toolbar.
 */
export function ToolbarActionButton(
  props: Omit<ComponentProps<typeof ActionButton>, 'as'>
): JSX.Element {
  return <ToolbarButton {...props} as={ActionButton} />
}
