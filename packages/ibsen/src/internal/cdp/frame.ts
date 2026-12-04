import * as DOM from "@ibsen/cdp-protocol/DOM"
import * as Network from "@ibsen/cdp-protocol/Network"
import * as CdpPage from "@ibsen/cdp-protocol/Page"
import type * as Runtime from "@ibsen/cdp-protocol/Runtime"
import type * as CdpClient from "@ibsen/cdp/CdpClient"
import * as Deferred from "effect/Deferred"
import type * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Option from "effect/Option"
import type * as Schema from "effect/Schema"
import type * as Scope from "effect/Scope"
import * as Stream from "effect/Stream"
import * as BrowserError from "../../BrowserError.ts"
import type * as Frame from "../../Frame.ts"
import type * as Locator from "../../Locator.ts"
import type * as InternalDrivers from "../drivers.ts"
import * as InternalEncoding from "../encoding.ts"
import * as InternalErrors from "../errors.ts"
import * as InternalFiles from "../files.ts"
import * as InternalJs from "../js.ts"
import * as InternalLocator from "../locator.ts"
import * as InternalProtos from "../protos.ts"
import * as CdpErrors from "./errors.ts"
import * as CdpInput from "./input.ts"
import * as CdpRuntime from "./runtime.ts"

/** @internal */
export const responseFromCdp = (response: Network.Response): Frame.NavigationResponse => ({
  url: response.url,
  status: response.status,
  statusText: response.statusText,
  ok: response.status >= 200 && response.status < 300,
  headers: InternalEncoding.headersFromRecord(response.headers),
  fromCache: response.fromDiskCache === true || response.fromServiceWorker === true
})

const matchesLifecycle = (waitUntil: Exclude<Frame.WaitUntil, "commit">, eventName: string): boolean => {
  switch (waitUntil) {
    case "domcontentloaded":
      return eventName === "DOMContentLoaded" || eventName === "load"
    case "load":
      return eventName === "load"
    case "networkidle":
      return eventName === "networkIdle"
  }
}

/** @internal */
export interface FrameState {
  readonly id: CdpPage.FrameId
  readonly cdp: CdpClient.CdpSession
  readonly inputCdp?: CdpClient.CdpSession | undefined
  readonly isDedicatedSession?: boolean | undefined
  readonly ensureOpen: Effect.Effect<void, BrowserError.BrowserError>
  readonly useLegacyLoadEvents: boolean
  readonly parentFrame: Option.Option<Frame.Frame>
  readonly getMainFrame: () => Frame.Frame
  readonly getExecutionContextId: () => Runtime.ExecutionContextId | undefined
  readonly onStaleExecutionContext?: ((id: Runtime.ExecutionContextId) => void) | undefined
  readonly getChildFrames: () => Effect.Effect<ReadonlyArray<Frame.Frame>, BrowserError.BrowserError>
  readonly resolveFrameById: (
    frameId: CdpPage.FrameId,
    parent: Frame.Frame
  ) => Effect.Effect<Frame.Frame, BrowserError.BrowserError>
  readonly getFrameViewportOffset?: InternalLocator.LocatorDriver["getFrameViewportOffset"]
  readonly getUrl: () => string
  readonly getUrlForLoader?: ((loaderId: string) => string | undefined) | undefined
  readonly getName: () => string
  readonly keyboard: InternalDrivers.KeyboardDriver
  readonly captureScreenshot: InternalLocator.LocatorDriver["captureScreenshot"]
  readonly baseUrl?: string | undefined
  readonly onDocumentLoaded?: ((url: string) => Effect.Effect<void>) | undefined
  readonly defaultTimeout?: Duration.Duration | undefined
}

