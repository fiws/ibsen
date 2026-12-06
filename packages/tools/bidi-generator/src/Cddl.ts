/**
 * W3C WebDriver BiDi CDDL AST, parser, and specification extractor.
 *
 * @stability experimental
 * @since 0.1.0
 */
import type * as Result from "effect/Result"
import * as InternalParser from "./internal/parser.ts"

/**
 * Error returned when a CDDL document cannot be tokenized or parsed.
 *
 * @stability experimental
 * @category errors
 * @since 0.1.0
 */
export { CddlParseError } from "./internal/parser.ts"

/**
 * Occurrence indicator preceding a CDDL group or array entry.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export type Occurrence = "?" | "*" | "+"

/**
 * A single entry inside a CDDL map `{ ... }`, group `( ... )`, or array `[ ... ]`.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export type GroupEntry =
  | {
    readonly _tag: "Member"
    readonly occurrence?: Occurrence | undefined
    readonly key: string
    readonly value: CddlExpr
  }
  | {
    readonly _tag: "Index"
    readonly occurrence?: Occurrence | undefined
    readonly key: CddlExpr
    readonly value: CddlExpr
  }
  | {
    readonly _tag: "Embedded"
    readonly occurrence?: Occurrence | undefined
    readonly value: CddlExpr
  }

/**
 * A CDDL type or group expression.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export type CddlExpr =
  | { readonly _tag: "Ident"; readonly name: string }
  | { readonly _tag: "String"; readonly value: string }
  | { readonly _tag: "Number"; readonly value: number }
  | { readonly _tag: "Range"; readonly min: CddlExpr; readonly max: CddlExpr; readonly exclusive: boolean }
  | { readonly _tag: "Control"; readonly target: CddlExpr; readonly operator: string; readonly arg: CddlExpr }
  | { readonly _tag: "Choice"; readonly options: ReadonlyArray<CddlExpr> }
  | { readonly _tag: "Map"; readonly branches: ReadonlyArray<ReadonlyArray<GroupEntry>> }
  | { readonly _tag: "Group"; readonly branches: ReadonlyArray<ReadonlyArray<GroupEntry>> }
  | { readonly _tag: "Array"; readonly branches: ReadonlyArray<ReadonlyArray<GroupEntry>> }

/**
 * A top-level CDDL rule assignment (`name = expr`).
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export interface CddlRule {
  readonly name: string
  readonly expr: CddlExpr
}

/**
 * A parsed CDDL document consisting of ordered top-level rules.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export interface CddlDocument {
  readonly rules: ReadonlyArray<CddlRule>
}

/**
 * Parses a CDDL source string into a {@link CddlDocument}.
 *
 * @stability experimental
 * @category parsing
 * @since 0.1.0
 */
export const parse = (source: string): Result.Result<CddlDocument, InternalParser.CddlParseError> =>
  InternalParser.parseCddl(source)

/**
 * Extracts CDDL blocks tagged with `class="cddl"` and `data-cddl-module` from a
 * W3C Bikeshed (`.bs`) or ReSpec HTML (`.html`) specification document.
 *
 * @stability experimental
 * @category parsing
 * @since 0.1.0
 */
export const extractFromSpec = (specText: string): Readonly<Record<string, string>> =>
  InternalParser.extractFromSpec(specText)
