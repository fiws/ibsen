import * as BrowsingContext from "@ibsen/bidi-protocol/BrowsingContext"
import * as Input from "@ibsen/bidi-protocol/Input"
import * as Network from "@ibsen/bidi-protocol/Network"
import type * as Script from "@ibsen/bidi-protocol/Script"
import type * as BidiClient from "@ibsen/bidi/BidiClient"
import * as Deferred from "effect/Deferred"
import type * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as FiberHandle from "effect/FiberHandle"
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
import * as InternalJs from "../js.ts"
import * as InternalLocator from "../locator.ts"
import * as InternalProtos from "../protos.ts"
import * as BidiErrors from "./errors.ts"
import * as BidiInput from "./input.ts"
import * as BidiIntercept from "./intercept.ts"
import * as BidiRuntime from "./runtime.ts"

const navigationEventError = (
  method: string,
  url: string
): BrowserError.BrowserError =>
  InternalErrors.fromReason(
    new BrowserError.NavigationError({
      url,
      errorText: method === BrowsingContext.navigationAborted.method
        ? "Navigation aborted"
        : "Navigation failed"
    })
  )

/** @internal */
export const responseFromBidi = (response: Network.ResponseData): Frame.NavigationResponse => ({
  url: response.url,
  status: response.status,
  statusText: response.statusText,
  ok: response.status >= 200 && response.status < 300,
  headers: BidiIntercept.headersFromBidi(response.headers),
  fromCache: response.fromCache
})

/** @internal */
export const waitUntilToReadiness = (waitUntil: Frame.WaitUntil): BrowsingContext.ReadinessState => {
  switch (waitUntil) {
    case "commit":
      return "none"
    case "domcontentloaded":
      return "interactive"
    case "load":
    case "networkidle":
      return "complete"
  }
}

/** @internal */
export const prepareNetworkIdleWait = Effect.fnUntraced(function*(options: {
  readonly bidi: BidiClient.BidiClient
  readonly contextId: BrowsingContext.BrowsingContext
  readonly ensureOpen?: Effect.Effect<void, BrowserError.BrowserError> | undefined
  readonly pageClosed?: Deferred.Deferred<void> | undefined
}): Effect.fn.Return<Effect.Effect<void, BrowserError.BrowserError>, BrowserError.BrowserError, Scope.Scope> {
  const { bidi, contextId, ensureOpen, pageClosed } = options
  // Use a single wire-ordered subscription so beforeRequestSent / responseCompleted / fetchError /
  // contextDestroyed are processed strictly in protocol order and cannot overtake each other.
  const rawStream = yield* bidi.subscribeRaw().pipe(BidiErrors.mapBidiError)

  const inFlight = new Set<string>()
  const done = yield* Deferred.make<void, BrowserError.BrowserError>()
  const idleHandle = yield* FiberHandle.make<void, never>()
  let started = false

  const scheduleIdle = FiberHandle.run(
    idleHandle,
    Effect.sleep("500 millis").pipe(
      Effect.andThen(
        Effect.suspend(() =>
          inFlight.size === 0
            ? Deferred.succeed(done, undefined).pipe(Effect.asVoid)
            : Effect.void
        )
      )
    )
  ).pipe(Effect.asVoid)

  if (pageClosed !== undefined) {
    yield* Deferred.await(pageClosed).pipe(
      Effect.andThen(InternalErrors.failDeferredClosed(done, ensureOpen, "page")),
      Effect.forkScoped({ startImmediately: true })
    )
  }

  yield* Stream.runForEach(rawStream, (ev) => {
    try {
      const params = ev.params as Record<string, unknown> | undefined
      if (params === undefined || params === null) return Effect.void
      if (ev.method === BrowsingContext.contextDestroyed.method) {
        if (params.context === contextId) {
          return InternalErrors.failDeferredClosed(done, ensureOpen, "frame")
        }
        return Effect.void
      }
      if (
        ev.method !== Network.beforeRequestSent.method &&
        ev.method !== Network.responseCompleted.method &&
        ev.method !== Network.fetchError.method
      ) {
        return Effect.void
      }
      if (params.context !== contextId) return Effect.void
      const reqObj = params.request as { readonly request?: unknown } | undefined
      const reqId = reqObj?.request
      if (typeof reqId !== "string") return Effect.void

      if (ev.method === Network.beforeRequestSent.method) {
        inFlight.add(reqId)
        return FiberHandle.clear(idleHandle)
      }
      inFlight.delete(reqId)
      return started && inFlight.size === 0 ? scheduleIdle : Effect.void
    } catch (defect) {
      return Effect.logDebug("Ignoring malformed BiDi event in waitForNetworkIdle", { method: ev.method, defect })
    }
  }).pipe(
    Effect.andThen(InternalErrors.failDeferredClosed(done, ensureOpen, "browser")),
    Effect.catch((e) => Deferred.fail(done, BidiErrors.fromBidiError(e))),
    Effect.forkScoped({ startImmediately: true })
  )

  return Effect.suspend(() => {
    started = true
    const startTimer = inFlight.size === 0 ? scheduleIdle : Effect.void
    return startTimer.pipe(Effect.andThen(Deferred.await(done)))
  })
})

