/**
 * Declarative network interception routes, pipeable decision actions, response
 * builders, and scoped attachment APIs.
 *
 * Interceptors return an {@link Action} value instead of mutating an imperative
 * route object, ensuring every paused network request receives exactly one
 * response. Composable {@link Route} values preserve static {@link Matcher}
 * specifications across {@link all} and {@link middleware} so backends that
 * support native pattern pushdown do not pause non-matching traffic over IPC.
 *
 * @stability experimental
 * @since 0.1.0
 */
import type * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Function from "effect/Function"
import * as Cookies from "effect/http/Cookies"
import type * as Headers from "effect/http/Headers"
import * as HttpBody from "effect/http/HttpBody"
import type * as HttpMethod from "effect/http/HttpMethod"
import type * as HttpServerResponse from "effect/http/HttpServerResponse"
import * as Layer from "effect/Layer"
import type * as Option from "effect/Option"
import * as Pipeable from "effect/Pipeable"
import * as Predicate from "effect/Predicate"
import type * as Redacted from "effect/Redacted"
import type * as Scope from "effect/Scope"
import * as BrowserContext from "./BrowserContext.ts"
import type * as BrowserError from "./BrowserError.ts"
import type * as Frame from "./Frame.ts"
import * as InternalDrivers from "./internal/drivers.ts"
import * as InternalEncoding from "./internal/encoding.ts"
import * as InternalIntercept from "./internal/intercept.ts"
import * as Page from "./Page.ts"

/**
 * Runtime type identifier for {@link Action} values.
 *
 * @stability experimental
 * @category type IDs
 * @since 0.1.0
 */
export const ActionTypeId = InternalIntercept.ActionTypeId

/**
 * Runtime type identifier for {@link Route} values.
 *
 * @stability experimental
 * @category type IDs
 * @since 0.1.0
 */
export const RouteTypeId = "~kurogo/Intercept/Route" as const

/**
 * Backend-assigned string identifier for an intercepted network request.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export type RequestId = string

/**
 * Browser resource type as classified by the browser's network stack.
 *
 * **Details**
 *
 * Backends without fine-grained resource classification may report `"other"`.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export type ResourceType =
  | "document"
  | "stylesheet"
  | "image"
  | "media"
  | "font"
  | "script"
  | "texttrack"
  | "xhr"
  | "fetch"
  | "prefetch"
  | "eventsource"
  | "websocket"
  | "manifest"
  | "signedexchange"
  | "ping"
  | "cspviolationreport"
  | "preflight"
  | "fedcm"
  | "other"

/**
 * Network failure reason accepted by {@link abort} and {@link block}.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export type ErrorReason =
  | "failed"
  | "aborted"
  | "timed-out"
  | "access-denied"
  | "connection-closed"
  | "connection-reset"
  | "connection-refused"
  | "connection-aborted"
  | "connection-failed"
  | "name-not-resolved"
  | "internet-disconnected"
  | "address-unreachable"
  | "blocked-by-client"
  | "blocked-by-response"

/**
 * Interception lifecycle stage (`"request"` or `"response"`).
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export type RequestStage = "request" | "response"

/**
 * Structured network request pattern for interception filtering.
 *
 * **Details**
 *
 * Supplying `resourceType` and/or simple `*` and `?` `urlPattern`s allows
 * backends that support native pattern matching to push filtering down into the
 * browser's network process so non-matching requests are not paused over IPC.
 * Backends without native `resourceType` or wildcard pushdown fall back to
 * client-side filtering.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export interface RequestPattern {
  readonly urlPattern?: string | undefined
  readonly resourceType?: ResourceType | ReadonlyArray<ResourceType> | undefined
  readonly stage?: RequestStage | undefined
}

/**
 * Matcher controlling which requests invoke an intercept handler.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export type Matcher =
  | string
  | RegExp
  | RequestPattern
  | ((request: InterceptedRequest) => boolean)

/**
 * Network request paused by an active interceptor and passed to a handler.
 *
 * **Gotchas**
 *
 * On WebDriver BiDi (`Firefox`), `network.beforeRequestSent` events do not
 * include request body bytes, so `postData` is `Option.none()` unless set by an
 * earlier fallback interceptor.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export interface InterceptedRequest {
  readonly requestId: RequestId
  readonly url: string
  readonly method: HttpMethod.HttpMethod | (string & {})
  readonly headers: Headers.Headers
  readonly resourceType: ResourceType
  readonly postData: Option.Option<string>
  readonly frameId: Frame.FrameId
  readonly stage: RequestStage
  /** Present when `stage === "response"`. */
  readonly responseStatusCode: Option.Option<number>
  /** Present when `stage === "response"`. */
  readonly responseHeaders: Option.Option<Headers.Headers>
  /**
   * Lazily retrieves the response body for a paused response.
   * Only valid when `stage === "response"`.
   */
  readonly responseBody: Effect.Effect<Uint8Array, BrowserError.BrowserError>
}

