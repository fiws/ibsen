import * as CdpBrowser from "@ibsen/cdp-protocol/Browser"
import * as Target from "@ibsen/cdp-protocol/Target"
import * as CdpClient from "@ibsen/cdp/CdpClient"
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import type * as FileSystem from "effect/FileSystem"
import * as Scope from "effect/Scope"
import * as Stream from "effect/Stream"
import type * as Browser from "../../Browser.ts"
import type * as BrowserContext from "../../BrowserContext.ts"
import * as BrowserError from "../../BrowserError.ts"
import type * as Page from "../../Page.ts"
import * as InternalDownloads from "../downloads.ts"
import * as InternalDrivers from "../drivers.ts"
import * as InternalErrors from "../errors.ts"
import * as InternalFiles from "../files.ts"
import * as InternalJs from "../js.ts"
import * as InternalLifecycle from "../lifecycle.ts"
import * as InternalProtos from "../protos.ts"
import * as InternalServices from "../services.ts"
import * as CdpContext from "./context.ts"
import * as CdpErrors from "./errors.ts"
import type * as CdpPage from "./page.ts"

const DEFAULT_CONTEXT_KEY = "__default__"
const MAX_TRACKED_TARGETS = 256
const MAX_PENDING_DOWNLOAD_PROGRESS = 128

interface BufferedDownloadProgress {
  readonly state: "completed" | "canceled"
  readonly filePath?: string | undefined
}

interface BrowserConfig {
  readonly defaultContext: BrowserContext.ContextOptions | undefined
  readonly contextSetups: ReadonlyArray<InternalDrivers.ContextSetupEffect>
  readonly pageSetups: ReadonlyArray<InternalDrivers.PageSetupEffect>
}

