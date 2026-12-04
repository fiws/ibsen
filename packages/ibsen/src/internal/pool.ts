import type * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Function from "effect/Function"
import * as Option from "effect/Option"
import * as Pool from "effect/Pool"
import * as Scope from "effect/Scope"
import type * as Browser from "../Browser.ts"
import type * as BrowserContext from "../BrowserContext.ts"
import type * as BrowserError from "../BrowserError.ts"
import type * as BrowserPool from "../BrowserPool.ts"
import type * as Frame from "../Frame.ts"
import type * as Page from "../Page.ts"
import * as InternalDrivers from "./drivers.ts"
import * as InternalProtos from "./protos.ts"
import * as InternalServices from "./services.ts"

type ContextSetup = InternalDrivers.ContextSetupEffect
type PageSetup = InternalDrivers.PageSetupEffect

const isUnhealthyBrowserError = (error: BrowserError.BrowserError): boolean => {
  const reason = error.reason
  if (reason._tag === "TransportError") return true
  if (reason._tag === "ClosedError") {
    return reason.target === "browser"
  }
  return false
}

const isUnhealthyBrowserExit = <A>(exit: Exit.Exit<A, BrowserError.BrowserError>): boolean => {
  const err = Exit.findErrorOption(exit)
  return Option.isSome(err) && isUnhealthyBrowserError(err.value)
}

const splitNavigateOptions = (
  options?: InternalDrivers.NavigatePageOptions | undefined
): {
  readonly contextOptions: BrowserContext.ContextOptions | undefined
  readonly gotoOptions: {
    readonly waitUntil?: Frame.WaitUntil | undefined
    readonly referer?: string | undefined
  } | undefined
} => {
  if (options === undefined) {
    return { contextOptions: undefined, gotoOptions: undefined }
  }
  const { referer, waitUntil, ...rest } = options
  const hasContext = Object.keys(rest).length > 0
  const hasGoto = waitUntil !== undefined || referer !== undefined
  return {
    contextOptions: hasContext ? rest : undefined,
    gotoOptions: hasGoto ? { waitUntil, referer } : undefined
  }
}

