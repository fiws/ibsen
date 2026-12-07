/**
 * Scoped browser page (tab) service, lifecycle layers, main-frame operations,
 * multi-tab management, and race-free event and popup combinators.
 *
 * Every page acquisition API ({@link layer}, {@link layerIsolated},
 * {@link layerGoto}, {@link withNew}, {@link withIsolated}, {@link withPage},
 * {@link inTab}, {@link withPopup}) co-provides both {@link Page} and
 * {@link Frame.Frame} (initially bound to the page's main frame), so tab-level
 * `Page.*` operations and frame/locator `Frame.*` / `Locator.*` operations
 * compose without manual handle threading.
 *
 * @stability experimental
 * @since 0.1.0
 */
import * as Context from "effect/Context"
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Function from "effect/Function"
import type * as Headers from "effect/http/Headers"
import type * as HttpMethod from "effect/http/HttpMethod"
import * as Inspectable from "effect/Inspectable"
import * as Layer from "effect/Layer"
import * as LayerMap from "effect/LayerMap"
import * as Option from "effect/Option"
import * as Predicate from "effect/Predicate"
import type * as Redacted from "effect/Redacted"
import * as Schema from "effect/Schema"
import * as Scope from "effect/Scope"
import * as Stream from "effect/Stream"
import type * as Types from "effect/Types"
import type * as Browser from "./Browser.ts"
import type * as BrowserContext from "./BrowserContext.ts"
import * as BrowserError from "./BrowserError.ts"
import type * as Download from "./Download.ts"
import type * as FileChooser from "./FileChooser.ts"
import type * as Frame from "./Frame.ts"
import type * as Intercept from "./Intercept.ts"
import * as InternalChannel from "./internal/channel.ts"
import * as InternalDrivers from "./internal/drivers.ts"
import * as InternalErrors from "./internal/errors.ts"
import * as InternalServices from "./internal/services.ts"
import * as InternalStepRecorder from "./internal/stepRecorder.ts"
import type * as Locator from "./Locator.ts"

/**
 * Runtime type identifier for {@link Page} instances.
 *
 * @stability experimental
 * @category type IDs
 * @since 0.1.0
 */
export const TypeId = InternalServices.PageTypeId

/**
 * HTTP header input accepted by {@link setExtraHeaders},
 * {@link BrowserContext.ContextOptions.extraHeaders}, and `Intercept` header
 * overrides, supporting `Redacted<string>` values for secret credentials.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export type HeadersInput =
  | Headers.Input
  | Readonly<
    Record<
      string,
      | string
      | Redacted.Redacted<string>
      | ReadonlyArray<string | Redacted.Redacted<string>>
      | undefined
    >
  >
  | Iterable<readonly [string, string | Redacted.Redacted<string>]>

/**
 * Viewport dimensions and device metrics for a {@link Page} or
 * {@link BrowserContext.BrowserContext}.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export interface Viewport {
  readonly width: number
  readonly height: number
  readonly deviceScaleFactor?: number | undefined
  readonly isMobile?: boolean | undefined
  readonly hasTouch?: boolean | undefined
}

/**
 * Console log entry emitted by a page.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export interface ConsoleMessage {
  readonly type: string
  readonly text: string
  readonly args: ReadonlyArray<unknown>
  readonly location?: {
    readonly url: string
    readonly lineNumber: number
    readonly columnNumber: number
  } | undefined
}

/**
 * Uncaught JavaScript exception emitted by a page.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export interface PageErrorEvent {
  readonly message: string
  readonly stack?: string | undefined
  readonly timestamp: number
}

/**
 * Outgoing HTTP request observed on a page.
 *
 * **Gotchas**
 *
 * On WebDriver BiDi (`Firefox`), `network.beforeRequestSent` events do not
 * include request body bytes, so `postData` is always `Option.none()`.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export interface NetworkRequest {
  readonly requestId: Intercept.RequestId
  readonly url: string
  readonly method: HttpMethod.HttpMethod | (string & {})
  readonly headers: Headers.Headers
  readonly resourceType: Intercept.ResourceType
  readonly postData: Option.Option<string>
  readonly frameId: Frame.FrameId
}

/**
 * HTTP response observed on a page.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export interface NetworkResponse {
  readonly requestId: Intercept.RequestId
  readonly url: string
  readonly status: number
  readonly statusText: string
  readonly ok: boolean
  readonly headers: Headers.Headers
  readonly fromCache: boolean
  readonly body: Effect.Effect<Uint8Array, BrowserError.BrowserError>
}

/**
 * Immutable snapshot describing an open {@link Page}.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export interface PageInfo {
  readonly id: Frame.FrameId
  readonly url: string
  readonly title: string
}

/**
 * Mapping from {@link PageEventKind} names to the payload emitted by
 * {@link events}, {@link subscribe}, and {@link expectEvent}.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export interface PageEventMap {
  readonly console: ConsoleMessage
  readonly pageError: PageErrorEvent
  readonly request: NetworkRequest
  readonly response: NetworkResponse
  /** Popups opened by this page; lifetime is tied to the parent `BrowserContext`. */
  readonly popup: Page
  /** File downloads initiated by this page or its frames. */
  readonly download: Download.Download
  /** Native file chooser dialogs intercepted on this page or its frames. */
  readonly fileChooser: FileChooser.FileChooser
}

/**
 * Discriminant naming a page event stream accepted by {@link events},
 * {@link subscribe}, {@link layerOnEvent}, and {@link expectEvent}.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export type PageEventKind = keyof PageEventMap

/**
 * Opaque handle for a scoped browser tab.
 *
 * **Details**
 *
 * Interact with pages through module-level accessors in `Page`, `Frame`,
 * `Locator`, `Keyboard`, `Mouse`, `Intercept`, and `Dialog`. Capture the
 * ambient handle with `yield* Page.Page` and re-provide it later with
 * {@link withPage}.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export interface Page extends Inspectable.Inspectable {
  readonly [TypeId]: typeof TypeId
}

/**
 * Service tag for the active {@link Page}.
 *
 * @stability experimental
 * @category services
 * @since 0.1.0
 */
export const Page: Context.Service<Page, Page> = InternalServices.Page

