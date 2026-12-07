import * as Cause from "effect/Cause"
import * as Deferred from "effect/Deferred"
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import * as Option from "effect/Option"
import type * as Predicate from "effect/Predicate"
import * as Pull from "effect/Pull"
import * as Queue from "effect/Queue"
import * as Scope from "effect/Scope"
import * as Semaphore from "effect/Semaphore"
import * as Stream from "effect/Stream"
import * as BrowserError from "../BrowserError.ts"
import * as InternalErrors from "./errors.ts"

/** @internal */
export interface EventChannel<A> {
  readonly events: Stream.Stream<A, BrowserError.BrowserError>
  readonly subscribe: Effect.Effect<
    Stream.Stream<A, BrowserError.BrowserError>,
    BrowserError.BrowserError,
    Scope.Scope
  >
  readonly subscribeQueue: Effect.Effect<
    Queue.Dequeue<A, Cause.Done | BrowserError.BrowserError>,
    BrowserError.BrowserError,
    Scope.Scope
  >
  readonly publish: (value: A) => void
  readonly end: () => void
  readonly fail: (error: BrowserError.BrowserError) => void
  readonly hasSubscribers: () => boolean
  readonly withLock: <B, E, R>(effect: Effect.Effect<B, E, R>) => Effect.Effect<B, E, R>
}

const streamSingle = <A>(
  queue: Queue.Dequeue<A, Cause.Done | BrowserError.BrowserError>
): Stream.Stream<A, BrowserError.BrowserError> =>
  Stream.fromPull(Effect.succeed(Queue.take(queue).pipe(Effect.map((item) => [item] as const))))

/** @internal */
export const makeEventChannel = <A>(options: {
  readonly isClosed: () => boolean
  readonly ensureOpen: Effect.Effect<void, BrowserError.BrowserError>
  readonly onFirstSubscriber?: Effect.Effect<void, BrowserError.BrowserError> | undefined
  readonly onLastSubscriber?: Effect.Effect<void> | undefined
}): EventChannel<A> => {
  const subscribers = new Set<Queue.Queue<A, Cause.Done | BrowserError.BrowserError>>()
  let active = false
  let terminalError: BrowserError.BrowserError | undefined = undefined
  const lifecycleSemaphore = Semaphore.makeUnsafe(1)

  const withLock = <B, E, R>(effect: Effect.Effect<B, E, R>): Effect.Effect<B, E, R> =>
    lifecycleSemaphore.withPermit(effect)

  const end = () => {
    active = false
    for (const q of subscribers) {
      subscribers.delete(q)
      Queue.endUnsafe(q)
    }
  }

  const fail = (error: BrowserError.BrowserError) => {
    active = false
    terminalError ??= error
    const cause = Cause.fail(terminalError)
    for (const q of subscribers) {
      subscribers.delete(q)
      Queue.failCauseUnsafe(q, cause)
    }
  }

  const acquireQueue = Effect.acquireRelease(
    withLock(
      Effect.gen(function*() {
        const queue = yield* Queue.unbounded<A, Cause.Done | BrowserError.BrowserError>()
        if (terminalError !== undefined) {
          Queue.failCauseUnsafe(queue, Cause.fail(terminalError))
          return queue
        }
        if (options.isClosed()) {
          Queue.endUnsafe(queue)
          return queue
        }
        const wasEmpty = subscribers.size === 0
        subscribers.add(queue)
        if (wasEmpty && !active) {
          if (options.onFirstSubscriber !== undefined) {
            yield* options.onFirstSubscriber.pipe(
              Effect.onExit((exit) =>
                Exit.isSuccess(exit)
                  ? Effect.sync(() => {
                    if (!options.isClosed() && subscribers.has(queue)) {
                      active = true
                    }
                  })
                  : Effect.sync(() => {
                    subscribers.delete(queue)
                    Queue.endUnsafe(queue)
                  })
              )
            )
          } else {
            active = true
          }
        }
        return queue
      })
    ),
    (queue) =>
      withLock(
        Effect.suspend(() => {
          const removed = subscribers.delete(queue)
          Queue.endUnsafe(queue)
          if (removed && subscribers.size === 0 && active) {
            active = false
            if (options.onLastSubscriber !== undefined && !options.isClosed()) {
              return options.onLastSubscriber
            }
          }
          return Effect.void
        })
      )
  )

  const subscribeQueue: EventChannel<A>["subscribeQueue"] = options.ensureOpen.pipe(Effect.andThen(acquireQueue))

  return {
    events: Stream.unwrap(Effect.map(acquireQueue, Stream.fromQueue)),
    subscribe: Effect.map(subscribeQueue, streamSingle),
    subscribeQueue,
    publish: (value) => {
      if (terminalError !== undefined) return
      for (const q of subscribers) {
        Queue.offerUnsafe(q, value)
      }
    },
    end,
    fail,
    hasSubscribers: () => subscribers.size > 0,
    withLock
  }
}

