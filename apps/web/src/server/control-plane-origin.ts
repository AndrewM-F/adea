type Environment = Readonly<Record<string, string | undefined>>

/**
 * The Control Plane origin for one Adea surface. Pi Durable lead turns, their management
 * authority and model connections go to `CONTROL_PLANE_PI_ORIGIN` when it is set and no machine
 * serves the workspace over the relay; everything else, and every surface when it is unset, stays
 * on `CONTROL_PLANE_ORIGIN`. No credential ever goes to the Pi origin: Pi provider keys stay on
 * the user's machine. The value is only chosen here; each caller still validates it as before.
 */
export function controlPlaneOrigin(
  environment: Environment,
  surface: 'general' | 'pi'
): string | undefined {
  const general = environment.CONTROL_PLANE_ORIGIN?.trim() || undefined
  if (surface === 'general') return general
  return environment.CONTROL_PLANE_PI_ORIGIN?.trim() || general
}