const makeBrowserPoolFromRawPool = (options: {
  readonly rawPool: Pool.Pool<Browser.Browser, BrowserError.BrowserError>
  readonly defaultContext?: BrowserContext.ContextOptions | undefined
  readonly contextSetups: ReadonlyArray<ContextSetup>
  readonly pageSetups: ReadonlyArray<PageSetup>
  readonly canRecycle: boolean
}): BrowserPool.BrowserPool => {
  const { canRecycle, contextSetups, defaultContext, pageSetups, rawPool } = options

  const runContextSetups = (
    ctx: BrowserContext.BrowserContext
  ): Effect.Effect<void, BrowserError.BrowserError, Scope.Scope> =>
    contextSetups.length === 0
      ? Effect.void
      : Effect.forEach(
        contextSetups,
        (setup) => Effect.provideService(setup, InternalServices.BrowserContext, ctx),
        { concurrency: 1, discard: true }
      )

  const acquireFromPool = <A>(
    open: (browser: Browser.Browser) => Effect.Effect<A, BrowserError.BrowserError, Scope.Scope>,
    afterOpen?: (browser: Browser.Browser, value: A) => Effect.Effect<void, BrowserError.BrowserError, Scope.Scope>
  ): Effect.Effect<A, BrowserError.BrowserError, Scope.Scope> =>
    Effect.uninterruptibleMask(Effect.fnUntraced(function*(restore) {
      const callerScope = yield* Scope.Scope

      const attempt = (allowRetry: boolean): Effect.Effect<A, BrowserError.BrowserError> =>
        Effect.gen(function*() {
          const childScope = yield* Scope.fork(callerScope)
          let browser: Browser.Browser | undefined = undefined
          let opened = false
          const exit = yield* Effect.exit(
            restore(
              Effect.gen(function*() {
                const acquired = yield* Pool.get(rawPool)
                browser = acquired
                const value = yield* open(acquired)
                opened = true
                if (afterOpen !== undefined) {
                  yield* afterOpen(acquired, value)
                }
                return value
              }).pipe(Effect.provideService(Scope.Scope, childScope))
            )
          )
          if (Exit.isSuccess(exit)) {
            return exit.value
          }
          const unhealthy = isUnhealthyBrowserExit(exit)
          if (browser !== undefined && canRecycle && unhealthy) {
            yield* Pool.invalidate(rawPool, browser)
          }
          yield* Scope.close(childScope, exit)
          if (browser !== undefined && !opened && allowRetry && canRecycle && !Exit.hasInterrupts(exit) && unhealthy) {
            return yield* attempt(false)
          }
          return yield* exit
        })

      return yield* attempt(true)
    }))

  const acquireContext = (
    contextOptions?: BrowserContext.ContextOptions | undefined
  ): Effect.Effect<BrowserContext.BrowserContext, BrowserError.BrowserError, Scope.Scope> => {
    const mergedOptions = InternalDrivers.mergeContextOptions(defaultContext, contextOptions)
    return acquireFromPool((browser) =>
      Effect.gen(function*() {
        const ctx = yield* InternalDrivers.getBrowserDriver(browser).newContext(mergedOptions)
        yield* runContextSetups(ctx)
        return InternalProtos.wrapContextHandle(ctx, { pageSetups })
      })
    )
  }

  const acquirePageInternal = (
    url: string | undefined,
    contextOptions: BrowserContext.ContextOptions | undefined,
    gotoOptions: {
      readonly waitUntil?: Frame.WaitUntil | undefined
      readonly referer?: string | undefined
    } | undefined
  ): Effect.Effect<Page.Page, BrowserError.BrowserError, Scope.Scope> => {
    const mergedOptions = InternalDrivers.mergeContextOptions(defaultContext, contextOptions)
    // Strict acquisition order:
    // 1. create context -> 2. context setups -> 3. open blank page -> 4. page setups -> 5. optional goto
    return acquireFromPool(
      (browser) =>
        Effect.gen(function*() {
          const ctx = yield* InternalDrivers.getBrowserDriver(browser).newContext(mergedOptions)
          yield* runContextSetups(ctx)
          return yield* InternalDrivers.getContextDriver(ctx).newPage
        }),
      (_browser, page) =>
        Effect.gen(function*() {
          yield* InternalDrivers.runPageSetups(page, pageSetups)
          if (url !== undefined) {
            yield* InternalDrivers.getPageDriver(page).goto(url, gotoOptions)
          }
        })
    )
  }

  const acquirePage: InternalDrivers.BrowserPoolDriver["acquirePage"] = ((
    urlOrOptions?: string | BrowserContext.ContextOptions | undefined,
    maybeOptions?: InternalDrivers.NavigatePageOptions | undefined
  ) => {
    if (typeof urlOrOptions === "string") {
      const { contextOptions, gotoOptions } = splitNavigateOptions(maybeOptions)
      return acquirePageInternal(urlOrOptions, contextOptions, gotoOptions)
    }
    return acquirePageInternal(undefined, urlOrOptions, undefined)
  }) as InternalDrivers.BrowserPoolDriver["acquirePage"]

  const withPage: InternalDrivers.BrowserPoolDriver["withPage"] = Function.dual(
    (args) => Effect.isEffect(args[0]),
    <A, E, R>(
      effect: Effect.Effect<A, E, R>,
      urlOrOptions?: string | BrowserContext.ContextOptions | undefined,
      maybeOptions?: InternalDrivers.NavigatePageOptions | undefined
    ): Effect.Effect<A, E | BrowserError.BrowserError, Exclude<R, Page.Page | Frame.Frame>> => {
      const acquire = typeof urlOrOptions === "string"
        ? acquirePage(urlOrOptions, maybeOptions)
        : acquirePage(urlOrOptions)
      return InternalDrivers.withScopedResource(
        acquire,
        (p) => InternalDrivers.providePageAndFrame(effect, p)
      )
    }
  )

  const withContext: InternalDrivers.BrowserPoolDriver["withContext"] = Function.dual(
    (args) => Effect.isEffect(args[0]),
    <A, E, R>(
      effect: Effect.Effect<A, E, R>,
      contextOptions?: BrowserContext.ContextOptions | undefined
    ): Effect.Effect<A, E | BrowserError.BrowserError, Exclude<R, BrowserContext.BrowserContext>> =>
      InternalDrivers.withScopedResource(
        acquireContext(contextOptions),
        (ctx) => Effect.provideService(effect, InternalServices.BrowserContext, ctx)
      )
  )

  const driver: InternalDrivers.BrowserPoolDriver = {
    acquirePage,
    acquireContext,
    withPage,
    withContext,
    stats: Pool.stats(rawPool),
    get: Pool.get(rawPool),
    invalidate: (browser: Browser.Browser) => Pool.invalidate(rawPool, browser),
    withDefaultContext: (nextDefaults) =>
      makeBrowserPoolFromRawPool({
        rawPool,
        defaultContext: InternalDrivers.mergeContextOptions(defaultContext, nextDefaults),
        contextSetups,
        pageSetups,
        canRecycle
      }),
    withContextSetup: (setup) =>
      makeBrowserPoolFromRawPool({
        rawPool,
        defaultContext,
        contextSetups: [...contextSetups, setup],
        pageSetups,
        canRecycle
      }),
    withPageSetup: (setup) =>
      makeBrowserPoolFromRawPool({
        rawPool,
        defaultContext,
        contextSetups,
        pageSetups: [...pageSetups, setup],
        canRecycle
      })
  }

  return InternalProtos.makeBrowserPoolHandle(driver)
}

