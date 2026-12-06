import * as Cause from "effect/Cause"
import * as Context from "effect/Context"
import * as Deferred from "effect/Deferred"
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import * as Scope from "effect/Scope"
import * as TxRef from "effect/TxRef"
import * as BrowserError from "../../BrowserError.ts"
import type * as Frame from "../../Frame.ts"
import * as Intercept from "../../Intercept.ts"
import * as InternalDrivers from "../../internal/drivers.ts"
import * as InternalErrors from "../../internal/errors.ts"
import * as InternalJs from "../../internal/js.ts"
import * as Page from "../../Page.ts"
import * as Expect from "../Expect.ts"
import * as Network from "../Network.ts"
import type * as Play from "../Play.ts"
import * as Runtime from "./runtime.ts"

const DEFAULT_NETWORK_TIMEOUT = Duration.seconds(5)

interface HeldRequestMeta {
  readonly controller: Runtime.NetworkController
  readonly entry: Runtime.HeldRequestEntry
  readonly def: Network.RequestDef<any, any, any, any>
  readonly matched: Network.MatchedRequest<any>
}

const heldRequestMeta = new WeakMap<object, HeldRequestMeta>()

const HeldRequestProto = {
  [Network.HeldRequestTypeId]: {
    _Body: (_: never) => _,
    _Response: (_: any) => undefined,
    _REnc: (_: never) => _
  }
}

const makeHeldRequest = <Body, Response, REnc>(
  controller: Runtime.NetworkController,
  entry: Runtime.HeldRequestEntry,
  def: Network.RequestDef<Body, any, Response, REnc>,
  matched: Network.MatchedRequest<Body>
): Network.HeldRequest<Body, Response, REnc> => {
  const held: Network.HeldRequest<Body, Response, REnc> = Object.assign(
    Object.create(HeldRequestProto),
    matched
  )
  heldRequestMeta.set(held, { controller, entry, def, matched })
  return held
}

const resolveMatcherForPage = (
  defKey: object,
  fallback: Intercept.Matcher,
  page: Page.Page
): Intercept.Matcher => {
  const resolver = (
    defKey as { readonly [Runtime.MatcherResolverSymbol]?: ((baseUrl: string) => Intercept.Matcher) | undefined }
  )[Runtime.MatcherResolverSymbol]
  if (resolver === undefined) return fallback
  const baseUrl = InternalDrivers.getContextDriver(InternalDrivers.getPageDriver(page).context).baseUrl
  return baseUrl !== undefined ? resolver(baseUrl) : fallback
}

