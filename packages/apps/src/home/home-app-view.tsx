import { useAppHost } from '@adea-ai/app-sdk/host'
import { widgetContributions } from '@adea-ai/app-sdk/registry'
import { AppView } from '@adea-ai/app-sdk/shell'
import { HomeView } from '@adea-ai/workspace-ui/home-view'
import { WidgetPlaceholder, type HomeWidgetEntry } from '@adea-ai/workspace-ui/home-widget-kit'
import { createMemo, Show } from 'solid-js'

import '../services'

/** Home, with a card for every widget an app contributes, each under its own app's host. */
export function HomeAppView() {
  const host = useAppHost()
  const home = () => host.services.home
  const widgets = createMemo((): readonly HomeWidgetEntry[] =>
    widgetContributions().map((widget) => ({
      id: widget.key,
      title: widget.title,
      icon: widget.icon,
      defaultShown: widget.defaultShown,
      defaultColumn: widget.defaultColumn,
      body: () => (
        <Show when={home()?.hostFor(widget.app.id)} keyed>
          {(appHost) => (
            <AppView
              app={widget.app}
              host={appHost}
              view={`widget:${widget.id}`}
              load={widget.body}
              loading={() => <WidgetPlaceholder />}
            />
          )}
        </Show>
      ),
    }))
  )
  return <HomeView widgets={widgets()} userName={home()?.userName} setup={home()?.setup} />
}
