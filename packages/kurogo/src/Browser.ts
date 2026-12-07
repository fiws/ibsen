/**
 * High-level, backend-agnostic browser service, configuration layer
 * transformers, timeout controls, and multi-persona session management.
 *
 * `Browser` defines the protocol-independent browser controller service so the
 * same automation code works across Chromium, Firefox, remote endpoints, or
 * in-memory test transports.
 *
 * @stability experimental
 * @since 0.1.0
 */
import type * as Context from "effect/Context"
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Function from "effect/Function"
import * as Inspectable from "effect/Inspectable"
import * as Layer from "effect/Layer"
import * as LayerMap from "effect/LayerMap"
import * as Predicate from "effect/Predicate"
import type * as Scope from "effect/Scope"
import * as BrowserContext from "./BrowserContext.ts"
import type * as BrowserError from "./BrowserError.ts"
import type * as Frame from "./Frame.ts"
import * as InternalDrivers from "./internal/drivers.ts"
import * as InternalErrors from "./internal/errors.ts"
import * as InternalServices from "./internal/services.ts"
import * as Page from "./Page.ts"

/**
 * Runtime type identifier for {@link Browser} instances.
 *
 * @stability experimental
 * @category type IDs
 * @since 0.1.0
 */
export const TypeId = InternalServices.BrowserTypeId

/**
 * Optional ambient timeout applied to auto-waiting browser operations
 * (`waitFor`, `click`, `goto`, `expectEvent`, `withPopup`, etc.).
 *
 * **Details**
 *
 * Defaults to `undefined` so operations inherit any browser-level
 * `defaultTimeout`, or wait until completion or interruption when none is
 * configured. Providing `Duration.infinity` (for example via
 * {@link withDefaultTimeout} with `"Infinity"`) disables any browser-level
 * `defaultTimeout` for the wrapped effect.
 *
 * @see {@link withDefaultTimeout}
 *
 * @stability experimental
 * @category references
 * @since 0.1.0
 */
export const DefaultTimeout: Context.Reference<Duration.Duration | undefined> = InternalErrors.DefaultTimeout

/**
 * Overrides the ambient {@link DefaultTimeout} for auto-waiting browser
 * operations within `effect`.
 *
 * **Details**
 *
 * Accepts any `Duration.Input` (such as `"5 seconds"` or `Duration.millis(500)`).
 * Pass `"Infinity"` or `Duration.infinity` to disable a browser-level
 * `defaultTimeout` for the wrapped effect.
 *
 * **Example** (Applying a default timeout to a navigation workflow)
 *
 * ```ts
 * import { Effect } from "effect"
 * import { Browser, Locator, Page } from "kurogo"
 *
 * const program = Effect.gen(function*() {
 *   yield* Page.goto("https://example.com")
 *   yield* Locator.click(Locator.role("link", { name: "More information" }))
 * }).pipe(Browser.withDefaultTimeout("10 seconds"))
 * ```
 *
 * @see {@link DefaultTimeout}
 *
 * @stability experimental
 * @category combinators
 * @since 0.1.0
 */
export const withDefaultTimeout: {
  (duration: Duration.Input): <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>
  <A, E, R>(effect: Effect.Effect<A, E, R>, duration: Duration.Input): Effect.Effect<A, E, R>
} = Function.dual(
  2,
  <A, E, R>(effect: Effect.Effect<A, E, R>, duration: Duration.Input): Effect.Effect<A, E, R> =>
    Effect.provideService(effect, DefaultTimeout, Duration.fromInputUnsafe(duration))
)

/**
 * Browser version metadata reported by the active browser backend.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export interface BrowserVersion {
  readonly product: string
  readonly protocolVersion?: string | undefined
  readonly revision?: string | undefined
  readonly userAgent?: string | undefined
  readonly jsVersion?: string | undefined
}

/**
 * Opaque handle for a high-level browser controller managing contexts and
 * pages.
 *
 * **Details**
 *
 * Interact with browsers through module-level accessors in `Browser`,
 * `BrowserContext`, and `Page`. Capture the ambient handle with
 * `yield* Browser.Browser` and re-provide it later with {@link withBrowser}.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export interface Browser extends Inspectable.Inspectable {
  readonly [TypeId]: typeof TypeId
}

/**
 * Service tag for the active {@link Browser}.
 *
 * @stability experimental
 * @category services
 * @since 0.1.0
 */
