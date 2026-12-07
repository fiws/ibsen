/**
 * Generates typed `kurogo/bidi` domain modules from W3C WebDriver BiDi CDDL
 * specifications.
 *
 * @stability experimental
 * @since 0.1.0
 */
import type * as Result from "effect/Result"
import * as Internal from "./internal/generate.ts"

/**
 * Error returned when a CDDL specification cannot be parsed or resolved.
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
 * Generates typed `kurogo/bidi` domain modules in memory from one or more
 * WebDriver BiDi CDDL source strings.
 *
 * @stability experimental
 * @category generation
 * @since 0.1.0
 */
export const generate = (
  sources: ReadonlyArray<string>,
  options?: {
    readonly modules?: ReadonlyArray<string> | undefined
    readonly importExtension?: "js" | "ts" | "none" | undefined
    readonly bidiImport?: string | undefined
    readonly barrel?: boolean | undefined
  }
): Result.Result<ReadonlyArray<GeneratedFile>, Internal.GeneratorError> => Internal.generate(sources, options)
