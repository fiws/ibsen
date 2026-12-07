/**
 * Managed pool of {@link Browser.Browser} instances providing isolated scoped
 * pages and contexts with bounded concurrency.
 *
 * `BrowserPool` sits above {@link Browser.Browser} so callers can acquire an
 * isolated {@link Page.Page} and {@link Frame.Frame} via {@link withPage} or
 * {@link layerPage}, or an isolated {@link BrowserContext.BrowserContext} via
 * {@link withContext} or {@link layerContext}, while browser processes,
 * incognito contexts, setup hooks, and tab concurrency are managed
 * automatically.
 *
 * @stability experimental
 * @since 0.1.0
 */
import type * as Context from "effect/Context"
import type * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Function from "effect/Function"
import type * as Inspectable from "effect/Inspectable"
import * as Layer from "effect/Layer"
import type * as Pool from "effect/Pool"
import * as Predicate from "effect/Predicate"
import type * as Scope from "effect/Scope"
import type * as Browser from "./Browser.ts"
import type * as BrowserContext from "./BrowserContext.ts"
import type * as BrowserError from "./BrowserError.ts"
import type * as Frame from "./Frame.ts"
import * as InternalDrivers from "./internal/drivers.ts"
import * as InternalPool from "./internal/pool.ts"
import * as InternalServices from "./internal/services.ts"
import type * as Page from "./Page.ts"

/**
 * Runtime type identifier for {@link BrowserPool} instances.
 *
 * @stability experimental
 * @category type IDs
 * @since 0.1.0
 */
export const TypeId = InternalServices.BrowserPoolTypeId

/**
 * Sizing, lifetime, and default context configuration shared by {@link make},
 * {@link layer}, `Chromium.layerPool`, `Firefox.layerPool`, and
 * `TinyBrowser.layerPool`.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export interface PoolOptions {
  /** Minimum number of browser instances kept warm in the pool. Defaults to `1`. */
  readonly min?: number | undefined
  /** Maximum number of browser instances managed by the pool. Defaults to `Math.max(min, 1)`. */
  readonly max?: number | undefined
  /** Maximum number of concurrent page or context checkouts per browser instance. Defaults to `16`. */
  readonly maxPagesPerBrowser?: number | undefined
  /** Duration before excess idle browser instances above `min` are closed, or before browsers are recycled when `timeToLiveStrategy` is `"creation"`. Defaults to `"60 seconds"` when `min < max`. */
  readonly timeToLive?: Duration.Input | undefined
  /** Strategy used for `timeToLive`: `"usage"` expires idle excess browsers; `"creation"` retires browsers by age. Defaults to `"usage"`. */
  readonly timeToLiveStrategy?: "creation" | "usage" | undefined
  /** Pool utilization threshold (`0.1` to `1`) at which new browser instances are acquired. Defaults to `1`. */
  readonly targetUtilization?: number | undefined
  /** Default incognito context options applied to every checkout and shallow-merged with per-call overrides. */
  readonly defaultContext?: BrowserContext.ContextOptions | undefined
}

/**
 * Opaque handle for a managed pool of browsers providing scoped isolated pages
 * and contexts.
 *
 * **Details**
 *
 * Interact with pools through module-level accessors and combinators in
 * `BrowserPool` rather than calling methods on the handle.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export interface BrowserPool extends Inspectable.Inspectable {
  readonly [TypeId]: typeof TypeId
}

/**
 * Service tag for the active {@link BrowserPool}.
 *
 * @stability experimental
 * @category services
 * @since 0.1.0
 */
export const BrowserPool: Context.Service<BrowserPool, BrowserPool> = InternalServices.BrowserPool

/**
 * Returns whether a value is a {@link BrowserPool}.
 *
 * @stability experimental
 * @category guards
 * @since 0.1.0
 */
export const isBrowserPool = (u: unknown): u is BrowserPool => Predicate.hasProperty(u, TypeId)

