import { render } from '@solidjs/web'
import { Button } from '@adea-ai/ui/components/ui/button'

// The actual published button reads the product document's live theme tokens.
const root = document.createElement('div')
root.id = 'appearance-action-probe'
root.className = 'bg-background'
const panel = document.querySelector('[data-appearance-editor]')
if (!panel) throw new Error('Appearance editor must be mounted before the action probe')
// The editor ends in a sticky Save/Cancel bar whose negative bottom margin bleeds
// through the host panel's padding. Anything appended after it sits under the bar,
// which is not a layout the product renders, so the probe goes in before the bar.
const actions = panel.querySelector(':scope > .sticky')
if (actions) panel.insertBefore(root, actions)
else panel.append(root)
render(() => <Button variant="destructive">Destructive action probe</Button>, root)
