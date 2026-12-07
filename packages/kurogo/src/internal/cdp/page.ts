import * as Cause from "effect/Cause"
import * as Deferred from "effect/Deferred"
import type * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Option from "effect/Option"
import * as Result from "effect/Result"
import * as Scope from "effect/Scope"
import * as Semaphore from "effect/Semaphore"
import * as Stream from "effect/Stream"
import type * as BrowserContext from "../../BrowserContext.ts"
import * as BrowserError from "../../BrowserError.ts"
import * as DOM from "../../cdp-protocol/DOM.ts"
import * as Emulation from "../../cdp-protocol/Emulation.ts"
import * as Fetch from "../../cdp-protocol/Fetch.ts"
import * as Network from "../../cdp-protocol/Network.ts"
import * as CdpPage from "../../cdp-protocol/Page.ts"
import * as Runtime from "../../cdp-protocol/Runtime.ts"
import * as Security from "../../cdp-protocol/Security.ts"
import * as Target from "../../cdp-protocol/Target.ts"
import * as Cdp from "../../cdp/Cdp.ts"
import type * as CdpClient from "../../cdp/CdpClient.ts"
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
import * as CdpErrors from "./errors.ts"
import * as CdpFrame from "./frame.ts"
import * as CdpInput from "./input.ts"
import * as CdpIntercept from "./intercept.ts"
import * as CdpRuntime from "./runtime.ts"

const mapConsoleEvent = (ev: Runtime.ConsoleAPICalledEvent): Page.ConsoleMessage => {
  const args = ev.args.map((arg) => arg.value !== undefined ? arg.value : (arg.description ?? arg.unserializableValue))
  const text = args.map((a) => (typeof a === "string" ? a : String(a))).join(" ")
  const topFrame = ev.stackTrace?.callFrames?.[0]
  return {
    type: ev.type,
    text,
    args,
    location: topFrame !== undefined
      ? { url: topFrame.url, lineNumber: topFrame.lineNumber, columnNumber: topFrame.columnNumber }
      : undefined
  }
}

const mapExceptionEvent = (ev: Runtime.ExceptionThrownEvent): Page.PageErrorEvent => {
  const details = ev.exceptionDetails
  const message = details.exception?.description ?? details.text
  const stack = InternalErrors.formatStackTrace(details.stackTrace?.callFrames)
  return {
    message,
    stack,
    timestamp: ev.timestamp
  }
}

const mapRequestEvent = (ev: Network.RequestWillBeSentEvent): Page.NetworkRequest => ({
  requestId: ev.requestId,
  url: ev.request.url,
  method: ev.request.method,
  headers: InternalEncoding.headersFromRecord(ev.request.headers),
  resourceType: CdpIntercept.resourceTypeFromCdp(ev.type),
  postData: Option.fromNullishOr(ev.request.postData),
  frameId: ev.frameId ?? ""
})

const isPendingBodyError = (error: BrowserError.BrowserError): boolean =>
  error.reason._tag === "ProtocolError" &&
  (error.reason.description ?? error.reason.message)
    .toLowerCase()
    .includes("no data found for resource with given identifier")

const readResponseBody = (
  cdp: CdpClient.CdpSession,
  requestId: Network.RequestId
): Effect.Effect<Uint8Array, BrowserError.BrowserError> =>
  cdp.send(Network.getResponseBody, { requestId }).pipe(
    CdpErrors.mapCdpError,
    Effect.flatMap((res) =>
      res.base64Encoded
        ? InternalEncoding.decodeBase64(res.body, "Network.getResponseBody")
        : Effect.succeed(InternalEncoding.encodeUtf8(res.body))
    )
  )

const mapResponseEvent = (
  cdp: CdpClient.CdpSession,
  ev: Network.ResponseReceivedEvent,
  prepareRequestFinishedWait?: () => Deferred.Deferred<boolean> | undefined
): Page.NetworkResponse => ({
  requestId: ev.requestId,
  url: ev.response.url,
  status: ev.response.status,
  statusText: ev.response.statusText,
  ok: ev.response.status >= 200 && ev.response.status < 300,
  headers: InternalEncoding.headersFromRecord(ev.response.headers),
  fromCache: ev.response.fromDiskCache === true || ev.response.fromServiceWorker === true,
  body: Effect.suspend(() => {
    // Materialize the in-flight completion Deferred BEFORE getResponseBody so a loadingFinished
    // arriving mid-RPC isn't missed; returns undefined for already-settled or evicted requests.
    const pending = prepareRequestFinishedWait?.()
    return readResponseBody(cdp, ev.requestId).pipe(
      Effect.catch((error) =>
        pending !== undefined && isPendingBodyError(error)
          ? Effect.flatMap(Deferred.await(pending), (loaded) =>
            loaded ? readResponseBody(cdp, ev.requestId) : Effect.fail(error))
          : Effect.fail(error)
      )
    )
  })
})

/** @internal */
export interface PageHandle {
  readonly id: Frame.FrameId
  readonly page: Page.Page
  readonly isClosed: () => boolean
  readonly syncInterceptors: (
    entries: ReadonlyArray<InternalIntercept.InterceptorEntry>
  ) => Effect.Effect<void, BrowserError.BrowserError>
  readonly syncInitScripts: (
    entries: ReadonlyArray<InternalInitScripts.ContextInitScript>
  ) => Effect.Effect<void, BrowserError.BrowserError>
  readonly deleteCookie: (params: Network.DeleteCookiesParams) => Effect.Effect<void, BrowserError.BrowserError>
  readonly ownsFrame: (frameId: CdpPage.FrameId) => boolean
  readonly refreshFrameTree: Effect.Effect<void>
  readonly mainFrameUrl: () => string
  readonly hasDownloadSubscribers: () => boolean
  readonly notifyPopup: (popup: Page.Page) => void
  readonly notifyDownload: (download: Download.Download) => void
  readonly endChannels: () => void
  readonly markDestroyed: () => void
}

