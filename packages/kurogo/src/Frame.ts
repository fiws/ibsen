/**
 * Browser frame service, document navigation, JavaScript evaluation, and
 * nested iframe traversal.
 *
 * `Frame` is an opaque handle representing a top-level document frame or an
 * embedded `<iframe>`. Every page-providing API co-provides `Page.Page | Frame`
 * with `Frame` initially bound to the page's main frame; use {@link within},
 * {@link layerWithin}, {@link inChild}, {@link inParent}, and {@link inMain} to
 * shift the ambient `Frame` across iframe boundaries while reusing the exact
 * same `Locator.*` and `Frame.*` workflows.
 *
 * @stability experimental
 * @since 0.1.0
 */
import type * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Function from "effect/Function"
import type * as Headers from "effect/http/Headers"
import type * as Inspectable from "effect/Inspectable"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as Predicate from "effect/Predicate"
import * as Schema from "effect/Schema"
import type * as Types from "effect/Types"
import * as BrowserError from "./BrowserError.ts"
import * as InternalDrivers from "./internal/drivers.ts"
import * as InternalErrors from "./internal/errors.ts"
import * as InternalJs from "./internal/js.ts"
import * as InternalServices from "./internal/services.ts"
import * as InternalStepRecorder from "./internal/stepRecorder.ts"
import type * as Locator from "./Locator.ts"

/**
 * Runtime type identifier for {@link Frame} instances.
 *
 * @stability experimental
 * @category type IDs
 * @since 0.1.0
 */
export const TypeId = InternalServices.FrameTypeId

/**
 * Backend-assigned string identifier for a {@link Frame}.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export type FrameId = string

/**
 * Lifecycle milestone waited for by navigation operations.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export type WaitUntil = "commit" | "domcontentloaded" | "load" | "networkidle"

/**
 * Document response metadata returned by {@link goto} and history navigation
 * operations.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export interface NavigationResponse {
  readonly url: string
  readonly status: number
  readonly statusText: string
  readonly ok: boolean
  readonly headers: Headers.Headers
  readonly fromCache: boolean
}

/**
 * Immutable snapshot describing a {@link Frame} in the frame tree.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export interface FrameInfo {
  readonly id: FrameId
  readonly parentId: FrameId | undefined
  readonly name: string
  readonly url: string
}

/**
 * Selector accepted by {@link inChild} to pick a direct child frame by index,
 * name/URL substring, regular expression, or predicate on {@link FrameInfo}.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export type ChildFrameSelector =
  | number
  | string
  | RegExp
  | ((info: FrameInfo) => boolean)

/**
 * Opaque handle for a browser document frame.
 *
 * **Details**
 *
 * Interact with frames through module-level accessors in `Frame` and `Locator`
 * rather than calling methods on the handle. Capture the ambient handle with
 * `yield* Frame.Frame` and re-provide it later with {@link withFrame}.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export interface Frame extends Inspectable.Inspectable {
  readonly [TypeId]: typeof TypeId
}

/**
 * Service tag for the active {@link Frame}.
 *
 * @stability experimental
 * @category services
 * @since 0.1.0
 */
export const Frame: Context.Service<Frame, Frame> = InternalServices.Frame

/**
 * Returns whether a value is a {@link Frame}.
 *
 * @stability experimental
 * @category guards
 * @since 0.1.0
 */
export const isFrame = (u: unknown): u is Frame => Predicate.hasProperty(u, TypeId)

/**
 * Provides a specific {@link Frame} handle to an effect requiring the
 * {@link Frame} service.
 *
 * @see {@link within} for descending into an iframe matched by a locator
 *
 * @stability experimental
 * @category combinators
 * @since 0.1.0
 */
export const withFrame: {
  (frame: Frame): <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, Exclude<R, Frame>>
  <A, E, R>(effect: Effect.Effect<A, E, R>, frame: Frame): Effect.Effect<A, E, Exclude<R, Frame>>
} = Function.dual(
  2,
  <A, E, R>(effect: Effect.Effect<A, E, R>, frame: Frame): Effect.Effect<A, E, Exclude<R, Frame>> =>
    Effect.provideService(effect, Frame, frame)
)

