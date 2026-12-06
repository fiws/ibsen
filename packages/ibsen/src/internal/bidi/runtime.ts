import type * as BrowsingContext from "@ibsen/bidi-protocol/BrowsingContext"
import * as Script from "@ibsen/bidi-protocol/Script"
import type * as BidiClient from "@ibsen/bidi/BidiClient"
import * as Effect from "effect/Effect"
import * as BrowserError from "../../BrowserError.ts"
import * as InternalErrors from "../errors.ts"
import * as InternalJs from "../js.ts"
import * as BidiErrors from "./errors.ts"

const serializeLocalValueSeen = (value: unknown, seen: Set<object>): Script.LocalValue => {
  if (value === undefined) return { type: "undefined" }
  if (value === null) return { type: "null" }
  if (typeof value === "string") return { type: "string", value }
  if (typeof value === "boolean") return { type: "boolean", value }
  if (typeof value === "bigint") return { type: "bigint", value: value.toString() }
  if (typeof value === "number") {
    if (Number.isNaN(value)) return { type: "number", value: "NaN" }
    if (value === Infinity) return { type: "number", value: "Infinity" }
    if (value === -Infinity) return { type: "number", value: "-Infinity" }
    if (Object.is(value, -0)) return { type: "number", value: "-0" }
    return { type: "number", value }
  }
  if (value instanceof Date) {
    return { type: "date", value: value.toISOString() }
  }
  if (value instanceof RegExp) {
    return { type: "regexp", value: { pattern: value.source, flags: value.flags } }
  }
  if (typeof value === "object") {
    if (seen.has(value)) {
      throw new TypeError("Cannot serialize circular structure for BiDi script argument")
    }
    seen.add(value)
    try {
      if (Array.isArray(value)) {
        return { type: "array", value: value.map((item) => serializeLocalValueSeen(item, seen)) }
      }
      if (value instanceof Set) {
        return { type: "set", value: Array.from(value, (item) => serializeLocalValueSeen(item, seen)) }
      }
      if (value instanceof Map) {
        return {
          type: "map",
          value: Array.from(
            value.entries(),
            ([k, v]) => [serializeLocalValueSeen(k, seen), serializeLocalValueSeen(v, seen)] as const
          )
        }
      }
      const entries: Array<readonly [string, Script.LocalValue]> = []
      for (const [k, v] of Object.entries(value)) {
        entries.push([k, serializeLocalValueSeen(v, seen)] as const)
      }
      return { type: "object", value: entries }
    } finally {
      seen.delete(value)
    }
  }
  return { type: "undefined" }
}

const serializeCallArguments = (
  args: ReadonlyArray<unknown>
): ReadonlyArray<Script.LocalValue> => {
  const seen = new Set<object>()
  return args.map((arg) => serializeLocalValueSeen(arg, seen))
}

/** @internal */
export const serializeCallArgumentsEffect = (
  args: ReadonlyArray<unknown>
): Effect.Effect<ReadonlyArray<Script.LocalValue>, BrowserError.BrowserError> =>
  Effect.try({
    try: () => serializeCallArguments(args),
    catch: (cause) =>
      InternalErrors.fromReason(
        new BrowserError.EvaluationError({
          text: "Failed to serialize script arguments",
          exceptionDescription: cause instanceof Error ? cause.message : String(cause)
        })
      )
  })