/**
 * Returns whether a value is a {@link Page}.
 *
 * @stability experimental
 * @category guards
 * @since 0.1.0
 */
export const isPage = (u: unknown): u is Page => Predicate.hasProperty(u, TypeId)

/**
 * Runtime type identifier for {@link Tabs} instances.
 *
 * @stability experimental
 * @category type IDs
 * @since 0.1.0
 */
export const TabsTypeId = "~kurogo/Page/Tabs" as const

const TabsLayerMapSymbol = Symbol.for("kurogo/Page/Tabs/layerMap")

interface TabsInternal extends Tabs {
  readonly [TabsLayerMapSymbol]: LayerMap.LayerMap<string, Page | Frame.Frame, BrowserError.BrowserError>
}

const TabsProto: object = {
  ...Inspectable.BaseProto,
  toJSON(): unknown {
    return { _id: "kurogo/Page/Tabs" }
  }
}

/**
 * Opaque scoped registry of named tabs managed by {@link makeTabs},
 * {@link layerTabs}, or {@link withTabs}, accessed via {@link inTab} and
 * reset via {@link invalidateTab}.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export interface Tabs extends Inspectable.Inspectable {
  readonly [TabsTypeId]: typeof TabsTypeId
}

/**
 * Service tag for the named-tab registry provided by {@link layerTabs} or
 * {@link withTabs}.
 *
 * @stability experimental
 * @category services
 * @since 0.1.0
 */
export const Tabs: Context.Service<Tabs, Tabs> = Context.Service<Tabs>("kurogo/Page/Tabs")

/**
 * Returns whether a value is a {@link Tabs} registry.
 *
 * @stability experimental
 * @category guards
 * @since 0.1.0
 */
export const isTabs = (u: unknown): u is Tabs => Predicate.hasProperty(u, TabsTypeId)

/**
 * Provides a specific {@link Page} handle together with its main
 * {@link Frame.Frame} to an effect.
 *
 * @see {@link withNew} for opening a fresh scoped tab in the ambient context
 * @see {@link Frame.withFrame} for swapping only {@link Frame.Frame}
 *
 * @stability experimental
 * @category combinators
 * @since 0.1.0
 */
export const withPage: {
  (page: Page): <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, Exclude<R, Page | Frame.Frame>>
  <A, E, R>(effect: Effect.Effect<A, E, R>, page: Page): Effect.Effect<A, E, Exclude<R, Page | Frame.Frame>>
} = Function.dual(
  2,
  <A, E, R>(effect: Effect.Effect<A, E, R>, page: Page): Effect.Effect<A, E, Exclude<R, Page | Frame.Frame>> =>
    InternalDrivers.providePageAndFrame(effect, page)
)

const openPageInContext: Effect.Effect<
  Page,
  BrowserError.BrowserError,
  BrowserContext.BrowserContext | Scope.Scope
> = Effect.flatMap(
  InternalServices.BrowserContext,
  (ctx) => InternalDrivers.getContextDriver(ctx).newPage
)

/**
 * Layer that opens a scoped blank (`about:blank`) {@link Page} in the ambient
 * {@link BrowserContext.BrowserContext} and co-provides {@link Page} and
 * {@link Frame.Frame}.
 *
 * **When to use**
 *
 * Use as the standard page layer so policy layers (`Intercept.layer`,
 * `Dialog.layer`, {@link layerInitScript}) can attach before navigation.
 *
 * @see {@link layerIsolated} for a page in its own incognito context
 * @see {@link layerGoto} to open and immediately navigate to a URL
 *
 * @stability experimental
 * @category layers
 * @since 0.1.0
 */
export const layer: Layer.Layer<Page | Frame.Frame, BrowserError.BrowserError, BrowserContext.BrowserContext> = Layer
  .effectContext(
    Effect.map(openPageInContext, (page) => InternalDrivers.makePageAndFrameContext(page))
  )

/**
 * Layer that creates an isolated incognito context and opens a scoped blank
 * {@link Page} in it from the ambient {@link Browser.Browser}, co-providing
 * {@link Page} and {@link Frame.Frame}.
 *
 * @see {@link withIsolated} for the `Effect` combinator variant
 * @see {@link layer} for opening a page in an existing {@link BrowserContext.BrowserContext}
 *
 * @stability experimental
 * @category layers
 * @since 0.1.0
 */
export const layerIsolated = (
  options?: BrowserContext.ContextOptions | undefined
): Layer.Layer<Page | Frame.Frame, BrowserError.BrowserError, Browser.Browser> =>
  Layer.effectContext(
    Effect.flatMap(InternalServices.Browser, (browser) =>
      Effect.map(
        InternalDrivers.getBrowserDriver(browser).newPage(options),
        InternalDrivers.makePageAndFrameContext
      ))
  )

/**
 * Layer that opens a scoped {@link Page} in the ambient
 * {@link BrowserContext.BrowserContext}, navigates to `targetUrl`, and
 * co-provides {@link Page} and {@link Frame.Frame}.
 *
 * **Gotchas**
 *
 * Because navigation happens before downstream layers build, use {@link layer}
 * with a subsequent {@link goto} when registering interceptors, dialog
 * handlers, or init scripts that must observe the initial navigation.
 *
 * @see {@link layer} for opening a blank page before navigation
 *
 * @stability experimental
 * @category layers
 * @since 0.1.0
 */
export const layerGoto = (
  targetUrl: string,
  options?: {
    readonly waitUntil?: Frame.WaitUntil | undefined
    readonly referer?: string | undefined
  }
): Layer.Layer<Page | Frame.Frame, BrowserError.BrowserError, BrowserContext.BrowserContext> =>
  Layer.effectContext(
    Effect.gen(function*() {
      const page = yield* openPageInContext
      yield* InternalDrivers.getPageDriver(page).goto(targetUrl, options)
      return InternalDrivers.makePageAndFrameContext(page)
    })
  )

/**
 * Opens a scoped blank {@link Page} in the ambient
 * {@link BrowserContext.BrowserContext}, co-provides {@link Page} and
 * {@link Frame.Frame} to `effect`, and closes the tab when `effect` exits.
 *
 * @see {@link layer} for the `Layer` variant
 * @see {@link withIsolated} to also create an isolated incognito context
 *
 * @stability experimental
 * @category combinators
 * @since 0.1.0
 */
