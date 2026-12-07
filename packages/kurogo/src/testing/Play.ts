/**
 * Scoped, Effect-native browser play cursor for `kurogo`.
 *
 * Acquire a cursor inside `Effect.gen` with {@link make} (using an ambient
 * {@link Page.Page}) or {@link open} (checking out an isolated page from
 * {@link BrowserPool.BrowserPool}) bound to the current `Scope`. Drive the
 * browser with first-class interaction steps (`click`, `fill`, `goto`,
 * `press`, `selectOption`, etc.), fluent web-first assertions (`expect`),
 * pausable `Schema`-typed network gates (`network`), non-deadlocking dialog
 * expectations (`dialogs`), browser clock controls (`clock`), and
 * callback-scoped sub-contexts (`withinFrame`, `inPopup`, `withTabs`,
 * `withClock`, `withTimeout`, `asPersona`).
 *
 * **Details**
 *
 * Every step runs as an `Effect` (`yield*`), records into the play's step
 * transcript, pins failure stack traces to the test's call site, and wraps
 * failures in {@link PlayError}. When the enclosing `Scope` closes with a
 * success, the end-of-scope check verifies that no held network request was
 * left unresolved (unless marked via `play.network.keepPending`), no queued
 * `play.dialogs.expect` was left unconsumed, and no fatal page or console error
 * occurred. When the `Scope` closes with a failure, the end check is skipped so
 * the primary failure is never masked, held requests are aborted cleanly, and
 * registered `onFailure` hooks run before teardown.
 *
 * **Example** (Driving a checkout flow with a held network gate and dialog)
 *
 * ```ts
 * import { Chromium, Locator } from "kurogo"
 * import { Dialogs, Network, Play } from "kurogo/testing"
 * import { NodeServices } from "@effect/platform-node"
 * import { assert, layer } from "@effect/vitest"
 * import { Effect, Layer, Schema } from "effect"
 *
 * const submitButton = Locator.role("button", { name: "Place order" })
 * const statusBanner = Locator.role("status")
 *
 * const CreateOrder = Network.define("CreateOrder", {
 *   method: "POST",
 *   url: "http://localhost:3000/api/orders",
 *   body: Schema.Struct({ quantity: Schema.Int }),
 *   response: Schema.Struct({ orderId: Schema.String })
 * })
 *
 * const poolLayer = Chromium.layerPool().pipe(Layer.provide(NodeServices.layer))
 *
 * layer(poolLayer, { excludeTestServices: true })("orders", (it) => {
 *   it.effect("submits an order after confirmation", () =>
 *     Effect.gen(function*() {
 *       const play = yield* Play.open({
 *         url: "http://localhost:3000/checkout",
 *         hold: [CreateOrder],
 *         failOnPageError: true
 *       })
 *
 *       yield* play.dialogs.expect({
 *         match: { type: "confirm", message: /place order/i },
 *         action: Dialogs.accept()
 *       })
 *       yield* play.click(submitButton)
 *       yield* play.expect(submitButton).toBeDisabled()
 *       const req = yield* play.network.expectExact(CreateOrder)
 *       assert.strictEqual(req.body.quantity, 1)
 *       yield* play.network.fulfillJson(CreateOrder, { orderId: "ord_123" })
 *       yield* play.expect(statusBanner).toHaveText("Order ord_123 confirmed")
 *     }))
 * })
 * ```
 *
 * @stability experimental
 * @since 0.1.0
 */
import type * as Duration from "effect/Duration"
import type * as Effect from "effect/Effect"
import type * as Pipeable from "effect/Pipeable"
import * as Predicate from "effect/Predicate"
import type * as Redacted from "effect/Redacted"
import * as Schema from "effect/Schema"
import type * as Scope from "effect/Scope"
import type * as Types from "effect/Types"
import type * as Browser from "../Browser.ts"
import type * as BrowserClock from "../BrowserClock.ts"
import type * as BrowserContext from "../BrowserContext.ts"
import type * as BrowserPool from "../BrowserPool.ts"
import type * as Dialog from "../Dialog.ts"
import type * as Frame from "../Frame.ts"
import type * as Intercept from "../Intercept.ts"
import type * as Locator from "../Locator.ts"
import type * as Page from "../Page.ts"
import type * as Dialogs from "./Dialogs.ts"
import type * as Expect from "./Expect.ts"
import * as InternalPlay from "./internal/play.ts"
import * as Runtime from "./internal/runtime.ts"
import type * as Network from "./Network.ts"

type CallbackContext<Ret> = [Ret] extends [never] ? never : Ret extends Effect.Effect<any, any, infer R> ? R : never
type StaticPayload<Response, A> = unknown extends Response
  ? A extends ((...args: ReadonlyArray<any>) => any) | Effect.Effect<any, any, any> ? never : A
  : Response
type NetworkTarget = Network.RequestDef<any, any, any, any> | Network.HeldRequest<any, any, any>
type TargetBody<T> = T extends Network.RequestDef<infer Body, any, any, any> ? Body
  : T extends Network.HeldRequest<infer Body, any, any> ? Body
  : never
type TargetDecodeContext<T> = T extends Network.RequestDef<any, infer R, any, any> ? R : never
type TargetResponse<T> = (
  T extends Network.RequestDef<any, any, infer Response, any> ? (response: Response) => void
    : T extends Network.HeldRequest<any, infer Response, any> ? (response: Response) => void
    : never
) extends (response: infer Response) => void ? Response : never
type TargetEncodeContext<T> = T extends Network.RequestDef<any, any, any, infer REnc> ? REnc
  : T extends Network.HeldRequest<any, any, infer REnc> ? REnc
  : never
type ResolveOptions<T> = [T] extends [Network.HeldRequest<any, any, any>] ? undefined
  : { readonly timeout?: Duration.Input | undefined } | undefined
