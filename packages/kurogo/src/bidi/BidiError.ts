/**
 * Errors produced by `BidiClient` and `BidiTransport`.
 *
 * Every failure is a {@link BidiError} whose `reason` is one of the reason
 * classes in this module: transport, protocol, closed connection, timeout, or
 * schema validation errors.
 *
 * @stability experimental
 * @since 0.1.0
 */
import * as Predicate from "effect/Predicate"
import * as Schema from "effect/Schema"

const TypeId = "~kurogo/bidi/BidiError" as const
const ReasonTypeId = "~kurogo/bidi/BidiError/Reason" as const

/**
 * The underlying WebDriver BiDi transport failed: a WebSocket or socket
 * connection could not be opened, written to, or read from, or closed
 * unexpectedly.
 *
 * @stability experimental
 * @category reasons
 * @since 0.1.0
 */
export class TransportError extends Schema.Error<TransportError>("kurogo/bidi/BidiError/TransportError")({
  _tag: Schema.tag("TransportError"),
  description: Schema.optional(Schema.String),
  closeCode: Schema.optional(Schema.Int),
  cause: Schema.optional(Schema.Defect())
}) {
  readonly [ReasonTypeId] = ReasonTypeId

  override get message(): string {
    const base = this.description ?? "BiDi transport failed"
    return this.closeCode === undefined ? base : `${base} (close code ${this.closeCode})`
  }
}

/**
 * The remote browser returned a WebDriver BiDi error response for a command, or
 * sent a frame that is not valid BiDi JSON.
 *
 * @stability experimental
 * @category reasons
 * @since 0.1.0
 */
export class ProtocolError extends Schema.Error<ProtocolError>("kurogo/bidi/BidiError/ProtocolError")({
  _tag: Schema.tag("ProtocolError"),
  method: Schema.optional(Schema.String),
  error: Schema.optional(Schema.String),
  description: Schema.optional(Schema.String),
  stacktrace: Schema.optional(Schema.String),
  cause: Schema.optional(Schema.Defect())
}) {
  readonly [ReasonTypeId] = ReasonTypeId

  override get message(): string {
    const base = this.description ?? "BiDi protocol error"
    const prefix = this.method === undefined ? "" : `${this.method}: `
    return this.error === undefined ? `${prefix}${base}` : `${prefix}${base} (${this.error})`
  }
}

/**
 * The WebDriver BiDi client or transport has closed.
 *
 * @stability experimental
 * @category reasons
 * @since 0.1.0
 */
export class ClosedError extends Schema.Error<ClosedError>("kurogo/bidi/BidiError/ClosedError")({
  _tag: Schema.tag("ClosedError"),
  description: Schema.optional(Schema.String)
}) {
  readonly [ReasonTypeId] = ReasonTypeId

  override get message(): string {
    return this.description ?? "BiDi connection closed"
  }
}

/**
 * A WebDriver BiDi command did not receive a response before its deadline
 * elapsed.
 *
 * @stability experimental
 * @category reasons
 * @since 0.1.0
 */
export class TimeoutError extends Schema.Error<TimeoutError>("kurogo/bidi/BidiError/TimeoutError")({
  _tag: Schema.tag("TimeoutError"),
  method: Schema.String
}) {
  readonly [ReasonTypeId] = ReasonTypeId

  override get message(): string {
    return `BiDi command ${this.method} timed out`
  }
}

/**
 * A command parameter, command result, or event payload failed schema
 * validation or JSON serialization.
 *
 * @stability experimental
 * @category reasons
 * @since 0.1.0
 */
export class ValidationError extends Schema.Error<ValidationError>("kurogo/bidi/BidiError/ValidationError")({
  _tag: Schema.tag("ValidationError"),
  description: Schema.String,
  cause: Schema.optional(Schema.Defect())
}) {
  readonly [ReasonTypeId] = ReasonTypeId

  override get message(): string {
    return this.description
  }
}

/**
 * Union of WebDriver BiDi client and transport failure reasons.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export type BidiErrorReason =
  | TransportError
  | ProtocolError
  | ClosedError
  | TimeoutError
  | ValidationError

/**
 * Schema for the reasons carried by a {@link BidiError}.
 *
 * @stability experimental
 * @category schemas
 * @since 0.1.0
 */
export const BidiErrorReason: Schema.Union<[
  typeof TransportError,
  typeof ProtocolError,
  typeof ClosedError,
  typeof TimeoutError,
  typeof ValidationError
]> = Schema.Union([
  TransportError,
  ProtocolError,
  ClosedError,
  TimeoutError,
  ValidationError
])

/**
 * Error wrapping a WebDriver BiDi failure reason.
 *
 * **Details**
 *
 * Use `Effect.catchReason` or `Effect.catchReasons` to recover from selected
 * reasons. The error's `message` and `cause` come from its reason.
 *
 * **Example** (Handling WebDriver BiDi timeout and protocol errors)
 *
 * ```ts
 * import { Effect } from "effect"
 * import { BidiClient } from "kurogo/bidi"
 * import { Session } from "kurogo/bidi-protocol"
 *
 * const checkStatus = Effect.flatMap(BidiClient.BidiClient, (bidi) =>
 *   bidi.send(Session.status)
 * ).pipe(
 *   Effect.catchReasons("BidiError", {
 *     TimeoutError: () => Effect.succeed({ ready: false, message: "timed out" }),
 *     ProtocolError: (err) => Effect.succeed({ ready: false, message: err.description })
 *   })
 * )
 * ```
 *
 * @stability experimental
 * @category errors
 * @since 0.1.0
 */
export class BidiError extends Schema.Error<BidiError>("kurogo/bidi/BidiError/BidiError")({
  _tag: Schema.tag("BidiError"),
  reason: BidiErrorReason
}) {
  readonly [TypeId] = TypeId

  override readonly cause = this.reason

  override get message(): string {
    return this.reason.message
  }
}

/**
 * Returns whether a value is a {@link BidiError}.
 *
 * @stability experimental
 * @category guards
 * @since 0.1.0
 */
export const isBidiError = (u: unknown): u is BidiError => Predicate.hasProperty(u, TypeId)

/**
 * Returns whether a value is one of the {@link BidiError} reasons.
 *
 * @stability experimental
 * @category guards
 * @since 0.1.0
 */
export const isBidiErrorReason = (u: unknown): u is BidiErrorReason => Predicate.hasProperty(u, ReasonTypeId)