const withOptionalTimeout = <A, E, R>(
  effect: Effect.Effect<A, E, R>,
  operation: string,
  defaultTimeout: Duration.Duration | undefined,
  timeout: Duration.Input | undefined
): Effect.Effect<A, E | BrowserError.BrowserError, R> => {
  if (timeout === undefined) {
    return effect.pipe(InternalErrors.withDefaultTimeout(operation, undefined, defaultTimeout))
  }
  return Effect.suspend(() => {
    const duration = Duration.fromInputUnsafe(timeout)
    if (Duration.equals(duration, Duration.infinity)) return effect
    return Effect.timeoutOrElse(effect, {
      duration,
      orElse: () =>
        Effect.fail(
          InternalErrors.fromReason(
            new BrowserError.TimeoutError({
              operation,
              duration: Duration.format(duration)
            })
          )
        )
    })
  })
}

/** @internal */
export const awaitTriggeredStream = <Event, A, E, R>(options: {
  readonly subscribe: Effect.Effect<
    Stream.Stream<Event, BrowserError.BrowserError>,
    BrowserError.BrowserError,
    Scope.Scope
  >
  readonly trigger: Effect.Effect<A, E, R>
  readonly closedDescription: string
  readonly predicate?: Predicate.Predicate<Event> | undefined
  readonly waitTimeout?: {
    readonly operation: string
    readonly defaultTimeout: Duration.Duration | undefined
    readonly timeout?: Duration.Input | undefined
  } | undefined
  readonly scope?: Scope.Scope | undefined
}): Effect.Effect<Event, E | BrowserError.BrowserError, R> => {
  const runInScope = (localScope: Scope.Scope): Effect.Effect<Event, E | BrowserError.BrowserError, R> => {
    const acquireEvent = Effect.gen(function*() {
      const stream = yield* options.subscribe.pipe(Scope.provide(localScope))
      const matched = options.predicate !== undefined ? Stream.filter(stream, options.predicate) : stream
      const eventDeferred = yield* Deferred.make<Event, BrowserError.BrowserError>()

      const waitFiber = yield* Stream.runHead(matched).pipe(
        Effect.flatMap(
          Option.match({
            onNone: () =>
              Deferred.fail(
                eventDeferred,
                InternalErrors.fromReason(
                  new BrowserError.ClosedError({
                    target: "page",
                    description: options.closedDescription
                  })
                )
              ).pipe(Effect.asVoid),
            onSome: (event) => Deferred.succeed(eventDeferred, event).pipe(Effect.asVoid)
          })
        ),
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause) ? Effect.void : Deferred.failCause(eventDeferred, cause).pipe(Effect.asVoid)
        ),
        Effect.forkIn(localScope, { startImmediately: true })
      )

      return yield* options.trigger.pipe(
        Effect.andThen(Deferred.await(eventDeferred)),
        Effect.ensuring(Fiber.interrupt(waitFiber))
      )
    })

    return options.waitTimeout !== undefined
      ? withOptionalTimeout(
        acquireEvent,
        options.waitTimeout.operation,
        options.waitTimeout.defaultTimeout,
        options.waitTimeout.timeout
      )
      : acquireEvent
  }

  return options.scope !== undefined
    ? runInScope(options.scope)
    : Effect.scopedWith(runInScope)
}

