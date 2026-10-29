// Electrobun postBuild hook. On Windows it removes the WebView2 arguments that
// disable browser security from the just-built runtime, before release
// hashing, packaging and signing; it leaves macOS and Linux builds untouched.
export { default } from '@adea-ai/app-framework/windows-build-hook'