const decodeRemoteValueInner = (
  remote: Script.RemoteValue | undefined,
  seen: Map<string, unknown>
): unknown => {
  if (remote === undefined) return undefined
  const internalId = "internalId" in remote ? remote.internalId : undefined
  if (internalId !== undefined && seen.has(internalId)) {
    return seen.get(internalId)
  }
  switch (remote.type) {
    case "undefined":
      return undefined
    case "null":
      return null
    case "string":
      return remote.value
    case "boolean":
      return remote.value
    case "number": {
      if (typeof remote.value === "number") return remote.value
      switch (remote.value) {
        case "NaN":
          return Number.NaN
        case "-0":
          return -0
        case "Infinity":
          return Infinity
        case "-Infinity":
          return -Infinity
      }
      return Number(remote.value)
    }
    case "bigint":
      return BigInt(remote.value)
    case "date": {
      const value = new Date(remote.value)
      if (internalId !== undefined) seen.set(internalId, value)
      return value
    }
    case "regexp": {
      const value = new RegExp(remote.value.pattern, remote.value.flags)
      if (internalId !== undefined) seen.set(internalId, value)
      return value
    }
    case "array":
    case "nodelist":
    case "htmlcollection": {
      const arr: Array<unknown> = []
      if (internalId !== undefined) seen.set(internalId, arr)
      if (remote.value !== undefined) {
        for (const item of remote.value) {
          arr.push(decodeRemoteValueInner(item, seen))
        }
      }
      return arr
    }
    case "set": {
      const set = new Set<unknown>()
      if (internalId !== undefined) seen.set(internalId, set)
      if (remote.value !== undefined) {
        for (const item of remote.value) {
          set.add(decodeRemoteValueInner(item, seen))
        }
      }
      return set
    }
    case "map": {
      const result = new Map<unknown, unknown>()
      if (internalId !== undefined) seen.set(internalId, result)
      if (remote.value !== undefined) {
        for (const [k, v] of remote.value) {
          const decodedKey = typeof k === "string" ? k : decodeRemoteValueInner(k, seen)
          result.set(decodedKey, decodeRemoteValueInner(v, seen))
        }
      }
      return result
    }
    case "object": {
      const obj: Record<string, unknown> = {}
      if (internalId !== undefined) seen.set(internalId, obj)
      if (remote.value !== undefined) {
        for (const [k, v] of remote.value) {
          const key = typeof k === "string" ? k : String(decodeRemoteValueInner(k, seen))
          Object.defineProperty(obj, key, {
            value: decodeRemoteValueInner(v, seen),
            enumerable: true,
            configurable: true,
            writable: true
          })
        }
      }
      return obj
    }
    default:
      return undefined
  }
}

/** @internal */
export const decodeRemoteValue = (remote: Script.RemoteValue | undefined): unknown =>
  decodeRemoteValueInner(remote, new Map())

/** @internal */
export const disownHandles = (
  bidi: BidiClient.BidiClient,
  context: BrowsingContext.BrowsingContext,
  handles: ReadonlyArray<Script.Handle>
): Effect.Effect<void> =>
  handles.length === 0
    ? Effect.void
    : bidi.send(Script.disown, { target: { context }, handles }).pipe(Effect.ignore)

/** @internal */
export const callFunction = Effect.fnUntraced(function*(options: {
  readonly bidi: BidiClient.BidiClient
  readonly context: BrowsingContext.BrowsingContext
  readonly functionDeclaration: string
  readonly args?: ReadonlyArray<Script.LocalValue> | undefined
  readonly thisArg?: Script.LocalValue | undefined
  readonly awaitPromise?: boolean | undefined
  readonly resultOwnership?: Script.ResultOwnership | undefined
  readonly serializationOptions?: Script.SerializationOptions | undefined
}): Effect.fn.Return<Script.RemoteValue, BrowserError.BrowserError> {
  const response = yield* options.bidi.send(Script.callFunction, {
    functionDeclaration: options.functionDeclaration,
    target: { context: options.context },
    arguments: options.args,
    this: options.thisArg,
    awaitPromise: options.awaitPromise ?? true,
    resultOwnership: options.resultOwnership,
    serializationOptions: options.serializationOptions
  }).pipe(BidiErrors.mapBidiError)

  if (response.type === "exception") {
    return yield* BidiErrors.formatExceptionDetails(response.exceptionDetails)
  }

  return response.result
})

/** @internal */
export const evaluateFunction = <Args extends ReadonlyArray<unknown>, R>(options: {
  readonly bidi: BidiClient.BidiClient
  readonly context: BrowsingContext.BrowsingContext
  readonly fn: (...args: Args) => R | Promise<R>
  readonly args: Args
}): Effect.Effect<Awaited<R>, BrowserError.BrowserError> =>
  serializeCallArgumentsEffect(options.args).pipe(
    Effect.flatMap((args) =>
      callFunction({
        bidi: options.bidi,
        context: options.context,
        functionDeclaration: InternalJs.wrapFunctionDeclaration(options.fn, "...args"),
        args,
        awaitPromise: true,
        serializationOptions: { maxObjectDepth: 64 }
      })
    ),
    Effect.map((result) => decodeRemoteValue(result) as Awaited<R>)
  )
