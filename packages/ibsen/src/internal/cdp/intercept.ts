import * as Fetch from "@ibsen/cdp-protocol/Fetch"
import type * as Network from "@ibsen/cdp-protocol/Network"
import type * as CdpClient from "@ibsen/cdp/CdpClient"
import * as Effect from "effect/Effect"
import * as Base64 from "effect/encoding/Base64"
import * as Headers from "effect/http/Headers"
import * as Option from "effect/Option"
import * as Stream from "effect/Stream"
import type * as BrowserError from "../../BrowserError.ts"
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

const headersFromEntries = (entries: ReadonlyArray<Fetch.HeaderEntry>): Headers.Headers =>
  Headers.fromInput(entries.map((entry) => [entry.name, entry.value] as const))

const headersToEntries = (input: Page.HeadersInput | undefined): ReadonlyArray<Fetch.HeaderEntry> | undefined => {
  if (input === undefined) return undefined
  const headers = InternalEncoding.headersFromInput(input)
  return Object.entries(headers).map(([name, value]) => ({ name, value }))
}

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
  readonly onOopifPaused: (session: CdpClient.CdpSession, event: Fetch.RequestPausedEvent) => void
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
  const pausedSessions = new Map<Intercept.RequestId, CdpClient.CdpSession>()
  const oopifPausedChannel = InternalChannel.makeEventChannel<InternalIntercept.PausedRequest>({
    isClosed: options?.isClosed ?? (() => false),
    ensureOpen: options?.ensureOpen ?? Effect.void
  })

  const mapPausedEvent = (
    session: CdpClient.CdpSession,
    event: Fetch.RequestPausedEvent
  ): InternalIntercept.PausedRequest => {
    const requestId = event.requestId
    if (session !== cdp) {
      pausedSessions.set(requestId, session)
    }
    const stage: Intercept.RequestStage =
      event.responseStatusCode !== undefined || event.responseErrorReason !== undefined
        ? "response"
        : "request"
    return {
      responseStatusCode: event.responseStatusCode,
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
        responseHeaders: event.responseHeaders !== undefined
          ? Option.some(headersFromEntries(event.responseHeaders))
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

  const takeSession = (requestId: Intercept.RequestId): CdpClient.CdpSession => {
    const session = pausedSessions.get(requestId)
    if (session !== undefined) {
      pausedSessions.delete(requestId)
      return session
    }
    return cdp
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
      pausedSessions.clear()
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
    subscribeAdditionalPaused: oopifPausedChannel.subscribe,
    continueRequest: (requestId, overrides) =>
      Effect.suspend(() =>
        takeSession(requestId).send(Fetch.continueRequest, {
          requestId,
          url: overrides.url,
          method: overrides.method,
          headers: headersToEntries(overrides.headers),
          postData: overrides.postData !== undefined ? Base64.encode(overrides.postData) : undefined
        }).pipe(
          Effect.catch((error) => Effect.logDebug("CDP Fetch.continueRequest failed", { requestId, error }))
        )
      ),
    continueResponse: (requestId, overrides, responseStatusCode) =>
      Effect.suspend(() =>
        takeSession(requestId).send(Fetch.continueResponse, {
          requestId,
          ...(overrides.headers !== undefined
            ? {
              responseCode: responseStatusCode ?? 200,
              responseHeaders: headersToEntries(overrides.headers)
            }
            : {})
        }).pipe(
          Effect.catch((error) => Effect.logDebug("CDP Fetch.continueResponse failed", { requestId, error }))
        )
      ),
    fulfillRequest: (requestId, response) =>
      Effect.suspend(() =>
        takeSession(requestId).send(Fetch.fulfillRequest, {
          requestId,
          responseCode: response.status,
          responsePhrase: response.statusText,
          responseHeaders: headersToEntries(response.headers),
          body: response.bodyBase64
        }).pipe(
          Effect.catch((error) => Effect.logDebug("CDP Fetch.fulfillRequest failed", { requestId, error }))
        )
      ),
    failRequest: (requestId, reason) =>
      Effect.suspend(() =>
        takeSession(requestId).send(Fetch.failRequest, {
          requestId,
          errorReason: ERROR_REASON_TO_CDP[reason]
        }).pipe(
          Effect.catch((error) => Effect.logDebug("CDP Fetch.failRequest failed", { requestId, error }))
        )
      )
  }

  return {
    driver,
    attachOopifSession: (session) =>
      Effect.suspend(() => {
        if (currentPatterns === undefined) return Effect.void
        return session.send(Fetch.enable, { patterns: currentPatterns }).pipe(
          Effect.catch((error) => Effect.logDebug("CDP OOPIF Fetch.enable failed", { error }))
        )
      }),
    onOopifPaused: (session, event) => {
      if (!oopifPausedChannel.hasSubscribers()) return
      oopifPausedChannel.publish(mapPausedEvent(session, event))
    },
    endOopifChannel: oopifPausedChannel.end
  }
}