/** @internal */
export const makeNetworkController = (
  getPageScope: (page: Page.Page) => Scope.Scope,
  fallbackTimeout: Duration.Duration | undefined
): Runtime.NetworkController => {
  let nextId = 1
  const pending: Array<Runtime.HeldRequestEntry> = []
  const heldDefsByPage = new WeakMap<Page.Page, Set<object>>()
  const heldInFlightByPage = new WeakMap<
    Page.Page,
    Map<object, Deferred.Deferred<boolean, BrowserError.BrowserError>>
  >()
  let releasedAll = false
  let preKeptCountsByPage = new WeakMap<Page.Page, Map<object, number>>()
  const recordedDefCounts = new Map<object, number>()
  const recordedDefsByPage = new WeakMap<Page.Page, Set<object>>()
  const recordedInFlightByPage = new WeakMap<
    Page.Page,
    Map<object, Deferred.Deferred<boolean, BrowserError.BrowserError>>
  >()
  const recorded: Array<Runtime.RecordedRequestEntry> = []
  const stateVersion = TxRef.makeUnsafe(0)

  const deduplicateRegistration = (
    page: Page.Page,
    defKey: object,
    doneMap: WeakMap<Page.Page, Set<object>>,
    inFlightMap: WeakMap<Page.Page, Map<object, Deferred.Deferred<boolean, BrowserError.BrowserError>>>,
    register: (pageDefs: Set<object>) => Effect.Effect<void, BrowserError.BrowserError>
  ): Effect.Effect<void, BrowserError.BrowserError> =>
    Effect.uninterruptibleMask((restore) =>
      Effect.gen(function*() {
        let pageDefs = doneMap.get(page)
        if (pageDefs === undefined) {
          pageDefs = new Set()
          doneMap.set(page, pageDefs)
        }
        let inFlight = inFlightMap.get(page)
        if (inFlight === undefined) {
          inFlight = new Map()
          inFlightMap.set(page, inFlight)
        }
        while (true) {
          if (pageDefs.has(defKey)) return
          const existing = inFlight.get(defKey)
          if (existing !== undefined) {
            const completed = yield* restore(Deferred.await(existing))
            if (completed) return
            continue
          }
          const gate = Deferred.makeUnsafe<boolean, BrowserError.BrowserError>()
          inFlight.set(defKey, gate)
          const exit = yield* Effect.exit(restore(register(pageDefs)))
          if (inFlight.get(defKey) === gate) {
            inFlight.delete(defKey)
          }
          if (Exit.isSuccess(exit)) {
            pageDefs.add(defKey)
            Deferred.doneUnsafe(gate, Exit.succeed(true))
            return
          }
          if (Cause.hasInterruptsOnly(exit.cause)) {
            // Let concurrent followers retry registration instead of propagating this caller's interruption.
            Deferred.doneUnsafe(gate, Exit.succeed(false))
            return yield* Effect.failCause(exit.cause)
          }
          Deferred.doneUnsafe(gate, Exit.failCause(exit.cause))
          return yield* Effect.failCause(exit.cause)
        }
      })
    )

  const isEntryPending = (entry: Runtime.HeldRequestEntry): boolean =>
    pending.includes(entry) &&
    !Deferred.isDoneUnsafe(entry.decision) &&
    !Deferred.isDoneUnsafe(entry.released)

  const snapshotPending = (page?: Page.Page | undefined): ReadonlyArray<Runtime.HeldRequestEntry> =>
    page === undefined ? pending.slice() : pending.filter((entry) => entry.page === page)

  const clearPreKept = (page: Page.Page, defKey: object): void => {
    const pageCounts = preKeptCountsByPage.get(page)
    if (pageCounts !== undefined) {
      pageCounts.delete(defKey)
      if (pageCounts.size === 0) {
        preKeptCountsByPage.delete(page)
      }
    }
  }

  const notifyWaiters = (): Effect.Effect<void> => TxRef.update(stateVersion, (n) => n + 1)

  const waitEntrySettled = (entry: Runtime.HeldRequestEntry, action: Intercept.Action): Effect.Effect<void> =>
    Deferred.await(entry.released).pipe(
      Effect.andThen(
        Effect.suspend(() =>
          action._tag !== "Fallback" &&
            entry.handlerFiber !== undefined &&
            entry.handlerFiber !== Fiber.getCurrent()
            ? Effect.asVoid(Fiber.await(entry.handlerFiber))
            : Effect.void
        )
      )
    )

  const releaseMatching = (predicate: (entry: Runtime.HeldRequestEntry) => boolean): Effect.Effect<void> =>
    Effect.suspend(() => {
      const remaining: Array<Runtime.HeldRequestEntry> = []
      let writeIdx = 0
      for (let i = 0; i < pending.length; i++) {
        const entry = pending[i]
        if (predicate(entry)) {
          remaining.push(entry)
        } else {
          pending[writeIdx++] = entry
        }
      }
      pending.length = writeIdx
      if (remaining.length === 0) return Effect.void
      const abortAction = Intercept.abort("aborted")
      return Effect.forEach(remaining, (entry) => Deferred.succeed(entry.decision, abortAction), {
        discard: true
      }).pipe(
        Effect.andThen(notifyWaiters()),
        Effect.andThen(
          Effect.forEach(remaining, (entry) => waitEntrySettled(entry, abortAction), {
            concurrency: "unbounded",
            discard: true
          }).pipe(Effect.timeoutOption("2 seconds"), Effect.asVoid)
        )
      )
    })

  const waitWithTimeout = <A, E>(
    check: () => Option.Option<A>,
    timeoutInput: Duration.Input | undefined,
    onTimeout: (duration: Duration.Duration) => Effect.Effect<A, E>,
    restore?: Runtime.Restore | undefined
  ): Effect.Effect<A, E> =>
    Effect.flatMap(Effect.context<never>(), (ctx) => {
      const ambient = Context.get(ctx, InternalErrors.DefaultTimeout)
      const browserTimeout = Option.match(Context.getOption(ctx, Page.Page), {
        onNone: () => fallbackTimeout,
        onSome: (page) => InternalDrivers.getPageDriver(page).defaultTimeout
      })
      const timeout = timeoutInput !== undefined
        ? Duration.fromInputUnsafe(timeoutInput)
        : ambient ?? browserTimeout ?? DEFAULT_NETWORK_TIMEOUT

      const immediate = check()
      if (Option.isSome(immediate)) return Effect.succeed(immediate.value)
      if (Duration.isZero(timeout)) return onTimeout(timeout)

      // Purely synchronous read+check inside Effect.tx cannot interleave mid-attempt on JS's
      // single thread, so check() only mutates (e.g. claiming `inspecting`) when returning Some.
      const wait: Effect.Effect<A> = Effect.tx(
        Effect.flatMap(TxRef.get(stateVersion), () => {
          const found = check()
          return Option.isSome(found) ? Effect.succeed(found.value) : Effect.txRetry
        })
      )
      const awaitInterruptibly = <X, Y>(eff: Effect.Effect<X, Y>): Effect.Effect<X, Y> =>
        restore !== undefined ? restore(eff) : eff
      if (Duration.equals(timeout, Duration.infinity)) {
        return awaitInterruptibly(wait)
      }
      return Effect.flatMap(
        awaitInterruptibly(Effect.timeoutOption(wait, timeout)),
        (woke) => {
          if (Option.isSome(woke)) return Effect.succeed(woke.value)
          const finalCheck = check()
          return Option.isSome(finalCheck) ? Effect.succeed(finalCheck.value) : onTimeout(timeout)
        }
      )
    })

  return {
    hold: (defKey, defName, matcher) =>
      Effect.flatMap(
        Page.Page,
        (page) =>
          deduplicateRegistration(page, defKey, heldDefsByPage, heldInFlightByPage, (pageDefs) =>
            Effect.gen(function*() {
              const scope = getPageScope(page)
              const resolvedMatcher = resolveMatcherForPage(defKey, matcher, page)
              const cleanupHeld = () => {
                if (pageDefs.delete(defKey)) {
                  clearPreKept(page, defKey)
                }
              }
              yield* InternalDrivers.getPageDriver(page).addRoute(
                Intercept.route(resolvedMatcher, (request) =>
                  Effect.gen(function*() {
                    if (releasedAll) {
                      return Intercept.fallback()
                    }
                    const decision = yield* Deferred.make<Intercept.Action>()
                    const released = yield* Deferred.make<void>()
                    const pageCounts = preKeptCountsByPage.get(page)
                    const preKept = pageCounts?.get(defKey) ?? 0
                    let kept = false
                    if (preKept > 0 && pageCounts !== undefined) {
                      kept = true
                      if (preKept === 1) {
                        pageCounts.delete(defKey)
                        if (pageCounts.size === 0) {
                          preKeptCountsByPage.delete(page)
                        }
                      } else {
                        pageCounts.set(defKey, preKept - 1)
                      }
                    }
                    const entry: Runtime.HeldRequestEntry = {
                      id: nextId++,
                      defName,
                      defKey,
                      page,
                      request,
                      decision,
                      released,
                      handlerFiber: Fiber.getCurrent(),
                      inspected: false,
                      inspecting: false,
                      resolving: false,
                      kept
                    }
                    return yield* Effect.suspend(() => {
                      pending.push(entry)
                      return notifyWaiters().pipe(
                        Effect.andThen(Deferred.await(decision))
                      )
                    }).pipe(
                      Effect.onInterrupt(() =>
                        Effect.suspend(() => {
                          const idx = pending.indexOf(entry)
                          if (idx !== -1) {
                            pending.splice(idx, 1)
                            return notifyWaiters()
                          }
                          return Effect.void
                        })
                      ),
                      Effect.ensuring(Deferred.succeed(released, undefined))
                    )
                  }))
              ).pipe(
                Scope.provide(scope),
                Effect.tap(() =>
                  Scope.addFinalizer(
                    scope,
                    Effect.suspend(() => {
                      cleanupHeld()
                      return releaseMatching((entry) => entry.page === page && entry.defKey === defKey)
                    })
                  )
                ),
                Effect.onError(() => Effect.sync(cleanupHeld))
              )
            }))
      ),

    mock: (route) =>
      Effect.flatMap(
        Page.Page,
        (page) => InternalDrivers.getPageDriver(page).addRoute(route).pipe(Scope.provide(getPageScope(page)))
      ),

    record: (defKey, defName, matcher) =>
      Effect.flatMap(
        Page.Page,
        (page) =>
          deduplicateRegistration(page, defKey, recordedDefsByPage, recordedInFlightByPage, (pageDefs) =>
            Effect.gen(function*() {
              const scope = getPageScope(page)
              const resolvedMatcher = resolveMatcherForPage(defKey, matcher, page)
              let counted = false
              const cleanup = () => {
                pageDefs.delete(defKey)
                if (counted) {
                  counted = false
                  const next = (recordedDefCounts.get(defKey) ?? 1) - 1
                  if (next <= 0) {
                    recordedDefCounts.delete(defKey)
                  } else {
                    recordedDefCounts.set(defKey, next)
                  }
                }
              }
              yield* InternalDrivers.getPageDriver(page).addRoute(
                Intercept.route(resolvedMatcher, (request) =>
                  Effect.suspend(() => {
                    recorded.push({ defKey, defName, page, request, inspected: false, inspecting: false })
                    return notifyWaiters().pipe(Effect.as(Intercept.fallback()))
                  }))
              ).pipe(
                Scope.provide(scope),
                Effect.tap(() => {
                  counted = true
                  recordedDefCounts.set(defKey, (recordedDefCounts.get(defKey) ?? 0) + 1)
                  return Scope.addFinalizer(scope, Effect.sync(cleanup))
                }),
                Effect.onError(() =>
                  Effect.sync(cleanup)
                )
              )
            }))
      ),

    keepPending: (targets, currentPage) => {
      const pageDefs = heldDefsByPage.get(currentPage)
      for (const target of targets) {
        if (target._tag === "Entry") {
          if (!isEntryPending(target.entry)) {
            return {
              expected: `pending held request ${target.entry.defName}`,
              actual: `${Runtime.formatHeldRequest(target.entry)} was already resolved, aborted, or closed`
            }
          }
        } else {
          const isHeld = pageDefs?.has(target.defKey) === true
          const hasPending = pending.some((entry) => entry.defKey === target.defKey && entry.page === currentPage)
          if (!isHeld && !hasPending) {
            return {
              expected: `held or pending request ${target.defName}`,
              actual: `${target.defName} is not held on the current page and has no pending requests on it`
            }
          }
        }
      }
      for (const target of targets) {
        if (target._tag === "Entry") {
          target.entry.kept = true
        } else {
          const matchingOnPage = pending.filter((entry) =>
            entry.defKey === target.defKey && entry.page === currentPage && !entry.kept
          )
          if (matchingOnPage.length > 0) {
            for (const entry of matchingOnPage) {
              entry.kept = true
            }
          } else if (
            !pending.some((entry) => entry.defKey === target.defKey && entry.page === currentPage && entry.kept)
          ) {
            let pageCounts = preKeptCountsByPage.get(currentPage)
            if (pageCounts === undefined) {
              pageCounts = new Map()
              preKeptCountsByPage.set(currentPage, pageCounts)
            }
            pageCounts.set(target.defKey, (pageCounts.get(target.defKey) ?? 0) + 1)
          }
        }
      }
      return undefined
    },

    claimEntry: (entry) => {
      if (!isEntryPending(entry)) return "settled"
      if (entry.resolving) return "resolving"
      entry.resolving = true
      return "claimed"
    },

    getUnkeptPending: (predicate) =>
      pending.filter((entry) => !entry.kept && (predicate === undefined || predicate(entry))),

    waitForNext: (defKey, defName, options) =>
      waitWithTimeout(
        () => {
          const includeInspected = options?.includeInspected === true
          const claim = options?.claim
          const targetPage = options?.page
          const match = pending.find((entry) => {
            if (entry.defKey !== defKey) return false
            if (targetPage !== undefined && entry.page !== targetPage) return false
            if (claim === "resolve") return !entry.resolving
            if (claim === "inspect") return !entry.inspected && !entry.inspecting
            return includeInspected || !entry.inspected
          })
          if (match === undefined) return Option.none()
          if (claim === "resolve") match.resolving = true
          if (claim === "inspect") match.inspecting = true
          return Option.some(match)
        },
        options?.timeout,
        (timeout) =>
          Effect.fail(
            InternalErrors.fromReason(
              new BrowserError.TimeoutError({
                operation: `Network.waitFor(${defName})`,
                duration: Duration.format(timeout)
              })
            )
          ),
        options?.restore
      ),

    waitForNextRecorded: (defKey, timeout, restore) =>
      Effect.flatMap(Effect.context<never>(), (ctx) => {
        const currentPage = Option.getOrUndefined(Context.getOption(ctx, Page.Page))
        const isRecorded = currentPage !== undefined
          ? recordedDefsByPage.get(currentPage)?.has(defKey) === true
          : (recordedDefCounts.get(defKey) ?? 0) > 0
        if (!isRecorded) {
          return Effect.succeed<Runtime.RecordedWaitResult>({ _tag: "NotRecorded" })
        }
        return waitWithTimeout(
          () => {
            const match = recorded.find((entry) =>
              entry.defKey === defKey &&
              !entry.inspected &&
              !entry.inspecting &&
              (currentPage === undefined || entry.page === currentPage)
            )
            if (match === undefined) return Option.none()
            match.inspecting = true
            return Option.some<Runtime.RecordedWaitResult>({ _tag: "Found", entry: match })
          },
          timeout,
          (duration) =>
            Effect.succeed<Runtime.RecordedWaitResult>({
              _tag: "TimedOut",
              duration,
              recorded: currentPage === undefined
                ? recorded.slice()
                : recorded.filter((entry) => entry.page === currentPage)
            }),
          restore
        )
      }),

    getRecorded: (defKey, page) =>
      recorded.filter((entry) =>
        (defKey === undefined || entry.defKey === defKey) &&
        (page === undefined || entry.page === page)
      ),

    waitForPending: (predicate, timeoutInput, restore, page) =>
      waitWithTimeout(
        () => {
          const current = snapshotPending(page)
          return predicate(current)
            ? Option.some<Runtime.PendingWaitResult>({
              pending: current,
              timedOut: Option.none()
            })
            : Option.none()
        },
        timeoutInput,
        (timeout) =>
          Effect.succeed<Runtime.PendingWaitResult>({
            pending: snapshotPending(page),
            timedOut: Option.some(timeout)
          }),
        restore
      ),

    getPending: snapshotPending,

    notifyWaiters,

    removeAndResolve: Effect.fnUntraced(function*(entry, action) {
      const idx = pending.indexOf(entry)
      if (idx === -1 || Deferred.isDoneUnsafe(entry.released)) {
        if (idx !== -1) {
          pending.splice(idx, 1)
          yield* notifyWaiters()
        }
        return false
      }
      pending.splice(idx, 1)
      const settled = yield* Deferred.succeed(entry.decision, action)
      yield* notifyWaiters()
      if (settled) {
        yield* waitEntrySettled(entry, action)
      }
      return settled
    }),

    releaseAll: Effect.suspend(() => {
      releasedAll = true
      preKeptCountsByPage = new WeakMap()
      return releaseMatching(() => true)
    })
  }
}

