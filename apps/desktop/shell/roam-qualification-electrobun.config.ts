// Selected only in a fresh, isolated no-launch qualification checkout. Ordinary
// dev, acceptance, and shipping configurations never import this overlay.
import { existsSync } from 'node:fs'
import production from './electrobun.config'

export default {
  ...production,
  app: {
    ...production.app,
    name: 'AdeaRoamQualification',
    identifier: 'dev.adea.desktop.roam-qualification',
    urlSchemes: [],
  },
  build: {
    ...production.build,
    copy: {
      ...production.build.copy,
      'build/roam-runtime': 'roam-runtime',
      ...(existsSync('build/roam-package') ? { 'build/roam-package': 'roam-package' } : {}),
    },
  },
}
