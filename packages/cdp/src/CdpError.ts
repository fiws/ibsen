/**
 * Errors produced by `CdpClient`, `CdpTransport`, and `CdpDiscovery`.
 *
 * Every failure is a `CdpError` whose `reason` is one of the reason classes in
 * this module: transport, protocol, HTTP discovery, closed connection or
 * session, timeout, or schema validation errors.
 *
 * @stability experimental
 * @since 4.1.6
 */
import * as Predicate from "effect/Predicate"
import * as Schema from "effect/Schema"

const TypeId = "~@ibsen/cdp/CdpError" as const
const ReasonTypeId = "~@ibsen/cdp/CdpError/Reason" as const

/**
 * The underlying CDP transport failed: a WebSocket, pipe, or HTTP connection
 * could not be opened, written to, or read from, or closed unexpectedly.
 *
 * @stability experimental
 * @category reasons
 * @since 4.1.6
 */
export class TransportError extends Schema.Error<TransportError>("@ibsen/cdp/CdpError/TransportError")({
  _tag: Schema.tag("TransportError"),
  description: Schema.optional(Schema.String),
  closeCode: Schema.optional(Schema.Int),
  cause: Schema.optional(Schema.Defect())
}) {
  readonly [ReasonTypeId] = ReasonTypeId

  override get message(): string {
    const base = this.description ?? "CDP transport failed"
    return this.closeCode === undefined ? base : `${base} (close code ${this.closeCode})`
  }
}

/**
 * The remote browser returned a CDP protocol error for a command, or sent a
 * frame that is not valid CDP JSON.
 *
 * @stability experimental
 * @category reasons
 * @since 4.1.6
 */
export class ProtocolError extends Schema.Error<ProtocolError>("@ibsen/cdp/CdpError/ProtocolError")({
  _tag: Schema.tag("ProtocolError"),
  method: Schema.optional(Schema.String),
  sessionId: Schema.optional(Schema.String),
  code: Schema.optional(Schema.Int),
  data: Schema.optional(Schema.Unknown),
  description: Schema.optional(Schema.String),
  cause: Schema.optional(Schema.Defect())
}) {
  readonly [ReasonTypeId] = ReasonTypeId

  override get message(): string {
    const base = this.description ?? "CDP protocol error"
    const prefix = this.method === undefined ? "" : `${this.method}: `
    return this.code === undefined ? `${prefix}${base}` : `${prefix}${base} (code ${this.code})`
  }
}

/**
 * A CDP HTTP discovery endpoint answered with a non-success status code.
 *
 * @stability experimental
 * @category reasons
 * @since 4.1.6
 */
export class HttpError extends Schema.Error<HttpError>("@ibsen/cdp/CdpError/HttpError")({
  _tag: Schema.tag("HttpError"),
  status: Schema.Int,
  url: Schema.optional(Schema.String),
  description: Schema.optional(Schema.String),
  cause: Schema.optional(Schema.Defect())
}) {
  readonly [ReasonTypeId] = ReasonTypeId

  override get message(): string {
    const base = this.url === undefined
      ? `CDP HTTP status ${this.status}`
      : `CDP HTTP status ${this.status} (${this.url})`
    return this.description === undefined ? base : `${base}: ${this.description}`
  }
}

/**
 * The CDP client, transport, or attached target session has closed or detached.
 *
 * @stability experimental
 * @category reasons
 * @since 4.1.6
 */
export class ClosedError extends Schema.Error<ClosedError>("@ibsen/cdp/CdpError/ClosedError")({
  _tag: Schema.tag("ClosedError"),
  sessionId: Schema.optional(Schema.String),
  description: Schema.optional(Schema.String)
}) {
  readonly [ReasonTypeId] = ReasonTypeId

  override get message(): string {
    if (this.description !== undefined) return this.description
    return this.sessionId === undefined ? "CDP connection closed" : `CDP session ${this.sessionId} detached`
  }
}

/**
 * A CDP command did not receive a response before its deadline elapsed.
 *
 * @stability experimental
 * @category reasons
 * @since 4.1.6
 */
export class TimeoutError extends Schema.Error<TimeoutError>("@ibsen/cdp/CdpError/TimeoutError")({
  _tag: Schema.tag("TimeoutError"),
  method: Schema.String,
  sessionId: Schema.optional(Schema.String)
}) {
  readonly [ReasonTypeId] = ReasonTypeId

  override get message(): string {
    return this.sessionId === undefined
      ? `CDP command ${this.method} timed out`
      : `CDP command ${this.method} on session ${this.sessionId} timed out`
  }
}

/**
 * A command parameter, command result, event payload, or discovery response
 * failed schema validation.
 *
 * @stability experimental
 * @category reasons
 * @since 4.1.6
 */
export class ValidationError extends Schema.Error<ValidationError>("@ibsen/cdp/CdpError/ValidationError")({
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
 * Union of CDP client, transport, and discovery failure reasons.
 *
 * @stability experimental
 * @category models
 * @since 4.1.6
 */
export type CdpErrorReason =
  | TransportError
  | ProtocolError
  | HttpError
  | ClosedError
  | TimeoutError
  | ValidationError

/**
 * Schema for the reasons carried by a {@link CdpError}.
 *
 * @stability experimental
 * @category schemas
 * @since 4.1.6
 */
export const CdpErrorReason: Schema.Union<[
  typeof TransportError,
  typeof ProtocolError,
  typeof HttpError,
  typeof ClosedError,
  typeof TimeoutError,
  typeof ValidationError
]> = Schema.Union([
  TransportError,
  ProtocolError,
  HttpError,
  ClosedError,
  TimeoutError,
  ValidationError
])

/**
 * Error wrapping a CDP failure reason.
 *
 * **Details**
 *
 * Use `Effect.catchReason` or `Effect.catchReasons` to recover from selected
 * reasons. The error's `message` and `cause` come from its reason.
 *
 * **Example** (Recovering from a protocol error)
 *
 * ```ts import.meta.vitest
 * import { Effect } from "effect"
 * import { CdpError } from "@ibsen/cdp"
 *
 * const operation = Effect.fail(new CdpError.CdpError({
 *   reason: new CdpError.TimeoutError({ method: "Page.navigate" })
 * }))
 * const recovered = operation.pipe(
 *   Effect.catchReason("CdpError", "TimeoutError", () => Effect.succeed("timed-out"))
 * )
 *
 * await Effect.runPromise(recovered) // => "timed-out"
 * ```
 *
 * @stability experimental
 * @category errors
 * @since 4.1.6
 */
export class CdpError extends Schema.Error<CdpError>("@ibsen/cdp/CdpError/CdpError")({
  _tag: Schema.tag("CdpError"),
  reason: CdpErrorReason
}) {
  readonly [TypeId] = TypeId

  override readonly cause = this.reason

  override get message(): string {
    return this.reason.message
  }
}

/**
 * Returns whether a value is a {@link CdpError}.
 *
 * @stability experimental
 * @category guards
 * @since 4.1.6
 */
export const isCdpError = (u: unknown): u is CdpError => Predicate.hasProperty(u, TypeId)

/**
 * Returns whether a value is one of the {@link CdpError} reasons.
 *
 * @stability experimental
 * @category guards
 * @since 4.1.6
 */
export const isCdpErrorReason = (u: unknown): u is CdpErrorReason => Predicate.hasProperty(u, ReasonTypeId)
