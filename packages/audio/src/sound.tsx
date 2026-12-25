import { Music, Music2 } from '@lucide/solid'
import { createContext, createSignal, onSettled, useContext, type ParentProps } from 'solid-js'
import { soundController, type MusicOptions } from './controller'
import { musicForScene } from './scene-music'
import type { MusicId } from './config'
import { ActionButton } from '@adea-ai/ui/components/composites/action-button'

export type SoundContextValue = {
  controller: typeof soundController
  ready: boolean
  musicMuted: boolean
  toggleMusicMute: () => void
  playMusic: (id: MusicId, options?: MusicOptions) => void
}

const SoundContext = createContext<SoundContextValue | null>(null)

export function SoundProvider(props: ParentProps) {
  const [musicMuted, setMusicMuted] = createSignal(false)
  const [ready, setReady] = createSignal(false)

  onSettled(() => {
    let mounted = true
    queueMicrotask(() => {
      if (mounted) setMusicMuted(soundController.musicMuted)
    })

    // A browser's user activation is sticky: once one gesture has unlocked playback, later plays
    // need none, so the listeners go after the first instead of running on every key and click.
    const removeGestureListeners = () => {
      window.removeEventListener('pointerdown', onGesture, { capture: true })
      window.removeEventListener('keydown', onGesture, { capture: true })
      window.removeEventListener('touchstart', onGesture, { capture: true })
    }
    function onGesture() {
      removeGestureListeners()
      void soundController.unlock().then(() => {
        if (mounted) setReady(true)
      })
    }
    window.addEventListener('pointerdown', onGesture, { capture: true })
    window.addEventListener('keydown', onGesture, { capture: true })
    window.addEventListener('touchstart', onGesture, { capture: true })
    if (new URLSearchParams(window.location.search).has('debug')) {
      ;(window as unknown as { __agentHqSound?: typeof soundController }).__agentHqSound =
        soundController
    }
    return () => {
      mounted = false
      removeGestureListeners()
    }
  })

  // A Solid provider reads its value once, so the context is one object whose fields read the
  // signals: a consumer such as MusicToggle sees every later mute and unlock, not the first value.
  const value: SoundContextValue = {
    controller: soundController,
    get ready() {
      return ready()
    },
    get musicMuted() {
      return musicMuted()
    },
    toggleMusicMute: () => setMusicMuted(soundController.toggleMusicMute()),
    playMusic: (id, options) => soundController.playMusic(id, options),
  }

  return <SoundContext value={value}>{props.children}</SoundContext>
}

export function useSound(): SoundContextValue {
  const value = useContext(SoundContext)
  if (!value) throw new Error('useSound must be used within <SoundProvider>')
  return value
}

/**
 * The sound context when one exists, `null` otherwise. Hosts that render
 * shared components outside a `<SoundProvider>` (tests, alternate shells, a
 * dialog tree mounted before the app providers) read this instead of letting
 * `useSound`'s guard throw during render and tear down the whole host tree —
 * the settings dialog's soundtrack row white-screened the app that way when
 * the "Input & notifications" section mounted `<MusicToggle />` unprovided.
 */
export function useOptionalSound(): SoundContextValue | null {
  return useContext(SoundContext)
}

/** Plays the scene's music shortly after the calling owner settles; `sceneId` is read once. */
export function useSceneMusic(sceneId: string | null | undefined): void {
  onSettled(() => {
    const timeout = window.setTimeout(() => {
      soundController.playMusic(musicForScene(sceneId))
    }, 1500)
    return () => window.clearTimeout(timeout)
  })
}

function MusicButton(props: { muted: boolean; onToggle: () => void }) {
  return (
    <ActionButton
      type="button"
      tooltip={props.muted ? 'Unmute music' : 'Mute music'}
      // One name for both states: `aria-pressed` says whether it is muted.
      aria-label="Mute music"
      aria-pressed={props.muted ? 'true' : 'false'}
      onClick={() => props.onToggle()}
      variant={props.muted ? 'outline' : 'default'}
      size="icon-lg"
    >
      {props.muted ? (
        <Music class="size-5" aria-hidden="true" />
      ) : (
        <Music2 class="size-5" aria-hidden="true" />
      )}
    </ActionButton>
  )
}

export function MusicToggle() {
  const context = useOptionalSound()
  if (context) {
    return <MusicButton muted={context.musicMuted} onToggle={context.toggleMusicMute} />
  }
  // No provider: drive the singleton controller directly so the control stays
  // honest and operable instead of throwing during render. The mute state
  // lives on the controller, so the button only needs to mirror it.
  const [unprovidedMuted, setUnprovidedMuted] = createSignal(soundController.musicMuted)
  return (
    <MusicButton
      muted={unprovidedMuted()}
      onToggle={() => setUnprovidedMuted(soundController.toggleMusicMute())}
    />
  )
}
