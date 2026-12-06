/**
 * Opens `effect/ui` {@link Case.Case} entries served by `DevToolsVite`'s
 * `/__workbench/` page and returns a full {@link Play.Play} cursor once the
 * workbench commits the mounted case.
 *
 * Share `Case` definitions across `HtmlPlay.fromCase`, the interactive
 * workbench, and real browser tests without coupling `effect/ui/testing` to a
 * browser protocol. Configure a shared base URL once with {@link layer}, or
 * pass `url` directly to {@link open} or {@link make}.
 *
 * **Example** (Testing a `Case` in Chromium with a shared workbench layer)
 *
 * ```ts
 * import { Chromium, Locator } from "ibsen"
 * import { Workbench } from "ibsen/testing"
 * import { NodeServices } from "@effect/platform-node"
 * import { layer } from "@effect/vitest"
 * import { Effect, Layer } from "effect"
 * import type { Case } from "effect/ui/testing"
 *
 * declare const savedTodo: Case.Case<Case.AnyComponent, never>
 *
 * const testLayer = Layer.merge(
 *   Chromium.layerPool().pipe(Layer.provide(NodeServices.layer)),
 *   Workbench.layer("http://127.0.0.1:5173")
 * )
 *
 * layer(testLayer, { excludeTestServices: true })("TodoItem", (it) => {
 *   it.effect("renders saved state", () =>
 *     Effect.gen(function*() {
 *       const play = yield* Workbench.open(savedTodo, { failOnPageError: true })
 *       yield* play.expect(Locator.role("button")).toHaveText("saved")
 *     }))
 * })
 * ```
 *
 * @stability experimental
 * @since 0.1.0
 */
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as Predicate from "effect/Predicate"
import * as Scope from "effect/Scope"
import type { BrowserHost, Html } from "effect/ui/html"
import type { Case } from "effect/ui/testing"
import type * as BrowserContext from "../BrowserContext.ts"
import type * as BrowserPool from "../BrowserPool.ts"
import type * as Frame from "../Frame.ts"
import * as InternalDrivers from "../internal/drivers.ts"
import * as Locator from "../Locator.ts"
import type * as Page from "../Page.ts"
import * as Expect from "./Expect.ts"
import * as InternalPlay from "./internal/play.ts"
import * as Runtime from "./internal/runtime.ts"
import * as Play from "./Play.ts"

type ElementsOf<C> = C extends { readonly "~V"?: infer V } ? V : never

type HtmlCaseComponent<C> = 0 extends 1 & ElementsOf<C> ? unknown : BrowserHost.HtmlRoot<ElementsOf<C>>

/**
 * Runtime type identifier for {@link Workbench} service values.
 *
 * @stability experimental
 * @category type IDs
 * @since 0.1.0
 */
export const TypeId = "~ibsen/testing/Workbench" as const

/**
 * Locator matching the ready attribute set on `#root` by `DevToolsVite`'s
 * workbench after `BrowserCase.mount` completes its initial DOM commit.
 *
 * **When to use**
 *
 * Use when waiting for a case after `play.reload()` or after opening a case
 * with `waitForReady: false` (for example, while testing a held view
 * transition).
 *
 * @stability experimental
 * @category constants
 * @since 0.1.0
 */
export const readyLocator: Locator.Locator = Locator.css("#root[data-workbench-ready]")

