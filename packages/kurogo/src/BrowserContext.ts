/**
 * Isolated browser context service for incognito sessions, cookies,
 * permissions, init scripts, and scoped pages.
 *
 * Contexts created with {@link layer} or {@link withNew} are isolated browsing
 * sessions disposed automatically when their `Scope` closes. Use
 * {@link layerDefault} to target the browser's default (non-incognito) context.
 * Context-level defaults, init scripts, and interceptors apply to every page
 * created within the context.
 *
 * @stability experimental
 * @since 0.1.0
 */
import type * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Function from "effect/Function"
import type * as Inspectable from "effect/Inspectable"
import * as Layer from "effect/Layer"
import * as Predicate from "effect/Predicate"
import type * as Redacted from "effect/Redacted"
import * as Schema from "effect/Schema"
import type * as Types from "effect/Types"
import type * as Browser from "./Browser.ts"
import type * as BrowserError from "./BrowserError.ts"
import * as InternalDrivers from "./internal/drivers.ts"
import * as InternalServices from "./internal/services.ts"
import type * as Page from "./Page.ts"

/**
 * Runtime type identifier for {@link BrowserContext} instances.
 *
 * @stability experimental
 * @category type IDs
 * @since 0.1.0
 */
export const TypeId = InternalServices.BrowserContextTypeId

/**
 * Backend-assigned string identifier for a {@link BrowserContext}.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export type ContextId = string

/**
 * Cookie `SameSite` attribute value.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export type CookieSameSite = "Strict" | "Lax" | "None"

/**
 * Browser permission identifier using standard W3C Permissions API names,
 * accepted by {@link ContextOptions.permissions} and {@link grantPermissions}.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export type Permission =
  | "accelerometer"
  | "ambient-light-sensor"
  | "background-sync"
  | "camera"
  | "clipboard-read"
  | "clipboard-write"
  | "geolocation"
  | "gyroscope"
  | "local-fonts"
  | "magnetometer"
  | "microphone"
  | "midi"
  | "notifications"
  | "payment-handler"
  | "persistent-storage"
  | "screen-wake-lock"
  | "storage-access"
  | "window-management"
  | (string & {})

/**
 * Schema for a browser cookie retrieved from a {@link BrowserContext} or
 * serialized inside a {@link StorageState}.
 *
 * **Details**
 *
 * `expires` is in Unix epoch seconds and is omitted (`undefined`) for session
 * cookies; negative `expires` values (such as `-1` from Playwright
 * `storageState` files) are accepted and normalized to session cookies when
 * applied.
 *
 * @stability experimental
 * @category schemas
 * @since 0.1.0
 */
export const Cookie = Schema.Struct({
  name: Schema.String,
  value: Schema.String,
  domain: Schema.String,
  path: Schema.String,
  expires: Schema.optional(Schema.Number),
  httpOnly: Schema.Boolean,
  secure: Schema.Boolean,
  sameSite: Schema.optional(Schema.Literals(["Strict", "Lax", "None"]))
})

/**
 * Browser cookie retrieved from a {@link BrowserContext} or serialized inside
 * a {@link StorageState}.
 *
 * **Details**
 *
 * `expires` is in Unix epoch seconds and is omitted (`undefined`) for session
 * cookies.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export type Cookie = typeof Cookie.Type

/**
 * Cookie specification accepted by {@link setCookies}.
 *
 * **Details**
 *
 * `expires` is in Unix epoch seconds; omit it to create a session cookie.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export interface SetCookieInput {
  readonly name: string
  readonly value: string | Redacted.Redacted<string>
  readonly url?: string | undefined
  readonly domain?: string | undefined
  readonly path?: string | undefined
  /** Expiration time in Unix epoch seconds; omit for session cookies. */
  readonly expires?: number | undefined
  readonly httpOnly?: boolean | undefined
  readonly secure?: boolean | undefined
  readonly sameSite?: CookieSameSite | undefined
}

/**
 * Schema for a single `localStorage` key/value entry inside a
 * {@link StorageState}.
 *
 * @stability experimental
 * @category schemas
 * @since 0.1.0
 */
export const LocalStorageEntry = Schema.Struct({
  name: Schema.String,
  value: Schema.String
})

/**
 * Single `localStorage` key/value entry captured in a {@link StorageState}.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export type LocalStorageEntry = typeof LocalStorageEntry.Type

/**
 * Schema for a per-origin `localStorage` snapshot inside a
 * {@link StorageState}.
 *
 * @stability experimental
 * @category schemas
 * @since 0.1.0
 */
