import * as BidiBrowserProtocol from "../../bidi-protocol/Browser.ts"
import * as BrowsingContext from "../../bidi-protocol/BrowsingContext.ts"
import * as Session from "../../bidi-protocol/Session.ts"
import type * as Bidi from "../../bidi/Bidi.ts"
import * as BidiClient from "../../bidi/BidiClient.ts"
import * as BidiTransport from "../../bidi/BidiTransport.ts"
import * as Cause from "effect/Cause"
import * as Deferred from "effect/Deferred"
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import type * as FileSystem from "effect/FileSystem"
import * as Option from "effect/Option"
import * as Scope from "effect/Scope"
import type * as Socket from "effect/socket/Socket"
import * as Stream from "effect/Stream"
import type * as Browser from "../../Browser.ts"
import type * as BrowserContext from "../../BrowserContext.ts"
import * as BrowserError from "../../BrowserError.ts"
import type * as Frame from "../../Frame.ts"
import type * as Page from "../../Page.ts"
import * as InternalDownloads from "../downloads.ts"
import * as InternalDrivers from "../drivers.ts"
import * as InternalEncoding from "../encoding.ts"
import * as InternalErrors from "../errors.ts"
import * as InternalJs from "../js.ts"
import * as InternalLifecycle from "../lifecycle.ts"
import * as InternalProtos from "../protos.ts"
import * as InternalServices from "../services.ts"
import * as BidiContext from "./context.ts"
import * as BidiErrors from "./errors.ts"
import type * as BidiPage from "./page.ts"

const CORE_SUBSCRIBED_EVENTS: ReadonlyArray<string> = [
  "browsingContext.contextCreated",
  "browsingContext.contextDestroyed",
  "browsingContext.domContentLoaded",
  "browsingContext.fragmentNavigated",
  "browsingContext.load",
  "browsingContext.navigationCommitted",
  "browsingContext.userPromptOpened",
  "log.entryAdded",
  "network.beforeRequestSent",
  "network.fetchError",
  "network.responseCompleted",
  "network.responseStarted"
]

const OPTIONAL_SUBSCRIBED_EVENTS: ReadonlyArray<string> = [
  "browsingContext.navigationStarted",
  "browsingContext.navigationFailed",
  "browsingContext.navigationAborted",
  "browsingContext.historyUpdated",
  "browsingContext.downloadWillBegin",
  "browsingContext.downloadEnd",
  "input.fileDialogOpened"
]

const MAX_POPUP_OPENERS = 256
const MAX_DESTROYED_CONTEXTS = 256
const MAX_CHILD_FRAME_PARENTS = 512
const MAX_PENDING_DOWNLOADS = 128

interface BufferedDownloadEnd {
  readonly status: "complete" | "canceled"
  readonly filepath?: string | undefined
}

const isUnknownCommandError = (error: BrowserError.BrowserError): boolean =>
  BidiErrors.isUnsupportedProtocolError(error)

const resolveDownloadId = (ev: {
  readonly download?: unknown
  readonly navigation?: unknown
}): string | undefined => {
  if (typeof ev.download === "string" && ev.download.length > 0) return ev.download
  if (typeof ev.navigation === "string" && ev.navigation.length > 0) return ev.navigation
  return undefined
}