const resolveFrameChain = (
  startFrame: Frame,
  iframeLocators: ReadonlyArray<Locator.Locator>
): Effect.Effect<Frame, BrowserError.BrowserError> =>
  Effect.gen(function*() {
    let current = startFrame
    for (const locator of iframeLocators) {
      current = yield* InternalDrivers.getFrameDriver(current).resolveChildFrame(locator)
    }
    return current
  })

/**
 * Retrieves the backend identifier of the {@link Frame} service in context.
 *
 * @stability experimental
 * @category accessors
 * @since 0.1.0
 */
export const id: Effect.Effect<FrameId, never, Frame> = Effect.map(
  Frame,
  (frame) => InternalDrivers.getFrameDriver(frame).id
)

/**
 * Lists immutable {@link FrameInfo} snapshots for the direct child frames of
 * the {@link Frame} service in context.
 *
 * @see {@link inChild} for running an effect inside a matching child frame
 *
 * @stability experimental
 * @category accessors
 * @since 0.1.0
 */
export const children: Effect.Effect<ReadonlyArray<FrameInfo>, BrowserError.BrowserError, Frame> = Effect.flatMap(
  Frame,
  (frame) =>
    Effect.flatMap(
      InternalDrivers.getFrameDriver(frame).childFrames,
      (frames) => Effect.forEach(frames, InternalDrivers.frameToInfo)
    )
)

/**
 * Retrieves the current URL of the {@link Frame} service in context.
 *
 * @stability experimental
 * @category accessors
 * @since 0.1.0
 */
export const url: Effect.Effect<string, BrowserError.BrowserError, Frame> = Effect.flatMap(
  Frame,
  (frame) => InternalDrivers.getFrameDriver(frame).url
)

/**
 * Retrieves the `name` attribute of the {@link Frame} service in context.
 *
 * @stability experimental
 * @category accessors
 * @since 0.1.0
 */
export const name: Effect.Effect<string, BrowserError.BrowserError, Frame> = Effect.flatMap(
  Frame,
  (frame) => InternalDrivers.getFrameDriver(frame).name
)

/**
 * Retrieves the document title of the {@link Frame} service in context.
 *
 * @stability experimental
 * @category accessors
 * @since 0.1.0
 */
export const title: Effect.Effect<string, BrowserError.BrowserError, Frame> = Effect.flatMap(
  Frame,
  (frame) => InternalDrivers.getFrameDriver(frame).title
)

/**
 * Retrieves the serialized HTML content of the {@link Frame} service in
 * context.
 *
 * @stability experimental
 * @category accessors
 * @since 0.1.0
 */
export const content: Effect.Effect<string, BrowserError.BrowserError, Frame> = Effect.flatMap(
  Frame,
  (frame) => InternalDrivers.getFrameDriver(frame).content
)

/**
 * Navigates the {@link Frame} service in context to `targetUrl`.
 *
 * **Details**
 *
 * Succeeds with `Option.some(response)` for HTTP document responses (including
 * 4xx/5xx) or `Option.none()` when no HTTP document response occurred (such as
 * `about:blank`, `data:`, or same-document hash navigations). Fails with
 * {@link BrowserError.NavigationError} on network or navigation abort errors.
 *
 * @stability experimental
 * @category accessors
 * @since 0.1.0
 */
export const goto = (
  targetUrl: string,
  options?: {
    readonly waitUntil?: WaitUntil | undefined
    readonly referer?: string | undefined
  }
): Effect.Effect<Option.Option<NavigationResponse>, BrowserError.BrowserError, Frame> =>
  InternalStepRecorder.withRecord(
    Effect.flatMap(Frame, (frame) => InternalDrivers.getFrameDriver(frame).goto(targetUrl, options)),
    () => `Frame.goto ${JSON.stringify(targetUrl)}`
  )

/**
 * Replaces the HTML document content of the {@link Frame} service in context.
 *
 * @stability experimental
 * @category accessors
 * @since 0.1.0
 */