/** @internal */
export const makeBrowserPool = <R>(options: {
  readonly acquire: Effect.Effect<Browser.Browser, BrowserError.BrowserError, Scope.Scope | R>
  readonly min?: number | undefined
  readonly max?: number | undefined
  readonly maxPagesPerBrowser?: number | undefined
  readonly timeToLive?: Duration.Input | undefined
  readonly timeToLiveStrategy?: "creation" | "usage" | undefined
  readonly targetUtilization?: number | undefined
  readonly defaultContext?: BrowserContext.ContextOptions | undefined
}): Effect.Effect<BrowserPool.BrowserPool, never, Scope.Scope | R> =>
  Effect.gen(function*() {
    const min = Math.max(0, options.min ?? 1)
    const max = Math.max(min, options.max ?? 1, 1)
    const concurrency = Math.max(1, options.maxPagesPerBrowser ?? 16)
    const useTTL = options.timeToLive !== undefined || min < max

    const rawPool = useTTL
      ? yield* Pool.makeWithTTL({
        acquire: options.acquire,
        min,
        max,
        concurrency,
        targetUtilization: options.targetUtilization,
        timeToLive: options.timeToLive ?? "60 seconds",
        timeToLiveStrategy: options.timeToLiveStrategy
      })
      : yield* Pool.make({
        acquire: options.acquire,
        size: max,
        concurrency,
        targetUtilization: options.targetUtilization
      })

    return makeBrowserPoolFromRawPool({
      rawPool,
      defaultContext: options.defaultContext,
      contextSetups: [],
      pageSetups: [],
      canRecycle: true
    })
  })

/** @internal */
export const fromBrowser = (
  browser: Browser.Browser,
  options?: {
    readonly maxPages?: number | undefined
    readonly defaultContext?: BrowserContext.ContextOptions | undefined
  }
): Effect.Effect<BrowserPool.BrowserPool, never, Scope.Scope> =>
  Effect.map(
    Pool.make<Browser.Browser, BrowserError.BrowserError, never>({
      acquire: Effect.succeed(browser),
      size: 1,
      concurrency: Math.max(1, options?.maxPages ?? 16)
    }),
    (rawPool) =>
      makeBrowserPoolFromRawPool({
        rawPool,
        defaultContext: options?.defaultContext,
        contextSetups: [],
        pageSetups: [],
        canRecycle: false
      })
  )