const decodeMatchedRequest = Effect.fnUntraced(function*<Body, R>(
  def: Network.RequestDef<Body, R, any, any>,
  request: Intercept.InterceptedRequest,
  assertionName: string
): Effect.fn.Return<Network.MatchedRequest<Body>, Expect.AssertionError, R> {
  const searchParams = yield* Effect.try(() => new URL(request.url).searchParams).pipe(
    Effect.orElseSucceed(() => new URLSearchParams())
  )

  if (def.bodySchema === undefined) {
    return {
      request,
      url: request.url,
      method: request.method,
      headers: request.headers,
      searchParams,
      body: request.postData as Body
    }
  }

  if (Option.isNone(request.postData)) {
    return yield* Effect.fail(
      new Expect.AssertionError({
        assertion: assertionName,
        expected: `JSON request body matching schema for ${def.name}`,
        actual: "empty request body (none)"
      })
    )
  }

  const postData = request.postData.value
  const parsed = yield* Effect.try({
    try: () => JSON.parse(postData),
    catch: (err) =>
      new Expect.AssertionError({
        assertion: assertionName,
        expected: `valid JSON request body for ${def.name}`,
        actual: JSON.stringify(postData),
        cause: err
      })
  })

  const decoded = yield* InternalJs.decodeWithJsonSchema(def.bodySchema)(parsed).pipe(
    Effect.mapError((err) =>
      new Expect.AssertionError({
        assertion: assertionName,
        expected: `request body matching schema for ${def.name}`,
        actual: err.message,
        cause: err
      })
    )
  ) as Effect.Effect<Body, Expect.AssertionError, R>

  return {
    request,
    url: request.url,
    method: request.method,
    headers: request.headers,
    searchParams,
    body: decoded
  }
})