export const OriginStorageState = Schema.Struct({
  origin: Schema.String,
  localStorage: Schema.Array(LocalStorageEntry)
})

/**
 * Per-origin `localStorage` snapshot captured in a {@link StorageState}.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export type OriginStorageState = typeof OriginStorageState.Type

/**
 * Schema for a serializable snapshot of a {@link BrowserContext}'s cookies and
 * per-origin `localStorage`, compatible with Playwright's `storageState` JSON
 * format.
 *
 * @see {@link storageState} to capture the current context state
 * @see {@link layerStorageState} to hydrate state onto an existing context
 *
 * @stability experimental
 * @category schemas
 * @since 0.1.0
 */
export const StorageState = Schema.Struct({
  cookies: Schema.Array(Cookie),
  origins: Schema.Array(OriginStorageState)
})

/**
 * Serializable snapshot of a {@link BrowserContext}'s cookies and per-origin
 * `localStorage`.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export type StorageState = typeof StorageState.Type

/**
 * Configuration applied to an isolated {@link BrowserContext} and inherited by
 * pages created within it.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export interface ContextOptions {
  /** Base URL used to resolve relative URLs passed to `goto`, `waitForUrl`, `Page.layerGoto`, `BrowserPool.withPage`, and `BrowserPool.layerPage`. */
  readonly baseUrl?: string | undefined
  /** Initial cookies and per-origin `localStorage` to hydrate into the context. */
  readonly storageState?: StorageState | undefined
  readonly viewport?: Page.Viewport | undefined
  readonly userAgent?: string | undefined
  readonly locale?: string | undefined
  readonly timezoneId?: string | undefined
  readonly colorScheme?: "light" | "dark" | "no-preference" | undefined
  readonly reducedMotion?: "reduce" | "no-preference" | undefined
  readonly extraHeaders?: Page.HeadersInput | undefined
  readonly proxy?: {
    readonly server: string
    readonly bypass?: ReadonlyArray<string> | undefined
  } | undefined
  readonly ignoreHttpsErrors?: boolean | undefined
  readonly geolocation?: {
    readonly latitude: number
    readonly longitude: number
    readonly accuracy?: number | undefined
  } | undefined
  readonly permissions?: ReadonlyArray<Permission> | undefined
  readonly offline?: boolean | undefined
  /** Whether downloads are accepted in this context. Defaults to `true` for local launches. */
  readonly acceptDownloads?: boolean | undefined
  /** Existing absolute directory path where downloaded files are saved. User-supplied directories are never deleted automatically when the context closes. When omitted on local launches, a context-scoped temporary directory is created and removed on context close. */
  readonly downloadsPath?: string | undefined
}

/**
 * Immutable snapshot describing an active {@link BrowserContext}.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export interface ContextInfo {
  readonly id: ContextId | undefined
  readonly isDefault: boolean
  readonly pageCount: number
}

/**
 * Opaque handle for an isolated browser context owning cookies, permissions,
 * and pages.
 *
 * **Details**
 *
 * Interact with contexts through module-level accessors in `BrowserContext`,
 * `Page`, and `Intercept`. Capture the ambient handle with
 * `yield* BrowserContext.BrowserContext` and re-provide it later with
 * {@link withContext}.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export interface BrowserContext extends Inspectable.Inspectable {
  readonly [TypeId]: typeof TypeId
}

/**
 * Service tag for the active {@link BrowserContext}.
 *
 * @stability experimental
 * @category services
 * @since 0.1.0
 */
export const BrowserContext: Context.Service<BrowserContext, BrowserContext> = InternalServices.BrowserContext

/**
 * Returns whether a value is a {@link BrowserContext}.
 *
 * @stability experimental
 * @category guards
 * @since 0.1.0
 */
export const isBrowserContext = (u: unknown): u is BrowserContext => Predicate.hasProperty(u, TypeId)

/**
 * Provides a {@link BrowserContext} handle to an effect requiring the
 * {@link BrowserContext} service.
 *
 * @stability experimental
 * @category combinators
 * @since 0.1.0
 */
