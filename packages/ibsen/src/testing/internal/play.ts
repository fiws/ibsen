import * as Cause from "effect/Cause"
import * as Context from "effect/Context"
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Option from "effect/Option"
import * as Pipeable from "effect/Pipeable"
import * as Scope from "effect/Scope"
import * as Stream from "effect/Stream"
import * as TxRef from "effect/TxRef"
import * as Browser from "../../Browser.ts"
import * as BrowserClock from "../../BrowserClock.ts"
import * as BrowserContext from "../../BrowserContext.ts"
import * as BrowserError from "../../BrowserError.ts"
import * as BrowserPool from "../../BrowserPool.ts"
import * as Dialog from "../../Dialog.ts"
import * as Frame from "../../Frame.ts"
import * as Intercept from "../../Intercept.ts"
import * as InternalClock from "../../internal/clock.ts"
import * as InternalDrivers from "../../internal/drivers.ts"
import * as InternalErrors from "../../internal/errors.ts"
import * as InternalStepRecorder from "../../internal/stepRecorder.ts"
import * as Locator from "../../Locator.ts"
import * as Page from "../../Page.ts"
import * as Expect from "../Expect.ts"
import type * as Play from "../Play.ts"
import { makeDialogController, makePlayDialogs } from "./dialogs.ts"
import { makePlayExpect } from "./expect.ts"
import { formatEntries, makeNetworkController, makePlayNetwork, type RunStep } from "./network.ts"
import * as Runtime from "./runtime.ts"

const MAX_RECORDED_LABELS = 16

/** @internal */
export interface PlayErrorFactory {
  readonly playTypeId: typeof Play.PlayTypeId
  readonly make: (fields: {
    readonly stepIndex: number
    readonly stepLabel: string
    readonly transcript: ReadonlyArray<Runtime.StepRecord>
    readonly pendingRequests: ReadonlyArray<string>
    readonly pageErrors: ReadonlyArray<string>
    readonly consoleErrors: ReadonlyArray<string>
    readonly cause: unknown
  }) => Play.PlayError
  readonly is: (u: unknown) => u is Play.PlayError
}

const toPageError = (event: Page.PageErrorEvent): BrowserError.BrowserError =>
  InternalErrors.fromReason(
    new BrowserError.EvaluationError({
      text: event.message,
      ...(event.stack !== undefined ? { stackTrace: event.stack } : {})
    })
  )

const toConsoleError = (msg: Page.ConsoleMessage): BrowserError.BrowserError =>
  InternalErrors.fromReason(
    new BrowserError.EvaluationError({
      text: msg.text
    })
  )

const snapshotDiagnostics = (rt: Runtime.PlayRuntime) => ({
  pendingRequests: rt.network.getPending().map(Runtime.formatHeldRequest),
  pageErrors: rt.getPageErrors().map((e) => e.message),
  consoleErrors: rt.getConsoleErrors().map((e) => e.text)
})

const buildPlayError = (
  errorFactory: PlayErrorFactory,
  rt: Runtime.PlayRuntime,
  stepIndex: number,
  stepLabel: string,
  cause: unknown
): Play.PlayError =>
  errorFactory.make({
    stepIndex,
    stepLabel,
    transcript: rt.getTranscript(),
    ...snapshotDiagnostics(rt),
    cause
  })

const toFailureHookContext = (playError: Play.PlayError): Runtime.FailureHookContext => ({
  stepIndex: playError.stepIndex,
  stepLabel: playError.stepLabel,
  transcript: playError.transcript,
  pendingRequests: playError.pendingRequests,
  pageErrors: playError.pageErrors,
  consoleErrors: playError.consoleErrors,
  error: playError.cause
})

const makeFatalErrorChannel = <E>(
  initialPage: Page.Page,
  toError: (event: E) => BrowserError.BrowserError
) => {
  let rootEnabled = false
  const overrides = new WeakMap<Page.Page, boolean>()
  const pending = new Map<Page.Page, E>()
  const revision = TxRef.makeUnsafe(0)
  const bump = TxRef.update(revision, (n) => n + 1)

  const isEnabled = (page?: Page.Page | undefined): boolean =>
    page !== undefined && overrides.has(page)
      ? overrides.get(page)!
      : rootEnabled

  const find = (page?: Page.Page | undefined): readonly [Page.Page, E] | undefined => {
    if (page !== undefined) {
      if (isEnabled(page)) {
        const own = pending.get(page)
        if (own !== undefined) return [page, own]
      }
      if (overrides.get(page) === false) return undefined
    }
    if (page === undefined || isEnabled(page)) {
      for (const [src, ev] of pending) {
        if (isEnabled(src)) return [src, ev]
      }
    }
    return undefined
  }

  const record = (sourcePage: Page.Page, event: E): Effect.Effect<void> =>
    Effect.suspend(() => {
      if (!isEnabled(sourcePage) || pending.has(sourcePage)) return Effect.void
      pending.set(sourcePage, event)
      return bump
    })

  const setEnabled = (enabled: boolean, page?: Page.Page | undefined): Effect.Effect<void> =>
    Effect.suspend(() => {
      if (page === undefined || page === initialPage) {
        rootEnabled = enabled
        if (!enabled) {
          for (const src of Array.from(pending.keys())) {
            if (!isEnabled(src)) pending.delete(src)
          }
        }
      } else {
        overrides.set(page, enabled)
        if (!enabled) {
          pending.delete(page)
        }
      }
      return bump
    })

  const peek = (page?: Page.Page | undefined): E | undefined => find(page)?.[1]

  const consume = (page?: Page.Page | undefined): E | undefined => {
    const found = find(page)
    if (found === undefined) return undefined
    pending.delete(found[0])
    return found[1]
  }

  // Non-destructive waiter: notifies without clearing the slot so callers only consume when committing to fail.
  const awaitSignal = (page?: Page.Page | undefined): Effect.Effect<BrowserError.BrowserError> =>
    Effect.tx(
      Effect.flatMap(TxRef.get(revision), () => {
        if (!isEnabled(page)) return Effect.never
        const existing = peek(page)
        return existing !== undefined ? Effect.succeed(toError(existing)) : Effect.txRetry
      })
    )

  return { isEnabled, record, setEnabled, peek, consume, awaitSignal }
}

const consumePendingFatal = (
  rt: Runtime.PlayRuntime,
  page: Page.Page
): BrowserError.BrowserError | undefined => {
  const pe = rt.consumeFatalPageError(page)
  if (pe !== undefined) return toPageError(pe)
  const ce = rt.consumeFatalConsoleError(page)
  if (ce !== undefined) return toConsoleError(ce)
  return undefined
}

const raceFatalErrorBeforeEnter = <A, E, R>(
  rt: Runtime.PlayRuntime,
  page: Page.Page,
  run: (enter: Effect.Effect<void, BrowserError.BrowserError>) => Effect.Effect<A, E, R>
): Effect.Effect<A, E | BrowserError.BrowserError, R> =>
  Effect.suspend(() => {
    let entered = false
    const enter: Effect.Effect<void, BrowserError.BrowserError> = Effect.suspend(() => {
      const pending = consumePendingFatal(rt, page)
      if (pending !== undefined) return Effect.fail(pending)
      entered = true
      return Effect.void
    })
    const eff = run(enter)
    if (!rt.getFailOnPageError(page) && !rt.getFailOnConsoleError(page)) {
      return eff
    }
    const existing = consumePendingFatal(rt, page)
    if (existing !== undefined) return Effect.fail(existing)
    return Effect.flatMap(
      Effect.raceFirst(
        Effect.map(eff, (value) => ({ _tag: "Effect" as const, value })),
        Effect.flatMap(rt.awaitFatalErrorFor(page), (peeked) =>
          entered ? Effect.never : Effect.succeed({ _tag: "Fatal" as const, peeked }))
      ),
      (winner) =>
        winner._tag === "Effect"
          ? Effect.succeed(winner.value)
          : Effect.fail(consumePendingFatal(rt, page) ?? winner.peeked)
    )
  })

