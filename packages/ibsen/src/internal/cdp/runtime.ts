import * as Runtime from "../../cdp-protocol/Runtime.ts"
import type * as CdpClient from "../../cdp/CdpClient.ts"
import * as Effect from "effect/Effect"
import * as BrowserError from "../../BrowserError.ts"
import * as InternalErrors from "../errors.ts"
import * as InternalJs from "../js.ts"
import * as CdpErrors from "./errors.ts"

const isMissingExecutionContextError = (error: BrowserError.BrowserError): boolean => {
  if (error.reason._tag !== "ProtocolError") return false
  const text = (error.reason.description ?? error.reason.message).toLowerCase()
  return text.includes("cannot find context") ||
    text.includes("no execution context") ||
    text.includes("uniquecontextid")
}

const failWithException = (
  cdp: CdpClient.CdpSession,
  details: Runtime.ExceptionDetails
): Effect.Effect<never, BrowserError.BrowserError> =>
  releaseObject(cdp, details.exception?.objectId).pipe(
    Effect.andThen(CdpErrors.formatExceptionDetails(details))
  )

const wrappedFunctionCache = new WeakMap<(...args: ReadonlyArray<any>) => unknown, string>()

const getWrappedFunctionDeclaration = (fn: (...args: ReadonlyArray<any>) => unknown): string => {
  let cached = wrappedFunctionCache.get(fn)
  if (cached === undefined) {
    cached = InternalJs.wrapFunctionDeclaration(fn, "...args")
    wrappedFunctionCache.set(fn, cached)
  }
  return cached
}

/** @internal */
export const serializeCallArguments = (
  args: ReadonlyArray<unknown>
): ReadonlyArray<Runtime.CallArgument> | undefined => {
  if (args.length === 0) return undefined
  return args.map((value) => {
    if (value === undefined) return {}
    if (typeof value === "number") {
      if (Number.isNaN(value)) return { unserializableValue: "NaN" }
      if (value === Infinity) return { unserializableValue: "Infinity" }
      if (value === -Infinity) return { unserializableValue: "-Infinity" }
      if (Object.is(value, -0)) return { unserializableValue: "-0" }
    }
    if (typeof value === "bigint") {
      return { unserializableValue: `${value.toString()}n` }
    }
    return { value }
  })
}

/** @internal */
export const decodeRemoteObject = (object: Runtime.RemoteObject | undefined): unknown => {
  if (object === undefined) return undefined
  if (object.unserializableValue !== undefined) {
    switch (object.unserializableValue) {
      case "NaN":
        return Number.NaN
      case "Infinity":
        return Infinity
      case "-Infinity":
        return -Infinity
      case "-0":
        return -0
      default:
        if (object.unserializableValue.endsWith("n")) {
          return BigInt(object.unserializableValue.slice(0, -1))
        }
        return object.unserializableValue
    }
  }
  return object.value
}

/** @internal */
export const releaseObject = (
  cdp: CdpClient.CdpSession,
  objectId: Runtime.RemoteObjectId | undefined
): Effect.Effect<void> =>
  objectId === undefined
    ? Effect.void
    : cdp.send(Runtime.releaseObject, { objectId }).pipe(Effect.ignore)