/** @internal */
export const waitForNetworkIdle = (options: {
  readonly bidi: BidiClient.BidiClient
  readonly contextId: BrowsingContext.BrowsingContext
  readonly ensureOpen?: Effect.Effect<void, BrowserError.BrowserError> | undefined
  readonly pageClosed?: Deferred.Deferred<void> | undefined
}): Effect.Effect<void, BrowserError.BrowserError> =>
  Effect.scoped(
    Effect.flatMap(prepareNetworkIdleWait(options), (awaitIdle) => awaitIdle)
  )

/** @internal */
export const waitForContextLoadState = (options: {
  readonly bidi: BidiClient.BidiClient
  readonly contextId: BrowsingContext.BrowsingContext
  readonly ensureOpen: Effect.Effect<void, BrowserError.BrowserError>
  readonly evaluateReadyState: Effect.Effect<string, BrowserError.BrowserError>
  readonly waitUntil: Frame.WaitUntil
  readonly pageClosed?: Deferred.Deferred<void> | undefined
}): Effect.Effect<void, BrowserError.BrowserError> =>
  Effect.gen(function*() {
    const { bidi, contextId, ensureOpen, evaluateReadyState, pageClosed, waitUntil } = options
    yield* ensureOpen
    if (waitUntil === "commit") return
    if (waitUntil === "networkidle") {
      yield* waitForNetworkIdle({ bidi, contextId, ensureOpen, pageClosed })
      return
    }
    yield* Effect.scoped(
      Effect.gen(function*() {
        const rawStream = yield* bidi.subscribeRaw().pipe(BidiErrors.mapBidiError)
        const done = yield* Deferred.make<void, BrowserError.BrowserError>()

        if (pageClosed !== undefined) {
          yield* Deferred.await(pageClosed).pipe(
            Effect.andThen(InternalErrors.failDeferredClosed(done, ensureOpen, "page")),
            Effect.forkScoped({ startImmediately: true })
          )
        }

        yield* Stream.runForEach(rawStream, (ev) => {
          try {
            const params = ev.params as Record<string, unknown> | undefined
            if (params === undefined || params === null || params.context !== contextId) return Effect.void
            if (ev.method === BrowsingContext.domContentLoaded.method && waitUntil === "domcontentloaded") {
              return Deferred.succeed(done, undefined).pipe(Effect.asVoid)
            }
            if (ev.method === BrowsingContext.load.method) {
              return Deferred.succeed(done, undefined).pipe(Effect.asVoid)
            }
            if (ev.method === BrowsingContext.contextDestroyed.method) {
              return InternalErrors.failDeferredClosed(done, ensureOpen, "frame")
            }
            if (
              ev.method === BrowsingContext.navigationFailed.method ||
              ev.method === BrowsingContext.navigationAborted.method
            ) {
              const url = typeof params.url === "string" ? params.url : ""
              return Deferred.fail(done, navigationEventError(ev.method, url)).pipe(Effect.asVoid)
            }
            return Effect.void
          } catch (defect) {
            return Effect.logDebug("Ignoring malformed BiDi event in waitForContextLoadState", {
              method: ev.method,
              defect
            })
          }
        }).pipe(
          Effect.andThen(InternalErrors.failDeferredClosed(done, ensureOpen, "browser")),
          Effect.catch((e) => Deferred.fail(done, BidiErrors.fromBidiError(e))),
          Effect.forkScoped({ startImmediately: true })
        )

        const readyState = yield* evaluateReadyState.pipe(
          Effect.catch((error) =>
            error.reason._tag === "ClosedError" || error.reason._tag === "TransportError"
              ? Effect.fail(error)
              : Effect.succeed("loading")
          )
        )
        if (
          readyState === "complete" ||
          (waitUntil === "domcontentloaded" && readyState === "interactive")
        ) {
          return
        }

        yield* Deferred.await(done)
      })
    )
  })

