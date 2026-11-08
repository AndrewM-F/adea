type DesktopPreferencesArguments = Readonly<{
  revision?: unknown
  preferences?: unknown
}>

export type DesktopPreferencesBridgeFixtureOptions = Readonly<{
  initialPreferences?: unknown
  beforeCompareSave?: () => void
}>

const revisionPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/**
 * Model the shell's preference bridge and its revision fence. A fixed UUID-shaped revision keeps browser fixtures stable
 * while retaining the shell's opaque revision contract.
 */
export function createDesktopPreferencesBridgeFixture(
  options: DesktopPreferencesBridgeFixtureOptions = {}
) {
  let preferences = options.initialPreferences ?? null
  let revisionNumber = 1

  const revision = () => `00000000-0000-4000-8000-${revisionNumber.toString(16).padStart(12, '0')}`
  const rotateRevision = () => {
    revisionNumber += 1
    return revision()
  }

  async function invoke(command: string, args?: unknown): Promise<unknown> {
    const record =
      args && typeof args === 'object' && !Array.isArray(args)
        ? (args as DesktopPreferencesArguments)
        : undefined

    switch (command) {
      case 'desktop_preferences_snapshot':
        return { revision: revision(), preferences }
      case 'desktop_preferences_compare_save': {
        const requestedRevision = record?.revision
        if (typeof requestedRevision !== 'string' || !revisionPattern.test(requestedRevision))
          throw new Error('desktop_preferences_revision_invalid')
        const currentRevision = revision()
        if (requestedRevision !== currentRevision)
          return { updated: false, revision: currentRevision }
        options.beforeCompareSave?.()
        preferences = record.preferences ?? null
        return { updated: true, revision: rotateRevision() }
      }
      case 'desktop_preferences_fence':
        return { revision: rotateRevision(), preferences }
      default:
        throw new Error(`Unexpected desktop preferences command: ${command}`)
    }
  }

  return Object.freeze({ invoke, value: () => preferences })
}