export const withNew = <A, E, R>(
  effect: Effect.Effect<A, E, R>
): Effect.Effect<A, E | BrowserError.BrowserError, BrowserContext.BrowserContext | Exclude<R, Page | Frame.Frame>> =>
  InternalDrivers.withScopedResource(
    openPageInContext,
    (page) => InternalDrivers.providePageAndFrame(effect, page)
  )

/**
 * Creates an isolated incognito context and opens a scoped blank {@link Page}
 * from the ambient {@link Browser.Browser}, co-provides {@link Page} and
 * {@link Frame.Frame} to `effect`, and closes both when `effect` exits.
 *
 * **Example** (Running an automation workflow in an isolated page)
 *
 * ```ts
 * import { Effect } from "effect"
 * import { Locator, Page } from "kurogo"
 *
 * const program = Effect.gen(function*() {
 *   yield* Page.goto("/login")
 *   yield* Locator.fill(Locator.label("Email"), "ada@example.com")
 *   yield* Locator.click(Locator.role("button", { name: "Sign in" }))
 *   return yield* Page.url
 * }).pipe(Page.withIsolated({ baseUrl: "http://localhost:3000" }))
 * ```
 *
 * @see {@link layerIsolated} for the `Layer` variant
 * @see {@link withNew} to open a tab in an existing {@link BrowserContext.BrowserContext}
 *
 * @stability experimental
 * @category combinators
 * @since 0.1.0
 */
export const withIsolated: {
  (
    options?: BrowserContext.ContextOptions | undefined
  ): <A, E, R>(
    effect: Effect.Effect<A, E, R>
  ) => Effect.Effect<A, E | BrowserError.BrowserError, Browser.Browser | Exclude<R, Page | Frame.Frame>>
  <A, E, R>(
    effect: Effect.Effect<A, E, R>,
    options?: BrowserContext.ContextOptions | undefined
  ): Effect.Effect<A, E | BrowserError.BrowserError, Browser.Browser | Exclude<R, Page | Frame.Frame>>
} = Function.dual(
  (args) => Effect.isEffect(args[0]),
  <A, E, R>(
    effect: Effect.Effect<A, E, R>,
    options?: BrowserContext.ContextOptions | undefined
  ): Effect.Effect<A, E | BrowserError.BrowserError, Browser.Browser | Exclude<R, Page | Frame.Frame>> =>
    InternalDrivers.withScopedResource(
      Effect.flatMap(
        InternalServices.Browser,
        (browser) => InternalDrivers.getBrowserDriver(browser).newPage(options)
      ),
      (page) => InternalDrivers.providePageAndFrame(effect, page)
    )
)

/**
 * Creates a scoped {@link Tabs} registry backed by a `LayerMap` (with
 * `idleTimeToLive: Duration.infinity`) in the ambient
 * {@link BrowserContext.BrowserContext}, closing all opened tabs when the
 * owning `Scope` closes.
 *
 * @see {@link layerTabs} for the `Layer` variant
 * @see {@link withTabs} to scope the registry around a single effect
 * @see {@link inTab} to run an effect inside a named tab
 * @see {@link invalidateTab} to dispose and recreate a named tab
 *
 * @stability experimental
 * @category constructors
 * @since 0.1.0
 */
export const makeTabs: Effect.Effect<Tabs, never, BrowserContext.BrowserContext | Scope.Scope> = Effect.map(
  LayerMap.make((_name: string) => Layer.fresh(layer), { idleTimeToLive: Duration.infinity }),
  (layerMap): Tabs =>
    Object.assign(Object.create(TabsProto), {
      [TabsTypeId]: TabsTypeId,
      [TabsLayerMapSymbol]: layerMap
    })
)

/**
 * Layer that creates a scoped {@link Tabs} registry in the ambient
 * {@link BrowserContext.BrowserContext} and closes all opened tabs when the
 * layer scope closes.
 *
 * @see {@link makeTabs} for the scoped `Effect` variant
 * @see {@link withTabs} to scope the registry around a single effect
 *
 * @stability experimental
 * @category layers
 * @since 0.1.0
 */
export const layerTabs: Layer.Layer<Tabs, never, BrowserContext.BrowserContext> = Layer.effect(Tabs, makeTabs)

/**
 * Provides a scoped {@link Tabs} registry backed by a `LayerMap` (with
 * `idleTimeToLive: Duration.infinity`) in the ambient
 * {@link BrowserContext.BrowserContext}, closing all opened tabs when `effect`
 * exits.
 *
 * **When to use**
 *
 * Use with {@link inTab} to switch between multiple named tabs sharing cookies
 * and storage within the same browser context.
 *
 * **Example** (Switching between two named tabs in the same browser context)
 *
 * ```ts
 * import { Effect } from "effect"
 * import { Locator, Page } from "kurogo"
 *
 * const program = Effect.gen(function*() {
 *   yield* Page.goto("/editor").pipe(Page.inTab("editor"))
 *   yield* Page.goto("/preview").pipe(Page.inTab("preview"))
 *
 *   yield* Locator.fill(Locator.label("Title"), "Hello").pipe(Page.inTab("editor"))
 *   return yield* Page.reload().pipe(
 *     Effect.andThen(Locator.innerText(Locator.role("heading"))),
 *     Page.inTab("preview")
 *   )
 * }).pipe(Page.withTabs)
 * ```
 *
 * @see {@link makeTabs} for the scoped `Effect` variant
 * @see {@link layerTabs} for the `Layer` variant
 * @see {@link inTab} to run an effect inside a named tab
 * @see {@link invalidateTab} to dispose and recreate a named tab
 *
 * @stability experimental
 * @category combinators
 * @since 0.1.0
 */
export const withTabs = <A, E, R>(
  effect: Effect.Effect<A, E, R>
): Effect.Effect<A, E, BrowserContext.BrowserContext | Exclude<R, Tabs>> =>
  InternalDrivers.withScopedResource(
    makeTabs,
    (tabs) => Effect.provideService(effect, Tabs, tabs)
  )

