import * as Context from "effect/Context"
import * as Deferred from "effect/Deferred"
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as BrowserError from "../BrowserError.ts"

/** @internal */
export const DefaultTimeout: Context.Reference<Duration.Duration | undefined> = Context.Reference<
  Duration.Duration | undefined
>("kurogo/Browser/DefaultTimeout", {
  defaultValue: () => undefined
})

/** @internal */
export const fromReason = (reason: BrowserError.BrowserErrorReason): BrowserError.BrowserError =>
  new BrowserError.BrowserError({ reason })

const TRANSIENT_PROTOCOL_CODES = new Set([
  "no such frame",
  "no such node",
  "no such handle",
  "no such element"
])

const MISSING_EXECUTION_CONTEXT_FRAGMENTS: ReadonlyArray<string> = [
  "cannot find context with specified id",
  "cannot find context with id",
  "cannot find execution context",
  "no execution context",
  "uniquecontextid not found"
]

const TRANSIENT_EVALUATION_FRAGMENTS: ReadonlyArray<string> = [
  "execution context was destroyed",
  "cannot find context with specified id",
  "cannot find execution context",
  "inspected target navigated or closed",
  "could not find node with given id",
  "node does not belong to the document",
  "discardedbrowsingcontexterror",
  "browsing context has been discarded",
  "actor destroyed",
  "frame was detached",
  "frame detached",
  "detached from document"
]

/** @internal */
export const formatStackTrace = (
  callFrames:
    | ReadonlyArray<{
      readonly functionName: string
      readonly url: string
      readonly lineNumber: number
      readonly columnNumber: number
    }>
    | undefined
): string | undefined =>
  callFrames === undefined || callFrames.length === 0
    ? undefined
    : callFrames
      .map((frame) => {
        const name = frame.functionName.length > 0 ? frame.functionName : "<anonymous>"
        const loc = frame.url.length > 0 ? `${frame.url}:${frame.lineNumber + 1}:${frame.columnNumber + 1}` : "<eval>"
        return `    at ${name} (${loc})`
      })
      .join("\n")

const isInvalidParamsProtocolCode = (code: number | string | undefined): boolean =>
  code === -32602 || code === "invalid argument"

const matchesMissingContextMessage = (msg: string): boolean =>
  MISSING_EXECUTION_CONTEXT_FRAGMENTS.some((fragment) => msg.includes(fragment))

/** @internal */
export const isMissingExecutionContextError = (error: BrowserError.BrowserError): boolean => {
  const reason = error.reason
  if (reason._tag !== "ProtocolError" || isInvalidParamsProtocolCode(reason.code)) return false
  return matchesMissingContextMessage((reason.description ?? reason.message).toLowerCase())
}

/** @internal */
export const isTransientEvaluationError = (error: BrowserError.BrowserError): boolean => {
  const reason = error.reason
  if (reason._tag === "ProtocolError") {
    if (typeof reason.code === "string" && TRANSIENT_PROTOCOL_CODES.has(reason.code)) {
      return true
    }
    const msg = (reason.description ?? reason.message).toLowerCase()
    return (!isInvalidParamsProtocolCode(reason.code) && matchesMissingContextMessage(msg)) ||
      TRANSIENT_EVALUATION_FRAGMENTS.some((fragment) => msg.includes(fragment))
  }
  if (reason._tag === "EvaluationError") {
    const msg = reason.message.toLowerCase()
    return TRANSIENT_EVALUATION_FRAGMENTS.some((fragment) => msg.includes(fragment))
  }
  return false
}

/** @internal */
export const failDeferredClosed = (
  done: Deferred.Deferred<void, BrowserError.BrowserError>,
  ensureOpen?: Effect.Effect<void, BrowserError.BrowserError> | undefined,
  fallbackTarget: "browser" | "page" | "frame" = "page"
): Effect.Effect<void> =>
  (ensureOpen ?? Effect.void).pipe(
    Effect.matchEffect({
      onFailure: (error) => Deferred.fail(done, error),
      onSuccess: () => Deferred.fail(done, fromReason(new BrowserError.ClosedError({ target: fallbackTarget })))
    }),
    Effect.asVoid
  )

/** @internal */
export const withDefaultTimeout = (
  operation: string,
  selector?: string | undefined,
  fallbackTimeout?: Duration.Duration | undefined
) =>
<A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E | BrowserError.BrowserError, R> =>
  Effect.flatMap(DefaultTimeout, (ambient) => {
    const duration = ambient ?? fallbackTimeout
    if (duration === undefined || Duration.equals(duration, Duration.infinity)) return effect
    return Effect.timeoutOrElse(effect, {
      duration,
      orElse: () =>
        Effect.fail(
          fromReason(
            new BrowserError.TimeoutError({
              operation,
              selector,
              duration: Duration.format(duration)
            })
          )
        )
    })
  })