type FulfillJsonOptions<T> = [T] extends [Network.HeldRequest<any, any, any>] ? Intercept.ResponseOptions | undefined
  : (Intercept.ResponseOptions & { readonly timeout?: Duration.Input | undefined }) | undefined
type VoidEffect<T> = T extends Effect.Effect<infer A, any, any> ? [A] extends [void] ? unknown
  : "Play.expect.all requires assertion Effects returning void"
  : never

/**
 * Runtime type identifier for {@link PlayError} instances.
 *
 * @stability experimental
 * @category type IDs
 * @since 0.1.0
 */
export const PlayErrorTypeId = "~kurogo/testing/Play/PlayError" as const

/**
 * Runtime type identifier for {@link Play} cursor instances.
 *
 * @stability experimental
 * @category type IDs
 * @since 0.1.0
 */
export const PlayTypeId = "~kurogo/testing/Play" as const

/**
 * Schema for a single recorded step entry in a {@link PlayError} transcript.
 *
 * @stability experimental
 * @category schemas
 * @since 0.1.0
 */
export const StepRecord = Schema.Struct({
  index: Schema.Int,
  label: Schema.String,
  durationMs: Schema.Number,
  status: Schema.Literals(["passed", "failed"])
})

/**
 * Recorded step execution summary included in {@link PlayError.transcript} and
 * {@link Play.transcript}.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export type StepRecord = typeof StepRecord.Type

/**
 * Error produced when a {@link Play} step or end-of-scope check fails,
 * including a formatted step-by-step transcript, pending held network requests,
 * and captured console or uncaught page errors.
 *
 * @see {@link isPlayError} to test whether an error is a {@link PlayError}
 * @see {@link StepRecord} for transcript entry shape
 * @see {@link make} to create a scoped browser play cursor
 *
 * @stability experimental
 * @category errors
 * @since 0.1.0
 */
export class PlayError extends Schema.Error<PlayError>(
  "kurogo/testing/Play/PlayError"
)({
  _tag: Schema.tag("PlayError"),
  stepIndex: Schema.Int,
  stepLabel: Schema.String,
  transcript: Schema.Array(StepRecord),
  pendingRequests: Schema.Array(Schema.String),
  pageErrors: Schema.Array(Schema.String),
  consoleErrors: Schema.Array(Schema.String),
  cause: Schema.Defect()
}) {
  readonly [PlayErrorTypeId] = PlayErrorTypeId

  override get message(): string {
    const lines: Array<string> = [
      `Play failed at step ${this.stepIndex}: ${this.stepLabel}`
    ]

    for (const entry of this.transcript) {
      const icon = entry.status === "passed" ? "✓" : "✗"
      lines.push(`  ${icon} ${entry.index}. ${entry.label} (${Math.round(entry.durationMs)}ms)`)
    }

    const causeMessage = Runtime.formatUnknown(this.cause)
    if (causeMessage.length > 0) {
      lines.push("", causeMessage)
    }

    if (this.pendingRequests.length > 0) {
      lines.push("", "Pending held requests:")
      for (const req of this.pendingRequests) {
        lines.push(`  - ${req}`)
      }
    }

    if (this.pageErrors.length > 0) {
      lines.push("", "Uncaught page errors:")
      for (const err of this.pageErrors) {
        lines.push(`  - ${err}`)
      }
    }

    if (this.consoleErrors.length > 0) {
      lines.push("", "Console errors:")
      for (const err of this.consoleErrors) {
        lines.push(`  - ${err}`)
      }
    }

    return lines.join("\n")
  }
}

/**
 * Returns whether a value is a {@link PlayError}.
 *
 * @stability experimental
 * @category guards
 * @since 0.1.0
 */
export const isPlayError = (u: unknown): u is PlayError => Predicate.hasProperty(u, PlayErrorTypeId)

/**
 * Returns whether a value is a {@link Play} cursor.
 *
 * @stability experimental
 * @category guards
 * @since 0.1.0
 */
export const isPlay = (u: unknown): u is Play => Predicate.hasProperty(u, PlayTypeId)

