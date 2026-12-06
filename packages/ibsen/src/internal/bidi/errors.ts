import * as Effect from "effect/Effect"
import type * as Script from "../../bidi-protocol/Script.ts"
import type * as BidiError from "../../bidi/BidiError.ts"
import * as BrowserError from "../../BrowserError.ts"
import * as InternalErrors from "../errors.ts"

/** @internal */
export const fromBidiError = (error: BidiError.BidiError): BrowserError.BrowserError => {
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
    case "ProtocolError":
      return InternalErrors.fromReason(
        new BrowserError.ProtocolError({
          method: reason.method,
          code: reason.error,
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
          target: "browser",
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
export const mapBidiError = <A, R>(
  effect: Effect.Effect<A, BidiError.BidiError, R>
): Effect.Effect<A, BrowserError.BrowserError, R> => Effect.mapError(effect, fromBidiError)

/** @internal */
export const isUnsupportedProtocolError = (error: BrowserError.BrowserError): boolean =>
  error.reason._tag === "ProtocolError" &&
  (error.reason.code === "unknown command" || error.reason.code === "unsupported operation")

/** @internal */
export const ignoreUnsupported = <A, R>(
  effect: Effect.Effect<A, BrowserError.BrowserError, R>
): Effect.Effect<void, BrowserError.BrowserError, R> =>
  effect.pipe(
    Effect.asVoid,
    Effect.catch((error) =>
      isUnsupportedProtocolError(error)
        ? Effect.logDebug("Ignoring unsupported BiDi command", error)
        : Effect.fail(error)
    )
  )

/** @internal */
export const mapUnsupported =
  (feature: string, description: string) =>
  <A, R>(effect: Effect.Effect<A, BrowserError.BrowserError, R>): Effect.Effect<A, BrowserError.BrowserError, R> =>
    effect.pipe(
      Effect.catch((error) =>
        isUnsupportedProtocolError(error)
          ? InternalErrors.fromReason(
            new BrowserError.UnsupportedError({
              feature,
              description
            })
          )
          : Effect.fail(error)
      )
    )

const describeRemoteException = (value: Script.RemoteValue): string | undefined => {
  switch (value.type) {
    case "string":
      return value.value
    case "number":
    case "boolean":
    case "bigint":
      return String(value.value)
    case "null":
      return "null"
    case "undefined":
      return "undefined"
    default:
      return undefined
  }
}

/** @internal */
export const formatExceptionDetails = (details: Script.ExceptionDetails): BrowserError.BrowserError => {
  const stackTrace = InternalErrors.formatStackTrace(details.stackTrace.callFrames)
  return InternalErrors.fromReason(
    new BrowserError.EvaluationError({
      text: details.text,
      lineNumber: details.lineNumber,
      columnNumber: details.columnNumber,
      stackTrace,
      exceptionDescription: describeRemoteException(details.exception) ?? details.text
    })
  )
}
