/**
 * Declarative network request descriptors for `ibsen/testing`.
 *
 * Define reusable {@link RequestDef} descriptors with {@link define}
 * (optionally typing JSON request bodies and synthetic JSON responses with
 * `Schema`), then pass them to {@link Play.PlayNetwork} methods (`play.network.hold`,
 * `play.network.record`, `play.network.expect`, `play.network.expectExact`,
 * `play.network.fulfillJson`, `play.network.resolve`, `play.network.keepPending`)
 * or `Play.make({ hold: [...] })` / `Play.open({ hold: [...] })`.
 *
 * @stability experimental
 * @since 4.1.6
 */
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
import type * as Play from "./Play.ts"

/**
 * Runtime type identifier for {@link RequestDef} values.
 *
 * @stability experimental
 * @category type IDs
 * @since 4.1.6
 */
export const RequestDefTypeId = "~ibsen/testing/Network/RequestDef" as const

/**
 * Reusable, declarative specification for a browser network request that can
 * be held, recorded, asserted, and resolved via {@link Play.PlayNetwork}.
 *
 * @see {@link define} to construct a request definition
 * @see {@link isRequestDef} to test whether a value is a request definition
 *
 * @stability experimental
 * @category models
 * @since 4.1.6
 */
export interface RequestDef<
  out Body = Option.Option<string>,
  out R = never,
  out Response = unknown,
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
 * @since 4.1.6
 */
export declare namespace RequestDef {
  /**
   * Variance marker carrying the covariant decoded body type `Body`, decoding
   * service requirements `R`, response payload type `Response`, and response
   * encoding service requirements `REnc` of a {@link RequestDef}.
   *
   * @category models
   * @since 4.1.6
   */
  export interface Variance<out Body, out R, out Response = unknown, out REnc = never> {
    readonly [RequestDefTypeId]: {
      readonly _Body: Types.Covariant<Body>
      readonly _R: Types.Covariant<R>
      readonly _Response: Types.Covariant<Response>
      readonly _REnc: Types.Covariant<REnc>
    }
  }

  /**
   * Extracts the decoded request body type `Body` from a {@link RequestDef}.
   *
   * @category utility types
   * @since 4.1.6
   */
  export type Body<T> = T extends RequestDef<infer Body, any, any, any> ? Body : never

  /**
   * Extracts the decoding service requirement union `R` from a
   * {@link RequestDef}.
   *
   * @category utility types
   * @since 4.1.6
   */
  export type Context<T> = T extends RequestDef<any, infer R, any, any> ? R : never

  /**
   * Extracts the typed JSON response payload type `Response` from a
   * {@link RequestDef}.
   *
   * @category utility types
   * @since 4.1.6
   */
  export type Response<T> = T extends RequestDef<any, any, infer Response, any> ? Response : never

  /**
   * Extracts the response encoding service requirement union `REnc` from a
   * {@link RequestDef}.
   *
   * @category utility types
   * @since 4.1.6
   */
  export type ResponseContext<T> = T extends RequestDef<any, any, any, infer REnc> ? REnc : never
}

const RequestDefVariance = {
  _Body: (_: never) => _,
  _R: (_: never) => _,
  _Response: (_: never) => _,
  _REnc: (_: never) => _
}

const RequestDefProto = {
  [RequestDefTypeId]: RequestDefVariance,
  ...Inspectable.BaseProto,
  toJSON(this: RequestDef<any, any, any, any>) {
    return {
      _id: "ibsen/testing/Network/RequestDef",
      name: this.name,
      ...(this.method !== undefined ? { method: this.method } : {})
    }
  },
  pipe(this: RequestDef<any, any, any, any>) {
    return Pipeable.pipeArguments(this, arguments)
  }
}

/**
 * Captured in-flight or recorded request passed to {@link Play.PlayNetwork}
 * assertion and resolver callbacks.
 *
 * @see {@link RequestDef} for defining typed request matchers
 *
 * @stability experimental
 * @category models
 * @since 4.1.6
 */
export interface MatchedRequest<Body = Option.Option<string>> {
  readonly request: Intercept.InterceptedRequest
  readonly url: string
  readonly method: HttpMethod.HttpMethod | (string & {})
  readonly headers: Headers.Headers
  readonly searchParams: URLSearchParams
  readonly body: Body
}

/**
 * Returns whether a value is a {@link RequestDef}.
 *
 * @stability experimental
 * @category guards
 * @since 4.1.6
 */
export const isRequestDef = (u: unknown): u is RequestDef<any, any, any, any> =>
  Predicate.hasProperty(u, RequestDefTypeId)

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
 * **Gotchas**
 *
 * - `method` and `predicate` checks run client-side while preserving native
 *   `urlPattern` and `resourceType` backend pushdown where supported; `RegExp`
 *   URLs without `resourceType` pause requests client-side.
 * - `body` schema decoding runs lazily when inspecting or resolving a request
 *   rather than when `hold` or `record` intercepts it.
 * - Held and recorded request matching uses {@link RequestDef} object identity,
 *   so define the descriptor once and reuse the same instance across `hold`,
 *   `record`, `expect`, and `resolve`.
 *
 * **Example** (Defining, holding, asserting, and fulfilling an API call)
 *
 * ```ts
 * import { Locator } from "ibsen"
 * import { Network, Play } from "ibsen/testing"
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
 * @since 4.1.6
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
  const baseMatcher: Intercept.Matcher = typeof options.url === "string"
    ? options.resourceType !== undefined
      ? { urlPattern: options.url, resourceType: options.resourceType }
      : options.url
    : options.resourceType !== undefined
    ? { resourceType: options.resourceType }
    : options.url

  const expectedMethod = options.method?.toUpperCase()
  const needsRegExpFilter = urlRegExp !== undefined && options.resourceType !== undefined
  const needsClientFilter = expectedMethod !== undefined || options.predicate !== undefined || needsRegExpFilter

  const matcher: Intercept.Matcher = needsClientFilter
    ? InternalIntercept.withFilter(baseMatcher, (request) => {
      if (needsRegExpFilter && !InternalJs.testRegExp(urlRegExp, request.url)) return false
      if (expectedMethod !== undefined && request.method.toUpperCase() !== expectedMethod) return false
      if (options.predicate !== undefined && !options.predicate(request)) return false
      return true
    })
    : baseMatcher

  return Object.assign(Object.create(RequestDefProto), {
    name,
    matcher,
    method: options.method,
    bodySchema: options.body,
    responseSchema: options.response
  })
}
