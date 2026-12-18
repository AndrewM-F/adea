// The "Adea (Dev)" launcher app (macOS): what the Dock, Spotlight and Launchpad open.
//
// It is an AppleScript applet, so it is a real app: it shows in the Dock the moment it is clicked
// and puts up a progress window ("Starting Adea (Dev)", with the step the runner is on) until the
// developer app's window is up, then quits and leaves the Dock to that window. The framework's
// launcher was a shell script marked LSUIElement: no Dock icon and nothing on screen for a minute,
// so the only thing a user could pin was the inner build bundle, which cannot start on its own.
//
// The applet starts a supervisor (Contents/Resources/run-dev.sh) detached from itself. The
// supervisor runs the runner command from the checkout in a login shell, so it finds bun on the
// terminal's PATH, and starts it again when it asks (exit 75, after a dependency update) or when it
// crashes (exit 128 and above, a signal or an abort such as running out of memory), with backoff.
// A click while it runs brings the window forward instead of starting a second copy.
//
// The pure parts (the supervisor script and the applet source) are exported for the tests;
// `installLauncher` does the macOS-only file work.
//
// The implementation lives in the host module scripts/desktop/live-launcher.ts, where its file work
// runs on Effect; this desktop entry point re-exports it unchanged.
export * from '../../../scripts/desktop/live-launcher.ts'