/**
 * Optional request overrides applied by {@link proceed} or {@link fallback}.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export interface RequestOverrides {
  readonly url?: string | undefined
  readonly method?: HttpMethod.HttpMethod | (string & {}) | undefined
  readonly headers?: Page.HeadersInput | undefined
  readonly postData?: string | Uint8Array | undefined
}

/**
 * Common response metadata options accepted by synthetic response builders
 * such as {@link json}, {@link jsonUnsafe}, {@link html}, {@link text},
 * {@link empty}, {@link uint8Array}, and {@link body}.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export interface ResponseOptions {
  readonly status?: number | undefined
  readonly statusText?: string | undefined
  readonly headers?: Page.HeadersInput | undefined
}

/**
 * Decision that aborts the intercepted request.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export interface AbortAction extends Pipeable.Pipeable {
  readonly [ActionTypeId]: typeof ActionTypeId
  readonly _tag: "Abort"
  readonly reason: ErrorReason
}

/**
 * Decision that sends the intercepted request to the network immediately.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export interface ProceedAction extends RequestOverrides, Pipeable.Pipeable {
  readonly [ActionTypeId]: typeof ActionTypeId
  readonly _tag: "Proceed"
}

/**
 * Decision that answers the intercepted request synthetically.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export interface FulfillAction extends Pipeable.Pipeable {
  readonly [ActionTypeId]: typeof ActionTypeId
  readonly _tag: "Fulfill"
  readonly status: number
  readonly statusText?: string | undefined
  readonly headers?: Page.HeadersInput | undefined
  readonly body?: HttpBody.HttpBody | string | Uint8Array | undefined
}

/**
 * Decision that passes the request to the next matching interceptor.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export interface FallbackAction extends RequestOverrides, Pipeable.Pipeable {
  readonly [ActionTypeId]: typeof ActionTypeId
  readonly _tag: "Fallback"
}

/**
 * Union of decisions an intercept handler may return.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export type Action =
  | AbortAction
  | ProceedAction
  | FulfillAction
  | FallbackAction

/**
 * Callback invoked for each matching paused request.
 *
 * **Details**
 *
 * Returning an {@link Action} directly avoids wrapping pure decisions in
 * `Effect.succeed`. The error channel is constrained to `never` so callers must
 * decide how to handle failures instead of leaving a request paused forever.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export type Handler<R = never> = (
  request: InterceptedRequest
) => Action | Effect.Effect<Action, never, R>

/**
 * Single matcher-and-handler pair inside a {@link Route}.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export interface RouteRule<out R = never> {
  readonly matcher: Matcher
  readonly handler: Handler<R>
}

/**
 * Composable, declarative network interception route preserving static
 * {@link Matcher} specifications for native backend pattern pushdown.
 *
 * **Details**
 *
 * Within a single {@link Route} composed with {@link all}, matching rules
 * evaluate in declaration order (first-match-wins), with {@link fallback}
 * continuing to subsequent matching rules while merging request overrides
 * case-insensitively. Across separate registrations, later/inner registrations
 * take precedence over outer registrations and page registrations take
 * precedence over context registrations.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export interface Route<out R = never> extends Pipeable.Pipeable {
  readonly [RouteTypeId]: typeof RouteTypeId
  readonly rules: ReadonlyArray<RouteRule<R>>
}

/**
 * Type-level helpers for {@link Route}.
 *
 * @stability experimental
 * @since 0.1.0
 */
export declare namespace Route {
  /**
   * Extracts the service requirement union `R` from a {@link Route}.
   *
   * @stability experimental
   * @category utility types
   * @since 0.1.0
   */
  export type Context<T> = T extends Route<infer R> ? R : never

  /**
   * Phantom service marker representing the wrapped route's ambient service
   * requirements inside a data-last {@link middleware} callback.
   *
   * @stability experimental
   * @category utility types
   * @since 0.1.0
   */
  export interface NextContext {
    readonly [RouteTypeId]: "NextContext"
  }
}

const ActionProto: object = {
  pipe(this: Action) {
    return Pipeable.pipeArguments(this, arguments)
  }
}

const RouteProto: object = {
  pipe(this: Route<any>) {
    return Pipeable.pipeArguments(this, arguments)
  }
}

const makeAction = <A extends Action>(fields: Omit<A, "pipe">): A => Object.assign(Object.create(ActionProto), fields)

const preserveOverrideMetadata = <A extends Action>(
  source: unknown,
  action: A,
  removedHeaders?: ReadonlyArray<string> | undefined
): A => {
  let result = InternalIntercept.hasReplaceHeaders(source)
    ? InternalIntercept.markReplaceHeaders(action as A & RequestOverrides)
    : action
  const removed = removedHeaders ?? InternalIntercept.getRemovedHeaders(source)
  if (removed.length > 0) {
    result = InternalIntercept.markRemovedHeaders(result, removed)
  }
  return result
}

const updateAction = <A extends Action>(
  self: A,
  fields: Omit<A, "pipe">,
  removedHeaders?: ReadonlyArray<string> | undefined
): A => preserveOverrideMetadata(self, makeAction<A>(fields), removedHeaders)

const makeRoute = <R>(rules: ReadonlyArray<RouteRule<R>>): Route<R> =>
  Object.assign(Object.create(RouteProto), {
    [RouteTypeId]: RouteTypeId,
    rules
  })

const rawHeaderEntries = (headers: Page.HeadersInput | undefined): Array<InternalEncoding.RawHeaderEntry> =>
  headers !== undefined ? InternalEncoding.rawHeaderEntriesFromInput(headers) : []

/**
 * Returns whether a value is an intercept {@link Action}.
 *
 * @stability experimental
 * @category guards
 * @since 0.1.0
 */
