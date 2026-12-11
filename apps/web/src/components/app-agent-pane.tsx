import type { AppAgentPaneLoader, AppAgentPaneProps } from '@adea-ai/app-sdk/define'
import { AppHostProvider, type AppHost } from '@adea-ai/app-sdk/host'
import type { DevRuntimeService } from '@adea-ai/dev-view/platform'
import { createComponent, type JSX } from '@solidjs/web'
import { createEffect, createSignal, Errored, lazy, Loading, Show, type Component } from 'solid-js'

import { readAgentSessionRecord } from '../lib/agent-session-read'

const components = new WeakMap<AppAgentPaneLoader, Component<AppAgentPaneProps>>()

function view(loader: AppAgentPaneLoader) {
  const existing = components.get(loader)
  if (existing) return existing
  const component = lazy(() => loader().then((resolved) => ({ default: resolved })))
  components.set(loader, component)
  return component
}

export function AppAgentPane(props: {
  load: AppAgentPaneLoader
  host: AppHost
  target: AppAgentPaneProps
}) {
  return (
    <AppHostProvider host={props.host}>
      <Errored fallback={() => undefined}>
        <Loading fallback={undefined}>
          {createComponent(view(props.load), {
            get projectId() {
              return props.target.projectId
            },
            get runtimeSessionId() {
              return props.target.runtimeSessionId
            },
          })}
        </Loading>
      </Errored>
    </AppHostProvider>
  )
}

/** Agent threads only show local previews when the host confirms the session's project. */
export function AppAgentPaneForSession(props: {
  runtime: Pick<DevRuntimeService, 'execute' | 'preferenceScope'>
  runtimeSessionId: string
  render: (target: AppAgentPaneProps) => JSX.Element
}) {
  const [target, setTarget] = createSignal<AppAgentPaneProps>()
  createEffect(
    () => [props.runtime, props.runtime.preferenceScope?.(), props.runtimeSessionId] as const,
    ([runtime, scope, runtimeSessionId]) => {
      setTarget(undefined)
      if (!scope) return
      let active = true
      void readAgentSessionRecord(runtime, scope, runtimeSessionId).then(
        (session) => {
          if (active && session.projectId)
            setTarget({ projectId: session.projectId, runtimeSessionId })
        },
        () => {}
      )
      return () => {
        active = false
      }
    }
  )
  return (
    <Show when={target()} keyed>
      {props.render}
    </Show>
  )
}