const proxyConfigToBidi = (
  proxy: BrowserContext.ContextOptions["proxy"]
): Session.ProxyConfiguration | undefined => {
  if (proxy === undefined) return undefined
  const trimmed = proxy.server.replace(/\/+$/, "")
  const server = trimmed.replace(/^https?:\/\//i, "")
  if (/^socks(?:4a?|5h?)?:\/\//i.test(trimmed)) {
    const isSocks4 = /^socks4a?:\/\//i.test(trimmed)
    return {
      proxyType: "manual",
      socksProxy: trimmed.replace(/^socks(?:4a?|5h?)?:\/\//i, ""),
      socksVersion: isSocks4 ? 4 : 5,
      noProxy: proxy.bypass
    }
  }
  return {
    proxyType: "manual",
    httpProxy: server,
    sslProxy: server,
    noProxy: proxy.bypass
  }
}

/** @internal */
export const makeBrowser = Effect.fnUntraced(function*(options?: {
  readonly defaultTimeout?: Duration.Input | undefined
  readonly capabilities?: Session.CapabilityRequest | undefined
  readonly downloadsPath?: string | undefined
  readonly explicitDownloadsPath?: boolean | undefined
  readonly fs?: FileSystem.FileSystem | undefined
}): Effect.fn.Return<Browser.Browser, BrowserError.BrowserError, Scope.Scope | BidiClient.BidiClient> {
  const bidi = yield* BidiClient.BidiClient
  const browserScope = yield* Scope.Scope
  const defaultTimeout = options?.defaultTimeout !== undefined
    ? Duration.fromInputUnsafe(options.defaultTimeout)
    : undefined
  const browserDownloadsPath = options?.downloadsPath
  const explicitBrowserDownloadsPath = options?.explicitDownloadsPath ?? (browserDownloadsPath !== undefined)
  const fs = options?.fs

  let closed = false
  let ownsSession = false
  let capabilities: Session.CapabilityResponse | undefined = undefined
  const activeContexts = new Map<BidiBrowserProtocol.UserContext, BidiContext.ContextHandle>()
  const downloadTracker = InternalDownloads.makeDownloadTracker()
  const destroyedContexts = new Set<BrowsingContext.BrowsingContext>()
  const pendingDownloadIds = new Set<string>()
  const pendingDownloadEnds = new Map<string, BufferedDownloadEnd>()
  const isContextDestroyed = (contextId: BrowsingContext.BrowsingContext): boolean => destroyedContexts.has(contextId)
  const recordDestroyedContext = (contextId: BrowsingContext.BrowsingContext): void => {
    InternalJs.addBoundedSet(destroyedContexts, contextId, MAX_DESTROYED_CONTEXTS)
  }

  const markClosed = (): void => {
    if (closed) return
    closed = true
    pendingDownloadIds.clear()
    pendingDownloadEnds.clear()
    downloadTracker.closeBrowser()
    for (const ctx of activeContexts.values()) {
      ctx.endPageChannels()
    }
  }

  yield* Scope.addFinalizer(
    browserScope,
    Effect.suspend(() => {
      markClosed()
      return ownsSession ? bidi.send(Session.end).pipe(Effect.ignore) : Effect.void
    })
  )

  // Check if a session already exists; if the remote end is ready, create one interruptibly
  // while ensuring Session.end runs if the caller is interrupted while session.new is in flight.
  const status = yield* bidi.send(Session.status).pipe(Effect.option)
  if (Option.isNone(status) || status.value.ready) {
    yield* Effect.uninterruptibleMask((restore) =>
      Effect.gen(function*() {
        let abandoned = false
        let createdSession = false
        const fiber = yield* bidi.send(Session.new$, {
          capabilities: {
            alwaysMatch: {
              unhandledPromptBehavior: { default: "ignore" },
              ...options?.capabilities
            }
          }
        }).pipe(
          BidiErrors.mapBidiError,
          Effect.tap((created) =>
            Effect.uninterruptible(
              Effect.suspend(() => {
                if (abandoned) {
                  return bidi.send(Session.end).pipe(Effect.ignore)
                }
                capabilities = created.capabilities
                ownsSession = true
                createdSession = true
                return Effect.void
              })
            )
          ),
          Effect.forkDetach({ startImmediately: true, uninterruptible: false })
        )
        const exit = yield* Effect.exit(restore(Fiber.join(fiber)))
        if (Exit.isFailure(exit)) {
          abandoned = true
          if (createdSession) {
            ownsSession = false
            yield* bidi.send(Session.end).pipe(Effect.ignore)
          }
          return yield* Effect.failCause(exit.cause)
        }
      })
    )
  }

  // Subscribe to core BiDi events once for the session
  yield* bidi.send(Session.subscribe, {
    events: CORE_SUBSCRIBED_EVENTS
  }).pipe(BidiErrors.mapBidiError)

  for (const eventName of OPTIONAL_SUBSCRIBED_EVENTS) {
    yield* bidi.send(Session.subscribe, { events: [eventName] }).pipe(
      BidiErrors.mapBidiError,
      Effect.asVoid,
      Effect.catch((error) =>
        BidiErrors.isUnsupportedProtocolError(error) ||
          (error.reason._tag === "ProtocolError" && error.reason.code === "invalid argument")
          ? Effect.logDebug("Optional BiDi event subscription unsupported", { eventName, error })
          : Effect.fail(error)
      )
    )
  }

  const applyDownloadBehavior = (
    userContext: BidiBrowserProtocol.UserContext,
    downloadBehavior: BidiBrowserProtocol.DownloadBehavior,
    ignoreUnknownCommand: boolean
  ): Effect.Effect<void, BrowserError.BrowserError> =>
    bidi.send(BidiBrowserProtocol.setDownloadBehavior, {
      downloadBehavior,
      userContexts: [userContext]
    }).pipe(
      BidiErrors.mapBidiError,
      Effect.catch((error) => {
        if (isUnknownCommandError(error)) {
          return ignoreUnknownCommand
            ? Effect.void
            : Effect.fail(
              InternalErrors.fromReason(
                new BrowserError.UnsupportedError({
                  feature: "browser.setDownloadBehavior",
                  description: "WebDriver BiDi remote end does not support browser.setDownloadBehavior"
                })
              )
            )
        }
        return Effect.fail(error)
      })
    )

  if (browserDownloadsPath !== undefined && (explicitBrowserDownloadsPath || fs !== undefined)) {
    yield* applyDownloadBehavior(
      "default",
      { type: "allowed", destinationFolder: browserDownloadsPath },
      !explicitBrowserDownloadsPath
    )
  }

  const ensureOpen: Effect.Effect<void, BrowserError.BrowserError> = Effect.suspend(() =>
    closed
      ? Effect.fail(InternalErrors.fromReason(new BrowserError.ClosedError({ target: "browser" })))
      : Effect.void
  )

  let browser!: Browser.Browser

  const version: Effect.Effect<Browser.BrowserVersion, BrowserError.BrowserError> = ensureOpen.pipe(
    Effect.andThen(
      Effect.sync((): Browser.BrowserVersion => ({
        product: capabilities !== undefined
          ? `${capabilities.browserName}/${capabilities.browserVersion}`
          : "unknown",
        userAgent: capabilities?.userAgent
      }))
    )
  )

  const contexts: Effect.Effect<
    ReadonlyArray<BrowserContext.BrowserContext>,
    BrowserError.BrowserError
  > = ensureOpen.pipe(
    Effect.andThen(Effect.sync(() => Array.from(activeContexts.values(), (h) => h.context)))
  )

  const contextInfos: Effect.Effect<
    ReadonlyArray<InternalDrivers.ContextInfoRecord>,
    BrowserError.BrowserError
  > = ensureOpen.pipe(
    Effect.andThen(
      Effect.sync(() =>
        Array.from(activeContexts.values(), (h): InternalDrivers.ContextInfoRecord => ({
          id: h.driver.id,
          isDefault: h.driver.isDefault,
          pageCount: h.getPageCount()
        }))
      )
    )
  )

  const defaultHandle = yield* BidiContext.makeContext({
    bidi,
    getBrowser: () => browser,
    userContext: "default",
    isDefault: true,
    defaultTimeout,
    scope: browserScope,
    isBrowserClosed: () => closed,
    isContextDestroyed,
    isOwnedByOtherPage: (frameId, selfPageId) => isOwnedByOtherPage(frameId, selfPageId),
    hydrateContextTree: () => hydrateContextTree,
    onClose: () => {
      downloadTracker.closeContext("default")
    }
  })

  browser = InternalProtos.makeBrowserView({
    version,
    defaultContext: defaultHandle.context,
    contexts,
    contextInfos,
    bidiClient: bidi,
    createContext: (view, config, contextOptions) =>
      InternalLifecycle.isolateScope(
        Effect.gen(function*() {
          yield* ensureOpen
          const mergedOptions = InternalDrivers.mergeContextOptions(config.defaultContext, contextOptions)
          if (mergedOptions?.permissions !== undefined && mergedOptions.permissions.length > 0) {
            return yield* InternalErrors.fromReason(
              new BrowserError.UnsupportedError({
                feature: "contextOptions.permissions",
                description:
                  "WebDriver BiDi requires an explicit origin; use BrowserContext.grantPermissions(permissions, { origin })"
              })
            )
          }
          const acceptDownloads = mergedOptions?.acceptDownloads
          const userDownloadsPath = mergedOptions?.downloadsPath ??
            (explicitBrowserDownloadsPath ? browserDownloadsPath : undefined)
          if (
            acceptDownloads === true &&
            userDownloadsPath === undefined &&
            (fs === undefined || browserDownloadsPath === undefined)
          ) {
            return yield* InternalErrors.fromReason(
              new BrowserError.UnsupportedError({
                feature: "acceptDownloads",
                description:
                  "acceptDownloads: true requires downloadsPath when connected to a remote WebDriver BiDi endpoint"
              })
            )
          }
          const ctxScope = yield* Scope.Scope
          // Allocate context-scoped temp subdir BEFORE acquireRemote so LIFO removes the userContext first
          const destinationFolder = acceptDownloads === false
            ? undefined
            : userDownloadsPath !== undefined
            ? userDownloadsPath
            : fs !== undefined && browserDownloadsPath !== undefined
            ? yield* fs.makeTempDirectoryScoped({
              directory: browserDownloadsPath,
              prefix: "ctx-"
            }).pipe(
              Effect.mapError((cause) =>
                InternalErrors.fromReason(
                  new BrowserError.LaunchError({
                    description: "Failed to create temporary downloads directory for browser context",
                    cause
                  })
                )
              )
            )
            : undefined

          let handle: BidiContext.ContextHandle | undefined = undefined
          const { userContext } = yield* InternalLifecycle.acquireRemote({
            ownerScope: browserScope,
            acquire: bidi.send(BidiBrowserProtocol.createUserContext, {
              acceptInsecureCerts: mergedOptions?.ignoreHttpsErrors,
              proxy: proxyConfigToBidi(mergedOptions?.proxy),
              unhandledPromptBehavior: { default: "ignore" }
            }).pipe(BidiErrors.mapBidiError),
            release: ({ userContext }) =>
              handle !== undefined
                ? handle.driver.close.pipe(Effect.ignore)
                : bidi.send(BidiBrowserProtocol.removeUserContext, { userContext }).pipe(Effect.ignore)
          })

          if (acceptDownloads === false) {
            yield* applyDownloadBehavior(userContext, { type: "denied" }, false)
          } else if (destinationFolder !== undefined) {
            const isExplicit = acceptDownloads !== undefined || userDownloadsPath !== undefined
            yield* applyDownloadBehavior(
              userContext,
              { type: "allowed", destinationFolder },
              !isExplicit
            )
          }

          handle = yield* BidiContext.makeContext({
            bidi,
            getBrowser: () => view,
            userContext,
            isDefault: false,
            contextOptions: mergedOptions,
            pageSetups: config.pageSetups,
            defaultTimeout,
            scope: ctxScope,
            isBrowserClosed: () => closed,
            isContextDestroyed,
            isOwnedByOtherPage: (frameId, selfPageId) => isOwnedByOtherPage(frameId, selfPageId),
            hydrateContextTree: () => hydrateContextTree,
            onClose: () => {
              activeContexts.delete(userContext)
              downloadTracker.closeContext(userContext)
            }
          })
          activeContexts.set(userContext, handle)
          for (const setup of config.contextSetups) {
            yield* Effect.provideService(setup, InternalServices.BrowserContext, handle.context)
          }
          return handle.context
        })
      )
  })

  activeContexts.set("default", defaultHandle)

  const popupOpeners = new Map<
    BrowsingContext.BrowsingContext,
    {
      readonly userContext: BidiBrowserProtocol.UserContext
      readonly openerContext: BrowsingContext.BrowsingContext
    }
  >()

  const recordPopupOpener = (
    popupContext: BrowsingContext.BrowsingContext,
    userContext: BidiBrowserProtocol.UserContext,
    openerContext: BrowsingContext.BrowsingContext
  ): void => {
    InternalJs.setBoundedMap(popupOpeners, popupContext, { userContext, openerContext }, MAX_POPUP_OPENERS)
  }

  const childFrameParents = new Map<BrowsingContext.BrowsingContext, BrowsingContext.BrowsingContext>()

  const recordChildFrameParent = (
    childContext: BrowsingContext.BrowsingContext,
    parentContext: BrowsingContext.BrowsingContext
  ): void => {
    InternalJs.setBoundedMap(childFrameParents, childContext, parentContext, MAX_CHILD_FRAME_PARENTS)
  }

  const recordChildTree = (
    children: BrowsingContext.InfoList,
    parentContext: BrowsingContext.BrowsingContext
  ): void => {
    for (const child of children) {
      recordChildFrameParent(child.context, parentContext)
      if (child.children != null) {
        recordChildTree(child.children, child.context)
      }
    }
  }

  const resolveRootContext = (
    frameId: BrowsingContext.BrowsingContext
  ): BrowsingContext.BrowsingContext => {
    let cur = frameId
    const seen = new Set<BrowsingContext.BrowsingContext>([cur])
    while (true) {
      const parent = childFrameParents.get(cur)
      if (parent === undefined || seen.has(parent)) return cur
      seen.add(parent)
      cur = parent
    }
  }

  type DownloadOwner = {
    readonly contextKey: BidiBrowserProtocol.UserContext
    readonly context: BidiContext.ContextHandle
    readonly page: BidiPage.PageHandle
  }

  const searchPage = (
    targetFrameId: BrowsingContext.BrowsingContext,
    preferredUserContext?: BidiBrowserProtocol.UserContext | undefined
  ): DownloadOwner | undefined => {
    if (preferredUserContext !== undefined) {
      const preferred = activeContexts.get(preferredUserContext)
      if (preferred !== undefined) {
        const page = preferred.findPageByFrame(targetFrameId)
        if (page !== undefined) {
          return { contextKey: preferredUserContext, context: preferred, page }
        }
      }
    }
    for (const [contextKey, ctxHandle] of activeContexts) {
      if (contextKey === preferredUserContext) continue
      const page = ctxHandle.findPageByFrame(targetFrameId)
      if (page !== undefined) {
        return { contextKey, context: ctxHandle, page }
      }
    }
    return undefined
  }

  const findOpenerInChain = (
    startContextId: BrowsingContext.BrowsingContext,
    requireDownloadSubscriber: boolean
  ): DownloadOwner | undefined => {
    let entry = popupOpeners.get(startContextId)
    const seen = new Set<BrowsingContext.BrowsingContext>([startContextId])
    while (entry !== undefined && !seen.has(entry.openerContext)) {
      seen.add(entry.openerContext)
      const openerRoot = resolveRootContext(entry.openerContext)
      const match = searchPage(entry.openerContext, entry.userContext) ??
        (openerRoot !== entry.openerContext ? searchPage(openerRoot, entry.userContext) : undefined)
      if (match !== undefined && (!requireDownloadSubscriber || match.page.hasDownloadSubscribers())) {
        return match
      }
      entry = popupOpeners.get(entry.openerContext) ??
        (openerRoot !== entry.openerContext ? popupOpeners.get(openerRoot) : undefined)
    }
    return undefined
  }

  const resolveDownloadOwner = (
    frameId: BrowsingContext.BrowsingContext,
    userContext?: BidiBrowserProtocol.UserContext | undefined
  ): DownloadOwner | undefined => {
    const rootContextId = resolveRootContext(frameId)
    const direct = searchPage(frameId, userContext) ??
      (rootContextId !== frameId ? searchPage(rootContextId, userContext) : undefined)
    if (direct !== undefined) {
      if (
        popupOpeners.has(direct.page.id) &&
        !direct.page.hasDownloadSubscribers()
      ) {
        const url = direct.page.mainFrameUrl()
        if (url === "" || url === "about:blank") {
          const opener = findOpenerInChain(direct.page.id, true)
          if (opener !== undefined) return opener
        }
      }
      return direct
    }
    return findOpenerInChain(frameId, false) ??
      (rootContextId !== frameId ? findOpenerInChain(rootContextId, false) : undefined)
  }

  const applyDownloadEnd = (
    downloadId: string,
    status: "complete" | "canceled",
    filepath: string | undefined
  ): void => {
    if (status === "complete") {
      if (typeof filepath === "string" && filepath.length > 0) {
        downloadTracker.complete(downloadId, filepath)
      } else {
        downloadTracker.fail(downloadId, "Download completed without a file path")
      }
    } else if (status === "canceled") {
      downloadTracker.cancel(downloadId)
    }
  }

  const registerDownloadForOwner = (
    downloadId: string,
    ev: BrowsingContext.DownloadWillBeginParams,
    owner: DownloadOwner
  ): void => {
    if (closed || owner.context.acceptDownloads === false) return
    const entry = downloadTracker.begin({
      id: downloadId,
      contextKey: owner.contextKey,
      url: ev.url,
      suggestedFilename: ev.suggestedFilename,
      page: owner.page.page,
      defaultTimeout,
      onCancel: () =>
        Effect.fail(
          InternalErrors.fromReason(
            new BrowserError.UnsupportedError({
              feature: "download.cancel",
              description: "WebDriver BiDi does not support canceling in-progress downloads"
            })
          )
        )
    })
    owner.page.notifyDownload(entry.download)
  }

  const isOwnedByOtherPage = (
    frameId: BrowsingContext.BrowsingContext,
    selfPageId: BrowsingContext.BrowsingContext
  ): boolean => {
    const rootContextId = resolveRootContext(frameId)
    const owner = searchPage(frameId) ?? (rootContextId !== frameId ? searchPage(rootContextId) : undefined)
    return owner !== undefined && owner.page.id !== selfPageId
  }

  let inFlightTree: Deferred.Deferred<Option.Option<BrowsingContext.GetTreeResult>> | undefined = undefined
  const hydrateContextTree: Effect.Effect<Option.Option<BrowsingContext.GetTreeResult>> = Effect.suspend(() => {
    if (inFlightTree !== undefined) return Deferred.await(inFlightTree)
    const deferred = Deferred.makeUnsafe<Option.Option<BrowsingContext.GetTreeResult>>()
    inFlightTree = deferred
    return Effect.uninterruptibleMask((restore) =>
      restore(bidi.send(BrowsingContext.getTree, {}).pipe(Effect.option)).pipe(
        Effect.tap((tree) =>
          Effect.sync(() => {
            if (Option.isSome(tree)) {
              for (const root of tree.value.contexts) {
                if (root.children != null) {
                  recordChildTree(root.children, root.context)
                }
              }
            }
          })
        ),
        Effect.onExit((exit) =>
          Effect.sync(() => {
            if (inFlightTree === deferred) inFlightTree = undefined
            Deferred.doneUnsafe(deferred, Exit.isSuccess(exit) ? exit : Exit.succeed(Option.none()))
          })
        )
      )
    )
  })

  const resolveDownloadOwnerAsync = (
    downloadId: string,
    ev: BrowsingContext.DownloadWillBeginParams
  ): Effect.Effect<void> =>
    Effect.gen(function*() {
      // Allow page event fibers a turn to process already-queued contextCreated events
      yield* Effect.yieldNow
      if (closed) return
      let owner = resolveDownloadOwner(ev.context, ev.userContext)
      if (owner === undefined) {
        yield* hydrateContextTree
        if (closed) return
        owner = resolveDownloadOwner(ev.context, ev.userContext)
      }
      const buffered = pendingDownloadEnds.get(downloadId)
      pendingDownloadIds.delete(downloadId)
      pendingDownloadEnds.delete(downloadId)
      if (owner === undefined || closed) return
      registerDownloadForOwner(downloadId, ev, owner)
      if (buffered !== undefined) {
        applyDownloadEnd(downloadId, buffered.status, buffered.filepath)
      }
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          pendingDownloadIds.delete(downloadId)
          pendingDownloadEnds.delete(downloadId)
        })
      )
    )

  // Single wire-ordered event loop handling popups, context destruction, child frames, and downloads
  const rawStream = yield* bidi.subscribeRaw().pipe(BidiErrors.mapBidiError)
  yield* Stream.runForEach(rawStream, (raw) => {
    if (raw.params == null) return Effect.void
    switch (raw.method) {
      case BrowsingContext.contextCreated.method: {
        const ev = raw.params as unknown as BrowsingContext.ContextCreatedParameters
        if (typeof ev.context !== "string") return Effect.void
        destroyedContexts.delete(ev.context)
        if (Array.isArray(ev.children)) {
          recordChildTree(ev.children, ev.context)
        }
        if (ev.parent != null) {
          recordChildFrameParent(ev.context, ev.parent)
          return Effect.void
        }
        if (ev.originalOpener == null) return Effect.void
        const userContext = ev.userContext ?? "default"
        const ctxHandle = activeContexts.get(userContext)
        if (ctxHandle === undefined) return Effect.void
        recordPopupOpener(ev.context, userContext, ev.originalOpener)
        return ctxHandle.attachPopupContext(ev.context, ev.originalOpener).pipe(
          Effect.forkIn(browserScope),
          Effect.asVoid
        )
      }
      case BrowsingContext.contextDestroyed.method: {
        const ev = raw.params as unknown as BrowsingContext.Info
        if (typeof ev.context !== "string") return Effect.void
        if (ev.parent == null) {
          recordDestroyedContext(ev.context)
        }
        const closeEffects: Array<Effect.Effect<void>> = []
        for (const ctxHandle of activeContexts.values()) {
          const closeEffect = ctxHandle.onContextDestroyed(ev.context, ev.children)
          if (closeEffect !== undefined) {
            closeEffects.push(closeEffect)
          }
        }
        return closeEffects.length === 0
          ? Effect.void
          : closeEffects.length === 1
          ? closeEffects[0]
          : Effect.all(closeEffects, { discard: true })
      }
      case BrowsingContext.downloadWillBegin.method: {
        const ev = raw.params as unknown as BrowsingContext.DownloadWillBeginParams
        if (typeof ev.context !== "string") return Effect.void
        const downloadId = resolveDownloadId(ev)
        if (downloadId === undefined) return Effect.void
        const owner = resolveDownloadOwner(ev.context, ev.userContext)
        if (owner !== undefined) {
          registerDownloadForOwner(downloadId, ev, owner)
          return Effect.void
        }
        if (pendingDownloadIds.has(downloadId)) return Effect.void
        const evicted = InternalJs.addBoundedSet(pendingDownloadIds, downloadId, MAX_PENDING_DOWNLOADS)
        if (evicted !== undefined) {
          pendingDownloadEnds.delete(evicted)
        }
        return resolveDownloadOwnerAsync(downloadId, ev).pipe(
          Effect.forkIn(browserScope),
          Effect.asVoid
        )
      }
      case BrowsingContext.downloadEnd.method: {
        const ev = raw.params as unknown as BrowsingContext.DownloadEndParams
        const downloadId = resolveDownloadId(ev)
        if (downloadId === undefined) return Effect.void
        if (ev.status === "complete" || ev.status === "canceled") {
          const filepath = ev.status === "complete" ? ev.filepath ?? undefined : undefined
          if (pendingDownloadIds.has(downloadId)) {
            pendingDownloadEnds.set(downloadId, { status: ev.status, filepath })
            return Effect.void
          }
          applyDownloadEnd(downloadId, ev.status, filepath)
        }
        return Effect.void
      }
      default:
        return Effect.void
    }
  }).pipe(
    Effect.onExit((exit) =>
      Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause) ? Effect.void : Effect.sync(markClosed)
    ),
    Effect.ignore,
    Effect.forkScoped
  )

  return browser
})