/**
 * Creates a scoped {@link BrowserPool} backed by the given browser acquisition
 * effect.
 *
 * **Details**
 *
 * Defaults to `min: 1`, `max: Math.max(min, 1)`, and `maxPagesPerBrowser: 16`.
 * When creating a context or page fails because a pooled browser disconnected,
 * the unhealthy browser is invalidated and acquisition is retried up to
 * `Math.min(max, 8)` times.
 *
 * @see {@link layer} for the `Layer` variant
 * @see {@link fromBrowser} to wrap an already-constructed {@link Browser.Browser}
 *
 * @stability experimental
 * @category constructors
 * @since 0.1.0
 */
export const make = <R>(
  options: PoolOptions & {
    readonly acquire: Effect.Effect<Browser.Browser, BrowserError.BrowserError, Scope.Scope | R>
  }
): Effect.Effect<BrowserPool, never, Scope.Scope | R> => InternalPool.makeBrowserPool(options)

/**
 * Layer that creates a {@link BrowserPool} backed by the given browser
 * acquisition effect.
 *
 * @see {@link make} for the scoped `Effect` variant
 * @see {@link layerFromBrowser} to build a pool from an existing {@link Browser.Browser} service
 *
 * @stability experimental
 * @category layers
 * @since 0.1.0
 */
export const layer = <R>(
  options: PoolOptions & {
    readonly acquire: Effect.Effect<Browser.Browser, BrowserError.BrowserError, Scope.Scope | R>
  }
): Layer.Layer<BrowserPool, never, Exclude<R, Scope.Scope>> => Layer.effect(BrowserPool, make(options))

/**
 * Creates a scoped {@link BrowserPool} over an existing {@link Browser.Browser}
 * instance with bounded concurrent page checkouts.
 *
 * **When to use**
 *
 * Use when you already manage a single browser connection (such as a remote
 * browser endpoint or test mock) and want isolated scoped pages with a
 * concurrency cap.
 *
 * @see {@link layerFromBrowser} for the `Layer` variant
 *
 * @stability experimental
 * @category constructors
 * @since 0.1.0
 */
export const fromBrowser = (
  browser: Browser.Browser,
  options?: {
    readonly maxPages?: number | undefined
    readonly defaultContext?: BrowserContext.ContextOptions | undefined
  }
): Effect.Effect<BrowserPool, never, Scope.Scope> => InternalPool.fromBrowser(browser, options)

/**
 * Layer that provides {@link BrowserPool} over the {@link Browser.Browser}
 * service in context.
 *
 * @see {@link fromBrowser} for the scoped `Effect` variant
 *
 * @stability experimental
 * @category layers
 * @since 0.1.0
 */
export const layerFromBrowser = (options?: {
  readonly maxPages?: number | undefined
  readonly defaultContext?: BrowserContext.ContextOptions | undefined
}): Layer.Layer<BrowserPool, never, Browser.Browser> =>
  Layer.effect(
    BrowserPool,
    Effect.flatMap(InternalServices.Browser, (browser) => fromBrowser(browser, options))
  )

/**
 * Runs `effect` with a freshly acquired isolated {@link Page.Page} and main
 * {@link Frame.Frame} from the {@link BrowserPool} service in context, and
 * releases the page, context, and pool slot when `effect` completes.
 *
 * **Details**
 *
 * Acquisition runs in strict order: create context, run context setups, open
 * blank page, run page setups, then perform the optional initial `goto` when
 * `url` is provided.
 *
 * **Example** (Scraping multiple URLs concurrently with bounded pool checkouts)
 *
 * ```ts
 * import { Effect } from "effect"
 * import { BrowserPool, Page } from "kurogo"
 *
 * const scrapeTitles = (urls: ReadonlyArray<string>) =>
 *   Effect.forEach(
 *     urls,
 *     (url) => Page.title.pipe(BrowserPool.withPage(url)),
 *     { concurrency: 4 }
 *   )
 * ```
 *
 * @see {@link layerPage} for the `Layer` variant
 * @see {@link withContext} for acquiring an isolated {@link BrowserContext.BrowserContext}
 *
 * @stability experimental
 * @category combinators
 * @since 0.1.0
 */