export const isAction = (u: unknown): u is Action => Predicate.hasProperty(u, ActionTypeId)

/**
 * Returns whether a value is an intercept {@link Route}.
 *
 * @stability experimental
 * @category guards
 * @since 0.1.0
 */
export const isRoute = (u: unknown): u is Route<unknown> => Predicate.hasProperty(u, RouteTypeId)

// -----------------------------------------------------------------------------
// Action constructors
// -----------------------------------------------------------------------------

/**
 * Creates an {@link AbortAction} that fails the intercepted request.
 *
 * **Details**
 *
 * Defaults `reason` to `"blocked-by-client"`. Granular failure reasons are
 * best-effort and backend-dependent; backends that do not accept a specific
 * network error code fail the request generically.
 *
 * @stability experimental
 * @category constructors
 * @since 0.1.0
 */
export const abort = (reason: ErrorReason = "blocked-by-client"): AbortAction =>
  makeAction<AbortAction>({
    [ActionTypeId]: ActionTypeId,
    _tag: "Abort",
    reason
  })

/**
 * Creates a {@link ProceedAction} that sends the request to the network
 * immediately with optional overrides.
 *
 * @stability experimental
 * @category constructors
 * @since 0.1.0
 */
export const proceed = (overrides?: RequestOverrides | undefined): ProceedAction =>
  preserveOverrideMetadata(
    overrides,
    makeAction<ProceedAction>({
      [ActionTypeId]: ActionTypeId,
      _tag: "Proceed",
      ...overrides
    })
  )

/**
 * Creates a {@link FallbackAction} that delegates handling to the next matching
 * interceptor, or sends the request to the network if none remain.
 *
 * @stability experimental
 * @category constructors
 * @since 0.1.0
 */
export const fallback = (overrides?: RequestOverrides | undefined): FallbackAction =>
  preserveOverrideMetadata(
    overrides,
    makeAction<FallbackAction>({
      [ActionTypeId]: ActionTypeId,
      _tag: "Fallback",
      ...overrides
    })
  )

/**
 * Creates a {@link FulfillAction} that responds to the request synthetically
 * without contacting the network.
 *
 * **Details**
 *
 * Defaults `status` to `200`.
 *
 * @stability experimental
 * @category constructors
 * @since 0.1.0
 */
export const fulfill = (options: {
  readonly status?: number | undefined
  readonly statusText?: string | undefined
  readonly headers?: Page.HeadersInput | undefined
  readonly body?: HttpBody.HttpBody | string | Uint8Array | undefined
}): FulfillAction =>
  makeAction<FulfillAction>({
    [ActionTypeId]: ActionTypeId,
    _tag: "Fulfill",
    ...options,
    status: options.status ?? 200
  })

/**
 * Creates a JSON {@link FulfillAction} inside an `Effect`, capturing
 * `JSON.stringify` failures as `HttpBody.HttpBodyError`.
 *
 * **Details**
 *
 * Defaults `status` to `200` and sets `content-type` to `application/json`
 * unless explicitly overridden in `options.headers`.
 *
 * @see {@link jsonUnsafe} for the synchronous variant
 * @see {@link mockJson} for creating a matching JSON mock {@link Route}
 *
 * @stability experimental
 * @category constructors
 * @since 0.1.0
 */
export const json = (
  data: unknown,
  options?: ResponseOptions | undefined
): Effect.Effect<FulfillAction, HttpBody.HttpBodyError> =>
  Effect.map(HttpBody.json(data), (encodedBody) =>
    fulfill({
      status: options?.status,
      statusText: options?.statusText,
      headers: options?.headers,
      body: encodedBody
    }))

/**
 * Creates a JSON {@link FulfillAction} synchronously using `JSON.stringify`.
 *
 * **When to use**
 *
 * Use when the payload is known to be JSON-serializable and you want to return
 * a {@link FulfillAction} directly from a synchronous intercept handler.
 *
 * **Gotchas**
 *
 * Unlike {@link json}, serialization errors from `JSON.stringify` throw
 * synchronously rather than failing in `Effect`.
 *
 * @see {@link json} for the effectful variant capturing `HttpBodyError`
 * @see {@link mockJson} for creating a matching JSON mock {@link Route}
 *
 * @stability experimental
 * @category constructors
 * @since 0.1.0
 */
export const jsonUnsafe = (
  data: unknown,
  options?: ResponseOptions | undefined
): FulfillAction =>
  fulfill({
    status: options?.status,
    statusText: options?.statusText,
    headers: options?.headers,
    body: HttpBody.jsonUnsafe(data)
  })

/**
 * Creates an HTML {@link FulfillAction} with `content-type: text/html; charset=utf-8`.
 *
 * **Details**
 *
 * Defaults `status` to `200`.
 *
 * @see {@link mockHtml} for creating a matching HTML mock {@link Route}
 *
 * @stability experimental
 * @category constructors
 * @since 0.1.0
 */
export const html = (
  content: string,
  options?: ResponseOptions | undefined
): FulfillAction =>
  fulfill({
    status: options?.status,
    statusText: options?.statusText,
    headers: options?.headers,
    body: HttpBody.text(content, "text/html; charset=utf-8")
  })