/** @internal */
export const normalizeBidiEndpoint = (endpoint: string, upgradeHttp = false): string => {
  try {
    const parsed = new URL(endpoint)
    if (upgradeHttp) {
      if (parsed.protocol === "http:") parsed.protocol = "ws:"
      else if (parsed.protocol === "https:") parsed.protocol = "wss:"
    }
    if (parsed.pathname === "" || parsed.pathname === "/") {
      parsed.pathname = "/session"
    }
    return parsed.toString()
  } catch {
    return endpoint
  }
}

/** @internal */
export const connectBidiWebSocket = (
  endpoint: string | Effect.Effect<string>,
  options?: {
    readonly bidiTimeout?: Duration.Input | undefined
    readonly defaultTimeout?: Duration.Input | undefined
    readonly openTimeout?: Duration.Input | undefined
    readonly capabilities?: Session.CapabilityRequest | undefined
    readonly downloadsPath?: string | undefined
    readonly headers?: Page.HeadersInput | undefined
    readonly highWaterMark?: number | undefined
    readonly protocols?: string | Array<string> | undefined
    readonly upgradeHttp?: boolean | undefined
  } | undefined
): Effect.Effect<Browser.Browser, BrowserError.BrowserError, Scope.Scope | Socket.WebSocketConstructor> =>
  Effect.gen(function*() {
    const upgradeHttp = options?.upgradeHttp === true
    const resolvedUrl = typeof endpoint === "string"
      ? normalizeBidiEndpoint(endpoint, upgradeHttp)
      : Effect.map(endpoint, (url) => normalizeBidiEndpoint(url, upgradeHttp))
    const transport = yield* BidiTransport.makeWebSocket(resolvedUrl, {
      openTimeout: options?.openTimeout,
      protocols: options?.protocols,
      headers: InternalEncoding.headerRecordFromInput(options?.headers),
      highWaterMark: options?.highWaterMark
    }).pipe(BidiErrors.mapBidiError)
    const client = yield* BidiClient.make({ timeout: options?.bidiTimeout }).pipe(
      Effect.provideService(BidiTransport.BidiTransport, transport)
    )
    return yield* makeBrowser({
      defaultTimeout: options?.defaultTimeout,
      capabilities: options?.capabilities,
      downloadsPath: options?.downloadsPath,
      explicitDownloadsPath: options?.downloadsPath !== undefined
    }).pipe(Effect.provideService(BidiClient.BidiClient, client))
  })