/**
 * Context passed to `onFailure` hooks when a {@link Play} scope fails or an
 * end-of-scope check fails.
 *
 * **Details**
 *
 * `pendingRequests`, `pageErrors`, and `consoleErrors` are formatted snapshots
 * matching {@link PlayError}, captured before held network requests are
 * released so hooks can inspect in-flight requests even though
 * {@link PlayNetwork.pending} is already empty when the hook runs.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export interface FailureContext {
  readonly stepIndex: number
  readonly stepLabel: string
  readonly transcript: ReadonlyArray<StepRecord>
  readonly pendingRequests: ReadonlyArray<string>
  readonly pageErrors: ReadonlyArray<string>
  readonly consoleErrors: ReadonlyArray<string>
  readonly error: unknown
}

/**
 * Summary of an in-flight held network request visible on
 * {@link PlayNetwork.pending}.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export interface PendingRequest {
  readonly name: string
  readonly request: Intercept.InterceptedRequest
  readonly kept: boolean
}

/**
 * Shared page precondition options accepted by {@link make}, {@link open}, and
 * {@link Play.given}.
 *
 * **Details**
 *
 * Preconditions apply in strict safe order before navigation or `setContent`:
 * `onFailure` -> `timeout` -> `viewport` -> `extraHeaders` -> `cookies` ->
 * `storageState` -> `clock` -> `initScript` -> `routes` -> `hold` -> `record`
 * -> `dialogs` -> `failOnPageError` -> `failOnConsoleError` ->
 * navigate/`setContent`.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export interface SetupOptions<RRoutes = never, RDialogs = never, RFailure = never> {
  readonly viewport?: Page.Viewport | undefined
  readonly extraHeaders?: Page.HeadersInput | undefined
  readonly cookies?: ReadonlyArray<BrowserContext.SetCookieInput> | undefined
  readonly storageState?: BrowserContext.StorageState | undefined
  readonly clock?: boolean | BrowserClock.TimeInput | BrowserClock.ClockOptions | undefined
  readonly routes?: Intercept.Route<RRoutes> | ReadonlyArray<Intercept.Route<RRoutes>> | undefined
  readonly hold?: ReadonlyArray<Network.RequestDef<any, any, any, any>> | undefined
  readonly record?: ReadonlyArray<Network.RequestDef<any, any, any, any>> | undefined
  readonly dialogs?: Dialog.Handler<RDialogs> | "accept" | "dismiss" | undefined
  readonly initScript?:
    | ((...args: Array<never>) => void)
    | readonly [(...args: Array<any>) => void, ...ReadonlyArray<unknown>]
    | undefined
  readonly failOnPageError?: boolean | undefined
  readonly failOnConsoleError?: boolean | undefined
  readonly timeout?: Duration.Input | undefined
  readonly onFailure?: ((context: FailureContext) => Effect.Effect<void, unknown, RFailure>) | undefined
}

/**
 * Mutually exclusive navigation target options (`url`, `html`, or neither)
 * composed into {@link PlayOptions}.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export type NavigationOptions =
  | {
    readonly url: string
    readonly html?: undefined
    readonly waitUntil?: Frame.WaitUntil | undefined
    readonly referer?: string | undefined
  }
  | {
    readonly url?: undefined
    readonly html: string
    readonly waitUntil?: Frame.WaitUntil | undefined
    readonly referer?: undefined
  }
  | {
    readonly url?: undefined
    readonly html?: undefined
    readonly waitUntil?: undefined
    readonly referer?: undefined
  }

/**
 * Full precondition and optional initial navigation options accepted by
 * {@link make}, {@link open}, and {@link Play.given}.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export type PlayOptions<RRoutes = never, RDialogs = never, RFailure = never> =
  & SetupOptions<RRoutes, RDialogs, RFailure>
  & NavigationOptions

/**
 * Network request holding, recording, assertion, and resolution controller
 * exposed as {@link Play.network}.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export interface PlayNetwork {
  /** Currently paused held network requests on this cursor's page (including kept entries), oldest first. */
  readonly pending: ReadonlyArray<PendingRequest>

  /** Registers one or more {@link Network.RequestDef}s to be intercepted and paused in-flight. */
  hold(
    ...defs: readonly [
      Network.RequestDef<any, any, any, any>,
      ...ReadonlyArray<Network.RequestDef<any, any, any, any>>
    ]
  ): Effect.Effect<void, PlayError>

  /** Registers one or more {@link Network.RequestDef}s to be observed without pausing them. */
  record(
    ...defs: readonly [
      Network.RequestDef<any, any, any, any>,
      ...ReadonlyArray<Network.RequestDef<any, any, any, any>>
    ]
  ): Effect.Effect<void, PlayError>

  /** Attaches a declarative {@link Intercept.Route} without holding matching requests in the pending queue. */
  mock<R = never>(route: Intercept.Route<R>): Effect.Effect<void, PlayError, Exclude<R, Page.Page | Frame.Frame>>

  /**
   * Marks one or more held {@link Network.RequestDef}s (on this cursor's page)
   * or specific {@link Network.HeldRequest} handles (across cursors of the same
   * {@link Play}) as intentionally left pending so they are ignored by
   * `expectExact`, `expectNone`, and the end-of-scope check by default
   * (remaining requests are still aborted cleanly during scope teardown).
   */
  keepPending(
    ...targets: readonly [NetworkTarget, ...ReadonlyArray<NetworkTarget>]
  ): Effect.Effect<void, PlayError>

  /**
   * Waits for the next uninspected held request matching `def` on this cursor's
   * page, decodes its body schema, optionally runs `check`, and returns a
   * {@link Network.HeldRequest} handle for that exact request.
   */
  expect<Body, RDef, Response, REnc, Ret = void>(
    def: Network.RequestDef<Body, RDef, Response, REnc>,
    check?: ((request: Network.MatchedRequest<Body>) => Ret & Network.CheckReturn<Types.NoInfer<Ret>>) | undefined
  ): Effect.Effect<
    Network.HeldRequest<Body, Response, REnc>,
    PlayError,
    Exclude<RDef | Network.CheckContext<Ret>, Page.Page | Frame.Frame>
  >
  expect<Body, RDef, Response, REnc, Ret = void>(
    def: Network.RequestDef<Body, RDef, Response, REnc>,
    options: {
      readonly check?:
        | ((request: Network.MatchedRequest<Body>) => Ret & Network.CheckReturn<Types.NoInfer<Ret>>)
        | undefined
      readonly timeout?: Duration.Input | undefined
    }
  ): Effect.Effect<
    Network.HeldRequest<Body, Response, REnc>,
    PlayError,
    Exclude<RDef | Network.CheckContext<Ret>, Page.Page | Frame.Frame>
  >

  /**
   * Asserts that the pending held queue on this cursor's page (excluding
   * `keepPending` entries unless `includeKept: true`) matches the exact
   * expected definition (returning its {@link Network.HeldRequest} handle) or
   * exact multiset of definitions.
   */
  expectExact<Body, RDef, Response, REnc, Ret = void>(
    def: Network.RequestDef<Body, RDef, Response, REnc>,
    check?: ((request: Network.MatchedRequest<Body>) => Ret & Network.CheckReturn<Types.NoInfer<Ret>>) | undefined
  ): Effect.Effect<
    Network.HeldRequest<Body, Response, REnc>,
    PlayError,
    Exclude<RDef | Network.CheckContext<Ret>, Page.Page | Frame.Frame>
  >
  expectExact<Body, RDef, Response, REnc, Ret = void>(
    def: Network.RequestDef<Body, RDef, Response, REnc>,
    options: {
      readonly check?:
        | ((request: Network.MatchedRequest<Body>) => Ret & Network.CheckReturn<Types.NoInfer<Ret>>)
        | undefined
      readonly timeout?: Duration.Input | undefined
      readonly includeKept?: boolean | undefined
    }
  ): Effect.Effect<
    Network.HeldRequest<Body, Response, REnc>,
    PlayError,
    Exclude<RDef | Network.CheckContext<Ret>, Page.Page | Frame.Frame>
  >
  expectExact(
    defs: ReadonlyArray<Network.RequestDef<any, any, any, any>>,
    options?: {
      readonly timeout?: Duration.Input | undefined
      readonly includeKept?: boolean | undefined
    } | undefined
  ): Effect.Effect<void, PlayError>

  /**
   * Waits for the next uninspected recorded request matching `def` on the
   * current page, decodes its body schema, optionally runs `check`, and returns
   * the decoded {@link Network.MatchedRequest}.
   */
  expectRecorded<Body, RDef, Ret = void>(
    def: Network.RequestDef<Body, RDef, any, any>,
    check?: ((request: Network.MatchedRequest<Body>) => Ret & Network.CheckReturn<Types.NoInfer<Ret>>) | undefined
  ): Effect.Effect<
    Network.MatchedRequest<Body>,
    PlayError,
    Exclude<RDef | Network.CheckContext<Ret>, Page.Page | Frame.Frame>
  >
  expectRecorded<Body, RDef, Ret = void>(
    def: Network.RequestDef<Body, RDef, any, any>,
    options: {
      readonly check?:
        | ((request: Network.MatchedRequest<Body>) => Ret & Network.CheckReturn<Types.NoInfer<Ret>>)
        | undefined
      readonly timeout?: Duration.Input | undefined
    }
  ): Effect.Effect<
    Network.MatchedRequest<Body>,
    PlayError,
    Exclude<RDef | Network.CheckContext<Ret>, Page.Page | Frame.Frame>
  >

  /** Returns a snapshot of all requests recorded so far for `def` on the current page, decoding each body schema. */
  recorded<Body, RDef>(
    def: Network.RequestDef<Body, RDef, any, any>
  ): Effect.Effect<ReadonlyArray<Network.MatchedRequest<Body>>, PlayError, Exclude<RDef, Page.Page | Frame.Frame>>

  /**
   * Resolves either the oldest pending held request matching a
   * {@link Network.RequestDef} on this cursor's page or a specific
   * {@link Network.HeldRequest} handle (reusing its decoded body without
   * re-decoding) with an {@link Intercept.Action} or callback. `{ timeout }` is
   * only accepted for {@link Network.RequestDef} targets; a
   * {@link Network.HeldRequest} is already in-flight and fails fast if settled.
   */
  resolve<Target extends NetworkTarget>(
    target: Target,
    action: Intercept.Action,
    options?: ResolveOptions<Target>
  ): Effect.Effect<void, PlayError>
  resolve<Target extends NetworkTarget, EAction = never, RAction = never>(
    target: Target,
    action: (
      request: Network.MatchedRequest<TargetBody<Target>>
    ) => Intercept.Action | Effect.Effect<Intercept.Action, EAction, RAction>,
    options?: ResolveOptions<Target>
  ): Effect.Effect<void, PlayError, Exclude<TargetDecodeContext<Target> | RAction, Page.Page | Frame.Frame>>

  /**
   * Resolves either the oldest pending held request matching a
   * {@link Network.RequestDef} on this cursor's page or a specific
   * {@link Network.HeldRequest} handle (reusing its decoded body without
   * re-decoding) with a Schema-typed synthetic JSON response. `{ timeout }` is
   * only accepted for {@link Network.RequestDef} targets; a
   * {@link Network.HeldRequest} accepts response options only and fails fast if
   * settled.
   */
  fulfillJson<
    Target extends NetworkTarget,
    Fn extends (
      request: Network.MatchedRequest<TargetBody<Target>>
    ) => TargetResponse<Target> | Effect.Effect<TargetResponse<Target>, any, any>
  >(
    target: Target,
    data: Fn,
    options?: FulfillJsonOptions<Target>
  ): Effect.Effect<
    void,
    PlayError,
    Exclude<
      TargetDecodeContext<Target> | TargetEncodeContext<Target> | CallbackContext<ReturnType<Fn>>,
      Page.Page | Frame.Frame
    >
  >
  fulfillJson<Target extends NetworkTarget, A = TargetResponse<Target>>(
    target: Target,
    data: StaticPayload<TargetResponse<Target>, A>,
    options?: FulfillJsonOptions<Target>
  ): Effect.Effect<void, PlayError, Exclude<TargetEncodeContext<Target>, Page.Page | Frame.Frame>>

  /**
   * Asserts that no unresolved held network requests are currently pending on
   * this cursor's page (excluding `keepPending` entries unless
   * `includeKept: true`).
   */
  expectNone(options?: { readonly includeKept?: boolean | undefined } | undefined): Effect.Effect<void, PlayError>
}