const encodeResponseBody = <Response, REnc>(
  def: Network.RequestDef<any, any, Response, REnc>,
  data: Response
): Effect.Effect<unknown, Expect.AssertionError, REnc> => {
  if (def.responseSchema === undefined) {
    return Effect.succeed(data)
  }
  return Schema.encodeEffect(Schema.toCodecJson(def.responseSchema))(data).pipe(
    Effect.mapError((err) =>
      new Expect.AssertionError({
        assertion: "Network.fulfillJson",
        expected: `response body matching schema for ${def.name}`,
        actual: err.message,
        cause: err
      })
    )
  ) as Effect.Effect<unknown, Expect.AssertionError, REnc>
}

const buildJsonFulfillAction = <Response, REnc>(
  def: Network.RequestDef<any, any, Response, REnc>,
  data: Response,
  options?: Intercept.ResponseOptions | undefined
): Effect.Effect<Intercept.FulfillAction, Expect.AssertionError, REnc> =>
  Effect.flatMap(encodeResponseBody(def, data), (encoded) =>
    Intercept.json(encoded, options).pipe(
      Effect.mapError((err) =>
        new Expect.AssertionError({
          assertion: "Network.fulfillJson",
          expected: `JSON-serializable response body for ${def.name}`,
          actual: Runtime.formatUnknown(err),
          cause: err
        })
      )
    ))

