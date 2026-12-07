/**
 * Declarative network request descriptors for `kurogo/testing`.
 *
 * Define reusable {@link RequestDef} descriptors with {@link define}
 * (optionally typing JSON request bodies and synthetic JSON responses with
 * `Schema`), then pass them to {@link Play.PlayNetwork} methods (`play.network.hold`,
 * `play.network.record`, `play.network.expect`, `play.network.expectExact`,
 * `play.network.fulfillJson`, `play.network.resolve`, `play.network.keepPending`)
 * or `Play.make({ hold: [...] })` / `Play.open({ hold: [...] })`.
 *
 * @stability experimental
 * @since 0.1.0
 */
import type * as Effect from "effect/Effect"
import type * as Headers from "effect/http/Headers"
import type * as HttpMethod from "effect/http/HttpMethod"
import * as Inspectable from "effect/Inspectable"
import type * as Option from "effect/Option"
import * as Pipeable from "effect/Pipeable"
import * as Predicate from "effect/Predicate"
import type * as Schema from "effect/Schema"
import type * as Types from "effect/Types"
import type * as Intercept from "../Intercept.ts"
import * as InternalIntercept from "../internal/intercept.ts"
import * as InternalJs from "../internal/js.ts"
import * as Runtime from "./internal/runtime.ts"
import type * as Play from "./Play.ts"

/**
 * Runtime type identifier for {@link RequestDef} values.
 *
 * @stability experimental
 * @category type IDs
 * @since 0.1.0
 */
export const RequestDefTypeId = "~kurogo/testing/Network/RequestDef" as const

/**
 * Reusable, declarative specification for a browser network request that can
 * be held, recorded, asserted, and resolved via {@link Play.PlayNetwork}.
 *
 * @see {@link define} to construct a request definition
 * @see {@link isRequestDef} to test whether a value is a request definition
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export interface RequestDef<
  out Body = Option.Option<string>,
  out R = never,
  in Response = unknown,
  out REnc = never
> extends RequestDef.Variance<Body, R, Response, REnc>, Pipeable.Pipeable, Inspectable.Inspectable {
  readonly name: string
  readonly matcher: Intercept.Matcher
  readonly method?: HttpMethod.HttpMethod | (string & {}) | undefined
  readonly bodySchema?: Schema.Constraint | undefined
  readonly responseSchema?: Schema.Constraint | undefined
}

/**
 * Type-level helpers for {@link RequestDef}.
 *
 * @stability experimental
 * @since 0.1.0
 */
export declare namespace RequestDef {
  /**
   * Variance marker carrying the covariant decoded body type `Body`, decoding
   * service requirements `R`, contravariant response payload type `Response`,
   * and response encoding service requirements `REnc` of a {@link RequestDef}.
   *
   * @category models
   * @since 0.1.0
   */
  export interface Variance<out Body, out R, in Response = unknown, out REnc = never> {
    readonly [RequestDefTypeId]: {
      readonly _Body: Types.Covariant<Body>
      readonly _R: Types.Covariant<R>
      readonly _Response: Types.Contravariant<Response>
      readonly _REnc: Types.Covariant<REnc>
    }
  }

  /**
   * Extracts the decoded request body type `Body` from a {@link RequestDef}.
   *
   * @category utility types
   * @since 0.1.0
   */
  export type Body<T> = T extends RequestDef<infer Body, any, any, any> ? Body : never

  /**
   * Extracts the decoding service requirement union `R` from a
   * {@link RequestDef}.
   *
   * @category utility types
   * @since 0.1.0
   */
  export type Context<T> = T extends RequestDef<any, infer R, any, any> ? R : never

  /**
   * Extracts the typed JSON response payload type `Response` from a
   * {@link RequestDef}.
   *
   * @category utility types
   * @since 0.1.0
   */
  export type Response<T> = T extends RequestDef<any, any, infer Response, any> ? Response : never

  /**
   * Extracts the response encoding service requirement union `REnc` from a
   * {@link RequestDef}.
   *
   * @category utility types
   * @since 0.1.0
   */
  export type ResponseContext<T> = T extends RequestDef<any, any, any, infer REnc> ? REnc : never
}

const RequestDefVariance = {
  _Body: (_: never) => _,
  _R: (_: never) => _,
  _Response: (_: any) => undefined,
  _REnc: (_: never) => _
}

const RequestDefProto = {
  [RequestDefTypeId]: RequestDefVariance,
  ...Inspectable.BaseProto,
  toJSON(this: RequestDef<any, any, any, any>) {
    return {
      _id: "kurogo/testing/Network/RequestDef",
      name: this.name,
      ...(this.method !== undefined ? { method: this.method } : {})
    }
  },
  pipe(this: RequestDef<any, any, any, any>) {
    return Pipeable.pipeArguments(this, arguments)
  }
}