/**
 * Dialog expectation controller exposed as {@link Play.dialogs}.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export interface PlayDialogs {
  /** Enqueues an expected JavaScript dialog to be answered when triggered by a subsequent step. */
  expect<RAction = never>(
    action: Dialog.DialogAction | Dialog.Handler<RAction>
  ): Effect.Effect<void, PlayError, Exclude<RAction, Page.Page | Frame.Frame>>
  expect<RAction = never, Ret = void>(
    options: {
      readonly match?: Dialogs.DialogMatcher | undefined
      readonly action: Dialog.DialogAction | Dialog.Handler<RAction>
      readonly check?: ((dialog: Dialog.Dialog) => Ret & Dialogs.CheckReturn<Types.NoInfer<Ret>>) | undefined
    }
  ): Effect.Effect<void, PlayError, Exclude<RAction | Dialogs.CheckContext<Ret>, Page.Page | Frame.Frame>>

  /** Runs `trigger` while expecting and answering a single JavaScript dialog. */
  during<A, E, R, RAction = never>(
    trigger: Effect.Effect<A, E, R>,
    action: Dialog.DialogAction | Dialog.Handler<RAction>
  ): Effect.Effect<A, PlayError, Exclude<R | RAction, Page.Page | Frame.Frame>>
  during<A, E, R, RAction = never, Ret = void>(
    trigger: Effect.Effect<A, E, R>,
    options: {
      readonly match?: Dialogs.DialogMatcher | undefined
      readonly action: Dialog.DialogAction | Dialog.Handler<RAction>
      readonly check?: ((dialog: Dialog.Dialog) => Ret & Dialogs.CheckReturn<Types.NoInfer<Ret>>) | undefined
    }
  ): Effect.Effect<A, PlayError, Exclude<R | RAction | Dialogs.CheckContext<Ret>, Page.Page | Frame.Frame>>

  /** Asserts that all queued `expect` dialog expectations have been triggered, consumed, and matched. */
  expectAllConsumed(): Effect.Effect<void, PlayError>
}