const makePlayRuntime = Effect.fnUntraced(function*(
  resourceScope: Scope.Scope,
  initialPage: Page.Page
): Effect.fn.Return<Runtime.PlayRuntime, BrowserError.BrowserError> {
  const pageScopes = new WeakMap<Page.Page, Scope.Scope>()
  pageScopes.set(initialPage, resourceScope)
  const getPageScope = (page: Page.Page): Scope.Scope => pageScopes.get(page) ?? resourceScope

  const network = makeNetworkController(getPageScope, InternalDrivers.getPageDriver(initialPage).defaultTimeout)
  const dialogs = makeDialogController(initialPage, getPageScope)
  const trackedPages = new WeakSet<Page.Page>()
  const closedPages = new WeakSet<Page.Page>()
  const pageErrors: Array<Page.PageErrorEvent> = []
  const consoleErrors: Array<Page.ConsoleMessage> = []
  const transcript: Array<Runtime.StepRecord> = []
  interface FailureHookEntry {
    readonly hook: (
      ctx: Runtime.FailureHookContext,
      activeTimeout: Duration.Duration | undefined
    ) => Effect.Effect<void, unknown, Page.Page>
    onlyForError?: unknown
    hasOnlyForError?: boolean
  }

  const failureHooks: Array<FailureHookEntry> = []
  const pageErrorChannel = makeFatalErrorChannel(initialPage, toPageError)
  const consoleErrorChannel = makeFatalErrorChannel(initialPage, toConsoleError)
  let stepCounter = 0
  let lastFailure: Runtime.LastFailure | undefined = undefined

  const recordPageError = (sourcePage: Page.Page, event: Page.PageErrorEvent): Effect.Effect<void> =>
    Effect.suspend(() => {
      pageErrors.push(event)
      return pageErrorChannel.record(sourcePage, event)
    })

  const recordConsoleError = (sourcePage: Page.Page, msg: Page.ConsoleMessage): Effect.Effect<void> =>
    Effect.suspend(() => {
      consoleErrors.push(msg)
      return consoleErrorChannel.record(sourcePage, msg)
    })

  const trackPage = (
    page: Page.Page,
    scope: Scope.Scope = resourceScope
  ): Effect.Effect<void, BrowserError.BrowserError> =>
    Effect.uninterruptibleMask((restore) =>
      Effect.gen(function*() {
        if (trackedPages.has(page)) return
        closedPages.delete(page)
        trackedPages.add(page)
        pageScopes.set(page, scope)
        const pageDriver = InternalDrivers.getPageDriver(page)
        const pageSubScope = yield* Scope.fork(scope)
        const attachExit = yield* Effect.exit(
          restore(
            Effect.gen(function*() {
              yield* Scope.addFinalizer(
                pageSubScope,
                Effect.sync(() => {
                  trackedPages.delete(page)
                  pageScopes.delete(page)
                  closedPages.add(page)
                })
              )
              const pageErrorStream = yield* pageDriver.subscribe("pageError").pipe(Scope.provide(pageSubScope))
              yield* Stream.runForEach(pageErrorStream, (event) => recordPageError(page, event)).pipe(
                Effect.ignore,
                Effect.forkIn(pageSubScope, { startImmediately: true })
              )

              const consoleStream = yield* pageDriver.subscribe("console").pipe(Scope.provide(pageSubScope))
              yield* Stream.runForEach(
                consoleStream,
                (msg) => msg.type === "error" ? recordConsoleError(page, msg) : Effect.void
              ).pipe(
                Effect.ignore,
                Effect.forkIn(pageSubScope, { startImmediately: true })
              )
            })
          )
        )
        if (Exit.isFailure(attachExit)) {
          yield* Scope.close(pageSubScope, attachExit)
          trackedPages.delete(page)
          pageScopes.delete(page)
          return yield* Effect.failCause(attachExit.cause)
        }
      })
    )

  yield* trackPage(initialPage, resourceScope)

  const consumeAnyFatalError = (page?: Page.Page | undefined): BrowserError.BrowserError | undefined => {
    const pe = pageErrorChannel.consume(page)
    if (pe !== undefined) return toPageError(pe)
    const ce = consoleErrorChannel.consume(page)
    if (ce !== undefined) return toConsoleError(ce)
    return undefined
  }

  const awaitFatalErrorFor = (page?: Page.Page | undefined): Effect.Effect<BrowserError.BrowserError> =>
    Effect.suspend(() => {
      const watchPage = pageErrorChannel.isEnabled(page)
      const watchConsole = consoleErrorChannel.isEnabled(page)
      if (!watchPage && !watchConsole) return Effect.never
      if (watchPage) {
        const existing = pageErrorChannel.peek(page)
        if (existing !== undefined) return Effect.succeed(toPageError(existing))
      }
      if (watchConsole) {
        const existing = consoleErrorChannel.peek(page)
        if (existing !== undefined) return Effect.succeed(toConsoleError(existing))
      }
      if (watchPage && watchConsole) {
        return Effect.raceFirst(pageErrorChannel.awaitSignal(page), consoleErrorChannel.awaitSignal(page))
      }
      return watchPage ? pageErrorChannel.awaitSignal(page) : consoleErrorChannel.awaitSignal(page)
    })

  const raceFatalError = <A, E, R>(
    effect: Effect.Effect<A, E, R>,
    page?: Page.Page | undefined
  ): Effect.Effect<A, E | BrowserError.BrowserError, R> =>
    Effect.suspend(() => {
      if (!pageErrorChannel.isEnabled(page) && !consoleErrorChannel.isEnabled(page)) return effect
      const existing = consumeAnyFatalError(page)
      if (existing !== undefined) return Effect.fail(existing)
      return Effect.flatMap(
        Effect.raceFirst(
          Effect.map(effect, (value) => ({ _tag: "Effect" as const, value })),
          Effect.map(awaitFatalErrorFor(page), (peeked) => ({ _tag: "Fatal" as const, peeked }))
        ),
        (winner) =>
          winner._tag === "Effect"
            ? Effect.succeed(winner.value)
            : Effect.fail(consumeAnyFatalError(page) ?? winner.peeked)
      )
    })

  const runtime: Runtime.PlayRuntime = {
    scope: resourceScope,
    network,
    dialogs,
    getFailOnPageError: pageErrorChannel.isEnabled,
    setFailOnPageError: pageErrorChannel.setEnabled,
    getFailOnConsoleError: consoleErrorChannel.isEnabled,
    setFailOnConsoleError: consoleErrorChannel.setEnabled,
    getFatalPageError: pageErrorChannel.peek,
    consumeFatalPageError: pageErrorChannel.consume,
    getFatalConsoleError: consoleErrorChannel.peek,
    consumeFatalConsoleError: consoleErrorChannel.consume,
    getPageErrors: () => pageErrors.slice(),
    getConsoleErrors: () => consoleErrors.slice(),
    isPageClosed: (page) => closedPages.has(page),
    enterPage: Effect.fnUntraced(function*(
      page: Page.Page,
      scope?: Scope.Scope | undefined
    ): Effect.fn.Return<Runtime.PlayRuntime, BrowserError.BrowserError> {
      const effectiveScope = scope ?? pageScopes.get(page) ?? resourceScope
      if (scope !== undefined || !pageScopes.has(page)) {
        pageScopes.set(page, effectiveScope)
      }
      yield* trackPage(page, effectiveScope)
      if (dialogs.isActive()) {
        yield* dialogs.ensureInstalledOn(page, effectiveScope)
      }
      return effectiveScope === resourceScope ? runtime : { ...runtime, scope: effectiveScope }
    }),
    awaitFatalErrorFor,
    raceFatalError,
    addFailureHook: (hook, hookScope) =>
      Effect.suspend(() => {
        const entry: FailureHookEntry = { hook }
        failureHooks.push(entry)
        if (hookScope === undefined || hookScope === resourceScope) {
          return Effect.void
        }
        return Scope.addFinalizerExit(
          hookScope,
          (exit) =>
            Effect.sync(() => {
              if (Exit.isSuccess(exit)) {
                const idx = failureHooks.indexOf(entry)
                if (idx !== -1) failureHooks.splice(idx, 1)
              } else {
                entry.hasOnlyForError = true
                entry.onlyForError = Cause.squash(exit.cause)
              }
            })
        )
      }),
    runFailureHooks: (ctx, activeTimeout, matchError = ctx.error) =>
      Effect.forEach(
        failureHooks.filter((entry) => !entry.hasOnlyForError || entry.onlyForError === matchError),
        (entry) =>
          Effect.suspend(() => entry.hook(ctx, activeTimeout)).pipe(
            Effect.catchCause((cause) =>
              Cause.hasInterruptsOnly(cause)
                ? Effect.failCause(cause as Cause.Cause<never>)
                : Effect.logWarning("Play onFailure hook failed", cause)
            )
          ),
        { discard: true }
      ),
    recordStep: (record) => {
      transcript.push(record)
    },
    getTranscript: () => transcript.slice(),
    nextStepIndex: () => ++stepCounter,
    setLastFailure: (failure) => {
      lastFailure = failure
    },
    getLastFailure: () => lastFailure
  }

  return runtime
})

