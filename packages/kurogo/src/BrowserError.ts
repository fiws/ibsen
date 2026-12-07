/**
 * Errors produced by `kurogo`.
 *
 * Every high-level browser failure is represented as a {@link BrowserError}
 * carrying a structured `reason`. Backend protocol and transport failures are
 * normalized into protocol-agnostic reasons ({@link TransportError},
 * {@link ProtocolError}, {@link ClosedError}, {@link TimeoutError}) while
 * retaining the underlying error in `cause`, so callers can recover selectively
 * with `Effect.catchReason` across any browser backend.
 *
 * @stability experimental
 * @since 0.1.0
 */
import * as Function from "effect/Function"
import * as Predicate from "effect/Predicate"
import * as Schema from "effect/Schema"

/**
 * Runtime type identifier for {@link BrowserError} instances.
 *
 * @stability experimental
 * @category type IDs
 * @since 0.1.0
 */
export const TypeId = "~kurogo/BrowserError" as const

/**
 * Runtime type identifier for {@link BrowserErrorReason} instances.
 *
 * @stability experimental
 * @category type IDs
 * @since 0.1.0
 */
export const ReasonTypeId = "~kurogo/BrowserError/Reason" as const

/**
 * The underlying browser transport failed: a WebSocket, pipe, or HTTP
 * connection could not be opened, written to, or read from, or closed
 * unexpectedly.
 *
 * @stability experimental
 * @category reasons
 * @since 0.1.0
 */
export class TransportError extends Schema.Error<TransportError>("kurogo/BrowserError/TransportError")({
  _tag: Schema.tag("TransportError"),
  description: Schema.optional(Schema.String),
  closeCode: Schema.optional(Schema.Int),
  cause: Schema.optional(Schema.Defect())
}) {
  readonly [ReasonTypeId] = ReasonTypeId

  override get message(): string {
    const base = this.description ?? "Browser transport failed"
    return this.closeCode === undefined ? base : `${base} (close code ${this.closeCode})`
  }
}

/**
 * The browser backend returned a protocol error for a command or sent a
 * malformed payload.
 *
 * @stability experimental
 * @category reasons
 * @since 0.1.0
 */
export class ProtocolError extends Schema.Error<ProtocolError>("kurogo/BrowserError/ProtocolError")({
  _tag: Schema.tag("ProtocolError"),
  method: Schema.optional(Schema.String),
  code: Schema.optional(Schema.Union([Schema.String, Schema.Int])),
  description: Schema.optional(Schema.String),
  cause: Schema.optional(Schema.Defect())
}) {
  readonly [ReasonTypeId] = ReasonTypeId

  override get message(): string {
    const base = this.description ?? "Browser protocol error"
    const prefix = this.method === undefined ? "" : `${this.method}: `
    return this.code === undefined ? `${prefix}${base}` : `${prefix}${base} (code ${this.code})`
  }
}

/**
 * The requested capability or escape hatch is not supported by the active
 * browser backend.
 *
 * @stability experimental
 * @category reasons
 * @since 0.1.0
 */
export class UnsupportedError extends Schema.Error<UnsupportedError>("kurogo/BrowserError/UnsupportedError")({
  _tag: Schema.tag("UnsupportedError"),
  feature: Schema.String,
  description: Schema.optional(Schema.String)
}) {
  readonly [ReasonTypeId] = ReasonTypeId

  override get message(): string {
    return this.description ?? `Browser backend does not support ${this.feature}`
  }
}

/**
 * Failed to resolve, launch, or establish an initial connection to a browser
 * process.
 *
 * @stability experimental
 * @category reasons
 * @since 0.1.0
 */
export class LaunchError extends Schema.Error<LaunchError>("kurogo/BrowserError/LaunchError")({
  _tag: Schema.tag("LaunchError"),
  executablePath: Schema.optional(Schema.String),
  exitCode: Schema.optional(Schema.Int),
  stderr: Schema.optional(Schema.String),
  description: Schema.String,
  cause: Schema.optional(Schema.Defect())
}) {
  readonly [ReasonTypeId] = ReasonTypeId

  override get message(): string {
    const prefix = this.executablePath === undefined ? "" : `${this.executablePath}: `
    const suffix = this.exitCode === undefined ? "" : ` (exit code ${this.exitCode})`
    return `${prefix}${this.description}${suffix}`
  }
}

/**
 * A frame or page navigation failed at the network or document level.
 *
 * @stability experimental
 * @category reasons
 * @since 0.1.0
 */
export class NavigationError extends Schema.Error<NavigationError>("kurogo/BrowserError/NavigationError")({
  _tag: Schema.tag("NavigationError"),
  url: Schema.String,
  errorText: Schema.optional(Schema.String),
  description: Schema.optional(Schema.String),
  cause: Schema.optional(Schema.Defect())
}) {
  readonly [ReasonTypeId] = ReasonTypeId

  override get message(): string {
    const detail = this.errorText ?? this.description ?? "navigation failed"
    return `Navigation to ${this.url} failed: ${detail}`
  }
}

