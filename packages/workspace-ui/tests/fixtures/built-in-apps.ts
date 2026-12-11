// The shell registers the built-in apps when it starts; tests that list apps register them the same
// way. A relative import, not a dependency: `@adea-ai/apps` depends on this package (its views are
// drawn from it), so this package names the built-in apps only in its tests.
import { registerBuiltInApps } from '../../../apps/src/registry'

registerBuiltInApps()
