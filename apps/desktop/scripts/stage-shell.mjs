// Inputs the Electrobun `copy` stage (shell/electrobun.config.ts) packages
// beside the client, staged before every shell build.
import { spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const desktopRoot = dirname(dirname(fileURLToPath(import.meta.url)))
export const shellRoot = join(desktopRoot, 'shell')

export function stageShellBuildInputs(env = process.env) {
  // The Dev Runtime terminal sidecar is a bundled component (M10 #185): bundle
  // its entry into the directory the copy stage carries into the app, so the
  // packaged component manifest resolves the real sidecar artifact
  // (shell/scripts/packaged-install.ts).
  const sidecar = spawnSync(
    'bun',
    [
      'build',
      'src/dev-runtime/terminal/sidecar/entry.ts',
      '--outdir',
      'build/sidecar-dist',
      '--target=bun',
      '--minify',
    ],
    { cwd: shellRoot, stdio: 'inherit', env }
  )
  if (sidecar.status !== 0) throw new Error('The terminal sidecar bundle failed')
  // The framework's post-exit update helper (run by shell/src/bun/index.ts).
  mkdirSync(join(shellRoot, 'build'), { recursive: true })
  copyFileSync(
    createRequire(join(desktopRoot, 'package.json')).resolve(
      '@adea-ai/app-framework/update-helper.js'
    ),
    join(shellRoot, 'build', 'update-helper.js')
  )
}
