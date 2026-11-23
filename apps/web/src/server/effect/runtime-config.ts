import { Context, Layer } from 'effect'

/**
 * The runtime configuration port (adea#284 C1): the environment the Worker runs with, as a Context
 * service. Effect programs read configuration from it instead of `process.env`, so a program's
 * trusted origins, and any other setting it reads, come from the request boundary and a test can
 * replace them for one program.
 */
export type RuntimeEnvironment = NodeJS.ProcessEnv

export class RuntimeConfig extends Context.Service<
  RuntimeConfig,
  { readonly environment: RuntimeEnvironment }
>()('@adea/web/RuntimeConfig') {}

/**
 * The environment as it is when a request starts. The request boundary and the route entries that
 * are not Effect programs (the Worker entry, a stream) read it here, once per request, and hand it to
 * everything below as an explicit dependency. No other module reads the process environment for a
 * request.
 */
export function runtimeEnvironment(): RuntimeEnvironment {
  return process.env
}

/**
 * The production layer: the environment as it is when the request starts. Read once per request at
 * the boundary, never inside a program.
 */
export function runtimeConfigLayer(
  environment: RuntimeEnvironment = runtimeEnvironment()
): Layer.Layer<RuntimeConfig> {
  return Layer.succeed(RuntimeConfig, { environment })
}
