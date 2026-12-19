// This observes private candidate bytes; it never authorizes release or asserts OS trust.
//
// The implementation lives in the host module scripts/desktop/smoke-github-preview.ts, where its
// IO runs on Effect; this entry only runs `main`.
import { main } from '../../../scripts/desktop/smoke-github-preview.ts'

await main(process.argv.slice(2), process.env)