export const withContext: {
  (
    context: BrowserContext
  ): <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, Exclude<R, BrowserContext>>
  <A, E, R>(effect: Effect.Effect<A, E, R>, context: BrowserContext): Effect.Effect<A, E, Exclude<R, BrowserContext>>
} = Function.dual(
  2,
  <A, E, R>(
    effect: Effect.Effect<A, E, R>,
    context: BrowserContext
  ): Effect.Effect<A, E, Exclude<R, BrowserContext>> => Effect.provideService(effect, BrowserContext, context)
)

/**
 * Layer that creates a scoped incognito {@link BrowserContext} from the
 * ambient {@link Browser.Browser}.
 *
 * @see {@link withNew} for the `Effect` combinator variant
 * @see {@link layerDefault} to provide the browser's default context
 *
 * @stability experimental
 * @category layers
 * @since 0.1.0
 */
export const layer = (
  options?: ContextOptions | undefined
): Layer.Layer<BrowserContext, BrowserError.BrowserError, Browser.Browser> =>
  Layer.effect(
    BrowserContext,
    Effect.flatMap(InternalServices.Browser, (browser) => InternalDrivers.getBrowserDriver(browser).newContext(options))
  )

/**
 * Layer that provides the browser's default (non-incognito)
 * {@link BrowserContext} from the ambient {@link Browser.Browser}.
 *
 * @see {@link layer} for creating an isolated incognito context
 *
 * @stability experimental
 * @category layers
 * @since 0.1.0
 */
export const layerDefault: Layer.Layer<BrowserContext, never, Browser.Browser> = Layer.effect(
  BrowserContext,
  Effect.map(InternalServices.Browser, (browser) => InternalDrivers.getBrowserDriver(browser).defaultContext)
)

/**
 * Creates a scoped incognito {@link BrowserContext} from the ambient
 * {@link Browser.Browser}, provides it to `effect`, and disposes it when
 * `effect` exits.
 *
 * **Example** (Running a workflow inside an isolated context)
 *
 * ```ts
 * import { Effect } from "effect"
 * import { BrowserContext, Page } from "kurogo"
 *
 * const program = Effect.gen(function*() {
 *   yield* Page.goto("/dashboard")
 *   return yield* Page.title
 * }).pipe(
 *   Page.withNew,
 *   BrowserContext.withNew({
 *     baseUrl: "http://localhost:3000",
 *     viewport: { width: 1280, height: 800 }
 *   })
 * )
 * ```
 *
 * @see {@link layer} for the `Layer` variant
 *
 * @stability experimental
 * @category combinators
 * @since 0.1.0
 */
export const withNew: {
  (
    options?: ContextOptions | undefined
  ): <A, E, R>(
    effect: Effect.Effect<A, E, R>
  ) => Effect.Effect<A, E | BrowserError.BrowserError, Browser.Browser | Exclude<R, BrowserContext>>
  <A, E, R>(
    effect: Effect.Effect<A, E, R>,
    options?: ContextOptions | undefined
  ): Effect.Effect<A, E | BrowserError.BrowserError, Browser.Browser | Exclude<R, BrowserContext>>
} = Function.dual(
  (args) => Effect.isEffect(args[0]),
  <A, E, R>(
    effect: Effect.Effect<A, E, R>,
    options?: ContextOptions | undefined
  ): Effect.Effect<A, E | BrowserError.BrowserError, Browser.Browser | Exclude<R, BrowserContext>> =>
    InternalDrivers.withScopedResource(
      Effect.flatMap(
        InternalServices.Browser,
        (browser) => InternalDrivers.getBrowserDriver(browser).newContext(options)
      ),
      (context) => Effect.provideService(effect, BrowserContext, context)
    )
)

/**
 * Retrieves the backend identifier of the {@link BrowserContext} service in
 * context, or `undefined` for the default browser context.
 *
 * @stability experimental
 * @category accessors
 * @since 0.1.0
 */
export const id: Effect.Effect<ContextId | undefined, never, BrowserContext> = Effect.map(
  BrowserContext,
  (context) => InternalDrivers.getContextDriver(context).id
)

/**
 * Retrieves the parent {@link Browser.Browser} of the {@link BrowserContext}
 * service in context.
 *
 * @stability experimental
 * @category accessors
 * @since 0.1.0
 */
export const browser: Effect.Effect<Browser.Browser, never, BrowserContext> = Effect.map(
  BrowserContext,
  (context) => InternalDrivers.getContextDriver(context).browser
)