/**
 * Creates a plain-text {@link FulfillAction}.
 *
 * **Details**
 *
 * Defaults `status` to `200` and `contentType` to `text/plain; charset=utf-8`.
 *
 * @stability experimental
 * @category constructors
 * @since 0.1.0
 */
export const text = (
  content: string,
  options?: (ResponseOptions & { readonly contentType?: string | undefined }) | undefined
): FulfillAction =>
  fulfill({
    status: options?.status,
    statusText: options?.statusText,
    headers: options?.headers,
    body: HttpBody.text(content, options?.contentType ?? "text/plain; charset=utf-8")
  })

/**
 * Creates an empty {@link FulfillAction}.
 *
 * **Details**
 *
 * Defaults `status` to `204`.
 *
 * @stability experimental
 * @category constructors
 * @since 0.1.0
 */
export const empty = (
  options?: ResponseOptions | undefined
): FulfillAction =>
  fulfill({
    status: options?.status ?? 204,
    statusText: options?.statusText,
    headers: options?.headers,
    body: HttpBody.empty
  })

/**
 * Creates a binary {@link FulfillAction} backed by a `Uint8Array`.
 *
 * **Details**
 *
 * Defaults `status` to `200` and `contentType` to `application/octet-stream`.
 *
 * @stability experimental
 * @category constructors
 * @since 0.1.0
 */
export const uint8Array = (
  bytes: Uint8Array,
  options?: (ResponseOptions & { readonly contentType?: string | undefined }) | undefined
): FulfillAction =>
  fulfill({
    status: options?.status,
    statusText: options?.statusText,
    headers: options?.headers,
    body: HttpBody.uint8Array(bytes, options?.contentType)
  })

/**
 * Creates a {@link FulfillAction} from an `HttpBody.HttpBody`.
 *
 * **Details**
 *
 * Defaults `status` to `200`.
 *
 * @stability experimental
 * @category constructors
 * @since 0.1.0
 */
export const body = (
  content: HttpBody.HttpBody,
  options?: ResponseOptions | undefined
): FulfillAction =>
  fulfill({
    status: options?.status,
    statusText: options?.statusText,
    headers: options?.headers,
    body: content
  })

/**
 * Converts an `HttpServerResponse` into a {@link FulfillAction}.
 *
 * **Details**
 *
 * Preserves the response's `status`, `statusText`, `headers`, serialized
 * `Set-Cookie` headers, and `body`.
 *
 * @stability experimental
 * @category constructors
 * @since 0.1.0
 */
export const fromHttpResponse = (
  response: HttpServerResponse.HttpServerResponse
): FulfillAction => {
  let headers: Page.HeadersInput = response.headers
  if (!Cookies.isEmpty(response.cookies)) {
    const entries: Array<InternalEncoding.HeaderEntry> = Object.entries(response.headers)
    for (const cookieHeader of Cookies.toSetCookieHeaders(response.cookies)) {
      entries.push(["set-cookie", cookieHeader])
    }
    headers = entries
  }
  return fulfill({
    status: response.status,
    statusText: response.statusText,
    headers,
    body: response.body
  })
}

// -----------------------------------------------------------------------------
// Pipeable action modifiers
// -----------------------------------------------------------------------------

/**
 * Updates the HTTP status code (and optional status text) of a
 * {@link FulfillAction}.
 *
 * **Details**
 *
 * Omitting `statusText` (or passing `undefined`) clears any previous
 * `statusText` so a stale reason phrase is not carried across status changes.
 *
 * @stability experimental
 * @category combinators
 * @since 0.1.0
 */
export const setStatus: {
  (status: number, statusText?: string | undefined): (self: FulfillAction) => FulfillAction
  (self: FulfillAction, status: number, statusText?: string | undefined): FulfillAction
} = Function.dual(
  (args) => isAction(args[0]),
  (self: FulfillAction, status: number, statusText?: string | undefined): FulfillAction =>
    updateAction(self, {
      ...self,
      status,
      statusText
    })
)

/**
 * Sets a single header case-insensitively on a {@link FulfillAction},
 * {@link ProceedAction}, or {@link FallbackAction}, accepting either a plain
 * string or a `Redacted<string>` value (preserved redacted until dispatch).
 *
 * @see {@link setHeaders} to merge multiple headers at once
 * @see {@link removeHeader} to remove a header
 *
 * @stability experimental
 * @category combinators
 * @since 0.1.0
 */
export const setHeader: {
  (
    name: string,
    value: string | Redacted.Redacted<string>
  ): <A extends FulfillAction | ProceedAction | FallbackAction>(self: A) => A
  <A extends FulfillAction | ProceedAction | FallbackAction>(
    self: A,
    name: string,
    value: string | Redacted.Redacted<string>
  ): A
} = Function.dual(
  3,
  <A extends FulfillAction | ProceedAction | FallbackAction>(
    self: A,
    name: string,
    value: string | Redacted.Redacted<string>
  ): A => {
    const lower = name.toLowerCase()
    const prevRemoved = InternalIntercept.getRemovedHeaders(self)
    const nextRemoved = prevRemoved.includes(lower) ? prevRemoved.filter((key) => key !== lower) : prevRemoved
    return updateAction(
      self,
      {
        ...self,
        headers: InternalEncoding.mergeHeaderEntries(rawHeaderEntries(self.headers), [
          [lower, value]
        ])
      },
      nextRemoved
    )
  }
)