export const setContent = (
  html: string,
  options?: {
    readonly waitUntil?: WaitUntil | undefined
  }
): Effect.Effect<void, BrowserError.BrowserError, Frame> =>
  InternalStepRecorder.withRecord(
    Effect.flatMap(Frame, (frame) => InternalDrivers.getFrameDriver(frame).setContent(html, options)),
    () => "Frame.setContent"
  )

/**
 * Waits until the {@link Frame} service in context reaches the given load
 * state.
 *
 * @stability experimental
 * @category accessors
 * @since 0.1.0
 */
export const waitForLoadState = (
  state?: WaitUntil | undefined
): Effect.Effect<void, BrowserError.BrowserError, Frame> =>
  InternalStepRecorder.withRecord(
    Effect.flatMap(Frame, (frame) => InternalDrivers.getFrameDriver(frame).waitForLoadState(state)),
    () => `Frame.waitForLoadState(${state ?? "load"})`
  )

/**
 * Waits until the URL of the {@link Frame} service in context matches
 * `matcher`.
 *
 * @stability experimental
 * @category accessors
 * @since 0.1.0
 */
export const waitForUrl = (
  matcher: string | RegExp | ((url: URL) => boolean),
  options?: {
    readonly waitUntil?: WaitUntil | undefined
  }
): Effect.Effect<string, BrowserError.BrowserError, Frame> =>
  InternalStepRecorder.withRecord(
    Effect.flatMap(Frame, (frame) => InternalDrivers.getFrameDriver(frame).waitForUrl(matcher, options)),
    () => `Frame.waitForUrl(${InternalDrivers.formatUrlMatcher(matcher)})`
  )

/**
 * Evaluates a JavaScript function inside the {@link Frame} service in context,
 * optionally decoding the JSON result with a `Schema`.
 *
 * **Details**
 *
 * When the first argument is a `Schema` (including `Schema.Class`), the value
 * returned by `fn` is decoded with `Schema.toCodecJson(schema)`. Otherwise `fn`
 * is evaluated directly and its awaited result is returned.
 *
 * **Example** (Schema-validated evaluation inside the ambient frame)
 *
 * ```ts
 * import { Schema } from "effect"
 * import { Frame } from "kurogo"
 *
 * const Metrics = Schema.Struct({
 *   title: Schema.String,
 *   headingCount: Schema.Int
 * })
 *
 * const readMetrics = Frame.evaluate(Metrics, () => ({
 *   title: document.title,
 *   headingCount: document.querySelectorAll("h1, h2").length
 * }))
 * ```
 *
 * @stability experimental
 * @category accessors
 * @since 0.1.0
 */
export const evaluate: {
  <S extends Schema.Constraint, Args extends ReadonlyArray<unknown>>(
    schema: S,
    fn: (...args: Types.NoInfer<Args>) => unknown,
    ...args: Args
  ): Effect.Effect<S["Type"], BrowserError.BrowserError | Schema.SchemaError, Frame | S["DecodingServices"]>
  <Args extends ReadonlyArray<unknown>, R>(
    fn: (...args: Types.NoInfer<Args>) => R | Promise<R>,
    ...args: Args
  ): Effect.Effect<Awaited<R>, BrowserError.BrowserError, Frame>
} = ((...args: Array<any>) => {
  if (Schema.isSchema(args[0])) {
    const [schema, fn, ...rest] = args
    return Effect.flatMap(Frame, (frame) => InternalDrivers.getFrameDriver(frame).evaluateSchema(schema, fn, ...rest))
  }
  const [fn, ...rest] = args
  return Effect.flatMap(Frame, (frame) => InternalDrivers.getFrameDriver(frame).evaluate(fn, ...rest))
}) as any

/**
 * Polls until `fn` returns a truthy value inside the {@link Frame} service in
 * context and resolves with that value.
 *
 * @stability experimental
 * @category accessors
 * @since 0.1.0
 */
