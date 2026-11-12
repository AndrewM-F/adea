// Installs an "Adea (Dev)" launcher in /Applications, so the live development
// desktop opens from Spotlight, Launchpad or the Dock like any other app.
// Opening it runs `bun run desktop:live` in this checkout (the Vite dev server
// and the shell); quitting the Adea (Dev) window stops both. Output goes to
// ~/Library/Logs/Adea Live.log.
//
//   bun run desktop:live:install            # the hosted cloud (https://octy.ink)
//   bun run desktop:live:install --local    # the local web dev server
import { spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

if (process.platform !== 'darwin') {
  console.error('desktop:live:install is macOS-only')
  process.exit(1)
}

const here = dirname(fileURLToPath(import.meta.url))
const repositoryRoot = dirname(dirname(dirname(here)))
const local = process.argv.includes('--local')
const app = join(process.env.ADEA_LIVE_APP_DIR ?? '/Applications', 'Adea (Dev).app')
const contents = join(app, 'Contents')

rmSync(app, { recursive: true, force: true })
mkdirSync(join(contents, 'MacOS'), { recursive: true })
mkdirSync(join(contents, 'Resources'), { recursive: true })

const quote = (value) => `'${value.replaceAll("'", `'\\''`)}'`
const log = join(homedir(), 'Library', 'Logs', 'Adea Live.log')
// A login shell, so the launcher finds bun on the same PATH as a terminal.
writeFileSync(
  join(contents, 'MacOS', 'adea-dev'),
  `#!/bin/zsh -l
osascript -e 'display notification "Starting the live dev desktop. The window opens in about a minute." with title "Adea (Dev)"' >/dev/null 2>&1 &
cd ${quote(repositoryRoot)} || exit 1
exec bun run desktop:live${local ? '' : ' --hosted'} >> ${quote(log)} 2>&1
`
)
chmodSync(join(contents, 'MacOS', 'adea-dev'), 0o755)

// The launcher has no window of its own (LSUIElement): the Dock shows the
// Adea (Dev) app it starts.
writeFileSync(
  join(contents, 'Info.plist'),
  `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0">
<dict>
  <key>CFBundleName</key><string>Adea (Dev)</string>
  <key>CFBundleDisplayName</key><string>Adea (Dev)</string>
  <key>CFBundleIdentifier</key><string>dev.adea.desktop.live.launcher</string>
  <key>CFBundleExecutable</key><string>adea-dev</string>
  <key>CFBundleIconFile</key><string>AppIcon</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleVersion</key><string>1</string>
  <key>LSUIElement</key><true/>
</dict>
</plist>
`
)

// The violet colourway, the same icon the live app uses.
const violet = join(repositoryRoot, 'apps/desktop/shell/resources/app-icons/violet.png')
const iconset = join(contents, 'Resources', 'AppIcon.iconset')
mkdirSync(iconset, { recursive: true })
for (const size of [16, 32, 128, 256, 512]) {
  for (const [scale, suffix] of [
    [1, ''],
    [2, '@2x'],
  ]) {
    const pixels = String(Math.min(size * scale, 512))
    const out = join(iconset, `icon_${size}x${size}${suffix}.png`)
    spawnSync('sips', ['-z', pixels, pixels, violet, '--out', out], { stdio: 'ignore' })
  }
}
spawnSync('iconutil', ['-c', 'icns', iconset, '-o', join(contents, 'Resources', 'AppIcon.icns')])
rmSync(iconset, { recursive: true, force: true })

console.log(`Installed ${app} (${local ? 'local' : 'hosted'} cloud). Logs: ${log}`)