/** @internal */
export const runNavigationWithTracking = Effect.fnUntraced(function*(options: {
  readonly bidi: BidiClient.BidiClient
  readonly contextId: BrowsingContext.BrowsingContext
  readonly ensureOpen: Effect.Effect<void, BrowserError.BrowserError>
  readonly pageClosed?: Deferred.Deferred<void> | undefined
  readonly waitUntil: Frame.WaitUntil
  readonly setUrl?: ((url: string) => void) | undefined
  readonly trigger: Effect.Effect<BrowsingContext.NavigateResult, BrowserError.BrowserError>
}): Effect.fn.Return<
  {
    readonly navResult: BrowsingContext.NavigateResult
    readonly response: Option.Option<Frame.NavigationResponse>
  },
  BrowserError.BrowserError,
  Scope.Scope
> {
  const { bidi, contextId, ensureOpen, pageClosed, setUrl, trigger, waitUntil } = options
  const rawStream = yield* bidi.subscribeRaw().pipe(BidiErrors.mapBidiError)
  const awaitIdle = waitUntil === "networkidle"
    ? yield* prepareNetworkIdleWait({ bidi, contextId, ensureOpen, pageClosed })
    : undefined

  let latestResponse: Frame.NavigationResponse | undefined = undefined
  const bufferedResponses: Array<{
    readonly navigation: BrowsingContext.Navigation | null
    readonly response: Frame.NavigationResponse
  }> = []
  let expectedNavigation: BrowsingContext.Navigation | null | undefined = undefined
  const committedDone = yield* Deferred.make<void, BrowserError.BrowserError>()
  const bufferedCommitted: Array<BrowsingContext.Navigation | null> = []
  const bufferedFailures: Array<{
    readonly navigation: BrowsingContext.Navigation | null
    readonly error: BrowserError.BrowserError
  }> = []
  let contextWasDestroyed = false

  if (waitUntil === "commit" && pageClosed !== undefined) {
    yield* Deferred.await(pageClosed).pipe(
      Effect.andThen(InternalErrors.failDeferredClosed(committedDone, ensureOpen, "page")),
      Effect.forkScoped({ startImmediately: true })
    )
  }

  yield* Stream.runForEach(rawStream, (raw) => {
    try {
      const params = raw.params as Record<string, unknown> | undefined
      if (params === undefined || params === null || params.context !== contextId) return Effect.void
      switch (raw.method) {
        case Network.responseCompleted.method: {
          const ev = params as unknown as Network.ResponseCompletedParameters
          if (ev.navigation === null || ev.response === undefined) return Effect.void
          const mapped = responseFromBidi(ev.response)
          if (expectedNavigation === undefined) {
            bufferedResponses.push({ navigation: ev.navigation, response: mapped })
            return Effect.void
          }
          if (expectedNavigation !== null && ev.navigation === expectedNavigation) {
            latestResponse = mapped
          }
          return Effect.void
        }
        case BrowsingContext.navigationCommitted.method: {
          if (waitUntil !== "commit") return Effect.void
          const ev = params as unknown as BrowsingContext.NavigationInfo
          if (expectedNavigation === undefined) {
            bufferedCommitted.push(ev.navigation)
            return Effect.void
          }
          if (expectedNavigation === null || ev.navigation === expectedNavigation) {
            return Deferred.succeed(committedDone, undefined).pipe(Effect.asVoid)
          }
          return Effect.void
        }
        case BrowsingContext.navigationFailed.method:
        case BrowsingContext.navigationAborted.method: {
          if (waitUntil !== "commit") return Effect.void
          const ev = params as unknown as BrowsingContext.NavigationInfo
          const err = navigationEventError(raw.method, typeof ev.url === "string" ? ev.url : "")
          if (expectedNavigation === undefined) {
            bufferedFailures.push({ navigation: ev.navigation, error: err })
            return Effect.void
          }
          if (expectedNavigation === null || ev.navigation === expectedNavigation) {
            return Deferred.fail(committedDone, err).pipe(Effect.asVoid)
          }
          return Effect.void
        }
        case BrowsingContext.contextDestroyed.method: {
          contextWasDestroyed = true
          if (waitUntil !== "commit") return Effect.void
          return InternalErrors.failDeferredClosed(committedDone, ensureOpen, "frame")
        }
        default:
          return Effect.void
      }
    } catch (defect) {
      return Effect.logDebug("Ignoring malformed BiDi event during navigation", { method: raw.method, defect })
    }
  }).pipe(
    Effect.andThen(
      waitUntil === "commit" ? InternalErrors.failDeferredClosed(committedDone, ensureOpen, "browser") : Effect.void
    ),
    Effect.catch((e) =>
      waitUntil === "commit" ? Deferred.fail(committedDone, BidiErrors.fromBidiError(e)) : Effect.void
    ),
    Effect.forkScoped({ startImmediately: true })
  )

  const navResult = yield* trigger
  expectedNavigation = navResult.navigation
  setUrl?.(navResult.url)

  // Replay pre-reply buffered responses first so any newer queued responses drained
  // during yieldNow overwrite them in chronological order (e.g. redirect chains).
  if (expectedNavigation !== null) {
    for (const entry of bufferedResponses) {
      if (entry.navigation === expectedNavigation) {
        latestResponse = entry.response
      }
    }
  } else if (bufferedResponses.length > 0) {
    latestResponse = bufferedResponses[bufferedResponses.length - 1].response
  }

  // Yield once so the forked stream fiber can drain events that arrived immediately before the reply.
  yield* Effect.yieldNow

  if (waitUntil === "commit" && expectedNavigation !== null) {
    if (bufferedCommitted.includes(expectedNavigation)) {
      yield* Deferred.succeed(committedDone, undefined)
    } else {
      const bufferedFailure = bufferedFailures.find((f) => f.navigation === expectedNavigation)
      if (bufferedFailure !== undefined) {
        yield* Deferred.fail(committedDone, bufferedFailure.error)
      } else if (contextWasDestroyed) {
        yield* InternalErrors.failDeferredClosed(committedDone, ensureOpen, "frame")
      }
    }
    yield* Deferred.await(committedDone)
    yield* Effect.yieldNow
  }

  if (awaitIdle !== undefined) {
    yield* awaitIdle
  }

  return {
    navResult,
    response: Option.fromNullishOr(latestResponse)
  }
})