export const waitForFunction = <Args extends ReadonlyArray<unknown>, R>(
  fn: (...args: Types.NoInfer<Args>) => R | Promise<R>,
  ...args: Args
  // oxlint-disable-next-line effect/no-bigint-literals -- type-level literal only
): Effect.Effect<NonNullable<Exclude<Awaited<R>, false | 0 | 0n | "">>, BrowserError.BrowserError, Frame> =>
  InternalStepRecorder.withRecord(
    Effect.flatMap(Frame, (frame) => InternalDrivers.getFrameDriver(frame).waitForFunction(fn, ...args)),
    () => "Frame.waitForFunction"
  )

/**
 * Resolves one or more nested `<iframe>` elements from outer to inner starting
 * from the ambient {@link Frame} and runs `effect` with {@link Frame} bound to
 * the innermost child frame.
 *
 * **When to use**
 *
 * Use to execute `Locator.*` and `Frame.*` operations inside an iframe (or a
 * chain of nested iframes) without threading frame handles manually.
 *
 * **Example** (Filling a payment form inside an embedded iframe)
 *
 * ```ts
 * import { Effect, Redacted } from "effect"
 * import { Frame, Locator } from "kurogo"
 *
 * const paymentIframe = Locator.css("iframe[title='Card input']")
 *
 * const enterCard = Effect.gen(function*() {
 *   yield* Locator.fill(Locator.label("Card number"), Redacted.make("4242424242424242"))
 *   yield* Locator.click(Locator.role("button", { name: "Pay" }))
 * }).pipe(Frame.within(paymentIframe))
 * ```
 *
 * @see {@link layerWithin} for the `Layer` variant
 * @see {@link inChild} for selecting a child frame by index, name, or URL
 *
 * @stability experimental
 * @category combinators
 * @since 0.1.0
 */
export const within: {
  (
    ...iframeLocators: readonly [Locator.Locator, ...ReadonlyArray<Locator.Locator>]
  ): <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E | BrowserError.BrowserError, Frame | R>
  <A, E, R>(
    effect: Effect.Effect<A, E, R>,
    ...iframeLocators: readonly [Locator.Locator, ...ReadonlyArray<Locator.Locator>]
  ): Effect.Effect<A, E | BrowserError.BrowserError, Frame | R>
} = Function.dual(
  (args) => Effect.isEffect(args[0]),
  <A, E, R>(
    effect: Effect.Effect<A, E, R>,
    ...iframeLocators: readonly [Locator.Locator, ...ReadonlyArray<Locator.Locator>]
  ): Effect.Effect<A, E | BrowserError.BrowserError, Frame | R> =>
    Effect.flatMap(Frame, (frame) =>
      Effect.flatMap(
        resolveFrameChain(frame, iframeLocators),
        (target) => Effect.provideService(effect, Frame, target)
      ))
)

/**
 * Layer that resolves one or more nested `<iframe>` elements from outer to
 * inner starting from the ambient {@link Frame} and provides the innermost
 * child {@link Frame}.
 *
 * @see {@link within} for the `Effect` combinator variant
 *
 * @stability experimental
 * @category layers
 * @since 0.1.0
 */
export const layerWithin = (
  ...iframeLocators: readonly [Locator.Locator, ...ReadonlyArray<Locator.Locator>]
): Layer.Layer<Frame, BrowserError.BrowserError, Frame> =>
  Layer.effect(
    Frame,
    Effect.flatMap(Frame, (frame) => resolveFrameChain(frame, iframeLocators))
  )

const matchChildFrame = (
  frames: ReadonlyArray<Frame>,
  selector: ChildFrameSelector
): Effect.Effect<Option.Option<Frame>, BrowserError.BrowserError> =>
  Effect.gen(function*() {
    if (typeof selector === "number") {
      return Option.fromNullishOr(frames[selector])
    }
    for (const child of frames) {
      const info = yield* InternalDrivers.frameToInfo(child)
      if (typeof selector === "string") {
        if (info.name === selector || info.url.includes(selector)) {
          return Option.some(child)
        }
      } else if (selector instanceof RegExp) {
        if (InternalJs.testRegExp(selector, info.name) || InternalJs.testRegExp(selector, info.url)) {
          return Option.some(child)
        }
      } else if (selector(info)) {
        return Option.some(child)
      }
    }
    return Option.none()
  })

