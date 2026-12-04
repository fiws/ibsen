import * as EffectClock from "effect/Clock"
import * as Context from "effect/Context"
import * as Deferred from "effect/Deferred"
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import * as Scope from "effect/Scope"
import * as BrowserError from "../../BrowserError.ts"
import type * as Frame from "../../Frame.ts"
import * as Intercept from "../../Intercept.ts"
import * as InternalDrivers from "../../internal/drivers.ts"
import * as InternalErrors from "../../internal/errors.ts"
import * as InternalJs from "../../internal/js.ts"
import * as Page from "../../Page.ts"
import * as Expect from "../Expect.ts"
import type * as Network from "../Network.ts"
import type * as Play from "../Play.ts"
import * as Runtime from "./runtime.ts"

const DEFAULT_NETWORK_TIMEOUT = Duration.seconds(5)

/** @internal */
export const makeNetworkController = (
  getPageScope: (page: Page.Page) => Scope.Scope,
  fallbackTimeout: Duration.Duration | undefined
): Runtime.NetworkController => {
  let nextId = 1
  const pending: Array<Runtime.HeldRequestEntry> = []
  const heldDefCounts = new Map<object, number>()
  const heldDefsByPage = new WeakMap<Page.Page, Set<object>>()
  const preKeptCounts = new Map<object, number>()
  const recordedDefCounts = new Map<object, number>()
  const recordedDefsByPage = new WeakMap<Page.Page, Set<object>>()
  const recorded: Array<Runtime.RecordedRequestEntry> = []
  const waiters = new Set<Deferred.Deferred<void>>()

  const notifyWaiters = (): Effect.Effect<void> =>
    Effect.suspend(() => {
      if (waiters.size === 0) return Effect.void
      const snapshot = Array.from(waiters)
      waiters.clear()
      return Effect.forEach(snapshot, (d) => Deferred.succeed(d, undefined), { discard: true })
    })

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
          })
        )
      )
    })

  const waitWithTimeout = <A, E>(
    check: () => Option.Option<A>,
    timeoutInput: Duration.Input | undefined,
    onTimeout: (duration: Duration.Duration) => Effect.Effect<A, E>,
    restore?: Runtime.Restore | undefined
  ): Effect.Effect<A, E> =>
    Effect.suspend(() =>
      Effect.flatMap(Effect.context<never>(), (ctx) => {
        const ambient = Context.get(ctx, InternalErrors.DefaultTimeout)
        const browserTimeout = Option.match(Context.getOption(ctx, Page.Page), {
          onNone: () => fallbackTimeout,
          onSome: (page) => InternalDrivers.getPageDriver(page).defaultTimeout
        })
        const timeout = timeoutInput !== undefined
          ? Duration.fromInputUnsafe(timeoutInput)
          : ambient ?? browserTimeout ?? DEFAULT_NETWORK_TIMEOUT
        const isInfinite = Duration.equals(timeout, Duration.infinity)
        const timeoutMs = isInfinite ? Infinity : Duration.toMillis(timeout)
        const awaitInterruptibly = <X, Y>(eff: Effect.Effect<X, Y>): Effect.Effect<X, Y> =>
          restore !== undefined ? restore(eff) : eff

        return Effect.flatMap(
          isInfinite ? Effect.succeed(0) : EffectClock.currentTimeMillis,
          (startMs) => {
            const loop: Effect.Effect<A, E> = Effect.suspend(() => {
              const found = check()
              if (Option.isSome(found)) return Effect.succeed(found.value)
              return Effect.gen(function*() {
                if (!isInfinite) {
                  const nowMs = yield* EffectClock.currentTimeMillis
                  const remainingMs = startMs + timeoutMs - nowMs
                  if (remainingMs <= 0) {
                    return yield* onTimeout(timeout)
                  }
                  const waiter = yield* Deferred.make<void>()
                  waiters.add(waiter)
                  const recheck = check()
                  if (Option.isSome(recheck)) {
                    waiters.delete(waiter)
                    return recheck.value
                  }
                  const woke = yield* awaitInterruptibly(
                    Effect.timeoutOption(Deferred.await(waiter), Duration.millis(remainingMs))
                  ).pipe(
                    Effect.onInterrupt(() =>
                      Effect.sync(() => {
                        waiters.delete(waiter)
                      })
                    )
                  )
                  if (Option.isNone(woke)) {
                    waiters.delete(waiter)
                    const finalCheck = check()
                    if (Option.isSome(finalCheck)) return finalCheck.value
                    return yield* onTimeout(timeout)
                  }
                  return yield* loop
                }

                const waiter = yield* Deferred.make<void>()
                waiters.add(waiter)
                const recheck = check()
                if (Option.isSome(recheck)) {
                  waiters.delete(waiter)
                  return recheck.value
                }
                yield* awaitInterruptibly(Deferred.await(waiter)).pipe(
                  Effect.onInterrupt(() =>
                    Effect.sync(() => {
                      waiters.delete(waiter)
                    })
                  )
                )
                return yield* loop
              })
            })
            return loop
          }
        )
      })
    )

  return {
    hold: (defKey, defName, matcher) =>
      Effect.flatMap(Page.Page, (page) => {
        let pageDefs = heldDefsByPage.get(page)
        if (pageDefs === undefined) {
          pageDefs = new Set()
          heldDefsByPage.set(page, pageDefs)
        }
        if (pageDefs.has(defKey)) return Effect.void
        const scope = getPageScope(page)
        pageDefs.add(defKey)
        heldDefCounts.set(defKey, (heldDefCounts.get(defKey) ?? 0) + 1)
        const decrementHeld = () => {
          if (pageDefs.delete(defKey)) {
            const next = (heldDefCounts.get(defKey) ?? 1) - 1
            if (next <= 0) {
              heldDefCounts.delete(defKey)
            } else {
              heldDefCounts.set(defKey, next)
            }
          }
        }
        return InternalDrivers.getPageDriver(page).addRoute(
          Intercept.route(matcher, (request) =>
            Effect.gen(function*() {
              const decision = yield* Deferred.make<Intercept.Action>()
              const released = yield* Deferred.make<void>()
              const preKept = preKeptCounts.get(defKey) ?? 0
              let kept = false
              if (preKept > 0) {
                kept = true
                if (preKept === 1) {
                  preKeptCounts.delete(defKey)
                } else {
                  preKeptCounts.set(defKey, preKept - 1)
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
                decrementHeld()
                return releaseMatching((entry) => entry.page === page && entry.defKey === defKey)
              })
            )
          ),
          Effect.onError(() => Effect.sync(decrementHeld))
        )
      }),

    mock: (route) =>
      Effect.flatMap(
        Page.Page,
        (page) => InternalDrivers.getPageDriver(page).addRoute(route).pipe(Scope.provide(getPageScope(page)))
      ),

    record: (defKey, defName, matcher) =>
      Effect.flatMap(Page.Page, (page) => {
        let pageDefs = recordedDefsByPage.get(page)
        if (pageDefs === undefined) {
          pageDefs = new Set()
          recordedDefsByPage.set(page, pageDefs)
        }
        if (pageDefs.has(defKey)) return Effect.void
        const scope = getPageScope(page)
        pageDefs.add(defKey)
        recordedDefCounts.set(defKey, (recordedDefCounts.get(defKey) ?? 0) + 1)
        const cleanup = () => {
          if (pageDefs.delete(defKey)) {
            const next = (recordedDefCounts.get(defKey) ?? 1) - 1
            if (next <= 0) {
              recordedDefCounts.delete(defKey)
            } else {
              recordedDefCounts.set(defKey, next)
            }
          }
        }
        return InternalDrivers.getPageDriver(page).addRoute(
          Intercept.route(matcher, (request) =>
            Effect.suspend(() => {
              recorded.push({ defKey, defName, page, request, inspected: false, inspecting: false })
              return notifyWaiters().pipe(Effect.as(Intercept.fallback()))
            }))
        ).pipe(
          Scope.provide(scope),
          Effect.tap(() => Scope.addFinalizer(scope, Effect.sync(cleanup))),
          Effect.onError(() => Effect.sync(cleanup))
        )
      }),

    keepPending: (defs, currentPage) => {
      for (const defKey of defs) {
        const isHeld = (heldDefCounts.get(defKey) ?? 0) > 0
        const hasPending = pending.some((entry) => entry.defKey === defKey)
        if (!isHeld && !hasPending) return defKey
      }
      for (const defKey of defs) {
        const matchingOnPage = currentPage !== undefined
          ? pending.filter((entry) => entry.defKey === defKey && entry.page === currentPage && !entry.kept)
          : []
        if (matchingOnPage.length > 0) {
          for (const entry of matchingOnPage) {
            entry.kept = true
          }
        } else {
          const matchingAny = pending.filter((entry) => entry.defKey === defKey && !entry.kept)
          if (matchingAny.length > 0) {
            for (const entry of matchingAny) {
              entry.kept = true
            }
          } else if (!pending.some((entry) => entry.defKey === defKey && entry.kept)) {
            preKeptCounts.set(defKey, (preKeptCounts.get(defKey) ?? 0) + 1)
          }
        }
      }
      return undefined
    },

    getUnkeptPending: (predicate) =>
      pending.filter((entry) => !entry.kept && (predicate === undefined || predicate(entry))),

    waitForNext: (defKey, defName, options) =>
      waitWithTimeout(
        () => {
          const includeInspected = options?.includeInspected === true
          const claim = options?.claim
          const match = pending.find((entry) => {
            if (entry.defKey !== defKey) return false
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

    waitForPending: (predicate, timeoutInput, restore) =>
      waitWithTimeout(
        () =>
          predicate(pending)
            ? Option.some<Runtime.PendingWaitResult>({
              pending: pending.slice(),
              timedOut: Option.none()
            })
            : Option.none(),
        timeoutInput,
        (timeout) =>
          Effect.succeed<Runtime.PendingWaitResult>({
            pending: pending.slice(),
            timedOut: Option.some(timeout)
          }),
        restore
      ),

    getPending: () => pending.slice(),

    notifyWaiters,

    removeAndResolve: Effect.fnUntraced(function*(entry, action) {
      const idx = pending.indexOf(entry)
      if (idx !== -1) {
        pending.splice(idx, 1)
      }
      const settled = yield* Deferred.succeed(entry.decision, action)
      yield* notifyWaiters()
      if (settled) {
        yield* waitEntrySettled(entry, action)
      }
      return settled
    }),

    releaseAll: Effect.suspend(() => {
      preKeptCounts.clear()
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

const runCheck = <Body, E, R>(
  assertionName: string,
  defName: string,
  matched: Network.MatchedRequest<Body>,
  check?: ((request: Network.MatchedRequest<Body>) => void | Effect.Effect<void, E, R>) | undefined
): Effect.Effect<void, Expect.AssertionError | E, R> =>
  check === undefined
    ? Effect.void
    : evalCallback(assertionName, `request check for ${defName} to pass`, matched, check)

const parseCheckOrOptions = (
  checkOrOptions:
    | ((request: Network.MatchedRequest<any>) => void | Effect.Effect<void, any, any>)
    | {
      readonly check?: ((request: Network.MatchedRequest<any>) => void | Effect.Effect<void, any, any>) | undefined
      readonly timeout?: Duration.Input | undefined
    }
    | undefined
): {
  readonly check: ((request: Network.MatchedRequest<any>) => void | Effect.Effect<void, any, any>) | undefined
  readonly timeout: Duration.Input | undefined
} =>
  typeof checkOrOptions === "function"
    ? { check: checkOrOptions, timeout: undefined }
    : { check: checkOrOptions?.check, timeout: checkOrOptions?.timeout }

/** @internal */
export const formatEntries = (
  entries: ReadonlyArray<{ readonly defName: string; readonly request: Intercept.InterceptedRequest }>
): string => entries.length === 0 ? "none" : entries.map(Runtime.formatHeldRequest).join(", ")

/** @internal */
export type RunStep = <A, E, R>(
  effect: Effect.Effect<A, E, R>,
  label: string | undefined,
  site: Error
) => Effect.Effect<A, Play.PlayError, Exclude<R, Page.Page | Frame.Frame>>

/** @internal */
export const makePlayNetwork = (
  runStep: RunStep,
  rt: Runtime.PlayRuntime
): Play.PlayNetwork => {
  const resolveEntry = <Body, RDef, EAction, RAction>(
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
          timeout,
          includeInspected: true,
          claim: "resolve",
          restore
        }).pipe(
          Effect.mapError((err) =>
            new Expect.AssertionError({
              assertion: assertionName,
              expected: `held request ${def.name} to resolve`,
              actual: `${err.message} (pending: ${formatEntries(rt.network.getPending())})`,
              cause: err
            })
          )
        )
        const decisionExit = yield* Effect.exit(
          restore(
            typeof action === "function"
              ? Effect.flatMap(decodeMatchedRequest(def, entry.request, assertionName), action)
              : Effect.succeed(action)
          )
        )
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
              expected: `held request ${def.name} to resolve`,
              actual: `${Runtime.formatHeldRequest(entry)} was closed or aborted before resolution`
            })
          )
        }
      })
    )

  const network: Play.PlayNetwork = {
    get pending() {
      return rt.network.getPending().map((entry) => ({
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

    keepPending(...defs) {
      const site = Runtime.callSite(network.keepPending)
      return runStep(
        Effect.flatMap(Page.Page, (page) => {
          const invalid = rt.network.keepPending(defs, page)
          if (invalid !== undefined) {
            const invalidDef = defs.find((d) => d === invalid)!
            return Effect.fail(
              new Expect.AssertionError({
                assertion: "Network.keepPending",
                expected: `held or pending request ${invalidDef.name}`,
                actual: `${invalidDef.name} is not held on any active page and has no pending requests`
              })
            )
          }
          return Effect.void
        }),
        `Network.keepPending(${defs.map((d) => d.name).join(", ")})`,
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
              timeout,
              claim: "inspect",
              restore
            }).pipe(
              Effect.mapError((err) =>
                new Expect.AssertionError({
                  assertion: "Network.expect",
                  expected: `held request ${def.name}`,
                  actual: `${err.message} (pending: ${formatEntries(rt.network.getPending())})`,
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
            return checkExit.value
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
        const options = checkOrOptions as { readonly timeout?: Duration.Input | undefined } | undefined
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
          const actualCounts = new Map<object, number>()
          for (const entry of pendingEntries) {
            const nextCount = (actualCounts.get(entry.defKey) ?? 0) + 1
            actualCounts.set(entry.defKey, nextCount)
            const expected = expectedCounts.get(entry.defKey)
            if (expected === undefined || nextCount > expected.count) {
              return true
            }
          }
          if (pendingEntries.length < defs.length) return false
          for (const [key, { count }] of expectedCounts) {
            if ((actualCounts.get(key) ?? 0) < count) return false
          }
          return true
        }

        return runStep(
          Effect.gen(function*() {
            const waitResult = yield* rt.network.waitForPending(isReadyOrViolated, options?.timeout)
            if (Option.isNone(waitResult.timedOut) && defs.length > 0) {
              yield* Effect.yieldNow
            }
            const currentPending = rt.network.getPending()
            const actualCounts = new Map<object, number>()
            for (const entry of currentPending) {
              actualCounts.set(entry.defKey, (actualCounts.get(entry.defKey) ?? 0) + 1)
            }
            const exactMatch = currentPending.length === defs.length &&
              Array.from(expectedCounts.entries()).every(([key, { count }]) => actualCounts.get(key) === count)
            if (!exactMatch) {
              return yield* Effect.fail(
                new Expect.AssertionError({
                  assertion: "Network.expectExact",
                  expected: defs.length === 0 ? "no held requests" : `[${defs.map((d) => d.name).join(", ")}]`,
                  actual: formatEntries(currentPending),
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
      const { check, timeout } = parseCheckOrOptions(checkOrOptions)
      return runStep(
        Effect.uninterruptibleMask((restore) =>
          Effect.gen(function*() {
            const waitResult = yield* rt.network.waitForPending(
              (entries) => entries.length >= 1,
              timeout,
              restore
            )
            if (Option.isNone(waitResult.timedOut)) {
              yield* restore(Effect.yieldNow)
            }
            const currentPending = rt.network.getPending()
            if (currentPending.length !== 1 || currentPending[0].defKey !== def) {
              return yield* Effect.fail(
                new Expect.AssertionError({
                  assertion: "Network.expectExact",
                  expected: `exact single held request ${def.name}`,
                  actual: formatEntries(currentPending),
                  ...(Option.isSome(waitResult.timedOut)
                    ? { duration: Duration.format(waitResult.timedOut.value) }
                    : {})
                })
              )
            }
            const entry = currentPending[0]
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
            return checkExit.value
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
        Effect.flatMap(Page.Page, (page) =>
          Effect.forEach(
            rt.network.getRecorded(def, page),
            (entry) => decodeMatchedRequest(def, entry.request, "Network.recorded")
          )),
        `Network.recorded(${def.name})`,
        site
      )
    },

    resolve(def: Network.RequestDef<any, any, any, any>, action: any, options?: any): any {
      const site = Runtime.callSite(network.resolve)
      return runStep(
        typeof action === "function"
          ? resolveEntry(
            "Network.resolve",
            def,
            (matched) => evalCallback("Network.resolve", `action callback for ${def.name} to succeed`, matched, action),
            options?.timeout
          )
          : resolveEntry("Network.resolve", def, action, options?.timeout),
        `Network.resolve(${def.name})`,
        site
      )
    },

    fulfillJson(def: Network.RequestDef<any, any, any, any>, data: unknown, options?: any): any {
      const site = Runtime.callSite(network.fulfillJson)
      return runStep(
        typeof data === "function"
          ? resolveEntry(
            "Network.fulfillJson",
            def,
            (matched) =>
              Effect.flatMap(
                evalCallback(
                  "Network.fulfillJson",
                  `response callback for ${def.name} to succeed`,
                  matched,
                  data as (request: Network.MatchedRequest<any>) => unknown
                ),
                (payload) => buildJsonFulfillAction(def, payload, options)
              ),
            options?.timeout
          )
          : Effect.flatMap(
            Effect.suspend(() => buildJsonFulfillAction(def, data, options)),
            (action) => resolveEntry("Network.fulfillJson", def, action, options?.timeout)
          ),
        `Network.fulfillJson(${def.name}, status=${options?.status ?? 200})`,
        site
      )
    },

    expectNone() {
      const site = Runtime.callSite(network.expectNone)
      return runStep(
        Effect.suspend(() => {
          const currentPending = rt.network.getPending()
          if (currentPending.length === 0) return Effect.void
          return Effect.fail(
            new Expect.AssertionError({
              assertion: "Network.expectNone",
              expected: "no pending held requests",
              actual: formatEntries(currentPending)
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
