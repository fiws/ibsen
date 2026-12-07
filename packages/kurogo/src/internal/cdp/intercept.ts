import * as Effect from "effect/Effect"
import * as Base64 from "effect/encoding/Base64"
import * as Headers from "effect/http/Headers"
import * as Option from "effect/Option"
import * as Stream from "effect/Stream"
import type * as BrowserError from "../../BrowserError.ts"
import * as Fetch from "../../cdp-protocol/Fetch.ts"
import type * as Network from "../../cdp-protocol/Network.ts"
import type * as CdpClient from "../../cdp/CdpClient.ts"
import type * as CdpError from "../../cdp/CdpError.ts"
import type * as Intercept from "../../Intercept.ts"
import type * as Page from "../../Page.ts"
import * as InternalChannel from "../channel.ts"
import * as InternalEncoding from "../encoding.ts"
import type * as InternalIntercept from "../intercept.ts"
import * as CdpErrors from "./errors.ts"

const RESOURCE_TYPE_TO_CDP: Readonly<Record<Intercept.ResourceType, Network.ResourceType>> = {
  document: "Document",
  stylesheet: "Stylesheet",
  image: "Image",
  media: "Media",
  font: "Font",
  script: "Script",
  texttrack: "TextTrack",
  xhr: "XHR",
  fetch: "Fetch",
  prefetch: "Prefetch",
  eventsource: "EventSource",
  websocket: "WebSocket",
  manifest: "Manifest",
  signedexchange: "SignedExchange",
  ping: "Ping",
  cspviolationreport: "CSPViolationReport",
  preflight: "Preflight",
  fedcm: "FedCM",
  other: "Other"
}

const RESOURCE_TYPE_FROM_CDP: Readonly<Record<Network.ResourceType, Intercept.ResourceType>> = {
  Document: "document",
  Stylesheet: "stylesheet",
  Image: "image",
  Media: "media",
  Font: "font",
  Script: "script",
  TextTrack: "texttrack",
  XHR: "xhr",
  Fetch: "fetch",
  Prefetch: "prefetch",
  EventSource: "eventsource",
  WebSocket: "websocket",
  Manifest: "manifest",
  SignedExchange: "signedexchange",
  Ping: "ping",
  CSPViolationReport: "cspviolationreport",
  Preflight: "preflight",
  FedCM: "fedcm",
  Other: "other"
}

const ERROR_REASON_TO_CDP: Readonly<Record<Intercept.ErrorReason, Network.ErrorReason>> = {
  failed: "Failed",
  aborted: "Aborted",
  "timed-out": "TimedOut",
  "access-denied": "AccessDenied",
  "connection-closed": "ConnectionClosed",
  "connection-reset": "ConnectionReset",
  "connection-refused": "ConnectionRefused",
  "connection-aborted": "ConnectionAborted",
  "connection-failed": "ConnectionFailed",
  "name-not-resolved": "NameNotResolved",
  "internet-disconnected": "InternetDisconnected",
  "address-unreachable": "AddressUnreachable",
  "blocked-by-client": "BlockedByClient",
  "blocked-by-response": "BlockedByResponse"
}

const stageToCdp = (stage: Intercept.RequestStage): Fetch.RequestStage => stage === "response" ? "Response" : "Request"

/** @internal */
export const resourceTypeFromCdp = (type: string | undefined): Intercept.ResourceType =>
  type !== undefined && Object.hasOwn(RESOURCE_TYPE_FROM_CDP, type)
    ? RESOURCE_TYPE_FROM_CDP[type as Network.ResourceType]
    : "other"

const entriesToCdp = (entries: ReadonlyArray<InternalEncoding.HeaderEntry>): ReadonlyArray<Fetch.HeaderEntry> =>
  entries.map(([name, value]) => ({ name, value }))

const headersToEntries = (input: Page.HeadersInput | undefined): ReadonlyArray<Fetch.HeaderEntry> | undefined =>
  input === undefined ? undefined : entriesToCdp(InternalEncoding.headerEntriesFromInput(input))

const bareContinue = (
  session: CdpClient.CdpSession,
  requestId: Intercept.RequestId,
  responseStatusCode?: number | undefined
): Effect.Effect<void> =>
  (responseStatusCode !== undefined
    ? session.send(Fetch.continueResponse, { requestId })
    : session.send(Fetch.continueRequest, { requestId })).pipe(Effect.ignore)

const catchOrContinue = (
  method: string,
  requestId: Intercept.RequestId,
  fallback?: Effect.Effect<void> | undefined
) =>
(error: CdpError.CdpError): Effect.Effect<void> =>
  Effect.logDebug(`CDP ${method} failed`, { requestId, error }).pipe(
    Effect.andThen(
      fallback !== undefined && (error.reason._tag === "ProtocolError" || error.reason._tag === "ValidationError")
        ? fallback
        : Effect.void
    )
  )

