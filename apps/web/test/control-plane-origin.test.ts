import { describe, expect, test } from 'bun:test'
import {
  PI_MODEL_CREDENTIAL_PROVIDERS,
  controlPlaneOrigin,
  separatePiControlPlane,
} from '../src/server/control-plane-origin'

describe('controlPlaneOrigin', () => {
  const general = 'https://control-plane.test'
  const pi = 'https://pi-host.test'

  test('every surface uses the general origin while no Pi origin is set', () => {
    expect(controlPlaneOrigin({ CONTROL_PLANE_ORIGIN: general }, 'general')).toBe(general)
    expect(controlPlaneOrigin({ CONTROL_PLANE_ORIGIN: general }, 'pi')).toBe(general)
    expect(
      controlPlaneOrigin({ CONTROL_PLANE_ORIGIN: general, CONTROL_PLANE_PI_ORIGIN: ' ' }, 'pi')
    ).toBe(general)
    expect(controlPlaneOrigin({}, 'pi')).toBeUndefined()
  })

  test('only Pi surfaces move to the Pi origin', () => {
    const environment = { CONTROL_PLANE_ORIGIN: general, CONTROL_PLANE_PI_ORIGIN: pi }
    expect(controlPlaneOrigin(environment, 'pi')).toBe(pi)
    expect(controlPlaneOrigin(environment, 'general')).toBe(general)
    expect(controlPlaneOrigin({ CONTROL_PLANE_PI_ORIGIN: pi }, 'general')).toBeUndefined()
  })

  test('the Pi Control Plane is separate only when it names a different origin', () => {
    expect(separatePiControlPlane({ CONTROL_PLANE_ORIGIN: general })).toBe(false)
    expect(
      separatePiControlPlane({ CONTROL_PLANE_ORIGIN: general, CONTROL_PLANE_PI_ORIGIN: ' ' })
    ).toBe(false)
    expect(
      separatePiControlPlane({ CONTROL_PLANE_ORIGIN: general, CONTROL_PLANE_PI_ORIGIN: general })
    ).toBe(false)
    expect(
      separatePiControlPlane({ CONTROL_PLANE_ORIGIN: general, CONTROL_PLANE_PI_ORIGIN: pi })
    ).toBe(true)
  })

  test('only the providers Pi model connections select move to the Pi vault', () => {
    expect([...PI_MODEL_CREDENTIAL_PROVIDERS]).toEqual(['openai'])
  })
})
