/**
 * The services built-in apps read from their host. Declared here, once, by augmenting the SDK's
 * `AppServices`; the shell fills them (apps/web workspace-navigation.tsx `appHostFor`).
 */
import type { DevRuntimeService } from '@adea-ai/dev-view/platform'

declare module '@adea-ai/app-sdk/host' {
  interface AppServices {
    /** Projects, terminals, files and harnesses on this machine (desktop only). */
    devRuntime: DevRuntimeService
  }
}

export type { DevRuntimeService }
