import * as Effect from "effect/Effect"
import * as Base64 from "effect/encoding/Base64"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import * as Headers from "effect/http/Headers"
import * as Option from "effect/Option"
import * as Result from "effect/Result"
import type * as Scope from "effect/Scope"
import * as Stream from "effect/Stream"
import type * as BrowsingContext from "../../bidi-protocol/BrowsingContext.ts"
import * as Network from "../../bidi-protocol/Network.ts"
import type * as BidiClient from "../../bidi/BidiClient.ts"
import type * as BidiError from "../../bidi/BidiError.ts"
import type * as Intercept from "../../Intercept.ts"
import type * as Page from "../../Page.ts"
import * as InternalEncoding from "../encoding.ts"
import type * as InternalIntercept from "../intercept.ts"
import * as BidiErrors from "./errors.ts"

/** @internal */
export const bytesValueToString = (value: Network.BytesValue): string => {
  if (value.type === "string") return value.value
  const decoded = Base64.decode(value.value)
  if (Result.isFailure(decoded)) return ""
  return InternalEncoding.decodeUtf8(decoded.success)
}

/** @internal */
export const bytesValueToUint8Array = (
  value: Network.BytesValue,
  method: string
) =>
  value.type === "string"
    ? Effect.succeed(InternalEncoding.encodeUtf8(value.value))
    : InternalEncoding.decodeBase64(value.value, method)

/** @internal */
export const headersFromBidi = (entries: ReadonlyArray<Network.Header>): Headers.Headers =>
  Headers.fromInput(entries.map((entry) => [entry.name, bytesValueToString(entry.value)] as const))

const entriesToBidi = (entries: ReadonlyArray<InternalEncoding.HeaderEntry>): ReadonlyArray<Network.Header> =>
  entries.map(([name, value]) => ({
    name,
    value: { type: "string" as const, value }
  }))

/** @internal */
export const headersToBidi = (input: Page.HeadersInput | undefined): ReadonlyArray<Network.Header> | undefined =>
  input === undefined ? undefined : entriesToBidi(InternalEncoding.headerEntriesFromInput(input))

const catchOrContinue = (
  method: string,
  requestId: Network.Request,
  fallback?: Effect.Effect<void> | undefined
) =>
(error: BidiError.BidiError): Effect.Effect<void> =>
  Effect.logDebug(`BiDi ${method} failed`, { requestId, error }).pipe(
    Effect.andThen(
      fallback !== undefined &&
        ((error.reason._tag === "ProtocolError" && error.reason.error !== "no such request") ||
          error.reason._tag === "ValidationError")
        ? fallback
        : Effect.void
    )
  )

const DESTINATION_TO_RESOURCE_TYPE: Readonly<Record<string, Intercept.ResourceType>> = {
  document: "document",
  iframe: "document",
  frame: "document",
  style: "stylesheet",
  image: "image",
  audio: "media",
  video: "media",
  track: "texttrack",
  font: "font",
  script: "script",
  worker: "script",
  sharedworker: "script",
  serviceworker: "script",
  manifest: "manifest",
  report: "cspviolationreport"
}

/** @internal */
export const resourceTypeFromBidi = (
  destination: string,
  initiatorType: string | null
): Intercept.ResourceType => {
  if (Object.hasOwn(DESTINATION_TO_RESOURCE_TYPE, destination)) {
    return DESTINATION_TO_RESOURCE_TYPE[destination]
  }
  if (initiatorType === "xmlhttprequest") return "xhr"
  if (initiatorType === "fetch") return "fetch"
  if (initiatorType === "beacon") return "ping"
  if (initiatorType === "img" || initiatorType === "image") return "image"
  if (initiatorType === "script") return "script"
  if (initiatorType === "link" || initiatorType === "css") return "stylesheet"
  return "other"
}