/**
 * An `effect/ui` `Case` mountable in a browser workbench, or its `"<Component>/<key>"` name.
 *
 * **Details**
 *
 * Accepts any `Case` whose remaining service requirements are satisfied by
 * `BrowserCase.mount` (`never` or `Html.Host`) and whose element vocabulary is
 * compatible with `BrowserHost`. Passing a case name `string` avoids importing
 * browser-only `.cases.ts` modules in Node test files.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export type CaseInput<C extends Case.AnyComponent = Case.AnyComponent> =
  | string
  | (Case.Case<C, Html.Host> & { readonly component: HtmlCaseComponent<C> })

/**
 * Shared workbench navigation and {@link Play.SetupOptions} accepted by
 * {@link make} and {@link open}.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export interface CaseOptions<RRoutes = never, RDialogs = never, RFailure = never>
  extends Play.SetupOptions<RRoutes, RDialogs, RFailure>
{
  /** Base URL of the running workbench server. Overrides any ambient {@link Workbench} service. */
  readonly url?: string | undefined
  /** Navigation lifecycle event passed to `Page.goto`. */
  readonly waitUntil?: Frame.WaitUntil | undefined
  /** Optional HTTP `Referer` header sent on initial case navigation. */
  readonly referer?: string | undefined
  /** Appends `?bare` to omit the DevTools overlay iframe. Defaults to the ambient {@link Workbench} setting, or `true`. */
  readonly bare?: boolean | undefined
  /** Waits for {@link readyLocator} after navigation. Defaults to the ambient {@link Workbench} setting, or `true`. */
  readonly waitForReady?: boolean | undefined
}

/**
 * Configuration for an ambient `effect/ui` workbench server used by
 * {@link make} and {@link open}.
 *
 * @see {@link layer} to construct a layer providing `Workbench`
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export interface Workbench {
  readonly [TypeId]: typeof TypeId
  readonly url: string
  readonly bare: boolean
  readonly waitForReady: boolean
}

/**
 * Service tag for the active {@link Workbench} configuration.
 *
 * @stability experimental
 * @category services
 * @since 0.1.0
 */
export const Workbench: Context.Service<Workbench, Workbench> = Context.Service<Workbench>(
  "ibsen/testing/Workbench"
)

/**
 * Returns whether a value is a {@link Workbench} service configuration.
 *
 * @stability experimental
 * @category guards
 * @since 0.1.0
 */
export const isWorkbench = (u: unknown): u is Workbench => Predicate.hasProperty(u, TypeId)

/**
 * Creates a `Layer` providing {@link Workbench} configuration for {@link make}
 * and {@link open}.
 *
 * **Details**
 *
 * Accepts either a base server URL string (such as `"http://127.0.0.1:5173"` or
 * `"http://127.0.0.1:5173/app/"`) or an options object setting default `bare`
 * and `waitForReady` flags (both default to `true`). To derive the URL from a
 * scoped dev server, wrap with `Layer.unwrap`.
 *
 * @see {@link open} to acquire a pooled page and mount a case
 * @see {@link make} to mount a case on an ambient {@link Page.Page}
 *
 * @stability experimental
 * @category layers
 * @since 0.1.0
 */
export const layer = (
  urlOrOptions:
    | string
    | {
      readonly url: string
      readonly bare?: boolean | undefined
      readonly waitForReady?: boolean | undefined
    }
): Layer.Layer<Workbench> => {
  const options = typeof urlOrOptions === "string" ? { url: urlOrOptions } : urlOrOptions
  return Layer.succeed(Workbench, {
    [TypeId]: TypeId,
    url: options.url,
    bare: options.bare ?? true,
    waitForReady: options.waitForReady ?? true
  })
}

const errorFactory: InternalPlay.PlayErrorFactory = {
  playTypeId: Play.PlayTypeId,
  make: (fields) => new Play.PlayError(fields),
  is: Play.isPlayError
}

const buildInitError = (site: Error, cause: unknown): Play.PlayError =>
  Runtime.pinStack(
    new Play.PlayError({
      stepIndex: 0,
      stepLabel: "workbench initialization",
      transcript: [],
      pendingRequests: [],
      pageErrors: [],
      consoleErrors: [],
      cause
    }),
    site
  )