/**
 * JavaScript evaluated in a frame threw an exception or returned an
 * unserializable value.
 *
 * @stability experimental
 * @category reasons
 * @since 0.1.0
 */
export class EvaluationError extends Schema.Error<EvaluationError>("kurogo/BrowserError/EvaluationError")({
  _tag: Schema.tag("EvaluationError"),
  text: Schema.String,
  lineNumber: Schema.optional(Schema.Int),
  columnNumber: Schema.optional(Schema.Int),
  stackTrace: Schema.optional(Schema.String),
  exceptionDescription: Schema.optional(Schema.String)
}) {
  readonly [ReasonTypeId] = ReasonTypeId

  override get message(): string {
    return this.exceptionDescription ?? this.text
  }
}

/**
 * A strict locator matched more than one element.
 *
 * @stability experimental
 * @category reasons
 * @since 0.1.0
 */
export class StrictModeError extends Schema.Error<StrictModeError>("kurogo/BrowserError/StrictModeError")({
  _tag: Schema.tag("StrictModeError"),
  selector: Schema.String,
  count: Schema.Int,
  description: Schema.optional(Schema.String)
}) {
  readonly [ReasonTypeId] = ReasonTypeId

  override get message(): string {
    return this.description ?? `Strict mode violation: locator "${this.selector}" resolved to ${this.count} elements`
  }
}

/**
 * An element could not satisfy an actionability requirement such as being
 * visible, enabled, or editable.
 *
 * @stability experimental
 * @category reasons
 * @since 0.1.0
 */
export class ActionabilityError extends Schema.Error<ActionabilityError>(
  "kurogo/BrowserError/ActionabilityError"
)({
  _tag: Schema.tag("ActionabilityError"),
  selector: Schema.String,
  action: Schema.String,
  description: Schema.String
}) {
  readonly [ReasonTypeId] = ReasonTypeId

  override get message(): string {
    return `Cannot ${this.action} locator "${this.selector}": ${this.description}`
  }
}

/**
 * An operation exceeded the configured `Browser.DefaultTimeout` or a backend
 * command deadline.
 *
 * @stability experimental
 * @category reasons
 * @since 0.1.0
 */
export class TimeoutError extends Schema.Error<TimeoutError>("kurogo/BrowserError/TimeoutError")({
  _tag: Schema.tag("TimeoutError"),
  operation: Schema.String,
  selector: Schema.optional(Schema.String),
  duration: Schema.optional(Schema.String),
  description: Schema.optional(Schema.String),
  cause: Schema.optional(Schema.Defect())
}) {
  readonly [ReasonTypeId] = ReasonTypeId

  override get message(): string {
    if (this.description !== undefined) return this.description
    const target = this.selector === undefined ? this.operation : `${this.operation}("${this.selector}")`
    return this.duration === undefined ? `${target} timed out` : `${target} timed out after ${this.duration}`
  }
}

/**
 * The browser, context, page, or frame closed before the operation completed.
 *
 * @stability experimental
 * @category reasons
 * @since 0.1.0
 */
export class ClosedError extends Schema.Error<ClosedError>("kurogo/BrowserError/ClosedError")({
  _tag: Schema.tag("ClosedError"),
  target: Schema.Literals(["browser", "context", "page", "frame"]),
  description: Schema.optional(Schema.String),
  cause: Schema.optional(Schema.Defect())
}) {
  readonly [ReasonTypeId] = ReasonTypeId

  override get message(): string {
    return this.description ?? `Browser ${this.target} closed`
  }
}

/**
 * A file download was canceled, failed, or could not be read or saved.
 *
 * @stability experimental
 * @category reasons
 * @since 0.1.0
 */
export class DownloadError extends Schema.Error<DownloadError>("kurogo/BrowserError/DownloadError")({
  _tag: Schema.tag("DownloadError"),
  url: Schema.String,
  suggestedFilename: Schema.optional(Schema.String),
  status: Schema.optional(Schema.Literals(["canceled", "failed"])),
  description: Schema.optional(Schema.String),
  cause: Schema.optional(Schema.Defect())
}) {
  readonly [ReasonTypeId] = ReasonTypeId

  override get message(): string {
    if (this.description !== undefined) return this.description
    const target = this.suggestedFilename !== undefined && this.suggestedFilename.length > 0
      ? `"${this.suggestedFilename}" (${this.url})`
      : this.url
    return this.status === "canceled"
      ? `Download of ${target} was canceled`
      : `Download of ${target} failed`
  }
}

/**
 * Union of all failure reasons carried by {@link BrowserError}.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export type BrowserErrorReason =
  | TransportError
  | ProtocolError
  | UnsupportedError
  | LaunchError
  | NavigationError
  | EvaluationError
  | StrictModeError
  | ActionabilityError
  | TimeoutError
  | ClosedError
  | DownloadError

/**
 * Schema for {@link BrowserErrorReason}.
 *
 * @stability experimental
 * @category schemas
 * @since 0.1.0
 */