/**
 * Merges multiple headers case-insensitively onto a {@link FulfillAction},
 * {@link ProceedAction}, or {@link FallbackAction}, preserving `Redacted<string>`
 * values until dispatch.
 *
 * @see {@link setHeader} to set a single header
 * @see {@link removeHeader} to remove a header
 *
 * @stability experimental
 * @category combinators
 * @since 0.1.0
 */
export const setHeaders: {
  (
    headers: Page.HeadersInput
  ): <A extends FulfillAction | ProceedAction | FallbackAction>(self: A) => A
  <A extends FulfillAction | ProceedAction | FallbackAction>(
    self: A,
    headers: Page.HeadersInput
  ): A
} = Function.dual(
  2,
  <A extends FulfillAction | ProceedAction | FallbackAction>(
    self: A,
    headers: Page.HeadersInput
  ): A => {
    const incoming = InternalEncoding.rawHeaderEntriesFromInput(headers)
    const prevRemoved = InternalIntercept.getRemovedHeaders(self)
    let nextRemoved = prevRemoved
    if (prevRemoved.length > 0 && incoming.length > 0) {
      const incomingKeys = new Set(incoming.map(([key]) => key))
      nextRemoved = prevRemoved.filter((key) => !incomingKeys.has(key))
    }
    return updateAction(
      self,
      {
        ...self,
        headers: InternalEncoding.mergeHeaderEntries(rawHeaderEntries(self.headers), incoming)
      },
      nextRemoved
    )
  }
)

/**
 * Removes a header case-insensitively from a {@link FulfillAction},
 * {@link ProceedAction}, or {@link FallbackAction}.
 *
 * **Details**
 *
 * On a {@link FulfillAction}, removes the header from the synthetic response
 * (including default `content-type` headers derived from `HttpBody`).
 * On a {@link ProceedAction} or {@link FallbackAction}, strips the header from
 * the outgoing request (or paused response in `stage: "response"`) when
 * continuing, while preserving all other original headers.
 *
 * @see {@link setHeader} to set a single header
 *
 * @stability experimental
 * @category combinators
 * @since 0.1.0
 */
export const removeHeader: {
  (name: string): <A extends FulfillAction | ProceedAction | FallbackAction>(self: A) => A
  <A extends FulfillAction | ProceedAction | FallbackAction>(self: A, name: string): A
} = Function.dual(
  2,
  <A extends FulfillAction | ProceedAction | FallbackAction>(self: A, name: string): A => {
    const lower = name.toLowerCase()
    const nextHeaders = self.headers === undefined
      ? undefined
      : InternalEncoding.rawHeaderEntriesFromInput(self.headers).filter(([key]) => key !== lower)
    const prevRemoved = InternalIntercept.getRemovedHeaders(self)
    const nextRemoved = prevRemoved.includes(lower) ? prevRemoved : [...prevRemoved, lower]
    return updateAction(self, { ...self, headers: nextHeaders }, nextRemoved)
  }
)

/**
 * Overrides the target request URL on a {@link ProceedAction} or
 * {@link FallbackAction}.
 *
 * @stability experimental
 * @category combinators
 * @since 0.1.0
 */
export const setUrl: {
  (url: string): <A extends ProceedAction | FallbackAction>(self: A) => A
  <A extends ProceedAction | FallbackAction>(self: A, url: string): A
} = Function.dual(
  2,
  <A extends ProceedAction | FallbackAction>(self: A, url: string): A => updateAction(self, { ...self, url })
)

/**
 * Overrides the HTTP method on a {@link ProceedAction} or
 * {@link FallbackAction}.
 *
 * @stability experimental
 * @category combinators
 * @since 0.1.0
 */
export const setMethod: {
  (method: HttpMethod.HttpMethod | (string & {})): <A extends ProceedAction | FallbackAction>(self: A) => A
  <A extends ProceedAction | FallbackAction>(
    self: A,
    method: HttpMethod.HttpMethod | (string & {})
  ): A
} = Function.dual(
  2,
  <A extends ProceedAction | FallbackAction>(
    self: A,
    method: HttpMethod.HttpMethod | (string & {})
  ): A => updateAction(self, { ...self, method })
)

/**
 * Overrides the request body payload on a {@link ProceedAction} or
 * {@link FallbackAction}.
 *
 * @stability experimental
 * @category combinators
 * @since 0.1.0
 */
export const setPostData: {
  (postData: string | Uint8Array): <A extends ProceedAction | FallbackAction>(self: A) => A
  <A extends ProceedAction | FallbackAction>(self: A, postData: string | Uint8Array): A
} = Function.dual(
  2,
  <A extends ProceedAction | FallbackAction>(self: A, postData: string | Uint8Array): A =>
    updateAction(self, { ...self, postData })
)

// -----------------------------------------------------------------------------
// Route constructors & combinators
// -----------------------------------------------------------------------------

/**
 * Creates a single-rule {@link Route} pairing `matcher` with `handler`.
 *
 * **Example** (Conditionally fulfilling or forwarding requests with modified headers)
 *
 * ```ts
 * import { Intercept } from "kurogo"
 *
 * const apiRoute = Intercept.route("https://api.example.com/*", (req) =>
 *   req.method === "POST"
 *     ? Intercept.jsonUnsafe({ ok: true }).pipe(
 *       Intercept.setStatus(201),
 *       Intercept.setHeader("x-mocked", "true")
 *     )
 *     : Intercept.proceed().pipe(Intercept.setHeader("x-trace-id", "test-run-1"))
 * )
 * ```
 *
 * @see {@link all} to combine multiple routes in order
 * @see {@link layer} to attach a route to the ambient {@link Page.Page}
 *
 * @stability experimental
 * @category constructors
 * @since 0.1.0
 */