/**
 * Browser fake-clock controls exposed as {@link Play.clock}.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export interface PlayClock {
  /** Installs a scoped fake clock on the active page for the remainder of the play scope. */
  install(options?: BrowserClock.ClockOptions | undefined): Effect.Effect<void, PlayError>
  /** Advances virtual browser time by `duration`, firing due timers in chronological order. */
  adjust(duration: Duration.Input): Effect.Effect<void, PlayError>
  /** Jumps virtual browser time forward by `duration`, firing each due timer at most once. */
  fastForward(duration: Duration.Input): Effect.Effect<void, PlayError>
  /** Sets virtual browser time to `time`, firing due timers when moving forward. */
  setTime(time: BrowserClock.TimeInput): Effect.Effect<void, PlayError>
  /** Pauses the installed browser clock at its current time. */
  pause(): Effect.Effect<void, PlayError>
  /** Advances to `time` and pauses the installed browser clock. */
  pauseAt(time: BrowserClock.TimeInput): Effect.Effect<void, PlayError>
  /** Resumes real-time ticking on the installed browser clock. */
  resume(): Effect.Effect<void, PlayError>
  /** Sets wall-clock `Date` to `time` without firing timers. */
  setSystemTime(time: BrowserClock.TimeInput): Effect.Effect<void, PlayError>
  /** Freezes `Date` at `time` while keeping timers live. */
  setFixedTime(time: BrowserClock.TimeInput): Effect.Effect<void, PlayError>
  /** Reads the current virtual epoch timestamp in milliseconds. */
  currentTimeMillis(): Effect.Effect<number, PlayError>
  /** Reads the current {@link BrowserClock.ClockState}. */
  state(): Effect.Effect<BrowserClock.ClockState, PlayError>
  /** Returns whether a controllable fake clock is currently installed on the active page. */
  isInstalled(): Effect.Effect<boolean, PlayError>
}

/**
 * Web-first, auto-retrying locator matchers returned by `play.expect(locator)`
 * and `play.expect(locator).not`.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export interface LocatorExpectMatchers {
  toBeVisible(options?: Expect.ExpectOptions | undefined): Effect.Effect<void, PlayError>
  toBeHidden(options?: Expect.ExpectOptions | undefined): Effect.Effect<void, PlayError>
  toBeAttached(options?: Expect.ExpectOptions | undefined): Effect.Effect<void, PlayError>
  toBeDetached(options?: Expect.ExpectOptions | undefined): Effect.Effect<void, PlayError>
  toBeInViewport(
    options?: (Expect.ExpectOptions & { readonly ratio?: number | undefined }) | undefined
  ): Effect.Effect<void, PlayError>
  toBeEnabled(options?: Expect.ExpectOptions | undefined): Effect.Effect<void, PlayError>
  toBeDisabled(options?: Expect.ExpectOptions | undefined): Effect.Effect<void, PlayError>
  toBeChecked(options?: Expect.ExpectOptions | undefined): Effect.Effect<void, PlayError>
  toBeUnchecked(options?: Expect.ExpectOptions | undefined): Effect.Effect<void, PlayError>
  toBeFocused(options?: Expect.ExpectOptions | undefined): Effect.Effect<void, PlayError>
  toBeEditable(options?: Expect.ExpectOptions | undefined): Effect.Effect<void, PlayError>
  toHaveCount(
    expected: number | ((count: number) => boolean),
    options?: Expect.ExpectOptions | undefined
  ): Effect.Effect<void, PlayError>
  toHaveText(expected: string | RegExp, options?: Expect.ExpectOptions | undefined): Effect.Effect<void, PlayError>
  toContainText(expected: string | RegExp, options?: Expect.ExpectOptions | undefined): Effect.Effect<void, PlayError>
  toHaveTexts(
    expected: ReadonlyArray<string | RegExp>,
    options?: Expect.ExpectOptions | undefined
  ): Effect.Effect<void, PlayError>
  toHaveTextContent(
    expected: string | RegExp,
    options?: Expect.ExpectOptions | undefined
  ): Effect.Effect<void, PlayError>
  toHaveValue(expected: string | RegExp, options?: Expect.ExpectOptions | undefined): Effect.Effect<void, PlayError>
  toHaveAttribute(
    name: string,
    expected?: string | RegExp | boolean | null | undefined,
    options?: Expect.ExpectOptions | undefined
  ): Effect.Effect<void, PlayError>
  toHaveAttributes(
    attributes: { readonly [name: string]: string | RegExp | boolean | null },
    options?: Expect.ExpectOptions | undefined
  ): Effect.Effect<void, PlayError>
  toHaveClass(expected: string | RegExp, options?: Expect.ExpectOptions | undefined): Effect.Effect<void, PlayError>
  toHaveCss(
    property: string,
    expected: string | RegExp,
    options?: Expect.ExpectOptions | undefined
  ): Effect.Effect<void, PlayError>
}

/**
 * Fluent locator assertion builder returned by `play.expect(locator)`.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export interface LocatorExpect extends LocatorExpectMatchers {
  /** Negated locator matchers, polling until the inverted condition holds. */
  readonly not: LocatorExpectMatchers
}