/**
 * Runs `effect` inside the named tab `name` from the ambient {@link Tabs}
 * registry, lazily opening a new tab on first access and reusing it on
 * subsequent calls until invalidated with {@link invalidateTab} or the owning
 * registry scope closes.
 *
 * @see {@link withTabs} to scope the named-tab registry
 * @see {@link invalidateTab} to close and evict a cached tab
 *
 * @stability experimental
 * @category combinators
 * @since 0.1.0
 */
export const inTab: {
  (
    name: string
  ): <A, E, R>(
    effect: Effect.Effect<A, E, R>
  ) => Effect.Effect<A, E | BrowserError.BrowserError, Tabs | Exclude<R, Page | Frame.Frame>>
  <A, E, R>(
    effect: Effect.Effect<A, E, R>,
    name: string
  ): Effect.Effect<A, E | BrowserError.BrowserError, Tabs | Exclude<R, Page | Frame.Frame>>
} = Function.dual(
  2,
  <A, E, R>(
    effect: Effect.Effect<A, E, R>,
    name: string
  ): Effect.Effect<A, E | BrowserError.BrowserError, Tabs | Exclude<R, Page | Frame.Frame>> =>
    Effect.flatMap(Tabs, (tabs) => Effect.provide(effect, (tabs as TabsInternal)[TabsLayerMapSymbol].get(name)))
)

/**
 * Disposes the cached tab for `name` in the ambient {@link Tabs} registry so
 * the next {@link inTab} call opens a fresh tab.
 *
 * @see {@link inTab} to access a named tab
 * @see {@link makeTabs} to construct a scoped {@link Tabs} registry
 *
 * @stability experimental
 * @category accessors
 * @since 0.1.0
 */
export const invalidateTab = (name: string): Effect.Effect<void, never, Tabs> =>
  Effect.flatMap(Tabs, (tabs) => (tabs as TabsInternal)[TabsLayerMapSymbol].invalidate(name))

/**
 * Retrieves the main-frame identifier of the {@link Page} service in context.
 *
 * @stability experimental
 * @category accessors
 * @since 0.1.0
 */
export const id: Effect.Effect<Frame.FrameId, never, Page> = Effect.map(
  Page,
  (page) => InternalDrivers.getPageDriver(page).id
)

/**
 * Retrieves the owning {@link BrowserContext.BrowserContext} of the
 * {@link Page} service in context.
 *
 * @stability experimental
 * @category accessors
 * @since 0.1.0
 */
export const context: Effect.Effect<BrowserContext.BrowserContext, never, Page> = Effect.map(
  Page,
  (page) => InternalDrivers.getPageDriver(page).context
)

/**
 * Retrieves the main {@link Frame.Frame} handle of the {@link Page} service in
 * context.
 *
 * @stability experimental
 * @category accessors
 * @since 0.1.0
 */
export const mainFrame: Effect.Effect<Frame.Frame, never, Page> = Effect.map(
  Page,
  (page) => InternalDrivers.getPageDriver(page).mainFrame
)

/**
 * Lists immutable {@link Frame.FrameInfo} snapshots for all frames in the
 * {@link Page} service in context.
 *
 * @stability experimental
 * @category accessors
 * @since 0.1.0
 */
export const frames: Effect.Effect<ReadonlyArray<Frame.FrameInfo>, BrowserError.BrowserError, Page> = Effect.flatMap(
  Page,
  (page) =>
    Effect.flatMap(
      InternalDrivers.getPageDriver(page).frames,
      (allFrames) => Effect.forEach(allFrames, InternalDrivers.frameToInfo)
    )
)

// --- Main-frame document, navigation & evaluation ops ---

/**
 * Retrieves the current top-level URL of the {@link Page} service in context.
 *
 * @stability experimental
 * @category accessors
 * @since 0.1.0
 */
export const url: Effect.Effect<string, BrowserError.BrowserError, Page> = Effect.flatMap(
  Page,
  (page) => InternalDrivers.getPageDriver(page).url
)

/**
 * Retrieves the document title of the {@link Page} service in context.
 *
 * @stability experimental
 * @category accessors
 * @since 0.1.0
 */
export const title: Effect.Effect<string, BrowserError.BrowserError, Page> = Effect.flatMap(
  Page,
  (page) => InternalDrivers.getPageDriver(page).title
)

/**
 * Retrieves the serialized HTML document content of the {@link Page} service
 * in context.
 *
 * @stability experimental
 * @category accessors
 * @since 0.1.0
 */
export const content: Effect.Effect<string, BrowserError.BrowserError, Page> = Effect.flatMap(
  Page,
  (page) => InternalDrivers.getPageDriver(page).content
)

/**
 * Navigates the main frame of the {@link Page} service in context to
 * `targetUrl`.
 *
 * @stability experimental
 * @category accessors
 * @since 0.1.0
 */
export const goto = (
  targetUrl: string,
  options?: {
    readonly waitUntil?: Frame.WaitUntil | undefined
    readonly referer?: string | undefined
  }
): Effect.Effect<Option.Option<Frame.NavigationResponse>, BrowserError.BrowserError, Page> =>
  InternalStepRecorder.withRecord(
    Effect.flatMap(Page, (page) => InternalDrivers.getPageDriver(page).goto(targetUrl, options)),
    () => `Page.goto ${JSON.stringify(targetUrl)}`
  )

/**
 * Replaces the HTML document content of the main frame of the {@link Page}
 * service in context.
 *
 * @stability experimental
 * @category accessors
 * @since 0.1.0
 */
export const setContent = (
  html: string,
  options?: {
    readonly waitUntil?: Frame.WaitUntil | undefined
  }
): Effect.Effect<void, BrowserError.BrowserError, Page> =>
  InternalStepRecorder.withRecord(
    Effect.flatMap(Page, (page) => InternalDrivers.getPageDriver(page).setContent(html, options)),
    () => "Page.setContent"
  )

/**
 * Waits until the main frame of the {@link Page} service in context reaches the
 * given load state.
 *
 * @stability experimental
 * @category accessors
 * @since 0.1.0
 */