/**
 * Builds the `/__workbench/` URL for `target` under `baseUrl`.
 *
 * **Details**
 *
 * Encodes each `/`-separated segment of the case name with `encodeURIComponent`
 * so keys containing `?`, `#`, spaces, or `%` remain part of the path, matching
 * `DevToolsVite`'s workbench router. Trailing slashes and an existing
 * `/__workbench` suffix on `baseUrl` are normalized without duplication, and
 * any existing query string on `baseUrl` is preserved. Appends `?bare` unless
 * `options.bare` is `false`.
 *
 * **Gotchas**
 *
 * - Throws `TypeError` when `baseUrl` is not a valid absolute URL.
 *
 * @see {@link open} to navigate a pooled page to the built URL
 * @see {@link make} to navigate an ambient {@link Page.Page} to the built URL
 *
 * @stability experimental
 * @category constructors
 * @since 0.1.0
 */
export const url = <C extends Case.AnyComponent = Case.AnyComponent>(
  target: CaseInput<C>,
  baseUrl: string,
  options?: { readonly bare?: boolean | undefined } | undefined
): string => {
  const name = typeof target === "string" ? target : target.name
  const parsed = new URL(baseUrl)
  const trimmedPath = parsed.pathname.replace(/\/+$/, "")
  const workbenchBase = trimmedPath.endsWith("/__workbench")
    ? trimmedPath
    : `${trimmedPath}/__workbench`
  const encodedCase = name.length === 0
    ? ""
    : name.split("/").map(encodeURIComponent).join("/")
  parsed.pathname = `${workbenchBase}/${encodedCase}`
  const bare = options?.bare ?? true
  const params = new URLSearchParams(parsed.search)
  if (bare) {
    if (!params.has("bare")) {
      parsed.search = parsed.search.length > 0 ? `${parsed.search}&bare` : "?bare"
    }
  } else if (params.has("bare")) {
    params.delete("bare")
    const serialized = params.toString()
    parsed.search = serialized.length > 0 ? `?${serialized}` : ""
  }
  return parsed.toString()
}

const resolveCaseLaunch = <
  O extends CaseOptions<any, any, any> & { readonly context?: BrowserContext.ContextOptions | undefined }
>(
  target: CaseInput<any>,
  site: Error,
  options: O | undefined
): Effect.Effect<
  {
    readonly playOptions: Play.PlayOptions<any, any, any> & {
      readonly context?: BrowserContext.ContextOptions | undefined
    }
    readonly waitForReady: boolean
  },
  Play.PlayError
> =>
  Effect.gen(function*() {
    const ambient = Option.getOrUndefined(yield* Effect.serviceOption(Workbench))
    const baseUrl = options?.url ?? ambient?.url
    if (baseUrl === undefined) {
      return yield* Effect.fail(
        buildInitError(site, new Error("Workbench URL is required: provide Workbench.layer or pass options.url"))
      )
    }
    const bare = options?.bare ?? ambient?.bare ?? true
    const waitForReady = options?.waitForReady ?? ambient?.waitForReady ?? true
    const caseUrl = yield* Effect.try({
      try: () => url(target, baseUrl, { bare }),
      catch: (cause) => buildInitError(site, cause)
    })
    const { bare: _bare, url: _url, waitForReady: _waitForReady, ...rest } = options ?? {}
    return {
      playOptions: { ...rest, url: caseUrl },
      waitForReady
    }
  })

const readWorkbenchRootDiagnostic = (page: Page.Page): Effect.Effect<string | undefined> =>
  InternalDrivers.getFrameDriver(InternalDrivers.getPageDriver(page).mainFrame).evaluate(() => {
    const root = document.querySelector("#root")
    if (!root) return null
    const missing = root.querySelector("main > p")
    if (missing && typeof missing.textContent === "string" && missing.textContent.trim().length > 0) {
      return missing.textContent.trim()
    }
    const pre = root.querySelector(":scope > pre, main > pre")
    if (pre && typeof pre.textContent === "string" && pre.textContent.trim().length > 0) {
      return pre.textContent.trim()
    }
    return null
  }).pipe(
    Effect.timeoutOption("2 seconds"),
    Effect.map((opt) =>
      Option.isSome(opt) && typeof opt.value === "string" && opt.value.length > 0 ? opt.value : undefined
    ),
    Effect.orElseSucceed(() => undefined)
  )