export const route = <R = never>(
  matcher: Matcher,
  handler: Handler<R>
): Route<R> => makeRoute([{ matcher, handler }])

/**
 * Combines multiple {@link Route} values into a single ordered {@link Route}
 * while preserving each rule's static {@link Matcher} for native backend
 * pattern pushdown.
 *
 * **Details**
 *
 * Rules are evaluated in declaration order (first-match-wins). When a rule
 * returns {@link fallback}, evaluation continues to the next matching rule
 * with accumulated overrides merged case-insensitively.
 *
 * **Example** (Composing a route table with delays, mocks, and asset blocking)
 *
 * ```ts
 * import { Intercept, Page } from "kurogo"
 *
 * const routes = Intercept.all([
 *   Intercept.delay("http://localhost:3000/api/items", "150 millis"),
 *   Intercept.mockJson("http://localhost:3000/api/items", { items: ["alpha", "beta"] }),
 *   Intercept.block({ resourceType: ["image", "font"] })
 * ])
 *
 * const program = Page.goto("http://localhost:3000").pipe(
 *   Intercept.withRoute(routes)
 * )
 * ```
 *
 * @see {@link route} for creating a single-rule route
 *
 * @stability experimental
 * @category constructors
 * @since 0.1.0
 */
export const all = <Routes extends ReadonlyArray<Route<any>>>(
  routes: Routes
): Route<Route.Context<Routes[number]>> => {
  const rules: Array<RouteRule<any>> = []
  for (const r of routes) {
    for (const rule of r.rules) {
      rules.push(rule)
    }
  }
  return makeRoute(rules)
}

type NonEffect<T> = T extends Effect.Effect<any, any, any> ? never : T

/**
 * Creates a {@link Route} that fulfills matching requests with a JSON response.
 *
 * **Details**
 *
 * Accepts a static JSON-serializable value or a function of the
 * {@link InterceptedRequest} returning either a synchronous JSON-serializable
 * value or an `Effect` (`E = never`) producing the JSON payload.
 *
 * @see {@link jsonUnsafe} for building a JSON {@link FulfillAction} directly
 * @see {@link mockHtml} for mocking HTML responses
 *
 * @stability experimental
 * @category constructors
 * @since 0.1.0
 */
export const mockJson: {
  <R = never>(
    matcher: Matcher,
    data: (request: InterceptedRequest) => Effect.Effect<unknown, never, R>,
    options?: ResponseOptions | undefined
  ): Route<R>
  <A>(
    matcher: Matcher,
    data: (request: InterceptedRequest) => A & NonEffect<A>,
    options?: ResponseOptions | undefined
  ): Route<never>
  <A>(
    matcher: Matcher,
    data: A & (A extends (...args: ReadonlyArray<any>) => any ? never : NonEffect<A>),
    options?: ResponseOptions | undefined
  ): Route<never>
} = ((
  matcher: Matcher,
  data: unknown,
  options?: ResponseOptions | undefined
): Route<any> => {
  if (typeof data === "function") {
    return route(matcher, (request) => {
      const result = (data as (request: InterceptedRequest) => unknown)(request)
      if (Effect.isEffect(result)) {
        return Effect.map(result as Effect.Effect<unknown, never, any>, (value) => jsonUnsafe(value, options))
      }
      return jsonUnsafe(result, options)
    })
  }
  const action = jsonUnsafe(data, options)
  return route(matcher, () => action)
}) as any

/**
 * Creates a {@link Route} that fulfills matching requests with an HTML
 * response (`text/html; charset=utf-8`).
 *
 * @see {@link html} for building an HTML {@link FulfillAction} directly
 * @see {@link mockJson} for mocking JSON responses
 *
 * @stability experimental
 * @category constructors
 * @since 0.1.0
 */
export const mockHtml: {
  <R = never>(
    matcher: Matcher,
    content: (request: InterceptedRequest) => Effect.Effect<string, never, R>,
    options?: ResponseOptions | undefined
  ): Route<R>
  (
    matcher: Matcher,
    content: string | ((request: InterceptedRequest) => string),
    options?: ResponseOptions | undefined
  ): Route<never>
} = ((
  matcher: Matcher,
  content: string | ((request: InterceptedRequest) => string | Effect.Effect<string, never, any>),
  options?: ResponseOptions | undefined
): Route<any> => {
  if (typeof content === "function") {
    return route(matcher, (request) => {
      const result = content(request)
      if (Effect.isEffect(result)) {
        return Effect.map(result, (markup) => html(markup, options))
      }
      return html(result, options)
    })
  }
  const action = html(content, options)
  return route(matcher, () => action)
}) as any

/**
 * Creates a {@link Route} that aborts matching requests with `reason`
 * (default `"blocked-by-client"`).
 *
 * @see {@link abort} for creating an {@link AbortAction} directly
 *
 * @stability experimental
 * @category constructors
 * @since 0.1.0
 */