/**
 * Lists immutable {@link Page.PageInfo} snapshots for all open tabs in the
 * {@link BrowserContext} service in context.
 *
 * @stability experimental
 * @category accessors
 * @since 0.1.0
 */
export const pages: Effect.Effect<ReadonlyArray<Page.PageInfo>, BrowserError.BrowserError, BrowserContext> = Effect
  .flatMap(
    BrowserContext,
    (context) => InternalDrivers.getContextDriver(context).pageInfos
  )

/**
 * Layer that registers a context-wide init script on the
 * {@link BrowserContext} service in context, removing it when the layer scope
 * closes.
 *
 * **Example** (Seeding a global flag before page scripts run)
 *
 * ```ts
 * import { BrowserContext } from "kurogo"
 *
 * const flagLayer = BrowserContext.layerInitScript(
 *   (env: string) => {
 *     ;(globalThis as { __APP_ENV__?: string }).__APP_ENV__ = env
 *   },
 *   "staging"
 * )
 * ```
 *
 * @see {@link withInitScript} for the `Effect` combinator variant
 *
 * @stability experimental
 * @category layers
 * @since 0.1.0
 */
export const layerInitScript = <Args extends ReadonlyArray<unknown>>(
  fn: (...args: Types.NoInfer<Args>) => void,
  ...args: Args
): Layer.Layer<never, BrowserError.BrowserError, BrowserContext> =>
  Layer.effectDiscard(
    Effect.flatMap(BrowserContext, (context) => InternalDrivers.getContextDriver(context).addInitScript(fn, ...args))
  )

/**
 * Registers a context-wide init script on the {@link BrowserContext} service
 * in context for the duration of `effect`, removing it when `effect` exits.
 *
 * @see {@link layerInitScript} for the `Layer` variant
 *
 * @stability experimental
 * @category combinators
 * @since 0.1.0
 */
export const withInitScript: {
  <Args extends ReadonlyArray<unknown>>(
    fn: (...args: Types.NoInfer<Args>) => void,
    ...args: Args
  ): <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E | BrowserError.BrowserError, BrowserContext | R>
  <A, E, R, Args extends ReadonlyArray<unknown>>(
    effect: Effect.Effect<A, E, R>,
    fn: (...args: Types.NoInfer<Args>) => void,
    ...args: Args
  ): Effect.Effect<A, E | BrowserError.BrowserError, BrowserContext | R>
} = Function.dual(
  (args) => Effect.isEffect(args[0]),
  <A, E, R, Args extends ReadonlyArray<unknown>>(
    effect: Effect.Effect<A, E, R>,
    fn: (...args: Types.NoInfer<Args>) => void,
    ...args: Args
  ): Effect.Effect<A, E | BrowserError.BrowserError, BrowserContext | R> =>
    InternalDrivers.withScopedRegistration(
      Effect.flatMap(BrowserContext, (context) => InternalDrivers.getContextDriver(context).addInitScript(fn, ...args)),
      effect
    )
)

/**
 * Retrieves cookies from the {@link BrowserContext} service in context,
 * optionally filtered by URLs.
 *
 * @stability experimental
 * @category accessors
 * @since 0.1.0
 */
export const cookies = (
  urls?: ReadonlyArray<string> | undefined
): Effect.Effect<ReadonlyArray<Cookie>, BrowserError.BrowserError, BrowserContext> =>
  Effect.flatMap(BrowserContext, (context) => InternalDrivers.getContextDriver(context).cookies(urls))

/**
 * Sets cookies on the {@link BrowserContext} service in context.
 *
 * **Example** (Seeding a session cookie before navigation)
 *
 * ```ts
 * import { Effect, Redacted } from "effect"
 * import { BrowserContext, Page } from "kurogo"
 *
 * const program = Effect.gen(function*() {
 *   yield* BrowserContext.setCookies([
 *     {
 *       name: "session",
 *       value: Redacted.make("secret-token"),
 *       url: "http://localhost:3000",
 *       httpOnly: true
 *     }
 *   ])
 *   yield* Page.goto("http://localhost:3000/account")
 * })
 * ```
 *
 * @stability experimental
 * @category accessors
 * @since 0.1.0
 */
export const setCookies = (
  input: ReadonlyArray<SetCookieInput>
): Effect.Effect<void, BrowserError.BrowserError, BrowserContext> =>
  Effect.flatMap(BrowserContext, (context) => InternalDrivers.getContextDriver(context).setCookies(input))