const launchInScopedPlay = <R>(
  site: Error,
  create: (
    playOptions: Play.PlayOptions<any, any, any> & {
      readonly context?: BrowserContext.ContextOptions | undefined
    }
  ) => Effect.Effect<Play.Play, Play.PlayError, R | Scope.Scope>,
  target: CaseInput<any>,
  options: (CaseOptions<any, any, any> & { readonly context?: BrowserContext.ContextOptions | undefined }) | undefined
): Effect.Effect<Play.Play, Play.PlayError, R | Scope.Scope> =>
  Effect.uninterruptibleMask((restore) =>
    Effect.gen(function*() {
      const outerScope = yield* Scope.Scope
      const { playOptions, waitForReady } = yield* resolveCaseLaunch(target, site, options)
      const childScope = yield* Scope.fork(outerScope)
      const launchExit = yield* Effect.exit(
        restore(
          Effect.gen(function*() {
            const play = yield* create(playOptions).pipe(Scope.provide(childScope))
            if (waitForReady) {
              const readyAssertion = Expect.attached(readyLocator)
              yield* play.run(
                readyAssertion.pipe(
                  Effect.catch((cause) =>
                    Effect.flatMap(readWorkbenchRootDiagnostic(play.page), (diagnostic) =>
                      Effect.fail(
                        diagnostic === undefined
                          ? cause
                          : new Expect.AssertionError({
                            assertion: "Workbench.ready",
                            expected: "#root[data-workbench-ready] to be attached",
                            actual: diagnostic,
                            cause
                          })
                      )
                    )
                  )
                ),
                Runtime.getStepLabel(readyAssertion)
              ).pipe(Effect.mapError((err) => Runtime.pinStack(err, site)))
            }
            return play
          })
        )
      )
      if (Exit.isFailure(launchExit)) {
        yield* Scope.close(childScope, launchExit)
        return yield* Effect.failCause(launchExit.cause)
      }
      return launchExit.value
    })
  )

/**
 * Navigates the ambient {@link Page.Page} to the workbench page for `target`,
 * waits for {@link readyLocator} (unless `waitForReady: false`), and returns a
 * scoped {@link Play.Play} cursor.
 *
 * **Details**
 *
 * Pass `options.url` directly to omit the {@link Workbench} service
 * requirement, or omit `options.url` to read the base URL and default
 * `bare`/`waitForReady` flags from {@link Workbench}. All
 * {@link Play.SetupOptions} apply in the same strict pre-navigation order as
 * {@link Play.make}. If waiting for {@link readyLocator} fails, the forked
 * play scope closes immediately so held network requests release, `onFailure`
 * hooks run, and failure stacks pin to this call site.
 *
 * **Gotchas**
 *
 * - Because `DevToolsVite.plugin` sets `data-workbench-ready` only after
 *   `BrowserCase.mount` completes its initial commit (not in-flight Commands),
 *   held network requests opened during mount do not block readiness, while a
 *   held view transition does; pass `waitForReady: false` in that case.
 * - `DevToolsVite.plugin` disables itself when `process.env.VITEST` is set;
 *   serve the workbench outside Vitest or override the plugin's `apply` hook
 *   when launching Vite inside a Vitest process.
 *
 * @see {@link open} to acquire an isolated page from {@link BrowserPool.BrowserPool}
 * @see {@link layer} to provide a shared workbench base URL
 * @see {@link url} to build the workbench URL without navigating
 *
 * @stability experimental
 * @category constructors
 * @since 0.1.0
 */
