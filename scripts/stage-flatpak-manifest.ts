import { copyFile, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

type PortableAsset = Readonly<{ name: string; size: number; sha256: string }>
type ReleaseMetadata = Readonly<{ channel?: string; publishedAt?: string }>

const applicationId = 'dev.adea.desktop'
const appFiles = ['adea-flatpak', 'private-xwayland.c', 'dev.adea.desktop.desktop'] as const
const dependencyFiles = ['install-ayatana-libraries', 'libxcb-pathname-only.patch'] as const
const metadataFile = `${applicationId}.metainfo.xml`

function appStreamMetadata(version: string, { channel, publishedAt }: ReleaseMetadata) {
  const timestamp = typeof publishedAt === 'string' ? new Date(publishedAt) : undefined
  const date =
    timestamp && Number.isFinite(timestamp.getTime()) && timestamp.toISOString() === publishedAt
      ? ` date="${publishedAt.slice(0, 10)}"`
      : ''
  const type = channel === 'daily' ? ' type="development"' : ''
  return `<?xml version="1.0" encoding="UTF-8"?>
<component type="desktop-application">
  <id>${applicationId}</id>
  <metadata_license>CC0-1.0</metadata_license>
  <project_license>Apache-2.0</project_license>
  <name>Adea</name>
  <summary>Desktop workspace for local coding agents</summary>
  <description>
    <p>Work with local coding agents and review their conversations from a desktop workspace.</p>
    <p>Open a project, use its terminal, or select a connected machine to run workspace tasks.</p>
  </description>
  <developer id="dev.adea"><name>Adea</name></developer>
  <url type="homepage">https://adea.dev/</url>
  <url type="bugtracker">https://gitlab.com/adea-ai/ade/adea/-/issues</url>
  <launchable type="desktop-id">${applicationId}.desktop</launchable>
  <releases><release version="${version}"${type}${date}/></releases>
</component>
`
}

/** Stage the Wayland build recipe. The release payload is still verified by Flatpak Builder. */
export async function stageFlatpakManifest(
  target: string,
  recipeDirectory: string,
  releaseBase: string,
  tag: string,
  asset: PortableAsset,
  metadata: ReleaseMetadata = {}
) {
  if (
    !/^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(tag) ||
    asset.name !== `Adea-${tag}-linux-x64.tar.zst` ||
    !Number.isSafeInteger(asset.size) ||
    asset.size < 1 ||
    !/^[a-f0-9]{64}$/.test(asset.sha256)
  ) {
    throw new Error('Expected an exact Adea Linux x64 release asset')
  }

  const base = new URL(releaseBase)
  if (base.protocol !== 'https:' || base.username || base.password || base.search || base.hash) {
    throw new Error('Expected an HTTPS release base without credentials, query, or fragment')
  }
  const url = new URL(`${tag}/${asset.name}`, base).href
  const dependencies: unknown = JSON.parse(
    await readFile(join(recipeDirectory, 'modules.json'), 'utf8')
  )
  if (!Array.isArray(dependencies)) throw new Error('Expected Flatpak dependency modules')

  const manifest = {
    'app-id': applicationId,
    runtime: 'org.gnome.Platform',
    'runtime-version': '50',
    sdk: 'org.gnome.Sdk',
    command: 'adea',
    'finish-args': [
      '--share=network',
      '--share=ipc',
      '--socket=wayland',
      '--socket=pulseaudio',
      '--device=dri',
      '--env=ADEA_LINUX_PACKAGE_FORMAT=flatpak',
    ],
    modules: [
      ...dependencies,
      {
        name: 'adea',
        buildsystem: 'simple',
        'build-commands': [
          'mkdir -p /app/lib/adea /app/libexec /app/bin',
          'cp -a Adea/. /app/lib/adea/',
          "printf 'flatpak\\n' > /app/lib/adea/Resources/app/.adea-linux-package",
          'cc -std=c17 -Wall -Wextra -Werror -O2 private-xwayland.c -lX11 -o /app/libexec/private-xwayland',
          'install -Dm755 adea-flatpak /app/libexec/adea-display-session',
          'printf \'#!/bin/sh\\nexec /app/libexec/private-xwayland --scope "$@"\\n\' > /app/bin/adea',
          'chmod 0755 /app/bin/adea',
          `install -Dm644 ${applicationId}.desktop /app/share/applications/${applicationId}.desktop`,
          `install -Dm644 ${metadataFile} /app/share/metainfo/${metadataFile}`,
          `install -Dm644 Adea/Resources/app/app-icons/violet.png /app/share/icons/hicolor/512x512/apps/${applicationId}.png`,
        ],
        sources: [
          { type: 'archive', url, sha256: asset.sha256, 'strip-components': 0 },
          ...[...appFiles, metadataFile].map((path) => ({ type: 'file', path })),
        ],
      },
    ],
  }

  await mkdir(target)
  try {
    for (const name of [...appFiles, ...dependencyFiles]) {
      await copyFile(join(recipeDirectory, name), join(target, name))
    }
    await writeFile(join(target, metadataFile), appStreamMetadata(tag.slice(1), metadata), {
      flag: 'wx',
    })
    await writeFile(
      join(target, `${applicationId}.json`),
      JSON.stringify(manifest, null, 2) + '\n',
      { flag: 'wx' }
    )
  } catch (error) {
    await rm(target, { recursive: true, force: true })
    throw error
  }
}
