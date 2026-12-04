import * as CdpBrowser from "@ibsen/cdp-protocol/Browser"
import type * as Network from "@ibsen/cdp-protocol/Network"
import type * as CdpPageProtocol from "@ibsen/cdp-protocol/Page"
import * as Storage from "@ibsen/cdp-protocol/Storage"
import * as Target from "@ibsen/cdp-protocol/Target"
import * as Cdp from "@ibsen/cdp/Cdp"
import type * as CdpClient from "@ibsen/cdp/CdpClient"
import type * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Scope from "effect/Scope"
import * as Semaphore from "effect/Semaphore"
import type * as Browser from "../../Browser.ts"
import type * as BrowserContext from "../../BrowserContext.ts"
import * as BrowserError from "../../BrowserError.ts"
import type * as Page from "../../Page.ts"
import * as InternalDrivers from "../drivers.ts"
import * as InternalEncoding from "../encoding.ts"
import * as InternalErrors from "../errors.ts"
import * as InternalIntercept from "../intercept.ts"
import * as InternalJs from "../js.ts"
import * as InternalLifecycle from "../lifecycle.ts"
import * as InternalProtos from "../protos.ts"
import * as InternalStorage from "../storage.ts"
import * as CdpErrors from "./errors.ts"
import * as CdpPage from "./page.ts"

const PERMISSION_TO_CDP: Readonly<Record<string, CdpBrowser.PermissionType>> = {
  accelerometer: "sensors",
  "ambient-light-sensor": "sensors",
  "background-sync": "backgroundSync",
  camera: "videoCapture",
  "clipboard-read": "clipboardReadWrite",
  "clipboard-write": "clipboardSanitizedWrite",
  geolocation: "geolocation",
  gyroscope: "sensors",
  "local-fonts": "localFonts",
  magnetometer: "sensors",
  microphone: "audioCapture",
  midi: "midi",
  notifications: "notifications",
  "payment-handler": "paymentHandler",
  "persistent-storage": "durableStorage",
  "screen-wake-lock": "wakeLockScreen",
  "storage-access": "storageAccess",
  "window-management": "windowManagement"
}

const mapPermissionsToCdp = (
  permissions: ReadonlyArray<BrowserContext.Permission>
): ReadonlyArray<CdpBrowser.PermissionType> =>
  Array.from(
    new Set(
      permissions.map((p) =>
        (Object.hasOwn(PERMISSION_TO_CDP, p) ? PERMISSION_TO_CDP[p] : p) as CdpBrowser.PermissionType
      )
    )
  )

/** @internal */
export interface ContextHandle {
  readonly id: BrowserContext.ContextId | undefined
  readonly isDefault: boolean
  readonly context: BrowserContext.BrowserContext
  readonly close: Effect.Effect<void, BrowserError.BrowserError>
  readonly pageCount: () => number
  readonly getActivePages: () => ReadonlyArray<CdpPage.PageHandle>
  readonly downloadDir: string | undefined
  readonly findPageByFrameId: (frameId: CdpPageProtocol.FrameId) => CdpPage.PageHandle | undefined
  readonly onTargetDestroyed: (targetId: Cdp.TargetId) => Effect.Effect<void>
  readonly endChannels: () => void
  readonly attachPopupTarget: (
    targetId: Cdp.TargetId,
    openerTargetId?: Cdp.TargetId | undefined,
    openerFrameId?: CdpPageProtocol.FrameId | undefined
  ) => Effect.Effect<void>
}