export const waitForLoadState = (
  state?: Frame.WaitUntil | undefined
): Effect.Effect<void, BrowserError.BrowserError, Page> =>
  InternalStepRecorder.withRecord(
    Effect.flatMap(Page, (page) => InternalDrivers.getPageDriver(page).waitForLoadState(state)),
    () => `Page.waitForLoadState(${state ?? "load"})`
  )

/**
 * Waits until the URL of the main frame of the {@link Page} service in context
 * matches `matcher`.
 *
 * @stability experimental
 * @category accessors
 * @since 0.1.0
 */
export const waitForUrl = (
  matcher: string | RegExp | ((url: URL) => boolean),
  options?: {
    readonly waitUntil?: Frame.WaitUntil | undefined
  }
): Effect.Effect<string, BrowserError.BrowserError, Page> =>
  InternalStepRecorder.withRecord(
    Effect.flatMap(Page, (page) => InternalDrivers.getPageDriver(page).waitForUrl(matcher, options)),
    () => `Page.waitForUrl(${InternalDrivers.formatUrlMatcher(matcher)})`
  )

/**
 * Evaluates a JavaScript function in the main frame of the {@link Page} service
 * in context, optionally decoding the JSON result with a `Schema`.
 *
 * **Details**
 *
 * When the first argument is a `Schema` (including `Schema.Class`), the value
 * returned by `fn` is decoded with `Schema.toCodecJson(schema)`. Otherwise `fn`
 * is evaluated directly and its awaited result is returned.
 *
 * **Example** (Decoding a structured summary from the page DOM)
 *
 * ```ts
 * import { Schema } from "effect"
 * import { Page } from "kurogo"
 *
 * const PageSummary = Schema.Struct({
 *   title: Schema.String,
 *   linkCount: Schema.Int
 * })
 *
 * const summary = Page.evaluate(PageSummary, () => ({
 *   title: document.title,
 *   linkCount: document.querySelectorAll("a").length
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
  ): Effect.Effect<S["Type"], BrowserError.BrowserError | Schema.SchemaError, Page | S["DecodingServices"]>
  <Args extends ReadonlyArray<unknown>, R>(
    fn: (...args: Types.NoInfer<Args>) => R | Promise<R>,
    ...args: Args
  ): Effect.Effect<Awaited<R>, BrowserError.BrowserError, Page>
} = ((...args: Array<any>) => {
  if (Schema.isSchema(args[0])) {
    const [schema, fn, ...rest] = args
    return Effect.flatMap(Page, (page) => InternalDrivers.getPageDriver(page).evaluateSchema(schema, fn, ...rest))
  }
  const [fn, ...rest] = args
  return Effect.flatMap(Page, (page) => InternalDrivers.getPageDriver(page).evaluate(fn, ...rest))
}) as any

/**
 * Polls until `fn` returns a truthy value in the main frame of the {@link Page}
 * service in context and resolves with that value.
 *
 * @stability experimental
 * @category accessors
 * @since 0.1.0
 */
export const waitForFunction = <Args extends ReadonlyArray<unknown>, R>(
  fn: (...args: Types.NoInfer<Args>) => R | Promise<R>,
  ...args: Args
  // oxlint-disable-next-line effect/no-bigint-literals -- type-level literal only
): Effect.Effect<NonNullable<Exclude<Awaited<R>, false | 0 | 0n | "">>, BrowserError.BrowserError, Page> =>
  InternalStepRecorder.withRecord(
    Effect.flatMap(Page, (page) => InternalDrivers.getPageDriver(page).waitForFunction(fn, ...args)),
    () => "Page.waitForFunction"
  )

// --- Tab-level history, emulation, scripts & capture ---

/**
 * Reloads the {@link Page} service in context.
 *
 * @stability experimental
 * @category accessors
 * @since 0.1.0
 */
export const reload = (options?: {
  readonly waitUntil?: Frame.WaitUntil | undefined
  readonly ignoreCache?: boolean | undefined
}): Effect.Effect<Option.Option<Frame.NavigationResponse>, BrowserError.BrowserError, Page> =>
  InternalStepRecorder.withRecord(
    Effect.flatMap(Page, (page) => InternalDrivers.getPageDriver(page).reload(options)),
    () => "Page.reload"
  )

/**
 * Navigates one entry backward in session history on the {@link Page} service
 * in context.
 *
 * @stability experimental
 * @category accessors
 * @since 0.1.0
 */
export const goBack = (options?: {
  readonly waitUntil?: Frame.WaitUntil | undefined
}): Effect.Effect<Option.Option<Frame.NavigationResponse>, BrowserError.BrowserError, Page> =>
  InternalStepRecorder.withRecord(
    Effect.flatMap(Page, (page) => InternalDrivers.getPageDriver(page).goBack(options)),
    () => "Page.goBack"
  )

/**
 * Navigates one entry forward in session history on the {@link Page} service
 * in context.
 *
 * @stability experimental
 * @category accessors
 * @since 0.1.0
 */
export const goForward = (options?: {
  readonly waitUntil?: Frame.WaitUntil | undefined
}): Effect.Effect<Option.Option<Frame.NavigationResponse>, BrowserError.BrowserError, Page> =>
  InternalStepRecorder.withRecord(
    Effect.flatMap(Page, (page) => InternalDrivers.getPageDriver(page).goForward(options)),
    () => "Page.goForward"
  )

/**
 * Sets the viewport dimensions and device metrics on the {@link Page} service
 * in context.
 *
 * @stability experimental
 * @category accessors
 * @since 0.1.0
 */
export const setViewport = (viewport: Viewport): Effect.Effect<void, BrowserError.BrowserError, Page> =>
  InternalStepRecorder.withRecord(
    Effect.flatMap(Page, (page) => InternalDrivers.getPageDriver(page).setViewport(viewport)),
    () => `Page.setViewport(${viewport.width}x${viewport.height})`
  )

/**
 * Sets extra HTTP headers sent with every request on the {@link Page} service
 * in context.
 *
 * @stability experimental
 * @category accessors
 * @since 0.1.0
 */
