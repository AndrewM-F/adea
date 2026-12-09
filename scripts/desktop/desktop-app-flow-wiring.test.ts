/*
 * The desktop app-flow controllers must stay wired into the components that
 * own the interactions.
 *
 * This repository's bun lane has no DOM: no test in it mounts a Solid
 * component, and the only harness that does
 * (`apps/web/test/desktop-entry-auth-rotation.*`, driven by
 * `apps/web/e2e/native-session-inventory-auth-rotation.spec.ts`) is a browser
 * harness. The App Library selection rules are therefore covered as
 * controllers, not as mounted components, and this guard is what keeps the
 * navigation bound to them: it fails when the component stops delegating,
 * which is the wiring a controller-only suite cannot see. (The add-project
 * form and its folder-picker controller were replaced by the project picker.)
 *
 * The mutation control at the end proves the guard bites: each mutation
 * removes the delegation from a copy of the real source, and the guard must
 * report it.
 */
import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

const root = resolve(import.meta.dir, '../..')

const WORKSPACE_NAVIGATION = 'apps/web/src/components/workspace-navigation.tsx'

/**
 * The ways the workspace navigation can stop using the App Library decisions.
 */
export function appLibraryWiringViolations(source: string): string[] {
  const violations: string[] = []
  for (const decision of [
    'appLibraryNavigationForPreferenceChange',
    'appLibraryNavigationForRequestedView',
    'appLibraryNavigationForRecovery',
  ]) {
    if (!new RegExp(`${decision}\\(`).test(source))
      violations.push(`the navigation does not use ${decision}`)
  }
  // The two inline branches the decisions replaced.
  if (/resolveWorkspaceApp\(next, requested\)/.test(source))
    violations.push('the navigation still resolves the destination inline for a recorded change')
  if (/resolveWorkspaceApp\(railPreferences\(\), nextView\)\?\.id !== nextView/.test(source))
    violations.push('the navigation still resolves a requested view inline')
  return violations
}

const workspaceNavigation = () => readFileSync(join(root, WORKSPACE_NAVIGATION), 'utf8')

describe('desktop app-flow controller wiring', () => {
  test('the workspace navigation delegates the App Library decisions', () => {
    expect(appLibraryWiringViolations(workspaceNavigation())).toEqual([])
  })

  test('the wiring mutation control bites: removing the delegation is reported', () => {
    // The navigation stops using one of the decisions.
    const navigation = workspaceNavigation().replace(
      'appLibraryNavigationForRecovery(',
      'legacyRecoveryDecision('
    )
    expect(navigation).not.toBe(workspaceNavigation())
    expect(appLibraryWiringViolations(navigation)).toContain(
      'the navigation does not use appLibraryNavigationForRecovery'
    )

    // The navigation keeps the old inline branch.
    const inline = workspaceNavigation().replace(
      'appLibraryNavigationForPreferenceChange({',
      'resolveWorkspaceApp(next, requested) && appLibraryNavigationForPreferenceChange({'
    )
    expect(appLibraryWiringViolations(inline)).toContain(
      'the navigation still resolves the destination inline for a recorded change'
    )
  })
})