export const block = (
  matcher: Matcher,
  reason: ErrorReason = "blocked-by-client"
): Route<never> => {
  const action = abort(reason)
  return route(matcher, () => action)
}

/**
 * Creates a {@link Route} that sleeps for `duration` on matching requests and
 * returns {@link fallback} so downstream routes in {@link all} (such as
 * {@link mockJson}) still handle the request after the delay.
 *
 * @stability experimental
 * @category constructors
 * @since 0.1.0
 */
export const delay = (
  matcher: Matcher,
  duration: Duration.Input
): Route<never> => {
  const action = fallback()
  return route(matcher, () => Effect.as(Effect.sleep(duration), action))
}

/**
 * Creates a {@link Route} that modifies headers on matching outgoing requests
 * and returns {@link fallback} so downstream routes compose cleanly.
 *
 * **Details**
 *
 * When given a static {@link Page.HeadersInput}, headers are merged
 * case-insensitively onto the existing request headers. When given a function,
 * the callback receives the current normalized `Headers` and
 * {@link InterceptedRequest} and returns the replacement headers (synchronously
 * or inside an `Effect` with `E = never`).
 *
 * @see {@link modifyResponse} for intercepting and modifying responses
 *
 * @stability experimental
 * @category constructors
 * @since 0.1.0
 */
export const modifyRequestHeaders: {
  <R = never>(
    matcher: Matcher,
    headers: (
      headers: Headers.Headers,
      request: InterceptedRequest
    ) => Effect.Effect<Page.HeadersInput, never, R>
  ): Route<R>
  (
    matcher: Matcher,
    headers: Page.HeadersInput | ((headers: Headers.Headers, request: InterceptedRequest) => Page.HeadersInput)
  ): Route<never>
} = ((
  matcher: Matcher,
  headers:
    | Page.HeadersInput
    | ((
      headers: Headers.Headers,
      request: InterceptedRequest
    ) => Page.HeadersInput | Effect.Effect<Page.HeadersInput, never, any>)
): Route<any> => {
  if (typeof headers === "function") {
    return route(matcher, (request) => {
      const result = headers(request.headers, request)
      if (Effect.isEffect(result)) {
        return Effect.map(
          result,
          (next) =>
            InternalIntercept.markReplaceHeaders(
              fallback({ headers: InternalEncoding.rawHeaderEntriesFromInput(next) })
            )
        )
      }
      return InternalIntercept.markReplaceHeaders(
        fallback({ headers: InternalEncoding.rawHeaderEntriesFromInput(result) })
      )
    })
  }
  const overrides = InternalEncoding.rawHeaderEntriesFromInput(headers)
  const action = fallback({ headers: overrides })
  return route(matcher, () => action)
}) as any

/**
 * Creates a response-stage {@link Route} (`stage: "response"`) that pauses
 * matching responses after headers arrive so the handler can inspect or rewrite
 * them.
 *
 * **Details**
 *
 * Forces `stage: "response"` on `matcher` while preserving static `urlPattern`
 * and `resourceType` fields for native backend pushdown.
 *
 * **Example** (Rewriting a live JSON response body before the page sees it)
 *
 * ```ts
 * import { Effect } from "effect"
 * import { Intercept } from "kurogo"
 *
 * const patchFeatureFlags = Intercept.modifyResponse(
 *   "http://localhost:3000/api/config",
 *   (req) =>
 *     req.responseBody.pipe(
 *       Effect.map((bytes) => {
 *         const current = JSON.parse(new TextDecoder().decode(bytes)) as Record<string, unknown>
 *         return Intercept.jsonUnsafe({ ...current, betaEnabled: true })
 *       }),
 *       Effect.catch(() => Effect.succeed(Intercept.proceed()))
 *     )
 * )
 * ```
 *
 * @see {@link modifyRequestHeaders} for modifying outgoing request headers
 *
 * @stability experimental
 * @category constructors
 * @since 0.1.0
 */
export const modifyResponse = <R = never>(
  matcher: Matcher,
  handler: Handler<R>
): Route<R> => route(InternalIntercept.withStage(matcher, "response"), handler)

/**
 * Wraps every rule handler in a {@link Route} with a transformation function
 * while preserving each rule's static {@link Matcher} for native pattern
 * pushdown.
 *
 * **When to use**
 *
 * Use to add cross-cutting behavior such as logging, response header
 * injection, timing, or conditional short-circuiting across an entire
 * {@link Route} tree.
 *
 * **Example** (Logging every intercepted request and tagging mocked responses)
 *
 * ```ts
 * import { Effect } from "effect"
 * import { Intercept } from "kurogo"
 *
 * const routes = Intercept.mockJson("http://localhost:3000/api/user", { name: "Ada" }).pipe(
 *   Intercept.middleware((req, next) =>
 *     Effect.gen(function*() {
 *       yield* Effect.logInfo(`Intercepted ${req.method} ${req.url}`)
 *       const action = yield* next
 *       return action._tag === "Fulfill"
 *         ? Intercept.setHeader(action, "x-intercepted", "true")
 *         : action
 *     })
 *   )
 * )
 * ```
 *
 * @stability experimental
 * @category combinators
 * @since 0.1.0
 */
