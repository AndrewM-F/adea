import frameScript from 'sim:frame-bootstrap'
import { createSimHostWorker } from './sim-host-worker'
import { createSimWorkerComposition } from './sim-worker-composition'
import { openSimPostgresStores } from './sim-worker-postgres'

// A dedicated entry only; no app route or deployment points here. The build embeds the public
// bootstrap as text. Bindings and origins are supplied by a separately authorized deployment.
export default createSimHostWorker(
  createSimWorkerComposition({
    contract: {
      assetPrefix: '/assets/agent-sim/',
      entryFiles: {
        hq: 'engine.js',
        'room-designer': 'room-designer.js',
        'character-designer': 'character-designer.js',
      },
    },
    frameScript,
    openStores: openSimPostgresStores,
  })
)
