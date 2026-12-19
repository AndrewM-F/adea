// Builds the single UI the desktop shell serves: the web app's TanStack Start
// SPA output (`apps/web/dist-desktop/client`). There is no desktop-only client
// build. The cloud origin is validated against the canonical `cloud-config.ts`
// value and injected into the web build, so every origin consumer in the
// desktop lane derives from one literal.
//
// The implementation lives in the host module scripts/desktop/client.ts, where its IO runs on
// Effect; the desktop shell never imports Effect, so this entry only runs `main`.
import { main } from '../../../scripts/desktop/client.ts'

await main(process.env)