export const Browser: Context.Service<Browser, Browser> = InternalServices.Browser

/**
 * Returns whether a value is a {@link Browser}.
 *
 * @stability experimental
 * @category guards
 * @since 0.1.0
 */
export const isBrowser = (u: unknown): u is Browser => Predicate.hasProperty(u, TypeId)

/**
 * Provides a {@link Browser} handle to an effect requiring the {@link Browser}
 * service.
 *
 * @stability experimental
 * @category combinators
 * @since 0.1.0
 */
export const withBrowser: {
  (browser: Browser): <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, Exclude<R, Browser>>
  <A, E, R>(effect: Effect.Effect<A, E, R>, browser: Browser): Effect.Effect<A, E, Exclude<R, Browser>>
} = Function.dual(
  2,
  <A, E, R>(effect: Effect.Effect<A, E, R>, browser: Browser): Effect.Effect<A, E, Exclude<R, Browser>> =>
    Effect.provideService(effect, Browser, browser)
)

/**
 * Retrieves version metadata from the {@link Browser} service in context.
 *
 * @stability experimental
 * @category accessors
 * @since 0.1.0
 */
export const version: Effect.Effect<BrowserVersion, BrowserError.BrowserError, Browser> = Effect.flatMap(
  Browser,
  (browser) => InternalDrivers.getBrowserDriver(browser).version
)

/**
 * Lists immutable {@link BrowserContext.ContextInfo} snapshots for all active
 * contexts on the {@link Browser} service in context.
 *
 * @stability experimental
 * @category accessors
 * @since 0.1.0
 */
export const contexts: Effect.Effect<
  ReadonlyArray<BrowserContext.ContextInfo>,
  BrowserError.BrowserError,
  Browser
> = Effect.flatMap(Browser, (browser) => InternalDrivers.getBrowserDriver(browser).contextInfos)

/**
 * Transforms a `Layer` providing {@link Browser} so every newly created
 * incognito context inherits `defaults` as its default
 * {@link BrowserContext.ContextOptions} (with per-call options taking
 * precedence).
 *
 * **Example** (Setting a default baseUrl and viewport on a browser layer)
 *
 * ```ts
 * import { NodeServices } from "@effect/platform-node"
 * import { Layer } from "effect"
 * import { Browser, Chromium } from "kurogo"
 *
 * const AppBrowser = Chromium.layerLaunch().pipe(
 *   Browser.withDefaultContext({
 *     baseUrl: "http://localhost:3000",
 *     viewport: { width: 1280, height: 800 },
 *     colorScheme: "dark"
 *   }),
 *   Layer.provide(NodeServices.layer)
 * )
 * ```
 *
 * @see {@link withContextSetup} for running scoped setup on every created context
 * @see {@link withPageSetup} for running scoped setup on every opened page
 *
 * @stability experimental
 * @category combinators
 * @since 0.1.0
 */
export const withDefaultContext: {
  (
    defaults: BrowserContext.ContextOptions
  ): <ROut, E, RIn>(
    layer: Layer.Layer<ROut, E, RIn>
  ) => Layer.Layer<ROut | Browser, E, RIn | Exclude<Browser, ROut>>
  <ROut, E, RIn>(
    layer: Layer.Layer<ROut, E, RIn>,
    defaults: BrowserContext.ContextOptions
  ): Layer.Layer<ROut | Browser, E, RIn | Exclude<Browser, ROut>>
} = Function.dual(
  2,
  <ROut, E, RIn>(
    layer: Layer.Layer<ROut, E, RIn>,
    defaults: BrowserContext.ContextOptions
  ): Layer.Layer<ROut | Browser, E, RIn | Exclude<Browser, ROut>> =>
    Layer.effect(
      Browser,
      Effect.map(Browser, (browser) => InternalDrivers.getBrowserDriver(browser).withDefaultContext(defaults))
    ).pipe(Layer.provideMerge(layer))
)