export const middleware: {
  <R2 = never>(
    transform: (
      request: InterceptedRequest,
      next: Effect.Effect<Action, never, Route.NextContext>
    ) => Action | Effect.Effect<Action, never, R2>
  ): <R>(self: Route<R>) => Route<R | Exclude<R2, Route.NextContext>>
  <R, R2 = never>(
    self: Route<R>,
    transform: (
      request: InterceptedRequest,
      next: Effect.Effect<Action, never, R>
    ) => Action | Effect.Effect<Action, never, R2>
  ): Route<R2>
} = Function.dual(
  2,
  <R, R2 = never>(
    self: Route<R>,
    transform: (
      request: InterceptedRequest,
      next: Effect.Effect<Action, never, any>
    ) => Action | Effect.Effect<Action, never, R2>
  ): Route<any> =>
    makeRoute(
      self.rules.map((rule) => ({
        matcher: rule.matcher,
        handler: (request) =>
          transform(
            request,
            Effect.suspend(() => {
              const result = rule.handler(request)
              return isAction(result) ? Effect.succeed(result) : result
            })
          )
      }))
    )
)

// -----------------------------------------------------------------------------
// Attachment APIs (Page & BrowserContext)
// -----------------------------------------------------------------------------

const registerPageRoute = <R = never>(
  target: Route<R>
): Effect.Effect<void, BrowserError.BrowserError, Page.Page | Scope.Scope | R> =>
  Effect.flatMap(Page.Page, (page) => InternalDrivers.getPageDriver(page).addRoute(target))

const registerContextRoute = <R = never>(
  target: Route<R>
): Effect.Effect<void, BrowserError.BrowserError, BrowserContext.BrowserContext | Scope.Scope | R> =>
  Effect.flatMap(
    BrowserContext.BrowserContext,
    (context) => InternalDrivers.getContextDriver(context).addRoute(target)
  )

/**
 * Layer that registers a {@link Route} on the ambient {@link Page.Page}
 * service and unregisters it when the layer scope closes.
 *
 * @see {@link withRoute} for scoping a route to a single effect
 * @see {@link layerContext} for registering a route across an entire {@link BrowserContext.BrowserContext}
 *
 * @stability experimental
 * @category layers
 * @since 0.1.0
 */
export const layer = <R = never>(
  target: Route<R>
): Layer.Layer<never, BrowserError.BrowserError, Page.Page | R> => Layer.effectDiscard(registerPageRoute(target))

/**
 * Layer that registers a {@link Route} across all existing and future pages in
 * the ambient {@link BrowserContext.BrowserContext} service and unregisters it
 * when the layer scope closes.
 *
 * @see {@link withContextRoute} for scoping a context route to a single effect
 * @see {@link layer} for page-scoped routes
 *
 * @stability experimental
 * @category layers
 * @since 0.1.0
 */
export const layerContext = <R = never>(
  target: Route<R>
): Layer.Layer<never, BrowserError.BrowserError, BrowserContext.BrowserContext | R> =>
  Layer.effectDiscard(registerContextRoute(target))

/**
 * Registers a {@link Route} on the ambient {@link Page.Page} service for the
 * duration of `effect`, unregistering it when `effect` exits.
 *
 * @see {@link layer} for the `Layer` variant
 * @see {@link withContextRoute} for context-scoped routes
 *
 * @stability experimental
 * @category combinators
 * @since 0.1.0
 */
export const withRoute: {
  <R2 = never>(
    target: Route<R2>
  ): <A, E, R>(
    effect: Effect.Effect<A, E, R>
  ) => Effect.Effect<A, E | BrowserError.BrowserError, Page.Page | R | R2>
  <A, E, R, R2 = never>(
    effect: Effect.Effect<A, E, R>,
    target: Route<R2>
  ): Effect.Effect<A, E | BrowserError.BrowserError, Page.Page | R | R2>
} = Function.dual(
  2,
  <A, E, R, R2 = never>(
    effect: Effect.Effect<A, E, R>,
    target: Route<R2>
  ): Effect.Effect<A, E | BrowserError.BrowserError, Page.Page | R | R2> =>
    InternalDrivers.withScopedRegistration(registerPageRoute(target), effect)
)

/**
 * Registers a {@link Route} on the ambient
 * {@link BrowserContext.BrowserContext} service for the duration of `effect`,
 * unregistering it when `effect` exits.
 *
 * @see {@link layerContext} for the `Layer` variant
 * @see {@link withRoute} for page-scoped routes
 *
 * @stability experimental
 * @category combinators
 * @since 0.1.0
 */
export const withContextRoute: {
  <R2 = never>(
    target: Route<R2>
  ): <A, E, R>(
    effect: Effect.Effect<A, E, R>
  ) => Effect.Effect<A, E | BrowserError.BrowserError, BrowserContext.BrowserContext | R | R2>
  <A, E, R, R2 = never>(
    effect: Effect.Effect<A, E, R>,
    target: Route<R2>
  ): Effect.Effect<A, E | BrowserError.BrowserError, BrowserContext.BrowserContext | R | R2>
} = Function.dual(
  2,
  <A, E, R, R2 = never>(
    effect: Effect.Effect<A, E, R>,
    target: Route<R2>
  ): Effect.Effect<A, E | BrowserError.BrowserError, BrowserContext.BrowserContext | R | R2> =>
    InternalDrivers.withScopedRegistration(registerContextRoute(target), effect)
)