export const withPage: {
  (
    url: string,
    options?:
      | (BrowserContext.ContextOptions & {
        readonly waitUntil?: Frame.WaitUntil | undefined
        readonly referer?: string | undefined
      })
      | undefined
  ): <A, E, R>(
    effect: Effect.Effect<A, E, R>
  ) => Effect.Effect<A, E | BrowserError.BrowserError, BrowserPool | Exclude<R, Page.Page | Frame.Frame>>
  (
    options?: BrowserContext.ContextOptions | undefined
  ): <A, E, R>(
    effect: Effect.Effect<A, E, R>
  ) => Effect.Effect<A, E | BrowserError.BrowserError, BrowserPool | Exclude<R, Page.Page | Frame.Frame>>
  <A, E, R>(
    effect: Effect.Effect<A, E, R>,
    url: string,
    options?:
      | (BrowserContext.ContextOptions & {
        readonly waitUntil?: Frame.WaitUntil | undefined
        readonly referer?: string | undefined
      })
      | undefined
  ): Effect.Effect<A, E | BrowserError.BrowserError, BrowserPool | Exclude<R, Page.Page | Frame.Frame>>
  <A, E, R>(
    effect: Effect.Effect<A, E, R>,
    options?: BrowserContext.ContextOptions | undefined
  ): Effect.Effect<A, E | BrowserError.BrowserError, BrowserPool | Exclude<R, Page.Page | Frame.Frame>>
} = Function.dual(
  (args) => Effect.isEffect(args[0]),
  <A, E, R>(
    effect: Effect.Effect<A, E, R>,
    urlOrOptions?: string | BrowserContext.ContextOptions | undefined,
    maybeOptions?:
      | (BrowserContext.ContextOptions & {
        readonly waitUntil?: Frame.WaitUntil | undefined
        readonly referer?: string | undefined
      })
      | undefined
  ): Effect.Effect<A, E | BrowserError.BrowserError, BrowserPool | Exclude<R, Page.Page | Frame.Frame>> =>
    Effect.flatMap(BrowserPool, (pool) => {
      const driver = InternalDrivers.getPoolDriver(pool)
      return typeof urlOrOptions === "string"
        ? driver.withPage(effect, urlOrOptions, maybeOptions)
        : driver.withPage(effect, urlOrOptions)
    })
)

/**
 * Runs `effect` with a freshly acquired isolated
 * {@link BrowserContext.BrowserContext} from the {@link BrowserPool} service
 * in context, and releases the context and pool slot when `effect` completes.
 *
 * @see {@link layerContext} for the `Layer` variant
 * @see {@link withPage} for acquiring an isolated page directly
 *
 * @stability experimental
 * @category combinators
 * @since 0.1.0
 */
export const withContext: {
  (
    options?: BrowserContext.ContextOptions | undefined
  ): <A, E, R>(
    effect: Effect.Effect<A, E, R>
  ) => Effect.Effect<A, E | BrowserError.BrowserError, BrowserPool | Exclude<R, BrowserContext.BrowserContext>>
  <A, E, R>(
    effect: Effect.Effect<A, E, R>,
    options?: BrowserContext.ContextOptions | undefined
  ): Effect.Effect<A, E | BrowserError.BrowserError, BrowserPool | Exclude<R, BrowserContext.BrowserContext>>
} = Function.dual(
  (args) => Effect.isEffect(args[0]),
  <A, E, R>(
    effect: Effect.Effect<A, E, R>,
    options?: BrowserContext.ContextOptions | undefined
  ): Effect.Effect<A, E | BrowserError.BrowserError, BrowserPool | Exclude<R, BrowserContext.BrowserContext>> =>
    Effect.flatMap(BrowserPool, (pool) => InternalDrivers.getPoolDriver(pool).withContext(effect, options))
)

/**
 * Layer that acquires a scoped isolated {@link Page.Page} and main
 * {@link Frame.Frame} from the {@link BrowserPool} service in context,
 * optionally navigating to `url`.
 *
 * @see {@link withPage} for the `Effect` combinator variant
 *
 * @stability experimental
 * @category layers
 * @since 0.1.0
 */