/**
 * Transforms a `Layer` providing {@link Browser} so every newly created
 * incognito context runs the scoped `setup` layer or effect before pages are
 * opened in it.
 *
 * @see {@link withDefaultContext} for configuring default context options
 * @see {@link withPageSetup} for running scoped setup on every opened page
 *
 * @stability experimental
 * @category combinators
 * @since 0.1.0
 */
export const withContextSetup: {
  <RSetup>(
    setup:
      | Layer.Layer<never, BrowserError.BrowserError, RSetup>
      | Effect.Effect<any, BrowserError.BrowserError, RSetup>
  ): <ROut, E, RIn>(
    layer: Layer.Layer<ROut, E, RIn>
  ) => Layer.Layer<
    ROut | Browser,
    E,
    RIn | Exclude<Browser, ROut> | Exclude<RSetup, Scope.Scope | BrowserContext.BrowserContext | ROut>
  >
  <ROut, E, RIn, RSetup>(
    layer: Layer.Layer<ROut, E, RIn>,
    setup:
      | Layer.Layer<never, BrowserError.BrowserError, RSetup>
      | Effect.Effect<any, BrowserError.BrowserError, RSetup>
  ): Layer.Layer<
    ROut | Browser,
    E,
    RIn | Exclude<Browser, ROut> | Exclude<RSetup, Scope.Scope | BrowserContext.BrowserContext | ROut>
  >
} = Function.dual(
  2,
  <ROut, E, RIn, RSetup>(
    layer: Layer.Layer<ROut, E, RIn>,
    setup:
      | Layer.Layer<never, BrowserError.BrowserError, RSetup>
      | Effect.Effect<any, BrowserError.BrowserError, RSetup>
  ): Layer.Layer<
    ROut | Browser,
    E,
    RIn | Exclude<Browser, ROut> | Exclude<RSetup, Scope.Scope | BrowserContext.BrowserContext | ROut>
  > =>
    InternalDrivers.transformLayerWithSetup(
      Browser,
      layer,
      setup,
      (browser, bound: InternalDrivers.ContextSetupEffect) =>
        InternalDrivers.getBrowserDriver(browser).withContextSetup(bound)
    )
)

/**
 * Transforms a `Layer` providing {@link Browser} so every newly opened page
 * runs the scoped `setup` layer or effect (with `Page | Frame` provided) before
 * being handed to callers.
 *
 * **Example** (Blocking third-party images and auto-accepting dialogs on every page)
 *
 * ```ts
 * import { NodeServices } from "@effect/platform-node"
 * import { Layer } from "effect"
 * import { Browser, Chromium, Dialog, Intercept } from "kurogo"
 *
 * const pageSetup = Layer.mergeAll(
 *   Intercept.layer(Intercept.block({ resourceType: "image" })),
 *   Dialog.layerAutoAccept()
 * )
 *
 * const AppBrowser = Chromium.layerLaunch().pipe(
 *   Browser.withPageSetup(pageSetup),
 *   Layer.provide(NodeServices.layer)
 * )
 * ```
 *
 * @see {@link withDefaultContext} for configuring default context options
 * @see {@link withContextSetup} for running scoped setup on every created context
 *
 * @stability experimental
 * @category combinators
 * @since 0.1.0
 */
