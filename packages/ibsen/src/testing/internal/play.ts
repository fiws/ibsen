import * as Cause from "effect/Cause"
import * as Context from "effect/Context"
import * as Deferred from "effect/Deferred"
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Option from "effect/Option"
import * as Pipeable from "effect/Pipeable"
import * as Scope from "effect/Scope"
import * as Stream from "effect/Stream"
import * as Browser from "../../Browser.ts"
import * as BrowserContext from "../../BrowserContext.ts"
import * as BrowserError from "../../BrowserError.ts"
import * as BrowserPool from "../../BrowserPool.ts"
import * as Clock from "../../Clock.ts"
import * as Dialog from "../../Dialog.ts"
import * as Frame from "../../Frame.ts"
import * as Intercept from "../../Intercept.ts"
import * as InternalClock from "../../internal/clock.ts"
import * as InternalDrivers from "../../internal/drivers.ts"
import * as InternalErrors from "../../internal/errors.ts"
import * as InternalStoryRecorder from "../../internal/storyRecorder.ts"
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
    pendingRequests: rt.network.getPending().map(Runtime.formatHeldRequest),
    pageErrors: rt.getPageErrors().map((e) => e.message),
    consoleErrors: rt.getConsoleErrors().map((e) => e.text),
    cause
  })