/** @internal */
export const makeContext = Effect.fnUntraced(function*(options: {
  readonly rootCdp: CdpClient.CdpClient
  readonly getBrowser: () => Browser.Browser
  readonly browserContextId: string | undefined
  readonly contextOptions?: BrowserContext.ContextOptions | undefined
  readonly pageSetups?: ReadonlyArray<InternalDrivers.PageSetupEffect> | undefined
  readonly defaultTimeout?: Duration.Duration | undefined
  readonly downloadDir?: string | undefined
  readonly scope: Scope.Scope
  readonly isBrowserClosed?: (() => boolean) | undefined
  readonly isTargetDestroyed?: ((targetId: Cdp.TargetId) => boolean) | undefined
  readonly onClose?: (() => void) | undefined
}): Effect.fn.Return<ContextHandle, BrowserError.BrowserError> {
  const { rootCdp, browserContextId, contextOptions, defaultTimeout, scope } = options
  const isDefault = browserContextId === undefined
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

  const activePages = new Map<Cdp.TargetId, CdpPage.PageHandle>()
  const popupScopes = new Map<Cdp.TargetId, Scope.Closeable>()
  const interceptRegistry = yield* InternalIntercept.makeContextInterceptorRegistry({
    ensureOpen,
    getPages: () => Array.from(activePages.values())
  })
  const initScriptSemaphore = yield* Semaphore.make(1)
  const cookieSemaphore = yield* Semaphore.make(1)
  const contextInitScripts = new Map<number, { readonly source: string; readonly pageIds: Map<Cdp.TargetId, string> }>()
  let nextScriptId = 1

  const endChannels = (): void => {
    for (const handle of activePages.values()) {
      handle.endChannels()
    }
  }

  const findPageByFrameId = (frameId: CdpPageProtocol.FrameId): CdpPage.PageHandle | undefined => {
    const direct = activePages.get(frameId)
    if (direct !== undefined) return direct
    for (const handle of activePages.values()) {
      if (handle.ownsFrame(frameId)) return handle
    }
    return undefined
  }

  const onTargetDestroyed = (targetId: Cdp.TargetId): Effect.Effect<void> =>
    Effect.suspend(() => {
      const handle = activePages.get(targetId)
      if (handle !== undefined) {
        handle.markDestroyed()
      }
      const popupScope = popupScopes.get(targetId)
      if (popupScope !== undefined) {
        popupScopes.delete(targetId)
        return Scope.close(popupScope, Exit.void).pipe(
          Effect.forkIn(scope),
          Effect.asVoid
        )
      }
      return Effect.void
    })

  const closeAllPopupScopes = Effect.suspend(() => {
    if (popupScopes.size === 0) return Effect.void
    const scopes = Array.from(popupScopes.values())
    popupScopes.clear()
    return Effect.forEach(
      scopes,
      (popupScope) => Scope.close(popupScope, Exit.void),
      { concurrency: "unbounded", discard: true }
    )
  })

  const disposeBestEffort = Effect.suspend(() => {
    if (closed) return Effect.void
    closed = true
    endChannels()
    activePages.clear()
    options.onClose?.()
    return closeAllPopupScopes.pipe(
      Effect.andThen(
        browserContextId === undefined
          ? Effect.void
          : rootCdp.send(Target.disposeBrowserContext, { browserContextId }).pipe(Effect.ignore)
      )
    )
  })

  if (contextOptions?.permissions !== undefined && contextOptions.permissions.length > 0) {
    yield* rootCdp.send(CdpBrowser.grantPermissions, {
      permissions: mapPermissionsToCdp(contextOptions.permissions),
      browserContextId
    }).pipe(CdpErrors.mapCdpError)
  }

  let context!: BrowserContext.BrowserContext
  let markOriginHydrated: ((url: string) => Effect.Effect<void>) | undefined = undefined

  const registerPage = Effect.fnUntraced(function*(
    targetId: Cdp.TargetId,
    closeTarget?: Effect.Effect<void> | undefined
  ): Effect.fn.Return<CdpPage.PageHandle, BrowserError.BrowserError, Scope.Scope> {
    const { entries: initialInterceptors, version: initialInterceptorVersion } = interceptRegistry.snapshot()
    const registeredScripts = new Map<number, string>()
    const initialScripts = Array.from(contextInitScripts.entries()).map(([id, entry]) => ({
      source: entry.source,
      onRegistered: (scriptId: string) => {
        registeredScripts.set(id, scriptId)
        entry.pageIds.set(targetId, scriptId)
      }
    }))
    const handle = yield* CdpPage.makePage({
      rootCdp,
      targetId,
      context,
      contextOptions,
      initialInterceptors,
      initialInitScripts: initialScripts,
      defaultTimeout,
      getClosedTarget,
      closeTarget,
      onDocumentLoaded: (url) => markOriginHydrated !== undefined ? markOriginHydrated(url) : Effect.void,
      onClose: () => {
        activePages.delete(targetId)
        for (const entry of contextInitScripts.values()) {
          entry.pageIds.delete(targetId)
        }
      }
    })
    // Reconcile against any interceptors or init scripts added/removed while makePage was in flight
    yield* interceptRegistry.registerPage(
      initialInterceptorVersion,
      handle.syncInterceptors,
      () => {
        if (
          getClosedTarget() !== undefined ||
          options.isTargetDestroyed?.(targetId) === true ||
          handle.isClosed()
        ) {
          return false
        }
        activePages.set(targetId, handle)
        return true
      }
    )
    yield* initScriptSemaphore.withPermit(
      Effect.gen(function*() {
        if (getClosedTarget() !== undefined || !activePages.has(targetId)) return
        // Remove any initial script whose context-level scope closed while makePage was running
        for (const [id, scriptId] of registeredScripts) {
          if (!contextInitScripts.has(id)) {
            yield* handle.removeInitScriptId(scriptId)
          }
        }
        // Install any context init script added while makePage was running
        for (const [, entry] of contextInitScripts) {
          if (!entry.pageIds.has(targetId)) {
            const scriptId = yield* handle.addInitScriptSource(entry.source)
            entry.pageIds.set(targetId, scriptId)
          }
        }
      })
    )
    return handle
  })

  const newPage: Effect.Effect<Page.Page, BrowserError.BrowserError, Scope.Scope> = InternalLifecycle.isolateScope(
    Effect.gen(function*() {
      yield* ensureOpen
      let targetClosed = false
      const closeTargetOnce = (targetId: Cdp.TargetId): Effect.Effect<void> =>
        Effect.suspend(() => {
          if (targetClosed) return Effect.void
          targetClosed = true
          return rootCdp.send(Cdp.Target.closeTarget, { targetId }).pipe(Effect.ignore)
        })
      const { targetId } = yield* InternalLifecycle.acquireRemote({
        ownerScope: scope,
        acquire: rootCdp.send(Cdp.Target.createTarget, {
          url: "about:blank",
          browserContextId
        }).pipe(CdpErrors.mapCdpError),
        release: (created) => closeTargetOnce(created.targetId)
      })
      const handle = yield* registerPage(targetId, closeTargetOnce(targetId))
      if (options.pageSetups !== undefined) {
        yield* InternalDrivers.runPageSetups(handle.page, options.pageSetups)
      }
      return handle.page
    })
  )

  const attachPopupTarget = (
    targetId: Cdp.TargetId,
    openerTargetId?: Cdp.TargetId | undefined,
    openerFrameId?: CdpPageProtocol.FrameId | undefined
  ): Effect.Effect<void> =>
    Effect.uninterruptibleMask((restore) =>
      Effect.gen(function*() {
        if (
          getClosedTarget() !== undefined ||
          activePages.has(targetId) ||
          popupScopes.has(targetId) ||
          options.isTargetDestroyed?.(targetId) === true
        ) {
          return
        }
        const popupScope = yield* Scope.fork(scope)
        popupScopes.set(targetId, popupScope)
        yield* Scope.addFinalizer(
          popupScope,
          Effect.sync(() => {
            if (popupScopes.get(targetId) === popupScope) {
              popupScopes.delete(targetId)
            }
          })
        )
        if (
          getClosedTarget() !== undefined ||
          options.isTargetDestroyed?.(targetId) === true
        ) {
          yield* Scope.close(popupScope, Exit.void)
          return
        }
        const closePopupTarget = Effect.suspend(() =>
          options.isTargetDestroyed?.(targetId) === true
            ? Effect.void
            : rootCdp.send(Cdp.Target.closeTarget, { targetId }).pipe(Effect.ignore)
        )
        const exit = yield* restore(
          registerPage(targetId, closePopupTarget).pipe(Scope.provide(popupScope))
        ).pipe(Effect.exit)
        if (Exit.isFailure(exit)) {
          const stale = activePages.get(targetId)
          if (stale !== undefined) {
            stale.markDestroyed()
            activePages.delete(targetId)
          }
          yield* Scope.close(popupScope, Exit.void)
          return
        }
        const handle = exit.value
        if (
          getClosedTarget() !== undefined ||
          options.isTargetDestroyed?.(targetId) === true ||
          handle.isClosed()
        ) {
          handle.markDestroyed()
          if (activePages.get(targetId) === handle) {
            activePages.delete(targetId)
          }
          yield* Scope.close(popupScope, Exit.void)
          return
        }
        if (openerTargetId !== undefined || openerFrameId !== undefined) {
          const lookupOpener = () =>
            (openerTargetId !== undefined ? findPageByFrameId(openerTargetId) : undefined) ??
              (openerFrameId !== undefined ? findPageByFrameId(openerFrameId) : undefined)
          let opener = lookupOpener()
          if (opener === undefined) {
            const pagesToRefresh = Array.from(activePages.values()).filter((p) => p !== handle)
            if (pagesToRefresh.length > 0) {
              yield* restore(
                Effect.forEach(pagesToRefresh, (p) => p.refreshFrameTree, {
                  concurrency: "unbounded",
                  discard: true
                })
              ).pipe(Effect.ignore)
              opener = lookupOpener()
            }
          }
          opener?.notifyPopup(handle.page)
        }
      })
    )

  const addInitScript = <Args extends ReadonlyArray<unknown>>(
    fn: (...args: Args) => void,
    ...args: Args
  ): Effect.Effect<void, BrowserError.BrowserError, Scope.Scope> =>
    Effect.acquireRelease(
      Effect.gen(function*() {
        yield* ensureOpen
        const source = yield* InternalJs.formatInitScriptSource(fn, args)
        return yield* initScriptSemaphore.withPermit(
          Effect.gen(function*() {
            const id = nextScriptId++
            const pageIds = new Map<Cdp.TargetId, string>()
            const record = { source, pageIds }
            // Register on active pages before publishing into contextInitScripts so concurrent
            // registerPage calls never snapshot an uncommitted script.
            yield* Effect.forEach(
              Array.from(activePages.entries()),
              ([targetId, handle]) =>
                handle.addInitScriptSource(source).pipe(
                  Effect.tap((scriptId) =>
                    Effect.sync(() => {
                      pageIds.set(targetId, scriptId)
                    })
                  )
                ),
              { concurrency: "unbounded", discard: true }
            ).pipe(
              Effect.onError(() =>
                Effect.forEach(
                  Array.from(pageIds.entries()),
                  ([targetId, scriptId]) => {
                    const handle = activePages.get(targetId)
                    return handle !== undefined ? handle.removeInitScriptId(scriptId) : Effect.void
                  },
                  { concurrency: "unbounded", discard: true }
                )
              )
            )
            contextInitScripts.set(id, record)
            return id
          })
        )
      }),
      (id) =>
        initScriptSemaphore.withPermit(
          Effect.gen(function*() {
            const record = contextInitScripts.get(id)
            if (record === undefined) return
            contextInitScripts.delete(id)
            yield* Effect.forEach(
              Array.from(record.pageIds.entries()),
              ([targetId, scriptId]) => {
                const handle = activePages.get(targetId)
                return handle !== undefined ? handle.removeInitScriptId(scriptId) : Effect.void
              },
              { concurrency: "unbounded", discard: true }
            )
          })
        )
    ).pipe(Effect.asVoid)

  const cookies = (
    urls?: ReadonlyArray<string> | undefined
  ): Effect.Effect<ReadonlyArray<BrowserContext.Cookie>, BrowserError.BrowserError> =>
    ensureOpen.pipe(
      Effect.andThen(rootCdp.send(Storage.getCookies, { browserContextId }).pipe(CdpErrors.mapCdpError)),
      Effect.map((result) => {
        const mapped: ReadonlyArray<BrowserContext.Cookie> = result.cookies.map((c) => {
          const expires = c.session || typeof c.expires !== "number" || !Number.isFinite(c.expires) || c.expires < 0
            ? undefined
            : c.expires
          return {
            name: c.name,
            value: c.value,
            domain: c.domain,
            path: c.path,
            ...(expires !== undefined ? { expires } : {}),
            httpOnly: c.httpOnly,
            secure: c.secure,
            ...(c.sameSite !== undefined ? { sameSite: c.sameSite } : {})
          }
        })
        if (urls === undefined || urls.length === 0) return mapped
        const parsedUrls: Array<URL> = []
        for (const u of urls) {
          try {
            parsedUrls.push(new URL(u))
          } catch {
            // ignore invalid filter URL
          }
        }
        return mapped.filter((cookie) => parsedUrls.some((u) => InternalJs.cookieMatchesUrl(cookie, u)))
      })
    )

  const setCookies = (
    input: ReadonlyArray<BrowserContext.SetCookieInput>
  ): Effect.Effect<void, BrowserError.BrowserError> =>
    ensureOpen.pipe(
      Effect.andThen(
        cookieSemaphore.withPermit(
          rootCdp.send(Storage.setCookies, {
            browserContextId,
            cookies: input.map((c) => ({
              name: c.name,
              value: InternalEncoding.revealSecret(c.value),
              url: c.url,
              domain: c.domain,
              path: c.path,
              expires: c.expires,
              httpOnly: c.httpOnly,
              secure: c.secure,
              sameSite: c.sameSite
            }))
          }).pipe(CdpErrors.mapCdpError)
        )
      )
    )

  const cookieToCdpParam = (c: Network.Cookie): Network.CookieParam => {
    const expires = !c.session && typeof c.expires === "number" && Number.isFinite(c.expires) && c.expires >= 0
      ? c.expires
      : undefined
    return {
      name: c.name,
      value: c.value,
      domain: c.domain,
      path: c.path,
      secure: c.secure,
      httpOnly: c.httpOnly,
      ...(c.sameSite !== undefined ? { sameSite: c.sameSite } : {}),
      ...(expires !== undefined ? { expires } : {}),
      ...(c.priority !== undefined ? { priority: c.priority } : {}),
      ...(c.sourceScheme !== undefined ? { sourceScheme: c.sourceScheme } : {}),
      ...(typeof c.sourcePort === "number" ? { sourcePort: c.sourcePort } : {}),
      ...(c.partitionKey !== undefined ? { partitionKey: c.partitionKey } : {})
    }
  }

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
        Effect.andThen(
          cookieSemaphore.withPermit(
            rootCdp.send(Storage.clearCookies, { browserContextId }).pipe(CdpErrors.mapCdpError)
          )
        )
      )
    }
    return cookieSemaphore.withPermit(
      Effect.gen(function*() {
        yield* ensureOpen
        const raw = yield* rootCdp.send(Storage.getCookies, { browserContextId }).pipe(CdpErrors.mapCdpError)
        const kept = raw.cookies.filter((c) =>
          !(
            InternalJs.matchesStringOrRegExp(filter.name, c.name) &&
            InternalJs.matchesStringOrRegExp(filter.domain, c.domain) &&
            InternalJs.matchesStringOrRegExp(filter.path, c.path)
          )
        )
        if (kept.length === raw.cookies.length) return
        const keptParams = kept.map(cookieToCdpParam)
        yield* Effect.uninterruptible(
          Effect.gen(function*() {
            yield* rootCdp.send(Storage.clearCookies, { browserContextId }).pipe(CdpErrors.mapCdpError)
            if (keptParams.length > 0) {
              yield* rootCdp.send(Storage.setCookies, {
                browserContextId,
                cookies: keptParams
              }).pipe(CdpErrors.mapCdpError)
            }
          })
        )
      })
    )
  }

  const grantPermissions = (
    permissions: ReadonlyArray<BrowserContext.Permission>,
    permOptions?: { readonly origin?: string | undefined }
  ): Effect.Effect<void, BrowserError.BrowserError> =>
    ensureOpen.pipe(
      Effect.andThen(
        rootCdp.send(CdpBrowser.grantPermissions, {
          permissions: mapPermissionsToCdp(permissions),
          origin: permOptions?.origin,
          browserContextId
        }).pipe(CdpErrors.mapCdpError)
      )
    )

  const clearPermissions: Effect.Effect<void, BrowserError.BrowserError> = ensureOpen.pipe(
    Effect.andThen(
      rootCdp.send(
        CdpBrowser.resetPermissions,
        { browserContextId }
      ).pipe(CdpErrors.mapCdpError)
    )
  )

  const pages: Effect.Effect<ReadonlyArray<Page.Page>, BrowserError.BrowserError> = ensureOpen.pipe(
    Effect.andThen(Effect.sync(() => Array.from(activePages.values(), (h) => h.page)))
  )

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

  const contextDriver: InternalDrivers.BrowserContextDriver = {
    id: browserContextId,
    isDefault,
    get browser() {
      return options.getBrowser()
    },
    baseUrl: contextOptions?.baseUrl,
    newPage,
    pages,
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

  context = InternalProtos.makeBrowserContextHandle(contextDriver)

  return {
    id: browserContextId,
    isDefault,
    context,
    close: disposeBestEffort,
    pageCount: () => activePages.size,
    getActivePages: () => Array.from(activePages.values()),
    downloadDir: options.downloadDir,
    findPageByFrameId,
    onTargetDestroyed,
    endChannels,
    attachPopupTarget
  }
})