export const layerPage: {
  (
    options?: BrowserContext.ContextOptions | undefined
  ): Layer.Layer<Page.Page | Frame.Frame, BrowserError.BrowserError, BrowserPool>
  (
    url: string,
    options?:
      | (BrowserContext.ContextOptions & {
        readonly waitUntil?: Frame.WaitUntil | undefined
        readonly referer?: string | undefined
      })
      | undefined
  ): Layer.Layer<Page.Page | Frame.Frame, BrowserError.BrowserError, BrowserPool>
} = ((
  urlOrOptions?: string | BrowserContext.ContextOptions | undefined,
  maybeOptions?:
    | (BrowserContext.ContextOptions & {
      readonly waitUntil?: Frame.WaitUntil | undefined
      readonly referer?: string | undefined
    })
    | undefined
) =>
  Layer.effectContext(
    Effect.flatMap(BrowserPool, (pool) => {
      const driver = InternalDrivers.getPoolDriver(pool)
      const acquire = typeof urlOrOptions === "string"
        ? driver.acquirePage(urlOrOptions, maybeOptions)
        : driver.acquirePage(urlOrOptions)
      return Effect.map(acquire, InternalDrivers.makePageAndFrameContext)
    })
  )) as any

/**
 * Layer that acquires a scoped isolated {@link BrowserContext.BrowserContext}
 * from the {@link BrowserPool} service in context.
 *
 * @see {@link withContext} for the `Effect` combinator variant
 *
 * @stability experimental
 * @category layers
 * @since 0.1.0
 */
export const layerContext = (
  options?: BrowserContext.ContextOptions | undefined
): Layer.Layer<BrowserContext.BrowserContext, BrowserError.BrowserError, BrowserPool> =>
  Layer.effect(
    InternalServices.BrowserContext,
    Effect.flatMap(BrowserPool, (pool) => InternalDrivers.getPoolDriver(pool).acquireContext(options))
  )

/**
 * Retrieves current pool utilization statistics from the {@link BrowserPool}
 * service in context.
 *
 * @stability experimental
 * @category accessors
 * @since 0.1.0
 */
export const stats: Effect.Effect<Pool.Stats, never, BrowserPool> = Effect.flatMap(
  BrowserPool,
  (pool) => InternalDrivers.getPoolDriver(pool).stats
)

