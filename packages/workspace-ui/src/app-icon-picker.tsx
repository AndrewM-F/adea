import {
  appIconLabels,
  appIconSrc,
  appIconVariants,
  isAppIconVariant,
  type AppIconVariant,
} from '@adea-ai/app-ui/lib/app-icon'
import { ToggleGroup, ToggleGroupItem } from '@adea-ai/ui/components/ui/toggle-group'
import { SettingsRow } from '@adea-ai/ui/components/composites/settings'
import { Alert, AlertDescription } from '@adea-ai/ui/components/ui/alert'
import { createSignal, For, Show } from 'solid-js'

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
  const [outcome, setOutcome] = createSignal<'error' | 'idle' | 'not-applied'>('idle')
  let request = 0
  const choose = async (variant: AppIconVariant) => {
    const current = ++request
    setOutcome('idle')
    // The Dock follows the click at once; saving the pick does not hold it up.
    const [applied, persisted] = await Promise.all([
      props.apply(variant).catch(() => false),
      props.save(variant),
    ])
    if (current !== request) return
    if (!persisted) {
      setOutcome('error')
      // The Dock shows what is saved, not a pick that did not stick.
      void props.apply(props.value).catch(() => false)
      return
    }
    setOutcome(applied ? 'idle' : 'not-applied')
  }
  return (
    <SettingsRow label="App icon">
      <div class="flex flex-col gap-2">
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
              <ToggleGroupItem value={variant} aria-label={appIconLabels[variant]} size="icon-2xl">
                <img src={appIconSrc(variant)} alt="" class="size-10" />
              </ToggleGroupItem>
            )}
          </For>
        </ToggleGroup>
        <Show when={outcome() === 'not-applied'}>
          <Alert role="status">
            <AlertDescription>Could not change the Dock icon.</AlertDescription>
          </Alert>
        </Show>
        <Show when={outcome() === 'error'}>
          <Alert variant="destructive" role="alert">
            <AlertDescription>Could not save the app icon.</AlertDescription>
          </Alert>
        </Show>
      </div>
    </SettingsRow>
  )
}