/** @internal */
export const makeBrowser = Effect.fnUntraced(function*(options?: {
  readonly defaultTimeout?: Duration.Input | undefined
  readonly downloadsPath?: string | undefined
  readonly tempDownloadsRoot?: string | undefined
  readonly fs?: FileSystem.FileSystem | undefined
}): Effect.fn.Return<Browser.Browser, BrowserError.BrowserError, Scope.Scope | CdpClient.CdpClient> {
  const cdp = yield* CdpClient.CdpClient
  const browserScope = yield* Scope.Scope
  const defaultTimeout = options?.defaultTimeout !== undefined
    ? Duration.fromInputUnsafe(options.defaultTimeout)
    : undefined

  const activeContexts = new Map<string | undefined, CdpContext.ContextHandle>()
  const downloadTracker = InternalDownloads.makeDownloadTracker()
  const downloadDirs = new Map<string, { readonly contextKey: string; readonly dir: string | undefined }>()
  const pendingDownloadGuids = new Set<string>()
  const pendingDownloadProgress = new Map<string, BufferedDownloadProgress>()
  const popupOpeners = new Map<string, string>()
  const destroyedTargets = new Set<string>()

  const recordPopupOpener = (targetId: string, openerId: string): void => {
    InternalJs.setBoundedMap(popupOpeners, targetId, openerId, MAX_TRACKED_TARGETS)
  }

  const recordDestroyedTarget = (targetId: string): void => {
    InternalJs.addBoundedSet(destroyedTargets, targetId, MAX_TRACKED_TARGETS)
  }

  const closeContextDownloads = (contextKey: string): void => {
    for (const [guid, meta] of downloadDirs) {
      if (meta.contextKey === contextKey) {
        downloadDirs.delete(guid)
      }
    }
    downloadTracker.closeContext(contextKey)
  }

  let closed = false
  yield* Scope.addFinalizer(
    browserScope,
    Effect.sync(() => {
      closed = true
      for (const handle of activeContexts.values()) {
        handle.endChannels()
      }
      downloadDirs.clear()
      pendingDownloadGuids.clear()
      pendingDownloadProgress.clear()
      downloadTracker.closeBrowser()
    })
  )

  const ensureOpen: Effect.Effect<void, BrowserError.BrowserError> = Effect.suspend(() =>
    closed
      ? Effect.fail(InternalErrors.fromReason(new BrowserError.ClosedError({ target: "browser" })))
      : Effect.void
  )

  let baseBrowser!: Browser.Browser

  const version: Effect.Effect<Browser.BrowserVersion, BrowserError.BrowserError> = ensureOpen.pipe(
    Effect.andThen(cdp.send(CdpBrowser.getVersion).pipe(CdpErrors.mapCdpError)),
    Effect.map((v) => ({
      product: v.product,
      protocolVersion: v.protocolVersion,
      revision: v.revision,
      userAgent: v.userAgent,
      jsVersion: v.jsVersion
    }))
  )

  const contexts: Effect.Effect<ReadonlyArray<BrowserContext.BrowserContext>, BrowserError.BrowserError> = ensureOpen
    .pipe(
      Effect.andThen(Effect.sync(() => Array.from(activeContexts.values(), (h) => h.context)))
    )

  const contextInfos: Effect.Effect<ReadonlyArray<InternalDrivers.ContextInfoRecord>, BrowserError.BrowserError> =
    ensureOpen.pipe(
      Effect.andThen(
        Effect.sync(() =>
          Array.from(activeContexts.values(), (h): InternalDrivers.ContextInfoRecord => ({
            id: h.id,
            isDefault: h.isDefault,
            pageCount: h.pageCount()
          }))
        )
      )
    )

  const defaultDownloadDir = options?.downloadsPath ?? options?.tempDownloadsRoot
  if (defaultDownloadDir !== undefined) {
    yield* cdp.send(CdpBrowser.setDownloadBehavior, {
      behavior: "allowAndName",
      downloadPath: defaultDownloadDir,
      eventsEnabled: true
    }).pipe(CdpErrors.mapCdpError)
  }

  const defaultHandle = yield* CdpContext.makeContext({
    rootCdp: cdp,
    getBrowser: () => baseBrowser,
    browserContextId: undefined,
    defaultTimeout,
    downloadDir: defaultDownloadDir,
    scope: browserScope,
    isBrowserClosed: () => closed,
    isTargetDestroyed: (targetId) => destroyedTargets.has(targetId),
    onClose: () => {
      closeContextDownloads(DEFAULT_CONTEXT_KEY)
    }
  })

  const buildBrowserHandle = (config: BrowserConfig, isBase: boolean): Browser.Browser => {
    let selfBrowser!: Browser.Browser

    const newContext = (
      contextOptions?: BrowserContext.ContextOptions | undefined
    ): Effect.Effect<BrowserContext.BrowserContext, BrowserError.BrowserError, Scope.Scope> =>
      InternalLifecycle.isolateScope(
        Effect.gen(function*() {
          yield* ensureOpen
          const ctxScope = yield* Scope.Scope
          const mergedOptions = InternalDrivers.mergeContextOptions(config.defaultContext, contextOptions)
          const acceptDownloads = mergedOptions?.acceptDownloads
          const userDownloadsPath = mergedOptions?.downloadsPath ?? options?.downloadsPath
          const fs = options?.fs
          const tempDownloadsRoot = options?.tempDownloadsRoot

          let contextDownloadDir: string | undefined = undefined
          if (acceptDownloads !== false) {
            if (userDownloadsPath !== undefined) {
              contextDownloadDir = userDownloadsPath
            } else if (fs !== undefined) {
              // Allocate BEFORE acquireRemote so LIFO disposes the browser context before removing the subdir
              contextDownloadDir = yield* fs.makeTempDirectoryScoped({
                directory: tempDownloadsRoot,
                prefix: tempDownloadsRoot !== undefined ? "ctx-" : "ibsen-downloads-"
              }).pipe(
                Effect.mapError((cause) =>
                  InternalErrors.fromReason(
                    new BrowserError.LaunchError({
                      description: "Failed to create temporary context downloads directory",
                      cause
                    })
                  )
                )
              )
            } else if (acceptDownloads === true) {
              return yield* InternalErrors.fromReason(
                new BrowserError.UnsupportedError({
                  feature: "acceptDownloads",
                  description:
                    "Enabling acceptDownloads on a remote CDP connection requires specifying downloadsPath on the context or browser"
                })
              )
            }
          }

          let handle: CdpContext.ContextHandle | undefined = undefined
          const { browserContextId } = yield* InternalLifecycle.acquireRemote({
            ownerScope: browserScope,
            acquire: cdp.send(Target.createBrowserContext, {
              disposeOnDetach: true,
              proxyServer: mergedOptions?.proxy?.server,
              proxyBypassList: mergedOptions?.proxy?.bypass?.join(";")
            }).pipe(CdpErrors.mapCdpError),
            release: ({ browserContextId }) =>
              handle !== undefined
                ? handle.close.pipe(Effect.ignore)
                : cdp.send(Target.disposeBrowserContext, { browserContextId }).pipe(Effect.ignore)
          })

          if (acceptDownloads === false) {
            yield* cdp.send(CdpBrowser.setDownloadBehavior, {
              behavior: "deny",
              browserContextId,
              eventsEnabled: false
            }).pipe(CdpErrors.mapCdpError)
          } else if (contextDownloadDir !== undefined) {
            yield* cdp.send(CdpBrowser.setDownloadBehavior, {
              behavior: "allowAndName",
              browserContextId,
              downloadPath: contextDownloadDir,
              eventsEnabled: true
            }).pipe(CdpErrors.mapCdpError)
          }

          handle = yield* CdpContext.makeContext({
            rootCdp: cdp,
            getBrowser: () => selfBrowser,
            browserContextId,
            contextOptions: mergedOptions,
            pageSetups: config.pageSetups,
            defaultTimeout,
            downloadDir: contextDownloadDir,
            scope: ctxScope,
            isBrowserClosed: () => closed,
            isTargetDestroyed: (targetId) => destroyedTargets.has(targetId),
            onClose: () => {
              activeContexts.delete(browserContextId)
              closeContextDownloads(browserContextId)
            }
          })
          activeContexts.set(browserContextId, handle)
          for (const setup of config.contextSetups) {
            yield* Effect.provideService(setup, InternalServices.BrowserContext, handle.context)
          }
          return handle.context
        })
      )

    const newPage = (
      contextOptions?: BrowserContext.ContextOptions | undefined
    ): Effect.Effect<Page.Page, BrowserError.BrowserError, Scope.Scope> =>
      InternalLifecycle.isolateScope(
        Effect.flatMap(newContext(contextOptions), (ctx) => InternalDrivers.getContextDriver(ctx).newPage)
      )

    const defaultContext = isBase && config.pageSetups.length === 0
      ? defaultHandle.context
      : InternalProtos.wrapContextHandle(defaultHandle.context, {
        getBrowser: () => selfBrowser,
        pageSetups: config.pageSetups
      })

    const driver: InternalDrivers.BrowserDriver = {
      version,
      defaultContext,
      contexts,
      contextInfos,
      newContext,
      newPage,
      withDefaultContext: (defaults) =>
        buildBrowserHandle(
          {
            ...config,
            defaultContext: InternalDrivers.mergeContextOptions(config.defaultContext, defaults)
          },
          false
        ),
      withContextSetup: (setup) =>
        buildBrowserHandle(
          {
            ...config,
            contextSetups: [...config.contextSetups, setup]
          },
          false
        ),
      withPageSetup: (setup) =>
        buildBrowserHandle(
          {
            ...config,
            pageSetups: [...config.pageSetups, setup]
          },
          false
        ),
      cdpClient: cdp
    }

    selfBrowser = InternalProtos.makeBrowserHandle(driver)

    return selfBrowser
  }

  baseBrowser = buildBrowserHandle(
    {
      defaultContext: undefined,
      contextSetups: [],
      pageSetups: []
    },
    true
  )

  activeContexts.set(undefined, defaultHandle)

  const findContextAndPageByFrameId = (
    frameId: string
  ): { readonly ctxHandle: CdpContext.ContextHandle; readonly pageHandle: CdpPage.PageHandle } | undefined => {
    for (const ctxHandle of activeContexts.values()) {
      const pageHandle = ctxHandle.findPageByFrameId(frameId)
      if (pageHandle !== undefined) {
        return { ctxHandle, pageHandle }
      }
    }
    return undefined
  }

  const findOpenerInChain = (
    startTargetId: string,
    requireDownloadSubscriber: boolean
  ): { readonly ctxHandle: CdpContext.ContextHandle; readonly pageHandle: CdpPage.PageHandle } | undefined => {
    let cur: string | undefined = popupOpeners.get(startTargetId)
    const seen = new Set<string>([startTargetId])
    while (cur !== undefined && !seen.has(cur)) {
      seen.add(cur)
      const match = findContextAndPageByFrameId(cur)
      if (match !== undefined && (!requireDownloadSubscriber || match.pageHandle.hasDownloadSubscribers())) {
        return match
      }
      cur = popupOpeners.get(cur)
    }
    return undefined
  }

  const resolveDownloadOwner = (
    frameId: string
  ): { readonly ctxHandle: CdpContext.ContextHandle; readonly pageHandle: CdpPage.PageHandle } | undefined => {
    const direct = findContextAndPageByFrameId(frameId)
    if (direct !== undefined) {
      if (
        popupOpeners.has(direct.pageHandle.id) &&
        !direct.pageHandle.hasDownloadSubscribers()
      ) {
        const url = direct.pageHandle.mainFrameUrl()
        if (url === "" || url === "about:blank") {
          const opener = findOpenerInChain(direct.pageHandle.id, true)
          if (opener !== undefined) return opener
        }
      }
      return direct
    }
    return findOpenerInChain(frameId, false)
  }

  const findSoleActivePage = (): {
    readonly ctxHandle: CdpContext.ContextHandle
    readonly pageHandle: CdpPage.PageHandle
  } | undefined => {
    let sole: { readonly ctxHandle: CdpContext.ContextHandle; readonly pageHandle: CdpPage.PageHandle } | undefined =
      undefined
    for (const ctxHandle of activeContexts.values()) {
      for (const pageHandle of ctxHandle.getActivePages()) {
        if (sole !== undefined) return undefined
        sole = { ctxHandle, pageHandle }
      }
    }
    return sole
  }

  const applyDownloadProgress = (
    guid: string,
    state: "completed" | "canceled",
    filePath: string | undefined
  ): void => {
    if (state === "completed") {
      const meta = downloadDirs.get(guid)
      downloadDirs.delete(guid)
      const resolvedPath = filePath !== undefined && filePath.length > 0
        ? filePath
        : meta?.dir !== undefined
        ? InternalFiles.joinPath(meta.dir, guid)
        : undefined
      downloadTracker.complete(guid, resolvedPath)
    } else {
      downloadDirs.delete(guid)
      downloadTracker.cancel(guid)
    }
  }

  const registerDownloadForOwner = (
    ev: CdpBrowser.DownloadWillBeginEvent,
    owner: { readonly ctxHandle: CdpContext.ContextHandle; readonly pageHandle: CdpPage.PageHandle }
  ): void => {
    if (closed) return
    const browserContextId = owner.ctxHandle.id
    const contextKey = browserContextId ?? DEFAULT_CONTEXT_KEY
    downloadDirs.set(ev.guid, { contextKey, dir: owner.ctxHandle.downloadDir })
    const entry = downloadTracker.begin({
      id: ev.guid,
      contextKey,
      url: ev.url,
      suggestedFilename: ev.suggestedFilename,
      page: owner.pageHandle.page,
      defaultTimeout,
      onCancel: () =>
        ensureOpen.pipe(
          Effect.andThen(
            cdp.send(CdpBrowser.cancelDownload, {
              guid: ev.guid,
              browserContextId
            }).pipe(CdpErrors.mapCdpError)
          )
        )
    })
    owner.pageHandle.notifyDownload(entry.download)
  }

  const resolveDownloadOwnerAsync = (ev: CdpBrowser.DownloadWillBeginEvent): Effect.Effect<void> =>
    Effect.gen(function*() {
      // Allow page session fibers a turn to process already-queued Page.frameAttached / frameDetached events
      yield* Effect.yieldNow
      if (closed) return
      let owner = resolveDownloadOwner(ev.frameId)
      if (owner === undefined) {
        const pages: Array<CdpPage.PageHandle> = []
        for (const ctxHandle of activeContexts.values()) {
          for (const pageHandle of ctxHandle.getActivePages()) {
            pages.push(pageHandle)
          }
        }
        if (pages.length > 0) {
          yield* Effect.forEach(
            pages,
            (pageHandle) => pageHandle.refreshFrameTree,
            { concurrency: "unbounded", discard: true }
          )
          if (closed) return
          owner = resolveDownloadOwner(ev.frameId)
        }
      }
      if (owner === undefined) {
        owner = findSoleActivePage()
      }
      const buffered = pendingDownloadProgress.get(ev.guid)
      pendingDownloadGuids.delete(ev.guid)
      pendingDownloadProgress.delete(ev.guid)
      if (owner === undefined || closed) return
      registerDownloadForOwner(ev, owner)
      if (buffered !== undefined) {
        applyDownloadProgress(ev.guid, buffered.state, buffered.filePath)
      }
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          pendingDownloadGuids.delete(ev.guid)
          pendingDownloadProgress.delete(ev.guid)
        })
      )
    )

  // Single root-session raw event fiber preserving wire order for targets and downloads
  const rootEventStream = yield* cdp.subscribeRaw().pipe(CdpErrors.mapCdpError)
  yield* cdp.send(Target.setDiscoverTargets, { discover: true }).pipe(
    CdpErrors.mapCdpError,
    CdpErrors.ignoreUnsupported
  )

  yield* Stream.runForEach(rootEventStream, (raw) => {
    try {
      if (raw.params === undefined || raw.params === null) return Effect.void
      switch (raw.method) {
        case Target.targetCreated.method: {
          const ev = raw.params as unknown as Target.TargetCreatedEvent
          const info = ev.targetInfo
          if (info === undefined || typeof info.targetId !== "string") return Effect.void
          destroyedTargets.delete(info.targetId)
          if (info.type !== "page" || info.openerId === undefined) return Effect.void
          const ctxHandle = info.browserContextId !== undefined
            ? activeContexts.get(info.browserContextId)
            : defaultHandle
          if (ctxHandle === undefined) return Effect.void
          recordPopupOpener(info.targetId, info.openerId)
          return ctxHandle.attachPopupTarget(info.targetId, info.openerId, info.openerFrameId).pipe(
            Effect.forkIn(browserScope),
            Effect.asVoid
          )
        }
        case Target.targetDestroyed.method: {
          const ev = raw.params as unknown as Target.TargetDestroyedEvent
          if (typeof ev.targetId !== "string") return Effect.void
          recordDestroyedTarget(ev.targetId)
          return Effect.forEach(
            Array.from(activeContexts.values()),
            (ctxHandle) => ctxHandle.onTargetDestroyed(ev.targetId),
            { discard: true }
          )
        }
        case CdpBrowser.downloadWillBegin.method: {
          const ev = raw.params as unknown as CdpBrowser.DownloadWillBeginEvent
          if (typeof ev.guid !== "string" || typeof ev.frameId !== "string") return Effect.void
          const owner = resolveDownloadOwner(ev.frameId)
          if (owner !== undefined) {
            registerDownloadForOwner(ev, owner)
            return Effect.void
          }
          if (pendingDownloadGuids.has(ev.guid)) return Effect.void
          const evicted = InternalJs.addBoundedSet(pendingDownloadGuids, ev.guid, MAX_PENDING_DOWNLOAD_PROGRESS)
          if (evicted !== undefined) {
            pendingDownloadProgress.delete(evicted)
          }
          return resolveDownloadOwnerAsync(ev).pipe(
            Effect.forkIn(browserScope),
            Effect.asVoid
          )
        }
        case CdpBrowser.downloadProgress.method: {
          const ev = raw.params as unknown as CdpBrowser.DownloadProgressEvent
          if (typeof ev.guid !== "string") return Effect.void
          if (ev.state === "completed" || ev.state === "canceled") {
            if (pendingDownloadGuids.has(ev.guid)) {
              pendingDownloadProgress.set(ev.guid, { state: ev.state, filePath: ev.filePath })
              return Effect.void
            }
            applyDownloadProgress(ev.guid, ev.state, ev.filePath)
          }
          return Effect.void
        }
        default:
          return Effect.void
      }
    } catch (defect) {
      return Effect.logDebug("Ignoring malformed CDP browser event", { method: raw.method, defect })
    }
  }).pipe(Effect.ignore, Effect.forkIn(browserScope))

  return baseBrowser
})
