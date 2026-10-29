import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  NATIVE_PROFILE_PARTITION_CONTRACT,
  NATIVE_PROFILE_PARTITION_ENV,
  nativeSdkPartitionEvidence,
  nativeProfileMode,
  nativeWindowProfileOptions,
} from './native-profile-isolation'

const profileId = '69cf72bf-521c-414b-8d13-7f8ff879c4d1'

describe('the installed native profile partition', () => {
  test('ordinary launches leave Electrobun profile behavior untouched', () => {
    const mode = nativeProfileMode({ environment: {}, platform: 'darwin', darwinRelease: '23.0.0' })
    expect(mode).toBeNull()
    expect(nativeWindowProfileOptions(mode)).toEqual({})
  })

  test('acceptance mode requires a unique UUID and macOS 14 or newer', () => {
    expect(() =>
      nativeProfileMode({
        environment: { [NATIVE_PROFILE_PARTITION_ENV]: '../profile' },
        platform: 'darwin',
        darwinRelease: '23.0.0',
      })
    ).toThrow('must be a UUID')
    expect(() =>
      nativeProfileMode({
        environment: { [NATIVE_PROFILE_PARTITION_ENV]: profileId },
        platform: 'darwin',
        darwinRelease: '22.6.0',
      })
    ).toThrow('macOS 14')
    expect(() =>
      nativeProfileMode({
        environment: { [NATIVE_PROFILE_PARTITION_ENV]: profileId },
        platform: 'linux',
        darwinRelease: '',
      })
    ).toThrow('macOS 14')
  })

  test('the accepted UUID maps to one persistent WKWebView partition', () => {
    const mode = nativeProfileMode({
      environment: { [NATIVE_PROFILE_PARTITION_ENV]: profileId.toUpperCase() },
      platform: 'darwin',
      darwinRelease: '23.4.0',
    })
    expect(mode).toEqual({
      contract: NATIVE_PROFILE_PARTITION_CONTRACT,
      profileId,
      partition: `persist:adea-acceptance-${profileId}`,
    })
  })

  test('acceptance mode selects the native renderer; the partition is applied at construction', () => {
    const mode = nativeProfileMode({
      environment: { [NATIVE_PROFILE_PARTITION_ENV]: profileId },
      platform: 'darwin',
      darwinRelease: '23.0.0',
    })
    expect(nativeWindowProfileOptions(mode)).toEqual({ renderer: 'native' })
    const shell = readFileSync(join(import.meta.dir, 'bun/index.ts'), 'utf8')
    expect(shell).toContain('constructPartitionedWindow({')
    expect(shell).toContain('partition: nativeAcceptanceProfile?.partition')
    expect(shell).toContain('partition: view.partition')
  })

  test('SDK evidence requires the native renderer, an SDK view ID and the forwarded partition', () => {
    const mode = nativeProfileMode({
      environment: { [NATIVE_PROFILE_PARTITION_ENV]: profileId },
      platform: 'darwin',
      darwinRelease: '23.0.0',
    })!
    expect(
      nativeSdkPartitionEvidence({
        mode,
        renderer: 'native',
        viewId: 7,
        partition: mode.partition,
      })
    ).toEqual({
      contract: NATIVE_PROFILE_PARTITION_CONTRACT,
      profileId,
      sdkViewRenderer: 'native',
      sdkViewId: 7,
      sdkViewPartition: mode.partition,
      sdkCreateReturned: true,
    })
    expect(() =>
      nativeSdkPartitionEvidence({ mode, renderer: 'cef', viewId: 7, partition: mode.partition })
    ).toThrow('CEF')
    expect(() =>
      nativeSdkPartitionEvidence({ mode, renderer: 'native', viewId: 0, partition: mode.partition })
    ).toThrow('native webview ID')
    expect(() =>
      nativeSdkPartitionEvidence({ mode, renderer: 'native', viewId: 7, partition: null })
    ).toThrow('did not acknowledge')
  })
})
