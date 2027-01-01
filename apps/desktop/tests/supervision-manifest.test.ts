// The bundled component manifest (M10 #185): exact version/platform/digest,
// compatibility window, install/data locations, startup order, health probe,
// and rollback target for every supervised local component. The Dev Runtime
// sidecar registers with the supervision lifecycle this manifest feeds.
import { describe, expect, test } from 'bun:test'

import { decodeComponentManifest } from '../shell/src/supervision/component-manifest'

function componentSpec(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'local-control-plane',
    product: 'Adea Control Plane (local)',
    version: '1.2.3',
    platform: 'darwin',
    arch: 'arm64',
    digestSha256: 'a'.repeat(64),
    signature: 'c2ln',
    compatibility: { minAppVersion: '0.26.0', maxAppVersion: '0.27.0' },
    installLocation: 'Contents/Resources/components/control-plane',
    dataLocation: 'components/control-plane',
    startupPhase: 0,
    dependsOn: [],
    healthProbe: { kind: 'endpoint', intervalMs: 15_000, unhealthyAfterMs: 45_000 },
    protocol: { name: 'control-plane.local', major: 1, minor: 0 },
    rollbackTargetVersion: '1.2.2',
    required: true,
    ...overrides,
  }
}

function manifestWith(...components: Array<Record<string, unknown>>): unknown {
  return { schemaVersion: 1, components: components.map((c) => componentSpec(c)) }
}

describe('component manifest decode', () => {
  test('decodes a version-1 manifest with control plane, pi, optional cortana, and sidecar', () => {
    const decoded = decodeComponentManifest(
      manifestWith(
        {},
        {
          id: 'managed-pi',
          product: 'Managed Pi',
          startupPhase: 1,
          dependsOn: ['local-control-plane'],
          protocol: { name: 'pi.local', major: 2, minor: 1 },
          rollbackTargetVersion: null,
        },
        {
          id: 'cortana',
          product: 'Cortana',
          startupPhase: 2,
          dependsOn: ['local-control-plane'],
          required: false,
          rollbackTargetVersion: null,
        },
        {
          id: 'dev-runtime-sidecar',
          product: 'Dev Runtime terminal sidecar',
          startupPhase: 3,
          dependsOn: [],
          healthProbe: { kind: 'process', intervalMs: 15_000, unhealthyAfterMs: 45_000 },
          protocol: { name: 'adea.sidecar.terminal', major: 1, minor: 0 },
          rollbackTargetVersion: null,
        }
      )
    )
    expect(decoded.ok).toBe(true)
    if (decoded.ok) {
      expect(decoded.manifest.schemaVersion).toBe(1)
      expect(decoded.manifest.components).toHaveLength(4)
      const sidecar = decoded.manifest.components[3]
      expect(sidecar.id).toBe('dev-runtime-sidecar')
      expect(sidecar.protocol).toEqual({ name: 'adea.sidecar.terminal', major: 1, minor: 0 })
    }
  })

  test('rejects an unknown schema version as unsupported_version instead of guessing', () => {
    const raw = manifestWith() as { schemaVersion: number }
    raw.schemaVersion = 2
    expect(decodeComponentManifest(raw)).toMatchObject({ ok: false, reason: 'unsupported_version' })
  })

  test.each([
    ['not an object', [1, 2, 3]],
    ['components missing', { schemaVersion: 1 }],
    ['duplicate ids', manifestWith({}, {})],
    ['dangling dependency', manifestWith({ id: 'managed-pi', dependsOn: ['local-control-plane'] })],
    ['short digest', manifestWith({ digestSha256: 'a'.repeat(63) })],
    ['non-hex digest', manifestWith({ digestSha256: 'z'.repeat(64) })],
    ['self dependency', manifestWith({ dependsOn: ['local-control-plane'] })],
    [
      'probe unhealthy before interval',
      manifestWith({
        healthProbe: { kind: 'endpoint', intervalMs: 45_000, unhealthyAfterMs: 15_000 },
      }),
    ],
    [
      'unknown probe kind',
      manifestWith({ healthProbe: { kind: 'tcp', intervalMs: 15_000, unhealthyAfterMs: 45_000 } }),
    ],
    ['unknown platform', manifestWith({ platform: 'sunos' })],
    ['non-integer startup phase', manifestWith({ startupPhase: 1.5 })],
    ['unknown install kind', manifestWith({ installKind: 'data-dir' })],
    ['null install kind', manifestWith({ installKind: null })],
  ])('rejects %s as corrupt_state', (_name, raw) => {
    expect(decodeComponentManifest(raw)).toEqual({ ok: false, reason: 'corrupt_state' })
  })

  test('an absent install kind decodes as bundled (the additive default)', () => {
    const decoded = decodeComponentManifest(manifestWith({}))
    expect(decoded.ok).toBe(true)
    if (decoded.ok) {
      expect(decoded.manifest.components[0].installKind).toBe('bundled')
    }
  })

  test('a managed-data-dir install kind decodes for the driver-installed component', () => {
    const decoded = decodeComponentManifest(
      manifestWith({
        id: 'managed-pi',
        product: 'Managed Pi runtime (driver-installed at the pinned version)',
        version: '0.1.42',
        installLocation: 'dev-runtime/harness/managed-pi/0.1.42/pi',
        installKind: 'managed-data-dir',
        rollbackTargetVersion: null,
        required: false,
      })
    )
    expect(decoded.ok).toBe(true)
    if (decoded.ok) {
      const component = decoded.manifest.components[0]
      expect(component.installKind).toBe('managed-data-dir')
      expect(component.installLocation).toBe('dev-runtime/harness/managed-pi/0.1.42/pi')
    }
  })
})