/** @internal */
export const awaitTriggeredQueue = <Event, A, E, R>(options: {
  readonly subscribeQueue: Effect.Effect<
    Queue.Dequeue<Event, Cause.Done | BrowserError.BrowserError>,
    BrowserError.BrowserError,
    Scope.Scope
  >
  readonly trigger: Effect.Effect<A, E, R>
  readonly closedDescription: string
  readonly operation: string
  readonly defaultTimeout: Duration.Duration | undefined
  readonly timeout?: Duration.Input | undefined
  readonly predicate?: Predicate.Predicate<Event> | undefined
  readonly onDiscard: (event: Event) => Effect.Effect<void>
}): Effect.Effect<Event, E | BrowserError.BrowserError, R> =>
  Effect.scopedWith((localScope) =>
    Effect.gen(function*() {
      let acquired: Event | undefined = undefined
      let subscriberQueue: Queue.Dequeue<Event, Cause.Done | BrowserError.BrowserError> | undefined = undefined

      // Registered first so LIFO finalization runs this last — after
      // `waitFiber` has been interrupted and after `subscribeQueue` has
      // unsubscribed its queue.
      yield* Scope.addFinalizerExit(localScope, (exit) => {
        if (!Exit.isFailure(exit)) return Effect.void
        return Effect.gen(function*() {
          const toDiscard = new Set<Event>()
          if (acquired !== undefined) {
            toDiscard.add(acquired)
          }
          if (subscriberQueue !== undefined) {
            const queued = yield* Queue.clear(subscriberQueue).pipe(
              Effect.orElseSucceed(() => [] as ReadonlyArray<Event>)
            )
            for (const item of queued) {
              let matches = false
              try {
                matches = options.predicate === undefined || options.predicate(item)
              } catch {
                matches = false
              }
              if (matches) {
                toDiscard.add(item)
              }
            }
          }
          for (const item of toDiscard) {
            yield* options.onDiscard(item)
          }
        })
      })

      const acquireEvent = Effect.gen(function*() {
        const queue = yield* options.subscribeQueue.pipe(
          Scope.provide(localScope),
          Effect.tap((q) =>
            Effect.sync(() => {
              subscriberQueue = q
            })
          ),
          Effect.uninterruptible
        )
        const eventDeferred = yield* Deferred.make<Event, BrowserError.BrowserError>()

        const listener: Effect.Effect<void> = Effect.uninterruptibleMask((restoreTake) =>
          Effect.gen(function*() {
            while (true) {
              const next = yield* restoreTake(Queue.take(queue)).pipe(
                Effect.map(Option.some),
                Pull.catchDone(() => Effect.succeed(Option.none<Event>()))
              )
              if (Option.isNone(next)) {
                yield* Deferred.fail(
                  eventDeferred,
                  InternalErrors.fromReason(
                    new BrowserError.ClosedError({
                      target: "page",
                      description: options.closedDescription
                    })
                  )
                )
                return
              }
              const item = next.value
              if (options.predicate === undefined || options.predicate(item)) {
                acquired = item
                yield* Deferred.succeed(eventDeferred, item)
                return
              }
            }
          })
        ).pipe(
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause) ? Effect.void : Deferred.failCause(eventDeferred, cause).pipe(Effect.asVoid)
          )
        )

        const waitFiber = yield* listener.pipe(
          Effect.forkIn(localScope, { startImmediately: true })
        )

        return yield* options.trigger.pipe(
          Effect.andThen(Deferred.await(eventDeferred)),
          Effect.ensuring(Fiber.interrupt(waitFiber))
        )
      })

      return yield* withOptionalTimeout(
        acquireEvent,
        options.operation,
        options.defaultTimeout,
        options.timeout
      )
    })
  )

/** @internal */
export const makeEventScopeTracker = (options: {
  readonly ensureOpen: Effect.Effect<void, BrowserError.BrowserError>
  readonly isClosed: () => boolean
}) => {
  const activeScopes = new Set<Scope.Closeable>()

  const closeAll: Effect.Effect<void> = Effect.suspend(() => {
    if (activeScopes.size === 0) return Effect.void
    const scopes = Array.from(activeScopes)
    activeScopes.clear()
    return Effect.forEach(scopes, (s) => Scope.close(s, Exit.void), {
      concurrency: "unbounded",
      discard: true
    })
  })

  const subscribe = <P, E, A>(
    acquire: Effect.Effect<Stream.Stream<P, E>, BrowserError.BrowserError, Scope.Scope>,
    mapStream: (stream: Stream.Stream<P, E>) => Stream.Stream<A, BrowserError.BrowserError>,
    requireOpen: boolean
  ): Effect.Effect<Stream.Stream<A, BrowserError.BrowserError>, BrowserError.BrowserError, Scope.Scope> =>
    Effect.gen(function*() {
      if (requireOpen) {
        yield* options.ensureOpen
      } else if (options.isClosed()) {
        return Stream.empty
      }
      const callerScope = yield* Scope.Scope
      const subScope = yield* Scope.fork(callerScope)
      activeScopes.add(subScope)
      yield* Scope.addFinalizer(
        subScope,
        Effect.sync(() => {
          activeScopes.delete(subScope)
        })
      )
      const stream = yield* acquire.pipe(
        Scope.provide(subScope),
        Effect.onError(() => Scope.close(subScope, Exit.void))
      )
      if (options.isClosed()) {
        yield* Scope.close(subScope, Exit.void)
        return Stream.empty
      }
      return mapStream(stream)
    })

  return { closeAll, subscribe }
}