/**
 * Assertion entry point exposed as {@link Play.expect}: call with a
 * {@link Locator.Locator} for fluent locator assertions, or use page and
 * combinator methods (`url`, `title`, `not`, `all`, `poll`, `noPageErrors`,
 * `noConsoleErrors`).
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export interface PlayExpect {
  (locator: Locator.Locator): LocatorExpect
  url(
    expected: string | RegExp | ((url: URL) => boolean),
    options?: Expect.ExpectOptions | undefined
  ): Effect.Effect<void, PlayError>
  title(expected: string | RegExp, options?: Expect.ExpectOptions | undefined): Effect.Effect<void, PlayError>
  readonly not: {
    url(
      expected: string | RegExp | ((url: URL) => boolean),
      options?: Expect.ExpectOptions | undefined
    ): Effect.Effect<void, PlayError>
    title(expected: string | RegExp, options?: Expect.ExpectOptions | undefined): Effect.Effect<void, PlayError>
  }
  all<const Assertions extends ReadonlyArray<Effect.Effect<any, any, any>>>(
    ...assertions: Assertions & { readonly [K in keyof Assertions]: VoidEffect<Types.NoInfer<Assertions[K]>> }
  ): Effect.Effect<void, PlayError, Exclude<Effect.Services<Assertions[number]>, Page.Page | Frame.Frame>>
  /**
   * Repeatedly executes `effect` and validates its result with `check` until
   * `check` succeeds or the timeout expires. Accepts synchronous
   * (`boolean | void`), `Effect`-returning (`Effect<boolean | void>`), and
   * conditional sync-or-`Effect` callbacks while eliminating ambient `Page`
   * and `Frame` requirements. Returning a `Promise` or thenable is rejected at
   * compile time and fails immediately at runtime.
   */
  poll<A, E, R, Ret>(
    effect: Effect.Effect<A, E, R>,
    check: (value: A) => Ret & Expect.PollCheckReturn<Types.NoInfer<Ret>>,
    options?: (Expect.ExpectOptions & { readonly label?: string | undefined }) | undefined
  ): Effect.Effect<void, PlayError, Exclude<R | Expect.PollCheckContext<Ret>, Page.Page | Frame.Frame>>
  noPageErrors(): Effect.Effect<void, PlayError>
  noConsoleErrors(): Effect.Effect<void, PlayError>
}

