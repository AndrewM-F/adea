/**
 * Adea's pinned SDK subset uses this copy of Electrobun 2.0.1's `app.on`
 * implementation from api/sdks/main/index.ts. Keeping the bridge branch here
 * preserves the entrypoint's main-process and supported bridge behavior while
 * using the same vendored event emitter as the native SDK modules.
 */
export type ElectrobunEventEmitter = {
  on(name: string, listener: (event: { data: unknown }) => void): unknown
}

export type ElectrobunBridge = {
  on(name: string, listener: (payload: unknown) => void): () => void
} | null

export type AdeaElectrobunApp = Readonly<{
  on(name: 'open-url', handler: (payload: { url?: unknown }) => void): () => void
}>

export function createAdeaElectrobunApp(
  emitter: ElectrobunEventEmitter,
  bridge: ElectrobunBridge
): AdeaElectrobunApp {
  return {
    on(name, handler) {
      if (bridge) {
        return bridge.on(name, handler as (payload: unknown) => void)
      }
      emitter.on(name, (event) => handler(event.data as { url?: unknown }))
      return () => {}
    },
  }
}
