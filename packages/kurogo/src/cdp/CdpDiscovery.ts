/**
 * HTTP discovery client for Chrome DevTools Protocol debugging endpoints.
 *
 * Targets launched with `--remote-debugging-port` expose HTTP endpoints under
 * `/json/*` for inspecting browser metadata, listing or opening targets,
 * retrieving WebSocket debugger URLs, and fetching the live `/json/protocol`
 * definition.
 *
 * @stability experimental
 * @since 0.1.0
 */
import * as Effect from "effect/Effect"
import * as HttpClient from "effect/http/HttpClient"
import type * as HttpClientError from "effect/http/HttpClientError"
import * as HttpClientRequest from "effect/http/HttpClientRequest"
import * as Schema from "effect/Schema"
import * as CdpError from "./CdpError.ts"

/**
 * Schema for the response returned by `GET /json/version`.
 *
 * @stability experimental
 * @category schemas
 * @since 0.1.0
 */
export const BrowserVersion = Schema.Struct({
  Browser: Schema.String,
  "Protocol-Version": Schema.String,
  "User-Agent": Schema.optional(Schema.String),
  "V8-Version": Schema.optional(Schema.String),
  "WebKit-Version": Schema.optional(Schema.String),
  webSocketDebuggerUrl: Schema.optional(Schema.String)
})

/**
 * Browser version and debugger metadata returned by `GET /json/version`.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export type BrowserVersion = typeof BrowserVersion.Type

/**
 * Schema for a target entry returned by `GET /json/list` or `PUT /json/new`.
 *
 * @stability experimental
 * @category schemas
 * @since 0.1.0
 */
export const TargetDescriptor = Schema.Struct({
  id: Schema.String,
  type: Schema.String,
  title: Schema.String,
  url: Schema.String,
  description: Schema.optional(Schema.String),
  devtoolsFrontendUrl: Schema.optional(Schema.String),
  devtoolsFrontendUrlCompat: Schema.optional(Schema.String),
  faviconUrl: Schema.optional(Schema.String),
  parentId: Schema.optional(Schema.String),
  webSocketDebuggerUrl: Schema.optional(Schema.String)
})

/**
 * Target descriptor returned by `GET /json/list` or `PUT /json/new`.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export type TargetDescriptor = typeof TargetDescriptor.Type

const TargetDescriptorList = Schema.Array(TargetDescriptor)

const decodeBrowserVersion = Schema.decodeUnknownEffect(Schema.toCodecJson(BrowserVersion))
const decodeTargetDescriptor = Schema.decodeUnknownEffect(Schema.toCodecJson(TargetDescriptor))
const decodeTargetDescriptorList = Schema.decodeUnknownEffect(Schema.toCodecJson(TargetDescriptorList))
const decodeProtocolJson = Schema.decodeUnknownEffect(Schema.toCodecJson(Schema.Json))

const normalizeEndpoint = (endpoint: string): string => endpoint.replace(/\/+$/, "")

const mapHttpError = (url: string) => (error: HttpClientError.HttpClientError): CdpError.CdpError =>
  new CdpError.CdpError({
    reason: new CdpError.TransportError({
      description: `CDP HTTP request failed (${url}): ${error.message}`,
      cause: error
    })
  })

const executeRequest = Effect.fnUntraced(function*(request: HttpClientRequest.HttpClientRequest) {
  const client = yield* HttpClient.HttpClient
  const response = yield* client.execute(request).pipe(Effect.mapError(mapHttpError(request.url)))
  if (response.status < 200 || response.status >= 300) {
    const body = yield* response.text.pipe(Effect.orElseSucceed(() => undefined))
    return yield* new CdpError.CdpError({
      reason: new CdpError.HttpError({
        status: response.status,
        url: request.url,
        description: body !== undefined && body.length > 0 ? body : undefined
      })
    })
  }
  return response
})

const fetchJson = <A>(
  request: HttpClientRequest.HttpClientRequest,
  decode: (input: unknown) => Effect.Effect<A, Schema.SchemaError>,
  label: string
): Effect.Effect<A, CdpError.CdpError, HttpClient.HttpClient> =>
  Effect.gen(function*() {
    const response = yield* executeRequest(request)
    const raw = yield* response.json.pipe(
      Effect.mapError((cause) =>
        new CdpError.CdpError({
          reason: new CdpError.ValidationError({
            description: `Invalid JSON returned from ${label}`,
            cause
          })
        })
      )
    )
    return yield* decode(raw).pipe(
      Effect.mapError((cause) =>
        new CdpError.CdpError({
          reason: new CdpError.ValidationError({
            description: `Unexpected payload returned from ${label}`,
            cause
          })
        })
      )
    )
  })

/**
 * Fetches browser metadata and the root `webSocketDebuggerUrl` from
 * `GET <endpoint>/json/version`.
 *
 * **Example** (Discovering a remote Chromium debugger URL and open targets)
 *
 * ```ts
 * import { NodeHttpClient } from "@effect/platform-node"
 * import { Effect } from "effect"
 * import { CdpDiscovery } from "kurogo/cdp"
 *
 * const inspect = Effect.gen(function*() {
 *   const version = yield* CdpDiscovery.getVersion("http://127.0.0.1:9222")
 *   const targets = yield* CdpDiscovery.listTargets("http://127.0.0.1:9222")
 *   return { browser: version.Browser, pages: targets.filter((t) => t.type === "page") }
 * }).pipe(Effect.provide(NodeHttpClient.layerUndici))
 * ```
 *
 * @stability experimental
 * @category discovery
 * @since 0.1.0
 */