const registerFailureHook = <R>(
  rt: Runtime.PlayRuntime,
  boundPage: Page.Page,
  boundFrame: Frame.Frame,
  handler: (context: Play.FailureContext) => Effect.Effect<void, unknown, R>,
  hookScope?: Scope.Scope | undefined
): Effect.Effect<void, never, Exclude<R, Page.Page | Frame.Frame>> =>
  Effect.flatMap(Effect.context<Exclude<R, Page.Page | Frame.Frame>>(), (services) =>
    rt.addFailureHook(
      (ctx, activeTimeout) =>
        Effect.flatMap(Effect.context<Page.Page>(), (currentCtx) => {
          const currentPage = Context.get(currentCtx, Page.Page)
          const useBound = boundPage === currentPage || !rt.isPageClosed(boundPage)
          const pageFrame = useBound
            ? Context.make(Page.Page, boundPage).pipe(Context.add(Frame.Frame, boundFrame))
            : InternalDrivers.makePageAndFrameContext(currentPage)
          const baseContext = Context.merge(services, pageFrame)
          const hookContext = activeTimeout !== undefined
            ? Context.add(baseContext, InternalErrors.DefaultTimeout, activeTimeout)
            : baseContext
          return Effect.provideContext(
            handler(ctx) as Effect.Effect<void, unknown, any>,
            hookContext
          )
        }),
      hookScope ?? rt.scope
    ))

const applySetupAndNavigate = Effect.fnUntraced(function*<RRoutes, RDialogs, RFailure>(
  rt: Runtime.PlayRuntime,
  page: Page.Page,
  frame: Frame.Frame,
  timeoutCell: Runtime.TimeoutCell,
  options: Play.PlayOptions<RRoutes, RDialogs, RFailure>
): Effect.fn.Return<void, BrowserError.BrowserError, Exclude<RRoutes | RDialogs | RFailure, Page.Page | Frame.Frame>> {
  const pageDriver = InternalDrivers.getPageDriver(page)

  if (options.onFailure !== undefined) {
    yield* registerFailureHook(rt, page, frame, options.onFailure)
  }

  let parsedTimeout: Duration.Duration | undefined = undefined
  if (options.timeout !== undefined) {
    parsedTimeout = Duration.fromInputUnsafe(options.timeout)
    timeoutCell.value = parsedTimeout
  }

  const runSetupAndNav = Effect.gen(function*() {
    if (options.viewport !== undefined) {
      yield* pageDriver.setViewport(options.viewport)
    }

    if (options.extraHeaders !== undefined) {
      yield* pageDriver.setExtraHeaders(options.extraHeaders)
    }

    if (options.cookies !== undefined && options.cookies.length > 0) {
      yield* InternalDrivers.getContextDriver(pageDriver.context).setCookies(options.cookies)
    }

    if (options.storageState !== undefined) {
      yield* InternalDrivers.getContextDriver(pageDriver.context).applyStorageState(options.storageState).pipe(
        Scope.provide(rt.scope)
      )
    }

    if (options.clock !== undefined && options.clock !== false) {
      yield* BrowserClock.install(InternalClock.normalizeClockOption(options.clock)).pipe(
        Effect.provideService(Page.Page, page),
        Scope.provide(rt.scope)
      )
    }

    if (options.initScript !== undefined) {
      if (Array.isArray(options.initScript)) {
        const [fn, ...args] = options.initScript
        yield* pageDriver.addInitScript(fn, ...args).pipe(Scope.provide(rt.scope))
      } else {
        yield* pageDriver.addInitScript(options.initScript as () => void).pipe(Scope.provide(rt.scope))
      }
    }

    if (options.routes !== undefined) {
      const route: Intercept.Route<RRoutes> | undefined = Intercept.isRoute(options.routes)
        ? options.routes
        : options.routes.length > 0
        ? Intercept.all(options.routes)
        : undefined
      if (route !== undefined) {
        yield* rt.network.mock(route).pipe(
          Effect.provideService(Page.Page, page),
          Effect.provideService(Frame.Frame, frame)
        ) as Effect.Effect<void, BrowserError.BrowserError, Exclude<RRoutes, Page.Page | Frame.Frame>>
      }
    }

    if (options.hold !== undefined && options.hold.length > 0) {
      // Register in reverse order so earlier defs take precedence over later defs
      // (matching `routes: [Specific, Broad]` declaration order under LIFO route evaluation).
      for (let i = options.hold.length - 1; i >= 0; i--) {
        const def = options.hold[i]
        yield* rt.network.hold(def, def.name, def.matcher).pipe(Effect.provideService(Page.Page, page))
      }
    }

    if (options.record !== undefined && options.record.length > 0) {
      for (const def of options.record) {
        yield* rt.network.record(def, def.name, def.matcher).pipe(Effect.provideService(Page.Page, page))
      }
    }

    if (options.dialogs !== undefined) {
      if (options.dialogs === "accept") {
        yield* rt.dialogs.setFallback<never>(() => Dialog.accept()).pipe(Effect.provideService(Page.Page, page))
      } else if (options.dialogs === "dismiss") {
        yield* rt.dialogs.setFallback<never>(() => Dialog.dismiss).pipe(Effect.provideService(Page.Page, page))
      } else {
        yield* rt.dialogs.setFallback<RDialogs>(options.dialogs).pipe(
          Effect.provideService(Page.Page, page),
          Effect.provideService(Frame.Frame, frame)
        ) as Effect.Effect<void, BrowserError.BrowserError, Exclude<RDialogs, Page.Page | Frame.Frame>>
      }
    }

    if (options.failOnPageError !== undefined) {
      yield* rt.setFailOnPageError(options.failOnPageError, page)
    }

    if (options.failOnConsoleError !== undefined) {
      yield* rt.setFailOnConsoleError(options.failOnConsoleError, page)
    }

    if (options.url !== undefined) {
      const nav = pageDriver.goto(options.url, {
        waitUntil: options.waitUntil,
        referer: options.referer
      })
      yield* rt.raceFatalError(nav, page)
    } else if (options.html !== undefined) {
      const load = pageDriver.setContent(options.html, {
        waitUntil: options.waitUntil
      })
      yield* rt.raceFatalError(load, page)
    }
  })

  yield* parsedTimeout !== undefined
    ? Effect.provideService(runSetupAndNav, InternalErrors.DefaultTimeout, parsedTimeout)
    : runSetupAndNav
})