export const setExtraHeaders = (headers: HeadersInput): Effect.Effect<void, BrowserError.BrowserError, Page> =>
  InternalStepRecorder.withRecord(
    Effect.flatMap(Page, (page) => InternalDrivers.getPageDriver(page).setExtraHeaders(headers)),
    () => "Page.setExtraHeaders"
  )

/**
 * Layer that registers an init script on the {@link Page} service in context
 * to run before document scripts on every new document, removing it when the
 * layer scope closes.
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
): Layer.Layer<never, BrowserError.BrowserError, Page> =>
  Layer.effectDiscard(
    Effect.flatMap(Page, (page) => InternalDrivers.getPageDriver(page).addInitScript(fn, ...args))
  )

/**
 * Registers an init script on the {@link Page} service in context for the
 * duration of `effect`, removing it when `effect` exits.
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
  ): <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E | BrowserError.BrowserError, Page | R>
  <A, E, R, Args extends ReadonlyArray<unknown>>(
    effect: Effect.Effect<A, E, R>,
    fn: (...args: Types.NoInfer<Args>) => void,
    ...args: Args
  ): Effect.Effect<A, E | BrowserError.BrowserError, Page | R>
} = Function.dual(
  (args) => Effect.isEffect(args[0]),
  <A, E, R, Args extends ReadonlyArray<unknown>>(
    effect: Effect.Effect<A, E, R>,
    fn: (...args: Types.NoInfer<Args>) => void,
    ...args: Args
  ): Effect.Effect<A, E | BrowserError.BrowserError, Page | R> =>
    InternalDrivers.withScopedRegistration(
      Effect.flatMap(Page, (page) => InternalDrivers.getPageDriver(page).addInitScript(fn, ...args)),
      effect
    )
)

/**
 * Captures a screenshot of the {@link Page} service in context.
 *
 * **Details**
 *
 * `quality` applies to lossy formats (`"jpeg"` / `"webp"`) on a `0`–`100`
 * scale. `omitBackground` is backend-dependent and may fail with
 * {@link BrowserError.UnsupportedError} when unsupported. To capture a single
 * element, use `Locator.screenshot`.
 *
 * @stability experimental
 * @category accessors
 * @since 0.1.0
 */
export const screenshot = (options?: {
  readonly format?: "png" | "jpeg" | "webp" | undefined
  readonly quality?: number | undefined
  readonly fullPage?: boolean | undefined
  readonly clip?: Locator.BoundingBox | undefined
  readonly omitBackground?: boolean | undefined
}): Effect.Effect<Uint8Array, BrowserError.BrowserError, Page> =>
  Effect.flatMap(Page, (page) => InternalDrivers.getPageDriver(page).screenshot(options))

/**
 * Renders the {@link Page} service in context as a PDF document.
 *
 * **Details**
 *
 * Paper dimensions (`paperWidth`, `paperHeight`) and margins (`marginTop`,
 * `marginBottom`, `marginLeft`, `marginRight`) are specified in inches.
 *
 * @stability experimental
 * @category accessors
 * @since 0.1.0
 */
export const pdf = (options?: {
  readonly landscape?: boolean | undefined
  readonly printBackground?: boolean | undefined
  readonly scale?: number | undefined
  readonly paperWidth?: number | undefined
  readonly paperHeight?: number | undefined
  readonly marginTop?: number | undefined
  readonly marginBottom?: number | undefined
  readonly marginLeft?: number | undefined
  readonly marginRight?: number | undefined
  readonly pageRanges?: string | undefined
  readonly preferCSSPageSize?: boolean | undefined
}): Effect.Effect<Uint8Array, BrowserError.BrowserError, Page> =>
  Effect.flatMap(Page, (page) => InternalDrivers.getPageDriver(page).pdf(options))

/**
 * Brings the tab for the {@link Page} service in context to the front.
 *
 * @stability experimental
 * @category accessors
 * @since 0.1.0
 */
export const bringToFront: Effect.Effect<void, BrowserError.BrowserError, Page> = InternalStepRecorder.withRecord(
  Effect.flatMap(Page, (page) => InternalDrivers.getPageDriver(page).bringToFront),
  () => "Page.bringToFront"
)

// --- Events & popups ---

/**
 * Returns a lazy event stream for `kind` reading from the {@link Page} service
 * in context.
 *
 * @see {@link subscribe} for eager scoped registration before triggering actions
 * @see {@link expectEvent} for race-free single-event waiting
 *
 * @stability experimental
 * @category accessors
 * @since 0.1.0
 */
export const events = <K extends PageEventKind>(
  kind: K
): Stream.Stream<PageEventMap[K], BrowserError.BrowserError, Page> =>
  Stream.unwrap(Effect.map(Page, (page) => InternalDrivers.getPageDriver(page).events(kind)))

/**
 * Eagerly subscribes to page events of `kind` in the current `Scope` on the
 * {@link Page} service in context so events triggered by subsequent actions are
 * never missed.
 *
 * @see {@link events} for lazy stream subscription
 * @see {@link expectEvent} for race-free single-event waiting
 *
 * @stability experimental
 * @category accessors
 * @since 0.1.0
 */
export const subscribe = <K extends PageEventKind>(
  kind: K
): Effect.Effect<
  Stream.Stream<PageEventMap[K], BrowserError.BrowserError>,
  BrowserError.BrowserError,
  Page | Scope.Scope
> => Effect.flatMap(Page, (page) => InternalDrivers.getPageDriver(page).subscribe(kind))

/**
 * Layer that eagerly subscribes to page events of `kind` on the {@link Page}
 * service in context and runs `handler` for each emitted event until the layer
 * scope closes.
 *
 * @see {@link layerConsoleLogger} for forwarding console output to Effect's logger
 * @see {@link layerOnPopup} for handling popups with `Page | Frame` provided
 *
 * @stability experimental
 * @category layers
 * @since 0.1.0
 */
export const layerOnEvent = <K extends PageEventKind, R = never>(
  kind: K,
  handler: (event: PageEventMap[K]) => Effect.Effect<void, never, R>
): Layer.Layer<never, BrowserError.BrowserError, Page | R> =>
  Layer.effectDiscard(
    Effect.gen(function*() {
      const stream = yield* subscribe(kind)
      yield* Stream.runForEach(stream, handler).pipe(
        Effect.ignore,
        Effect.forkScoped({ startImmediately: true })
      )
    })
  )