/**
 * Scoped browser test cursor returned by {@link make} and {@link open}.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export interface Play extends Pipeable.Pipeable {
  readonly [PlayTypeId]: typeof PlayTypeId
  /** The active {@link Page.Page} handle bound to this cursor. */
  readonly page: Page.Page
  /** The active {@link Frame.Frame} handle bound to this cursor. */
  readonly frame: Frame.Frame
  /** Snapshot of all recorded steps executed so far. */
  readonly transcript: ReadonlyArray<StepRecord>
  /** Snapshot of all uncaught JavaScript `pageError` events observed so far. */
  readonly pageErrors: ReadonlyArray<Page.PageErrorEvent>
  /** Snapshot of all `console.error` messages observed so far. */
  readonly consoleErrors: ReadonlyArray<Page.ConsoleMessage>
  /** Pausable network request gate and non-blocking recorder controller. */
  readonly network: PlayNetwork
  /** Non-deadlocking JavaScript dialog expectation controller. */
  readonly dialogs: PlayDialogs
  /** Deterministic browser fake-clock controls. */
  readonly clock: PlayClock
  /** Fluent locator, page, polled, and error assertions. */
  readonly expect: PlayExpect

  /**
   * Executes an arbitrary `kurogo` or custom `Effect` through the
   * cursor pipeline (providing `page` and `frame`, active timeout, transcript
   * recording, `failOnPageError` racing, dialog mismatch checks, and call-site
   * stack pinning).
   */
  run<A, E, R>(
    effect: Effect.Effect<A, E, R>,
    label?: string | undefined
  ): Effect.Effect<A, PlayError, Exclude<R, Page.Page | Frame.Frame>>

  /**
   * Registers a diagnostic hook invoked when the enclosing play scope fails or
   * an end-of-scope check fails (after held network requests are released; see
   * {@link FailureContext} for pre-release snapshots of `pendingRequests`,
   * `pageErrors`, and `consoleErrors`).
   */
  onFailure<R = never>(
    handler: (context: FailureContext) => Effect.Effect<void, unknown, R>
  ): Effect.Effect<void, never, Exclude<R, Page.Page | Frame.Frame>>

  /** Applies page preconditions in strict pre-navigation order and optionally navigates or loads HTML. */
  given(options?: PlayOptions<never, never, never> | undefined): Effect.Effect<void, PlayError>
  given<RRoutes = never, RDialogs = never, RFailure = never>(
    options?: PlayOptions<RRoutes, RDialogs, RFailure> | undefined
  ): Effect.Effect<void, PlayError, Exclude<RRoutes | RDialogs | RFailure, Page.Page | Frame.Frame>>

  /** Navigates the active page to `url`. */
  goto(
    url: string,
    options?: {
      readonly waitUntil?: Frame.WaitUntil | undefined
      readonly referer?: string | undefined
      readonly timeout?: Duration.Input | undefined
    } | undefined
  ): Effect.Effect<void, PlayError>

  /** Loads raw HTML into the active page via `Page.setContent`. */
  setContent(
    html: string,
    options?: {
      readonly waitUntil?: Frame.WaitUntil | undefined
      readonly timeout?: Duration.Input | undefined
    } | undefined
  ): Effect.Effect<void, PlayError>

  /** Reloads the active page. */
  reload(
    options?: {
      readonly ignoreCache?: boolean | undefined
      readonly waitUntil?: Frame.WaitUntil | undefined
      readonly timeout?: Duration.Input | undefined
    } | undefined
  ): Effect.Effect<void, PlayError>

  /** Navigates back in browser history on the active page. */
  goBack(
    options?: {
      readonly waitUntil?: Frame.WaitUntil | undefined
      readonly timeout?: Duration.Input | undefined
    } | undefined
  ): Effect.Effect<void, PlayError>

  /** Navigates forward in browser history on the active page. */
  goForward(
    options?: {
      readonly waitUntil?: Frame.WaitUntil | undefined
      readonly timeout?: Duration.Input | undefined
    } | undefined
  ): Effect.Effect<void, PlayError>

  /**
   * Clicks the strict element matching `target`. Passing a `string` is
   * shorthand for `Locator.text(target)`.
   */
  click(
    target: string | Locator.Locator,
    options?: {
      readonly button?: Locator.MouseButton | undefined
      readonly clickCount?: number | undefined
      readonly delay?: Duration.Input | undefined
      readonly modifiers?: ReadonlyArray<Locator.Modifier> | undefined
      readonly position?: Locator.Point | undefined
      readonly force?: boolean | undefined
    } | undefined
  ): Effect.Effect<void, PlayError>

  /** Double-clicks the strict element matched by `locator`. */
  dblclick(
    locator: Locator.Locator,
    options?: {
      readonly button?: Locator.MouseButton | undefined
      readonly delay?: Duration.Input | undefined
      readonly modifiers?: ReadonlyArray<Locator.Modifier> | undefined
      readonly position?: Locator.Point | undefined
      readonly force?: boolean | undefined
    } | undefined
  ): Effect.Effect<void, PlayError>

  /** Hovers the pointer over the strict element matched by `locator`. */
  hover(
    locator: Locator.Locator,
    options?: {
      readonly modifiers?: ReadonlyArray<Locator.Modifier> | undefined
      readonly position?: Locator.Point | undefined
      readonly force?: boolean | undefined
    } | undefined
  ): Effect.Effect<void, PlayError>

  /** Focuses the strict element matched by `locator`. */
  focus(locator: Locator.Locator): Effect.Effect<void, PlayError>

  /** Blurs the strict element matched by `locator`. */
  blur(locator: Locator.Locator): Effect.Effect<void, PlayError>

  /** Fills the strict editable element matched by `locator` with `value`. */
  fill(
    locator: Locator.Locator,
    value: string | Redacted.Redacted<string>,
    options?: { readonly force?: boolean | undefined } | undefined
  ): Effect.Effect<void, PlayError>

  /** Clears the strict editable element matched by `locator`. */
  clear(
    locator: Locator.Locator,
    options?: { readonly force?: boolean | undefined } | undefined
  ): Effect.Effect<void, PlayError>

  /** Focuses the strict element matched by `locator` and presses `key`. */
  press(
    locator: Locator.Locator,
    key: string,
    options?: { readonly delay?: Duration.Input | undefined } | undefined
  ): Effect.Effect<void, PlayError>

  /** Focuses the strict element matched by `locator` and types `text` sequentially. */
  pressSequentially(
    locator: Locator.Locator,
    text: string | Redacted.Redacted<string>,
    options?: { readonly delay?: Duration.Input | undefined } | undefined
  ): Effect.Effect<void, PlayError>

  /** Ensures the checkbox or radio matched by `locator` is checked. */
  check(
    locator: Locator.Locator,
    options?: { readonly force?: boolean | undefined } | undefined
  ): Effect.Effect<void, PlayError>

  /** Ensures the checkbox matched by `locator` is unchecked. */
  uncheck(
    locator: Locator.Locator,
    options?: { readonly force?: boolean | undefined } | undefined
  ): Effect.Effect<void, PlayError>

  /** Selects one or more options on the `<select>` matched by `locator`. */
  selectOption(
    locator: Locator.Locator,
    values: Locator.SelectOption | ReadonlyArray<Locator.SelectOption>
  ): Effect.Effect<ReadonlyArray<string>, PlayError>

  /** Sets the selected files on a file `<input>` matched by `locator`. */
  setInputFiles(
    locator: Locator.Locator,
    files: Locator.FileInput
  ): Effect.Effect<void, PlayError>

  /** Scrolls the strict element matched by `locator` into view if needed. */
  scrollIntoViewIfNeeded(locator: Locator.Locator): Effect.Effect<void, PlayError>

  /** Runs `f` with a child cursor scoped inside the `<iframe>` (or nested iframe chain) matched by `iframe`. */
  withinFrame<A, E, R>(
    iframe: Locator.Locator | readonly [Locator.Locator, ...ReadonlyArray<Locator.Locator>],
    f: (frame: Play) => Effect.Effect<A, E, R>
  ): Effect.Effect<A, E | PlayError, Exclude<R, Page.Page | Frame.Frame>>

  /** Triggers a popup, runs `f` with a child cursor bound to the popup page, and closes the popup on exit. */
  inPopup<A, E, R, RTrigger = never>(
    trigger: Effect.Effect<any, any, RTrigger>,
    f: (popup: Play) => Effect.Effect<A, E, R>
  ): Effect.Effect<A, E | PlayError, Exclude<RTrigger | R, Page.Page | Frame.Frame>>

  /** Runs `f` with a {@link TabbedPlay} cursor providing named tab management via `inTab`. */
  withTabs<A, E, R>(
    f: (tabs: TabbedPlay) => Effect.Effect<A, E, R>
  ): Effect.Effect<A, E | PlayError, Exclude<R, Page.Page | Frame.Frame | Page.Tabs>>

  /** Runs `f` with a scoped browser fake clock installed, restoring native timers on exit. */
  withClock<A, E, R>(
    f: (clocked: Play) => Effect.Effect<A, E, R>
  ): Effect.Effect<A, E | PlayError, Exclude<R, Page.Page | Frame.Frame>>
  withClock<A, E, R>(
    options: BrowserClock.TimeInput | BrowserClock.ClockOptions | undefined,
    f: (clocked: Play) => Effect.Effect<A, E, R>
  ): Effect.Effect<A, E | PlayError, Exclude<R, Page.Page | Frame.Frame>>

  /** Runs `f` with an overridden default timeout for all steps on the child cursor. */
  withTimeout<A, E, R>(
    duration: Duration.Input,
    f: (timed: Play) => Effect.Effect<A, E, R>
  ): Effect.Effect<A, E | PlayError, Exclude<R, Page.Page | Frame.Frame>>

  /** Runs `f` with a child cursor bound to the named persona session from `sessions`. */
  asPersona<K extends string, A, E, R>(
    sessions: Browser.Sessions<K>,
    name: K,
    f: (persona: Play) => Effect.Effect<A, E, R>
  ): Effect.Effect<A, E | PlayError, Exclude<R, BrowserContext.BrowserContext | Page.Page | Frame.Frame>>
}