/**
 * Runtime type identifier for {@link HeldRequest} values.
 *
 * @stability experimental
 * @category type IDs
 * @since 0.1.0
 */
export const HeldRequestTypeId = "~kurogo/testing/Network/HeldRequest" as const

/**
 * Captured in-flight or recorded request passed to {@link Play.PlayNetwork}
 * assertion and resolver callbacks.
 *
 * @see {@link RequestDef} for defining typed request matchers
 * @see {@link HeldRequest} for a resolvable handle to a specific paused request
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export interface MatchedRequest<out Body = Option.Option<string>> {
  readonly request: Intercept.InterceptedRequest
  readonly url: string
  readonly method: HttpMethod.HttpMethod | (string & {})
  readonly headers: Headers.Headers
  readonly searchParams: URLSearchParams
  readonly body: Body
}

/**
 * Handle for a specific paused held request returned by `play.network.expect`
 * and single-definition `play.network.expectExact`.
 *
 * **When to use**
 *
 * Use with `play.network.resolve`, `play.network.fulfillJson`, or
 * `play.network.keepPending` to target that exact in-flight request (including
 * out-of-order responses for concurrent requests of the same {@link RequestDef}
 * or across cursors of the same {@link Play.Play}) without re-decoding its
 * request body schema.
 *
 * @see {@link MatchedRequest} for the base captured request fields
 * @see {@link isHeldRequest} to test whether a value is a held request handle
 * @see {@link RequestDef} for defining typed request matchers
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export interface HeldRequest<
  out Body = Option.Option<string>,
  in Response = unknown,
  out REnc = never
> extends MatchedRequest<Body>, HeldRequest.Variance<Body, Response, REnc> {}

/**
 * Type-level helpers for {@link HeldRequest}.
 *
 * @stability experimental
 * @since 0.1.0
 */
export declare namespace HeldRequest {
  /**
   * Variance marker carrying the covariant decoded body type `Body`,
   * contravariant response payload type `Response`, and response encoding
   * service requirements `REnc` of a {@link HeldRequest}.
   *
   * @category models
   * @since 0.1.0
   */
  export interface Variance<out Body, in Response = unknown, out REnc = never> {
    readonly [HeldRequestTypeId]: {
      readonly _Body: Types.Covariant<Body>
      readonly _Response: Types.Contravariant<Response>
      readonly _REnc: Types.Covariant<REnc>
    }
  }
}

type PromiseNetworkCheckError = "Network check callback must not return a Promise; return void or an Effect instead"

type ValidNetworkCheckEffectValue<A> = 0 extends 1 & A ? unknown
  : unknown extends A ? "Network check Effect must succeed with void"
  : [Extract<A, PromiseLike<any>>] extends [never] ? [A] extends [void] ? unknown
    : "Network check Effect must succeed with void"
  : PromiseNetworkCheckError

/**
 * Service requirements extracted from a network `check` callback return type
 * (`never` for synchronous callbacks or `any`).
 *
 * @see {@link CheckReturn}
 *
 * @stability experimental
 * @category utility types
 * @since 0.1.0
 */
export type CheckContext<Ret> = 0 extends 1 & Ret ? never
  : [Ret] extends [never] ? never
  : Ret extends Effect.Effect<any, any, infer R> ? R
  : never

/**
 * Type-level constraint validating the return type `Ret` of a network `check`
 * callback (`play.network.expect`, `expectExact`, `expectRecorded`): accepts
 * `void`, `Effect<void>`, or unions thereof, and rejects `PromiseLike` values
 * and other return types.
 *
 * @see {@link CheckContext}
 *
 * @stability experimental
 * @category utility types
 * @since 0.1.0
 */
export type CheckReturn<Ret> = 0 extends 1 & Ret ? unknown
  : unknown extends Ret ? "Network check must return void or Effect<void>"
  : [Extract<Ret, PromiseLike<any>>] extends [never] ? [Exclude<Ret, void>] extends [never] ? unknown
    : [Exclude<Ret, void>] extends [Effect.Effect<infer A, any, any>] ? ValidNetworkCheckEffectValue<A>
    : "Network check must return void or Effect<void>"
  : PromiseNetworkCheckError

/**
 * Returns whether a value is a {@link RequestDef}.
 *
 * @stability experimental
 * @category guards
 * @since 0.1.0
 */
export const isRequestDef = (u: unknown): u is RequestDef<any, any, any, any> =>
  Predicate.hasProperty(u, RequestDefTypeId)

/**
 * Returns whether a value is a {@link HeldRequest}.
 *
 * @stability experimental
 * @category guards
 * @since 0.1.0
 */
export const isHeldRequest = (u: unknown): u is HeldRequest<any, any, any> =>
  Predicate.hasProperty(u, HeldRequestTypeId)