export const withPageSetup: {
  <RSetup>(
    setup:
      | Layer.Layer<never, BrowserError.BrowserError, RSetup>
      | Effect.Effect<any, BrowserError.BrowserError, RSetup>
  ): <ROut, E, RIn>(
    layer: Layer.Layer<ROut, E, RIn>
  ) => Layer.Layer<
    ROut | Browser,
    E,
    RIn | Exclude<Browser, ROut> | Exclude<RSetup, Scope.Scope | Page.Page | Frame.Frame | ROut>
  >
  <ROut, E, RIn, RSetup>(
    layer: Layer.Layer<ROut, E, RIn>,
    setup:
      | Layer.Layer<never, BrowserError.BrowserError, RSetup>
      | Effect.Effect<any, BrowserError.BrowserError, RSetup>
  ): Layer.Layer<
    ROut | Browser,
    E,
    RIn | Exclude<Browser, ROut> | Exclude<RSetup, Scope.Scope | Page.Page | Frame.Frame | ROut>
  >
} = Function.dual(
  2,
  <ROut, E, RIn, RSetup>(
    layer: Layer.Layer<ROut, E, RIn>,
    setup:
      | Layer.Layer<never, BrowserError.BrowserError, RSetup>
      | Effect.Effect<any, BrowserError.BrowserError, RSetup>
  ): Layer.Layer<
    ROut | Browser,
    E,
    RIn | Exclude<Browser, ROut> | Exclude<RSetup, Scope.Scope | Page.Page | Frame.Frame | ROut>
  > =>
    InternalDrivers.transformLayerWithSetup(
      Browser,
      layer,
      setup,
      (browser, bound: InternalDrivers.PageSetupEffect) =>
        InternalDrivers.getBrowserDriver(browser).withPageSetup(bound)
    )
)

/**
 * Runtime type identifier for {@link Sessions} registries.
 *
 * @stability experimental
 * @category type IDs
 * @since 0.1.0
 */
export const SessionsTypeId = "~kurogo/Browser/Sessions" as const

const SessionsProto: object = {
  ...Inspectable.BaseProto,
  toJSON(): unknown {
    return { _id: "kurogo/Browser/Sessions" }
  }
}

/**
 * Keyed registry of isolated multi-persona browser sessions backed by
 * `LayerMap` with `idleTimeToLive: Duration.infinity`.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export interface Sessions<K extends string = string> extends Inspectable.Inspectable {
  readonly [SessionsTypeId]: typeof SessionsTypeId
  /** Layer providing the isolated {@link BrowserContext.BrowserContext} for `name`. */
  readonly context: (name: K) => Layer.Layer<BrowserContext.BrowserContext, BrowserError.BrowserError>
  /** Layer providing the isolated {@link BrowserContext.BrowserContext}, primary {@link Page.Page}, and {@link Frame.Frame} for `name`. */
  readonly page: (
    name: K
  ) => Layer.Layer<BrowserContext.BrowserContext | Page.Page | Frame.Frame, BrowserError.BrowserError>
  /** Runs `effect` with the isolated {@link BrowserContext.BrowserContext} for `name`. */
  readonly withContext: {
    (name: K): <A, E, R>(
      effect: Effect.Effect<A, E, R>
    ) => Effect.Effect<A, E | BrowserError.BrowserError, Exclude<R, BrowserContext.BrowserContext>>
    <A, E, R>(
      effect: Effect.Effect<A, E, R>,
      name: K
    ): Effect.Effect<A, E | BrowserError.BrowserError, Exclude<R, BrowserContext.BrowserContext>>
  }
  /** Runs `effect` with the isolated {@link BrowserContext.BrowserContext}, primary {@link Page.Page}, and {@link Frame.Frame} for `name`. */
  readonly withPage: {
    (name: K): <A, E, R>(
      effect: Effect.Effect<A, E, R>
    ) => Effect.Effect<
      A,
      E | BrowserError.BrowserError,
      Exclude<R, BrowserContext.BrowserContext | Page.Page | Frame.Frame>
    >
    <A, E, R>(
      effect: Effect.Effect<A, E, R>,
      name: K
    ): Effect.Effect<
      A,
      E | BrowserError.BrowserError,
      Exclude<R, BrowserContext.BrowserContext | Page.Page | Frame.Frame>
    >
  }
  /** Disposes the cached context and page for `name` so the next access creates a fresh session. */
  readonly invalidate: (name: K) => Effect.Effect<void>
}

/**
 * Returns whether a value is a {@link Sessions} registry.
 *
 * @stability experimental
 * @category guards
 * @since 0.1.0
 */
export const isSessions = (u: unknown): u is Sessions<any> => Predicate.hasProperty(u, SessionsTypeId)

