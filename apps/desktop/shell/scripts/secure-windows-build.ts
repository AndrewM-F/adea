// Electrobun postBuild hook, run before release hashing, packaging and signing.
// On Windows it removes the WebView2 arguments that disable browser security
// from the just-built runtime; on every platform it replaces the bundled CEF
// helpers with the framework's build that exposes Electrobun's bridges to the
// main frame only.
export { default } from '@adea-ai/app-framework/desktop-build-hook'