const extractIframeWindow = (el: Element): unknown => {
  const tag = (el.tagName || "").toLowerCase()
  if (tag !== "iframe" && tag !== "frame") {
    return { __notFrame: true, tag }
  }
  return (el as HTMLIFrameElement).contentWindow
}

interface BidiElementHandle extends InternalLocator.ElementHandle {
  readonly callFunctionRaw: <Args extends ReadonlyArray<unknown>>(
    fn: (element: Element, ...args: Args) => unknown,
    args: Args
  ) => Effect.Effect<Script.RemoteValue, BrowserError.BrowserError>
}

const makeBidiElementHandle = (
  bidi: BidiClient.BidiClient,
  contextId: BrowsingContext.BrowsingContext,
  remote: Script.RemoteValue
): BidiElementHandle | undefined => {
  const sharedId = remote.type === "node" ? remote.sharedId : undefined
  const handle = "handle" in remote ? remote.handle : undefined
  if (sharedId === undefined && handle === undefined) return undefined

  const thisArg: Script.LocalValue = handle !== undefined
    ? { handle }
    : { sharedId: sharedId! }

  const callFunctionRaw = <Args extends ReadonlyArray<unknown>>(
    fn: (element: Element, ...args: Args) => unknown,
    args: Args
  ): Effect.Effect<Script.RemoteValue, BrowserError.BrowserError> =>
    BidiRuntime.serializeCallArgumentsEffect(args).pipe(
      Effect.flatMap((serializedArgs) =>
        BidiRuntime.callFunction({
          bidi,
          context: contextId,
          functionDeclaration: InternalJs.wrapFunctionDeclaration(fn, "this, ...args"),
          args: serializedArgs,
          thisArg,
          awaitPromise: true,
          serializationOptions: { maxObjectDepth: 64 }
        })
      )
    )

  return {
    callFunctionRaw,
    evaluate: (fn, args) =>
      callFunctionRaw(fn, args).pipe(
        Effect.map((res) => BidiRuntime.decodeRemoteValue(res) as any)
      ),
    setInputFiles: (files) => {
      if (sharedId === undefined) {
        return Effect.fail(
          InternalErrors.fromReason(
            new BrowserError.ActionabilityError({
              selector: "",
              action: "setInputFiles",
              description: "Resolved element does not have a BiDi sharedId"
            })
          )
        )
      }
      return bidi.send(Input.setFiles, {
        context: contextId,
        element: { sharedId },
        files
      }).pipe(BidiErrors.mapBidiError)
    },
    release: handle !== undefined ? BidiRuntime.disownHandles(bidi, contextId, [handle]) : Effect.void
  }
}