/** @internal */
export const prepareFrameLifecycleWait = Effect.fnUntraced(function*(options: {
  readonly cdp: CdpClient.CdpSession
  readonly frameId: CdpPage.FrameId
  readonly waitUntil: Frame.WaitUntil
  readonly useLegacyLoadEvents?: boolean | undefined
  readonly completeOnSameDocument?: boolean | undefined
  readonly ensureOpen?: Effect.Effect<void, BrowserError.BrowserError> | undefined
}): Effect.fn.Return<Effect.Effect<void, BrowserError.BrowserError>, BrowserError.BrowserError, Scope.Scope> {
  const waitUntil = options.waitUntil
  if (waitUntil === "commit") return Effect.void
  const completeOnSameDocument = options.completeOnSameDocument === true

  const useLegacy = options.useLegacyLoadEvents === true
  const lifecycleStream = yield* options.cdp.subscribe(CdpPage.lifecycleEvent).pipe(CdpErrors.mapCdpError)
  const sameDocStream = completeOnSameDocument
    ? yield* options.cdp.subscribe(CdpPage.navigatedWithinDocument).pipe(CdpErrors.mapCdpError)
    : undefined
  const domStream = useLegacy && waitUntil === "domcontentloaded"
    ? yield* options.cdp.subscribe(CdpPage.domContentEventFired).pipe(CdpErrors.mapCdpError)
    : undefined
  const loadStream = useLegacy && (waitUntil === "load" || waitUntil === "domcontentloaded")
    ? yield* options.cdp.subscribe(CdpPage.loadEventFired).pipe(CdpErrors.mapCdpError)
    : undefined

  const done = yield* Deferred.make<void, BrowserError.BrowserError>()
  const onStreamEnd = InternalErrors.failDeferredClosed(done, options.ensureOpen)

  yield* Stream.runForEach(lifecycleStream, (ev) => {
    if (ev.frameId !== options.frameId) return Effect.void
    if (matchesLifecycle(waitUntil, ev.name)) {
      return Deferred.succeed(done, undefined).pipe(Effect.asVoid)
    }
    return Effect.void
  }).pipe(
    Effect.andThen(onStreamEnd),
    Effect.catch((e) => Deferred.fail(done, CdpErrors.fromCdpError(e))),
    Effect.forkScoped({ startImmediately: true })
  )

  if (sameDocStream !== undefined) {
    yield* Stream.runForEach(
      sameDocStream,
      (ev) => ev.frameId === options.frameId ? Deferred.succeed(done, undefined).pipe(Effect.asVoid) : Effect.void
    ).pipe(
      Effect.catch((e) => Deferred.fail(done, CdpErrors.fromCdpError(e))),
      Effect.forkScoped({ startImmediately: true })
    )
  }

  if (domStream !== undefined) {
    yield* Stream.runForEach(domStream, () => Deferred.succeed(done, undefined).pipe(Effect.asVoid)).pipe(
      Effect.catch((e) => Deferred.fail(done, CdpErrors.fromCdpError(e))),
      Effect.forkScoped({ startImmediately: true })
    )
  }

  if (loadStream !== undefined) {
    yield* Stream.runForEach(loadStream, () => Deferred.succeed(done, undefined).pipe(Effect.asVoid)).pipe(
      Effect.catch((e) => Deferred.fail(done, CdpErrors.fromCdpError(e))),
      Effect.forkScoped({ startImmediately: true })
    )
  }

  return Deferred.await(done)
})

interface CdpElementHandle extends InternalLocator.ElementHandle {
  readonly objectId: Runtime.RemoteObjectId
}

const makeCdpElementHandle = (
  cdp: CdpClient.CdpSession,
  objectId: Runtime.RemoteObjectId
): CdpElementHandle => ({
  objectId,
  evaluate: (fn, args) =>
    CdpRuntime.callFunction({
      cdp,
      functionDeclaration: InternalJs.wrapFunctionDeclaration(fn, "this, ...args"),
      args: CdpRuntime.serializeCallArguments(args),
      objectId,
      returnByValue: true,
      awaitPromise: true
    }).pipe(Effect.map((remote) => CdpRuntime.decodeRemoteObject(remote) as any)),
  setInputFiles: (files) =>
    files.length === 0
      ? CdpRuntime.callFunction({
        cdp,
        objectId,
        functionDeclaration: InternalFiles.INJECT_FILE_PAYLOADS_DECLARATION,
        args: CdpRuntime.serializeCallArguments([[]]),
        returnByValue: true,
        awaitPromise: false
      }).pipe(
        Effect.flatMap((remote) =>
          InternalFiles.interpretInjectResult(
            CdpRuntime.decodeRemoteObject(remote),
            "<element>",
            "setInputFiles"
          )
        )
      )
      : cdp.send(DOM.setFileInputFiles, {
        files,
        objectId
      }).pipe(CdpErrors.mapCdpError, Effect.asVoid),
  release: CdpRuntime.releaseObject(cdp, objectId)
})