/**
 * Transforms a `Layer` providing {@link BrowserPool} so every checkout merges
 * `defaults` into its {@link BrowserContext.ContextOptions} (with per-call
 * options taking precedence).
 *
 * **Example** (Configuring default viewport and baseUrl on a browser pool)
 *
 * ```ts
 * import { NodeServices } from "@effect/platform-node"
 * import { Layer } from "effect"
 * import { BrowserPool, Chromium } from "kurogo"
 *
 * const AppPool = Chromium.layerPool({ min: 1, max: 4, maxPagesPerBrowser: 8 }).pipe(
 *   BrowserPool.withDefaultContext({
 *     baseUrl: "http://localhost:3000",
 *     viewport: { width: 1280, height: 800 }
 *   }),
 *   Layer.provide(NodeServices.layer)
 * )
 * ```
 *
 * @see {@link withContextSetup} for running scoped setup on every checked-out context
 * @see {@link withPageSetup} for running scoped setup on every checked-out page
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
  ) => Layer.Layer<ROut | BrowserPool, E, RIn | Exclude<BrowserPool, ROut>>
  <ROut, E, RIn>(
    layer: Layer.Layer<ROut, E, RIn>,
    defaults: BrowserContext.ContextOptions
  ): Layer.Layer<ROut | BrowserPool, E, RIn | Exclude<BrowserPool, ROut>>
} = Function.dual(
  2,
  <ROut, E, RIn>(
    layer: Layer.Layer<ROut, E, RIn>,
    defaults: BrowserContext.ContextOptions
  ): Layer.Layer<ROut | BrowserPool, E, RIn | Exclude<BrowserPool, ROut>> =>
    Layer.effect(
      BrowserPool,
      Effect.map(BrowserPool, (pool) => InternalDrivers.getPoolDriver(pool).withDefaultContext(defaults))
    ).pipe(Layer.provideMerge(layer))
)

/**
 * Transforms a `Layer` providing {@link BrowserPool} so every checked-out
 * context runs the scoped `setup` layer or effect immediately after creation
 * (before any page is opened or navigated).
 *
 * @see {@link withDefaultContext} for configuring default context options
 * @see {@link withPageSetup} for running scoped setup on every checked-out page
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
    ROut | BrowserPool,
    E,
    RIn | Exclude<BrowserPool, ROut> | Exclude<RSetup, Scope.Scope | BrowserContext.BrowserContext | ROut>
  >
  <ROut, E, RIn, RSetup>(
    layer: Layer.Layer<ROut, E, RIn>,
    setup:
      | Layer.Layer<never, BrowserError.BrowserError, RSetup>
      | Effect.Effect<any, BrowserError.BrowserError, RSetup>
  ): Layer.Layer<
    ROut | BrowserPool,
    E,
    RIn | Exclude<BrowserPool, ROut> | Exclude<RSetup, Scope.Scope | BrowserContext.BrowserContext | ROut>
  >
} = Function.dual(
  2,
  <ROut, E, RIn, RSetup>(
    layer: Layer.Layer<ROut, E, RIn>,
    setup:
      | Layer.Layer<never, BrowserError.BrowserError, RSetup>
      | Effect.Effect<any, BrowserError.BrowserError, RSetup>
  ): Layer.Layer<
    ROut | BrowserPool,
    E,
    RIn | Exclude<BrowserPool, ROut> | Exclude<RSetup, Scope.Scope | BrowserContext.BrowserContext | ROut>
  > =>
    InternalDrivers.transformLayerWithSetup(
      BrowserPool,
      layer,
      setup,
      (pool, bound: InternalDrivers.ContextSetupEffect) => InternalDrivers.getPoolDriver(pool).withContextSetup(bound)
    )
)

/**
 * Transforms a `Layer` providing {@link BrowserPool} so every checked-out
 * page runs the scoped `setup` layer or effect (with `Page | Frame` provided)
 * after the blank page opens and before any optional `goto`.
 *
 * @see {@link withDefaultContext} for configuring default context options
 * @see {@link withContextSetup} for running scoped setup on every checked-out context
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
    ROut | BrowserPool,
    E,
    RIn | Exclude<BrowserPool, ROut> | Exclude<RSetup, Scope.Scope | Page.Page | Frame.Frame | ROut>
  >
  <ROut, E, RIn, RSetup>(
    layer: Layer.Layer<ROut, E, RIn>,
    setup:
      | Layer.Layer<never, BrowserError.BrowserError, RSetup>
      | Effect.Effect<any, BrowserError.BrowserError, RSetup>
  ): Layer.Layer<
    ROut | BrowserPool,
    E,
    RIn | Exclude<BrowserPool, ROut> | Exclude<RSetup, Scope.Scope | Page.Page | Frame.Frame | ROut>
  >
} = Function.dual(
  2,
  <ROut, E, RIn, RSetup>(
    layer: Layer.Layer<ROut, E, RIn>,
    setup:
      | Layer.Layer<never, BrowserError.BrowserError, RSetup>
      | Effect.Effect<any, BrowserError.BrowserError, RSetup>
  ): Layer.Layer<
    ROut | BrowserPool,
    E,
    RIn | Exclude<BrowserPool, ROut> | Exclude<RSetup, Scope.Scope | Page.Page | Frame.Frame | ROut>
  > =>
    InternalDrivers.transformLayerWithSetup(
      BrowserPool,
      layer,
      setup,
      (pool, bound: InternalDrivers.PageSetupEffect) => InternalDrivers.getPoolDriver(pool).withPageSetup(bound)
    )
)

/**
 * Borrows a pooled {@link Browser.Browser} slot directly from the
 * {@link BrowserPool} service in context.
 *
 * @stability experimental
 * @category accessors
 * @since 0.1.0
 */
export const get: Effect.Effect<Browser.Browser, BrowserError.BrowserError, BrowserPool | Scope.Scope> = Effect.flatMap(
  BrowserPool,
  (pool) => InternalDrivers.getPoolDriver(pool).get
)

/**
 * Marks a pooled {@link Browser.Browser} unhealthy in the {@link BrowserPool}
 * service in context so it is closed and replaced instead of reused.
 *
 * @stability experimental
 * @category accessors
 * @since 0.1.0
 */
export const invalidate = (browser: Browser.Browser): Effect.Effect<void, never, BrowserPool> =>
  Effect.flatMap(BrowserPool, (pool) => InternalDrivers.getPoolDriver(pool).invalidate(browser))