/** @internal */
export const callFunction = Effect.fnUntraced(function*(options: {
  readonly cdp: CdpClient.CdpSession
  readonly functionDeclaration: string
  readonly args?: ReadonlyArray<Runtime.CallArgument> | undefined
  readonly executionContextId?: Runtime.ExecutionContextId | undefined
  readonly onStaleExecutionContext?: ((id: Runtime.ExecutionContextId) => void) | undefined
  readonly allowGlobalFallback?: boolean | undefined
  readonly objectId?: Runtime.RemoteObjectId | undefined
  readonly returnByValue?: boolean | undefined
  readonly awaitPromise?: boolean | undefined
}): Effect.fn.Return<Runtime.RemoteObject, BrowserError.BrowserError> {
  const invokeOnGlobal = (): Effect.Effect<Runtime.RemoteObject, BrowserError.BrowserError> =>
    Effect.uninterruptibleMask((restore) =>
      Effect.gen(function*() {
        const globalResult = yield* restore(
          options.cdp.send(Runtime.evaluate, {
            expression: "globalThis",
            returnByValue: false
          }).pipe(CdpErrors.mapCdpError)
        )
        if (globalResult.exceptionDetails !== undefined) {
          return yield* failWithException(options.cdp, globalResult.exceptionDetails)
        }
        const targetObjectId = globalResult.result.objectId
        return yield* restore(
          options.cdp.send(Runtime.callFunctionOn, {
            functionDeclaration: options.functionDeclaration,
            arguments: options.args,
            objectId: targetObjectId,
            returnByValue: options.returnByValue ?? true,
            awaitPromise: options.awaitPromise ?? true
          }).pipe(CdpErrors.mapCdpError)
        ).pipe(
          Effect.flatMap((response) =>
            response.exceptionDetails !== undefined
              ? failWithException(options.cdp, response.exceptionDetails)
              : Effect.succeed(response.result)
          ),
          Effect.ensuring(releaseObject(options.cdp, targetObjectId))
        )
      })
    )

  if (options.objectId === undefined && options.executionContextId === undefined) {
    if (options.allowGlobalFallback === false) {
      return yield* InternalErrors.fromReason(
        new BrowserError.ProtocolError({
          method: "Runtime.callFunctionOn",
          description: "Cannot find execution context"
        })
      )
    }
    return yield* invokeOnGlobal()
  }

  const params: Runtime.CallFunctionOnParams = {
    functionDeclaration: options.functionDeclaration,
    arguments: options.args,
    executionContextId: options.objectId === undefined ? options.executionContextId : undefined,
    objectId: options.objectId,
    returnByValue: options.returnByValue ?? true,
    awaitPromise: options.awaitPromise ?? true
  }

  const response = yield* options.cdp.send(Runtime.callFunctionOn, params).pipe(
    CdpErrors.mapCdpError,
    Effect.catch((error) => {
      if (
        options.objectId === undefined &&
        options.executionContextId !== undefined &&
        InternalErrors.isTransientEvaluationError(error)
      ) {
        options.onStaleExecutionContext?.(options.executionContextId)
        // Only fall back to globalThis when the execution context ID was already gone before `fn` ran;
        // do not re-execute potentially side-effecting functions destroyed mid-execution by navigation.
        if (options.allowGlobalFallback !== false && isMissingExecutionContextError(error)) {
          return invokeOnGlobal().pipe(Effect.map((result) => ({ result }) as Runtime.CallFunctionOnResult))
        }
      }
      return Effect.fail(error)
    })
  )

  if (response.exceptionDetails !== undefined) {
    return yield* failWithException(options.cdp, response.exceptionDetails)
  }

  return response.result
})

/** @internal */
export const evaluateFunction = <Args extends ReadonlyArray<unknown>, R>(options: {
  readonly cdp: CdpClient.CdpSession
  readonly getExecutionContextId: () => Runtime.ExecutionContextId | undefined
  readonly onStaleExecutionContext?: ((id: Runtime.ExecutionContextId) => void) | undefined
  readonly allowGlobalFallback?: boolean | undefined
  readonly fn: (...args: Args) => R | Promise<R>
  readonly args: Args
}): Effect.Effect<Awaited<R>, BrowserError.BrowserError> =>
  Effect.suspend(() =>
    callFunction({
      cdp: options.cdp,
      functionDeclaration: getWrappedFunctionDeclaration(options.fn),
      args: serializeCallArguments(options.args),
      executionContextId: options.getExecutionContextId(),
      onStaleExecutionContext: options.onStaleExecutionContext,
      allowGlobalFallback: options.allowGlobalFallback,
      returnByValue: true,
      awaitPromise: true
    }).pipe(Effect.map((result) => decodeRemoteObject(result) as Awaited<R>))
  )