/** @internal */
export const makeBidiInterceptDriver = (options: {
  readonly bidi: BidiClient.BidiClient
  readonly contextId: BrowsingContext.BrowsingContext
  readonly ownerScope: Scope.Scope
  readonly belongsToPage: (contextId: BrowsingContext.BrowsingContext | null) => boolean
  readonly getResponseCollector?: (() => Network.Collector | undefined) | undefined
}): InternalIntercept.InterceptDriver => {
  const { belongsToPage, bidi, contextId, getResponseCollector, ownerScope } = options
  const activeIntercepts: Array<Network.Intercept> = []

  const getResponseBody = (requestId: Network.Request) =>
    Effect.suspend(() => {
      const collector = getResponseCollector?.()
      return bidi.send(Network.getData, {
        dataType: "response",
        request: requestId,
        ...(collector !== undefined ? { collector } : {})
      }).pipe(
        BidiErrors.mapBidiError,
        Effect.flatMap((res) => bytesValueToUint8Array(res.bytes, "network.getData"))
      )
    })

  const clearIntercepts = Effect.suspend(() => {
    if (activeIntercepts.length === 0) return Effect.void
    const toRemove = activeIntercepts.splice(0, activeIntercepts.length)
    return Effect.forEach(
      toRemove,
      (intercept) => bidi.send(Network.removeIntercept, { intercept }).pipe(Effect.ignore),
      { concurrency: "unbounded", discard: true }
    )
  })

  return {
    sync: (entries) =>
      Effect.uninterruptible(
        Effect.gen(function*() {
          const phasesSet = new Set<Network.InterceptPhase>()
          for (const entry of entries) {
            phasesSet.add(entry.compiled.pattern.stage === "response" ? "responseStarted" : "beforeRequestSent")
          }
          const phases = Array.from(phasesSet)
          let abandoned = false
          let addedIntercept: Network.Intercept | undefined = undefined
          const addFiber = yield* bidi.send(Network.addIntercept, {
            phases,
            contexts: [contextId]
          }).pipe(
            BidiErrors.mapBidiError,
            Effect.tap((added) =>
              Effect.uninterruptible(
                Effect.suspend(() => {
                  if (abandoned) {
                    return bidi.send(Network.removeIntercept, { intercept: added.intercept }).pipe(Effect.ignore)
                  }
                  addedIntercept = added.intercept
                  return Effect.void
                })
              )
            ),
            Effect.forkIn(ownerScope, { startImmediately: true, uninterruptible: false })
          )
          const exit = yield* Effect.exit(Effect.interruptible(Fiber.join(addFiber)))
          if (Exit.isFailure(exit)) {
            abandoned = true
            if (addedIntercept !== undefined) {
              const orphan = addedIntercept
              addedIntercept = undefined
              yield* bidi.send(Network.removeIntercept, { intercept: orphan }).pipe(Effect.ignore)
            }
            return yield* Effect.failCause(exit.cause)
          }
          // Swap intercepts atomically: remove old ones only after the new intercept is active
          const stale = activeIntercepts.splice(0, activeIntercepts.length)
          activeIntercepts.push(exit.value.intercept)
          if (stale.length > 0) {
            yield* Effect.forEach(
              stale,
              (intercept) => bidi.send(Network.removeIntercept, { intercept }).pipe(Effect.ignore),
              { concurrency: "unbounded", discard: true }
            )
          }
        })
      ),
    disable: clearIntercepts,
    subscribePaused: bidi.subscribe(Network.beforeRequestSent).pipe(
      BidiErrors.mapBidiError,
      Effect.map((beforeStream) =>
        beforeStream.pipe(
          Stream.filter((ev) => ev.isBlocked && belongsToPage(ev.context)),
          Stream.map((ev): InternalIntercept.PausedRequest => {
            const requestId = ev.request.request
            return {
              request: {
                requestId,
                url: ev.request.url,
                method: ev.request.method,
                headers: headersFromBidi(ev.request.headers),
                resourceType: resourceTypeFromBidi(ev.request.destination, ev.request.initiatorType),
                postData: Option.none(),
                frameId: ev.context ?? contextId,
                stage: "request",
                responseStatusCode: Option.none(),
                responseHeaders: Option.none(),
                responseBody: getResponseBody(requestId)
              }
            }
          }),
          Stream.mapError(BidiErrors.fromBidiError)
        )
      )
    ),
    subscribeAdditionalPaused: bidi.subscribe(Network.responseStarted).pipe(
      BidiErrors.mapBidiError,
      Effect.map((responseStream) =>
        responseStream.pipe(
          Stream.filter((ev) => ev.isBlocked && belongsToPage(ev.context)),
          Stream.map((ev): InternalIntercept.PausedRequest => {
            const requestId = ev.request.request
            const responseHeaderEntries = ev.response.headers.map((entry): InternalEncoding.HeaderEntry => [
              entry.name.toLowerCase(),
              bytesValueToString(entry.value)
            ])
            return {
              responseStatusCode: ev.response.status,
              responseHeaderEntries,
              request: {
                requestId,
                url: ev.request.url,
                method: ev.request.method,
                headers: headersFromBidi(ev.request.headers),
                resourceType: resourceTypeFromBidi(ev.request.destination, ev.request.initiatorType),
                postData: Option.none(),
                frameId: ev.context ?? contextId,
                stage: "response",
                responseStatusCode: Option.some(ev.response.status),
                responseHeaders: Option.some(Headers.fromInput(responseHeaderEntries)),
                responseBody: getResponseBody(requestId)
              }
            }
          }),
          Stream.mapError(BidiErrors.fromBidiError)
        )
      )
    ),
    continueRequest: (requestId, overrides) => {
      const hasOverrides = overrides.url !== undefined ||
        overrides.method !== undefined ||
        overrides.headers !== undefined ||
        overrides.postData !== undefined
      return bidi.send(Network.continueRequest, {
        request: requestId,
        url: overrides.url,
        method: overrides.method,
        headers: headersToBidi(overrides.headers),
        body: overrides.postData !== undefined
          ? typeof overrides.postData === "string"
            ? { type: "string", value: overrides.postData }
            : { type: "base64", value: Base64.encode(overrides.postData) }
          : undefined
      }).pipe(
        Effect.catch(
          catchOrContinue(
            "network.continueRequest",
            requestId,
            hasOverrides ? bidi.send(Network.continueRequest, { request: requestId }).pipe(Effect.ignore) : undefined
          )
        )
      )
    },
    continueResponse: (requestId, overrides, responseStatusCode) => {
      const hasOverrides = overrides.headers !== undefined
      return bidi.send(Network.continueResponse, {
        request: requestId,
        statusCode: hasOverrides ? responseStatusCode : undefined,
        headers: headersToBidi(overrides.headers)
      }).pipe(
        Effect.catch(
          catchOrContinue(
            "network.continueResponse",
            requestId,
            hasOverrides ? bidi.send(Network.continueResponse, { request: requestId }).pipe(Effect.ignore) : undefined
          )
        )
      )
    },
    fulfillRequest: (requestId, response) =>
      bidi.send(Network.provideResponse, {
        request: requestId,
        statusCode: response.status,
        reasonPhrase: response.statusText,
        headers: entriesToBidi(response.headers),
        body: response.bodyBase64 !== undefined
          ? { type: "base64", value: response.bodyBase64 }
          : undefined
      }).pipe(
        Effect.catch(
          catchOrContinue(
            "network.provideResponse",
            requestId,
            (response.stage === "response"
              ? bidi.send(Network.continueResponse, { request: requestId })
              : bidi.send(Network.continueRequest, { request: requestId })).pipe(Effect.ignore)
          )
        )
      ),
    failRequest: (requestId) =>
      bidi.send(Network.failRequest, { request: requestId }).pipe(
        Effect.catch((error) => Effect.logDebug("BiDi network.failRequest failed", { requestId, error }))
      )
  }
}