const setupLabel = (options: Play.PlayOptions<any, any, any>): string => {
  if (options.url !== undefined) return `given.url ${JSON.stringify(options.url)}`
  if (options.html !== undefined) return "given.html"
  return "given.page"
}

const hasSetupOptions = (
  options: Play.PlayOptions<any, any, any> | undefined
): options is Play.PlayOptions<any, any, any> =>
  options !== undefined && Object.values(options).some((v) => v !== undefined)

const checkEndOfPlay = (
  errorFactory: PlayErrorFactory,
  rt: Runtime.PlayRuntime,
  site: Error
): { readonly playError: Play.PlayError; readonly hookContext: Runtime.FailureHookContext } | undefined => {
  const buildEndFailure = (label: string, error: unknown) => {
    const stepIndex = rt.nextStepIndex()
    rt.recordStep({ index: stepIndex, label, durationMs: 0, status: "failed" })
    const playError = Runtime.pinStack(buildPlayError(errorFactory, rt, stepIndex, label, error), site)
    return {
      playError,
      hookContext: toFailureHookContext(playError)
    }
  }

  const mismatches = rt.dialogs.getMismatches()
  if (mismatches.length > 0) {
    rt.dialogs.clearMismatches()
    const formatted = Runtime.formatDialogMismatches(mismatches)
    return buildEndFailure(
      "play end-check (dialogs)",
      new Expect.AssertionError({
        assertion: "Dialogs.expect",
        expected: "all expected dialogs to match",
        actual: formatted.actual,
        ...(formatted.cause !== undefined ? { cause: formatted.cause } : {})
      })
    )
  }

  const unconsumedDialogs = rt.dialogs.getRemaining()
  if (unconsumedDialogs.length > 0) {
    return buildEndFailure(
      "play end-check (dialogs)",
      new Expect.AssertionError({
        assertion: "Dialogs.expect",
        expected: "all expected dialogs to be triggered before scope close",
        actual: `${unconsumedDialogs.length} unconsumed: ${unconsumedDialogs.map((d) => d.label).join(", ")}`
      })
    )
  }

  const unkeptPending = rt.network.getUnkeptPending()
  if (unkeptPending.length > 0) {
    return buildEndFailure(
      "play end-check (network)",
      new Expect.AssertionError({
        assertion: "Network.hold",
        expected: "all held network requests to be resolved or marked keepPending before scope close",
        actual: `${unkeptPending.length} unresolved: ${formatEntries(unkeptPending)}`
      })
    )
  }

  const fatalPageError = rt.consumeFatalPageError()
  if (fatalPageError !== undefined) {
    return buildEndFailure("play end-check (pageError)", toPageError(fatalPageError))
  }

  const fatalConsoleError = rt.consumeFatalConsoleError()
  if (fatalConsoleError !== undefined) {
    return buildEndFailure("play end-check (consoleError)", toConsoleError(fatalConsoleError))
  }

  return undefined
}

const makePlayClock = (
  runStep: RunStep,
  rt: Runtime.PlayRuntime
): Play.PlayClock => {
  const clock: Play.PlayClock = {
    install: (options) => {
      const site = Runtime.callSite(clock.install)
      return runStep(BrowserClock.install(options).pipe(Scope.provide(rt.scope)), undefined, site)
    },
    adjust: (duration) => {
      const site = Runtime.callSite(clock.adjust)
      return runStep(BrowserClock.adjust(duration), undefined, site)
    },
    fastForward: (duration) => {
      const site = Runtime.callSite(clock.fastForward)
      return runStep(BrowserClock.fastForward(duration), undefined, site)
    },
    setTime: (time) => {
      const site = Runtime.callSite(clock.setTime)
      return runStep(BrowserClock.setTime(time), undefined, site)
    },
    pause: () => {
      const site = Runtime.callSite(clock.pause)
      return runStep(BrowserClock.pause, undefined, site)
    },
    pauseAt: (time) => {
      const site = Runtime.callSite(clock.pauseAt)
      return runStep(BrowserClock.pauseAt(time), undefined, site)
    },
    resume: () => {
      const site = Runtime.callSite(clock.resume)
      return runStep(BrowserClock.resume, undefined, site)
    },
    setSystemTime: (time) => {
      const site = Runtime.callSite(clock.setSystemTime)
      return runStep(BrowserClock.setSystemTime(time), undefined, site)
    },
    setFixedTime: (time) => {
      const site = Runtime.callSite(clock.setFixedTime)
      return runStep(BrowserClock.setFixedTime(time), undefined, site)
    },
    currentTimeMillis: () => {
      const site = Runtime.callSite(clock.currentTimeMillis)
      return runStep(BrowserClock.currentTimeMillis, "BrowserClock.currentTimeMillis", site)
    },
    state: () => {
      const site = Runtime.callSite(clock.state)
      return runStep(BrowserClock.state, "BrowserClock.state", site)
    },
    isInstalled: () => {
      const site = Runtime.callSite(clock.isInstalled)
      return runStep(BrowserClock.isInstalled, "BrowserClock.isInstalled", site)
    }
  }
  return clock
}