const makePlayRuntime = Effect.fnUntraced(function*(
  resourceScope: Scope.Scope,
  initialPage: Page.Page
): Effect.fn.Return<Runtime.PlayRuntime, BrowserError.BrowserError> {
  const pageScopes = new WeakMap<Page.Page, Scope.Scope>()
  pageScopes.set(initialPage, resourceScope)
  const getPageScope = (page: Page.Page): Scope.Scope => pageScopes.get(page) ?? resourceScope

  const network = makeNetworkController(getPageScope, InternalDrivers.getPageDriver(initialPage).defaultTimeout)
  const dialogs = makeDialogController(resourceScope, initialPage, getPageScope)
  const trackedPages = new WeakSet<Page.Page>()
  const pageErrors: Array<Page.PageErrorEvent> = []
  const consoleErrors: Array<Page.ConsoleMessage> = []
  const transcript: Array<Runtime.StepRecord> = []
  const failureHooks: Array<
    (
      ctx: Runtime.FailureHookContext,
      activeTimeout: Duration.Duration | undefined
    ) => Effect.Effect<void, unknown, Page.Page>
  > = []
  let pageErrorSignal = yield* Deferred.make<Page.PageErrorEvent>()
  let consoleErrorSignal = yield* Deferred.make<Page.ConsoleMessage>()
  let failOnPageError = false
  let failOnConsoleError = false
  let fatalPageError: Page.PageErrorEvent | undefined = undefined
  let fatalConsoleError: Page.ConsoleMessage | undefined = undefined
  let stepCounter = 0
  let lastFailure: Runtime.LastFailure | undefined = undefined

  const recordPageError = (event: Page.PageErrorEvent): void => {
    pageErrors.push(event)
    if (failOnPageError) {
      if (fatalPageError === undefined) {
        fatalPageError = event
      }
      Deferred.doneUnsafe(pageErrorSignal, Exit.succeed(event))
    }
  }

  const recordConsoleError = (msg: Page.ConsoleMessage): void => {
    consoleErrors.push(msg)
    if (failOnConsoleError) {
      if (fatalConsoleError === undefined) {
        fatalConsoleError = msg
      }
      Deferred.doneUnsafe(consoleErrorSignal, Exit.succeed(msg))
    }
  }

  const trackPage = (
    page: Page.Page,
    scope: Scope.Scope = resourceScope
  ): Effect.Effect<void, BrowserError.BrowserError> =>
    Effect.uninterruptibleMask((restore) =>
      Effect.gen(function*() {
        if (trackedPages.has(page)) return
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
                })
              )
              const pageErrorStream = yield* pageDriver.subscribe("pageError").pipe(Scope.provide(pageSubScope))
              yield* Stream.runForEach(pageErrorStream, (event) =>
                Effect.sync(() => {
                  recordPageError(event)
                })).pipe(
                  Effect.ignore,
                  Effect.forkIn(pageSubScope, { startImmediately: true })
                )

              const consoleStream = yield* pageDriver.subscribe("console").pipe(Scope.provide(pageSubScope))
              yield* Stream.runForEach(consoleStream, (msg) =>
                Effect.sync(() => {
                  if (msg.type === "error") {
                    recordConsoleError(msg)
                  }
                })).pipe(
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

  const awaitFatalError: Effect.Effect<BrowserError.BrowserError> = Effect.suspend(() => {
    if (!failOnPageError && !failOnConsoleError) return Effect.never
    if (failOnPageError && fatalPageError !== undefined) return Effect.succeed(toPageError(fatalPageError))
    if (failOnConsoleError && fatalConsoleError !== undefined) return Effect.succeed(toConsoleError(fatalConsoleError))
    if (failOnPageError && failOnConsoleError) {
      return Effect.raceFirst(
        Effect.map(Deferred.await(pageErrorSignal), toPageError),
        Effect.map(Deferred.await(consoleErrorSignal), toConsoleError)
      )
    }
    if (failOnPageError) {
      return Effect.map(Deferred.await(pageErrorSignal), toPageError)
    }
    return Effect.map(Deferred.await(consoleErrorSignal), toConsoleError)
  })

  const raceFatalError = <A, E, R>(
    effect: Effect.Effect<A, E, R>
  ): Effect.Effect<A, E | BrowserError.BrowserError, R> =>
    Effect.suspend(() => {
      if (!failOnPageError && !failOnConsoleError) return effect
      if (failOnPageError && fatalPageError !== undefined) return Effect.fail(toPageError(fatalPageError))
      if (failOnConsoleError && fatalConsoleError !== undefined) return Effect.fail(toConsoleError(fatalConsoleError))
      return Effect.raceFirst(
        effect,
        Effect.flatMap(awaitFatalError, Effect.fail)
      )
    })

  const runtime: Runtime.PlayRuntime = {
    scope: resourceScope,
    network,
    dialogs,
    getFailOnPageError: () => failOnPageError,
    setFailOnPageError: (enabled) => {
      failOnPageError = enabled
      if (!enabled) {
        fatalPageError = undefined
        if (Deferred.isDoneUnsafe(pageErrorSignal)) {
          pageErrorSignal = Deferred.makeUnsafe<Page.PageErrorEvent>()
        }
      }
    },
    getFailOnConsoleError: () => failOnConsoleError,
    setFailOnConsoleError: (enabled) => {
      failOnConsoleError = enabled
      if (!enabled) {
        fatalConsoleError = undefined
        if (Deferred.isDoneUnsafe(consoleErrorSignal)) {
          consoleErrorSignal = Deferred.makeUnsafe<Page.ConsoleMessage>()
        }
      }
    },
    getFatalPageError: () => failOnPageError ? fatalPageError : undefined,
    getFatalConsoleError: () => failOnConsoleError ? fatalConsoleError : undefined,
    getPageErrors: () => pageErrors.slice(),
    getConsoleErrors: () => consoleErrors.slice(),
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
    awaitFatalError,
    raceFatalError,
    addFailureHook: (hook) => {
      failureHooks.push(hook)
    },
    runFailureHooks: (ctx, activeTimeout) =>
      Effect.forEach(
        failureHooks,
        (hook) =>
          Effect.suspend(() => hook(ctx, activeTimeout)).pipe(
            Effect.catchCause((cause) =>
              Cause.hasInterruptsOnly(cause)
                ? Effect.failCause(cause as Cause.Cause<never>)
                : Effect.void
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
  handler: (context: Play.FailureContext) => Effect.Effect<void, unknown, R>
): Effect.Effect<void, never, Exclude<R, Page.Page | Frame.Frame>> =>
  Effect.map(Effect.context<Exclude<R, Page.Page | Frame.Frame>>(), (services) => {
    rt.addFailureHook((ctx, activeTimeout) =>
      Effect.flatMap(Effect.context<Page.Page>(), (currentCtx) => {
        const currentPage = Context.get(currentCtx, Page.Page)
        const pageFrame = currentPage === boundPage
          ? Context.make(Page.Page, currentPage).pipe(Context.add(Frame.Frame, boundFrame))
          : InternalDrivers.makePageAndFrameContext(currentPage)
        const baseContext = Context.merge(services, pageFrame)
        const hookContext = activeTimeout !== undefined
          ? Context.add(baseContext, InternalErrors.DefaultTimeout, activeTimeout)
          : baseContext
        return Effect.provideContext(
          handler(ctx) as Effect.Effect<void, unknown, any>,
          hookContext
        )
      })
    )
  })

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
      yield* Clock.install(InternalClock.normalizeClockOption(options.clock)).pipe(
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
      rt.setFailOnPageError(options.failOnPageError)
    }

    if (options.failOnConsoleError !== undefined) {
      rt.setFailOnConsoleError(options.failOnConsoleError)
    }

    if (options.url !== undefined) {
      const nav = pageDriver.goto(options.url, {
        waitUntil: options.waitUntil,
        referer: options.referer
      })
      yield* rt.raceFatalError(nav)
    } else if (options.html !== undefined) {
      const load = pageDriver.setContent(options.html, {
        waitUntil: options.waitUntil
      })
      yield* rt.raceFatalError(load)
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
      hookContext: {
        stepIndex,
        stepLabel: label,
        transcript: rt.getTranscript(),
        error
      }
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

  const fatalPageError = rt.getFatalPageError()
  if (fatalPageError !== undefined) {
    return buildEndFailure("play end-check (pageError)", toPageError(fatalPageError))
  }

  const fatalConsoleError = rt.getFatalConsoleError()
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
      return runStep(Clock.install(options).pipe(Scope.provide(rt.scope)), undefined, site)
    },
    adjust: (duration) => {
      const site = Runtime.callSite(clock.adjust)
      return runStep(Clock.adjust(duration), undefined, site)
    },
    fastForward: (duration) => {
      const site = Runtime.callSite(clock.fastForward)
      return runStep(Clock.fastForward(duration), undefined, site)
    },
    setTime: (time) => {
      const site = Runtime.callSite(clock.setTime)
      return runStep(Clock.setTime(time), undefined, site)
    },
    pause: () => {
      const site = Runtime.callSite(clock.pause)
      return runStep(Clock.pause, undefined, site)
    },
    pauseAt: (time) => {
      const site = Runtime.callSite(clock.pauseAt)
      return runStep(Clock.pauseAt(time), undefined, site)
    },
    resume: () => {
      const site = Runtime.callSite(clock.resume)
      return runStep(Clock.resume, undefined, site)
    },
    setSystemTime: (time) => {
      const site = Runtime.callSite(clock.setSystemTime)
      return runStep(Clock.setSystemTime(time), undefined, site)
    },
    setFixedTime: (time) => {
      const site = Runtime.callSite(clock.setFixedTime)
      return runStep(Clock.setFixedTime(time), undefined, site)
    },
    currentTimeMillis: () => {
      const site = Runtime.callSite(clock.currentTimeMillis)
      return runStep(Clock.currentTimeMillis, "Clock.currentTimeMillis", site)
    },
    state: () => {
      const site = Runtime.callSite(clock.state)
      return runStep(Clock.state, "Clock.state", site)
    },
    isInstalled: () => {
      const site = Runtime.callSite(clock.isInstalled)
      return runStep(Clock.isInstalled, "Clock.isInstalled", site)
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
        hookContext: {
          stepIndex,
          stepLabel,
          transcript: rt.getTranscript(),
          error
        },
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
      const mismatches = rt.dialogs.getMismatches()
      if (mismatches.length > 0) {
        rt.dialogs.clearMismatches()
        const formatted = Runtime.formatDialogMismatches(mismatches)
        const err = new Expect.AssertionError({
          assertion: "Dialogs.expect",
          expected: "dialog expectation to match",
          actual: formatted.actual,
          ...(formatted.cause !== undefined ? { cause: formatted.cause } : {})
        })
        return failStep(stepIndex, stepLabel, durationMs, err, site)
      }

      const fatalPageError = rt.getFatalPageError()
      if (fatalPageError !== undefined) {
        return failStep(stepIndex, stepLabel, durationMs, toPageError(fatalPageError), site)
      }

      const fatalConsoleError = rt.getFatalConsoleError()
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
        ? Effect.provideService(effect, InternalStoryRecorder.StepRecorder, undefined)
        : Effect.provideService(effect, InternalStoryRecorder.StepRecorder, {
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
        Effect.exit(applyTimeout(rt.raceFatalError(provideCursorServices(withRecorder))))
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

  const raceFatalErrorBeforeEnter = <A, E, R>(
    run: (markEntered: () => void) => Effect.Effect<A, E, R>
  ): Effect.Effect<A, E | BrowserError.BrowserError, R> =>
    Effect.suspend(() => {
      let entered = false
      const eff = run(() => {
        entered = true
      })
      if (!rt.getFailOnPageError() && !rt.getFailOnConsoleError()) {
        return eff
      }
      return Effect.raceFirst(
        eff,
        Effect.flatMap(rt.awaitFatalError, (err) => entered ? Effect.never : Effect.fail(err))
      )
    })

  const runScopedBlock = <A, E, R>(
    blockLabel: string,
    site: Error,
    enter: (
      nestedPrefix: string,
      markEntered: () => void
    ) => Effect.Effect<A, E, R>
  ): Effect.Effect<A, E | Play.PlayError, Exclude<R, Page.Page | Frame.Frame>> =>
    Effect.gen(function*() {
      const nestedPrefix = prefix !== undefined ? `${prefix} > ${blockLabel}` : blockLabel
      let entered = false
      const [duration, exit] = yield* Effect.timed(
        Effect.exit(
          applyTimeout(
            provideCursorServices(
              raceFatalErrorBeforeEnter((markRaceEntered) =>
                enter(nestedPrefix, () => {
                  entered = true
                  markRaceEntered()
                })
              )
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
        rt.dialogs.getMismatches().length > 0 ||
        rt.getFatalPageError() !== undefined ||
        rt.getFatalConsoleError() !== undefined
      ) {
        yield* checkPostStepInvariants(rt.nextStepIndex(), nestedPrefix, durationMs, site)
      }
      return exit.value
    })

  const network = makePlayNetwork(runStep, rt)
  const dialogs = makePlayDialogs(runStep, rt)
  const expect = makePlayExpect(runStep, bindAssertion, rt)
  const clock = makePlayClock(runStep, rt)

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
      return Effect.suspend(() => {
        if (options.failOnPageError === false) {
          rt.setFailOnPageError(false)
        }
        if (options.failOnConsoleError === false) {
          rt.setFailOnConsoleError(false)
        }
        return runStep(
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

    dblclick(locator, options) {
      const site = Runtime.callSite(cursor.dblclick)
      return runStep(Locator.dblclick(locator, options), undefined, site)
    },

    hover(locator, options) {
      const site = Runtime.callSite(cursor.hover)
      return runStep(Locator.hover(locator, options), undefined, site)
    },

    focus(locator) {
      const site = Runtime.callSite(cursor.focus)
      return runStep(Locator.focus(locator), undefined, site)
    },

    blur(locator) {
      const site = Runtime.callSite(cursor.blur)
      return runStep(Locator.blur(locator), undefined, site)
    },

    fill(locator, value, options) {
      const site = Runtime.callSite(cursor.fill)
      return runStep(Locator.fill(locator, value, options), undefined, site)
    },

    clear(locator, options) {
      const site = Runtime.callSite(cursor.clear)
      return runStep(Locator.clear(locator, options), undefined, site)
    },

    press(locator, key, options) {
      const site = Runtime.callSite(cursor.press)
      return runStep(Locator.press(locator, key, options), undefined, site)
    },

    pressSequentially(locator, textValue, options) {
      const site = Runtime.callSite(cursor.pressSequentially)
      return runStep(Locator.pressSequentially(locator, textValue, options), undefined, site)
    },

    check(locator, options) {
      const site = Runtime.callSite(cursor.check)
      return runStep(Locator.check(locator, options), undefined, site)
    },

    uncheck(locator, options) {
      const site = Runtime.callSite(cursor.uncheck)
      return runStep(Locator.uncheck(locator, options), undefined, site)
    },

    selectOption(locator, values) {
      const site = Runtime.callSite(cursor.selectOption)
      return runStep(Locator.selectOption(locator, values), undefined, site)
    },

    setInputFiles(locator, files) {
      const site = Runtime.callSite(cursor.setInputFiles)
      return runStep(Locator.setInputFiles(locator, files), undefined, site)
    },

    scrollIntoViewIfNeeded(locator) {
      const site = Runtime.callSite(cursor.scrollIntoViewIfNeeded)
      return runStep(Locator.scrollIntoViewIfNeeded(locator), undefined, site)
    },

    withinFrame(iframe, f) {
      const site = Runtime.callSite(cursor.withinFrame)
      const locators = Array.isArray(iframe)
        ? (iframe as readonly [Locator.Locator, ...ReadonlyArray<Locator.Locator>])
        : ([iframe] as readonly [Locator.Locator])
      const label = `withinFrame(${locators.map(InternalStoryRecorder.formatLocator).join(" >> ")})`
      return runScopedBlock(label, site, (nestedPrefix, markEntered) =>
        Frame.within(
          Effect.flatMap(Frame.Frame, (childFrame) => {
            markEntered()
            const child = makeCursor(rt, page, childFrame, timeoutCell, nestedPrefix, errorFactory)
            return Effect.provideService(f(child), Page.Page, page)
          }),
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
              markEntered()
              const child = makeCursor(
                scopedRt,
                popupPage,
                popupFrame,
                timeoutCell,
                nestedPrefix,
                errorFactory
              )
              const result = yield* f(child)
              const unkept = rt.network.getUnkeptPending((entry) => entry.page === popupPage)
              if (unkept.length > 0) {
                return yield* failStep(
                  rt.nextStepIndex(),
                  `${nestedPrefix} end-check (network)`,
                  0,
                  new Expect.AssertionError({
                    assertion: "Network.hold",
                    expected:
                      "all held network requests on popup page to be resolved or marked keepPending before exit",
                    actual: `${unkept.length} unresolved: ${formatEntries(unkept)}`
                  }),
                  site
                )
              }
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
                markEntered()
                const tabbed = makeTabbedCursor(
                  rt,
                  page,
                  frame,
                  timeoutCell,
                  nestedPrefix,
                  errorFactory,
                  { tabs, scope: tabsScope, openedTabPages }
                )
                const result = yield* f(tabbed)
                const unkept = rt.network.getUnkeptPending((entry) => openedTabPages.has(entry.page))
                if (unkept.length > 0) {
                  return yield* failStep(
                    rt.nextStepIndex(),
                    `${nestedPrefix} end-check (network)`,
                    0,
                    new Expect.AssertionError({
                      assertion: "Network.hold",
                      expected: "all held network requests on tabs to be resolved or marked keepPending before exit",
                      actual: `${unkept.length} unresolved: ${formatEntries(unkept)}`
                    }),
                    site
                  )
                }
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
        Clock.withClock(
          Effect.suspend(() => {
            markEntered()
            const child = makeCursor(rt, page, frame, timeoutCell, nestedPrefix, errorFactory)
            return f(child)
          }),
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
          markEntered()
          const child = makeCursor(rt, page, frame, childTimeoutCell, nestedPrefix, errorFactory)
          return Effect.provideService(f(child), InternalErrors.DefaultTimeout, parsed)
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
            markEntered()
            const child = makeCursor(
              scopedRt,
              personaPage,
              personaFrame,
              timeoutCell,
              nestedPrefix,
              errorFactory
            )
            return yield* f(child)
          }),
          name
        ) as any)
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
        hookContext: {
          stepIndex,
          stepLabel,
          transcript: rt.getTranscript(),
          error
        },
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
            const runInTab = Page.inTab(
              Effect.gen(function*() {
                const tabPage = yield* Page.Page
                const tabFrame = yield* Frame.Frame
                if (tabPage !== page) {
                  tabsContext.openedTabPages.add(tabPage)
                }
                const scopedRt = yield* rt.enterPage(tabPage, tabsContext.scope)
                entered = true
                const child = makeCursor(
                  scopedRt,
                  tabPage,
                  tabFrame,
                  timeoutCell,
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
            )

            const raced = !rt.getFailOnPageError() && !rt.getFailOnConsoleError()
              ? runInTab
              : Effect.raceFirst(
                runInTab,
                Effect.flatMap(rt.awaitFatalError, (err) => entered ? Effect.never : Effect.fail(err))
              )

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

            if (rt.dialogs.getMismatches().length > 0) {
              const mismatches = rt.dialogs.getMismatches()
              rt.dialogs.clearMismatches()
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
            const fatalPageError = rt.getFatalPageError()
            if (fatalPageError !== undefined) {
              return yield* failEntry(nestedPrefix, durationMs, toPageError(fatalPageError), site)
            }
            const fatalConsoleError = rt.getFatalConsoleError()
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
            yield* rt.runFailureHooks(endFailure.hookContext, rootTimeoutCell.value).pipe(
              Effect.provideService(Page.Page, page)
            )
            return yield* Effect.die(endFailure.playError)
          }
          yield* rt.network.releaseAll
          return
        }

        yield* rt.network.releaseAll
        if (!Cause.hasInterruptsOnly(exit.cause)) {
          const squashed = Cause.squash(exit.cause)
          const last = rt.getLastFailure()
          if (last !== undefined && last.playError === squashed) {
            yield* rt.runFailureHooks(last.hookContext, last.activeTimeout).pipe(
              Effect.provideService(Page.Page, page)
            )
          } else {
            const transcript = rt.getTranscript()
            yield* rt.runFailureHooks(
              {
                stepIndex: rt.nextStepIndex(),
                stepLabel: "test body",
                transcript,
                error: squashed
              },
              rootTimeoutCell.value
            ).pipe(Effect.provideService(Page.Page, page))
          }
        }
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