export const make: {
  <C extends Case.AnyComponent, RRoutes = never, RDialogs = never, RFailure = never>(
    target: CaseInput<C>,
    options: CaseOptions<RRoutes, RDialogs, RFailure> & { readonly url: string }
  ): Effect.Effect<
    Play.Play,
    Play.PlayError,
    Page.Page | Scope.Scope | Exclude<RRoutes | RDialogs | RFailure, Page.Page | Frame.Frame>
  >
  <C extends Case.AnyComponent, RRoutes = never, RDialogs = never, RFailure = never>(
    target: CaseInput<C>,
    options?: (CaseOptions<RRoutes, RDialogs, RFailure> & { readonly url?: string | undefined }) | undefined
  ): Effect.Effect<
    Play.Play,
    Play.PlayError,
    Workbench | Page.Page | Scope.Scope | Exclude<RRoutes | RDialogs | RFailure, Page.Page | Frame.Frame>
  >
} = ((target: CaseInput<any>, options?: CaseOptions<any, any, any> | undefined) => {
  const site = Runtime.callSite(make)
  return launchInScopedPlay(
    site,
    (playOptions) => InternalPlay.makePlay(site, errorFactory, playOptions),
    target,
    options
  )
}) as any

/**
 * Acquires a fresh isolated page from {@link BrowserPool.BrowserPool},
 * navigates to the workbench page for `target`, waits for {@link readyLocator}
 * (unless `waitForReady: false`), and returns a scoped {@link Play.Play}
 * cursor.
 *
 * **When to use**
 *
 * Use with `@effect/vitest` `layer(...)` suites sharing a `BrowserPool` and
 * {@link layer} so each test gets an isolated context, automatic readiness
 * waiting, and full {@link Play.Play} capabilities (`expect`, `network`,
 * `dialogs`, `clock`, transcripts, and end-of-scope checks).
 *
 * **Details**
 *
 * Pass `options.url` directly to omit the {@link Workbench} service
 * requirement, or omit `options.url` to read defaults from {@link Workbench}.
 * Accepts all {@link CaseOptions} plus `context`
 * (`BrowserContext.ContextOptions`) forwarded to `BrowserPool`. If waiting for
 * {@link readyLocator} fails, held requests release, `onFailure` hooks run,
 * the page is returned to the pool immediately, and failure stacks pin to this
 * call site.
 *
 * **Gotchas**
 *
 * - Because `DevToolsVite.plugin` disables itself when `process.env.VITEST` is
 *   set, run the workbench server outside Vitest or override the plugin's
 *   `apply` hook when starting Vite inside a Vitest suite.
 * - A `Case` with unprovided service requirements other than `Html.Host` cannot
 *   mount inside the browser workbench and is rejected at compile time.
 *
 * @see {@link make} to mount a case on an existing ambient {@link Page.Page}
 * @see {@link layer} to provide a shared workbench base URL
 * @see {@link url} to build the workbench URL without navigating
 *
 * @stability experimental
 * @category constructors
 * @since 0.1.0
 */
export const open: {
  <C extends Case.AnyComponent, RRoutes = never, RDialogs = never, RFailure = never>(
    target: CaseInput<C>,
    options: CaseOptions<RRoutes, RDialogs, RFailure> & {
      readonly url: string
      readonly context?: BrowserContext.ContextOptions | undefined
    }
  ): Effect.Effect<
    Play.Play,
    Play.PlayError,
    BrowserPool.BrowserPool | Scope.Scope | Exclude<RRoutes | RDialogs | RFailure, Page.Page | Frame.Frame>
  >
  <C extends Case.AnyComponent, RRoutes = never, RDialogs = never, RFailure = never>(
    target: CaseInput<C>,
    options?:
      | (CaseOptions<RRoutes, RDialogs, RFailure> & {
        readonly url?: string | undefined
        readonly context?: BrowserContext.ContextOptions | undefined
      })
      | undefined
  ): Effect.Effect<
    Play.Play,
    Play.PlayError,
    Workbench | BrowserPool.BrowserPool | Scope.Scope | Exclude<RRoutes | RDialogs | RFailure, Page.Page | Frame.Frame>
  >
} = ((
  target: CaseInput<any>,
  options?: (CaseOptions<any, any, any> & { readonly context?: BrowserContext.ContextOptions | undefined }) | undefined
) => {
  const site = Runtime.callSite(open)
  return launchInScopedPlay(
    site,
    (playOptions) => InternalPlay.openPlay(site, errorFactory, playOptions),
    target,
    options
  )
}) as any