const URL_SCHEME_RE = /^[a-zA-Z][a-zA-Z\d+\-.]*:/
const GLOB_SCHEME_RE = /^[a-zA-Z][a-zA-Z\d+\-.*{},]*\??:\/\//

const isRelativeUrlPattern = (pattern: string): boolean => {
  if (pattern.length === 0) return false
  if (URL_SCHEME_RE.test(pattern) || GLOB_SCHEME_RE.test(pattern)) return false
  if (pattern.startsWith("//")) return false
  const first = pattern[0]
  return first !== "*" && first !== "?" && first !== "{"
}

const resolveUrlPattern = (pattern: string, baseUrl: string): string => {
  if (!isRelativeUrlPattern(pattern)) return pattern
  let sentinel = "EFFGLOB"
  while (pattern.includes(sentinel) || baseUrl.includes(sentinel)) {
    sentinel += "X"
  }
  const replacements: Array<readonly [string, string]> = []
  let masked = ""
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i]
    if (ch === "\\" && i + 1 < pattern.length) {
      const token = `${sentinel}${replacements.length}Z`
      replacements.push([token, pattern.slice(i, i + 2)])
      masked += token
      i += 1
    } else if (ch === "{" || ch === "}" || ch === "\\") {
      const token = `${sentinel}${replacements.length}Z`
      replacements.push([token, ch])
      masked += token
    } else {
      masked += ch
    }
  }
  try {
    let resolved = new URL(masked, baseUrl).toString()
    for (const [token, original] of replacements) {
      resolved = resolved.replace(token, () => original)
    }
    return resolved
  } catch {
    return pattern
  }
}

/**
 * Defines a reusable {@link RequestDef} for holding, recording, inspecting,
 * and resolving matching browser network requests in a {@link Play.Play}.
 *
 * **Details**
 *
 * Supplying `body` with an Effect `Schema` automatically parses the request's
 * JSON payload and decodes it via `Schema.toCodecJson` when inspected by
 * `play.network.expect`, `play.network.expectExact`,
 * `play.network.expectRecorded`, `play.network.recorded`, or a callback passed
 * to `play.network.resolve` or `play.network.fulfillJson`. When `body` is
 * omitted, `MatchedRequest.body` is the raw `Option<string>` `postData`.
 *
 * Supplying `response` with an Effect `Schema` type-checks synthetic JSON
 * payloads passed to `play.network.fulfillJson` against the schema's `Type` and
 * encodes them via `Schema.toCodecJson` before serialization. When `response`
 * is omitted, the response type defaults to `unknown`.
 *
 * Relative string `url` patterns (such as `"/api/orders"`, `"/api/orders/*"`,
 * `"./api/orders"`, or `"api/orders"`) are resolved against the active page's
 * `BrowserContext` `baseUrl` when attached via `hold` or `record`, preserving
 * glob characters (`*`, `?`, `{a,b}`) and escape sequences. Absolute URLs with a
 * scheme, protocol-relative `"//"` patterns, and patterns starting with `*`,
 * `?`, or `{` are matched verbatim; when `baseUrl` is unset, relative patterns
 * are kept unchanged.
 *
 * **Gotchas**
 *
 * - `method` and `predicate` checks run client-side while preserving native
 *   `urlPattern` and `resourceType` backend pushdown where supported; `RegExp`
 *   URLs without `resourceType`, `"**"` globs, and brace expansions (`{a,b}`)
 *   disable native `urlPattern` pushdown and evaluate client-side. Prefer
 *   relative patterns such as `"/api/orders"` or `"/api/orders/*"` with
 *   `baseUrl` over `"**"` wildcard prefixes to keep native backend pushdown.
 * - `body` schema decoding runs lazily when inspecting or resolving a request
 *   rather than when `hold` or `record` intercepts it.
 * - Held and recorded request matching uses {@link RequestDef} object identity,
 *   so define the descriptor once and reuse the same instance across `hold`,
 *   `record`, `expect`, and `resolve`.
 *
 * **Example** (Defining, holding, asserting, and fulfilling an API call)
 *
 * ```ts
 * import { Locator } from "kurogo"
 * import { Network, Play } from "kurogo/testing"
 * import { Effect, Schema } from "effect"
 *
 * const CreateOrder = Network.define("CreateOrder", {
 *   method: "POST",
 *   url: "https://example.com/api/orders",
 *   body: Schema.Struct({ quantity: Schema.Int }),
 *   response: Schema.Struct({ orderId: Schema.String })
 * })
 *
 * const submitButton = Locator.role("button", { name: "Submit" })
 *
 * const checkoutTest = Effect.gen(function*() {
 *   const play = yield* Play.make({ url: "/checkout", hold: [CreateOrder] })
 *   yield* play.click(submitButton)
 *   yield* play.expect(submitButton).toBeDisabled()
 *   yield* play.network.expectExact(CreateOrder, (req) => {
 *     if (req.body.quantity !== 2) throw new Error("unexpected quantity")
 *   })
 *   yield* play.network.fulfillJson(CreateOrder, { orderId: "ord_123" })
 * })
 * ```
 *
 * @see {@link RequestDef} for the returned descriptor shape
 * @see {@link Play.PlayNetwork} for holding, recording, asserting, and resolving requests
 *
 * @stability experimental
 * @category constructors
 * @since 0.1.0
 */
