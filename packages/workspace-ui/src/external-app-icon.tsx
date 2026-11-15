import { Show } from 'solid-js'

export type ExternalAppChoice = Readonly<{ id: string; label: string; icon?: string }>

/**
 * The icon of an app on this computer (an editor, a terminal app), drawn beside its name wherever
 * the app hands work to it. The desktop shell reads the icon from the installed app; an app with
 * none, and the web, draw nothing.
 */
export function ExternalAppIcon(props: { app: ExternalAppChoice | undefined }) {
  return (
    <Show when={props.app?.icon}>
      {(icon) => (
        <img src={icon()} alt="" class="size-5 shrink-0" data-external-app-icon={props.app?.id} />
      )}
    </Show>
  )
}
