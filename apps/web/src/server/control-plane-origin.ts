type Environment = Readonly<Record<string, string | undefined>>

/**
 * The Control Plane origin for one Adea surface. Pi Durable lead turns, their management
 * authority, model connections and the model-provider credentials they select live on the hosted
 * Pi Control Plane when `CONTROL_PLANE_PI_ORIGIN` is set; everything else, every other
 * credential, and every surface when it is unset, stays on `CONTROL_PLANE_ORIGIN`. The value is only chosen here; each caller still
 * validates it as before.
 */
export function controlPlaneOrigin(
  environment: Environment,
  surface: 'general' | 'pi'
): string | undefined {
  const general = environment.CONTROL_PLANE_ORIGIN?.trim() || undefined
  if (surface === 'general') return general
  return environment.CONTROL_PLANE_PI_ORIGIN?.trim() || general
}

/**
 * Whether the Pi surfaces have their own Control Plane. Only then do credentials split: existing
 * connectors stay in the general vault and keep resolving there.
 */
export function separatePiControlPlane(environment: Environment): boolean {
  const pi = environment.CONTROL_PLANE_PI_ORIGIN?.trim()
  return Boolean(pi) && pi !== (environment.CONTROL_PLANE_ORIGIN?.trim() || undefined)
}

/**
 * Providers whose keys the hosted Pi model connections can select. New credentials for these go
 * to the Pi Control Plane; every other provider stays on the general one.
 */
export const PI_MODEL_CREDENTIAL_PROVIDERS: ReadonlySet<string> = new Set(['openai'])
