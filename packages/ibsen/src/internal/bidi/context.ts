import * as BidiBrowserProtocol from "../../bidi-protocol/Browser.ts"
import * as BrowsingContext from "../../bidi-protocol/BrowsingContext.ts"
import * as Emulation from "../../bidi-protocol/Emulation.ts"
import type * as Network from "../../bidi-protocol/Network.ts"
import * as Permissions from "../../bidi-protocol/Permissions.ts"
import * as Storage from "../../bidi-protocol/Storage.ts"
import type * as BidiClient from "../../bidi/BidiClient.ts"
import type * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import type * as Option from "effect/Option"
import * as Scope from "effect/Scope"
import type * as Browser from "../../Browser.ts"
import type * as BrowserContext from "../../BrowserContext.ts"
import * as BrowserError from "../../BrowserError.ts"
import type * as Page from "../../Page.ts"
import * as InternalDrivers from "../drivers.ts"
import * as InternalEncoding from "../encoding.ts"
import * as InternalErrors from "../errors.ts"
import * as InternalInitScripts from "../initScripts.ts"
import * as InternalIntercept from "../intercept.ts"
import * as InternalJs from "../js.ts"
import * as InternalLifecycle from "../lifecycle.ts"
import * as InternalProtos from "../protos.ts"
import * as InternalStorage from "../storage.ts"
import * as BidiErrors from "./errors.ts"
import * as BidiIntercept from "./intercept.ts"
import * as BidiPage from "./page.ts"

const sameSiteFromBidi = (sameSite: Network.SameSite): BrowserContext.Cookie["sameSite"] => {
  switch (sameSite) {
    case "strict":
      return "Strict"
    case "lax":
      return "Lax"
    case "none":
      return "None"
    case "default":
      return undefined
  }
}

const sameSiteToBidi = (sameSite: "Strict" | "Lax" | "None" | undefined): Network.SameSite | undefined => {
  switch (sameSite) {
    case "Strict":
      return "strict"
    case "Lax":
      return "lax"
    case "None":
      return "none"
    case undefined:
      return undefined
  }
}

const cookieFromBidi = (c: Network.Cookie): BrowserContext.Cookie => {
  const sameSite = sameSiteFromBidi(c.sameSite)
  const expires = typeof c.expiry === "number" && Number.isFinite(c.expiry) && c.expiry >= 0
    ? c.expiry
    : undefined
  return {
    name: c.name,
    value: BidiIntercept.bytesValueToString(c.value),
    domain: c.domain,
    path: c.path,
    ...(expires !== undefined ? { expires } : {}),
    httpOnly: c.httpOnly,
    secure: c.secure,
    ...(sameSite !== undefined ? { sameSite } : {})
  }
}

const defaultCookiePath = (uriPath: string): string => {
  if (uriPath.length === 0 || !uriPath.startsWith("/")) return "/"
  const lastSlash = uriPath.lastIndexOf("/")
  return lastSlash <= 0 ? "/" : uriPath.slice(0, lastSlash)
}

const partialCookieFromInput = (c: BrowserContext.SetCookieInput): Storage.PartialCookie => {
  let domain = c.domain
  let path = c.path
  let secure = c.secure
  if (c.url !== undefined) {
    try {
      const parsed = new URL(c.url)
      if (domain === undefined) domain = parsed.hostname
      if (path === undefined) path = defaultCookiePath(parsed.pathname)
      if (secure === undefined && parsed.protocol === "https:") secure = true
    } catch {
      // ignore invalid URL; fall back to explicit fields
    }
  }
  const expiry = c.expires !== undefined && Number.isFinite(c.expires) && c.expires >= 0
    ? Math.floor(c.expires)
    : undefined
  return {
    name: c.name,
    value: { type: "string", value: InternalEncoding.revealSecret(c.value) },
    domain: domain ?? "",
    path,
    httpOnly: c.httpOnly,
    secure,
    sameSite: sameSiteToBidi(c.sameSite),
    expiry
  }
}

/** @internal */
export interface ContextHandle {
  readonly context: BrowserContext.BrowserContext
  readonly driver: InternalDrivers.BrowserContextDriver
  readonly acceptDownloads: boolean | undefined
  readonly getPageCount: () => number
  readonly findPageByFrame: (frameId: BrowsingContext.BrowsingContext) => BidiPage.PageHandle | undefined
  readonly onContextDestroyed: (
    contextId: BrowsingContext.BrowsingContext,
    children?: BrowsingContext.InfoList | null | undefined
  ) => Effect.Effect<void> | undefined
  readonly endPageChannels: () => void
  readonly attachPopupContext: (
    contextId: BrowsingContext.BrowsingContext,
    openerContextId?: BrowsingContext.BrowsingContext | undefined
  ) => Effect.Effect<void>
}