/**
 * Clears cookies on the {@link BrowserContext} service in context, optionally
 * narrowed by `filter`.
 *
 * @stability experimental
 * @category accessors
 * @since 0.1.0
 */
export const clearCookies = (filter?: {
  readonly name?: string | RegExp | undefined
  readonly domain?: string | RegExp | undefined
  readonly path?: string | RegExp | undefined
}): Effect.Effect<void, BrowserError.BrowserError, BrowserContext> =>
  Effect.flatMap(BrowserContext, (context) => InternalDrivers.getContextDriver(context).clearCookies(filter))

/**
 * Grants permissions on the {@link BrowserContext} service in context.
 *
 * **Gotchas**
 *
 * Some backends (such as WebDriver BiDi) require an explicit `origin` and fail
 * with {@link BrowserError.UnsupportedError} when `origin` is omitted.
 *
 * @stability experimental
 * @category accessors
 * @since 0.1.0
 */
export const grantPermissions = (
  permissions: ReadonlyArray<Permission>,
  options?: { readonly origin?: string | undefined }
): Effect.Effect<void, BrowserError.BrowserError, BrowserContext> =>
  Effect.flatMap(
    BrowserContext,
    (context) => InternalDrivers.getContextDriver(context).grantPermissions(permissions, options)
  )

/**
 * Clears granted permissions on the {@link BrowserContext} service in context.
 *
 * @stability experimental
 * @category accessors
 * @since 0.1.0
 */
export const clearPermissions: Effect.Effect<void, BrowserError.BrowserError, BrowserContext> = Effect.flatMap(
  BrowserContext,
  (context) => InternalDrivers.getContextDriver(context).clearPermissions
)

/**
 * Captures a serializable {@link StorageState} snapshot of cookies and
 * per-origin `localStorage` from the {@link BrowserContext} service in context.
 *
 * **Details**
 *
 * `localStorage` is read from currently open pages/frames (with top-level
 * frames taking precedence over third-party partitioned subframes) plus any
 * still-pending unvisited origins from a previously applied
 * {@link StorageState}.
 *
 * **Gotchas**
 *
 * Origins belonging only to already-closed tabs or pages that have navigated
 * away are not captured in `origins`.
 *
 * @see {@link StorageState}
 * @see {@link layerStorageState}
 *
 * @stability experimental
 * @category accessors
 * @since 0.1.0
 */
export const storageState: Effect.Effect<StorageState, BrowserError.BrowserError, BrowserContext> = Effect.flatMap(
  BrowserContext,
  (context) => InternalDrivers.getContextDriver(context).storageState
)

/**
 * Layer that hydrates cookies and per-origin `localStorage` from `state` into
 * the {@link BrowserContext} service in context.
 *
 * **Details**
 *
 * Cookies are installed immediately (normalizing negative or non-finite
 * `expires` values to session cookies). Per-origin `localStorage` entries are
 * applied directly to any open page already on that origin, or via a one-shot
 * context init script that runs before document scripts on first top-level
 * visit and removes itself once the origin loads so subsequent reloads or
 * logouts are not overwritten.
 *
 * **Gotchas**
 *
 * One-shot init scripts for unvisited origins are scoped to the layer's
 * lifetime and are removed if the layer scope closes before those origins are
 * visited; cookies and already-hydrated origins persist in the context.
 *
 * **Example** (Capturing and re-hydrating authenticated storage state)
 *
 * ```ts
 * import { Effect } from "effect"
 * import { BrowserContext, Page } from "kurogo"
 *
 * const program = Effect.gen(function*() {
 *   const state = yield* BrowserContext.storageState.pipe(
 *     BrowserContext.withNew({ baseUrl: "http://localhost:3000" })
 *   )
 *
 *   yield* Page.goto("/account").pipe(
 *     Page.withNew,
 *     Effect.provide(BrowserContext.layerStorageState(state)),
 *     BrowserContext.withNew({ baseUrl: "http://localhost:3000" })
 *   )
 * })
 * ```
 *
 * @see {@link storageState}
 * @see {@link ContextOptions}
 *
 * @stability experimental
 * @category layers
 * @since 0.1.0
 */
export const layerStorageState = (
  state: StorageState
): Layer.Layer<never, BrowserError.BrowserError, BrowserContext> =>
  Layer.effectDiscard(
    Effect.flatMap(BrowserContext, (context) => InternalDrivers.getContextDriver(context).applyStorageState(state))
  )
