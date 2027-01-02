import {
  deviceLaunchChoice,
  withLaunchableModels,
  type DeviceLaunchChoice,
  type LaunchInstallation,
  type LaunchSelection,
} from './dev-launch-decision'

/**
 * The terminal launch choice for a machine's installations: a harness asked for by name starts
 * as itself or not at all, otherwise the person's default harness decides, keeping a remembered
 * model only when it was chosen for that same harness.
 *
 * `deviceLaunchChoice` already caches by installation array and selection, but the default choice
 * is also what a launch without a named harness compares the remembered harness against.
 * Resolving that default choice once avoids scanning the installations a second time through
 * `preferredInstallation`; when the remembered harness is not the default, both paths choose the
 * first installation of the preferred family with no model named, which is the default choice.
 */
export function resolveTerminalLaunchChoice(
  installations: readonly LaunchInstallation[],
  selection: LaunchSelection,
  harness: string | undefined
): DeviceLaunchChoice | undefined {
  const launchable = withLaunchableModels(installations, true)
  if (harness !== undefined)
    return deviceLaunchChoice(
      launchable,
      selection.harnessId === harness ? selection : { harnessId: harness }
    )
  const preferred = deviceLaunchChoice(launchable, {})
  if (preferred === undefined || selection.harnessId !== preferred.installation.family)
    return preferred?.workspaceDefault
      ? {
          installation: preferred.installation,
          ...(preferred.modelId ? { modelId: preferred.modelId } : {}),
        }
      : preferred
  return deviceLaunchChoice(launchable, selection)
}
