import frameScript from 'sim:frame-bootstrap'
import { createSimHostWorker } from './sim-host-worker'
import { createSimWorkerComposition } from './sim-worker-composition'
import { openSimAuthorityStores } from './sim-worker-authority'

// The hosted Agent Sim Worker's entry. The build embeds the public bootstrap as text; the
// deployment supplies the R2 export, the origins and the `SIM_AUTHORITY` Service Binding.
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
    openStores: openSimAuthorityStores,
  })
)