const evalCallback = <Body, A, E, R>(
  assertionName: string,
  expected: string,
  matched: Network.MatchedRequest<Body>,
  fn: (request: Network.MatchedRequest<Body>) => A | Effect.Effect<A, E, R>
): Effect.Effect<A, Expect.AssertionError | E, R> =>
  Effect.suspend(() => {
    const result = fn(matched)
    return Effect.isEffect(result) ? result : Effect.succeed(result)
  }).pipe(
    Effect.catchDefect((err) =>
      Effect.fail(
        new Expect.AssertionError({
          assertion: assertionName,
          expected,
          actual: Runtime.formatUnknown(err),
          cause: err
        })
      )
    )
  )

const PROMISE_NETWORK_CHECK_ERROR = "Network check callback must not return a Promise; return void or an Effect instead"

const runCheck = <Body, E, R>(
  assertionName: string,
  defName: string,
  matched: Network.MatchedRequest<Body>,
  check?: ((request: Network.MatchedRequest<Body>) => unknown) | undefined
): Effect.Effect<void, Expect.AssertionError | E, R> =>
  check === undefined
    ? Effect.void
    : Effect.suspend(() => {
      const result = check(matched)
      const directRejected = Runtime.rejectThenable(result, PROMISE_NETWORK_CHECK_ERROR)
      if (directRejected !== undefined) return directRejected
      if (Effect.isEffect(result)) {
        return Effect.flatMap(result as Effect.Effect<unknown, E, R>, (value) => {
          const yieldedRejected = Runtime.rejectThenable(value, PROMISE_NETWORK_CHECK_ERROR)
          return yieldedRejected !== undefined ? yieldedRejected : Effect.void
        })
      }
      return Effect.void
    }).pipe(
      Effect.catchDefect((err) =>
        Effect.fail(
          new Expect.AssertionError({
            assertion: assertionName,
            expected: `request check for ${defName} to pass`,
            actual: Runtime.formatUnknown(err),
            cause: err
          })
        )
      )
    )

const parseCheckOrOptions = (
  checkOrOptions:
    | ((request: Network.MatchedRequest<any>) => void | Effect.Effect<void, any, any>)
    | {
      readonly check?: ((request: Network.MatchedRequest<any>) => void | Effect.Effect<void, any, any>) | undefined
      readonly timeout?: Duration.Input | undefined
      readonly includeKept?: boolean | undefined
    }
    | undefined
): {
  readonly check: ((request: Network.MatchedRequest<any>) => void | Effect.Effect<void, any, any>) | undefined
  readonly timeout: Duration.Input | undefined
  readonly includeKept: boolean
} =>
  typeof checkOrOptions === "function"
    ? { check: checkOrOptions, timeout: undefined, includeKept: false }
    : {
      check: checkOrOptions?.check,
      timeout: checkOrOptions?.timeout,
      includeKept: checkOrOptions?.includeKept === true
    }

const partitionPending = (
  entries: ReadonlyArray<Runtime.HeldRequestEntry>,
  includeKept: boolean
): {
  readonly visible: ReadonlyArray<Runtime.HeldRequestEntry>
  readonly kept: ReadonlyArray<Runtime.HeldRequestEntry>
} => {
  if (includeKept) return { visible: entries, kept: [] }
  const visible: Array<Runtime.HeldRequestEntry> = []
  const kept: Array<Runtime.HeldRequestEntry> = []
  for (const entry of entries) {
    if (entry.kept) {
      kept.push(entry)
    } else {
      visible.push(entry)
    }
  }
  return { visible, kept }
}

/** @internal */
export const formatEntries = (
  entries: ReadonlyArray<{ readonly defName: string; readonly request: Intercept.InterceptedRequest }>
): string => entries.length === 0 ? "none" : entries.map(Runtime.formatHeldRequest).join(", ")

const formatEntriesWithKept = (
  visible: ReadonlyArray<Runtime.HeldRequestEntry>,
  kept: ReadonlyArray<Runtime.HeldRequestEntry>
): string => {
  const base = formatEntries(visible)
  return kept.length > 0 ? `${base} (kept: ${formatEntries(kept)})` : base
}

/** @internal */
export type RunStep = <A, E, R>(
  effect: Effect.Effect<A, E, R>,
  label: string | undefined,
  site: Error
) => Effect.Effect<A, Play.PlayError, Exclude<R, Page.Page | Frame.Frame>>

const targetLabel = (target: Network.RequestDef<any, any, any, any> | Network.HeldRequest<any, any, any>): string =>
  Network.isHeldRequest(target) ? heldRequestMeta.get(target)?.def.name ?? "HeldRequest" : target.name

