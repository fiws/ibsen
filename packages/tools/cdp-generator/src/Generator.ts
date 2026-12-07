/**
 * Generates typed `kurogo/cdp` domain modules from Chrome DevTools Protocol
 * JSON specifications.
 *
 * **Mental model**
 *
 * - Pass one or more decoded {@link Protocol.ProtocolSpec} documents (for
 *   example `browser_protocol.json` and `js_protocol.json`, or a live browser's
 *   `/json/protocol` response) to {@link generate}.
 * - Each domain becomes `<Domain>.ts` exporting plain TypeScript interfaces and
 *   tree-shakeable `Cdp.command` / `Cdp.event` descriptors.
 * - Cross-domain references use `import type`, so cyclic CDP domains introduce
 *   zero runtime circular imports.
 * - When `domains` is provided, non-requested domains referenced by the
 *   requested domains are emitted as type-only modules containing only the
 *   reachable types.
 *
 * @stability experimental
 * @since 0.1.0
 */
import type * as Result from "effect/Result"
import * as Internal from "./internal/generate.ts"
import type * as Protocol from "./Protocol.ts"

/**
 * Error returned when a protocol specification contains duplicate domains or
 * types, unknown requested domains, or unresolved `$ref` targets.
 *
 * @stability experimental
 * @category errors
 * @since 0.1.0
 */
export { GeneratorError } from "./internal/generate.ts"

/**
 * A generated file: its relative path under the output directory and its full
 * TypeScript source contents.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export type GeneratedFile = Internal.GeneratedFile

/**
 * Generates typed `kurogo/cdp` domain modules in memory from one or more CDP
 * protocol JSON specifications.
 *
 * @stability experimental
 * @category generation
 * @since 0.1.0
 */
export const generate = (
  specs: ReadonlyArray<Protocol.ProtocolSpec>,
  options?: {
    readonly domains?: ReadonlyArray<string> | undefined
    readonly importExtension?: "js" | "ts" | "none" | undefined
    readonly cdpImport?: string | undefined
    readonly includeExperimental?: boolean | undefined
    readonly barrel?: boolean | undefined
  }
): Result.Result<ReadonlyArray<GeneratedFile>, Internal.GeneratorError> => Internal.generate(specs, options)