/**
 * Layer that forwards browser console messages from the ambient {@link Page} to
 * Effect's structured logger.
 *
 * @see {@link layerOnEvent} for custom event listeners
 *
 * @stability experimental
 * @category layers
 * @since 0.1.0
 */
export const layerConsoleLogger: Layer.Layer<never, BrowserError.BrowserError, Page> = layerOnEvent(
  "console",
  (msg) => {
    switch (msg.type) {
      case "error":
      case "assert":
        return Effect.logError(msg.text)
      case "warning":
        return Effect.logWarning(msg.text)
      case "debug":
      case "trace":
        return Effect.logDebug(msg.text)
      default:
        return Effect.logInfo(msg.text)
    }
  }
)

/**
 * Subscribes eagerly to page events of `kind` before running `trigger`, and
 * resolves with the first event matching the optional predicate or
 * `Predicate.Refinement`.
 *
 * **When to use**
 *
 * Use to wait for a console message, network request/response, page error,
 * popup, download, or file chooser triggered by an action without race
 * conditions.
 *
 * **Details**
 *
 * Honors `options.timeout`, ambient {@link Browser.DefaultTimeout}, and falls
 * back to the browser's configured `defaultTimeout`, bounding the full
 * triggered wait (subscription, `trigger`, and event delivery). If `trigger`
 * fails, the event subscription is cancelled immediately and `trigger`'s error
 * is propagated.
 *
 * **Example** (Waiting for an API response triggered by a button click)
 *
 * ```ts
 * import { Locator, Page } from "kurogo"
 *
 * const saveResponse = Locator.click(Locator.role("button", { name: "Save" })).pipe(
 *   Page.expectEvent("response", (res) => res.url.includes("/api/save") && res.ok)
 * )
 * ```
 *
 * @see {@link withPopup} for handling a triggered popup with automatic cleanup
 * @see {@link Download.withDownload} for handling a triggered download with automatic cleanup
 * @see {@link FileChooser.withFileChooser} for handling a triggered file chooser with automatic cleanup
 * @see {@link subscribe} for consuming multiple events as a stream
 *
 * @stability experimental
 * @category combinators
 * @since 0.1.0
 */
export const expectEvent: {
  <K extends PageEventKind, B extends PageEventMap[K]>(
    kind: K,
    refinement: Predicate.Refinement<PageEventMap[K], B>,
    options?: { readonly timeout?: Duration.Input | undefined } | undefined
  ): <A, E, R>(
    trigger: Effect.Effect<A, E, R>
  ) => Effect.Effect<B, E | BrowserError.BrowserError, Page | R>
  <K extends PageEventKind>(
    kind: K,
    options: { readonly timeout?: Duration.Input | undefined } | undefined
  ): <A, E, R>(
    trigger: Effect.Effect<A, E, R>
  ) => Effect.Effect<PageEventMap[K], E | BrowserError.BrowserError, Page | R>
  <K extends PageEventKind>(
    kind: K,
    predicate?: Predicate.Predicate<PageEventMap[K]> | undefined,
    options?: { readonly timeout?: Duration.Input | undefined } | undefined
  ): <A, E, R>(
    trigger: Effect.Effect<A, E, R>
  ) => Effect.Effect<PageEventMap[K], E | BrowserError.BrowserError, Page | R>
  <A, E, R, K extends PageEventKind, B extends PageEventMap[K]>(
    trigger: Effect.Effect<A, E, R>,
    kind: K,
    refinement: Predicate.Refinement<PageEventMap[K], B>,
    options?: { readonly timeout?: Duration.Input | undefined } | undefined
  ): Effect.Effect<B, E | BrowserError.BrowserError, Page | R>
  <A, E, R, K extends PageEventKind>(
    trigger: Effect.Effect<A, E, R>,
    kind: K,
    options: { readonly timeout?: Duration.Input | undefined } | undefined
  ): Effect.Effect<PageEventMap[K], E | BrowserError.BrowserError, Page | R>
  <A, E, R, K extends PageEventKind>(
    trigger: Effect.Effect<A, E, R>,
    kind: K,
    predicate?: Predicate.Predicate<PageEventMap[K]> | undefined,
    options?: { readonly timeout?: Duration.Input | undefined } | undefined
  ): Effect.Effect<PageEventMap[K], E | BrowserError.BrowserError, Page | R>
} = Function.dual(
  (args) => Effect.isEffect(args[0]),
  <A, E, R, K extends PageEventKind>(
    trigger: Effect.Effect<A, E, R>,
    kind: K,
    predicateOrOptions?:
      | Predicate.Predicate<PageEventMap[K]>
      | { readonly timeout?: Duration.Input | undefined }
      | undefined,
    maybeOptions?: { readonly timeout?: Duration.Input | undefined } | undefined
  ): Effect.Effect<PageEventMap[K], E | BrowserError.BrowserError, Page | R> => {
    const predicate = typeof predicateOrOptions === "function" ? predicateOrOptions : undefined
    const options = predicateOrOptions !== undefined && typeof predicateOrOptions !== "function"
      ? predicateOrOptions
      : maybeOptions
    return InternalStepRecorder.withRecord(
      Effect.flatMap(Page, (page) => {
        const pageDriver = InternalDrivers.getPageDriver(page)
        return InternalChannel.awaitTriggeredStream({
          subscribe: pageDriver.subscribe(kind),
          trigger,
          closedDescription: `Page closed before "${kind}" event occurred`,
          predicate,
          waitTimeout: {
            operation: `expectEvent("${kind}")`,
            defaultTimeout: pageDriver.defaultTimeout,
            timeout: options?.timeout
          }
        })
      }),
      () => `Page.expectEvent("${kind}")`
    )
  }
)