/**
 * Selects a direct child frame of the ambient {@link Frame} matching `selector`
 * and runs `effect` with {@link Frame} bound to that child frame.
 *
 * **Details**
 *
 * Fails with {@link BrowserError.ActionabilityError} when no direct child frame
 * matches `selector`.
 *
 * **Example** (Selecting a child frame by URL pattern)
 *
 * ```ts
 * import { Frame, Locator } from "kurogo"
 *
 * const readWidgetTitle = Locator.innerText(Locator.role("heading")).pipe(
 *   Frame.inChild(/\/embed\/widget/)
 * )
 * ```
 *
 * @see {@link within} for auto-waiting on an `<iframe>` locator
 * @see {@link children} for inspecting child {@link FrameInfo} snapshots
 *
 * @stability experimental
 * @category combinators
 * @since 0.1.0
 */
export const inChild: {
  (
    selector: ChildFrameSelector
  ): <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E | BrowserError.BrowserError, Frame | R>
  <A, E, R>(
    effect: Effect.Effect<A, E, R>,
    selector: ChildFrameSelector
  ): Effect.Effect<A, E | BrowserError.BrowserError, Frame | R>
} = Function.dual(
  2,
  <A, E, R>(
    effect: Effect.Effect<A, E, R>,
    selector: ChildFrameSelector
  ): Effect.Effect<A, E | BrowserError.BrowserError, Frame | R> =>
    Effect.flatMap(
      Frame,
      (frame) =>
        Effect.flatMap(InternalDrivers.getFrameDriver(frame).childFrames, (childList) =>
          Effect.flatMap(
            matchChildFrame(childList, selector),
            (matched): Effect.Effect<A, E | BrowserError.BrowserError, Exclude<R, Frame>> => {
              if (Option.isNone(matched)) {
                return Effect.fail(
                  InternalErrors.fromReason(
                    new BrowserError.ActionabilityError({
                      selector: String(selector),
                      action: "inChild",
                      description: "No matching child frame found"
                    })
                  )
                )
              }
              return Effect.provideService(effect, Frame, matched.value)
            }
          ))
    )
)

/**
 * Runs `effect` with {@link Frame} bound to the parent frame of the ambient
 * {@link Frame}.
 *
 * **Details**
 *
 * Fails with {@link BrowserError.ActionabilityError} when the ambient frame is
 * already the main frame and has no parent.
 *
 * @see {@link inMain} to jump directly to the top-level main frame
 *
 * @stability experimental
 * @category combinators
 * @since 0.1.0
 */
export const inParent = <A, E, R>(
  effect: Effect.Effect<A, E, R>
): Effect.Effect<A, E | BrowserError.BrowserError, Frame | R> =>
  Effect.flatMap(Frame, (frame): Effect.Effect<A, E | BrowserError.BrowserError, Exclude<R, Frame>> => {
    const driver = InternalDrivers.getFrameDriver(frame)
    if (Option.isNone(driver.parentFrame)) {
      return Effect.fail(
        InternalErrors.fromReason(
          new BrowserError.ActionabilityError({
            selector: driver.id,
            action: "inParent",
            description: "Current frame has no parent frame"
          })
        )
      )
    }
    return Effect.provideService(effect, Frame, driver.parentFrame.value)
  })

/**
 * Runs `effect` with {@link Frame} bound to the top-level main frame owning
 * the ambient {@link Frame}.
 *
 * @see {@link inParent} to move up one level in the frame hierarchy
 *
 * @stability experimental
 * @category combinators
 * @since 0.1.0
 */
export const inMain = <A, E, R>(
  effect: Effect.Effect<A, E, R>
): Effect.Effect<A, E, Frame | R> =>
  Effect.flatMap(
    Frame,
    (frame) => Effect.provideService(effect, Frame, InternalDrivers.getFrameDriver(frame).mainFrame)
  )