/** @internal */
export const makeContext = Effect.fnUntraced(function*(options: {
  readonly bidi: BidiClient.BidiClient
  readonly getBrowser: () => Browser.Browser
  readonly userContext: BidiBrowserProtocol.UserContext
  readonly isDefault: boolean
  readonly contextOptions?: BrowserContext.ContextOptions | undefined
  readonly pageSetups?: ReadonlyArray<InternalDrivers.PageSetupEffect> | undefined
  readonly defaultTimeout?: Duration.Duration | undefined
  readonly scope: Scope.Scope
  readonly isBrowserClosed?: (() => boolean) | undefined
  readonly isContextDestroyed?: ((contextId: BrowsingContext.BrowsingContext) => boolean) | undefined
  readonly isOwnedByOtherPage?:
    | ((frameId: BrowsingContext.BrowsingContext, selfPageId: BrowsingContext.BrowsingContext) => boolean)
    | undefined
  readonly hydrateContextTree?:
    | (() => Effect.Effect<Option.Option<BrowsingContext.GetTreeResult>>)
    | undefined
  readonly onClose?: (() => void) | undefined
}): Effect.fn.Return<ContextHandle, BrowserError.BrowserError> {
  const { bidi, contextOptions, defaultTimeout, isDefault, pageSetups, scope, userContext } = options
  let closed = false

  const getClosedTarget = (): "browser" | "context" | undefined => {
    if (options.isBrowserClosed?.() === true) return "browser"
    if (closed) return "context"
    return undefined
  }

  const ensureOpen: Effect.Effect<void, BrowserError.BrowserError> = Effect.suspend(() => {
    const target = getClosedTarget()
    return target !== undefined
      ? Effect.fail(InternalErrors.fromReason(new BrowserError.ClosedError({ target })))
      : Effect.void
  })

  const activePages = new Map<BrowsingContext.BrowsingContext, BidiPage.PageHandle>()
  const popupScopes = new Map<BrowsingContext.BrowsingContext, Scope.Closeable>()
  const attachingPopups = new Set<BrowsingContext.BrowsingContext>()
  const interceptRegistry = yield* InternalIntercept.makeContextInterceptorRegistry({
    ensureOpen,
    getPages: () => Array.from(activePages.values())
  })
  const initScriptRegistry = InternalInitScripts.makeContextInitScriptRegistry({
    ensureOpen,
    getPages: () => Array.from(activePages.values()),
    isPageClosedError: (error) => error.reason._tag === "ProtocolError" && error.reason.code === "no such frame"
  })
  const grantedPermissions = new Map<string, { readonly name: string; readonly origin: string }>()

  const endPageChannels = (): void => {
    for (const handle of activePages.values()) {
      handle.endChannels()
    }
  }

  const findPageByFrame = (frameId: BrowsingContext.BrowsingContext): BidiPage.PageHandle | undefined => {
    const direct = activePages.get(frameId)
    if (direct !== undefined) return direct
    for (const handle of activePages.values()) {
      if (handle.ownsFrame(frameId)) return handle
    }
    return undefined
  }

  const onContextDestroyed = (
    contextId: BrowsingContext.BrowsingContext,
    children?: BrowsingContext.InfoList | null | undefined
  ): Effect.Effect<void> | undefined => {
    const handle = activePages.get(contextId)
    if (handle !== undefined) {
      handle.markDestroyed()
    } else {
      for (const pageHandle of activePages.values()) {
        if (pageHandle.detachFrame(contextId, children)) {
          break
        }
      }
    }
    const popupScope = popupScopes.get(contextId)
    if (popupScope !== undefined) {
      popupScopes.delete(contextId)
      return Scope.close(popupScope, Exit.void).pipe(
        Effect.forkIn(scope),
        Effect.asVoid
      )
    }
    return undefined
  }

  const disposeBestEffort = Effect.suspend(() => {
    if (closed) return Effect.void
    closed = true
    endPageChannels()
    activePages.clear()
    const scopesToClose = Array.from(popupScopes.values())
    popupScopes.clear()
    options.onClose?.()
    const closePopups = scopesToClose.length === 0
      ? Effect.void
      : Effect.forEach(scopesToClose, (s) => Scope.close(s, Exit.void), {
        concurrency: "unbounded",
        discard: true
      })
    if (isDefault) return closePopups
    return closePopups.pipe(
      Effect.andThen(bidi.send(BidiBrowserProtocol.removeUserContext, { userContext }).pipe(Effect.ignore))
    )
  })

  // Apply context-level emulation overrides supported by W3C WebDriver BiDi
  if (contextOptions !== undefined) {
    if (contextOptions.userAgent !== undefined) {
      yield* bidi.send(Emulation.setUserAgentOverride, {
        userAgent: contextOptions.userAgent,
        userContexts: [userContext]
      }).pipe(BidiErrors.mapBidiError)
    }
    if (contextOptions.locale !== undefined) {
      yield* bidi.send(Emulation.setLocaleOverride, {
        locale: contextOptions.locale,
        userContexts: [userContext]
      }).pipe(BidiErrors.mapBidiError)
    }
    if (contextOptions.timezoneId !== undefined) {
      yield* bidi.send(Emulation.setTimezoneOverride, {
        timezone: contextOptions.timezoneId,
        userContexts: [userContext]
      }).pipe(BidiErrors.mapBidiError)
    }
    if (contextOptions.geolocation !== undefined) {
      yield* bidi.send(Emulation.setGeolocationOverride, {
        coordinates: {
          latitude: contextOptions.geolocation.latitude,
          longitude: contextOptions.geolocation.longitude,
          accuracy: contextOptions.geolocation.accuracy
        },
        userContexts: [userContext]
      }).pipe(BidiErrors.mapBidiError)
    }
    if (contextOptions.colorScheme !== undefined || contextOptions.reducedMotion !== undefined) {
      yield* bidi.send(Emulation.setMediaFeaturesOverride, {
        features: {
          ...(contextOptions.colorScheme !== undefined
            ? {
              "prefers-color-scheme": contextOptions.colorScheme === "no-preference"
                ? null
                : contextOptions.colorScheme
            }
            : {}),
          ...(contextOptions.reducedMotion !== undefined
            ? { "prefers-reduced-motion": contextOptions.reducedMotion }
            : {})
        },
        userContexts: [userContext]
      }).pipe(BidiErrors.mapBidiError, BidiErrors.ignoreUnsupported)
    }
    if (contextOptions.offline === true) {
      yield* bidi.send(Emulation.setNetworkConditions, {
        networkConditions: { type: "offline" },
        userContexts: [userContext]
      }).pipe(
        BidiErrors.mapBidiError,
        BidiErrors.mapUnsupported(
          "offline",
          "WebDriver BiDi remote end does not support emulation.setNetworkConditions"
        )
      )
    }
  }

  let markOriginHydrated: ((url: string) => Effect.Effect<void>) | undefined = undefined

  const registerPage = Effect.fnUntraced(function*(
    contextId: BrowsingContext.BrowsingContext,
    closeContext?: Effect.Effect<void> | undefined
  ): Effect.fn.Return<BidiPage.PageHandle, BrowserError.BrowserError, Scope.Scope> {
    const { entries: initialInterceptors, version: initialInterceptorVersion } = interceptRegistry.snapshot()
    const { entries: initialInitScripts, version: initialInitScriptVersion } = initScriptRegistry.snapshot()
    const handle = yield* BidiPage.makePage({
      bidi,
      contextId,
      context,
      contextOptions,
      initialInterceptors,
      initialInitScripts,
      defaultTimeout,
      getClosedTarget,
      closeContext,
      isOwnedByOtherPage: options.isOwnedByOtherPage,
      hydrateContextTree: options.hydrateContextTree,
      onDocumentLoaded: (url) => markOriginHydrated !== undefined ? markOriginHydrated(url) : Effect.void,
      onClose: () => {
        activePages.delete(contextId)
      }
    })
    yield* interceptRegistry.registerPage(
      initialInterceptorVersion,
      handle.syncInterceptors,
      () => {
        if (
          getClosedTarget() !== undefined ||
          options.isContextDestroyed?.(contextId) === true ||
          handle.isClosed()
        ) {
          return false
        }
        activePages.set(contextId, handle)
        return true
      }
    )
    yield* initScriptRegistry.syncPage(
      initialInitScriptVersion,
      handle.syncInitScripts,
      () => getClosedTarget() === undefined && activePages.has(contextId)
    )
    return handle
  })

  const newPage: Effect.Effect<Page.Page, BrowserError.BrowserError, Scope.Scope> = InternalLifecycle.isolateScope(
    Effect.gen(function*() {
      yield* ensureOpen
      let targetClosed = false
      const closeContextOnce = (contextId: BrowsingContext.BrowsingContext): Effect.Effect<void> =>
        Effect.suspend(() => {
          if (targetClosed) return Effect.void
          targetClosed = true
          return bidi.send(BrowsingContext.close, { context: contextId }).pipe(Effect.ignore)
        })
      const created = yield* InternalLifecycle.acquireRemote({
        ownerScope: scope,
        acquire: bidi.send(BrowsingContext.create, {
          type: "tab",
          userContext: isDefault ? undefined : userContext
        }).pipe(BidiErrors.mapBidiError),
        release: (created) => closeContextOnce(created.context)
      })
      const handle = yield* registerPage(created.context, closeContextOnce(created.context))
      if (pageSetups !== undefined) {
        yield* InternalDrivers.runPageSetups(handle.page, pageSetups)
      }
      return handle.page
    })
  )

  const attachPopupContext = (
    contextId: BrowsingContext.BrowsingContext,
    openerContextId?: BrowsingContext.BrowsingContext | undefined
  ): Effect.Effect<void> =>
    Effect.uninterruptibleMask((restore) =>
      Effect.gen(function*() {
        if (
          getClosedTarget() !== undefined ||
          activePages.has(contextId) ||
          attachingPopups.has(contextId) ||
          options.isContextDestroyed?.(contextId) === true
        ) {
          return
        }
        attachingPopups.add(contextId)
        yield* Effect.gen(function*() {
          const popupScope = yield* Scope.fork(scope)
          popupScopes.set(contextId, popupScope)
          yield* Scope.addFinalizer(
            popupScope,
            Effect.sync(() => {
              if (popupScopes.get(contextId) === popupScope) {
                popupScopes.delete(contextId)
              }
            })
          )
          const closePopupContext = Effect.suspend(() =>
            options.isContextDestroyed?.(contextId) === true
              ? Effect.void
              : bidi.send(BrowsingContext.close, { context: contextId }).pipe(Effect.ignore)
          )
          const handleExit = yield* restore(
            registerPage(contextId, closePopupContext).pipe(Scope.provide(popupScope))
          ).pipe(Effect.exit)

          if (
            Exit.isFailure(handleExit) ||
            getClosedTarget() !== undefined ||
            options.isContextDestroyed?.(contextId) === true ||
            handleExit.value.isClosed()
          ) {
            if (Exit.isSuccess(handleExit)) {
              handleExit.value.markDestroyed()
            }
            activePages.delete(contextId)
            if (popupScopes.get(contextId) === popupScope) {
              popupScopes.delete(contextId)
            }
            yield* Scope.close(popupScope, Exit.void)
            return
          }

          const handle = handleExit.value
          if (openerContextId !== undefined) {
            const opener = findPageByFrame(openerContextId)
            opener?.notifyPopup(handle.page)
          }
        }).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              attachingPopups.delete(contextId)
            })
          )
        )
      })
    )

  // Route context init scripts through each page's initScriptManager so they re-register
  // after BrowserClock preamble rotations, matching CDP execution order.
  const addInitScript = initScriptRegistry.addInitScript

  const partition: Storage.PartitionDescriptor = { type: "storageKey", userContext }

  const cookies = (
    urls?: ReadonlyArray<string> | undefined
  ): Effect.Effect<ReadonlyArray<BrowserContext.Cookie>, BrowserError.BrowserError> =>
    ensureOpen.pipe(
      Effect.andThen(bidi.send(Storage.getCookies, { partition }).pipe(BidiErrors.mapBidiError)),
      Effect.map((result) => InternalJs.filterCookiesByUrls(result.cookies.map(cookieFromBidi), urls))
    )

  const setCookies = (
    input: ReadonlyArray<BrowserContext.SetCookieInput>
  ): Effect.Effect<void, BrowserError.BrowserError> =>
    ensureOpen.pipe(
      Effect.andThen(
        Effect.forEach(
          input,
          (cookie) =>
            bidi.send(Storage.setCookie, {
              cookie: partialCookieFromInput(cookie),
              partition
            }).pipe(BidiErrors.mapBidiError),
          { concurrency: 1, discard: true }
        )
      )
    )

  const clearCookies = (filter?: {
    readonly name?: string | RegExp | undefined
    readonly domain?: string | RegExp | undefined
    readonly path?: string | RegExp | undefined
  }): Effect.Effect<void, BrowserError.BrowserError> => {
    if (
      filter === undefined ||
      (filter.name === undefined && filter.domain === undefined && filter.path === undefined)
    ) {
      return ensureOpen.pipe(
        Effect.andThen(bidi.send(Storage.deleteCookies, { partition }).pipe(BidiErrors.mapBidiError, Effect.asVoid))
      )
    }
    if (
      (filter.name === undefined || typeof filter.name === "string") &&
      (filter.domain === undefined || typeof filter.domain === "string") &&
      (filter.path === undefined || typeof filter.path === "string")
    ) {
      return ensureOpen.pipe(
        Effect.andThen(
          bidi.send(Storage.deleteCookies, {
            partition,
            filter: {
              name: filter.name,
              domain: filter.domain,
              path: filter.path
            }
          }).pipe(BidiErrors.mapBidiError, Effect.asVoid)
        )
      )
    }
    return Effect.gen(function*() {
      yield* ensureOpen
      const existing = yield* cookies()
      const toDelete = existing.filter((c) => InternalJs.matchesCookieFilter(c, filter))
      yield* Effect.forEach(
        toDelete,
        (c) =>
          bidi.send(Storage.deleteCookies, {
            partition,
            filter: { name: c.name, domain: c.domain, path: c.path }
          }).pipe(BidiErrors.mapBidiError),
        { concurrency: 1, discard: true }
      )
    })
  }

  const grantPermissions = (
    permissions: ReadonlyArray<BrowserContext.Permission>,
    permOptions?: { readonly origin?: string | undefined }
  ): Effect.Effect<void, BrowserError.BrowserError> =>
    Effect.gen(function*() {
      yield* ensureOpen
      const origin = permOptions?.origin
      if (origin === undefined) {
        return yield* InternalErrors.fromReason(
          new BrowserError.UnsupportedError({
            feature: "grantPermissions without origin",
            description: "WebDriver BiDi requires an explicit origin when granting permissions"
          })
        )
      }
      const unique = Array.from(new Set(permissions))
      yield* Effect.forEach(
        unique,
        (name) =>
          bidi.send(Permissions.setPermission, {
            descriptor: { name },
            state: "granted",
            origin,
            userContext
          }).pipe(
            BidiErrors.mapBidiError,
            Effect.tap(() =>
              Effect.sync(() => {
                grantedPermissions.set(`${origin}\0${name}`, { name, origin })
              })
            )
          ),
        { concurrency: 1, discard: true }
      )
    })

  const clearPermissions: Effect.Effect<void, BrowserError.BrowserError> = Effect.gen(function*() {
    yield* ensureOpen
    const toReset = Array.from(grantedPermissions.entries())
    yield* Effect.forEach(
      toReset,
      ([key, { name, origin }]) =>
        bidi.send(Permissions.setPermission, {
          descriptor: { name },
          state: "prompt",
          origin,
          userContext
        }).pipe(
          BidiErrors.mapBidiError,
          BidiErrors.ignoreUnsupported,
          Effect.tap(() =>
            Effect.sync(() => {
              grantedPermissions.delete(key)
            })
          )
        ),
      { concurrency: 1, discard: true }
    )
  })

  const pageInfos = InternalDrivers.collectPageInfos(
    ensureOpen,
    () => Array.from(activePages.values(), (h) => h.page)
  )

  const storageController = InternalStorage.makeStorageStateController({
    ensureOpen,
    cookies: () => cookies(),
    setCookies,
    addInitScript,
    getPages: () => Array.from(activePages.values(), (h) => h.page)
  })
  markOriginHydrated = storageController.markOriginHydrated

  if (contextOptions?.storageState !== undefined) {
    yield* storageController.apply(contextOptions.storageState).pipe(Scope.provide(scope))
  }

  const driver: InternalDrivers.BrowserContextDriver = {
    id: isDefault ? undefined : userContext,
    isDefault,
    get browser() {
      return options.getBrowser()
    },
    baseUrl: contextOptions?.baseUrl,
    newPage,
    pages: ensureOpen.pipe(Effect.andThen(Effect.sync(() => Array.from(activePages.values(), (h) => h.page)))),
    pageInfos,
    addRoute: interceptRegistry.addRoute,
    addInitScript,
    cookies,
    setCookies,
    clearCookies,
    grantPermissions,
    clearPermissions,
    storageState: storageController.snapshot,
    applyStorageState: storageController.apply,
    close: disposeBestEffort
  }

  const context: BrowserContext.BrowserContext = InternalProtos.makeBrowserContextHandle(driver)

  return {
    context,
    driver,
    acceptDownloads: contextOptions?.acceptDownloads,
    getPageCount: () => activePages.size,
    findPageByFrame,
    onContextDestroyed,
    endPageChannels,
    attachPopupContext
  }
})
