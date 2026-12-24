const PLATFORMS = ['macos-arm64', 'macos-x64', 'windows-x64', 'linux-x64', 'linux-arm64'] as const

export type DesktopReleasePlatform = (typeof PLATFORMS)[number]

export function isDesktopReleasePlatform(value: string): value is DesktopReleasePlatform {
  return (PLATFORMS as readonly string[]).includes(value)
}

// These are archive entry paths, not an installed app or a location to discover on disk.
export function desktopArchiveResources(platform: DesktopReleasePlatform): string {
  return platform.startsWith('macos-') ? 'Adea.app/Contents/Resources' : 'Adea/Resources'
}