/** @internal */
export const makeFrame = (state: FrameState): Frame.Frame => {
  const isSharedChildFrame = Option.isSome(state.parentFrame) && state.isDedicatedSession !== true
  const allowGlobalFallback = !isSharedChildFrame

  const evaluate = <Args extends ReadonlyArray<unknown>, R>(
    fn: (...args: Args) => R | Promise<R>,
    ...args: Args
  ): Effect.Effect<Awaited<R>, BrowserError.BrowserError> =>
    state.ensureOpen.pipe(
      Effect.andThen(
        CdpRuntime.evaluateFunction({
          cdp: state.cdp,
          getExecutionContextId: state.getExecutionContextId,
          onStaleExecutionContext: state.onStaleExecutionContext,
          allowGlobalFallback,
          fn,
          args
        })
      )
    )

  const evaluateSchema = <S extends Schema.Constraint, Args extends ReadonlyArray<unknown>>(
    schema: S,
    fn: (...args: Args) => unknown,
    ...args: Args
  ): Effect.Effect<S["Type"], BrowserError.BrowserError | Schema.SchemaError, S["DecodingServices"]> =>
    Effect.flatMap(evaluate(fn, ...args), InternalJs.decodeWithJsonSchema(schema))

  const url: Effect.Effect<string, BrowserError.BrowserError> = state.ensureOpen.pipe(
    Effect.andThen(
      Effect.suspend(() => {
        const cached = state.getUrl()
        if (cached.length > 0) return Effect.succeed(cached)
        return evaluate(() => window.location.href).pipe(
          Effect.catch((error) =>
            error.reason._tag === "ClosedError" ||
              error.reason._tag === "TransportError" ||
              error.reason._tag === "TimeoutError"
              ? Effect.fail(error)
              : Effect.succeed(cached)
          )
        )
      })
    )
  )

  const name: Effect.Effect<string, BrowserError.BrowserError> = state.ensureOpen.pipe(
    Effect.andThen(Effect.sync(() => state.getName()))
  )

  const title: Effect.Effect<string, BrowserError.BrowserError> = evaluate(() => document.title)

  const content: Effect.Effect<string, BrowserError.BrowserError> = evaluate(InternalJs.serializeDocumentContent)

  const goto = (
    targetUrl: string,
    options?: {
      readonly waitUntil?: Frame.WaitUntil | undefined
      readonly referer?: string | undefined
    }
  ): Effect.Effect<Option.Option<Frame.NavigationResponse>, BrowserError.BrowserError> => {
    const resolvedUrl = InternalEncoding.resolveUrl(targetUrl, state.baseUrl)
    return Effect.scoped(
      Effect.gen(function*() {
        yield* state.ensureOpen
        const waitUntil = options?.waitUntil ?? "load"
        const responseStream = yield* state.cdp.subscribe(Network.responseReceived).pipe(CdpErrors.mapCdpError)
        const lifecycleStream = yield* state.cdp.subscribe(CdpPage.lifecycleEvent).pipe(CdpErrors.mapCdpError)
        const domStream = state.useLegacyLoadEvents && waitUntil === "domcontentloaded"
          ? yield* state.cdp.subscribe(CdpPage.domContentEventFired).pipe(CdpErrors.mapCdpError)
          : undefined
        const loadStream = state.useLegacyLoadEvents && (waitUntil === "load" || waitUntil === "domcontentloaded")
          ? yield* state.cdp.subscribe(CdpPage.loadEventFired).pipe(CdpErrors.mapCdpError)
          : undefined

        let latestResponse: Frame.NavigationResponse | undefined = undefined
        let expectedLoaderId: string | undefined = undefined
        let navigationSent = false
        let navigated = false
        let bufferedLegacyFired = false
        const bufferedResponses: Array<{ readonly loaderId: string; readonly response: Frame.NavigationResponse }> = []
        const bufferedLifecycles: Array<{ readonly loaderId: string; readonly name: string }> = []
        const lifecycleDone = yield* Deferred.make<void, BrowserError.BrowserError>()
        const onLifecycleStreamEnd = InternalErrors.failDeferredClosed(lifecycleDone, state.ensureOpen)

        yield* Stream.runForEach(responseStream, (ev) =>
          Effect.sync(() => {
            if (ev.type !== "Document") return
            if (ev.frameId !== undefined && ev.frameId !== state.id) return
            const mapped = responseFromCdp(ev.response)
            if (expectedLoaderId === undefined) {
              bufferedResponses.push({ loaderId: ev.loaderId, response: mapped })
              return
            }
            if (ev.loaderId === expectedLoaderId) {
              latestResponse = mapped
            }
          })).pipe(Effect.ignore, Effect.forkScoped({ startImmediately: true }))

        if (waitUntil !== "commit") {
          yield* Stream.runForEach(lifecycleStream, (ev) => {
            if (ev.frameId !== state.id) return Effect.void
            if (expectedLoaderId === undefined) {
              bufferedLifecycles.push({ loaderId: ev.loaderId, name: ev.name })
              return Effect.void
            }
            if (ev.loaderId !== expectedLoaderId) return Effect.void
            if (matchesLifecycle(waitUntil, ev.name)) {
              return Deferred.succeed(lifecycleDone, undefined).pipe(Effect.asVoid)
            }
            return Effect.void
          }).pipe(
            Effect.andThen(onLifecycleStreamEnd),
            Effect.catch((e) => Deferred.fail(lifecycleDone, CdpErrors.fromCdpError(e))),
            Effect.forkScoped({ startImmediately: true })
          )

          const onLegacyFired = (): Effect.Effect<void> => {
            if (!navigationSent) return Effect.void
            if (navigated) return Deferred.succeed(lifecycleDone, undefined).pipe(Effect.asVoid)
            bufferedLegacyFired = true
            return Effect.void
          }

          if (domStream !== undefined) {
            yield* Stream.runForEach(domStream, onLegacyFired).pipe(
              Effect.catch((e) => Deferred.fail(lifecycleDone, CdpErrors.fromCdpError(e))),
              Effect.forkScoped({ startImmediately: true })
            )
          }
          if (loadStream !== undefined) {
            yield* Stream.runForEach(loadStream, onLegacyFired).pipe(
              Effect.catch((e) => Deferred.fail(lifecycleDone, CdpErrors.fromCdpError(e))),
              Effect.forkScoped({ startImmediately: true })
            )
          }
        }

        if (Option.isNone(state.parentFrame)) {
          yield* Effect.addFinalizer((exit) =>
            Exit.hasInterrupts(exit) ? state.cdp.send(CdpPage.stopLoading).pipe(Effect.ignore) : Effect.void
          )
        }

        navigationSent = true
        const navResult = yield* state.cdp.send(CdpPage.navigate, {
          url: resolvedUrl,
          frameId: state.id,
          referrer: options?.referer
        }).pipe(CdpErrors.mapCdpError)

        if (navResult.errorText !== undefined && navResult.errorText.length > 0) {
          return yield* InternalErrors.fromReason(
            new BrowserError.NavigationError({
              url: resolvedUrl,
              errorText: navResult.errorText
            })
          )
        }

        expectedLoaderId = navResult.loaderId
        navigated = true

        if (expectedLoaderId !== undefined) {
          for (const entry of bufferedResponses) {
            if (entry.loaderId === expectedLoaderId) {
              latestResponse = entry.response
            }
          }
          if (
            waitUntil !== "commit" &&
            (bufferedLegacyFired ||
              bufferedLifecycles.some((ev) => ev.loaderId === expectedLoaderId && matchesLifecycle(waitUntil, ev.name)))
          ) {
            yield* Deferred.succeed(lifecycleDone, undefined)
          }
        }

        if (waitUntil !== "commit" && navResult.loaderId !== undefined) {
          yield* Deferred.await(lifecycleDone)
          if (state.onDocumentLoaded !== undefined) {
            const finalUrl = latestResponse?.url ?? state.getUrlForLoader?.(navResult.loaderId) ?? resolvedUrl
            yield* state.onDocumentLoaded(finalUrl)
          }
        }

        // Allow forked responseStream fiber to drain any Network.responseReceived frame queued alongside commit/load.
        yield* Effect.yieldNow

        return Option.fromNullishOr(latestResponse)
      })
    ).pipe(InternalErrors.withDefaultTimeout("goto", resolvedUrl, state.defaultTimeout))
  }

  const setContent = (
    html: string,
    options?: { readonly waitUntil?: Frame.WaitUntil | undefined }
  ): Effect.Effect<void, BrowserError.BrowserError> =>
    Effect.scoped(
      Effect.gen(function*() {
        yield* state.ensureOpen
        const waitUntil = options?.waitUntil ?? "load"
        const awaitLifecycle = yield* prepareFrameLifecycleWait({
          cdp: state.cdp,
          frameId: state.id,
          waitUntil,
          useLegacyLoadEvents: state.useLegacyLoadEvents,
          ensureOpen: state.ensureOpen
        })
        yield* state.cdp.send(CdpPage.setDocumentContent, {
          frameId: state.id,
          html
        }).pipe(CdpErrors.mapCdpError)
        yield* awaitLifecycle
      })
    ).pipe(InternalErrors.withDefaultTimeout("setContent", undefined, state.defaultTimeout))

  const probeReadyState: Effect.Effect<string, BrowserError.BrowserError> = Effect.suspend(() => {
    if (isSharedChildFrame) {
      const execContextId = state.getExecutionContextId()
      // Child frame has no execution context yet; do not fall back to main frame's globalThis.
      if (execContextId === undefined) return Effect.succeed("loading")
      return CdpRuntime.callFunction({
        cdp: state.cdp,
        functionDeclaration: "function() { return document.readyState; }",
        executionContextId: execContextId,
        onStaleExecutionContext: state.onStaleExecutionContext,
        allowGlobalFallback: false,
        returnByValue: true,
        awaitPromise: false
      }).pipe(Effect.map((remote) => String(CdpRuntime.decodeRemoteObject(remote) ?? "loading")))
    }
    return evaluate(() => document.readyState)
  }).pipe(
    Effect.catch((error) =>
      error.reason._tag === "ClosedError" || error.reason._tag === "TransportError"
        ? Effect.fail(error)
        : Effect.succeed("loading")
    )
  )

  const waitForLoadState = (waitUntil: Frame.WaitUntil = "load"): Effect.Effect<void, BrowserError.BrowserError> =>
    Effect.scoped(
      Effect.gen(function*() {
        yield* state.ensureOpen
        if (waitUntil === "commit") return
        const awaitLifecycle = yield* prepareFrameLifecycleWait({
          cdp: state.cdp,
          frameId: state.id,
          waitUntil,
          useLegacyLoadEvents: state.useLegacyLoadEvents,
          ensureOpen: state.ensureOpen
        })
        if (waitUntil !== "networkidle") {
          const readyState = yield* probeReadyState
          if (
            readyState === "complete" ||
            (waitUntil === "domcontentloaded" && readyState === "interactive")
          ) {
            return
          }
        }
        yield* awaitLifecycle
      })
    ).pipe(InternalErrors.withDefaultTimeout("waitForLoadState", undefined, state.defaultTimeout))

  const waitForUrl = InternalJs.makeWaitForUrl({
    url,
    waitForLoadState,
    baseUrl: state.baseUrl,
    defaultTimeout: state.defaultTimeout
  })

  const locatorDriver: InternalLocator.LocatorDriver<CdpElementHandle> = {
    ensureOpen: state.ensureOpen,
    defaultTimeout: state.defaultTimeout,
    isTransientError: InternalErrors.isTransientEvaluationError,
    getContextKey: state.getExecutionContextId,
    callFunction: <R>(functionDeclaration: string, args: ReadonlyArray<unknown>) =>
      CdpRuntime.callFunction({
        cdp: state.cdp,
        functionDeclaration,
        args: CdpRuntime.serializeCallArguments(args),
        executionContextId: state.getExecutionContextId(),
        onStaleExecutionContext: state.onStaleExecutionContext,
        allowGlobalFallback,
        returnByValue: true,
        awaitPromise: true
      }).pipe(Effect.map((res) => CdpRuntime.decodeRemoteObject(res) as R)),
    resolveElementHandle: (functionDeclaration, args) =>
      CdpRuntime.callFunction({
        cdp: state.cdp,
        functionDeclaration,
        args: CdpRuntime.serializeCallArguments(args),
        executionContextId: state.getExecutionContextId(),
        onStaleExecutionContext: state.onStaleExecutionContext,
        allowGlobalFallback,
        returnByValue: false,
        awaitPromise: false
      }).pipe(
        Effect.map((obj) => obj.objectId !== undefined ? makeCdpElementHandle(state.cdp, obj.objectId) : undefined)
      ),
    dispatchClick: CdpInput.dispatchClickAt(state.inputCdp ?? state.cdp),
    dispatchHover: CdpInput.dispatchHoverAt(state.inputCdp ?? state.cdp),
    getFrameViewportOffset: state.getFrameViewportOffset,
    keyboard: state.keyboard,
    captureScreenshot: state.captureScreenshot
  }

  const waitForFunction = InternalJs.makeWaitForFunction({
    ensureOpen: state.ensureOpen,
    callFunction: locatorDriver.callFunction,
    isTransientError: InternalErrors.isTransientEvaluationError,
    defaultTimeout: state.defaultTimeout
  })

  const { withStrictHandle, ...locatorOps } = InternalLocator.makeFrameLocatorOps(locatorDriver)

  let frame!: Frame.Frame

  const resolveChildFrame = (
    iframeLocator: Locator.Locator
  ): Effect.Effect<Frame.Frame, BrowserError.BrowserError> => {
    const label = InternalLocator.getDescription(iframeLocator)
    return state.ensureOpen.pipe(
      Effect.andThen(
        InternalJs.pollOption(
          withStrictHandle(
            iframeLocator,
            "resolveChildFrame",
            (handle) =>
              state.cdp.send(DOM.describeNode, { objectId: handle.objectId, depth: 0 }).pipe(
                CdpErrors.mapCdpError,
                Effect.flatMap(({ node }) => {
                  const frameId = node.frameId ?? node.contentDocument?.frameId
                  if (frameId !== undefined) {
                    return Effect.succeed(Option.some(frameId))
                  }
                  const tagName = (node.localName || node.nodeName || "").toLowerCase()
                  if (tagName !== "iframe" && tagName !== "frame") {
                    const detail = `element <${tagName || "unknown"}> is not an <iframe> or <frame>`
                    return Effect.fail(
                      InternalErrors.fromReason(
                        new BrowserError.ActionabilityError({
                          selector: iframeLocator.selector,
                          action: "resolveChildFrame",
                          description: label !== undefined ? `[${label}] ${detail}` : detail
                        })
                      )
                    )
                  }
                  return Effect.succeed(Option.none<CdpPage.FrameId>())
                }),
                Effect.catch((error) =>
                  InternalErrors.isTransientEvaluationError(error)
                    ? Effect.succeed(Option.none<CdpPage.FrameId>())
                    : Effect.fail(error)
                )
              )
          )
        ).pipe(
          InternalErrors.withDefaultTimeout("resolveChildFrame", iframeLocator.selector, state.defaultTimeout)
        )
      ),
      Effect.flatMap((childFrameId) => state.resolveFrameById(childFrameId, frame))
    )
  }

  const frameDriver: InternalDrivers.FrameDriver = {
    id: state.id,
    parentFrame: state.parentFrame,
    get mainFrame() {
      return state.getMainFrame()
    },
    childFrames: state.ensureOpen.pipe(Effect.andThen(Effect.suspend(state.getChildFrames))),
    resolveChildFrame,
    url,
    name,
    title,
    content,
    goto,
    setContent,
    waitForLoadState,
    waitForUrl,
    evaluate,
    evaluateSchema,
    waitForFunction,
    ...locatorOps,
    cdpSession: state.cdp
  }

  frame = InternalProtos.makeFrameHandle(frameDriver)

  return frame
}