/** @internal */
export const makePage = Effect.fnUntraced(function*(options: {
  readonly rootCdp: CdpClient.CdpClient
  readonly targetId: Cdp.TargetId
  readonly context: BrowserContext.BrowserContext
  readonly contextOptions?: BrowserContext.ContextOptions | undefined
  readonly initialInterceptors?: ReadonlyArray<InternalIntercept.InterceptorEntry> | undefined
  readonly initialInitScripts?: ReadonlyArray<InternalInitScripts.ContextInitScript> | undefined
  readonly defaultTimeout?: Duration.Duration | undefined
  readonly getClosedTarget?: (() => "browser" | "context" | undefined) | undefined
  readonly closeTarget?: Effect.Effect<void> | undefined
  readonly onDocumentLoaded?: ((url: string) => Effect.Effect<void>) | undefined
  readonly onClose?: (() => void) | undefined
}): Effect.fn.Return<PageHandle, BrowserError.BrowserError, Scope.Scope> {
  const { rootCdp, targetId, context, contextOptions, defaultTimeout } = options
  const pageScope = yield* Scope.Scope
  let closed = false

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

  const isPageClosed = () => closed || options.getClosedTarget?.() !== undefined
  const closedDeferred = Deferred.makeUnsafe<void>()
  const eventScopes = InternalChannel.makeEventScopeTracker({ ensureOpen, isClosed: isPageClosed })
  const closeEventScopes = eventScopes.closeAll

  const popups = InternalChannel.makeEventChannel<Page.Page>({
    isClosed: isPageClosed,
    ensureOpen
  })

  const downloads = InternalChannel.makeEventChannel<Download.Download>({
    isClosed: isPageClosed,
    ensureOpen
  })

  const cdp = yield* rootCdp.attach(targetId).pipe(CdpErrors.mapCdpError)

  // Track default execution context per frameId and frame metadata
  const execContexts = new Map<CdpPage.FrameId, Runtime.ExecutionContextId>()
  const execContextOwners = new Map<
    CdpPage.FrameId,
    { readonly rootFrameId: CdpPage.FrameId; readonly session: CdpClient.CdpSession }
  >()
  const mainOwnedFrames = new Set<CdpPage.FrameId>()
  const frameUrls = new Map<CdpPage.FrameId, string>()
  const frameNames = new Map<CdpPage.FrameId, string>()
  const frameParents = new Map<CdpPage.FrameId, CdpPage.FrameId>()
  const frameLoaders = new Map<CdpPage.FrameId, string>()
  const frameNetworkIdle = new Map<CdpPage.FrameId, string>()
  type InFlightResponseBody = {
    readonly sessionId: Cdp.SessionId
    settled: boolean
    deferred: Deferred.Deferred<boolean> | undefined
  }
  const inFlightResponseBodies = new Map<string, InFlightResponseBody>()
  const MAX_IN_FLIGHT_RESPONSE_BODIES = 512
  const responseBodyKey = (sessionId: Cdp.SessionId, requestId: Network.RequestId): string =>
    `${sessionId}\0${requestId}`
  const frameObjects = new Map<CdpPage.FrameId, Frame.Frame>()
  const detachedFrames = new Set<CdpPage.FrameId>()
  const recentlyDetachedFrames = new Set<CdpPage.FrameId>()
  const oopifSessions = new Map<CdpPage.FrameId, CdpClient.CdpSession>()
  const oopifSessionsById = new Map<Cdp.SessionId, CdpClient.CdpSession>()
  const oopifScopes = new Map<CdpPage.FrameId, Scope.Closeable>()
  type OopifInitScriptEntry = { readonly session: CdpClient.CdpSession; readonly identifier: string }
  const activeCdpInitScripts = new Map<
    string,
    { readonly source: string; readonly oopifIds: Map<CdpPage.FrameId, OopifInitScriptEntry> }
  >()

  const cdpIntercept = CdpIntercept.makeCdpInterceptDriver(cdp, {
    getOopifSessions: () => Array.from(oopifSessions.values()),
    isClosed: isPageClosed,
    ensureOpen
  })

  const enableFileChooserInterception: Effect.Effect<void, BrowserError.BrowserError> = Effect.gen(function*() {
    yield* ensureOpen
    yield* cdp.send(CdpPage.setInterceptFileChooserDialog, { enabled: true }).pipe(CdpErrors.mapCdpError)
    if (oopifSessions.size > 0) {
      yield* Effect.forEach(
        Array.from(oopifSessions.values()),
        (session) => session.send(CdpPage.setInterceptFileChooserDialog, { enabled: true }).pipe(Effect.ignore),
        { concurrency: "unbounded", discard: true }
      )
    }
  })

  const disableFileChooserInterception: Effect.Effect<void> = Effect.gen(function*() {
    yield* cdp.send(CdpPage.setInterceptFileChooserDialog, { enabled: false }).pipe(Effect.ignore)
    if (oopifSessions.size > 0) {
      yield* Effect.forEach(
        Array.from(oopifSessions.values()),
        (session) => session.send(CdpPage.setInterceptFileChooserDialog, { enabled: false }).pipe(Effect.ignore),
        { concurrency: "unbounded", discard: true }
      )
    }
  })

  const fileChoosers = InternalChannel.makeEventChannel<FileChooser.FileChooser>({
    isClosed: isPageClosed,
    ensureOpen,
    onFirstSubscriber: enableFileChooserInterception,
    onLastSubscriber: disableFileChooserInterception
  })

  const responses = InternalChannel.makeEventChannel<Page.NetworkResponse>({
    isClosed: isPageClosed,
    ensureOpen
  })

  const resolveInFlight = (entry: InFlightResponseBody, loaded: boolean): void => {
    entry.settled = true
    if (entry.deferred !== undefined) {
      Deferred.doneUnsafe(entry.deferred, Exit.succeed(loaded))
    }
  }

  const recordInFlightResponseBody = (
    requestId: Network.RequestId,
    sessionId: Cdp.SessionId
  ): InFlightResponseBody => {
    const key = responseBodyKey(sessionId, requestId)
    const existing = inFlightResponseBodies.get(key)
    if (existing !== undefined) {
      inFlightResponseBodies.delete(key)
      resolveInFlight(existing, false)
    } else if (inFlightResponseBodies.size >= MAX_IN_FLIGHT_RESPONSE_BODIES) {
      const oldest = inFlightResponseBodies.entries().next().value
      if (oldest !== undefined) {
        inFlightResponseBodies.delete(oldest[0])
        resolveInFlight(oldest[1], false)
      }
    }
    const entry: InFlightResponseBody = { sessionId, settled: false, deferred: undefined }
    inFlightResponseBodies.set(key, entry)
    return entry
  }

  const settlePendingResponseBody = (
    requestId: Network.RequestId,
    sessionId: Cdp.SessionId,
    loaded: boolean
  ): void => {
    const key = responseBodyKey(sessionId, requestId)
    const entry = inFlightResponseBodies.get(key)
    if (entry !== undefined) {
      inFlightResponseBodies.delete(key)
      resolveInFlight(entry, loaded)
    }
  }

  const handleResponseReceived = (
    session: CdpClient.CdpSession,
    ev: Network.ResponseReceivedEvent
  ): void => {
    if (isPageClosed() || typeof ev.requestId !== "string") return
    const entry = recordInFlightResponseBody(ev.requestId, session.sessionId)
    const sessionActive = session === cdp || oopifSessionsById.get(session.sessionId) === session
    if (sessionActive && responses.hasSubscribers() && ev.response != null) {
      responses.publish(
        mapResponseEvent(
          session,
          ev,
          () => (entry.settled || isPageClosed() ? undefined : (entry.deferred ??= Deferred.makeUnsafe<boolean>()))
        )
      )
    }
  }

  const settleSessionPendingResponseBodies = (sessionId: Cdp.SessionId): void => {
    for (const [key, entry] of Array.from(inFlightResponseBodies.entries())) {
      if (entry.sessionId === sessionId) {
        inFlightResponseBodies.delete(key)
        resolveInFlight(entry, false)
      }
    }
  }

  const endChannels = (): void => {
    Deferred.doneUnsafe(closedDeferred, Exit.void)
    for (const entry of inFlightResponseBodies.values()) {
      resolveInFlight(entry, false)
    }
    inFlightResponseBodies.clear()
    popups.end()
    downloads.end()
    fileChoosers.end()
    cdpIntercept.endOopifChannel()
  }

  const closeOopifScopes: Effect.Effect<void> = Effect.suspend(() => {
    if (oopifScopes.size === 0) return Effect.void
    const scopes = Array.from(oopifScopes.values())
    oopifScopes.clear()
    oopifSessions.clear()
    oopifSessionsById.clear()
    return Effect.forEach(scopes, (oopifScope) => Scope.close(oopifScope, Exit.void), {
      concurrency: "unbounded",
      discard: true
    })
  })

  const markDestroyed = (): void => {
    if (closed) return
    closed = true
    responses.end()
    endChannels()
    detachedFrames.clear()
    options.onClose?.()
  }

  const closeTargetBestEffort = Effect.suspend(() => {
    if (closed) return Effect.void
    markDestroyed()
    return closeEventScopes.pipe(
      Effect.andThen(closeOopifScopes),
      Effect.andThen(
        options.closeTarget ?? rootCdp.send(Cdp.Target.closeTarget, { targetId }).pipe(Effect.ignore)
      )
    )
  })

  yield* Effect.addFinalizer(() => closeTargetBestEffort)
  yield* Deferred.await(closedDeferred).pipe(
    Effect.andThen(closeEventScopes),
    Effect.forkIn(pageScope)
  )

  const oopifSemaphore = yield* Semaphore.make(1)
  const screenshotSemaphore = yield* Semaphore.make(1)

  const dialogManager = InternalDialog.makeDialogManager(ensureOpen)

  let mainFrame!: Frame.Frame
  let page!: Page.Page

  const recordFrameTree = (tree: CdpPage.FrameTree, parentId?: CdpPage.FrameId | undefined): void => {
    frameUrls.set(tree.frame.id, tree.frame.url)
    frameNames.set(tree.frame.id, tree.frame.name ?? "")
    if (typeof tree.frame.loaderId === "string" && tree.frame.loaderId.length > 0) {
      frameLoaders.set(tree.frame.id, tree.frame.loaderId)
    }
    const effectiveParentId = parentId ?? tree.frame.parentId
    if (effectiveParentId !== undefined) {
      frameParents.set(tree.frame.id, effectiveParentId)
    }
    if (tree.childFrames !== undefined) {
      for (const child of tree.childFrames) {
        recordFrameTree(child, tree.frame.id)
      }
    }
  }

  let mainFrameId: CdpPage.FrameId = targetId
  let mainFrameLoaderId: string | undefined = undefined
  let lifecycleEventsEnabled = true
  const MAX_DETACHED_FRAMES = 512
  const MAX_RECENTLY_DETACHED_FRAMES = 128
  const MAX_MAIN_LOADERS = 32
  const seenMainLoaders = new Set<string>()
  const pendingLoadedMainLoaders = new Set<string>()

  const installOopifInitScript = (
    session: CdpClient.CdpSession,
    frameId: CdpPage.FrameId,
    mainScriptId: string,
    scriptSource: string,
    targetIds: Map<CdpPage.FrameId, OopifInitScriptEntry>,
    isOwnerActive: () => boolean,
    logLabel: string
  ): Effect.Effect<void> =>
    Effect.uninterruptibleMask((restore) =>
      restore(session.send(CdpPage.addScriptToEvaluateOnNewDocument, { source: scriptSource })).pipe(
        Effect.flatMap((res) =>
          activeCdpInitScripts.has(mainScriptId) && isOwnerActive()
            ? Effect.sync(() => {
              targetIds.set(frameId, { session, identifier: res.identifier })
            })
            : session.send(CdpPage.removeScriptToEvaluateOnNewDocument, { identifier: res.identifier }).pipe(
              Effect.timeoutOption("2 seconds"),
              Effect.ignore
            )
        ),
        Effect.catch((error) => Effect.logDebug(logLabel, { frameId, error }))
      )
    )

  const addRawCdpScript = (source: string): Effect.Effect<string, BrowserError.BrowserError> =>
    Effect.gen(function*() {
      const registered = yield* cdp.send(CdpPage.addScriptToEvaluateOnNewDocument, { source }).pipe(
        CdpErrors.mapCdpError
      )
      const oopifIds = new Map<CdpPage.FrameId, OopifInitScriptEntry>()
      activeCdpInitScripts.set(registered.identifier, { source, oopifIds })
      if (oopifSessions.size > 0) {
        yield* Effect.forEach(
          Array.from(oopifSessions.entries()),
          ([oopifFrameId, session]) =>
            installOopifInitScript(
              session,
              oopifFrameId,
              registered.identifier,
              source,
              oopifIds,
              () => oopifSessions.get(oopifFrameId) === session,
              "CDP OOPIF addScriptToEvaluateOnNewDocument failed"
            ),
          { concurrency: "unbounded", discard: true }
        )
      }
      return registered.identifier
    })

  const removeRawCdpScript = (identifier: string): Effect.Effect<void> =>
    Effect.suspend(() => {
      const record = activeCdpInitScripts.get(identifier)
      activeCdpInitScripts.delete(identifier)
      const tasks: Array<Effect.Effect<void>> = [
        cdp.send(CdpPage.removeScriptToEvaluateOnNewDocument, { identifier }).pipe(Effect.ignore)
      ]
      if (record !== undefined) {
        for (const entry of record.oopifIds.values()) {
          tasks.push(
            entry.session.send(CdpPage.removeScriptToEvaluateOnNewDocument, { identifier: entry.identifier }).pipe(
              Effect.ignore
            )
          )
        }
      }
      return tasks.length === 1 ? tasks[0] : Effect.all(tasks, { concurrency: "unbounded", discard: true })
    })

  const initScriptManager = InternalInitScripts.makePageInitScriptManager({
    ensureOpen,
    addSource: addRawCdpScript,
    removeId: removeRawCdpScript
  })

  const handleDialogOpening = (
    session: CdpClient.CdpSession,
    ev: CdpPage.JavascriptDialogOpeningEvent,
    targetScope: Scope.Scope
  ): Effect.Effect<void> =>
    InternalDialog.forkDialogHandler({
      manager: dialogManager,
      dialog: {
        type: ev.type,
        message: ev.message,
        defaultValue: ev.defaultPrompt ?? ""
      },
      scope: targetScope,
      send: (accept, promptText) => session.send(CdpPage.handleJavaScriptDialog, { accept, promptText }),
      logLabel: "CDP Page.handleJavaScriptDialog failed"
    })

  const invalidateFrameSubtreeCache = (rootId: CdpPage.FrameId): void => {
    const queue: Array<CdpPage.FrameId> = [rootId]
    const visited = new Set<CdpPage.FrameId>()
    while (queue.length > 0) {
      const fid = queue.shift()!
      if (visited.has(fid)) continue
      visited.add(fid)
      frameObjects.delete(fid)
      for (const [childId, parentId] of frameParents) {
        if (parentId === fid) queue.push(childId)
      }
    }
  }

  const detachFrameSubtree = (rootId: CdpPage.FrameId): Effect.Effect<void> =>
    Effect.suspend(() => {
      const scopesToClose: Array<Scope.Closeable> = []
      const visited = new Set<CdpPage.FrameId>()
      const visit = (fid: CdpPage.FrameId): void => {
        if (visited.has(fid)) return
        visited.add(fid)
        for (const [childId, parentId] of Array.from(frameParents.entries())) {
          if (parentId === fid) {
            visit(childId)
          }
        }
        InternalJs.addBoundedSet(detachedFrames, fid, MAX_DETACHED_FRAMES)
        InternalJs.addBoundedSet(recentlyDetachedFrames, fid, MAX_RECENTLY_DETACHED_FRAMES)
        frameParents.delete(fid)
        frameUrls.delete(fid)
        frameNames.delete(fid)
        frameLoaders.delete(fid)
        frameNetworkIdle.delete(fid)
        frameObjects.delete(fid)
        execContexts.delete(fid)
        execContextOwners.delete(fid)
        mainOwnedFrames.delete(fid)
        const detachedOopif = oopifSessions.get(fid)
        if (detachedOopif !== undefined) {
          oopifSessions.delete(fid)
          oopifSessionsById.delete(detachedOopif.sessionId)
        }
        const oopifScope = oopifScopes.get(fid)
        if (oopifScope !== undefined) {
          oopifScopes.delete(fid)
          scopesToClose.push(oopifScope)
        }
      }
      visit(rootId)
      if (scopesToClose.length === 0) return Effect.void
      return Effect.forEach(scopesToClose, (s) => Scope.close(s, Exit.void), {
        concurrency: "unbounded",
        discard: true
      })
    })

  const claimFrameOwner = (
    frameId: CdpPage.FrameId,
    rootFrameId: CdpPage.FrameId,
    session: CdpClient.CdpSession
  ): void => {
    const prev = execContextOwners.get(frameId)
    if (prev !== undefined && prev.session !== session) {
      execContexts.delete(frameId)
    }
    execContextOwners.set(frameId, { rootFrameId, session })
  }

  const clearSwappedFrame = (
    frameId: CdpPage.FrameId,
    session: CdpClient.CdpSession,
    ownedFrames: Set<CdpPage.FrameId>
  ): void => {
    const owner = execContextOwners.get(frameId)
    if (owner === undefined || owner.session === session) {
      execContexts.delete(frameId)
      execContextOwners.delete(frameId)
    }
    ownedFrames.delete(frameId)
    const cached = frameObjects.get(frameId)
    if (cached !== undefined && InternalDrivers.getFrameDriver(cached).cdpSession === session) {
      frameObjects.delete(frameId)
    }
  }

  const handleExecContextEvent = (
    method: string,
    params: Readonly<Record<string, unknown>>,
    session: CdpClient.CdpSession,
    rootFrameId: () => CdpPage.FrameId,
    ownedFrames: Set<CdpPage.FrameId>
  ): boolean => {
    switch (method) {
      case Runtime.executionContextCreated.method: {
        const ev = params as unknown as Runtime.ExecutionContextCreatedEvent
        const aux = ev.context?.auxData as { readonly frameId?: string; readonly isDefault?: boolean } | undefined
        if (aux?.frameId !== undefined && aux.isDefault !== false && typeof ev.context?.id === "number") {
          ownedFrames.add(aux.frameId)
          execContexts.set(aux.frameId, ev.context.id)
          execContextOwners.set(aux.frameId, { rootFrameId: rootFrameId(), session })
          const cached = frameObjects.get(aux.frameId)
          if (cached !== undefined && InternalDrivers.getFrameDriver(cached).cdpSession !== session) {
            frameObjects.delete(aux.frameId)
          }
        }
        return true
      }
      case Runtime.executionContextDestroyed.method: {
        const ev = params as unknown as Runtime.ExecutionContextDestroyedEvent
        for (const fid of ownedFrames) {
          if (execContexts.get(fid) === ev.executionContextId && execContextOwners.get(fid)?.session === session) {
            execContexts.delete(fid)
          }
        }
        return true
      }
      case Runtime.executionContextsCleared.method: {
        for (const fid of ownedFrames) {
          if (execContextOwners.get(fid)?.session === session) {
            execContexts.delete(fid)
          }
        }
        return true
      }
      default:
        return false
    }
  }

  // Subscribe once per session via raw event multiplexing (1 queue + 1 fiber for all session events)
  const rawEventStream = yield* cdp.subscribeRaw().pipe(CdpErrors.mapCdpError)
  const onDocumentLoaded = options.onDocumentLoaded

  yield* Stream.runForEach(rawEventStream, (raw) => {
    if (raw.params == null) return Effect.void
    if (handleExecContextEvent(raw.method, raw.params, cdp, () => mainFrameId, mainOwnedFrames)) {
      return Effect.void
    }
    switch (raw.method) {
      case CdpPage.frameNavigated.method: {
        const ev = raw.params as unknown as CdpPage.FrameNavigatedEvent
        if (ev.frame == null || typeof ev.frame.id !== "string") return Effect.void
        const frameUrl = typeof ev.frame.url === "string" ? ev.frame.url : ""
        const loaderId = typeof ev.frame.loaderId === "string" ? ev.frame.loaderId : ""
        detachedFrames.delete(ev.frame.id)
        recentlyDetachedFrames.delete(ev.frame.id)
        mainOwnedFrames.add(ev.frame.id)
        claimFrameOwner(ev.frame.id, mainFrameId, cdp)
        frameUrls.set(ev.frame.id, frameUrl)
        frameNames.set(ev.frame.id, ev.frame.name ?? "")
        if (loaderId.length > 0) {
          if (frameLoaders.get(ev.frame.id) !== loaderId) {
            frameNetworkIdle.delete(ev.frame.id)
          }
          frameLoaders.set(ev.frame.id, loaderId)
        } else {
          frameNetworkIdle.delete(ev.frame.id)
        }
        if (typeof ev.frame.parentId === "string") {
          frameParents.set(ev.frame.id, ev.frame.parentId)
        }
        const staleOopif = oopifSessions.get(ev.frame.id)
        const staleOopifScope = oopifScopes.get(ev.frame.id)
        if (staleOopif !== undefined) {
          oopifSessions.delete(ev.frame.id)
          oopifSessionsById.delete(staleOopif.sessionId)
          for (const [fid, owner] of Array.from(execContextOwners.entries())) {
            if (owner.session === staleOopif) {
              execContextOwners.delete(fid)
              execContexts.delete(fid)
            }
          }
          invalidateFrameSubtreeCache(ev.frame.id)
        } else {
          const cached = frameObjects.get(ev.frame.id)
          if (cached !== undefined && InternalDrivers.getFrameDriver(cached).cdpSession !== cdp) {
            frameObjects.delete(ev.frame.id)
          }
        }
        let closeStaleOopif: Effect.Effect<void> = Effect.void
        if (staleOopifScope !== undefined) {
          oopifScopes.delete(ev.frame.id)
          closeStaleOopif = Scope.close(staleOopifScope, Exit.void).pipe(Effect.forkIn(pageScope), Effect.asVoid)
        }
        if (ev.frame.id === mainFrameId) {
          mainFrameLoaderId = loaderId
          if (loaderId.length > 0) {
            InternalJs.addBoundedSet(seenMainLoaders, loaderId, MAX_MAIN_LOADERS)
          }
          if (onDocumentLoaded !== undefined && pendingLoadedMainLoaders.delete(loaderId)) {
            const notifyLoaded = frameUrl.length > 0 ? onDocumentLoaded(frameUrl) : Effect.void
            return closeStaleOopif === Effect.void
              ? notifyLoaded
              : closeStaleOopif.pipe(Effect.andThen(notifyLoaded))
          }
        }
        return closeStaleOopif
      }
      case CdpPage.navigatedWithinDocument.method: {
        const ev = raw.params as unknown as CdpPage.NavigatedWithinDocumentEvent
        if (typeof ev.frameId === "string" && typeof ev.url === "string") {
          frameUrls.set(ev.frameId, ev.url)
        }
        return Effect.void
      }
      case CdpPage.frameAttached.method: {
        const ev = raw.params as unknown as CdpPage.FrameAttachedEvent
        if (typeof ev.frameId === "string" && typeof ev.parentFrameId === "string") {
          detachedFrames.delete(ev.frameId)
          recentlyDetachedFrames.delete(ev.frameId)
          frameParents.set(ev.frameId, ev.parentFrameId)
        }
        return Effect.void
      }
      case CdpPage.frameDetached.method: {
        const ev = raw.params as unknown as CdpPage.FrameDetachedEvent
        if (typeof ev.frameId !== "string") return Effect.void
        if (ev.reason === "swap") {
          // Frame swapped to/from an OOPIF process: keep parent topology, clear stale session caches.
          clearSwappedFrame(ev.frameId, cdp, mainOwnedFrames)
          return Effect.void
        }
        return detachFrameSubtree(ev.frameId)
      }
      case CdpPage.lifecycleEvent.method: {
        const ev = raw.params as unknown as CdpPage.LifecycleEventEvent
        if (ev.name === "networkIdle" && typeof ev.frameId === "string" && typeof ev.loaderId === "string") {
          frameNetworkIdle.set(ev.frameId, ev.loaderId)
          return Effect.void
        }
        if (onDocumentLoaded === undefined) return Effect.void
        if (ev.frameId !== mainFrameId) return Effect.void
        if (ev.name !== "DOMContentLoaded" && ev.name !== "load") return Effect.void
        if (ev.loaderId !== mainFrameLoaderId) {
          if (typeof ev.loaderId === "string" && ev.loaderId.length > 0 && !seenMainLoaders.has(ev.loaderId)) {
            InternalJs.addBoundedSet(pendingLoadedMainLoaders, ev.loaderId, MAX_MAIN_LOADERS)
          }
          return Effect.void
        }
        const frameUrl = frameUrls.get(mainFrameId)
        return frameUrl !== undefined && frameUrl.length > 0 ? onDocumentLoaded(frameUrl) : Effect.void
      }
      case Network.responseReceived.method: {
        handleResponseReceived(cdp, raw.params as unknown as Network.ResponseReceivedEvent)
        return Effect.void
      }
      case Network.loadingFinished.method: {
        const ev = raw.params as unknown as Network.LoadingFinishedEvent
        if (typeof ev.requestId === "string") settlePendingResponseBody(ev.requestId, cdp.sessionId, true)
        return Effect.void
      }
      case Network.loadingFailed.method: {
        const ev = raw.params as unknown as Network.LoadingFailedEvent
        if (typeof ev.requestId === "string") settlePendingResponseBody(ev.requestId, cdp.sessionId, false)
        return Effect.void
      }
      case Target.attachedToTarget.method: {
        const ev = raw.params as unknown as Target.AttachedToTargetEvent
        if (
          typeof ev.sessionId === "string" &&
          ev.targetInfo != null &&
          ev.targetInfo.type === "iframe" &&
          typeof ev.targetInfo.targetId === "string"
        ) {
          return attachOopifWithTargets(ev.targetInfo.targetId, undefined, {
            sessionId: ev.sessionId,
            parentSession: cdp,
            waitingForDebugger: ev.waitingForDebugger
          }).pipe(Effect.forkIn(pageScope), Effect.asVoid)
        }
        return Effect.void
      }
      case CdpPage.domContentEventFired.method:
      case CdpPage.loadEventFired.method: {
        if (onDocumentLoaded === undefined || lifecycleEventsEnabled) return Effect.void
        const frameUrl = frameUrls.get(mainFrameId)
        return frameUrl !== undefined && frameUrl.length > 0 ? onDocumentLoaded(frameUrl) : Effect.void
      }
      case CdpPage.javascriptDialogOpening.method: {
        const ev = raw.params as unknown as CdpPage.JavascriptDialogOpeningEvent
        return handleDialogOpening(cdp, ev, pageScope)
      }
      case CdpPage.fileChooserOpened.method: {
        const ev = raw.params as unknown as CdpPage.FileChooserOpenedEvent
        handleFileChooserOpened(cdp, ev)
        return Effect.void
      }
      default:
        return Effect.void
    }
  }).pipe(
    Effect.onExit((exit) => {
      if (Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)) {
        responses.end()
        return closeEventScopes
      }
      return Effect.sync(() => {
        if (Exit.isFailure(exit)) {
          const failure = Cause.findErrorOption(exit.cause)
          if (Option.isSome(failure)) {
            responses.fail(CdpErrors.fromCdpError(failure.value))
          } else {
            responses.end()
          }
          endChannels()
        } else {
          responses.end()
          if (options.getClosedTarget?.() === undefined) {
            markDestroyed()
          } else {
            endChannels()
          }
        }
      }).pipe(Effect.andThen(closeEventScopes))
    }),
    Effect.ignore,
    Effect.forkIn(pageScope)
  )

  const setViewport = (viewport: Page.Viewport): Effect.Effect<void, BrowserError.BrowserError> =>
    ensureOpen.pipe(
      Effect.andThen(
        cdp.send(Emulation.setDeviceMetricsOverride, {
          width: viewport.width,
          height: viewport.height,
          deviceScaleFactor: viewport.deviceScaleFactor ?? 1,
          mobile: viewport.isMobile ?? false
        }).pipe(
          CdpErrors.mapCdpError,
          Effect.andThen(
            viewport.hasTouch !== undefined
              ? cdp.send(Emulation.setTouchEmulationEnabled, { enabled: viewport.hasTouch }).pipe(CdpErrors.mapCdpError)
              : Effect.void
          )
        )
      )
    )

  let currentExtraHeaders: Readonly<Record<string, string>> | undefined = contextOptions?.extraHeaders !== undefined
    ? InternalEncoding.headersToRecord(contextOptions.extraHeaders)
    : undefined

  const buildSessionEmulationTasks = (
    session: CdpClient.CdpSession
  ): Array<Effect.Effect<void, BrowserError.BrowserError>> => {
    const tasks: Array<Effect.Effect<void, BrowserError.BrowserError>> = []
    if (contextOptions !== undefined) {
      if (contextOptions.userAgent !== undefined || contextOptions.locale !== undefined) {
        tasks.push(
          session.send(Emulation.setUserAgentOverride, {
            userAgent: contextOptions.userAgent ?? "",
            acceptLanguage: contextOptions.locale
          }).pipe(CdpErrors.mapCdpError, Effect.asVoid)
        )
      }
      if (contextOptions.locale !== undefined) {
        tasks.push(
          session.send(Emulation.setLocaleOverride, { locale: contextOptions.locale }).pipe(
            CdpErrors.mapCdpError,
            Effect.asVoid,
            Effect.catch((error) =>
              CdpErrors.isUnsupportedProtocolError(error) ||
                (error.reason._tag === "ProtocolError" &&
                  (error.reason.description ?? error.reason.message).toLowerCase().includes("already in effect"))
                ? Effect.logDebug("Ignoring CDP Emulation.setLocaleOverride error", error)
                : Effect.fail(error)
            )
          )
        )
      }
      if (contextOptions.timezoneId !== undefined) {
        tasks.push(
          session.send(Emulation.setTimezoneOverride, { timezoneId: contextOptions.timezoneId }).pipe(
            CdpErrors.mapCdpError,
            Effect.asVoid
          )
        )
      }
      if (contextOptions.colorScheme !== undefined || contextOptions.reducedMotion !== undefined) {
        const features: Array<Emulation.MediaFeature> = []
        if (contextOptions.colorScheme !== undefined) {
          features.push({ name: "prefers-color-scheme", value: contextOptions.colorScheme })
        }
        if (contextOptions.reducedMotion !== undefined) {
          features.push({ name: "prefers-reduced-motion", value: contextOptions.reducedMotion })
        }
        tasks.push(session.send(Emulation.setEmulatedMedia, { features }).pipe(CdpErrors.mapCdpError, Effect.asVoid))
      }
      if (contextOptions.geolocation !== undefined) {
        tasks.push(
          session.send(Emulation.setGeolocationOverride, {
            latitude: contextOptions.geolocation.latitude,
            longitude: contextOptions.geolocation.longitude,
            accuracy: contextOptions.geolocation.accuracy
          }).pipe(CdpErrors.mapCdpError, Effect.asVoid)
        )
      }
      if (contextOptions.offline === true) {
        tasks.push(
          session.send(Network.emulateNetworkConditions, {
            offline: true,
            latency: 0,
            downloadThroughput: -1,
            uploadThroughput: -1
          }).pipe(CdpErrors.mapCdpError, Effect.asVoid)
        )
      }
      if (contextOptions.ignoreHttpsErrors === true) {
        tasks.push(
          session.send(Security.setIgnoreCertificateErrors, { ignore: true }).pipe(CdpErrors.mapCdpError, Effect.asVoid)
        )
      }
    }
    if (currentExtraHeaders !== undefined) {
      tasks.push(
        session.send(Network.setExtraHTTPHeaders, { headers: currentExtraHeaders }).pipe(
          CdpErrors.mapCdpError,
          Effect.asVoid
        )
      )
    }
    return tasks
  }

  const enableIframeAutoAttach = (session: CdpClient.CdpSession): Effect.Effect<void> =>
    session.send(Target.setAutoAttach, {
      autoAttach: true,
      waitForDebuggerOnStart: false,
      flatten: true,
      filter: [{ type: "iframe", exclude: false }]
    }).pipe(Effect.ignore)

  const setExtraHeaders = (headers: Page.HeadersInput): Effect.Effect<void, BrowserError.BrowserError> =>
    ensureOpen.pipe(
      Effect.andThen(
        Effect.suspend(() => {
          const record = InternalEncoding.headersToRecord(headers)
          return cdp.send(Network.setExtraHTTPHeaders, { headers: record }).pipe(
            CdpErrors.mapCdpError,
            Effect.tap(() =>
              Effect.sync(() => {
                currentExtraHeaders = record
              })
            ),
            Effect.andThen(
              oopifSessions.size === 0
                ? Effect.void
                : Effect.forEach(
                  Array.from(oopifSessions.values()),
                  (session) => session.send(Network.setExtraHTTPHeaders, { headers: record }).pipe(Effect.ignore),
                  { concurrency: "unbounded", discard: true }
                )
            )
          )
        })
      )
    )

  // Pipeline independent CDP domain enables, frame tree query, context defaults, and initial init scripts
  let frameTreeResult: CdpPage.GetFrameTreeResult | undefined = undefined
  const setupTasks: Array<Effect.Effect<void, BrowserError.BrowserError>> = [
    cdp.send(CdpPage.enable, {}).pipe(CdpErrors.mapCdpError, Effect.asVoid),
    cdp.send(CdpPage.setLifecycleEventsEnabled, { enabled: true }).pipe(
      Effect.match({
        onFailure: () => {
          lifecycleEventsEnabled = false
        },
        onSuccess: () => {
          lifecycleEventsEnabled = true
        }
      })
    ),
    cdp.send(Runtime.enable).pipe(CdpErrors.mapCdpError, Effect.asVoid),
    cdp.send(Network.enable, {}).pipe(CdpErrors.mapCdpError, Effect.asVoid),
    enableIframeAutoAttach(cdp),
    cdp.send(CdpPage.getFrameTree).pipe(
      Effect.tap((res) =>
        Effect.sync(() => {
          frameTreeResult = res
        })
      ),
      Effect.orElseSucceed(() => undefined),
      Effect.asVoid
    )
  ]

  if (contextOptions?.viewport !== undefined) {
    setupTasks.push(
      cdp.send(Emulation.setDeviceMetricsOverride, {
        width: contextOptions.viewport.width,
        height: contextOptions.viewport.height,
        deviceScaleFactor: contextOptions.viewport.deviceScaleFactor ?? 1,
        mobile: contextOptions.viewport.isMobile ?? false
      }).pipe(CdpErrors.mapCdpError, Effect.asVoid)
    )
    if (contextOptions.viewport.hasTouch !== undefined) {
      setupTasks.push(
        cdp.send(Emulation.setTouchEmulationEnabled, {
          enabled: contextOptions.viewport.hasTouch
        }).pipe(CdpErrors.mapCdpError, Effect.asVoid)
      )
    }
  }
  setupTasks.push(...buildSessionEmulationTasks(cdp))

  if (options.initialInitScripts !== undefined && options.initialInitScripts.length > 0) {
    setupTasks.push(initScriptManager.syncExternal(options.initialInitScripts))
  }

  yield* Effect.all(setupTasks, { concurrency: "unbounded", discard: true })

  if (frameTreeResult !== undefined) {
    const resolvedTree: CdpPage.GetFrameTreeResult = frameTreeResult
    mainFrameId = resolvedTree.frameTree.frame.id
    recordFrameTree(resolvedTree.frameTree)
    if (mainFrameLoaderId === undefined) {
      mainFrameLoaderId = resolvedTree.frameTree.frame.loaderId
      if (mainFrameLoaderId.length > 0) {
        InternalJs.addBoundedSet(seenMainLoaders, mainFrameLoaderId, MAX_MAIN_LOADERS)
      }
    }
  }

  const keyboard = CdpInput.makeKeyboard(cdp, ensureOpen)
  const mouse = CdpInput.makeMouse(cdp, ensureOpen)

  const captureScreenshot = (screenshotOptions?: {
    readonly format?: "png" | "jpeg" | "webp" | undefined
    readonly quality?: number | undefined
    readonly fullPage?: boolean | undefined
    readonly clip?: {
      readonly x: number
      readonly y: number
      readonly width: number
      readonly height: number
    } | undefined
    readonly clipScrollOffset?: Locator.Point | undefined
    readonly omitBackground?: boolean | undefined
  }): Effect.Effect<Uint8Array, BrowserError.BrowserError> =>
    ensureOpen.pipe(
      Effect.andThen(
        screenshotSemaphore.withPermit(
          Effect.gen(function*() {
            let clip: CdpPage.Viewport | undefined = undefined
            if (screenshotOptions?.clip !== undefined) {
              const rawClip = screenshotOptions.clip
              if (screenshotOptions.fullPage === true) {
                clip = { ...rawClip, scale: 1 }
              } else if (screenshotOptions.clipScrollOffset !== undefined) {
                clip = {
                  x: rawClip.x + screenshotOptions.clipScrollOffset.x,
                  y: rawClip.y + screenshotOptions.clipScrollOffset.y,
                  width: rawClip.width,
                  height: rawClip.height,
                  scale: 1
                }
              } else {
                const metrics = yield* cdp.send(CdpPage.getLayoutMetrics).pipe(
                  CdpErrors.mapCdpError,
                  Effect.catch((error) =>
                    error.reason._tag === "ClosedError" || error.reason._tag === "TransportError"
                      ? Effect.fail(error)
                      : Effect.succeed(undefined)
                  )
                )
                const scrollX = metrics?.cssVisualViewport?.pageX ?? 0
                const scrollY = metrics?.cssVisualViewport?.pageY ?? 0
                clip = {
                  x: rawClip.x + scrollX,
                  y: rawClip.y + scrollY,
                  width: rawClip.width,
                  height: rawClip.height,
                  scale: 1
                }
              }
            }
            const runCapture = cdp.send(CdpPage.captureScreenshot, {
              format: screenshotOptions?.format ?? "png",
              quality: screenshotOptions?.quality,
              captureBeyondViewport: screenshotOptions?.fullPage,
              clip
            }).pipe(
              CdpErrors.mapCdpError,
              Effect.flatMap((res) => InternalEncoding.decodeBase64(res.data, "Page.captureScreenshot"))
            )
            return yield* (screenshotOptions?.omitBackground === true
              ? Effect.acquireUseRelease(
                cdp.send(Emulation.setDefaultBackgroundColorOverride, {
                  color: { r: 0, g: 0, b: 0, a: 0 }
                }).pipe(CdpErrors.mapCdpError),
                () => runCapture,
                () => cdp.send(Emulation.setDefaultBackgroundColorOverride, {}).pipe(Effect.ignore)
              )
              : runCapture)
          })
        )
      )
    )

  const detachPreattachedSession = (
    childFrameId: CdpPage.FrameId,
    preattached: {
      readonly sessionId: Cdp.SessionId
      readonly parentSession: CdpClient.CdpSession
      readonly waitingForDebugger?: boolean | undefined
    }
  ): Effect.Effect<void> =>
    (preattached.waitingForDebugger === true
      ? rootCdp.session(preattached.sessionId, childFrameId).send(Runtime.runIfWaitingForDebugger).pipe(
        Effect.timeoutOption("1 second"),
        Effect.ignore
      )
      : Effect.void).pipe(
        Effect.andThen(
          preattached.parentSession.send(Target.detachFromTarget, { sessionId: preattached.sessionId }).pipe(
            Effect.timeoutOption("2 seconds"),
            Effect.ignore
          )
        )
      )

  const attachOopifWithTargets = (
    childFrameId: CdpPage.FrameId,
    knownOopifTargetIds?: ReadonlySet<string> | undefined,
    preattached?: {
      readonly sessionId: Cdp.SessionId
      readonly parentSession: CdpClient.CdpSession
      readonly waitingForDebugger?: boolean | undefined
    } | undefined
  ): Effect.Effect<boolean> =>
    oopifSemaphore.withPermit(
      Effect.gen(function*() {
        if (isPageClosed()) {
          if (preattached !== undefined) yield* detachPreattachedSession(childFrameId, preattached)
          return false
        }
        if (oopifSessions.has(childFrameId) || (preattached === undefined && execContexts.has(childFrameId))) {
          if (preattached !== undefined) yield* detachPreattachedSession(childFrameId, preattached)
          return false
        }
        if (preattached === undefined) {
          if (knownOopifTargetIds !== undefined) {
            if (!knownOopifTargetIds.has(childFrameId)) return false
          } else {
            const targets = yield* rootCdp.send(Target.getTargets, {}).pipe(Effect.orElseSucceed(() => undefined))
            const oopifTarget = Array.isArray(targets?.targetInfos)
              ? targets.targetInfos.find(
                (info) => info.targetId === childFrameId && info.type === "iframe"
              )
              : undefined
            if (oopifTarget === undefined) return false
          }
        }

        const oopifScope = yield* Scope.fork(pageScope)
        let attached = false
        yield* Effect.uninterruptibleMask((restore) =>
          Effect.gen(function*() {
            let oopifCdp: CdpClient.CdpSession | undefined
            if (preattached !== undefined) {
              oopifCdp = rootCdp.session(preattached.sessionId, childFrameId)
              yield* Scope.addFinalizer(
                oopifScope,
                preattached.parentSession.send(Target.detachFromTarget, { sessionId: preattached.sessionId }).pipe(
                  Effect.timeoutOption("2 seconds"),
                  Effect.ignore
                )
              )
            } else {
              oopifCdp = yield* restore(
                rootCdp.attach(childFrameId).pipe(
                  Scope.provide(oopifScope),
                  Effect.orElseSucceed(() => undefined)
                )
              )
            }
            if (oopifCdp === undefined) {
              yield* Scope.close(oopifScope, Exit.void)
              return
            }

            oopifScopes.set(childFrameId, oopifScope)
            yield* Scope.addFinalizer(
              oopifScope,
              Effect.sync(() => {
                if (oopifScopes.get(childFrameId) === oopifScope) {
                  oopifScopes.delete(childFrameId)
                }
                if (oopifSessions.get(childFrameId) === oopifCdp) {
                  oopifSessions.delete(childFrameId)
                }
                if (oopifSessionsById.get(oopifCdp.sessionId) === oopifCdp) {
                  oopifSessionsById.delete(oopifCdp.sessionId)
                }
                settleSessionPendingResponseBodies(oopifCdp.sessionId)
                cdpIntercept.detachOopifSession(oopifCdp)
                for (const [fid, owner] of Array.from(execContextOwners.entries())) {
                  if (owner.session === oopifCdp) {
                    execContextOwners.delete(fid)
                    execContexts.delete(fid)
                  }
                }
                invalidateFrameSubtreeCache(childFrameId)
                for (const record of activeCdpInitScripts.values()) {
                  if (record.oopifIds.get(childFrameId)?.session === oopifCdp) {
                    record.oopifIds.delete(childFrameId)
                  }
                }
              })
            )

            const ownedFrames = new Set<CdpPage.FrameId>([childFrameId])

            const oopifRawStream = yield* restore(
              oopifCdp.subscribeRaw().pipe(
                Scope.provide(oopifScope),
                Effect.orElseSucceed(() => undefined)
              )
            )
            if (oopifRawStream !== undefined) {
              yield* Stream.runForEach(oopifRawStream, (raw) => {
                if (raw.params == null) return Effect.void
                if (handleExecContextEvent(raw.method, raw.params, oopifCdp, () => childFrameId, ownedFrames)) {
                  return Effect.void
                }
                switch (raw.method) {
                  case CdpPage.frameNavigated.method: {
                    const ev = raw.params as unknown as CdpPage.FrameNavigatedEvent
                    if (ev.frame == null || typeof ev.frame.id !== "string") return Effect.void
                    detachedFrames.delete(ev.frame.id)
                    recentlyDetachedFrames.delete(ev.frame.id)
                    ownedFrames.add(ev.frame.id)
                    claimFrameOwner(ev.frame.id, childFrameId, oopifCdp)
                    const cached = frameObjects.get(ev.frame.id)
                    if (cached !== undefined && InternalDrivers.getFrameDriver(cached).cdpSession !== oopifCdp) {
                      frameObjects.delete(ev.frame.id)
                    }
                    frameUrls.set(ev.frame.id, typeof ev.frame.url === "string" ? ev.frame.url : "")
                    frameNames.set(ev.frame.id, ev.frame.name ?? "")
                    if (typeof ev.frame.loaderId === "string" && ev.frame.loaderId.length > 0) {
                      if (frameLoaders.get(ev.frame.id) !== ev.frame.loaderId) {
                        frameNetworkIdle.delete(ev.frame.id)
                      }
                      frameLoaders.set(ev.frame.id, ev.frame.loaderId)
                    } else {
                      frameNetworkIdle.delete(ev.frame.id)
                    }
                    if (typeof ev.frame.parentId === "string") {
                      frameParents.set(ev.frame.id, ev.frame.parentId)
                    }
                    return Effect.void
                  }
                  case CdpPage.navigatedWithinDocument.method: {
                    const ev = raw.params as unknown as CdpPage.NavigatedWithinDocumentEvent
                    if (typeof ev.frameId === "string" && typeof ev.url === "string") {
                      ownedFrames.add(ev.frameId)
                      frameUrls.set(ev.frameId, ev.url)
                    }
                    return Effect.void
                  }
                  case CdpPage.frameAttached.method: {
                    const ev = raw.params as unknown as CdpPage.FrameAttachedEvent
                    if (typeof ev.frameId === "string" && typeof ev.parentFrameId === "string") {
                      detachedFrames.delete(ev.frameId)
                      recentlyDetachedFrames.delete(ev.frameId)
                      frameParents.set(ev.frameId, ev.parentFrameId)
                    }
                    return Effect.void
                  }
                  case CdpPage.frameDetached.method: {
                    const ev = raw.params as unknown as CdpPage.FrameDetachedEvent
                    if (typeof ev.frameId !== "string") return Effect.void
                    if (ev.reason === "swap") {
                      clearSwappedFrame(ev.frameId, oopifCdp, ownedFrames)
                      if (ev.frameId === childFrameId && oopifScopes.get(childFrameId) === oopifScope) {
                        oopifScopes.delete(childFrameId)
                        oopifSessions.delete(childFrameId)
                        oopifSessionsById.delete(oopifCdp.sessionId)
                        return Scope.close(oopifScope, Exit.void).pipe(Effect.forkIn(pageScope), Effect.asVoid)
                      }
                      return Effect.void
                    }
                    return detachFrameSubtree(ev.frameId)
                  }
                  case CdpPage.javascriptDialogOpening.method: {
                    const ev = raw.params as unknown as CdpPage.JavascriptDialogOpeningEvent
                    return handleDialogOpening(oopifCdp, ev, oopifScope)
                  }
                  case CdpPage.fileChooserOpened.method: {
                    const ev = raw.params as unknown as CdpPage.FileChooserOpenedEvent
                    handleFileChooserOpened(oopifCdp, ev)
                    return Effect.void
                  }
                  case CdpPage.lifecycleEvent.method: {
                    const ev = raw.params as unknown as CdpPage.LifecycleEventEvent
                    if (
                      ev.name === "networkIdle" && typeof ev.frameId === "string" && typeof ev.loaderId === "string"
                    ) {
                      frameNetworkIdle.set(ev.frameId, ev.loaderId)
                    }
                    return Effect.void
                  }
                  case Network.responseReceived.method: {
                    handleResponseReceived(oopifCdp, raw.params as unknown as Network.ResponseReceivedEvent)
                    return Effect.void
                  }
                  case Network.loadingFinished.method: {
                    const ev = raw.params as unknown as Network.LoadingFinishedEvent
                    if (typeof ev.requestId === "string") {
                      settlePendingResponseBody(ev.requestId, oopifCdp.sessionId, true)
                    }
                    return Effect.void
                  }
                  case Network.loadingFailed.method: {
                    const ev = raw.params as unknown as Network.LoadingFailedEvent
                    if (typeof ev.requestId === "string") {
                      settlePendingResponseBody(ev.requestId, oopifCdp.sessionId, false)
                    }
                    return Effect.void
                  }
                  case Target.attachedToTarget.method: {
                    const ev = raw.params as unknown as Target.AttachedToTargetEvent
                    if (
                      typeof ev.sessionId === "string" &&
                      ev.targetInfo != null &&
                      ev.targetInfo.type === "iframe" &&
                      typeof ev.targetInfo.targetId === "string"
                    ) {
                      return attachOopifWithTargets(ev.targetInfo.targetId, undefined, {
                        sessionId: ev.sessionId,
                        parentSession: oopifCdp,
                        waitingForDebugger: ev.waitingForDebugger
                      }).pipe(Effect.forkIn(pageScope), Effect.asVoid)
                    }
                    return Effect.void
                  }
                  case Fetch.requestPaused.method: {
                    const ev = raw.params as unknown as Fetch.RequestPausedEvent
                    if (typeof ev.requestId === "string" && ev.request != null) {
                      const fallback = cdpIntercept.onOopifPaused(oopifCdp, ev)
                      return fallback !== undefined
                        ? Effect.forkIn(fallback, oopifScope).pipe(Effect.asVoid)
                        : Effect.void
                    }
                    return Effect.void
                  }
                  default:
                    return Effect.void
                }
              }).pipe(
                Effect.onExit((exit) => {
                  if (Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)) return Effect.void
                  for (const [fid, owner] of Array.from(execContextOwners.entries())) {
                    if (owner.session === oopifCdp) {
                      execContextOwners.delete(fid)
                      execContexts.delete(fid)
                    }
                  }
                  invalidateFrameSubtreeCache(childFrameId)
                  if (oopifScopes.get(childFrameId) === oopifScope) {
                    oopifScopes.delete(childFrameId)
                    oopifSessions.delete(childFrameId)
                    oopifSessionsById.delete(oopifCdp.sessionId)
                    return Scope.close(oopifScope, Exit.void).pipe(Effect.forkIn(pageScope), Effect.asVoid)
                  }
                  return Effect.void
                }),
                Effect.ignore,
                Effect.forkIn(oopifScope)
              )
            }

            let pageEnabled = false
            let oopifTree: CdpPage.GetFrameTreeResult | undefined = undefined
            yield* restore(
              Effect.all(
                [
                  oopifCdp.send(CdpPage.enable, {}).pipe(
                    Effect.tap(() =>
                      Effect.sync(() => {
                        pageEnabled = true
                      })
                    ),
                    Effect.ignore
                  ),
                  oopifCdp.send(CdpPage.setLifecycleEventsEnabled, { enabled: true }).pipe(Effect.ignore),
                  oopifCdp.send(Runtime.enable).pipe(Effect.ignore),
                  oopifCdp.send(Network.enable, {}).pipe(Effect.ignore),
                  enableIframeAutoAttach(oopifCdp),
                  ...buildSessionEmulationTasks(oopifCdp).map((task) => Effect.ignore(task)),
                  oopifCdp.send(CdpPage.getFrameTree).pipe(
                    Effect.tap((tree) =>
                      Effect.sync(() => {
                        oopifTree = tree
                      })
                    ),
                    Effect.ignore
                  )
                ],
                { concurrency: "unbounded", discard: true }
              )
            )
            if (!pageEnabled) {
              if (preattached?.waitingForDebugger === true) {
                yield* restore(
                  oopifCdp.send(Runtime.runIfWaitingForDebugger).pipe(Effect.timeoutOption("1 second"), Effect.ignore)
                )
              }
              yield* Scope.close(oopifScope, Exit.void)
              return
            }
            if (oopifTree !== undefined) {
              recordFrameTree((oopifTree as CdpPage.GetFrameTreeResult).frameTree, frameParents.get(childFrameId))
            }

            // Replicate active init scripts and interception rules onto the newly attached OOPIF
            if (activeCdpInitScripts.size > 0) {
              yield* restore(
                Effect.forEach(
                  Array.from(activeCdpInitScripts.entries()),
                  ([mainScriptId, record]) =>
                    installOopifInitScript(
                      oopifCdp,
                      childFrameId,
                      mainScriptId,
                      record.source,
                      record.oopifIds,
                      () => !isPageClosed() && oopifScopes.get(childFrameId) === oopifScope,
                      "CDP OOPIF init script sync failed"
                    ),
                  { concurrency: 1, discard: true }
                )
              )
            }
            const registered = yield* restore(
              fileChoosers.withLock(
                Effect.gen(function*() {
                  if (isPageClosed() || oopifScopes.get(childFrameId) !== oopifScope) {
                    return false
                  }
                  oopifSessions.set(childFrameId, oopifCdp)
                  oopifSessionsById.set(oopifCdp.sessionId, oopifCdp)
                  if (fileChoosers.hasSubscribers()) {
                    yield* oopifCdp.send(CdpPage.setInterceptFileChooserDialog, { enabled: true }).pipe(Effect.ignore)
                  }
                  return true
                })
              )
            )
            if (!registered) {
              yield* Scope.close(oopifScope, Exit.void)
              return
            }
            yield* restore(cdpIntercept.attachOopifSession(oopifCdp))
            if (preattached?.waitingForDebugger === true) {
              yield* restore(
                oopifCdp.send(Runtime.runIfWaitingForDebugger).pipe(Effect.timeoutOption("1 second"), Effect.ignore)
              )
            }
            attached = true
            invalidateFrameSubtreeCache(childFrameId)
          }).pipe(
            Effect.onInterrupt(() => attached ? Effect.void : Scope.close(oopifScope, Exit.void))
          )
        )
        return attached
      })
    )

  const maybeAttachOopif = (childFrameId: CdpPage.FrameId): Effect.Effect<void> =>
    attachOopifWithTargets(childFrameId).pipe(Effect.asVoid)

  const attachPendingOopifs = (candidateIds: () => ReadonlyArray<CdpPage.FrameId>): Effect.Effect<void> =>
    Effect.gen(function*() {
      const checked = new Set<CdpPage.FrameId>()
      let cachedTargets: ReadonlySet<string> | undefined = undefined
      while (true) {
        const pending = candidateIds().filter(
          (fid) => fid !== mainFrameId && !checked.has(fid) && !oopifSessions.has(fid) && !execContexts.has(fid)
        )
        if (pending.length === 0) return
        if (cachedTargets === undefined) {
          const targets = yield* rootCdp.send(Target.getTargets, {}).pipe(Effect.orElseSucceed(() => undefined))
          cachedTargets = new Set(
            Array.isArray(targets?.targetInfos)
              ? targets.targetInfos.filter((info) => info.type === "iframe").map((info) => info.targetId)
              : []
          )
        }
        let attachedAny = false
        for (const fid of pending) {
          checked.add(fid)
          if (cachedTargets.has(fid)) {
            if (yield* attachOopifWithTargets(fid, cachedTargets)) {
              attachedAny = true
            }
          }
        }
        if (!attachedAny) return
        // Re-fetch targets once if newly attached OOPIFs discovered nested OOPIF children
        cachedTargets = undefined
      }
    })

  const resolveFrameChain = (frameId: CdpPage.FrameId): Frame.Frame => {
    if (frameId === mainFrameId) return mainFrame
    const existing = frameObjects.get(frameId)
    if (existing !== undefined) return existing
    const chain: Array<CdpPage.FrameId> = []
    const seen = new Set<CdpPage.FrameId>()
    let cur: CdpPage.FrameId | undefined = frameId
    while (cur !== undefined && cur !== mainFrameId && !seen.has(cur)) {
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

  const handleFileChooserOpened = (
    session: CdpClient.CdpSession,
    ev: CdpPage.FileChooserOpenedEvent
  ): void => {
    if (!fileChoosers.hasSubscribers()) return
    const frameId = ev.frameId || mainFrameId
    const frame = resolveFrameChain(frameId)
    const backendNodeId = ev.backendNodeId
    const driver: InternalDrivers.FileChooserDriver = {
      isMultiple: ev.mode === "selectMultiple",
      page,
      frame,
      setFiles: Effect.fnUntraced(function*(files: InternalFiles.NormalizedFileInput) {
        yield* ensureOpen
        if (detachedFrames.has(frameId)) {
          return yield* InternalErrors.fromReason(new BrowserError.ClosedError({ target: "frame" }))
        }
        if (backendNodeId === undefined) {
          return yield* InternalErrors.fromReason(
            new BrowserError.UnsupportedError({
              feature: "fileChooser.setFiles",
              description: "File chooser is not backed by a file input element"
            })
          )
        }
        if (files._tag === "Paths" && files.paths.length > 0) {
          yield* session.send(DOM.setFileInputFiles, {
            files: files.paths,
            backendNodeId
          }).pipe(CdpErrors.mapCdpError)
          return
        }
        const serialized = files._tag === "Payloads"
          ? InternalFiles.serializeFilePayloads(files.payloads)
          : []
        const result = yield* Effect.acquireUseRelease(
          session.send(DOM.resolveNode, { backendNodeId }).pipe(
            CdpErrors.mapCdpError,
            Effect.flatMap((resolved) =>
              resolved.object.objectId !== undefined
                ? Effect.succeed(resolved.object.objectId)
                : Effect.fail(
                  InternalErrors.fromReason(
                    new BrowserError.ActionabilityError({
                      selector: "<fileChooser>",
                      action: "setFiles",
                      description: "File chooser input element could not be resolved"
                    })
                  )
                )
            )
          ),
          (objectId) =>
            CdpRuntime.callFunction({
              cdp: session,
              objectId,
              functionDeclaration: InternalFiles.INJECT_FILE_PAYLOADS_DECLARATION,
              args: CdpRuntime.serializeCallArguments([serialized]),
              returnByValue: true,
              awaitPromise: false
            }).pipe(Effect.map(CdpRuntime.decodeRemoteObject)),
          (objectId) => CdpRuntime.releaseObject(session, objectId)
        )
        yield* InternalFiles.interpretInjectResult(result, "<fileChooser>", "setFiles")
      })
    }
    fileChoosers.publish(InternalProtos.makeFileChooserHandle(driver))
  }

  const resolveFrameById = (
    childFrameId: CdpPage.FrameId,
    parent: Frame.Frame
  ): Effect.Effect<Frame.Frame, BrowserError.BrowserError> =>
    Effect.gen(function*() {
      yield* ensureOpen
      if (!frameUrls.has(childFrameId) && !frameParents.has(childFrameId)) {
        const parentSession = InternalDrivers.getFrameDriver(parent).cdpSession ?? cdp
        const tree = yield* parentSession.send(CdpPage.getFrameTree).pipe(Effect.orElseSucceed(() => undefined))
        if (tree !== undefined) {
          recordFrameTree(tree.frameTree)
        }
      }
      yield* maybeAttachOopif(childFrameId)
      if (!execContexts.has(childFrameId)) {
        yield* Effect.yieldNow
      }
      detachedFrames.delete(childFrameId)
      if (!frameParents.has(childFrameId) && childFrameId !== mainFrameId) {
        frameParents.set(childFrameId, InternalDrivers.getFrameDriver(parent).id)
      }
      return getOrCreateFrame(childFrameId, parent)
    })

  const getSessionRoot = (
    frameId: CdpPage.FrameId
  ): { readonly rootFrameId: CdpPage.FrameId; readonly session: CdpClient.CdpSession } => {
    const directOopif = oopifSessions.get(frameId)
    if (directOopif !== undefined) {
      return { rootFrameId: frameId, session: directOopif }
    }
    const recordedOwner = execContextOwners.get(frameId)
    if (recordedOwner !== undefined) {
      return recordedOwner
    }
    let cur: CdpPage.FrameId | undefined = frameId
    const seen = new Set<CdpPage.FrameId>()
    while (cur !== undefined && !seen.has(cur)) {
      seen.add(cur)
      const dedicated = oopifSessions.get(cur)
      if (dedicated !== undefined) {
        return { rootFrameId: cur, session: dedicated }
      }
      cur = frameParents.get(cur)
    }
    return { rootFrameId: mainFrameId, session: cdp }
  }

  const getContiguousSessionRoot = (
    frameId: CdpPage.FrameId,
    session: CdpClient.CdpSession
  ): CdpPage.FrameId => {
    let cur = frameId
    const seen = new Set<CdpPage.FrameId>([cur])
    while (cur !== mainFrameId) {
      const parent = frameParents.get(cur)
      if (parent === undefined || seen.has(parent)) break
      if (getSessionRoot(parent).session !== session) break
      seen.add(parent)
      cur = parent
    }
    return cur
  }

  const getFrameViewportOffset = (
    frameId: CdpPage.FrameId
  ) =>
  (options?: {
    readonly skipParents?: number | undefined
    readonly syncHitTest?: boolean | undefined
  }): Effect.Effect<Locator.Point, BrowserError.BrowserError> =>
    Effect.gen(function*() {
      if (frameId === mainFrameId) return { x: 0, y: 0 }
      if (options?.syncHitTest === true) {
        yield* cdp.send(Runtime.evaluate, {
          expression:
            `new Promise((r) => { const n = globalThis[Symbol.for("kurogo/clock/native")]; const raf = (n && n.requestAnimationFrame) || requestAnimationFrame; raf(() => raf(r)); })`,
          awaitPromise: true
        }).pipe(Effect.ignore)
      }
      let curId: CdpPage.FrameId | undefined = frameId
      const skip = options?.skipParents ?? 0
      for (let i = 0; i < skip && curId !== undefined && curId !== mainFrameId; i++) {
        curId = frameParents.get(curId)
      }
      let offsetX = 0
      let offsetY = 0
      const seen = new Set<CdpPage.FrameId>()
      while (curId !== undefined && curId !== mainFrameId && !seen.has(curId)) {
        seen.add(curId)
        const parentId = frameParents.get(curId)
        if (parentId === undefined) break
        const parentRoot = getSessionRoot(parentId)
        const owner = yield* parentRoot.session.send(DOM.getFrameOwner, { frameId: curId }).pipe(
          CdpErrors.mapCdpError,
          Effect.catch((error) =>
            error.reason._tag === "ClosedError" || error.reason._tag === "TransportError"
              ? Effect.fail(error)
              : Effect.succeed(undefined)
          )
        )
        if (owner?.backendNodeId === undefined) break
        const box = yield* parentRoot.session.send(DOM.getBoxModel, { backendNodeId: owner.backendNodeId }).pipe(
          CdpErrors.mapCdpError,
          Effect.catch((error) =>
            error.reason._tag === "ClosedError" || error.reason._tag === "TransportError"
              ? Effect.fail(error)
              : Effect.succeed(undefined)
          )
        )
        const content = box?.model?.content
        if (content !== undefined && content.length >= 2) {
          offsetX += content[0]
          offsetY += content[1]
        }
        curId = getContiguousSessionRoot(parentId, parentRoot.session)
      }
      return { x: offsetX, y: offsetY }
    })

  const getOrCreateFrame = (frameId: CdpPage.FrameId, parent?: Frame.Frame | undefined): Frame.Frame => {
    const existing = frameObjects.get(frameId)
    if (existing !== undefined) return existing
    const session = getSessionRoot(frameId).session
    const isDedicatedSession = oopifSessions.has(frameId)
    const ensureFrameOpen: Effect.Effect<void, BrowserError.BrowserError> = Effect.suspend(() =>
      detachedFrames.has(frameId)
        ? Effect.fail(InternalErrors.fromReason(new BrowserError.ClosedError({ target: "frame" })))
        : ensureOpen
    )
    const frame = CdpFrame.makeFrame({
      id: frameId,
      cdp: session,
      inputCdp: cdp,
      isDedicatedSession,
      ensureOpen: ensureFrameOpen,
      useLegacyLoadEvents: !lifecycleEventsEnabled && frameId === mainFrameId,
      isNetworkIdle: () => {
        const loader = frameLoaders.get(frameId)
        return loader !== undefined && frameNetworkIdle.get(frameId) === loader
      },
      parentFrame: Option.fromNullishOr(parent),
      getMainFrame: () => mainFrame,
      getExecutionContextId: () => execContexts.get(frameId),
      onStaleExecutionContext: (staleId) => {
        if (execContexts.get(frameId) === staleId) {
          execContexts.delete(frameId)
        }
      },
      getChildFrames: Effect.fnUntraced(function*() {
        yield* attachPendingOopifs(() => {
          const direct: Array<CdpPage.FrameId> = []
          for (const [childId, parentId] of frameParents) {
            if (parentId === frameId) direct.push(childId)
          }
          return direct
        })
        const children: Array<Frame.Frame> = []
        for (const [childId, parentId] of frameParents) {
          if (parentId === frameId) {
            children.push(getOrCreateFrame(childId, frame))
          }
        }
        return children
      }),
      resolveFrameById,
      getFrameViewportOffset: frameId === mainFrameId ? undefined : getFrameViewportOffset(frameId),
      getUrl: () => frameUrls.get(frameId) ?? "",
      getUrlForLoader: frameId === mainFrameId
        ? (loaderId) => mainFrameLoaderId === loaderId ? frameUrls.get(mainFrameId) : undefined
        : undefined,
      getName: () => frameNames.get(frameId) ?? "",
      keyboard: session !== cdp ? CdpInput.makeKeyboard(session, ensureFrameOpen) : keyboard,
      captureScreenshot,
      baseUrl: options.contextOptions?.baseUrl,
      onDocumentLoaded: frameId === mainFrameId ? options.onDocumentLoaded : undefined,
      defaultTimeout
    })
    frameObjects.set(frameId, frame)
    return frame
  }

  mainFrame = getOrCreateFrame(mainFrameId, undefined)
  const mainFrameDriver = InternalDrivers.getFrameDriver(mainFrame)

  // Set up scoped network interception manager backed by CDP Fetch (including attached OOPIFs)
  const interceptManager = yield* InternalIntercept.makeInterceptManager({
    driver: cdpIntercept.driver,
    initialExternal: options.initialInterceptors,
    ensureOpen
  })

  const addInitScript = initScriptManager.addInitScript

  const runMainFrameNavigation = (
    waitUntil: Frame.WaitUntil,
    trigger: Effect.Effect<unknown, BrowserError.BrowserError>,
    completeOnSameDocument = false
  ): Effect.Effect<Option.Option<Frame.NavigationResponse>, BrowserError.BrowserError> =>
    Effect.scoped(
      Effect.gen(function*() {
        const responseStream = yield* cdp.subscribe(Network.responseReceived).pipe(CdpErrors.mapCdpError)
        let latestResponse: Frame.NavigationResponse | undefined = undefined
        yield* Stream.runForEach(responseStream, (ev) =>
          Effect.sync(() => {
            if (ev.type === "Document" && (ev.frameId === undefined || ev.frameId === mainFrameId)) {
              latestResponse = CdpFrame.responseFromCdp(ev.response)
            }
          })).pipe(Effect.ignore, Effect.forkScoped({ startImmediately: true }))

        const awaitLifecycle = yield* CdpFrame.prepareFrameLifecycleWait({
          cdp,
          frameId: mainFrameId,
          waitUntil,
          useLegacyLoadEvents: !lifecycleEventsEnabled,
          completeOnSameDocument,
          ensureOpen
        })

        yield* Effect.addFinalizer((exit) =>
          Exit.hasInterrupts(exit) ? cdp.send(CdpPage.stopLoading).pipe(Effect.ignore) : Effect.void
        )
        yield* trigger
        yield* awaitLifecycle
        yield* Effect.yieldNow
        return Option.fromNullishOr(latestResponse)
      })
    )

  const reload = (reloadOptions?: {
    readonly waitUntil?: Frame.WaitUntil | undefined
    readonly ignoreCache?: boolean | undefined
  }): Effect.Effect<Option.Option<Frame.NavigationResponse>, BrowserError.BrowserError> =>
    ensureOpen.pipe(
      Effect.andThen(
        runMainFrameNavigation(
          reloadOptions?.waitUntil ?? "load",
          cdp.send(CdpPage.reload, { ignoreCache: reloadOptions?.ignoreCache }).pipe(CdpErrors.mapCdpError)
        )
      ),
      InternalErrors.withDefaultTimeout("reload", undefined, defaultTimeout)
    )

  const navigateHistory = (
    delta: -1 | 1,
    navOptions?: { readonly waitUntil?: Frame.WaitUntil | undefined }
  ): Effect.Effect<Option.Option<Frame.NavigationResponse>, BrowserError.BrowserError> =>
    Effect.gen(function*() {
      yield* ensureOpen
      const history = yield* cdp.send(CdpPage.getNavigationHistory).pipe(CdpErrors.mapCdpError)
      const targetIndex = history.currentIndex + delta
      if (targetIndex < 0 || targetIndex >= history.entries.length) {
        return Option.none()
      }
      const entry = history.entries[targetIndex]
      return yield* runMainFrameNavigation(
        navOptions?.waitUntil ?? "load",
        cdp.send(CdpPage.navigateToHistoryEntry, { entryId: entry.id }).pipe(CdpErrors.mapCdpError),
        true
      )
    }).pipe(InternalErrors.withDefaultTimeout(delta === -1 ? "goBack" : "goForward", undefined, defaultTimeout))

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
    const res = yield* cdp.send(CdpPage.printToPDF, {
      landscape: pdfOptions?.landscape,
      printBackground: pdfOptions?.printBackground,
      scale: pdfOptions?.scale,
      paperWidth: pdfOptions?.paperWidth,
      paperHeight: pdfOptions?.paperHeight,
      marginTop: pdfOptions?.marginTop,
      marginBottom: pdfOptions?.marginBottom,
      marginLeft: pdfOptions?.marginLeft,
      marginRight: pdfOptions?.marginRight,
      pageRanges: pdfOptions?.pageRanges,
      preferCSSPageSize: pdfOptions?.preferCSSPageSize
    }).pipe(CdpErrors.mapCdpError)
    return yield* InternalEncoding.decodeBase64(res.data, "Page.printToPDF")
  })

  const subscribeCdpEvent = <A>(
    method: string,
    decode: (session: CdpClient.CdpSession, params: Readonly<Record<string, unknown>>) => Result.Result<A, void>,
    requireOpen: boolean
  ): Effect.Effect<Stream.Stream<A, BrowserError.BrowserError>, BrowserError.BrowserError, Scope.Scope> =>
    eventScopes.subscribe(
      rootCdp.subscribeRaw(method, { allSessions: true }).pipe(CdpErrors.mapCdpError),
      (stream) =>
        stream.pipe(
          Stream.filterMap((raw) => {
            const session = raw.sessionId === cdp.sessionId
              ? cdp
              : raw.sessionId !== undefined
              ? oopifSessionsById.get(raw.sessionId)
              : undefined
            if (session === undefined || raw.params == null) {
              return Result.failVoid
            }
            return decode(session, raw.params)
          }),
          Stream.mapError(CdpErrors.fromCdpError)
        ),
      requireOpen
    )

  const decodeConsoleParams = (
    _session: CdpClient.CdpSession,
    params: Readonly<Record<string, unknown>>
  ): Result.Result<Page.ConsoleMessage, void> => {
    const ev = params as unknown as Runtime.ConsoleAPICalledEvent
    return Array.isArray(ev.args) && ev.args.every((arg) => arg != null)
      ? Result.succeed(mapConsoleEvent(ev))
      : Result.failVoid
  }

  const decodeExceptionParams = (
    _session: CdpClient.CdpSession,
    params: Readonly<Record<string, unknown>>
  ): Result.Result<Page.PageErrorEvent, void> => {
    const ev = params as unknown as Runtime.ExceptionThrownEvent
    return ev.exceptionDetails != null ? Result.succeed(mapExceptionEvent(ev)) : Result.failVoid
  }

  const decodeRequestParams = (
    _session: CdpClient.CdpSession,
    params: Readonly<Record<string, unknown>>
  ): Result.Result<Page.NetworkRequest, void> => {
    const ev = params as unknown as Network.RequestWillBeSentEvent
    return ev.request != null && typeof ev.requestId === "string"
      ? Result.succeed(mapRequestEvent(ev))
      : Result.failVoid
  }

  const eventStreams = {
    console: Stream.unwrap(subscribeCdpEvent(Runtime.consoleAPICalled.method, decodeConsoleParams, false)),
    pageError: Stream.unwrap(subscribeCdpEvent(Runtime.exceptionThrown.method, decodeExceptionParams, false)),
    request: Stream.unwrap(subscribeCdpEvent(Network.requestWillBeSent.method, decodeRequestParams, false)),
    response: responses.events,
    popup: popups.events,
    download: downloads.events,
    fileChooser: fileChoosers.events
  }

  const events: InternalDrivers.PageDriver["events"] = (kind) => eventStreams[kind] as any

  const eventSubscriptions = {
    console: subscribeCdpEvent(Runtime.consoleAPICalled.method, decodeConsoleParams, true),
    pageError: subscribeCdpEvent(Runtime.exceptionThrown.method, decodeExceptionParams, true),
    request: subscribeCdpEvent(Network.requestWillBeSent.method, decodeRequestParams, true),
    response: responses.subscribe,
    popup: popups.subscribe,
    download: downloads.subscribe,
    fileChooser: fileChoosers.subscribe
  }

  const subscribe: InternalDrivers.PageDriver["subscribe"] = (kind) => eventSubscriptions[kind] as any

  const ownsFrame = (frameId: CdpPage.FrameId): boolean =>
    frameId === mainFrameId ||
    frameId === targetId ||
    frameParents.has(frameId) ||
    frameUrls.has(frameId) ||
    oopifSessions.has(frameId) ||
    recentlyDetachedFrames.has(frameId)

  const refreshFrameTree: Effect.Effect<void> = Effect.suspend(() => {
    if (isPageClosed()) return Effect.void
    const tasks: Array<Effect.Effect<void>> = [
      cdp.send(CdpPage.getFrameTree).pipe(
        Effect.tap((res) =>
          Effect.sync(() => {
            recordFrameTree(res.frameTree)
          })
        ),
        Effect.ignore
      )
    ]
    for (const [oopifFrameId, session] of oopifSessions) {
      tasks.push(
        session.send(CdpPage.getFrameTree).pipe(
          Effect.tap((res) =>
            Effect.sync(() => {
              recordFrameTree(res.frameTree, frameParents.get(oopifFrameId))
            })
          ),
          Effect.ignore
        )
      )
    }
    return Effect.all(tasks, { concurrency: "unbounded", discard: true })
  })

  const frames: Effect.Effect<ReadonlyArray<Frame.Frame>, BrowserError.BrowserError> = ensureOpen.pipe(
    Effect.andThen(attachPendingOopifs(() => Array.from(frameParents.keys()))),
    Effect.andThen(Effect.sync(() => InternalDrivers.collectFrameTree(mainFrameId, frameParents, getOrCreateFrame)))
  )

  const close: Effect.Effect<void, BrowserError.BrowserError> = Effect.gen(function*() {
    yield* interceptManager.close
    yield* closeOopifScopes
    yield* closeTargetBestEffort
  })

  const pageDriver: InternalDrivers.PageDriver = {
    id: mainFrameId,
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
    bringToFront: ensureOpen.pipe(Effect.andThen(cdp.send(CdpPage.bringToFront).pipe(CdpErrors.mapCdpError))),
    close
  }

  page = InternalProtos.makePageHandle(pageDriver)

  return {
    id: mainFrameId,
    page,
    isClosed: isPageClosed,
    syncInterceptors: interceptManager.syncExternal,
    syncInitScripts: initScriptManager.syncExternal,
    deleteCookie: (params) =>
      ensureOpen.pipe(Effect.andThen(cdp.send(Network.deleteCookies, params).pipe(CdpErrors.mapCdpError))),
    ownsFrame,
    refreshFrameTree,
    mainFrameUrl: () => frameUrls.get(mainFrameId) ?? "",
    hasDownloadSubscribers: downloads.hasSubscribers,
    notifyPopup: popups.publish,
    notifyDownload: downloads.publish,
    endChannels,
    markDestroyed
  }
})