/** @internal */
export interface FrameState {
  readonly id: BrowsingContext.BrowsingContext
  readonly bidi: BidiClient.BidiClient
  readonly ensureOpen: Effect.Effect<void, BrowserError.BrowserError>
  readonly pageClosed?: Deferred.Deferred<void> | undefined
  readonly parentFrame: Option.Option<Frame.Frame>
  readonly getMainFrame: () => Frame.Frame
  readonly getChildFrames: () => Effect.Effect<ReadonlyArray<Frame.Frame>, BrowserError.BrowserError>
  readonly resolveFrameById: (
    childId: BrowsingContext.BrowsingContext,
    parentFrame: Frame.Frame
  ) => Effect.Effect<Frame.Frame, BrowserError.BrowserError>
  readonly getFrameViewportOffset?: InternalLocator.LocatorDriver["getFrameViewportOffset"]
  readonly getUrl: () => string
  readonly setUrl?: ((url: string) => void) | undefined
  readonly keyboard: InternalDrivers.KeyboardDriver
  readonly captureScreenshot: InternalLocator.LocatorDriver["captureScreenshot"]
  readonly baseUrl?: string | undefined
  readonly onDocumentLoaded?: ((url: string) => Effect.Effect<void>) | undefined
  readonly defaultTimeout?: Duration.Duration | undefined
}