/** @internal */
export const makePlayNetwork = (
  runStep: RunStep,
  rt: Runtime.PlayRuntime,
  page: Page.Page
): Play.PlayNetwork => {
  const getOwnedMeta = (
    target: Network.HeldRequest<any, any, any>,
    assertionName: string
  ): Effect.Effect<HeldRequestMeta, Expect.AssertionError> => {
    const meta = heldRequestMeta.get(target)
    if (meta === undefined || meta.controller !== rt.network) {
      return Effect.fail(
        new Expect.AssertionError({
          assertion: assertionName,
          expected: "held request belonging to this Play",
          actual: meta !== undefined
            ? `${Runtime.formatHeldRequest(meta.entry)} belongs to a different Play`
            : "invalid or foreign HeldRequest handle"
        })
      )
    }
    return Effect.succeed(meta)
  }

  const resolveClaimedEntry = <EAction, RAction>(
    assertionName: string,
    defName: string,
    entry: Runtime.HeldRequestEntry,
    computeAction: Effect.Effect<Intercept.Action, EAction, RAction>,
    restore: Runtime.Restore
  ): Effect.Effect<void, Expect.AssertionError | EAction, RAction> =>
    Effect.gen(function*() {
      const decisionExit = yield* Effect.exit(restore(computeAction))
      if (Exit.isFailure(decisionExit)) {
        entry.resolving = false
        yield* rt.network.notifyWaiters()
        return yield* Effect.failCause(decisionExit.cause)
      }
      const resolved = yield* rt.network.removeAndResolve(entry, decisionExit.value)
      if (!resolved) {
        return yield* Effect.fail(
          new Expect.AssertionError({
            assertion: assertionName,
            expected: `held request ${defName} to resolve`,
            actual: `${Runtime.formatHeldRequest(entry)} was closed or aborted before resolution`
          })
        )
      }
    })

  const resolveDef = <Body, RDef, EAction, RAction>(
    assertionName: string,
    def: Network.RequestDef<Body, RDef, any, any>,
    action:
      | Intercept.Action
      | ((matched: Network.MatchedRequest<Body>) => Effect.Effect<Intercept.Action, EAction, RAction>),
    timeout?: Duration.Input | undefined
  ): Effect.Effect<
    void,
    Expect.AssertionError | BrowserError.BrowserError | EAction,
    RDef | RAction
  > =>
    Effect.uninterruptibleMask((restore) =>
      Effect.gen(function*() {
        const entry = yield* rt.network.waitForNext(def, def.name, {
          page,
          timeout,
          includeInspected: true,
          claim: "resolve",
          restore
        }).pipe(
          Effect.mapError((err) =>
            new Expect.AssertionError({
              assertion: assertionName,
              expected: `held request ${def.name} to resolve`,
              actual: `${err.message} (pending: ${formatEntries(rt.network.getPending(page))})`,
              cause: err
            })
          )
        )
        const computeAction = typeof action === "function"
          ? Effect.flatMap(decodeMatchedRequest(def, entry.request, assertionName), action)
          : Effect.succeed(action)
        return yield* resolveClaimedEntry(assertionName, def.name, entry, computeAction, restore)
      })
    )

  const resolveHeld = <EAction, RAction>(
    assertionName: string,
    target: Network.HeldRequest<any, any, any>,
    makeAction: (meta: HeldRequestMeta) => Effect.Effect<Intercept.Action, EAction, RAction>
  ): Effect.Effect<void, Expect.AssertionError | EAction, RAction> =>
    Effect.uninterruptibleMask((restore) =>
      Effect.gen(function*() {
        const meta = yield* getOwnedMeta(target, assertionName)
        const status = rt.network.claimEntry(meta.entry)
        if (status === "settled") {
          return yield* Effect.fail(
            new Expect.AssertionError({
              assertion: assertionName,
              expected: `held request ${meta.def.name} to resolve`,
              actual: `${Runtime.formatHeldRequest(meta.entry)} was already resolved, aborted, or closed`
            })
          )
        }
        if (status === "resolving") {
          return yield* Effect.fail(
            new Expect.AssertionError({
              assertion: assertionName,
              expected: `held request ${meta.def.name} to resolve`,
              actual: `${Runtime.formatHeldRequest(meta.entry)} is already being resolved`
            })
          )
        }
        return yield* resolveClaimedEntry(assertionName, meta.def.name, meta.entry, makeAction(meta), restore)
      })
    )

  const network: Play.PlayNetwork = {
    get pending() {
      return rt.network.getPending(page).map((entry) => ({
        name: entry.defName,
        request: entry.request,
        kept: entry.kept
      }))
    },

    hold(...defs) {
      const site = Runtime.callSite(network.hold)
      // Register in reverse order so earlier defs take precedence over later defs
      // (matching `routes: [Specific, Broad]` declaration order under LIFO route evaluation).
      const ordered = defs.length > 1 ? [...defs].reverse() : defs
      return runStep(
        Effect.forEach(ordered, (def) => rt.network.hold(def, def.name, def.matcher), { discard: true }),
        `Network.hold(${defs.map((d) => d.name).join(", ")})`,
        site
      )
    },

    record(...defs) {
      const site = Runtime.callSite(network.record)
      return runStep(
        Effect.forEach(defs, (def) => rt.network.record(def, def.name, def.matcher), { discard: true }),
        `Network.record(${defs.map((d) => d.name).join(", ")})`,
        site
      )
    },

    mock(route) {
      const site = Runtime.callSite(network.mock)
      return runStep(rt.network.mock(route), "Network.mock", site)
    },

    keepPending(...targets) {
      const site = Runtime.callSite(network.keepPending)
      return runStep(
        Effect.gen(function*() {
          const resolvedTargets: Array<Runtime.KeepPendingTarget> = []
          for (const target of targets) {
            if (Network.isHeldRequest(target)) {
              const meta = yield* getOwnedMeta(target, "Network.keepPending")
              resolvedTargets.push({ _tag: "Entry", entry: meta.entry })
            } else {
              resolvedTargets.push({ _tag: "Def", defKey: target, defName: target.name })
            }
          }
          const invalid = rt.network.keepPending(resolvedTargets, page)
          if (invalid !== undefined) {
            return yield* Effect.fail(
              new Expect.AssertionError({
                assertion: "Network.keepPending",
                expected: invalid.expected,
                actual: invalid.actual
              })
            )
          }
          yield* rt.network.notifyWaiters()
        }),
        `Network.keepPending(${targets.map(targetLabel).join(", ")})`,
        site
      )
    },

    expect(def: Network.RequestDef<any, any, any, any>, checkOrOptions?: any): any {
      const site = Runtime.callSite(network.expect)
      const { check, timeout } = parseCheckOrOptions(checkOrOptions)
      return runStep(
        Effect.uninterruptibleMask((restore) =>
          Effect.gen(function*() {
            const entry = yield* rt.network.waitForNext(def, def.name, {
              page,
              timeout,
              claim: "inspect",
              restore
            }).pipe(
              Effect.mapError((err) =>
                new Expect.AssertionError({
                  assertion: "Network.expect",
                  expected: `held request ${def.name}`,
                  actual: `${err.message} (pending: ${formatEntries(rt.network.getPending(page))})`,
                  cause: err
                })
              )
            )
            const checkExit = yield* Effect.exit(
              restore(
                Effect.gen(function*() {
                  const matched = yield* decodeMatchedRequest(def, entry.request, "Network.expect")
                  yield* runCheck("Network.expect", def.name, matched, check)
                  return matched
                })
              )
            )
            if (Exit.isFailure(checkExit)) {
              entry.inspecting = false
              yield* rt.network.notifyWaiters()
              return yield* Effect.failCause(checkExit.cause)
            }
            entry.inspected = true
            entry.inspecting = false
            yield* rt.network.notifyWaiters()
            return makeHeldRequest(rt.network, entry, def, checkExit.value)
          })
        ),
        `Network.expect(${def.name})`,
        site
      )
    },

    expectExact(defOrDefs: any, checkOrOptions?: any): any {
      const site = Runtime.callSite(network.expectExact)
      if (Array.isArray(defOrDefs)) {
        const defs = defOrDefs as ReadonlyArray<Network.RequestDef<any, any, any, any>>
        const options = checkOrOptions as {
          readonly timeout?: Duration.Input | undefined
          readonly includeKept?: boolean | undefined
        } | undefined
        const includeKept = options?.includeKept === true
        const label = `Network.expectExact([${defs.map((d) => d.name).join(", ")}])`

        const expectedCounts = new Map<
          object,
          { readonly def: Network.RequestDef<any, any, any, any>; count: number }
        >()
        for (const def of defs) {
          const existing = expectedCounts.get(def)
          if (existing !== undefined) {
            existing.count += 1
          } else {
            expectedCounts.set(def, { def, count: 1 })
          }
        }

        const isReadyOrViolated = (pendingEntries: ReadonlyArray<Runtime.HeldRequestEntry>): boolean => {
          const visible = includeKept ? pendingEntries : pendingEntries.filter((entry) => !entry.kept)
          const actualCounts = new Map<object, number>()
          for (const entry of visible) {
            const nextCount = (actualCounts.get(entry.defKey) ?? 0) + 1
            actualCounts.set(entry.defKey, nextCount)
            const expected = expectedCounts.get(entry.defKey)
            if (expected === undefined || nextCount > expected.count) {
              return true
            }
          }
          if (visible.length < defs.length) return false
          for (const [key, { count }] of expectedCounts) {
            if ((actualCounts.get(key) ?? 0) < count) return false
          }
          return true
        }

        return runStep(
          Effect.gen(function*() {
            const waitResult = yield* rt.network.waitForPending(isReadyOrViolated, options?.timeout, undefined, page)
            if (Option.isNone(waitResult.timedOut) && defs.length > 0) {
              yield* Effect.yieldNow
            }
            const { kept, visible } = partitionPending(rt.network.getPending(page), includeKept)
            const actualCounts = new Map<object, number>()
            for (const entry of visible) {
              actualCounts.set(entry.defKey, (actualCounts.get(entry.defKey) ?? 0) + 1)
            }
            const exactMatch = visible.length === defs.length &&
              Array.from(expectedCounts.entries()).every(([key, { count }]) => actualCounts.get(key) === count)
            if (!exactMatch) {
              return yield* Effect.fail(
                new Expect.AssertionError({
                  assertion: "Network.expectExact",
                  expected: defs.length === 0 ? "no held requests" : `[${defs.map((d) => d.name).join(", ")}]`,
                  actual: formatEntriesWithKept(visible, kept),
                  ...(Option.isSome(waitResult.timedOut)
                    ? { duration: Duration.format(waitResult.timedOut.value) }
                    : {})
                })
              )
            }
          }),
          label,
          site
        )
      }

      const def = defOrDefs as Network.RequestDef<any, any, any, any>
      const { check, includeKept, timeout } = parseCheckOrOptions(checkOrOptions)
      return runStep(
        Effect.uninterruptibleMask((restore) =>
          Effect.gen(function*() {
            const waitResult = yield* rt.network.waitForPending(
              (entries) => {
                const candidate = includeKept ? entries : entries.filter((entry) => !entry.kept)
                if (candidate.length === 0) return false
                return candidate.length > 1 || candidate[0].defKey !== def || !candidate[0].inspecting
              },
              timeout,
              restore,
              page
            )
            if (Option.isNone(waitResult.timedOut)) {
              yield* restore(Effect.yieldNow)
            }
            const { kept, visible } = partitionPending(rt.network.getPending(page), includeKept)
            if (visible.length !== 1 || visible[0].defKey !== def || visible[0].inspecting) {
              return yield* Effect.fail(
                new Expect.AssertionError({
                  assertion: "Network.expectExact",
                  expected: `exact single held request ${def.name}`,
                  actual: visible.length === 1 && visible[0].defKey === def && visible[0].inspecting
                    ? `${def.name} is already being inspected by another expectation`
                    : formatEntriesWithKept(visible, kept),
                  ...(Option.isSome(waitResult.timedOut)
                    ? { duration: Duration.format(waitResult.timedOut.value) }
                    : {})
                })
              )
            }
            const entry = visible[0]
            entry.inspecting = true
            const checkExit = yield* Effect.exit(
              restore(
                Effect.gen(function*() {
                  const matched = yield* decodeMatchedRequest(def, entry.request, "Network.expectExact")
                  yield* runCheck("Network.expectExact", def.name, matched, check)
                  return matched
                })
              )
            )
            if (Exit.isFailure(checkExit)) {
              entry.inspecting = false
              yield* rt.network.notifyWaiters()
              return yield* Effect.failCause(checkExit.cause)
            }
            entry.inspected = true
            entry.inspecting = false
            yield* rt.network.notifyWaiters()
            return makeHeldRequest(rt.network, entry, def, checkExit.value)
          })
        ),
        `Network.expectExact(${def.name})`,
        site
      )
    },

    expectRecorded(def: Network.RequestDef<any, any, any, any>, checkOrOptions?: any): any {
      const site = Runtime.callSite(network.expectRecorded)
      const { check, timeout } = parseCheckOrOptions(checkOrOptions)
      return runStep(
        Effect.uninterruptibleMask((restore) =>
          Effect.gen(function*() {
            const waitResult = yield* rt.network.waitForNextRecorded(def, timeout, restore)
            if (waitResult._tag === "NotRecorded") {
              return yield* Effect.fail(
                new Expect.AssertionError({
                  assertion: "Network.expectRecorded",
                  expected: `recorded request ${def.name}`,
                  actual:
                    `${def.name} is not being recorded on the current page; call play.network.record(${def.name}) first`
                })
              )
            }
            if (waitResult._tag === "TimedOut") {
              const duration = Duration.format(waitResult.duration)
              return yield* Effect.fail(
                new Expect.AssertionError({
                  assertion: "Network.expectRecorded",
                  expected: `recorded request ${def.name}`,
                  actual: `timed out after ${duration} (recorded: ${formatEntries(waitResult.recorded)})`,
                  duration
                })
              )
            }
            const entry = waitResult.entry
            const checkExit = yield* Effect.exit(
              restore(
                Effect.gen(function*() {
                  const matched = yield* decodeMatchedRequest(def, entry.request, "Network.expectRecorded")
                  yield* runCheck("Network.expectRecorded", def.name, matched, check)
                  return matched
                })
              )
            )
            if (Exit.isFailure(checkExit)) {
              entry.inspecting = false
              yield* rt.network.notifyWaiters()
              return yield* Effect.failCause(checkExit.cause)
            }
            entry.inspected = true
            entry.inspecting = false
            return checkExit.value
          })
        ),
        `Network.expectRecorded(${def.name})`,
        site
      )
    },

    recorded(def) {
      const site = Runtime.callSite(network.recorded)
      return runStep(
        Effect.suspend(() =>
          Effect.forEach(
            rt.network.getRecorded(def, page),
            (entry) => decodeMatchedRequest(def, entry.request, "Network.recorded")
          )
        ),
        `Network.recorded(${def.name})`,
        site
      )
    },

    resolve(
      target: Network.RequestDef<any, any, any, any> | Network.HeldRequest<any, any, any>,
      action: any,
      options?: any
    ): any {
      const site = Runtime.callSite(network.resolve)
      if (Network.isHeldRequest(target)) {
        return runStep(
          resolveHeld("Network.resolve", target, (meta) =>
            typeof action === "function"
              ? evalCallback("Network.resolve", `action callback for ${meta.def.name} to succeed`, meta.matched, action)
              : Effect.succeed(action)),
          `Network.resolve(${targetLabel(target)})`,
          site
        )
      }
      return runStep(
        typeof action === "function"
          ? resolveDef(
            "Network.resolve",
            target,
            (matched) =>
              evalCallback("Network.resolve", `action callback for ${target.name} to succeed`, matched, action),
            options?.timeout
          )
          : resolveDef("Network.resolve", target, action, options?.timeout),
        `Network.resolve(${target.name})`,
        site
      )
    },

    fulfillJson(
      target: Network.RequestDef<any, any, any, any> | Network.HeldRequest<any, any, any>,
      data: unknown,
      options?: any
    ): any {
      const site = Runtime.callSite(network.fulfillJson)
      if (Network.isHeldRequest(target)) {
        return runStep(
          resolveHeld("Network.fulfillJson", target, (meta) =>
            typeof data === "function"
              ? Effect.flatMap(
                evalCallback(
                  "Network.fulfillJson",
                  `response callback for ${meta.def.name} to succeed`,
                  meta.matched,
                  data as (request: Network.MatchedRequest<any>) => unknown
                ),
                (payload) => buildJsonFulfillAction(meta.def, payload, options)
              )
              : buildJsonFulfillAction(meta.def, data, options)),
          `Network.fulfillJson(${targetLabel(target)}, status=${options?.status ?? 200})`,
          site
        )
      }
      return runStep(
        typeof data === "function"
          ? resolveDef(
            "Network.fulfillJson",
            target,
            (matched) =>
              Effect.flatMap(
                evalCallback(
                  "Network.fulfillJson",
                  `response callback for ${target.name} to succeed`,
                  matched,
                  data as (request: Network.MatchedRequest<any>) => unknown
                ),
                (payload) => buildJsonFulfillAction(target, payload, options)
              ),
            options?.timeout
          )
          : Effect.flatMap(
            Effect.suspend(() => buildJsonFulfillAction(target, data, options)),
            (action) => resolveDef("Network.fulfillJson", target, action, options?.timeout)
          ),
        `Network.fulfillJson(${target.name}, status=${options?.status ?? 200})`,
        site
      )
    },

    expectNone(options) {
      const site = Runtime.callSite(network.expectNone)
      const includeKept = options?.includeKept === true
      return runStep(
        Effect.suspend(() => {
          const { kept, visible } = partitionPending(rt.network.getPending(page), includeKept)
          if (visible.length === 0) return Effect.void
          return Effect.fail(
            new Expect.AssertionError({
              assertion: "Network.expectNone",
              expected: "no pending held requests",
              actual: formatEntriesWithKept(visible, kept)
            })
          )
        }),
        "Network.expectNone()",
        site
      )
    }
  }

  return network
}
