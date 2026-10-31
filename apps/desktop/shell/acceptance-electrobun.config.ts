// This config is selected only by a separate acceptance build. The normal
// release config never names the generated acceptance worker entry.
import production from './electrobun.config'

export default {
  ...production,
  build: {
    ...production.build,
    bun: { entrypoint: 'src/bun/acceptance.generated.ts' },
  },
}