/**
 * Races `effect` against uncaught JavaScript exceptions emitted on the ambient
 * {@link Page}, interrupting and failing immediately if a `pageError` occurs.
 *
 * **Details**
 *
 * Subscribes eagerly to `"pageError"` before starting `effect`. When `onError`
 * is omitted, fails with {@link BrowserError.EvaluationError}; otherwise fails
 * with the error returned by `onError`.
 *
 * **Example** (Failing immediately on uncaught runtime exceptions)
 *
 * ```ts
 * import { Effect } from "effect"
 * import { Locator, Page } from "kurogo"
 *
 * const strictFlow = Effect.gen(function*() {
 *   yield* Page.goto("/checkout")
 *   yield* Locator.click(Locator.role("button", { name: "Pay now" }))
 * }).pipe(Page.failOnPageError())
 * ```
 *
 * @stability experimental
 * @category combinators
 * @since 0.1.0
 */
export const failOnPageError: {
  <E2 = BrowserError.BrowserError>(
    onError?: ((event: PageErrorEvent) => E2) | undefined
  ): <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E | E2 | BrowserError.BrowserError, Page | R>
  <A, E, R>(
    effect: Effect.Effect<A, E, R>
  ): Effect.Effect<A, E | BrowserError.BrowserError, Page | R>
  <A, E, R, E2>(
    effect: Effect.Effect<A, E, R>,
    onError: (event: PageErrorEvent) => E2
  ): Effect.Effect<A, E | E2 | BrowserError.BrowserError, Page | R>
} = Function.dual(
  (args) => Effect.isEffect(args[0]),
  <A, E, R, E2 = BrowserError.BrowserError>(
    effect: Effect.Effect<A, E, R>,
    onError?: ((event: PageErrorEvent) => E2) | undefined
  ): Effect.Effect<A, E | E2 | BrowserError.BrowserError, Page | R> =>
    Effect.scopedWith((localScope) =>
      Effect.gen(function*() {
        const errorStream = yield* subscribe("pageError").pipe(Scope.provide(localScope))
        const watchPageError: Effect.Effect<never, E2 | BrowserError.BrowserError> = Stream.runHead(errorStream).pipe(
          Effect.flatMap(
            Option.match({
              onNone: () => Effect.never,
              onSome: (event) =>
                Effect.fail(
                  onError !== undefined
                    ? onError(event)
                    : InternalErrors.fromReason(
                      new BrowserError.EvaluationError({
                        text: event.message,
                        stackTrace: event.stack
                      })
                    )
                )
            })
          )
        )
        return yield* Effect.raceFirst(effect, watchPageError)
      })
    )
)

/**
 * Eagerly subscribes to popups on the ambient {@link Page}, executes `trigger`,
 * runs `handler` with {@link Page} and {@link Frame.Frame} bound to the opened
 * popup, and automatically closes the popup when `handler` exits.
 *
 * **Details**
 *
 * Respects `options.timeout` or {@link Browser.DefaultTimeout}. If `trigger`
 * fails or the fiber is interrupted while the popup is opening, any acquired
 * popup is closed cleanly without leaking open tabs.
 *
 * **Example** (Handling an OAuth popup window and auto-closing it)
 *
 * ```ts
 * import { Effect } from "effect"
 * import { Locator, Page } from "kurogo"
 *
 * const authorize = Locator.click(Locator.role("button", { name: "Sign in with SSO" })).pipe(
 *   Page.withPopup(
 *     Effect.gen(function*() {
 *       yield* Locator.click(Locator.role("button", { name: "Approve" }))
 *       return yield* Page.url
 *     })
 *   )
 * )
 * ```
 *
 * @see {@link layerOnPopup} for handling background popups declaratively
 * @see {@link expectEvent} for waiting on arbitrary page events
 *
 * @stability experimental
 * @category combinators
 * @since 0.1.0
 */
export const withPopup: {
  <B, E2, R2>(
    handler: Effect.Effect<B, E2, R2>,
    options?: { readonly timeout?: Duration.Input | undefined }
  ): <A, E, R>(
    trigger: Effect.Effect<A, E, R>
  ) => Effect.Effect<B, E | E2 | BrowserError.BrowserError, Page | R | Exclude<R2, Page | Frame.Frame>>
  <A, E, R, B, E2, R2>(
    trigger: Effect.Effect<A, E, R>,
    handler: Effect.Effect<B, E2, R2>,
    options?: { readonly timeout?: Duration.Input | undefined }
  ): Effect.Effect<B, E | E2 | BrowserError.BrowserError, Page | R | Exclude<R2, Page | Frame.Frame>>
} = Function.dual(
  (args) => Effect.isEffect(args[1]),
  <A, E, R, B, E2, R2>(
    trigger: Effect.Effect<A, E, R>,
    handler: Effect.Effect<B, E2, R2>,
    options?: { readonly timeout?: Duration.Input | undefined }
  ): Effect.Effect<B, E | E2 | BrowserError.BrowserError, Page | R | Exclude<R2, Page | Frame.Frame>> =>
    Effect.uninterruptibleMask((restore) =>
      Effect.gen(function*() {
        const parentPage = yield* Page
        const pageDriver = InternalDrivers.getPageDriver(parentPage)
        const popup = yield* restore(
          InternalChannel.awaitTriggeredQueue({
            subscribeQueue: pageDriver.subscribePopupQueue,
            trigger,
            closedDescription: "Page closed before popup opened",
            operation: "withPopup",
            defaultTimeout: pageDriver.defaultTimeout,
            timeout: options?.timeout,
            onDiscard: (p) => InternalDrivers.getPageDriver(p).close.pipe(Effect.ignore)
          })
        )
        return yield* restore(InternalDrivers.providePageAndFrame(handler, popup)).pipe(
          Effect.ensuring(InternalDrivers.getPageDriver(popup).close.pipe(Effect.ignore))
        )
      })
    )
)

/**
 * Layer that listens for popups opened by the ambient {@link Page} and runs
 * `handler` with {@link Page} and {@link Frame.Frame} bound to each popup.
 *
 * @see {@link withPopup} for handling a single triggered popup with automatic cleanup
 *
 * @stability experimental
 * @category layers
 * @since 0.1.0
 */
export const layerOnPopup = <R = never>(
  handler: Effect.Effect<void, never, R>
): Layer.Layer<never, BrowserError.BrowserError, Page | Exclude<R, Page | Frame.Frame>> =>
  layerOnEvent("popup", (popup) => InternalDrivers.providePageAndFrame(handler, popup))