/** @internal */
export const bidiClientAccessor: Effect.Effect<
  BidiClient.BidiClient,
  BrowserError.BrowserError,
  Browser.Browser
> = Effect.flatMap(InternalServices.Browser, (browser) => {
  const client = InternalDrivers.getBrowserDriver(browser).bidiClient
  return client !== undefined
    ? Effect.succeed(client)
    : Effect.fail(
      InternalErrors.fromReason(
        new BrowserError.UnsupportedError({
          feature: "bidi",
          description: "BiDi client is not available on this browser backend"
        })
      )
    )
})

/** @internal */
export const bidiContextAccessor: Effect.Effect<
  BrowsingContext.BrowsingContext,
  BrowserError.BrowserError,
  Frame.Frame
> = Effect.flatMap(InternalServices.Frame, (frame) => {
  const ctx = InternalDrivers.getFrameDriver(frame).bidiContext
  return ctx !== undefined
    ? Effect.succeed(ctx)
    : Effect.fail(
      InternalErrors.fromReason(
        new BrowserError.UnsupportedError({
          feature: "bidiContext",
          description: "BiDi browsing context is not available on this frame backend"
        })
      )
    )
})

/** @internal */
export const sendBidiCommand = <Method extends string, Params, Result>(
  command: Bidi.Command<Method, Params, Result>,
  ...args: BidiClient.CommandArgs<Params>
): Effect.Effect<Result, BrowserError.BrowserError, Frame.Frame> =>
  Effect.flatMap(InternalServices.Frame, (frame) => {
    const client = InternalDrivers.getFrameDriver(frame).bidiClient
    return client !== undefined
      ? client.send(command, ...args).pipe(BidiErrors.mapBidiError)
      : Effect.fail(
        InternalErrors.fromReason(
          new BrowserError.UnsupportedError({
            feature: "bidi",
            description: "BiDi client is not available on this frame backend"
          })
        )
      )
  })
