import * as BrowsingContext from "../../bidi-protocol/BrowsingContext.ts"
import * as Emulation from "../../bidi-protocol/Emulation.ts"
import * as Input from "../../bidi-protocol/Input.ts"
import * as Log from "../../bidi-protocol/Log.ts"
import * as Network from "../../bidi-protocol/Network.ts"
import * as Script from "../../bidi-protocol/Script.ts"
import type * as BidiClient from "../../bidi/BidiClient.ts"
import type * as BidiError from "../../bidi/BidiError.ts"
import * as Cause from "effect/Cause"
import * as Deferred from "effect/Deferred"
import type * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Option from "effect/Option"
import * as Scope from "effect/Scope"
import * as Stream from "effect/Stream"
import type * as BrowserContext from "../../BrowserContext.ts"
import * as BrowserError from "../../BrowserError.ts"
import type * as Download from "../../Download.ts"
import type * as FileChooser from "../../FileChooser.ts"
import type * as Frame from "../../Frame.ts"
import type * as Locator from "../../Locator.ts"
import type * as Page from "../../Page.ts"
import * as InternalChannel from "../channel.ts"
import * as InternalDialog from "../dialog.ts"
import * as InternalDrivers from "../drivers.ts"
import * as InternalEncoding from "../encoding.ts"
import * as InternalErrors from "../errors.ts"
import * as InternalFiles from "../files.ts"
import * as InternalInitScripts from "../initScripts.ts"
import * as InternalIntercept from "../intercept.ts"
import * as InternalJs from "../js.ts"
import * as InternalProtos from "../protos.ts"
import * as BidiErrors from "./errors.ts"
import * as BidiFrame from "./frame.ts"
import * as BidiInput from "./input.ts"
import * as BidiIntercept from "./intercept.ts"
import * as BidiRuntime from "./runtime.ts"

const INCHES_TO_CM = 2.54
const MAX_DETACHED_FRAMES = 512
const MAX_RECENTLY_DETACHED_FRAMES = 128
const MAX_NETWORK_DATA_SIZE = 16 * 1024 * 1024

const mapConsoleMethod = (method: string): Page.ConsoleMessage["type"] => {
  switch (method) {
    case "log":
    case "debug":
    case "info":
    case "error":
    case "warning":
    case "dir":
    case "dirxml":
    case "table":
    case "trace":
    case "clear":
    case "assert":
      return method
    case "warn":
      return "warning"
    default:
      return "log"
  }
}

const mapConsoleEvent = (ev: Log.ConsoleLogEntry): Page.ConsoleMessage => {
  const args = ev.args.map(BidiRuntime.decodeRemoteValue)
  const text = ev.text !== null
    ? ev.text
    : args.map((v) => (typeof v === "string" ? v : String(v))).join(" ")
  const topFrame = ev.stackTrace?.callFrames[0]
  return {
    type: mapConsoleMethod(ev.method),
    text,
    args,
    location: topFrame !== undefined
      ? { url: topFrame.url, lineNumber: topFrame.lineNumber, columnNumber: topFrame.columnNumber }
      : undefined
  }
}

const mapExceptionEvent = (ev: Log.JavascriptLogEntry): Page.PageErrorEvent => {
  const stack = InternalErrors.formatStackTrace(ev.stackTrace?.callFrames)
  return {
    message: ev.text ?? "Uncaught exception",
    stack,
    timestamp: ev.timestamp
  }
}

const mapRequestEvent = (
  mainContextId: BrowsingContext.BrowsingContext,
  ev: Network.BeforeRequestSentParameters
): Page.NetworkRequest => ({
  requestId: ev.request.request,
  url: ev.request.url,
  method: ev.request.method,
  headers: BidiIntercept.headersFromBidi(ev.request.headers),
  resourceType: BidiIntercept.resourceTypeFromBidi(ev.request.destination, ev.request.initiatorType),
  postData: Option.none(),
  frameId: ev.context ?? mainContextId
})

const mapResponseEvent = (
  bidi: BidiClient.BidiClient,
  ev: Network.ResponseCompletedParameters,
  getResponseCollector: () => Network.Collector | undefined
): Page.NetworkResponse => ({
  requestId: ev.request.request,
  url: ev.response.url,
  status: ev.response.status,
  statusText: ev.response.statusText,
  ok: ev.response.status >= 200 && ev.response.status < 300,
  headers: BidiIntercept.headersFromBidi(ev.response.headers),
  fromCache: ev.response.fromCache,
  body: Effect.suspend(() => {
    const collector = getResponseCollector()
    return bidi.send(Network.getData, {
      dataType: "response",
      request: ev.request.request,
      ...(collector !== undefined ? { collector } : {})
    }).pipe(
      BidiErrors.mapBidiError,
      Effect.flatMap((res) => BidiIntercept.bytesValueToUint8Array(res.bytes, "network.getData"))
    )
  })
})

const formatToMimeType = (format: "png" | "jpeg" | "webp" | undefined): string => {
  switch (format ?? "png") {
    case "png":
      return "image/png"
    case "jpeg":
      return "image/jpeg"
    case "webp":
      return "image/webp"
  }
}

const parsePageRanges = (ranges: string | undefined): ReadonlyArray<string> | undefined => {
  if (ranges === undefined) return undefined
  const parts = ranges.split(",").map((s) => s.trim()).filter((s) => s.length > 0)
  return parts.length > 0 ? parts : undefined
}

/** @internal */
export interface PageHandle {
  readonly id: BrowsingContext.BrowsingContext
  readonly page: Page.Page
  readonly mainFrameUrl: () => string
  readonly hasDownloadSubscribers: () => boolean
  readonly syncInterceptors: (
    entries: ReadonlyArray<InternalIntercept.InterceptorEntry>
  ) => Effect.Effect<void, BrowserError.BrowserError>
  readonly syncInitScripts: (
    entries: ReadonlyArray<InternalInitScripts.ContextInitScript>
  ) => Effect.Effect<void, BrowserError.BrowserError>
  readonly ownsFrame: (frameId: BrowsingContext.BrowsingContext) => boolean
  readonly detachFrame: (
    frameId: BrowsingContext.BrowsingContext,
    children?: BrowsingContext.InfoList | null | undefined
  ) => boolean
  readonly notifyPopup: (popup: Page.Page) => void
  readonly notifyDownload: (download: Download.Download) => void
  readonly markDestroyed: () => void
  readonly isClosed: () => boolean
  readonly endChannels: () => void
}