export const define: {
  <SBody extends Schema.Constraint, SResp extends Schema.Constraint>(
    name: string,
    options: {
      readonly url: string | RegExp
      readonly method?: HttpMethod.HttpMethod | (string & {}) | undefined
      readonly resourceType?: Intercept.ResourceType | ReadonlyArray<Intercept.ResourceType> | undefined
      readonly predicate?: ((request: Intercept.InterceptedRequest) => boolean) | undefined
      readonly body: SBody
      readonly response: SResp
    }
  ): RequestDef<SBody["Type"], SBody["DecodingServices"], SResp["Type"], SResp["EncodingServices"]>
  <SBody extends Schema.Constraint>(
    name: string,
    options: {
      readonly url: string | RegExp
      readonly method?: HttpMethod.HttpMethod | (string & {}) | undefined
      readonly resourceType?: Intercept.ResourceType | ReadonlyArray<Intercept.ResourceType> | undefined
      readonly predicate?: ((request: Intercept.InterceptedRequest) => boolean) | undefined
      readonly body: SBody
    }
  ): RequestDef<SBody["Type"], SBody["DecodingServices"], unknown, never>
  <SResp extends Schema.Constraint>(
    name: string,
    options: {
      readonly url: string | RegExp
      readonly method?: HttpMethod.HttpMethod | (string & {}) | undefined
      readonly resourceType?: Intercept.ResourceType | ReadonlyArray<Intercept.ResourceType> | undefined
      readonly predicate?: ((request: Intercept.InterceptedRequest) => boolean) | undefined
      readonly response: SResp
    }
  ): RequestDef<Option.Option<string>, never, SResp["Type"], SResp["EncodingServices"]>
  (
    name: string,
    options: {
      readonly url: string | RegExp
      readonly method?: HttpMethod.HttpMethod | (string & {}) | undefined
      readonly resourceType?: Intercept.ResourceType | ReadonlyArray<Intercept.ResourceType> | undefined
      readonly predicate?: ((request: Intercept.InterceptedRequest) => boolean) | undefined
    }
  ): RequestDef<Option.Option<string>, never, unknown, never>
} = (
  name: string,
  options: {
    readonly url: string | RegExp
    readonly method?: HttpMethod.HttpMethod | (string & {}) | undefined
    readonly resourceType?: Intercept.ResourceType | ReadonlyArray<Intercept.ResourceType> | undefined
    readonly predicate?: ((request: Intercept.InterceptedRequest) => boolean) | undefined
    readonly body?: Schema.Constraint | undefined
    readonly response?: Schema.Constraint | undefined
  }
): RequestDef<any, never, any, never> => {
  const urlRegExp = options.url instanceof RegExp ? options.url : undefined
  const expectedMethod = options.method?.toUpperCase()
  const needsRegExpFilter = urlRegExp !== undefined && options.resourceType !== undefined
  const clientFilter = expectedMethod !== undefined || options.predicate !== undefined || needsRegExpFilter
    ? (request: Intercept.InterceptedRequest): boolean => {
      if (needsRegExpFilter && !InternalJs.testRegExp(urlRegExp, request.url)) return false
      if (expectedMethod !== undefined && request.method.toUpperCase() !== expectedMethod) return false
      if (options.predicate !== undefined && !options.predicate(request)) return false
      return true
    }
    : undefined

  const buildMatcher = (url: string | RegExp): Intercept.Matcher => {
    const base: Intercept.Matcher = typeof url === "string"
      ? options.resourceType !== undefined
        ? { urlPattern: url, resourceType: options.resourceType }
        : url
      : options.resourceType !== undefined
      ? { resourceType: options.resourceType }
      : url
    return clientFilter !== undefined ? InternalIntercept.withFilter(base, clientFilter) : base
  }

  const def = Object.assign(Object.create(RequestDefProto), {
    name,
    matcher: buildMatcher(options.url),
    method: options.method,
    bodySchema: options.body,
    responseSchema: options.response
  })

  if (typeof options.url === "string" && isRelativeUrlPattern(options.url)) {
    const rawUrl = options.url
    Object.defineProperty(def, Runtime.MatcherResolverSymbol, {
      value: (baseUrl: string): Intercept.Matcher => buildMatcher(resolveUrlPattern(rawUrl, baseUrl)),
      enumerable: false
    })
  }

  return def
}
