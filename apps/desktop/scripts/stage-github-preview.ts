// Private staging only. This neither publishes nor qualifies an installer as OS-trusted.
//
// The implementation lives in the host module scripts/desktop/stage-github-preview.ts, where its
// IO runs on Effect; this entry only runs `main`.
import { main } from '../../../scripts/desktop/stage-github-preview.ts'

await main(process.argv.slice(2), process.env)