/**
 * Creates a scoped {@link Sessions} registry of isolated incognito personas
 * backed by `LayerMap` (`idleTimeToLive: Duration.infinity`) using the ambient
 * {@link Browser}.
 *
 * **When to use**
 *
 * Use when running multi-user or multi-persona workflows (such as `"admin"` and
 * `"guest"`) that need separate cookies, storage, and active pages kept alive
 * across interleaved steps and closed automatically when the scope closes.
 *
 * **Example** (Interleaving two isolated user personas in one test)
 *
 * ```ts
 * import { Effect } from "effect"
 * import { Browser, Locator, Page } from "kurogo"
 *
 * const program = Effect.scoped(
 *   Effect.gen(function*() {
 *     const sessions = yield* Browser.makeSessions({
 *       admin: { baseUrl: "http://localhost:3000" },
 *       viewer: { baseUrl: "http://localhost:3000" }
 *     })
 *
 *     yield* Page.goto("/publish").pipe(
 *       Effect.andThen(Locator.click(Locator.role("button", { name: "Publish" }))),
 *       sessions.withPage("admin")
 *     )
 *
 *     yield* Page.goto("/feed").pipe(
 *       Effect.andThen(Locator.waitFor(Locator.text("Published"))),
 *       sessions.withPage("viewer")
 *     )
 *   })
 * )
 * ```
 *
 * @stability experimental
 * @category constructors
 * @since 0.1.0
 */
export const makeSessions: {
  <K extends string = string>(
    lookup?: ((name: K) => BrowserContext.ContextOptions | undefined) | undefined
  ): Effect.Effect<Sessions<K>, never, Browser | Scope.Scope>
  <const Configs extends Readonly<Record<string, BrowserContext.ContextOptions>>>(
    configs: Configs
  ): Effect.Effect<Sessions<Extract<keyof Configs, string>>, never, Browser | Scope.Scope>
} = ((
  lookupOrConfigs?:
    | ((name: string) => BrowserContext.ContextOptions | undefined)
    | Readonly<Record<string, BrowserContext.ContextOptions>>
    | undefined
) =>
  Effect.gen(function*() {
    const resolveOptions = (name: string): BrowserContext.ContextOptions | undefined => {
      if (lookupOrConfigs === undefined) return undefined
      if (typeof lookupOrConfigs === "function") return lookupOrConfigs(name)
      return Object.hasOwn(lookupOrConfigs, name) ? lookupOrConfigs[name] : undefined
    }

    const contextMap = yield* LayerMap.make(
      (name: string) => Layer.fresh(BrowserContext.layer(resolveOptions(name))),
      { idleTimeToLive: Duration.infinity }
    )

    const pageMap = yield* LayerMap.make(
      (name: string) => Layer.fresh(Page.layer).pipe(Layer.provideMerge(contextMap.get(name))),
      { idleTimeToLive: Duration.infinity }
    )

    const withContext: Sessions["withContext"] = Function.dual(
      2,
      <A, E, R>(
        effect: Effect.Effect<A, E, R>,
        name: string
      ): Effect.Effect<A, E | BrowserError.BrowserError, Exclude<R, BrowserContext.BrowserContext>> =>
        Effect.provide(effect, contextMap.get(name))
    )

    const withPage: Sessions["withPage"] = Function.dual(
      2,
      <A, E, R>(
        effect: Effect.Effect<A, E, R>,
        name: string
      ): Effect.Effect<
        A,
        E | BrowserError.BrowserError,
        Exclude<R, BrowserContext.BrowserContext | Page.Page | Frame.Frame>
      > => Effect.provide(effect, pageMap.get(name))
    )

    return Object.assign(Object.create(SessionsProto), {
      [SessionsTypeId]: SessionsTypeId,
      context: (name: string) => contextMap.get(name),
      page: (name: string) => pageMap.get(name),
      withContext,
      withPage,
      invalidate: (name: string) => pageMap.invalidate(name).pipe(Effect.andThen(contextMap.invalidate(name)))
    })
  })) as any
