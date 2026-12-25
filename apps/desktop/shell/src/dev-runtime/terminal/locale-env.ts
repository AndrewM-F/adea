/**
 * A UTF-8 locale for a new terminal when the app has none, as other terminal apps set one: an app
 * opened from the Finder or by a service manager gets no LANG, and shells and editors then treat
 * every accented letter as single bytes. A locale the app was started with stays as it is.
 */
export function terminalLocaleEnv(
  env: Readonly<Record<string, string | undefined>> = process.env,
  platform: NodeJS.Platform = process.platform
): Record<string, string> {
  if (platform === 'win32' || env['LC_ALL'] || env['LC_CTYPE'] || env['LANG']) return {}
  // macOS has en_US.UTF-8 whatever language is set; a bare Linux may have only C.UTF-8.
  return { LANG: platform === 'darwin' ? 'en_US.UTF-8' : 'C.UTF-8' }
}
