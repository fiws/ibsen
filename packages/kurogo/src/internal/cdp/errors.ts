import * as Effect from "effect/Effect"
import * as BrowserError from "../../BrowserError.ts"
import type * as Runtime from "../../cdp-protocol/Runtime.ts"
import type * as CdpError from "../../cdp/CdpError.ts"
import * as InternalErrors from "../errors.ts"

/** @internal */
export const fromCdpError = (error: CdpError.CdpError): BrowserError.BrowserError => {
  const reason = error.reason
  switch (reason._tag) {
    case "TransportError":
      return InternalErrors.fromReason(
        new BrowserError.TransportError({
          description: reason.description,
          closeCode: reason.closeCode,
          cause: error
        })
      )
    case "HttpError":
      return InternalErrors.fromReason(
        new BrowserError.TransportError({
          description: reason.message,
          cause: error
        })
      )
    case "ProtocolError":
      return InternalErrors.fromReason(
        new BrowserError.ProtocolError({
          method: reason.method,
          code: reason.code,
          description: reason.description,
          cause: error
        })
      )
    case "ValidationError":
      return InternalErrors.fromReason(
        new BrowserError.ProtocolError({
          description: reason.description,
          cause: error
        })
      )
    case "ClosedError":
      return InternalErrors.fromReason(
        new BrowserError.ClosedError({
          target: reason.sessionId === undefined ? "browser" : "page",
          description: reason.description,
          cause: error
        })
      )
    case "TimeoutError":
      return InternalErrors.fromReason(
        new BrowserError.TimeoutError({
          operation: reason.method,
          description: reason.message,
          cause: error
        })
      )
  }
}

/** @internal */
export const mapCdpError = <A, R>(
  effect: Effect.Effect<A, CdpError.CdpError, R>
): Effect.Effect<A, BrowserError.BrowserError, R> => Effect.mapError(effect, fromCdpError)

/** @internal */
export const isUnsupportedProtocolError = (error: BrowserError.BrowserError): boolean =>
  error.reason._tag === "ProtocolError" &&
  (error.reason.code === -32601 ||
    (error.reason.description ?? error.reason.message).toLowerCase().includes("wasn't found"))

/** @internal */
export const ignoreUnsupported = <A, R>(
  effect: Effect.Effect<A, BrowserError.BrowserError, R>
): Effect.Effect<void, BrowserError.BrowserError, R> =>
  effect.pipe(
    Effect.asVoid,
    Effect.catch((error) =>
      isUnsupportedProtocolError(error)
        ? Effect.logDebug("Ignoring unsupported CDP command", error)
        : Effect.fail(error)
    )
  )

/** @internal */
export const formatExceptionDetails = (details: Runtime.ExceptionDetails): BrowserError.BrowserError => {
  const stackTrace = InternalErrors.formatStackTrace(details.stackTrace?.callFrames)
  const exceptionDescription = details.exception?.description ??
    (details.exception?.value !== undefined ? String(details.exception.value) : undefined)
  return InternalErrors.fromReason(
    new BrowserError.EvaluationError({
      text: details.text,
      lineNumber: details.lineNumber,
      columnNumber: details.columnNumber,
      stackTrace,
      exceptionDescription
    })
  )
}