export const getVersion = (
  endpoint: string
): Effect.Effect<BrowserVersion, CdpError.CdpError, HttpClient.HttpClient> =>
  fetchJson(HttpClientRequest.get(`${normalizeEndpoint(endpoint)}/json/version`), decodeBrowserVersion, "/json/version")

/**
 * Lists inspectable targets from `GET <endpoint>/json/list`.
 *
 * @stability experimental
 * @category discovery
 * @since 0.1.0
 */
export const listTargets = (
  endpoint: string
): Effect.Effect<ReadonlyArray<TargetDescriptor>, CdpError.CdpError, HttpClient.HttpClient> =>
  fetchJson(
    HttpClientRequest.get(`${normalizeEndpoint(endpoint)}/json/list`),
    decodeTargetDescriptorList,
    "/json/list"
  )

/**
 * Opens a new page target via `PUT <endpoint>/json/new`.
 *
 * **Details**
 *
 * Pass `url` to navigate the new target on creation. Uses HTTP `PUT` as
 * required by modern Chromium builds.
 *
 * @stability experimental
 * @category discovery
 * @since 0.1.0
 */
export const newTarget = (
  endpoint: string,
  url?: string | undefined
): Effect.Effect<TargetDescriptor, CdpError.CdpError, HttpClient.HttpClient> => {
  const base = `${normalizeEndpoint(endpoint)}/json/new`
  const targetUrl = url === undefined ? base : `${base}?${url}`
  return fetchJson(HttpClientRequest.put(targetUrl), decodeTargetDescriptor, "/json/new")
}

/**
 * Brings the target identified by `targetId` to the foreground via
 * `GET <endpoint>/json/activate/<targetId>`.
 *
 * @stability experimental
 * @category discovery
 * @since 0.1.0
 */
export const activateTarget = (
  endpoint: string,
  targetId: string
): Effect.Effect<void, CdpError.CdpError, HttpClient.HttpClient> =>
  executeRequest(
    HttpClientRequest.get(`${normalizeEndpoint(endpoint)}/json/activate/${encodeURIComponent(targetId)}`)
  ).pipe(Effect.asVoid)

/**
 * Closes the target identified by `targetId` via
 * `GET <endpoint>/json/close/<targetId>`.
 *
 * @stability experimental
 * @category discovery
 * @since 0.1.0
 */
export const closeTarget = (
  endpoint: string,
  targetId: string
): Effect.Effect<void, CdpError.CdpError, HttpClient.HttpClient> =>
  executeRequest(
    HttpClientRequest.get(`${normalizeEndpoint(endpoint)}/json/close/${encodeURIComponent(targetId)}`)
  ).pipe(Effect.asVoid)

/**
 * Fetches the live CDP protocol JSON specification served by the target at
 * `GET <endpoint>/json/protocol`.
 *
 * @stability experimental
 * @category discovery
 * @since 0.1.0
 */
export const getProtocol = (
  endpoint: string
): Effect.Effect<Schema.Json, CdpError.CdpError, HttpClient.HttpClient> =>
  fetchJson(HttpClientRequest.get(`${normalizeEndpoint(endpoint)}/json/protocol`), decodeProtocolJson, "/json/protocol")