/**
 * A {@link Play} cursor inside {@link Play.withTabs}, adding {@link inTab} to
 * switch between named tabs sharing the same browser context.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export interface TabbedPlay extends Play {
  /** Runs `f` with a child cursor bound to the named tab `name`. */
  inTab<A, E, R>(
    name: string,
    f: (tab: Play) => Effect.Effect<A, E, R>
  ): Effect.Effect<A, E | PlayError, Exclude<R, Page.Page | Frame.Frame>>
}

const errorFactory: InternalPlay.PlayErrorFactory = {
  playTypeId: PlayTypeId,
  make: (fields) => new PlayError(fields),
  is: isPlayError
}

/**
 * Creates a scoped {@link Play} cursor attached to the ambient
 * {@link Page.Page} (and ambient {@link Frame.Frame}, defaulting to the page's
 * main frame).
 *
 * **Details**
 *
 * When `options` is provided, preconditions apply in strict safe order before
 * navigating (`url`) or loading HTML (`html`). When the enclosing `Scope`
 * closes with a success, the end-of-scope check fails as a defect pinned to
 * this call site if any held network request is still unresolved (unless marked
 * with `play.network.keepPending`), any `play.dialogs.expect` expectation was
 * not consumed, or a fatal page/console error occurred. Held requests are
 * always aborted cleanly during scope teardown.
 *
 * **Example** (Attaching a Play cursor to an existing ambient Page)
 *
 * ```ts
 * import { Effect } from "effect"
 * import { Locator, Page } from "kurogo"
 * import { Play } from "kurogo/testing"
 *
 * const program = Effect.scoped(
 *   Effect.gen(function*() {
 *     const play = yield* Play.make({
 *       html: "<button>Save</button><output></output>",
 *       failOnPageError: true
 *     })
 *     yield* play.click(Locator.role("button", { name: "Save" }))
 *     yield* play.expect(Locator.role("button")).toBeEnabled()
 *   })
 * ).pipe(Page.withIsolated())
 * ```
 *
 * @see {@link open} to acquire an isolated page from {@link BrowserPool.BrowserPool}
 * @see {@link Play} for the cursor methods
 *
 * @stability experimental
 * @category constructors
 * @since 0.1.0
 */
export const make: {
  (options?: PlayOptions<never, never, never> | undefined): Effect.Effect<Play, PlayError, Page.Page | Scope.Scope>
  <RRoutes = never, RDialogs = never, RFailure = never>(
    options?: PlayOptions<RRoutes, RDialogs, RFailure> | undefined
  ): Effect.Effect<
    Play,
    PlayError,
    Page.Page | Scope.Scope | Exclude<RRoutes | RDialogs | RFailure, Page.Page | Frame.Frame>
  >
} = ((options?: PlayOptions<any, any, any> | undefined) => InternalPlay.makePlay(make, errorFactory, options)) as any

/**
 * Acquires a fresh isolated page from {@link BrowserPool.BrowserPool} in the
 * current `Scope` and returns a {@link Play} cursor attached to it.
 *
 * **When to use**
 *
 * Use when writing `@effect/vitest` `layer(poolLayer, { excludeTestServices: true })`
 * suites so each `it.effect` test gets an isolated browser context, scoped
 * end-of-test checks, and automatic teardown without wrapping every test in
 * `BrowserPool.withPage(...)`.
 *
 * **Details**
 *
 * Accepts all {@link PlayOptions} plus `context` (`BrowserContext.ContextOptions`)
 * forwarded when acquiring the isolated page from the pool. End-of-scope checks
 * and `onFailure` hooks run before routes unregister and before the page is
 * closed and returned to the pool.
 *
 * @see {@link make} to attach a play cursor to an existing ambient {@link Page.Page}
 * @see {@link Play} for the cursor methods
 *
 * @stability experimental
 * @category constructors
 * @since 0.1.0
 */
export const open: {
  (
    options?:
      | (PlayOptions<never, never, never> & { readonly context?: BrowserContext.ContextOptions | undefined })
      | undefined
  ): Effect.Effect<Play, PlayError, BrowserPool.BrowserPool | Scope.Scope>
  <RRoutes = never, RDialogs = never, RFailure = never>(
    options?:
      | (PlayOptions<RRoutes, RDialogs, RFailure> & { readonly context?: BrowserContext.ContextOptions | undefined })
      | undefined
  ): Effect.Effect<
    Play,
    PlayError,
    BrowserPool.BrowserPool | Scope.Scope | Exclude<RRoutes | RDialogs | RFailure, Page.Page | Frame.Frame>
  >
} = ((options?: any) => InternalPlay.openPlay(open, errorFactory, options)) as any