const patternsFromEntry = (entry: InternalIntercept.InterceptorEntry): ReadonlyArray<Fetch.RequestPattern> => {
  const { resourceTypes, stage, urlPattern } = entry.compiled.pattern
  const cdpStage = stage !== undefined ? stageToCdp(stage) : undefined
  if (resourceTypes !== undefined && resourceTypes.length > 0) {
    return resourceTypes.map((resourceType) => ({
      ...(urlPattern !== undefined ? { urlPattern } : {}),
      resourceType: RESOURCE_TYPE_TO_CDP[resourceType],
      ...(cdpStage !== undefined ? { requestStage: cdpStage } : {})
    }))
  }
  return [{
    ...(urlPattern !== undefined ? { urlPattern } : {}),
    ...(cdpStage !== undefined ? { requestStage: cdpStage } : {})
  }]
}

/** @internal */
export interface CdpInterceptController {
  readonly driver: InternalIntercept.InterceptDriver
  readonly attachOopifSession: (session: CdpClient.CdpSession) => Effect.Effect<void>
  readonly detachOopifSession: (session: CdpClient.CdpSession) => void
  readonly onOopifPaused: (
    session: CdpClient.CdpSession,
    event: Fetch.RequestPausedEvent
  ) => Effect.Effect<void> | undefined
  readonly endOopifChannel: () => void
}