const makeCursor = (
  rt: Runtime.PlayRuntime,
  page: Page.Page,
  frame: Frame.Frame,
  timeoutCell: Runtime.TimeoutCell,
  prefix: string | undefined,
  errorFactory: PlayErrorFactory
): Play.Play => {
  const pageFrameContext = Context.make(Page.Page, page).pipe(Context.add(Frame.Frame, frame))

  const provideCursorServices = <A, E, R>(
    eff: Effect.Effect<A, E, R>
  ): Effect.Effect<A, E, Exclude<R, Page.Page | Frame.Frame>> =>
    Effect.updateContext(eff, (ctx) => Context.merge(ctx, pageFrameContext)) as any

  const applyTimeout = <A, E, R>(eff: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
    Effect.suspend(() =>
      timeoutCell.value !== undefined
        ? Effect.provideService(eff, InternalErrors.DefaultTimeout, timeoutCell.value)
        : eff
    )

  const failStep = (
    stepIndex: number,
    stepLabel: string,
    durationMs: number,
    error: unknown,
    site: Error
  ): Effect.Effect<never, Play.PlayError> =>
    Effect.suspend(() => {
      rt.recordStep({ index: stepIndex, label: stepLabel, durationMs, status: "failed" })
      const playError = Runtime.pinStack(
        buildPlayError(errorFactory, rt, stepIndex, stepLabel, error),
        site
      )
      rt.setLastFailure({
        playError,
        hookContext: toFailureHookContext(playError),
        activeTimeout: timeoutCell.value
      })
      return Effect.fail(playError)
    })

  const checkPostStepInvariants = (
    stepIndex: number,
    stepLabel: string,
    durationMs: number,
    site: Error
  ): Effect.Effect<void, Play.PlayError> =>
    Effect.suspend(() => {
      const mismatches = rt.dialogs.getMismatches(page)
      if (mismatches.length > 0) {
        rt.dialogs.clearMismatches(page)
        const formatted = Runtime.formatDialogMismatches(mismatches)
        const err = new Expect.AssertionError({
          assertion: "Dialogs.expect",
          expected: "dialog expectation to match",
          actual: formatted.actual,
          ...(formatted.cause !== undefined ? { cause: formatted.cause } : {})
        })
        return failStep(stepIndex, stepLabel, durationMs, err, site)
      }

      const fatalPageError = rt.consumeFatalPageError(page)
      if (fatalPageError !== undefined) {
        return failStep(stepIndex, stepLabel, durationMs, toPageError(fatalPageError), site)
      }

      const fatalConsoleError = rt.consumeFatalConsoleError(page)
      if (fatalConsoleError !== undefined) {
        return failStep(stepIndex, stepLabel, durationMs, toConsoleError(fatalConsoleError), site)
      }

      return Effect.void
    })

  const withOptionalTimeout = <A, E, R>(
    eff: Effect.Effect<A, E, R>,
    timeout: Duration.Input | undefined
  ): Effect.Effect<A, E, R> =>
    timeout !== undefined
      ? Effect.suspend(() => Browser.withDefaultTimeout(eff, timeout))
      : eff

  const bindAssertion = <E, R>(
    assertion: Effect.Effect<void, E, R>
  ): Effect.Effect<void, E, Exclude<R, Page.Page | Frame.Frame>> => {
    const bound = applyTimeout(provideCursorServices(assertion))
    const label = Runtime.getStepLabel(assertion)
    return label !== undefined ? Runtime.setStepLabel(bound, label) : bound
  }

  const runStep: RunStep = <A, E, R>(
    effect: Effect.Effect<A, E, R>,
    explicitLabel: string | undefined,
    site: Error
  ): Effect.Effect<A, Play.PlayError, Exclude<R, Page.Page | Frame.Frame>> =>
    Effect.gen(function*() {
      const knownLabel = explicitLabel ?? Runtime.getStepLabel(effect)
      const recordedLabels: Array<string> = []

      const withRecorder = knownLabel !== undefined
        ? Effect.provideService(effect, InternalStepRecorder.StepRecorder, undefined)
        : Effect.provideService(effect, InternalStepRecorder.StepRecorder, {
          record: (label) => {
            if (
              recordedLabels[recordedLabels.length - 1] !== label &&
              recordedLabels.length < MAX_RECORDED_LABELS
            ) {
              recordedLabels.push(label)
            }
          }
        })

      const [duration, exit] = yield* Effect.timed(
        Effect.exit(applyTimeout(rt.raceFatalError(provideCursorServices(withRecorder), page)))
      )
      const durationMs = Duration.toMillis(duration)
      const baseLabel = knownLabel ?? (recordedLabels.length > 0 ? recordedLabels.join(" -> ") : "<effect>")
      const stepLabel = prefix !== undefined ? `${prefix} > ${baseLabel}` : baseLabel

      if (Exit.isFailure(exit)) {
        if (Cause.hasInterruptsOnly(exit.cause)) {
          return yield* Effect.failCause(exit.cause as Cause.Cause<never>)
        }
        const err = Cause.squash(exit.cause)
        if (errorFactory.is(err)) {
          return yield* Effect.fail(err)
        }
        return yield* failStep(rt.nextStepIndex(), stepLabel, durationMs, err, site)
      }

      const stepIndex = rt.nextStepIndex()
      yield* checkPostStepInvariants(stepIndex, stepLabel, durationMs, site)
      rt.recordStep({ index: stepIndex, label: stepLabel, durationMs, status: "passed" })
      return exit.value
    })

  const runScopedBlock = <A, E, R>(
    blockLabel: string,
    site: Error,
    enter: (
      nestedPrefix: string,
      markEntered: Effect.Effect<void, BrowserError.BrowserError>
    ) => Effect.Effect<A, E, R>
  ): Effect.Effect<A, E | Play.PlayError, Exclude<R, Page.Page | Frame.Frame>> =>
    Effect.gen(function*() {
      const nestedPrefix = prefix !== undefined ? `${prefix} > ${blockLabel}` : blockLabel
      let entered = false
      const [duration, exit] = yield* Effect.timed(
        Effect.exit(
          applyTimeout(
            provideCursorServices(
              raceFatalErrorBeforeEnter(rt, page, (markRaceEntered) =>
                enter(
                  nestedPrefix,
                  Effect.tap(markRaceEntered, () =>
                    Effect.sync(() => {
                      entered = true
                    }))
                ))
            )
          )
        )
      )
      const durationMs = Duration.toMillis(duration)
      if (Exit.isFailure(exit)) {
        if (Cause.hasInterruptsOnly(exit.cause)) {
          return yield* Effect.failCause(exit.cause as Cause.Cause<never>)
        }
        const err = Cause.squash(exit.cause)
        if (errorFactory.is(err)) {
          return yield* Effect.fail(err)
        }
        if (!entered) {
          return yield* failStep(rt.nextStepIndex(), nestedPrefix, durationMs, err, site)
        }
        return yield* Effect.failCause(exit.cause as Cause.Cause<E>)
      }
      if (
        rt.dialogs.getMismatches(page).length > 0 ||
        rt.getFatalPageError(page) !== undefined ||
        rt.getFatalConsoleError(page) !== undefined
      ) {
        yield* checkPostStepInvariants(rt.nextStepIndex(), nestedPrefix, durationMs, site)
      }
      return exit.value
    })

  const network = makePlayNetwork(runStep, rt, page)
  const dialogs = makePlayDialogs(runStep, rt, page)
  const expect = makePlayExpect(runStep, bindAssertion, rt)
  const clock = makePlayClock(runStep, rt)

  const step = <Args extends ReadonlyArray<any>, A, E, R>(
    fn: (...args: Args) => Effect.Effect<A, E, R>
  ) => {
    const wrapped = (...args: Args) => runStep(fn(...args), undefined, Runtime.callSite(wrapped))
    return wrapped
  }

  const checkScopedDialogs = (
    nestedPrefix: string,
    site: Error,
    scopeLabel: string,
    pages: Iterable<Page.Page>
  ): Effect.Effect<void, Play.PlayError> => {
    const mismatches: Array<Runtime.DialogMismatch> = []
    const unconsumed: Array<Runtime.QueuedDialogExpectation> = []
    for (const p of pages) {
      mismatches.push(...rt.dialogs.getMismatches(p))
      rt.dialogs.clearMismatches(p)
      unconsumed.push(...rt.dialogs.getRemaining(p))
    }
    if (mismatches.length > 0) {
      const formatted = Runtime.formatDialogMismatches(mismatches)
      return failStep(
        rt.nextStepIndex(),
        `${nestedPrefix} end-check (dialogs)`,
        0,
        new Expect.AssertionError({
          assertion: "Dialogs.expect",
          expected: `all expected dialogs on ${scopeLabel} to match`,
          actual: formatted.actual,
          ...(formatted.cause !== undefined ? { cause: formatted.cause } : {})
        }),
        site
      )
    }
    if (unconsumed.length > 0) {
      return failStep(
        rt.nextStepIndex(),
        `${nestedPrefix} end-check (dialogs)`,
        0,
        new Expect.AssertionError({
          assertion: "Dialogs.expect",
          expected: `all expected dialogs on ${scopeLabel} to be triggered before exit`,
          actual: `${unconsumed.length} unconsumed: ${unconsumed.map((d) => d.label).join(", ")}`
        }),
        site
      )
    }
    return Effect.void
  }

  const checkScopedPending = (
    nestedPrefix: string,
    site: Error,
    scopeLabel: string,
    predicate: (entry: Runtime.HeldRequestEntry) => boolean
  ): Effect.Effect<void, Play.PlayError> => {
    const unkept = rt.network.getUnkeptPending(predicate)
    if (unkept.length === 0) return Effect.void
    return failStep(
      rt.nextStepIndex(),
      `${nestedPrefix} end-check (network)`,
      0,
      new Expect.AssertionError({
        assertion: "Network.hold",
        expected: `all held network requests on ${scopeLabel} to be resolved or marked keepPending before exit`,
        actual: `${unkept.length} unresolved: ${formatEntries(unkept)}`
      }),
      site
    )
  }

  const cursor: Play.Play = {
    [errorFactory.playTypeId]: errorFactory.playTypeId,
    pipe() {
      return Pipeable.pipeArguments(this, arguments)
    },
    page,
    frame,
    get transcript() {
      return rt.getTranscript()
    },
    get pageErrors() {
      return rt.getPageErrors()
    },
    get consoleErrors() {
      return rt.getConsoleErrors()
    },
    network,
    dialogs,
    clock,
    expect,

    run(effect, label) {
      const site = Runtime.callSite(cursor.run)
      return runStep(effect, label, site)
    },

    onFailure(handler) {
      return registerFailureHook(rt, page, frame, handler)
    },

    given(options?: Play.PlayOptions<any, any, any>): any {
      const site = Runtime.callSite(cursor.given)
      if (options === undefined) {
        return runStep(Effect.void, "given.page", site)
      }
      return Effect.gen(function*() {
        if (options.failOnPageError === false) {
          yield* rt.setFailOnPageError(false, page)
        }
        if (options.failOnConsoleError === false) {
          yield* rt.setFailOnConsoleError(false, page)
        }
        return yield* runStep(
          applySetupAndNavigate(rt, page, frame, timeoutCell, options),
          setupLabel(options),
          site
        )
      })
    },

    goto(url, options) {
      const site = Runtime.callSite(cursor.goto)
      const nav = Effect.asVoid(Page.goto(url, { waitUntil: options?.waitUntil, referer: options?.referer }))
      return runStep(withOptionalTimeout(nav, options?.timeout), undefined, site)
    },

    setContent(html, options) {
      const site = Runtime.callSite(cursor.setContent)
      const load = Page.setContent(html, { waitUntil: options?.waitUntil })
      return runStep(withOptionalTimeout(load, options?.timeout), undefined, site)
    },

    reload(options) {
      const site = Runtime.callSite(cursor.reload)
      const eff = Effect.asVoid(
        Page.reload({ ignoreCache: options?.ignoreCache, waitUntil: options?.waitUntil })
      )
      return runStep(withOptionalTimeout(eff, options?.timeout), undefined, site)
    },

    goBack(options) {
      const site = Runtime.callSite(cursor.goBack)
      const eff = Effect.asVoid(Page.goBack({ waitUntil: options?.waitUntil }))
      return runStep(withOptionalTimeout(eff, options?.timeout), undefined, site)
    },

    goForward(options) {
      const site = Runtime.callSite(cursor.goForward)
      const eff = Effect.asVoid(Page.goForward({ waitUntil: options?.waitUntil }))
      return runStep(withOptionalTimeout(eff, options?.timeout), undefined, site)
    },

    click(target, options) {
      const site = Runtime.callSite(cursor.click)
      const locator = typeof target === "string" ? Locator.text(target) : target
      return runStep(Locator.click(locator, options), undefined, site)
    },

    dblclick: step((locator, options) => Locator.dblclick(locator, options)),
    hover: step((locator, options) => Locator.hover(locator, options)),
    focus: step((locator) => Locator.focus(locator)),
    blur: step((locator) => Locator.blur(locator)),
    fill: step((locator, value, options) => Locator.fill(locator, value, options)),
    clear: step((locator, options) => Locator.clear(locator, options)),
    press: step((locator, key, options) => Locator.press(locator, key, options)),
    pressSequentially: step((locator, textValue, options) => Locator.pressSequentially(locator, textValue, options)),
    check: step((locator, options) => Locator.check(locator, options)),
    uncheck: step((locator, options) => Locator.uncheck(locator, options)),
    selectOption: step((locator, values) => Locator.selectOption(locator, values)),
    setInputFiles: step((locator, files) => Locator.setInputFiles(locator, files)),
    scrollIntoViewIfNeeded: step((locator) => Locator.scrollIntoViewIfNeeded(locator)),

    withinFrame(iframe, f) {
      const site = Runtime.callSite(cursor.withinFrame)
      const locators = Array.isArray(iframe)
        ? (iframe as readonly [Locator.Locator, ...ReadonlyArray<Locator.Locator>])
        : ([iframe] as readonly [Locator.Locator])
      const label = `withinFrame(${locators.map(InternalStepRecorder.formatLocator).join(" >> ")})`
      return runScopedBlock(label, site, (nestedPrefix, markEntered) =>
        Frame.within(
          Effect.scopedWith((frameScope) =>
            Effect.flatMap(Frame.Frame, (childFrame) =>
              Effect.andThen(
                markEntered,
                Effect.suspend(() => {
                  const scopedRt: Runtime.PlayRuntime = { ...rt, scope: frameScope }
                  const child = makeCursor(
                    scopedRt,
                    page,
                    childFrame,
                    { value: timeoutCell.value },
                    nestedPrefix,
                    errorFactory
                  )
                  return Effect.provideService(f(child), Page.Page, page)
                })
              ))
          ),
          ...locators
        ) as any)
    },

    inPopup(trigger, f) {
      const site = Runtime.callSite(cursor.inPopup)
      return runScopedBlock("inPopup", site, (nestedPrefix, markEntered) =>
        Page.withPopup(
          trigger,
          Effect.scopedWith((popupScope) =>
            Effect.gen(function*() {
              const popupPage = yield* Page.Page
              const popupFrame = yield* Frame.Frame
              const scopedRt = yield* rt.enterPage(popupPage, popupScope)
              yield* markEntered
              const child = makeCursor(
                scopedRt,
                popupPage,
                popupFrame,
                { value: timeoutCell.value },
                nestedPrefix,
                errorFactory
              )
              const result = yield* f(child)
              yield* checkScopedDialogs(nestedPrefix, site, "popup page", [popupPage])
              yield* checkScopedPending(nestedPrefix, site, "popup page", (entry) => entry.page === popupPage)
              return result
            })
          )
        ) as any)
    },

    withTabs(f) {
      const site = Runtime.callSite(cursor.withTabs)
      return runScopedBlock("withTabs", site, (nestedPrefix, markEntered) =>
        Effect.provideService(
          Page.withTabs(
            Effect.scopedWith((tabsScope) =>
              Effect.gen(function*() {
                const tabs = yield* Page.Tabs
                const openedTabPages = new Set<Page.Page>()
                yield* markEntered
                const tabbed = makeTabbedCursor(
                  { ...rt, scope: tabsScope },
                  page,
                  frame,
                  { value: timeoutCell.value },
                  nestedPrefix,
                  errorFactory,
                  { tabs, scope: tabsScope, openedTabPages }
                )
                const result = yield* f(tabbed)
                yield* checkScopedDialogs(nestedPrefix, site, "tabs", openedTabPages)
                yield* checkScopedPending(nestedPrefix, site, "tabs", (entry) => openedTabPages.has(entry.page))
                return result
              })
            )
          ),
          BrowserContext.BrowserContext,
          InternalDrivers.getPageDriver(page).context
        ) as any) as any
    },

    withClock(optionsOrFn: any, maybeFn?: any): any {
      const site = Runtime.callSite(cursor.withClock)
      const f = typeof optionsOrFn === "function" ? optionsOrFn : maybeFn
      const options = typeof optionsOrFn === "function" ? undefined : optionsOrFn
      const clockOptions = options !== undefined ? InternalClock.normalizeClockOption(options) : {}
      const label = clockOptions.time !== undefined
        ? `withClock(${InternalClock.formatTimeInput(clockOptions.time)})`
        : "withClock"
      return runScopedBlock(label, site, (nestedPrefix, markEntered) =>
        BrowserClock.withClock(
          Effect.scopedWith((clockScope) =>
            Effect.andThen(
              markEntered,
              Effect.suspend(() => {
                const child = makeCursor(
                  { ...rt, scope: clockScope },
                  page,
                  frame,
                  { value: timeoutCell.value },
                  nestedPrefix,
                  errorFactory
                )
                return f(child)
              })
            )
          ),
          clockOptions
        ) as any)
    },

    withTimeout(duration, f) {
      const site = Runtime.callSite(cursor.withTimeout)
      const label = `withTimeout(${InternalClock.formatDurationLabel(duration)})`
      return runScopedBlock(label, site, (nestedPrefix, markEntered) =>
        Effect.suspend(() => {
          const parsed = Duration.fromInputUnsafe(duration)
          const childTimeoutCell: Runtime.TimeoutCell = { value: parsed }
          return Effect.andThen(
            markEntered,
            Effect.suspend(() => {
              const child = makeCursor(rt, page, frame, childTimeoutCell, nestedPrefix, errorFactory)
              return Effect.provideService(f(child), InternalErrors.DefaultTimeout, parsed)
            })
          )
        }) as any)
    },

    asPersona(sessions, name, f) {
      const site = Runtime.callSite(cursor.asPersona)
      const label = `asPersona(${JSON.stringify(name)})`
      return runScopedBlock(label, site, (nestedPrefix, markEntered) =>
        sessions.withPage(
          Effect.gen(function*() {
            const personaPage = yield* Page.Page
            const personaFrame = yield* Frame.Frame
            const scopedRt = yield* rt.enterPage(personaPage, undefined)
            yield* markEntered
            const child = makeCursor(
              scopedRt,
              personaPage,
              personaFrame,
              { value: timeoutCell.value },
              nestedPrefix,
              errorFactory
            )
            return yield* f(child)
          }),
          name
        ) as any) as any
    }
  }

  return cursor
}

const makeTabbedCursor = (
  rt: Runtime.PlayRuntime,
  page: Page.Page,
  frame: Frame.Frame,
  timeoutCell: Runtime.TimeoutCell,
  prefix: string | undefined,
  errorFactory: PlayErrorFactory,
  tabsContext: {
    readonly tabs: Page.Tabs
    readonly scope: Scope.Scope
    readonly openedTabPages: Set<Page.Page>
  }
): Play.TabbedPlay => {
  const base = makeCursor(rt, page, frame, timeoutCell, prefix, errorFactory)

  const failEntry = (
    stepLabel: string,
    durationMs: number,
    error: unknown,
    site: Error
  ): Effect.Effect<never, Play.PlayError> =>
    Effect.suspend(() => {
      const stepIndex = rt.nextStepIndex()
      rt.recordStep({ index: stepIndex, label: stepLabel, durationMs, status: "failed" })
      const playError = Runtime.pinStack(buildPlayError(errorFactory, rt, stepIndex, stepLabel, error), site)
      rt.setLastFailure({
        playError,
        hookContext: toFailureHookContext(playError),
        activeTimeout: timeoutCell.value
      })
      return Effect.fail(playError)
    })

  const tabbed: Play.TabbedPlay = Object.defineProperties(
    {} as Play.TabbedPlay,
    {
      ...Object.getOwnPropertyDescriptors(base),
      inTab: {
        enumerable: true,
        value: function inTab<A, E, R>(
          name: string,
          f: (tab: Play.Play) => Effect.Effect<A, E, R>
        ): Effect.Effect<A, E | Play.PlayError, Exclude<R, Page.Page | Frame.Frame>> {
          const site = Runtime.callSite(inTab)
          const label = `inTab(${JSON.stringify(name)})`
          const nestedPrefix = prefix !== undefined ? `${prefix} > ${label}` : label
          return Effect.gen(function*() {
            let entered = false
            const raced = raceFatalErrorBeforeEnter(rt, page, (markEntered) =>
              Page.inTab(
                Effect.gen(function*() {
                  const tabPage = yield* Page.Page
                  const tabFrame = yield* Frame.Frame
                  if (tabPage !== page) {
                    tabsContext.openedTabPages.add(tabPage)
                  }
                  const scopedRt = yield* rt.enterPage(tabPage, tabsContext.scope)
                  yield* markEntered
                  entered = true
                  const child = makeCursor(
                    scopedRt,
                    tabPage,
                    tabFrame,
                    { value: timeoutCell.value },
                    nestedPrefix,
                    errorFactory
                  )
                  return yield* f(child)
                }),
                name
              ).pipe(
                Effect.provideService(Page.Tabs, tabsContext.tabs),
                (eff) =>
                  timeoutCell.value !== undefined
                    ? Effect.provideService(eff, InternalErrors.DefaultTimeout, timeoutCell.value)
                    : eff
              ))

            const [duration, exit] = yield* Effect.timed(Effect.exit(raced))
            const durationMs = Duration.toMillis(duration)
            if (Exit.isFailure(exit)) {
              if (Cause.hasInterruptsOnly(exit.cause)) {
                return yield* Effect.failCause(exit.cause as Cause.Cause<never>)
              }
              const err = Cause.squash(exit.cause)
              if (errorFactory.is(err)) {
                return yield* Effect.fail(err)
              }
              if (!entered) {
                return yield* failEntry(nestedPrefix, durationMs, err, site)
              }
              return yield* Effect.failCause(exit.cause as Cause.Cause<E>)
            }

            if (rt.dialogs.getMismatches(page).length > 0) {
              const mismatches = rt.dialogs.getMismatches(page)
              rt.dialogs.clearMismatches(page)
              const formatted = Runtime.formatDialogMismatches(mismatches)
              return yield* failEntry(
                nestedPrefix,
                durationMs,
                new Expect.AssertionError({
                  assertion: "Dialogs.expect",
                  expected: "dialog expectation to match",
                  actual: formatted.actual,
                  ...(formatted.cause !== undefined ? { cause: formatted.cause } : {})
                }),
                site
              )
            }
            const fatalPageError = rt.consumeFatalPageError(page)
            if (fatalPageError !== undefined) {
              return yield* failEntry(nestedPrefix, durationMs, toPageError(fatalPageError), site)
            }
            const fatalConsoleError = rt.consumeFatalConsoleError(page)
            if (fatalConsoleError !== undefined) {
              return yield* failEntry(nestedPrefix, durationMs, toConsoleError(fatalConsoleError), site)
            }
            return exit.value
          }) as any
        }
      }
    }
  )

  return tabbed
}

const initPlayOnPage = <RRoutes, RDialogs, RFailure>(
  playScope: Scope.Scope,
  page: Page.Page,
  frame: Frame.Frame,
  site: Error,
  errorFactory: PlayErrorFactory,
  options?: Play.PlayOptions<RRoutes, RDialogs, RFailure> | undefined
): Effect.Effect<Play.Play, Play.PlayError, Exclude<RRoutes | RDialogs | RFailure, Page.Page | Frame.Frame>> =>
  Effect.gen(function*() {
    const resourceScope = yield* Scope.make()
    yield* Scope.addFinalizerExit(playScope, (exit) => Scope.close(resourceScope, exit))

    const rt = yield* makePlayRuntime(resourceScope, page).pipe(
      Effect.mapError((err) =>
        Runtime.pinStack(
          errorFactory.make({
            stepIndex: 0,
            stepLabel: "play initialization",
            transcript: [],
            pendingRequests: [],
            pageErrors: [],
            consoleErrors: [],
            cause: err
          }),
          site
        )
      )
    )

    const rootTimeoutCell: Runtime.TimeoutCell = { value: undefined }

    // Registered AFTER resourceScope close finalizer so in LIFO teardown this runs FIRST:
    // page & routes are still open for end-checks, releaseAll, and onFailure hooks!
    yield* Scope.addFinalizerExit(playScope, (exit) =>
      Effect.gen(function*() {
        if (Exit.isSuccess(exit)) {
          const endFailure = checkEndOfPlay(errorFactory, rt, site)
          if (endFailure !== undefined) {
            yield* rt.network.releaseAll
            yield* rt.runFailureHooks(endFailure.hookContext, rootTimeoutCell.value, endFailure.playError).pipe(
              Effect.provideService(Page.Page, page)
            )
            return yield* Effect.die(endFailure.playError)
          }
          yield* rt.network.releaseAll
          return
        }

        if (Cause.hasInterruptsOnly(exit.cause)) {
          yield* rt.network.releaseAll
          return
        }

        const squashed = Cause.squash(exit.cause)
        const last = rt.getLastFailure()
        const isLastFailure = last !== undefined && last.playError === squashed
        const hookContext: Runtime.FailureHookContext = isLastFailure
          ? last.hookContext
          : {
            stepIndex: rt.nextStepIndex(),
            stepLabel: "test body",
            transcript: rt.getTranscript(),
            ...snapshotDiagnostics(rt),
            error: squashed
          }
        const hookTimeout = isLastFailure ? last.activeTimeout : rootTimeoutCell.value

        yield* rt.network.releaseAll
        yield* rt.runFailureHooks(hookContext, hookTimeout, squashed).pipe(
          Effect.provideService(Page.Page, page)
        )
      }))

    const cursor = makeCursor(rt, page, frame, rootTimeoutCell, undefined, errorFactory)

    if (hasSetupOptions(options)) {
      yield* cursor.given(options).pipe(
        Effect.mapError((err) => Runtime.pinStack(err, site))
      )
    }

    return cursor
  })

/** @internal */
export const makePlay = <RRoutes, RDialogs, RFailure>(
  caller: Function | Error,
  errorFactory: PlayErrorFactory,
  options?: Play.PlayOptions<RRoutes, RDialogs, RFailure> | undefined
): Effect.Effect<
  Play.Play,
  Play.PlayError,
  Page.Page | Scope.Scope | Exclude<RRoutes | RDialogs | RFailure, Page.Page | Frame.Frame>
> => {
  const site = caller instanceof Error ? caller : Runtime.callSite(caller)
  return Effect.uninterruptibleMask((restore) =>
    Effect.gen(function*() {
      const playScope = yield* Scope.Scope
      const page = yield* Page.Page
      const maybeFrame = yield* Effect.serviceOption(Frame.Frame)
      const frame = Option.isSome(maybeFrame)
        ? maybeFrame.value
        : InternalDrivers.getPageDriver(page).mainFrame
      const childScope = yield* Scope.fork(playScope)
      const initExit = yield* Effect.exit(
        restore(initPlayOnPage(childScope, page, frame, site, errorFactory, options))
      )
      if (Exit.isFailure(initExit)) {
        yield* Scope.close(childScope, initExit)
        return yield* Effect.failCause(initExit.cause)
      }
      return initExit.value
    })
  )
}

/** @internal */
export const openPlay = <RRoutes, RDialogs, RFailure>(
  caller: Function | Error,
  errorFactory: PlayErrorFactory,
  options?:
    | (Play.PlayOptions<RRoutes, RDialogs, RFailure> & { readonly context?: BrowserContext.ContextOptions | undefined })
    | undefined
): Effect.Effect<
  Play.Play,
  Play.PlayError,
  BrowserPool.BrowserPool | Scope.Scope | Exclude<RRoutes | RDialogs | RFailure, Page.Page | Frame.Frame>
> => {
  const site = caller instanceof Error ? caller : Runtime.callSite(caller)
  return Effect.uninterruptibleMask((restore) =>
    Effect.gen(function*() {
      const playScope = yield* Scope.Scope
      const pool = yield* BrowserPool.BrowserPool
      const driver = InternalDrivers.getPoolDriver(pool)
      const childScope = yield* Scope.fork(playScope)
      const setupExit = yield* Effect.exit(
        restore(
          Effect.gen(function*() {
            const page = yield* driver.acquirePage(options?.context).pipe(
              Scope.provide(childScope),
              Effect.mapError((err) =>
                Runtime.pinStack(
                  errorFactory.make({
                    stepIndex: 0,
                    stepLabel: "play initialization",
                    transcript: [],
                    pendingRequests: [],
                    pageErrors: [],
                    consoleErrors: [],
                    cause: err
                  }),
                  site
                )
              )
            )
            const frame = InternalDrivers.getPageDriver(page).mainFrame
            const setupOptions: Play.PlayOptions<RRoutes, RDialogs, RFailure> | undefined = options !== undefined
              ? (({ context: _context, ...rest }) => rest as Play.PlayOptions<RRoutes, RDialogs, RFailure>)(options)
              : undefined
            return yield* initPlayOnPage(childScope, page, frame, site, errorFactory, setupOptions)
          })
        )
      )
      if (Exit.isFailure(setupExit)) {
        yield* Scope.close(childScope, setupExit)
        return yield* Effect.failCause(setupExit.cause)
      }
      return setupExit.value
    })
  )
}
