/** The only browser partition admitted for installed-app acceptance. */
export const NATIVE_PROFILE_PARTITION_CONTRACT = 'adea-wkwebview-partition-v1'
export const NATIVE_PROFILE_PARTITION_ENV = 'ADEA_INSTALLED_ACCEPTANCE_PROFILE_ID'

export type NativeProfileMode = Readonly<{
  contract: typeof NATIVE_PROFILE_PARTITION_CONTRACT
  profileId: string
  partition: string
}>

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

/**
 * Acceptance mode is opt-in and refuses every platform/version the pinned
 * native runtime cannot qualify. Ordinary launches return null and retain
 * Electrobun's default profile behavior.
 */
export function nativeProfileMode(input: {
  environment: Record<string, string | undefined>
  platform: string
  darwinRelease: string
}): NativeProfileMode | null {
  const profileId = input.environment[NATIVE_PROFILE_PARTITION_ENV]
  if (profileId === undefined) return null
  if (!UUID.test(profileId)) {
    throw new Error(
      `${NATIVE_PROFILE_PARTITION_ENV} must be a UUID created by the acceptance runner`
    )
  }
  const darwinMajor = Number(input.darwinRelease.split('.')[0])
  if (input.platform !== 'darwin' || !Number.isInteger(darwinMajor) || darwinMajor < 23) {
    throw new Error('native acceptance isolation requires macOS 14 or newer')
  }
  return {
    contract: NATIVE_PROFILE_PARTITION_CONTRACT,
    profileId: profileId.toLowerCase(),
    partition: `persist:adea-acceptance-${profileId.toLowerCase()}`,
  }
}

/** SDK-wrapper evidence after Electrobun returned a view ID and option values. */
export function nativeSdkPartitionEvidence(input: {
  mode: NativeProfileMode
  renderer: string
  viewId: number
  partition: string | null | undefined
}): Readonly<Record<string, string | number | boolean>> {
  if (input.renderer !== 'native') throw new Error('native acceptance refuses the CEF renderer')
  if (!Number.isSafeInteger(input.viewId) || input.viewId <= 0) {
    throw new Error('native acceptance received no native webview ID')
  }
  if (input.partition !== input.mode.partition) {
    throw new Error('Electrobun did not acknowledge the requested native partition')
  }
  return {
    contract: input.mode.contract,
    profileId: input.mode.profileId,
    sdkViewRenderer: input.renderer,
    sdkViewId: input.viewId,
    sdkViewPartition: input.partition,
    sdkCreateReturned: true,
  }
}

/**
 * Keep ordinary launches on Electrobun's existing default renderer. The
 * acceptance partition is not a window option: Electrobun's BrowserWindow does
 * not forward it, so the shell applies `mode.partition` through
 * `constructPartitionedWindow`.
 */
export function nativeWindowProfileOptions(mode: NativeProfileMode | null): {
  renderer?: 'native'
} {
  return mode ? { renderer: 'native' } : {}
}