/** @internal */
export const makeCdpInterceptDriver = (
  cdp: CdpClient.CdpSession,
  options?: {
    readonly getOopifSessions?: (() => ReadonlyArray<CdpClient.CdpSession>) | undefined
    readonly isClosed?: (() => boolean) | undefined
    readonly ensureOpen?: Effect.Effect<void, BrowserError.BrowserError> | undefined
  }
): CdpInterceptController => {
  let currentPatterns: ReadonlyArray<Fetch.RequestPattern> | undefined = undefined
  const pausedSessions = new Map<Intercept.RequestId, Array<CdpClient.CdpSession>>()
  const oopifPausedChannel = InternalChannel.makeEventChannel<InternalIntercept.PausedRequest>({
    isClosed: options?.isClosed ?? (() => false),
    ensureOpen: options?.ensureOpen ?? Effect.void
  })

  const mapPausedEvent = (
    session: CdpClient.CdpSession,
    event: Fetch.RequestPausedEvent
  ): InternalIntercept.PausedRequest => {
    const requestId = event.requestId
    const queue = pausedSessions.get(requestId)
    if (queue !== undefined) {
      queue.push(session)
    } else {
      pausedSessions.set(requestId, [session])
    }
    const stage: Intercept.RequestStage =
      event.responseStatusCode !== undefined || event.responseErrorReason !== undefined
        ? "response"
        : "request"
    const responseHeaderEntries = event.responseHeaders?.map((entry): InternalEncoding.HeaderEntry => [
      entry.name.toLowerCase(),
      entry.value
    ])
    return {
      responseStatusCode: event.responseStatusCode,
      responseHeaderEntries,
      request: {
        requestId,
        url: event.request.url,
        method: event.request.method,
        headers: InternalEncoding.headersFromRecord(event.request.headers),
        resourceType: resourceTypeFromCdp(event.resourceType),
        postData: Option.fromNullishOr(event.request.postData),
        frameId: event.frameId,
        stage,
        responseStatusCode: Option.fromNullishOr(event.responseStatusCode),
        responseHeaders: responseHeaderEntries !== undefined
          ? Option.some(Headers.fromInput(responseHeaderEntries))
          : Option.none(),
        responseBody: session.send(Fetch.getResponseBody, { requestId }).pipe(
          CdpErrors.mapCdpError,
          Effect.flatMap((res) =>
            res.base64Encoded
              ? InternalEncoding.decodeBase64(res.body, "Fetch.getResponseBody")
              : Effect.succeed(InternalEncoding.encodeUtf8(res.body))
          )
        )
      }
    }
  }

  const takeSession = (requestId: Intercept.RequestId): CdpClient.CdpSession | undefined => {
    const queue = pausedSessions.get(requestId)
    if (queue === undefined) return undefined
    const session = queue.shift()
    if (queue.length === 0) pausedSessions.delete(requestId)
    return session
  }

  const driver: InternalIntercept.InterceptDriver = {
    sync: Effect.fnUntraced(function*(entries) {
      const patterns: Array<Fetch.RequestPattern> = []
      for (const entry of entries) {
        for (const pattern of patternsFromEntry(entry)) {
          patterns.push(pattern)
        }
      }
      yield* cdp.send(Fetch.enable, { patterns }).pipe(CdpErrors.mapCdpError, Effect.asVoid)
      currentPatterns = patterns
      const oopifs = options?.getOopifSessions?.() ?? []
      if (oopifs.length > 0) {
        yield* Effect.forEach(
          oopifs,
          (session) =>
            session.send(Fetch.enable, { patterns }).pipe(
              Effect.catch((error) => Effect.logDebug("CDP OOPIF Fetch.enable failed", { error }))
            ),
          { concurrency: "unbounded", discard: true }
        )
      }
    }),
    disable: Effect.suspend(() => {
      currentPatterns = undefined
      const oopifs = options?.getOopifSessions?.() ?? []
      const tasks: Array<Effect.Effect<void>> = [cdp.send(Fetch.disable).pipe(Effect.ignore)]
      for (const session of oopifs) {
        tasks.push(session.send(Fetch.disable).pipe(Effect.ignore))
      }
      return tasks.length === 1 ? tasks[0] : Effect.all(tasks, { concurrency: "unbounded", discard: true })
    }),
    subscribePaused: cdp.subscribe(Fetch.requestPaused).pipe(
      CdpErrors.mapCdpError,
      Effect.map((stream) =>
        stream.pipe(
          Stream.map((event) => mapPausedEvent(cdp, event)),
          Stream.mapError(CdpErrors.fromCdpError)
        )
      )
    ),
    subscribeAdditionalPaused: oopifPausedChannel.subscribe.pipe(
      Effect.tap(() => Effect.addFinalizer(() => Effect.sync(() => pausedSessions.clear())))
    ),
    continueRequest: (requestId, overrides) =>
      Effect.suspend(() => {
        const session = takeSession(requestId)
        if (session === undefined) return Effect.void
        const hasOverrides = overrides.url !== undefined ||
          overrides.method !== undefined ||
          overrides.headers !== undefined ||
          overrides.postData !== undefined
        return session.send(Fetch.continueRequest, {
          requestId,
          url: overrides.url,
          method: overrides.method,
          headers: headersToEntries(overrides.headers),
          postData: overrides.postData !== undefined ? Base64.encode(overrides.postData) : undefined
        }).pipe(
          Effect.catch(
            catchOrContinue(
              "Fetch.continueRequest",
              requestId,
              hasOverrides ? bareContinue(session, requestId) : undefined
            )
          )
        )
      }),
    continueResponse: (requestId, overrides, responseStatusCode) =>
      Effect.suspend(() => {
        const session = takeSession(requestId)
        if (session === undefined) return Effect.void
        // Error-stage pauses (responseErrorReason without responseStatusCode) require continueRequest in CDP.
        if (responseStatusCode === undefined) {
          return session.send(Fetch.continueRequest, { requestId }).pipe(
            Effect.catch(catchOrContinue("Fetch.continueRequest", requestId))
          )
        }
        const hasOverrides = overrides.headers !== undefined
        return session.send(Fetch.continueResponse, {
          requestId,
          ...(hasOverrides
            ? {
              responseCode: responseStatusCode,
              responseHeaders: headersToEntries(overrides.headers)
            }
            : {})
        }).pipe(
          Effect.catch(
            catchOrContinue(
              "Fetch.continueResponse",
              requestId,
              hasOverrides ? bareContinue(session, requestId, responseStatusCode) : undefined
            )
          )
        )
      }),
    fulfillRequest: (requestId, response) =>
      Effect.suspend(() => {
        const session = takeSession(requestId)
        if (session === undefined) return Effect.void
        return session.send(Fetch.fulfillRequest, {
          requestId,
          responseCode: response.status,
          responsePhrase: response.statusText,
          responseHeaders: entriesToCdp(response.headers),
          // At response stage, omitting `body` instructs CDP to reuse the original server body.
          body: response.bodyBase64 ?? (response.responseStatusCode !== undefined ? "" : undefined)
        }).pipe(
          Effect.catch(
            catchOrContinue(
              "Fetch.fulfillRequest",
              requestId,
              bareContinue(session, requestId, response.responseStatusCode)
            )
          )
        )
      }),
    failRequest: (requestId, reason) =>
      Effect.suspend(() => {
        const session = takeSession(requestId)
        if (session === undefined) return Effect.void
        return session.send(Fetch.failRequest, {
          requestId,
          errorReason: ERROR_REASON_TO_CDP[reason]
        }).pipe(
          Effect.catch(catchOrContinue("Fetch.failRequest", requestId))
        )
      })
  }

  return {
    driver,
    attachOopifSession: Effect.fnUntraced(function*(session) {
      let applied: ReadonlyArray<Fetch.RequestPattern> | undefined = undefined
      while (currentPatterns !== applied) {
        const target: ReadonlyArray<Fetch.RequestPattern> | undefined = currentPatterns
        if (target === undefined) {
          yield* session.send(Fetch.disable).pipe(Effect.ignore)
          applied = undefined
          continue
        }
        const ok = yield* session.send(Fetch.enable, { patterns: target }).pipe(
          Effect.as(true),
          Effect.catch((error) => Effect.logDebug("CDP OOPIF Fetch.enable failed", { error }).pipe(Effect.as(false)))
        )
        if (!ok) return
        applied = target
      }
    }),
    detachOopifSession: (session) => {
      for (const [requestId, queue] of pausedSessions) {
        const kept = queue.filter((s) => s !== session)
        if (kept.length === 0) pausedSessions.delete(requestId)
        else if (kept.length !== queue.length) pausedSessions.set(requestId, kept)
      }
    },
    onOopifPaused: (session, event) => {
      if (!oopifPausedChannel.hasSubscribers()) {
        return bareContinue(session, event.requestId, event.responseStatusCode)
      }
      oopifPausedChannel.publish(mapPausedEvent(session, event))
      return undefined
    },
    endOopifChannel: oopifPausedChannel.end
  }
}