/** @internal */
export const makeFrame = (state: FrameState): Frame.Frame => {
  const evaluate = <Args extends ReadonlyArray<unknown>, R>(
    fn: (...args: Args) => R | Promise<R>,
    ...args: Args
  ): Effect.Effect<Awaited<R>, BrowserError.BrowserError> =>
    state.ensureOpen.pipe(
      Effect.andThen(
        BidiRuntime.evaluateFunction({
          bidi: state.bidi,
          context: state.id,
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
    Effect.andThen(
      evaluate(() => window.name).pipe(
        Effect.catch((error) =>
          error.reason._tag === "ClosedError" ||
            error.reason._tag === "TransportError" ||
            error.reason._tag === "TimeoutError"
            ? Effect.fail(error)
            : Effect.succeed("")
        )
      )
    )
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
        if (options?.referer !== undefined) {
          return yield* InternalErrors.fromReason(
            new BrowserError.UnsupportedError({
              feature: "goto.referer",
              description: "WebDriver BiDi browsingContext.navigate does not support per-navigation referer overrides"
            })
          )
        }
        const waitUntil = options?.waitUntil ?? "load"
        const { navResult, response } = yield* runNavigationWithTracking({
          bidi: state.bidi,
          contextId: state.id,
          ensureOpen: state.ensureOpen,
          pageClosed: state.pageClosed,
          waitUntil,
          setUrl: state.setUrl,
          trigger: state.bidi.send(BrowsingContext.navigate, {
            context: state.id,
            url: resolvedUrl,
            wait: waitUntilToReadiness(waitUntil)
          }).pipe(
            BidiErrors.mapBidiError,
            Effect.mapError((error) => {
              if (
                error.reason._tag === "ProtocolError" &&
                error.reason.code === "unknown error"
              ) {
                return InternalErrors.fromReason(
                  new BrowserError.NavigationError({
                    url: resolvedUrl,
                    errorText: error.reason.description ?? error.message,
                    cause: error
                  })
                )
              }
              return error
            })
          )
        })

        if (waitUntil !== "commit" && state.onDocumentLoaded !== undefined) {
          yield* state.onDocumentLoaded(navResult.url || resolvedUrl)
        }

        return response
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
        const awaitIdle = waitUntil === "networkidle"
          ? yield* prepareNetworkIdleWait({
            bidi: state.bidi,
            contextId: state.id,
            ensureOpen: state.ensureOpen,
            pageClosed: state.pageClosed
          })
          : undefined
        if (waitUntil === "commit") {
          yield* BidiRuntime.callFunction({
            bidi: state.bidi,
            context: state.id,
            functionDeclaration: `function(html) { document.open(); document.write(html); document.close(); }`,
            args: [{ type: "string", value: html }],
            awaitPromise: true
          })
        } else {
          const targetEvent = waitUntil === "domcontentloaded" ? "DOMContentLoaded" : "load"
          yield* BidiRuntime.callFunction({
            bidi: state.bidi,
            context: state.id,
            functionDeclaration: `function(html, targetEvent) {
              return new Promise(function(resolve) {
                var done = false;
                var finish = function() {
                  if (done) return;
                  done = true;
                  document.removeEventListener("DOMContentLoaded", finish);
                  window.removeEventListener("load", finish);
                  resolve();
                };
                document.open();
                if (targetEvent === "DOMContentLoaded") {
                  document.addEventListener("DOMContentLoaded", finish, { once: true });
                }
                window.addEventListener("load", finish, { once: true });
                document.write(html);
                document.close();
                if (
                  document.readyState === "complete" ||
                  (targetEvent === "DOMContentLoaded" && document.readyState === "interactive")
                ) {
                  finish();
                }
              });
            }`,
            args: [
              { type: "string", value: html },
              { type: "string", value: targetEvent }
            ],
            awaitPromise: true
          })
        }
        if (awaitIdle !== undefined) {
          yield* awaitIdle
        }
      })
    ).pipe(InternalErrors.withDefaultTimeout("setContent", undefined, state.defaultTimeout))

  const waitForLoadState = (waitUntil: Frame.WaitUntil = "load"): Effect.Effect<void, BrowserError.BrowserError> =>
    waitForContextLoadState({
      bidi: state.bidi,
      contextId: state.id,
      ensureOpen: state.ensureOpen,
      evaluateReadyState: evaluate(() => document.readyState),
      waitUntil,
      pageClosed: state.pageClosed
    }).pipe(InternalErrors.withDefaultTimeout("waitForLoadState", undefined, state.defaultTimeout))

  const waitForUrl = InternalJs.makeWaitForUrl({
    url,
    waitForLoadState,
    baseUrl: state.baseUrl,
    defaultTimeout: state.defaultTimeout
  })

  const locatorDriver: InternalLocator.LocatorDriver<BidiElementHandle> = {
    ensureOpen: state.ensureOpen,
    defaultTimeout: state.defaultTimeout,
    isTransientError: InternalErrors.isTransientEvaluationError,
    callFunction: <R>(functionDeclaration: string, args: ReadonlyArray<unknown>) =>
      BidiRuntime.serializeCallArgumentsEffect(args).pipe(
        Effect.flatMap((serializedArgs) =>
          BidiRuntime.callFunction({
            bidi: state.bidi,
            context: state.id,
            functionDeclaration,
            args: serializedArgs,
            awaitPromise: true,
            serializationOptions: { maxObjectDepth: 64 }
          })
        ),
        Effect.map((res) => BidiRuntime.decodeRemoteValue(res) as R)
      ),
    resolveElementHandle: (functionDeclaration, args) =>
      BidiRuntime.serializeCallArgumentsEffect(args).pipe(
        Effect.flatMap((serializedArgs) =>
          BidiRuntime.callFunction({
            bidi: state.bidi,
            context: state.id,
            functionDeclaration,
            args: serializedArgs,
            awaitPromise: false,
            resultOwnership: "root",
            serializationOptions: { maxDomDepth: 0 }
          })
        ),
        Effect.map((remote) => makeBidiElementHandle(state.bidi, state.id, remote))
      ),
    pointerCoordinateSpace: "frame-viewport",
    getFrameViewportOffset: state.getFrameViewportOffset,
    dispatchClick: BidiInput.dispatchClickAt(state.bidi, state.id),
    dispatchHover: BidiInput.dispatchHoverAt(state.bidi, state.id),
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

  let frameImpl!: Frame.Frame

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
              handle.callFunctionRaw(extractIframeWindow, []).pipe(
                Effect.flatMap(
                  (res): Effect.Effect<Option.Option<BrowsingContext.BrowsingContext>, BrowserError.BrowserError> => {
                    if (res.type === "window" && typeof res.value?.context === "string") {
                      return Effect.succeed(Option.some(res.value.context))
                    }
                    if (res.type === "null" || res.type === "undefined") {
                      return Effect.succeed(Option.none())
                    }
                    const decoded = BidiRuntime.decodeRemoteValue(res) as
                      | { readonly __notFrame?: unknown; readonly tag?: unknown }
                      | undefined
                    if (decoded?.__notFrame === true) {
                      const tag = typeof decoded.tag === "string" ? decoded.tag : "element"
                      const detail = `element <${tag}> is not an <iframe> or <frame>`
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
                    return Effect.succeed(Option.none())
                  }
                ),
                Effect.catch((error) =>
                  InternalErrors.isTransientEvaluationError(error)
                    ? Effect.succeed(Option.none<BrowsingContext.BrowsingContext>())
                    : Effect.fail(error)
                )
              )
          )
        ).pipe(InternalErrors.withDefaultTimeout("resolveChildFrame", iframeLocator.selector, state.defaultTimeout))
      ),
      Effect.flatMap((childContext) => state.resolveFrameById(childContext, frameImpl))
    )
  }

  const driver: InternalDrivers.FrameDriver = {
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
    bidiClient: state.bidi,
    bidiContext: state.id
  }

  frameImpl = InternalProtos.makeFrameHandle(driver)

  return frameImpl
}