export const BrowserErrorReason: Schema.Union<[
  typeof TransportError,
  typeof ProtocolError,
  typeof UnsupportedError,
  typeof LaunchError,
  typeof NavigationError,
  typeof EvaluationError,
  typeof StrictModeError,
  typeof ActionabilityError,
  typeof TimeoutError,
  typeof ClosedError,
  typeof DownloadError
]> = Schema.Union([
  TransportError,
  ProtocolError,
  UnsupportedError,
  LaunchError,
  NavigationError,
  EvaluationError,
  StrictModeError,
  ActionabilityError,
  TimeoutError,
  ClosedError,
  DownloadError
])

/**
 * Error wrapping a structured {@link BrowserErrorReason}.
 *
 * **Details**
 *
 * Use `Effect.catchReason` or `Effect.catchReasons` to recover from selected
 * reasons. The error's `message` and `cause` delegate to its `reason`.
 *
 * **Example** (Recovering from specific browser error reasons)
 *
 * ```ts
 * import { Effect } from "effect"
 * import { Locator } from "kurogo"
 *
 * const banner = Locator.textContent(Locator.css(".promo-banner")).pipe(
 *   Effect.catchReason("BrowserError", "TimeoutError", () => Effect.succeed(null))
 * )
 * ```
 *
 * @stability experimental
 * @category errors
 * @since 0.1.0
 */
export class BrowserError extends Schema.Error<BrowserError>("kurogo/BrowserError/BrowserError")({
  _tag: Schema.tag("BrowserError"),
  reason: BrowserErrorReason
}) {
  readonly [TypeId] = TypeId

  override readonly cause = this.reason

  override get message(): string {
    return this.reason.message
  }
}

/**
 * Returns whether a value is a {@link BrowserError}.
 *
 * @stability experimental
 * @category guards
 * @since 0.1.0
 */
export const isBrowserError = (u: unknown): u is BrowserError => Predicate.hasProperty(u, TypeId)

/**
 * Returns whether a value is a {@link BrowserErrorReason}.
 *
 * @stability experimental
 * @category guards
 * @since 0.1.0
 */
export const isBrowserErrorReason = (u: unknown): u is BrowserErrorReason => Predicate.hasProperty(u, ReasonTypeId)

/**
 * Returns whether an error is a transient {@link BrowserError} that may
 * succeed on retry.
 *
 * **When to use**
 *
 * Use with `Effect.retry({ while: BrowserError.isTransient })` to retry
 * operations that failed due to transient network, transport, or deadline
 * issues without retrying deterministic errors such as
 * {@link StrictModeError} or {@link EvaluationError}.
 *
 * **Details**
 *
 * Matches {@link BrowserError} values whose `reason` is a
 * {@link TimeoutError}, {@link TransportError}, or {@link NavigationError}.
 *
 * **Example** (Retrying transient navigation failures)
 *
 * ```ts
 * import { Effect, Schedule } from "effect"
 * import { BrowserError, Page } from "kurogo"
 *
 * const resilientGoto = Page.goto("https://example.com").pipe(
 *   Effect.retry({
 *     while: BrowserError.isTransient,
 *     schedule: Schedule.recurs(2)
 *   })
 * )
 * ```
 *
 * @see {@link isReason} for matching a specific {@link BrowserErrorReason} tag
 *
 * @stability experimental
 * @category predicates
 * @since 0.1.0
 */
export const isTransient = (error: unknown): boolean =>
  isBrowserError(error) && (
    error.reason._tag === "TimeoutError" ||
    error.reason._tag === "TransportError" ||
    error.reason._tag === "NavigationError"
  )

/**
 * Returns whether a value is a {@link BrowserError} carrying a
 * {@link BrowserErrorReason} with the given `_tag`.
 *
 * **When to use**
 *
 * Use with `Effect.catchIf` or `Effect.retry` to narrow and handle a specific
 * failure reason across any browser backend.
 *
 * **Example** (Narrowing a strict-mode error with `Effect.catchIf`)
 *
 * ```ts
 * import { Effect } from "effect"
 * import { BrowserError, Locator } from "kurogo"
 *
 * const safeClick = Locator.click(Locator.role("button")).pipe(
 *   Effect.catchIf(
 *     BrowserError.isReason("StrictModeError"),
 *     (err) => Effect.logWarning(`Matched ${err.reason.count} buttons for ${err.reason.selector}`)
 *   )
 * )
 * ```
 *
 * @see {@link isTransient} for matching common retryable failures
 *
 * @stability experimental
 * @category guards
 * @since 0.1.0
 */
export const isReason: {
  <Tag extends BrowserErrorReason["_tag"]>(
    tag: Tag
  ): (u: unknown) => u is BrowserError & { readonly reason: Extract<BrowserErrorReason, { readonly _tag: Tag }> }
  <Tag extends BrowserErrorReason["_tag"]>(
    u: unknown,
    tag: Tag
  ): u is BrowserError & { readonly reason: Extract<BrowserErrorReason, { readonly _tag: Tag }> }
} = Function.dual(
  2,
  <Tag extends BrowserErrorReason["_tag"]>(
    u: unknown,
    tag: Tag
  ): u is BrowserError & { readonly reason: Extract<BrowserErrorReason, { readonly _tag: Tag }> } =>
    isBrowserError(u) && u.reason._tag === tag
)
