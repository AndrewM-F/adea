import { Sparkles } from '@lucide/solid'
import { createEffect, createSignal, Show } from 'solid-js'

import { mirroredIconUrl } from './mirrored-icon'

export function PluginLogo(props: { iconKey?: string; iconUrl?: string; name: string }) {
  const [failed, setFailed] = createSignal(false)
  let timeout: ReturnType<typeof setTimeout> | null = null
  const source = () => mirroredIconUrl(props.iconUrl)
  const clearFallbackTimer = () => {
    if (timeout) {
      clearTimeout(timeout)
      timeout = null
    }
  }

  createEffect(source, (current) => {
    setFailed(false)
    clearFallbackTimer()
    if (current) {
      timeout = setTimeout(() => setFailed(true), 5_000)
    }
    return clearFallbackTimer
  })

  return (
    <span aria-hidden="true" class="plugin-logo" data-plugin-name={props.name}>
      <Show
        when={source() && !failed()}
        fallback={<span class="plugin-logo__fallback">{initials(props.name) || <Sparkles />}</span>}
      >
        <img
          alt=""
          src={source()}
          loading="lazy"
          decoding="async"
          fetchpriority="low"
          referrerpolicy="no-referrer"
          onError={() => {
            clearFallbackTimer()
            setFailed(true)
          }}
          onLoad={clearFallbackTimer}
        />
      </Show>
    </span>
  )
}

function initials(name: string): string {
  return name
    .trim()
    .split(/\s+/u)
    .filter(Boolean)
    .slice(0, 2)
    .map((part) => part[0]?.toLocaleUpperCase() ?? '')
    .join('')
}