/** @internal */
export const makePage = Effect.fnUntraced(function*(options: {
  readonly bidi: BidiClient.BidiClient
  readonly contextId: BrowsingContext.BrowsingContext
  readonly context: BrowserContext.BrowserContext
  readonly contextOptions?: BrowserContext.ContextOptions | undefined
  readonly initialInterceptors?: ReadonlyArray<InternalIntercept.InterceptorEntry> | undefined
  readonly initialInitScripts?: ReadonlyArray<InternalInitScripts.ContextInitScript> | undefined
  readonly defaultTimeout?: Duration.Duration | undefined
  readonly getClosedTarget?: (() => "browser" | "context" | undefined) | undefined
  readonly closeContext?: Effect.Effect<void> | undefined
  readonly isOwnedByOtherPage?:
    | ((frameId: BrowsingContext.BrowsingContext, selfPageId: BrowsingContext.BrowsingContext) => boolean)
    | undefined
  readonly hydrateContextTree?:
    | (() => Effect.Effect<Option.Option<BrowsingContext.GetTreeResult>>)
    | undefined
  readonly onDocumentLoaded?: ((url: string) => Effect.Effect<void>) | undefined
  readonly onClose?: (() => void) | undefined
}): Effect.fn.Return<PageHandle, BrowserError.BrowserError, Scope.Scope> {
  const { bidi, context, contextId, contextOptions, defaultTimeout } = options
  const pageScope = yield* Scope.Scope
  const subscriptionScope = yield* Scope.fork(pageScope)
  const closedDeferred = Deferred.makeUnsafe<void>()
  let closed = false
  let responseDataCollector: Network.Collector | undefined = undefined

  const ensureOpen: Effect.Effect<void, BrowserError.BrowserError> = Effect.suspend(() => {
    if (closed) {
      return Effect.fail(InternalErrors.fromReason(new BrowserError.ClosedError({ target: "page" })))
    }
    const parentClosed = options.getClosedTarget?.()
    if (parentClosed !== undefined) {
      return Effect.fail(InternalErrors.fromReason(new BrowserError.ClosedError({ target: parentClosed })))
    }
    return Effect.void
  })

  const isPageClosed = (): boolean => closed || options.getClosedTarget?.() !== undefined

  const popups = InternalChannel.makeEventChannel<Page.Page>({
    isClosed: isPageClosed,
    ensureOpen
  })

  const downloads = InternalChannel.makeEventChannel<Download.Download>({
    isClosed: isPageClosed,
    ensureOpen
  })

  const fileChoosers = InternalChannel.makeEventChannel<FileChooser.FileChooser>({
    isClosed: isPageClosed,
    ensureOpen
  })

  const eventScopes = InternalChannel.makeEventScopeTracker({ ensureOpen, isClosed: isPageClosed })
  const closeEventScopes = eventScopes.closeAll

  const endChannels = (): void => {
    Deferred.doneUnsafe(closedDeferred, Exit.void)
    popups.end()
    downloads.end()
    fileChoosers.end()
  }

  const removeCollectorBestEffort: Effect.Effect<void> = Effect.suspend(() => {
    const collector = responseDataCollector
    if (collector === undefined) return Effect.void
    responseDataCollector = undefined
    return bidi.send(Network.removeDataCollector, { collector }).pipe(Effect.ignore)
  })

  let removePreloadsBestEffort: Effect.Effect<void> = Effect.void

  const markDestroyed = (): void => {
    if (closed) return
    closed = true
    endChannels()
    detachedFrames.clear()
    options.onClose?.()
  }

  const closeContextBestEffort = Effect.suspend(() => {
    const removePreloads = removePreloadsBestEffort
    if (closed) {
      return closeEventScopes.pipe(
        Effect.andThen(Scope.close(subscriptionScope, Exit.void)),
        Effect.andThen(removePreloads),
        Effect.andThen(removeCollectorBestEffort)
      )
    }
    closed = true
    endChannels()
    detachedFrames.clear()
    options.onClose?.()
    return closeEventScopes.pipe(
      Effect.andThen(Scope.close(subscriptionScope, Exit.void)),
      Effect.andThen(removePreloads),
      Effect.andThen(removeCollectorBestEffort),
      Effect.andThen(
        options.closeContext ?? bidi.send(BrowsingContext.close, { context: contextId }).pipe(Effect.ignore)
      )
    )
  })

  // Register context close before interceptManager so LIFO finalization closes intercepts once, then closes the tab.
  yield* Effect.addFinalizer(() => closeContextBestEffort)
  yield* Deferred.await(closedDeferred).pipe(
    Effect.andThen(closeEventScopes),
    Effect.andThen(Effect.suspend(() => removePreloadsBestEffort)),
    Effect.andThen(removeCollectorBestEffort),
    Effect.forkIn(pageScope)
  )

  // Track frame tree under this top-level browsing context
  const frameParents = new Map<BrowsingContext.BrowsingContext, BrowsingContext.BrowsingContext | undefined>()
  const frameUrls = new Map<BrowsingContext.BrowsingContext, string>()
  const frameCache = new Map<BrowsingContext.BrowsingContext, Frame.Frame>()
  const detachedFrames = new Set<BrowsingContext.BrowsingContext>()
  const recentlyDetachedFrames = new Set<BrowsingContext.BrowsingContext>()
  frameParents.set(contextId, undefined)

  const belongsToPage = (candidate: BrowsingContext.BrowsingContext | null | undefined): boolean =>
    candidate != null && frameParents.has(candidate)

  const ownsFrame = (frameId: BrowsingContext.BrowsingContext): boolean =>
    frameParents.has(frameId) || recentlyDetachedFrames.has(frameId)

  const recordTree = (info: BrowsingContext.Info, parentId: BrowsingContext.BrowsingContext | undefined): void => {
    detachedFrames.delete(info.context)
    recentlyDetachedFrames.delete(info.context)
    frameParents.set(info.context, parentId)
    frameUrls.set(info.context, info.url)
    if (info.children != null) {
      for (const child of info.children) {
        recordTree(child, info.context)
      }
    }
  }

  const detachSubtree = (
    frameId: BrowsingContext.BrowsingContext,
    children?: BrowsingContext.InfoList | null | undefined
  ): void => {
    InternalJs.addBoundedSet(detachedFrames, frameId, MAX_DETACHED_FRAMES)
    InternalJs.addBoundedSet(recentlyDetachedFrames, frameId, MAX_RECENTLY_DETACHED_FRAMES)
    frameParents.delete(frameId)
    frameUrls.delete(frameId)
    frameCache.delete(frameId)
    if (children != null) {
      for (const child of children) {
        detachSubtree(child.context, child.children)
      }
    }
    for (const [childId, parentId] of Array.from(frameParents.entries())) {
      if (parentId === frameId) {
        detachSubtree(childId)
      }
    }
  }

  const detachFrame = (
    frameId: BrowsingContext.BrowsingContext,
    children?: BrowsingContext.InfoList | null | undefined
  ): boolean => {
    if (frameId === contextId || !frameParents.has(frameId)) return false
    detachSubtree(frameId, children)
    return true
  }

  // Subscribe eagerly before getTree so no frame/lifecycle/file-chooser events are missed in between
  const pageRawStream = yield* bidi.subscribeRaw().pipe(
    Scope.provide(subscriptionScope),
    BidiErrors.mapBidiError
  )

  const initialTree = yield* bidi.send(BrowsingContext.getTree, { root: contextId }).pipe(Effect.option)
  if (Option.isSome(initialTree)) {
    for (const root of initialTree.value.contexts) {
      if (root.context === contextId) {
        recordTree(root, undefined)
      }
    }
  }

  // Register a per-page response data collector so Network.getData works on real BiDi endpoints.
  // Older endpoints or mocks that do not support network.addDataCollector fall back cleanly.
  const collectorRes = yield* bidi.send(Network.addDataCollector, {
    dataTypes: ["response"],
    maxEncodedDataSize: MAX_NETWORK_DATA_SIZE,
    contexts: [contextId]
  }).pipe(
    BidiErrors.mapBidiError,
    Effect.catch((error) =>
      BidiErrors.isUnsupportedProtocolError(error) ||
        (error.reason._tag === "ProtocolError" && error.reason.code === "invalid argument")
        ? Effect.logDebug(
          "BiDi network.addDataCollector unsupported; response body retrieval may be unavailable",
          error
        )
          .pipe(Effect.as(undefined))
        : Effect.fail(error)
    )
  )
  if (
    collectorRes !== undefined &&
    typeof collectorRes.collector === "string" &&
    collectorRes.collector.length > 0
  ) {
    responseDataCollector = collectorRes.collector
  }

  const keyboard = BidiInput.makeKeyboard(bidi, contextId, ensureOpen)
  const mouse = BidiInput.makeMouse(bidi, contextId, ensureOpen)

  const captureScreenshot = Effect.fnUntraced(function*(shotOptions?: {
    readonly format?: "png" | "jpeg" | "webp" | undefined
    readonly quality?: number | undefined
    readonly fullPage?: boolean | undefined
    readonly clip?: {
      readonly x: number
      readonly y: number
      readonly width: number
      readonly height: number
    } | undefined
    readonly omitBackground?: boolean | undefined
  }): Effect.fn.Return<Uint8Array, BrowserError.BrowserError> {
    yield* ensureOpen
    if (shotOptions?.omitBackground === true) {
      return yield* InternalErrors.fromReason(
        new BrowserError.UnsupportedError({
          feature: "screenshot.omitBackground",
          description: "WebDriver BiDi does not support transparent screenshot backgrounds (omitBackground)"
        })
      )
    }
    const quality = shotOptions?.quality !== undefined
      ? Math.min(1, Math.max(0, shotOptions.quality / 100))
      : undefined
    const res = yield* bidi.send(BrowsingContext.captureScreenshot, {
      context: contextId,
      origin: shotOptions?.fullPage === true ? "document" : "viewport",
      format: {
        type: formatToMimeType(shotOptions?.format),
        quality
      },
      clip: shotOptions?.clip !== undefined
        ? {
          type: "box",
          x: shotOptions.clip.x,
          y: shotOptions.clip.y,
          width: shotOptions.clip.width,
          height: shotOptions.clip.height
        }
        : undefined
    }).pipe(BidiErrors.mapBidiError)
    return yield* InternalEncoding.decodeBase64(res.data, "browsingContext.captureScreenshot")
  })

  let mainFrame!: Frame.Frame

  const resolveFrameById = Effect.fnUntraced(function*(
    childId: BrowsingContext.BrowsingContext,
    parentFrame: Frame.Frame
  ): Effect.fn.Return<Frame.Frame, BrowserError.BrowserError> {
    const parentId = InternalDrivers.getFrameDriver(parentFrame).id
    detachedFrames.delete(childId)
    recentlyDetachedFrames.delete(childId)
    if (!frameParents.has(childId)) {
      const tree = yield* bidi.send(BrowsingContext.getTree, { root: childId }).pipe(Effect.option)
      if (Option.isSome(tree) && tree.value.contexts.length > 0) {
        for (const node of tree.value.contexts) {
          recordTree(node, parentId)
        }
      } else {
        frameParents.set(childId, parentId)
      }
    }
    return getOrCreateFrame(childId, parentFrame)
  })

  const getFrameViewportOffset = (
    frameId: BrowsingContext.BrowsingContext
  ) =>
  (options?: {
    readonly skipParents?: number | undefined
  }): Effect.Effect<Locator.Point, BrowserError.BrowserError> =>
    Effect.gen(function*() {
      if (frameId === contextId) return { x: 0, y: 0 }
      let curId: BrowsingContext.BrowsingContext | undefined = frameId
      const skip = options?.skipParents ?? 0
      for (let i = 0; i < skip && curId !== undefined && curId !== contextId; i++) {
        curId = frameParents.get(curId)
      }
      let offsetX = 0
      let offsetY = 0
      const seen = new Set<BrowsingContext.BrowsingContext>()
      while (curId !== undefined && curId !== contextId && !seen.has(curId)) {
        seen.add(curId)
        const parentId = frameParents.get(curId)
        if (parentId === undefined) break
        const res = yield* bidi.send(Script.callFunction, {
          target: { context: parentId },
          functionDeclaration: `function() {
            var frames = [];
            var visit = function(root) {
              var list = root.querySelectorAll("iframe, frame");
              for (var i = 0; i < list.length; i++) frames.push(list[i]);
              var all = root.querySelectorAll("*");
              for (var j = 0; j < all.length; j++) {
                if (all[j].shadowRoot) visit(all[j].shadowRoot);
              }
            };
            visit(document);
            return frames.map(function(f) {
              var r = f.getBoundingClientRect();
              var cs = getComputedStyle(f);
              return {
                win: f.contentWindow,
                x: r.left + (parseFloat(cs.borderLeftWidth) || 0) + (parseFloat(cs.paddingLeft) || 0),
                y: r.top + (parseFloat(cs.borderTopWidth) || 0) + (parseFloat(cs.paddingTop) || 0)
              };
            });
          }`,
          awaitPromise: false,
          serializationOptions: { maxObjectDepth: 3 }
        }).pipe(
          BidiErrors.mapBidiError,
          Effect.catch((error) =>
            error.reason._tag === "ClosedError" || error.reason._tag === "TransportError"
              ? Effect.fail(error)
              : Effect.succeed(undefined)
          )
        )
        if (
          res === undefined ||
          res.type !== "success" ||
          res.result.type !== "array" ||
          res.result.value === undefined
        ) {
          break
        }
        for (const item of res.result.value) {
          if (item.type !== "object" || item.value === undefined) continue
          let matched = false
          let ix = 0
          let iy = 0
          for (const [k, v] of item.value) {
            if (k === "win" && v.type === "window" && v.value?.context === curId) {
              matched = true
            } else if (k === "x" && v.type === "number" && typeof v.value === "number") {
              ix = v.value
            } else if (k === "y" && v.type === "number" && typeof v.value === "number") {
              iy = v.value
            }
          }
          if (matched) {
            offsetX += ix
            offsetY += iy
            break
          }
        }
        curId = parentId
      }
      return { x: offsetX, y: offsetY }
    })

  const getOrCreateFrame = (
    frameId: BrowsingContext.BrowsingContext,
    parent?: Frame.Frame | undefined
  ): Frame.Frame => {
    const existing = frameCache.get(frameId)
    if (existing !== undefined) return existing
    const ensureFrameOpen: Effect.Effect<void, BrowserError.BrowserError> = Effect.suspend(() =>
      detachedFrames.has(frameId)
        ? Effect.fail(InternalErrors.fromReason(new BrowserError.ClosedError({ target: "frame" })))
        : ensureOpen
    )
    const created = BidiFrame.makeFrame({
      id: frameId,
      bidi,
      ensureOpen: ensureFrameOpen,
      pageClosed: closedDeferred,
      parentFrame: Option.fromNullishOr(parent),
      getMainFrame: () => mainFrame,
      getChildFrames: () =>
        Effect.sync(() => {
          const children: Array<Frame.Frame> = []
          for (const [childId, parentId] of frameParents) {
            if (parentId === frameId) {
              children.push(getOrCreateFrame(childId, created))
            }
          }
          return children
        }),
      resolveFrameById,
      getFrameViewportOffset: frameId === contextId ? undefined : getFrameViewportOffset(frameId),
      getUrl: () => frameUrls.get(frameId) ?? "",
      setUrl: (nextUrl) => {
        frameUrls.set(frameId, nextUrl)
      },
      keyboard,
      captureScreenshot,
      baseUrl: contextOptions?.baseUrl,
      onDocumentLoaded: frameId === contextId ? options.onDocumentLoaded : undefined,
      defaultTimeout
    })
    frameCache.set(frameId, created)
    return created
  }

  const resolveFrameHandle = (frameId: BrowsingContext.BrowsingContext): Frame.Frame => {
    if (frameId === contextId) return mainFrame
    const existing = frameCache.get(frameId)
    if (existing !== undefined) return existing
    const chain: Array<BrowsingContext.BrowsingContext> = []
    const seen = new Set<BrowsingContext.BrowsingContext>()
    let cur: BrowsingContext.BrowsingContext | undefined = frameId
    while (cur !== undefined && cur !== contextId && !seen.has(cur)) {
      seen.add(cur)
      chain.push(cur)
      cur = frameParents.get(cur)
    }
    let parent: Frame.Frame = mainFrame
    for (let i = chain.length - 1; i >= 0; i--) {
      parent = getOrCreateFrame(chain[i], parent)
    }
    return parent
  }

  mainFrame = getOrCreateFrame(contextId, undefined)
  const mainFrameDriver = InternalDrivers.getFrameDriver(mainFrame)

  // Scoped dialog manager backed by browsingContext.userPromptOpened (dispatched via pageRawStream)
  const dialogManager = InternalDialog.makeDialogManager(ensureOpen)

  const setViewport = Effect.fnUntraced(function*(
    viewport: Page.Viewport
  ): Effect.fn.Return<void, BrowserError.BrowserError> {
    yield* ensureOpen
    yield* bidi.send(BrowsingContext.setViewport, {
      context: contextId,
      viewport: { width: viewport.width, height: viewport.height },
      devicePixelRatio: viewport.deviceScaleFactor ?? null
    }).pipe(BidiErrors.mapBidiError)
    if (viewport.hasTouch !== undefined) {
      yield* bidi.send(Emulation.setTouchOverride, {
        maxTouchPoints: viewport.hasTouch ? 1 : null,
        contexts: [contextId]
      }).pipe(BidiErrors.mapBidiError, BidiErrors.ignoreUnsupported)
    }
  })

  const setExtraHeaders = (headers: Page.HeadersInput): Effect.Effect<void, BrowserError.BrowserError> =>
    ensureOpen.pipe(
      Effect.andThen(
        bidi.send(Network.setExtraHeaders, {
          contexts: [contextId],
          headers: BidiIntercept.headersToBidi(headers) ?? []
        }).pipe(BidiErrors.mapBidiError)
      )
    )

  // Apply page-scoped context options (viewport & extraHeaders)
  if (contextOptions?.viewport !== undefined) {
    yield* setViewport(contextOptions.viewport)
  }
  if (contextOptions?.extraHeaders !== undefined) {
    yield* setExtraHeaders(contextOptions.extraHeaders)
  }

  // Scoped network interception manager backed by BiDi Network
  const interceptManager = yield* InternalIntercept.makeInterceptManager({
    driver: BidiIntercept.makeBidiInterceptDriver({
      bidi,
      contextId,
      ownerScope: pageScope,
      belongsToPage,
      getResponseCollector: () => responseDataCollector
    }),
    initialExternal: options.initialInterceptors,
    ensureOpen
  })

  const initScriptManager = InternalInitScripts.makePageInitScriptManager({
    ensureOpen,
    addSource: (source) =>
      bidi.send(Script.addPreloadScript, {
        functionDeclaration: `() => { ${source}\n}`,
        contexts: [contextId]
      }).pipe(
        BidiErrors.mapBidiError,
        Effect.map((res) => res.script)
      ),
    removeId: (script) => bidi.send(Script.removePreloadScript, { script }).pipe(Effect.ignore)
  })

  const addInitScript = initScriptManager.addInitScript
  removePreloadsBestEffort = initScriptManager.removeAll

  if (options.initialInitScripts !== undefined && options.initialInitScripts.length > 0) {
    yield* initScriptManager.syncExternal(options.initialInitScripts).pipe(
      Effect.onError(() => initScriptManager.removeAll)
    )
  }

  const reload = (reloadOptions?: {
    readonly waitUntil?: Frame.WaitUntil | undefined
    readonly ignoreCache?: boolean | undefined
  }): Effect.Effect<Option.Option<Frame.NavigationResponse>, BrowserError.BrowserError> =>
    Effect.scoped(
      Effect.gen(function*() {
        yield* ensureOpen
        const waitUntil = reloadOptions?.waitUntil ?? "load"
        const { response } = yield* BidiFrame.runNavigationWithTracking({
          bidi,
          contextId,
          ensureOpen,
          pageClosed: closedDeferred,
          waitUntil,
          setUrl: (nextUrl) => {
            frameUrls.set(contextId, nextUrl)
          },
          trigger: bidi.send(BrowsingContext.reload, {
            context: contextId,
            ignoreCache: reloadOptions?.ignoreCache,
            wait: BidiFrame.waitUntilToReadiness(waitUntil)
          }).pipe(BidiErrors.mapBidiError)
        })
        return response
      })
    ).pipe(InternalErrors.withDefaultTimeout("reload", undefined, defaultTimeout))

  const navigateHistory = (
    delta: -1 | 1,
    navOptions?: { readonly waitUntil?: Frame.WaitUntil | undefined }
  ): Effect.Effect<Option.Option<Frame.NavigationResponse>, BrowserError.BrowserError> =>
    Effect.scoped(
      Effect.gen(function*() {
        yield* ensureOpen
        const waitUntil = navOptions?.waitUntil ?? "load"
        const rawStream = yield* bidi.subscribeRaw().pipe(BidiErrors.mapBidiError)
        const awaitIdle = waitUntil === "networkidle"
          ? yield* BidiFrame.prepareNetworkIdleWait({
            bidi,
            contextId,
            ensureOpen,
            pageClosed: closedDeferred
          })
          : undefined

        let latestResponse: Frame.NavigationResponse | undefined = undefined
        let activeNavigation: BrowsingContext.Navigation | null | undefined = undefined
        let sameDocument = false
        let updatedUrl = false
        const navDone = yield* Deferred.make<void, BrowserError.BrowserError>()

        const failNavClosed = InternalErrors.failDeferredClosed(navDone, ensureOpen, "page")

        yield* Deferred.await(closedDeferred).pipe(
          Effect.andThen(failNavClosed),
          Effect.forkScoped({ startImmediately: true })
        )

        const isStaleNav = (nav: unknown): boolean =>
          activeNavigation != null && typeof nav === "string" && nav !== activeNavigation

        yield* Stream.runForEach(rawStream, (raw) => {
          const params = raw.params as Record<string, unknown> | undefined
          if (params == null || params.context !== contextId) return Effect.void
          switch (raw.method) {
            case Network.responseCompleted.method: {
              const ev = params as unknown as Network.ResponseCompletedParameters
              if (ev.navigation == null || ev.response == null) return Effect.void
              if (!isStaleNav(ev.navigation)) {
                latestResponse = BidiFrame.responseFromBidi(ev.response)
              }
              return Effect.void
            }
            case BrowsingContext.navigationStarted.method: {
              const ev = params as unknown as BrowsingContext.NavigationInfo
              if (ev.navigation != null) {
                if (activeNavigation != null && ev.navigation !== activeNavigation) {
                  latestResponse = undefined
                }
                activeNavigation = ev.navigation
              }
              return Effect.void
            }
            case BrowsingContext.navigationCommitted.method: {
              const ev = params as unknown as BrowsingContext.NavigationInfo
              if (isStaleNav(ev.navigation)) return Effect.void
              if (ev.navigation != null) activeNavigation = ev.navigation
              if (typeof ev.url === "string") {
                frameUrls.set(contextId, ev.url)
                updatedUrl = true
              }
              return waitUntil === "commit" ? Deferred.succeed(navDone, undefined).pipe(Effect.asVoid) : Effect.void
            }
            case BrowsingContext.fragmentNavigated.method:
            case BrowsingContext.historyUpdated.method: {
              const url = params.url
              if (typeof url === "string") {
                frameUrls.set(contextId, url)
                updatedUrl = true
              }
              sameDocument = true
              return Deferred.succeed(navDone, undefined).pipe(Effect.asVoid)
            }
            case BrowsingContext.domContentLoaded.method: {
              const ev = params as unknown as BrowsingContext.NavigationInfo
              if (isStaleNav(ev.navigation)) return Effect.void
              if (typeof ev.url === "string") {
                frameUrls.set(contextId, ev.url)
                updatedUrl = true
              }
              return waitUntil === "domcontentloaded"
                ? Deferred.succeed(navDone, undefined).pipe(Effect.asVoid)
                : Effect.void
            }
            case BrowsingContext.load.method: {
              const ev = params as unknown as BrowsingContext.NavigationInfo
              if (isStaleNav(ev.navigation)) return Effect.void
              if (typeof ev.url === "string") {
                frameUrls.set(contextId, ev.url)
                updatedUrl = true
              }
              return Deferred.succeed(navDone, undefined).pipe(Effect.asVoid)
            }
            case BrowsingContext.navigationFailed.method:
            case BrowsingContext.navigationAborted.method: {
              if (isStaleNav(params.navigation)) return Effect.void
              const url = typeof params.url === "string" ? params.url : ""
              return Deferred.fail(
                navDone,
                InternalErrors.fromReason(
                  new BrowserError.NavigationError({
                    url,
                    errorText: raw.method === BrowsingContext.navigationAborted.method
                      ? "Navigation aborted"
                      : "Navigation failed"
                  })
                )
              ).pipe(Effect.asVoid)
            }
            case BrowsingContext.contextDestroyed.method:
              return failNavClosed
            default:
              return Effect.void
          }
        }).pipe(
          Effect.andThen(failNavClosed),
          Effect.catch((e) => Deferred.fail(navDone, BidiErrors.fromBidiError(e))),
          Effect.forkScoped({ startImmediately: true })
        )

        const traversed = yield* bidi.send(BrowsingContext.traverseHistory, {
          context: contextId,
          delta
        }).pipe(
          BidiErrors.mapBidiError,
          Effect.as(true),
          Effect.catch((error) =>
            error.reason._tag === "ProtocolError" && error.reason.code === "no such history entry"
              ? Effect.succeed(false)
              : Effect.fail(error)
          )
        )
        if (!traversed) return Option.none()

        yield* Deferred.await(navDone)
        if (awaitIdle !== undefined && !sameDocument) {
          yield* awaitIdle
        }
        yield* Effect.yieldNow
        if (!updatedUrl) {
          const tree = yield* bidi.send(BrowsingContext.getTree, { root: contextId, maxDepth: 0 }).pipe(Effect.option)
          if (Option.isSome(tree) && tree.value.contexts[0] !== undefined) {
            frameUrls.set(contextId, tree.value.contexts[0].url)
          }
        }
        return Option.fromNullishOr(latestResponse)
      })
    ).pipe(InternalErrors.withDefaultTimeout(delta === -1 ? "goBack" : "goForward", undefined, defaultTimeout))

  const pdf = Effect.fnUntraced(function*(pdfOptions?: {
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
  }): Effect.fn.Return<Uint8Array, BrowserError.BrowserError> {
    yield* ensureOpen
    const hasMargin = pdfOptions?.marginTop !== undefined ||
      pdfOptions?.marginBottom !== undefined ||
      pdfOptions?.marginLeft !== undefined ||
      pdfOptions?.marginRight !== undefined
    const hasPageSize = pdfOptions?.paperWidth !== undefined || pdfOptions?.paperHeight !== undefined

    const res = yield* bidi.send(BrowsingContext.print, {
      context: contextId,
      orientation: pdfOptions?.landscape === true
        ? "landscape"
        : pdfOptions?.landscape === false
        ? "portrait"
        : undefined,
      background: pdfOptions?.printBackground,
      scale: pdfOptions?.scale,
      page: hasPageSize
        ? {
          width: pdfOptions?.paperWidth !== undefined ? pdfOptions.paperWidth * INCHES_TO_CM : undefined,
          height: pdfOptions?.paperHeight !== undefined ? pdfOptions.paperHeight * INCHES_TO_CM : undefined
        }
        : undefined,
      margin: hasMargin
        ? {
          top: pdfOptions?.marginTop !== undefined ? pdfOptions.marginTop * INCHES_TO_CM : undefined,
          bottom: pdfOptions?.marginBottom !== undefined ? pdfOptions.marginBottom * INCHES_TO_CM : undefined,
          left: pdfOptions?.marginLeft !== undefined ? pdfOptions.marginLeft * INCHES_TO_CM : undefined,
          right: pdfOptions?.marginRight !== undefined ? pdfOptions.marginRight * INCHES_TO_CM : undefined
        }
        : undefined,
      pageRanges: parsePageRanges(pdfOptions?.pageRanges),
      shrinkToFit: pdfOptions?.preferCSSPageSize !== undefined ? !pdfOptions.preferCSSPageSize : undefined
    }).pipe(
      BidiErrors.mapBidiError,
      BidiErrors.mapUnsupported("pdf", "WebDriver BiDi remote end does not support browsingContext.print")
    )
    return yield* InternalEncoding.decodeBase64(res.data, "browsingContext.print")
  })

  const subscribeBidiEvent = <P, A>(
    acquire: Effect.Effect<Stream.Stream<P, BidiError.BidiError>, BidiError.BidiError, Scope.Scope>,
    mapStream: (stream: Stream.Stream<P, BidiError.BidiError>) => Stream.Stream<A, BrowserError.BrowserError>,
    requireOpen: boolean
  ): Effect.Effect<Stream.Stream<A, BrowserError.BrowserError>, BrowserError.BrowserError, Scope.Scope> =>
    eventScopes.subscribe(acquire.pipe(BidiErrors.mapBidiError), mapStream, requireOpen)

  const mapConsoleStream = (stream: Stream.Stream<Log.Entry, BidiError.BidiError>) =>
    stream.pipe(
      Stream.filter((ev): ev is Log.ConsoleLogEntry => ev.type === "console" && belongsToPage(ev.source.context)),
      Stream.map(mapConsoleEvent),
      Stream.mapError(BidiErrors.fromBidiError)
    )

  const mapPageErrorStream = (stream: Stream.Stream<Log.Entry, BidiError.BidiError>) =>
    stream.pipe(
      Stream.filter((ev): ev is Log.JavascriptLogEntry => ev.type === "javascript" && belongsToPage(ev.source.context)),
      Stream.map(mapExceptionEvent),
      Stream.mapError(BidiErrors.fromBidiError)
    )

  const mapRequestStream = (stream: Stream.Stream<Network.BeforeRequestSentParameters, BidiError.BidiError>) =>
    stream.pipe(
      Stream.filter((ev) => belongsToPage(ev.context)),
      Stream.map((ev) => mapRequestEvent(contextId, ev)),
      Stream.mapError(BidiErrors.fromBidiError)
    )

  const mapResponseStream = (stream: Stream.Stream<Network.ResponseCompletedParameters, BidiError.BidiError>) =>
    stream.pipe(
      Stream.filter((ev) => belongsToPage(ev.context)),
      Stream.map((ev) => mapResponseEvent(bidi, ev, () => responseDataCollector)),
      Stream.mapError(BidiErrors.fromBidiError)
    )

  const eventStreams = {
    console: Stream.unwrap(subscribeBidiEvent(bidi.subscribe(Log.entryAdded), mapConsoleStream, false)),
    pageError: Stream.unwrap(subscribeBidiEvent(bidi.subscribe(Log.entryAdded), mapPageErrorStream, false)),
    request: Stream.unwrap(subscribeBidiEvent(bidi.subscribe(Network.beforeRequestSent), mapRequestStream, false)),
    response: Stream.unwrap(subscribeBidiEvent(bidi.subscribe(Network.responseCompleted), mapResponseStream, false)),
    popup: popups.events,
    download: downloads.events,
    fileChooser: fileChoosers.events
  }

  const events: InternalDrivers.PageDriver["events"] = (kind) => eventStreams[kind] as any

  const eventSubscriptions = {
    console: subscribeBidiEvent(bidi.subscribe(Log.entryAdded), mapConsoleStream, true),
    pageError: subscribeBidiEvent(bidi.subscribe(Log.entryAdded), mapPageErrorStream, true),
    request: subscribeBidiEvent(bidi.subscribe(Network.beforeRequestSent), mapRequestStream, true),
    response: subscribeBidiEvent(bidi.subscribe(Network.responseCompleted), mapResponseStream, true),
    popup: popups.subscribe,
    download: downloads.subscribe,
    fileChooser: fileChoosers.subscribe
  }

  const subscribe: InternalDrivers.PageDriver["subscribe"] = (kind) => eventSubscriptions[kind] as any

  const frames: Effect.Effect<ReadonlyArray<Frame.Frame>, BrowserError.BrowserError> = ensureOpen.pipe(
    Effect.andThen(Effect.sync(() => InternalDrivers.collectFrameTree(contextId, frameParents, getOrCreateFrame)))
  )

  const close: Effect.Effect<void, BrowserError.BrowserError> = Effect.gen(function*() {
    yield* interceptManager.close
    yield* Scope.close(subscriptionScope, Exit.void)
    yield* closeContextBestEffort
  })

  const driver: InternalDrivers.PageDriver = {
    id: contextId,
    context,
    mainFrame,
    frames,
    keyboard,
    mouse,
    ...InternalDrivers.pickFrameDocumentOps(mainFrameDriver),
    reload,
    goBack: (opts) => navigateHistory(-1, opts),
    goForward: (opts) => navigateHistory(1, opts),
    setViewport,
    setExtraHeaders,
    addInitScript,
    setClockInitScript: initScriptManager.setPreambleScript,
    addRoute: interceptManager.addRoute,
    onDialog: dialogManager.onDialog,
    screenshot: captureScreenshot,
    pdf,
    events,
    subscribe,
    subscribePopupQueue: popups.subscribeQueue,
    subscribeDownloadQueue: downloads.subscribeQueue,
    defaultTimeout,
    bringToFront: ensureOpen.pipe(
      Effect.andThen(bidi.send(BrowsingContext.activate, { context: contextId }).pipe(BidiErrors.mapBidiError))
    ),
    close
  }

  const page: Page.Page = InternalProtos.makePageHandle(driver)

  const publishFileChooser = (ev: Input.FileDialogInfo): void => {
    if (isPageClosed()) return
    const chooserFrame = resolveFrameHandle(ev.context)
    const element = ev.element
    const chooserDriver: InternalDrivers.FileChooserDriver = {
      isMultiple: ev.multiple,
      page,
      frame: chooserFrame,
      setFiles: Effect.fnUntraced(function*(files) {
        yield* ensureOpen
        if (detachedFrames.has(ev.context)) {
          return yield* InternalErrors.fromReason(new BrowserError.ClosedError({ target: "frame" }))
        }
        if (element === undefined) {
          return yield* InternalErrors.fromReason(
            new BrowserError.UnsupportedError({
              feature: "fileChooser.setFiles",
              description: "File chooser is not backed by a file input element"
            })
          )
        }
        if (files._tag === "Paths") {
          yield* bidi.send(Input.setFiles, {
            context: ev.context,
            element,
            files: files.paths
          }).pipe(BidiErrors.mapBidiError)
          return
        }
        const serialized = InternalFiles.serializeFilePayloads(files.payloads)
        const args = yield* BidiRuntime.serializeCallArgumentsEffect([serialized])
        const remoteResult = yield* BidiRuntime.callFunction({
          bidi,
          context: ev.context,
          functionDeclaration: InternalFiles.INJECT_FILE_PAYLOADS_DECLARATION,
          args,
          thisArg: element,
          awaitPromise: false,
          serializationOptions: { maxObjectDepth: 4 }
        })
        const decoded = BidiRuntime.decodeRemoteValue(remoteResult)
        yield* InternalFiles.interpretInjectResult(decoded, "<fileChooser>", "setFiles")
      })
    }
    fileChoosers.publish(InternalProtos.makeFileChooserHandle(chooserDriver))
  }

  const handleUserPrompt = (ev: BrowsingContext.UserPromptOpenedParameters): Effect.Effect<void> =>
    InternalDialog.forkDialogHandler({
      manager: dialogManager,
      dialog: {
        type: ev.type,
        message: ev.message,
        defaultValue: ev.defaultValue ?? ""
      },
      scope: subscriptionScope,
      send: (accept, userText) =>
        bidi.send(BrowsingContext.handleUserPrompt, {
          context: ev.context,
          accept,
          userText
        }),
      logLabel: "BiDi browsingContext.handleUserPrompt failed",
      logMeta: { context: ev.context }
    })

  const hydrateAndHandle = (
    targetContext: BrowsingContext.BrowsingContext,
    onMatch: () => Effect.Effect<void>
  ): Effect.Effect<void> => {
    if (options.isOwnedByOtherPage?.(targetContext, contextId) === true) {
      return Effect.void
    }
    const fetchTree = options.hydrateContextTree !== undefined
      ? options.hydrateContextTree()
      : bidi.send(BrowsingContext.getTree, { root: contextId }).pipe(Effect.option)
    return fetchTree.pipe(
      Effect.flatMap((tree) => {
        if (Option.isSome(tree)) {
          for (const root of tree.value.contexts) {
            if (root.context === contextId) {
              recordTree(root, undefined)
            }
          }
        }
        return belongsToPage(targetContext) && !isPageClosed() && !detachedFrames.has(targetContext)
          ? onMatch()
          : Effect.void
      }),
      Effect.forkIn(subscriptionScope),
      Effect.asVoid
    )
  }

  // Single wire-ordered event loop for frame lifecycle, navigation URLs, dialogs, and file choosers
  yield* Stream.runForEach(pageRawStream, (raw) => {
    if (raw.params == null) return Effect.void
    switch (raw.method) {
      case BrowsingContext.contextCreated.method: {
        const ev = raw.params as unknown as BrowsingContext.ContextCreatedParameters
        if (typeof ev.context !== "string") return Effect.void
        if (ev.parent != null && frameParents.has(ev.parent)) {
          recordTree(ev, ev.parent)
        }
        return Effect.void
      }
      case BrowsingContext.contextDestroyed.method: {
        const ev = raw.params as unknown as BrowsingContext.Info
        if (typeof ev.context !== "string") return Effect.void
        if (ev.context === contextId) {
          markDestroyed()
          return Scope.close(subscriptionScope, Exit.void).pipe(
            Effect.forkIn(pageScope),
            Effect.asVoid
          )
        }
        if (frameParents.has(ev.context)) {
          detachSubtree(ev.context, ev.children)
        }
        return Effect.void
      }
      case BrowsingContext.navigationCommitted.method:
      case BrowsingContext.fragmentNavigated.method:
      case BrowsingContext.historyUpdated.method: {
        const ev = raw.params as unknown as {
          readonly context?: unknown
          readonly url?: unknown
        }
        if (typeof ev.context === "string" && typeof ev.url === "string" && frameParents.has(ev.context)) {
          frameUrls.set(ev.context, ev.url)
        }
        return Effect.void
      }
      case BrowsingContext.domContentLoaded.method:
      case BrowsingContext.load.method: {
        const ev = raw.params as unknown as BrowsingContext.NavigationInfo
        if (typeof ev.context !== "string" || !frameParents.has(ev.context)) return Effect.void
        if (typeof ev.url === "string") {
          frameUrls.set(ev.context, ev.url)
        }
        return ev.context === contextId && options.onDocumentLoaded !== undefined && typeof ev.url === "string"
          ? options.onDocumentLoaded(ev.url).pipe(Effect.forkIn(subscriptionScope), Effect.asVoid)
          : Effect.void
      }
      case BrowsingContext.userPromptOpened.method: {
        const ev = raw.params as unknown as BrowsingContext.UserPromptOpenedParameters
        if (typeof ev.context !== "string" || isPageClosed() || detachedFrames.has(ev.context)) {
          return Effect.void
        }
        return belongsToPage(ev.context)
          ? handleUserPrompt(ev)
          : hydrateAndHandle(ev.context, () => handleUserPrompt(ev))
      }
      case Input.fileDialogOpened.method: {
        const ev = raw.params as unknown as Input.FileDialogInfo
        if (
          typeof ev.context !== "string" ||
          !fileChoosers.hasSubscribers() ||
          detachedFrames.has(ev.context) ||
          isPageClosed()
        ) {
          return Effect.void
        }
        if (belongsToPage(ev.context)) {
          publishFileChooser(ev)
          return Effect.void
        }
        return hydrateAndHandle(ev.context, () =>
          Effect.sync(() => {
            if (fileChoosers.hasSubscribers()) {
              publishFileChooser(ev)
            }
          }))
      }
      default:
        return Effect.void
    }
  }).pipe(
    Effect.onExit((exit) =>
      Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)
        ? Effect.void
        : Effect.sync(endChannels).pipe(Effect.andThen(closeEventScopes))
    ),
    Effect.ignore,
    Effect.forkIn(subscriptionScope)
  )

  return {
    id: contextId,
    page,
    mainFrameUrl: () => frameUrls.get(contextId) ?? "",
    hasDownloadSubscribers: () => downloads.hasSubscribers(),
    syncInterceptors: interceptManager.syncExternal,
    syncInitScripts: initScriptManager.syncExternal,
    ownsFrame,
    detachFrame,
    notifyPopup: popups.publish,
    notifyDownload: downloads.publish,
    markDestroyed,
    isClosed: isPageClosed,
    endChannels
  }
})
