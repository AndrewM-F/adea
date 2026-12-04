import {
  appIconLabels,
  appIconSrc,
  appIconVariants,
  isAppIconVariant,
  type AppIconVariant,
} from '@adea-ai/app-ui/lib/app-icon'
import { ToggleGroup, ToggleGroupItem } from '@adea-ai/ui/components/ui/toggle-group'
import { Tooltip, TooltipContent, TooltipTrigger } from '@adea-ai/ui/components/ui/tooltip'
import { SettingsRow } from '@adea-ai/ui/components/composites/settings'
import { notifyError, notifyWarning } from '@adea-ai/app-ui/lib/notify'
import { For } from 'solid-js'

/**
 * The Settings row for the Dock and desktop icon colourway (desktop only). It
 * never changes the icon drawn inside the app, which follows light and dark
 * appearance. The pick only counts once `save` reports it persisted: a failed
 * save keeps its error, puts the Dock back, and never reads as saved.
 * `apply` asks the shell to change the Dock icon as the option is clicked;
 * false means the shell could not change it.
 */
export function AppIconSetting(props: {
  value: AppIconVariant
  /** Resolves true only when the pick was persisted; never rejects. */
  save(variant: AppIconVariant): Promise<boolean>
  apply(variant: AppIconVariant): Promise<boolean>
}) {
  let request = 0
  // Outcomes are toasts, so the row keeps its height.
  const choose = async (variant: AppIconVariant) => {
    const current = ++request
    // The Dock follows the click at once; saving the pick does not hold it up.
    const [applied, persisted] = await Promise.all([
      props.apply(variant).catch(() => false),
      props.save(variant),
    ])
    if (current !== request) return
    if (!persisted) {
      notifyError('Could not save the app icon.', { key: 'app-icon' })
      // The Dock shows what is saved, not a pick that did not stick.
      void props.apply(props.value).catch(() => false)
      return
    }
    if (!applied) notifyWarning('Could not change the Dock icon.', { key: 'app-icon' })
  }
  return (
    <SettingsRow label="App icon">
      <ToggleGroup
        aria-label="App icon"
        variant="outline"
        value={props.value}
        // Pressing the selected icon again would clear the group; an icon always stays chosen.
        onChange={(value: string | null) => {
          if (isAppIconVariant(value)) void choose(value)
        }}
      >
        <For each={appIconVariants}>
          {(variant) => (
            // Each choice is a picture alone: its tip names it, as every icon-only control does.
            <Tooltip>
              <TooltipTrigger
                as={ToggleGroupItem}
                value={variant}
                aria-label={appIconLabels[variant]}
                size="icon-2xl"
              >
                <img src={appIconSrc(variant)} alt="" class="size-10" />
              </TooltipTrigger>
              <TooltipContent>{appIconLabels[variant]}</TooltipContent>
            </Tooltip>
          )}
        </For>
      </ToggleGroup>
    </SettingsRow>
  )
}
