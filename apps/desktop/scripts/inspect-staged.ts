// release:inspect: the framework's staged payload check (exactly the configured
// assets, an installer that embeds the staged archive) plus Adea's bundle
// contents gate.
//
// The implementation lives in the host module scripts/desktop/inspect-staged.ts, where its IO
// runs on Effect; this entry only runs `main`.
import { main } from '../../../scripts/desktop/inspect-staged.ts'

await main(process.argv.slice(2), process.env)
