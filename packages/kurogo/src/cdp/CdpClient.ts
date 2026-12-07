/**
 * Scoped Chrome DevTools Protocol (CDP) client and flattened session
 * multiplexer.
 *
 * `CdpClient` correlates outgoing commands with incoming responses by integer
 * `id`, routes protocol events to filtered `Stream` subscribers, and multiplexes
 * flattened target sessions via `sessionId`. Attached sessions created with
 * `attach` detach automatically when their `Scope` closes and fail in-flight
 * commands immediately if the remote target detaches.
 *
 * @stability experimental
 * @since 0.1.0
 */
import * as Cause from "effect/Cause"
import * as Context from "effect/Context"
import * as Deferred from "effect/Deferred"
import type * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Layer from "effect/Layer"
import * as Predicate from "effect/Predicate"
import * as Queue from "effect/Queue"
import type * as Scope from "effect/Scope"
import type * as Socket from "effect/socket/Socket"
import * as Stream from "effect/Stream"
import * as Cdp from "./Cdp.ts"
import * as CdpError from "./CdpError.ts"
import * as CdpTransport from "./CdpTransport.ts"

/**
 * Runtime type identifier for `CdpClient` instances.
 *
 * @stability experimental
 * @category type IDs
 * @since 0.1.0
 */
export const TypeId = "~kurogo/cdp/CdpClient" as const

/**
 * Runtime type identifier for `CdpSession` instances.
 *
 * @stability experimental
 * @category type IDs
 * @since 0.1.0
 */
export const SessionTypeId = "~kurogo/cdp/CdpClient/CdpSession" as const

/**
 * Per-command call options shared by `send`, `sendRaw`, and `attach`.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export interface SendOptions {
  /**
   * Maximum time to wait for the remote target to reply to this command.
   * Overrides the client's default `timeout` when provided.
   */
  readonly timeout?: Duration.Input | undefined
}

/**
 * Tuple of trailing arguments accepted by `send` for a command with parameter
 * type `Params`.
 *
 * **Details**
 *
 * Commands whose `Params` is `void` or has no required properties may omit the
 * `params` argument; commands with required properties enforce passing `params`.
 *
 * @stability experimental
 * @category utility types
 * @since 0.1.0
 */
export type CommandArgs<Params> = [Params] extends [void] ? [params?: undefined, options?: SendOptions | undefined]
  : undefined extends Params ? [params?: Params, options?: SendOptions | undefined]
  : {} extends Params ? [params?: Params, options?: SendOptions | undefined]
  : [params: Params, options?: SendOptions | undefined]

/**
 * An untyped incoming CDP event frame.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export interface RawEvent {
  readonly method: string
  readonly params: Readonly<Record<string, unknown>>
  readonly sessionId?: Cdp.SessionId | undefined
}

/**
 * Common command and event interface shared by root {@link CdpClient}
 * connections and attached {@link CdpSession} handles.
 *
 * **When to use**
 *
 * Use as the parameter type for helpers that can talk either to a direct page
 * `CdpClient` or to an attached `CdpSession`.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export interface CdpEndpoint {
  /**
   * The session identifier attached to outgoing commands, or `undefined` on a
   * root connection.
   */
  readonly sessionId: Cdp.SessionId | undefined

  /**
   * Sends a typed CDP {@link Cdp.Command} and resolves with its decoded result.
   */
  readonly send: <Method extends string, Params, Result>(
    command: Cdp.Command<Method, Params, Result>,
    ...args: CommandArgs<Params>
  ) => Effect.Effect<Result, CdpError.CdpError>

  /**
   * Sends an arbitrary CDP command by method name without a descriptor.
   */
  readonly sendRaw: (
    method: string,
    params?: Readonly<Record<string, unknown>> | undefined,
    options?: SendOptions | undefined
  ) => Effect.Effect<Readonly<Record<string, unknown>>, CdpError.CdpError>

  /**
   * Returns a lazy `Stream` of payloads for a typed CDP {@link Cdp.Event}.
   *
   * **Gotchas**
   *
   * Subscription starts when the stream begins running. To guarantee that
   * events triggered by a subsequent command are not missed, call
   * `subscribe` before sending the command.
   */
  readonly events: <Method extends string, Params>(
    event: Cdp.Event<Method, Params>
  ) => Stream.Stream<Params, CdpError.CdpError>

  /**
   * Eagerly registers a subscription for a typed CDP {@link Cdp.Event} in the
   * current `Scope` and returns a `Stream` backed by that subscription.
   *
   * **When to use**
   *
   * Use when sending a command that triggers an event so no events emitted
   * between the command and stream consumption can be lost.
   */
  readonly subscribe: <Method extends string, Params>(
    event: Cdp.Event<Method, Params>
  ) => Effect.Effect<Stream.Stream<Params, CdpError.CdpError>, CdpError.CdpError, Scope.Scope>
}

/**
 * A multiplexed CDP session targeting a specific `sessionId`.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export interface CdpSession extends CdpEndpoint {
  readonly [SessionTypeId]: typeof SessionTypeId
  readonly sessionId: Cdp.SessionId
  readonly targetId?: Cdp.TargetId | undefined
  /**
   * Returns a lazy `Stream` of raw events emitted on this session, optionally
   * filtered to a single method name.
   */
  readonly eventsRaw: (method?: string | undefined) => Stream.Stream<RawEvent, CdpError.CdpError>
  /**
   * Eagerly subscribes to raw events emitted on this session in the current
   * `Scope`.
   */
  readonly subscribeRaw: (
    method?: string | undefined
  ) => Effect.Effect<Stream.Stream<RawEvent, CdpError.CdpError>, CdpError.CdpError, Scope.Scope>
}

/**
 * A scoped Chrome DevTools Protocol client connected to a {@link CdpTransport.CdpTransport}.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export interface CdpClient extends CdpEndpoint {
  readonly [TypeId]: typeof TypeId
  readonly sessionId: undefined

  /**
   * Returns a lazy `Stream` of raw CDP events. Defaults to root-level events
   * (`sessionId === undefined`); pass `{ allSessions: true }` to observe events
   * across all sessions.
   */
  readonly eventsRaw: (
    method?: string | undefined,
    options?: {
      readonly allSessions?: boolean | undefined
    } | undefined
  ) => Stream.Stream<RawEvent, CdpError.CdpError>

  /**
   * Eagerly subscribes to raw CDP events in the current `Scope`.
   */
  readonly subscribeRaw: (
    method?: string | undefined,
    options?: {
      readonly allSessions?: boolean | undefined
    } | undefined
  ) => Effect.Effect<Stream.Stream<RawEvent, CdpError.CdpError>, CdpError.CdpError, Scope.Scope>

  /**
   * Attaches to a target in flattened mode via `Target.attachToTarget` and
   * returns a scoped {@link CdpSession}.
   *
   * **Details**
   *
   * Closing the returned session's `Scope` fails any remaining in-flight
   * commands on that session, ends its event streams, and sends a best-effort
   * `Target.detachFromTarget`. If the remote target detaches first via
   * `Target.detachedFromTarget`, in-flight commands fail immediately with a
   * {@link CdpError.ClosedError} and session event streams complete.
   */
  readonly attach: (
    targetId: Cdp.TargetId,
    options?: SendOptions | undefined
  ) => Effect.Effect<CdpSession, CdpError.CdpError, Scope.Scope>

  /**
   * Creates a {@link CdpSession} handle for an already-attached `sessionId`,
   * such as one received from `Target.attachedToTarget` under `setAutoAttach`.
   *
   * **Details**
   *
   * Does not send `Target.attachToTarget` or `Target.detachFromTarget`.
   */
  readonly session: (sessionId: Cdp.SessionId, targetId?: Cdp.TargetId | undefined) => CdpSession
}

/**
 * Service tag for the active {@link CdpClient}.
 *
 * @stability experimental
 * @category services
 * @since 0.1.0
 */
export const CdpClient: Context.Service<CdpClient, CdpClient> = Context.Service<CdpClient>("kurogo/cdp/CdpClient")

/**
 * Returns whether a value is a {@link CdpClient}.
 *
 * @stability experimental
 * @category guards
 * @since 0.1.0
 */
export const isCdpClient = (u: unknown): u is CdpClient => Predicate.hasProperty(u, TypeId)

/**
 * Returns whether a value is a {@link CdpSession}.
 *
 * @stability experimental
 * @category guards
 * @since 0.1.0
 */
export const isCdpSession = (u: unknown): u is CdpSession => Predicate.hasProperty(u, SessionTypeId)

interface PendingCommand {
  readonly method: string
  readonly sessionId: Cdp.SessionId | undefined
  readonly deferred: Deferred.Deferred<Readonly<Record<string, unknown>>, CdpError.CdpError>
}

interface EventSubscriber {
  readonly sessionId: Cdp.SessionId | undefined
  readonly allSessions: boolean
  readonly method: string | undefined
  readonly queue: Queue.Queue<RawEvent, Cause.Done | CdpError.CdpError>
}

const closedCdpError = (description: string, sessionId?: Cdp.SessionId | undefined): CdpError.CdpError =>
  new CdpError.CdpError({
    reason: new CdpError.ClosedError({ description, sessionId })
  })

/**
 * Creates a scoped {@link CdpClient} over the {@link CdpTransport.CdpTransport}
 * service in context.
 *
 * **Details**
 *
 * Forks a single scoped reader fiber that parses incoming frames, settles
 * pending command responses, dispatches events to active subscribers, and
 * tracks `Target.detachedFromTarget` notifications. Closing the scope
 * interrupts the reader fiber, fails any remaining pending commands with
 * {@link CdpError.ClosedError}, and ends active event streams cleanly.
 *
 * @stability experimental
 * @category constructors
 * @since 0.1.0
 */
export const make: (options?: {
  /**
   * Default timeout applied to every command that does not specify its own
   * `timeout`. When omitted, commands wait until the target replies, the
   * session detaches, or the fiber is interrupted.
   */
  readonly timeout?: Duration.Input | undefined
}) => Effect.Effect<CdpClient, never, Scope.Scope | CdpTransport.CdpTransport> = Effect.fnUntraced(function*(options?: {
  readonly timeout?: Duration.Input | undefined
}) {
  const transport = yield* CdpTransport.CdpTransport
  const defaultTimeout = options?.timeout

  let nextId = 1
  let terminalError: CdpError.CdpError | undefined = undefined
  let terminalFailed = false
  const pending = new Map<number, PendingCommand>()
  const subscribers = new Set<EventSubscriber>()
  type AttachedSessionState = { detached: boolean }
  const MAX_DETACHED_SESSIONS = 4096
  const detachedSessions = new Set<Cdp.SessionId>()
  const liveAttached = new Map<Cdp.SessionId, Set<AttachedSessionState>>()

  const failPendingForSession = (sessionId: Cdp.SessionId, error: CdpError.CdpError) => {
    for (const [id, entry] of pending) {
      if (entry.sessionId === sessionId) {
        pending.delete(id)
        Deferred.doneUnsafe(entry.deferred, Effect.fail(error))
      }
    }
  }

  const endSubscribersForSession = (sessionId: Cdp.SessionId) => {
    for (const sub of subscribers) {
      if (!sub.allSessions && sub.sessionId === sessionId) {
        subscribers.delete(sub)
        Queue.endUnsafe(sub.queue)
      }
    }
  }

  const markSessionDetached = (sessionId: Cdp.SessionId, description: string) => {
    const active = liveAttached.get(sessionId)
    if (active !== undefined) {
      for (const state of active) state.detached = true
      liveAttached.delete(sessionId)
    }
    detachedSessions.delete(sessionId)
    if (detachedSessions.size >= MAX_DETACHED_SESSIONS) {
      const oldest = detachedSessions.values().next().value
      if (oldest !== undefined) detachedSessions.delete(oldest)
    }
    detachedSessions.add(sessionId)
    failPendingForSession(sessionId, closedCdpError(description, sessionId))
    endSubscribersForSession(sessionId)
  }

  const shutdownAll = (error: CdpError.CdpError, failSubscribers: boolean) => {
    if (terminalError === undefined) {
      terminalError = error
      terminalFailed = failSubscribers
    }
    detachedSessions.clear()
    liveAttached.clear()
    for (const [id, entry] of pending) {
      pending.delete(id)
      Deferred.doneUnsafe(entry.deferred, Effect.fail(terminalError))
    }
    for (const sub of subscribers) {
      subscribers.delete(sub)
      if (failSubscribers) {
        Queue.failCauseUnsafe(sub.queue, Cause.fail(terminalError))
      } else {
        Queue.endUnsafe(sub.queue)
      }
    }
  }

  const handleFrame = (frame: string): Effect.Effect<void, CdpError.CdpError> =>
    Effect.suspend(() => {
      let parsed: unknown
      try {
        parsed = JSON.parse(frame)
      } catch (cause) {
        return Effect.fail(
          new CdpError.CdpError({
            reason: new CdpError.ProtocolError({
              description: "Invalid CDP JSON frame",
              cause
            })
          })
        )
      }

      if (!Predicate.isObject(parsed)) {
        return Effect.fail(
          new CdpError.CdpError({
            reason: new CdpError.ProtocolError({
              description: "CDP wire frame must be a JSON object"
            })
          })
        )
      }

      // Response message: correlates with a pending command by integer id.
      if (typeof parsed.id === "number") {
        const entry = pending.get(parsed.id)
        if (entry === undefined) return Effect.void
        pending.delete(parsed.id)

        if (Predicate.isObject(parsed.error)) {
          const code = typeof parsed.error.code === "number" && Number.isInteger(parsed.error.code)
            ? parsed.error.code
            : undefined
          const description = typeof parsed.error.message === "string"
            ? parsed.error.message
            : "CDP protocol error"
          Deferred.doneUnsafe(
            entry.deferred,
            Effect.fail(
              new CdpError.CdpError({
                reason: new CdpError.ProtocolError({
                  method: entry.method,
                  sessionId: entry.sessionId,
                  code,
                  data: parsed.error.data,
                  description
                })
              })
            )
          )
          return Effect.void
        }

        const result = Predicate.isObject(parsed.result) ? parsed.result : {}
        Deferred.doneUnsafe(entry.deferred, Effect.succeed(result))
        return Effect.void
      }

      // Event message: has a method name and no command id.
      if (typeof parsed.method === "string") {
        const params = Predicate.isObject(parsed.params) ? parsed.params : {}
        const sessionId = typeof parsed.sessionId === "string" ? parsed.sessionId : undefined

        if (parsed.method === "Target.attachedToTarget" && typeof params.sessionId === "string") {
          detachedSessions.delete(params.sessionId)
        }

        const event: RawEvent = sessionId === undefined
          ? { method: parsed.method, params }
          : { method: parsed.method, params, sessionId }

        for (const sub of subscribers) {
          if (sub.method !== undefined && sub.method !== event.method) continue
          if (!sub.allSessions && sub.sessionId !== event.sessionId) continue
          Queue.offerUnsafe(sub.queue, event)
        }

        if (parsed.method === "Target.detachedFromTarget" && typeof params.sessionId === "string") {
          markSessionDetached(params.sessionId, `CDP session ${params.sessionId} detached`)
        }

        return Effect.void
      }

      return Effect.fail(
        new CdpError.CdpError({
          reason: new CdpError.ProtocolError({
            description: "CDP wire frame has neither numeric id nor string method"
          })
        })
      )
    })

  yield* Stream.runForEach(transport.messages, handleFrame).pipe(
    Effect.onExit((exit) =>
      Effect.sync(() => {
        if (Exit.isFailure(exit)) {
          if (Cause.hasInterruptsOnly(exit.cause)) {
            shutdownAll(closedCdpError("CDP client closed"), false)
            return
          }
          const squashed = Cause.squash(exit.cause)
          const error = CdpError.isCdpError(squashed)
            ? squashed
            : new CdpError.CdpError({
              reason: new CdpError.TransportError({
                description: "CDP transport stream failed",
                cause: squashed
              })
            })
          shutdownAll(error, true)
          return
        }
        shutdownAll(closedCdpError("CDP transport closed"), false)
      })
    ),
    Effect.ignore,
    Effect.forkScoped
  )

  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      shutdownAll(closedCdpError("CDP client closed"), false)
    })
  )

  const sendRawFor = (
    sessionId: Cdp.SessionId | undefined,
    method: string,
    params?: Readonly<Record<string, unknown>> | undefined,
    callOptions?: SendOptions | undefined
  ): Effect.Effect<Readonly<Record<string, unknown>>, CdpError.CdpError> =>
    Effect.suspend(() => {
      if (terminalError !== undefined) return Effect.fail(terminalError)
      if (sessionId !== undefined && detachedSessions.has(sessionId)) {
        return Effect.fail(closedCdpError(`CDP session ${sessionId} detached`, sessionId))
      }

      const id = nextId++
      const deferred = Deferred.makeUnsafe<Readonly<Record<string, unknown>>, CdpError.CdpError>()
      pending.set(id, { method, sessionId, deferred })

      const payload: Record<string, unknown> = { id, method }
      if (params !== undefined) payload.params = params
      if (sessionId !== undefined) payload.sessionId = sessionId

      let frame: string
      try {
        frame = JSON.stringify(payload)
      } catch (cause) {
        pending.delete(id)
        return Effect.fail(
          new CdpError.CdpError({
            reason: new CdpError.ValidationError({
              description: `Failed to serialize CDP params for ${method}`,
              cause
            })
          })
        )
      }

      const timeout = callOptions?.timeout ?? defaultTimeout
      const sendAndAwait = transport.send(frame).pipe(
        Effect.flatMap(() => Deferred.await(deferred)),
        Effect.ensuring(
          Effect.sync(() => {
            pending.delete(id)
          })
        )
      )

      return timeout === undefined
        ? sendAndAwait
        : sendAndAwait.pipe(
          Effect.timeoutOrElse({
            duration: timeout,
            orElse: () =>
              Effect.fail(
                new CdpError.CdpError({
                  reason: new CdpError.TimeoutError({ method, sessionId })
                })
              )
          })
        )
    })

  const sendCommandFor = Effect.fnUntraced(function*<Method extends string, Params, Result>(
    sessionId: Cdp.SessionId | undefined,
    command: Cdp.Command<Method, Params, Result>,
    params: Params | undefined,
    callOptions?: SendOptions | undefined
  ) {
    const encodedParams = command.encodeParams !== undefined
      ? yield* command.encodeParams(params as Params)
      : (params as Readonly<Record<string, unknown>> | undefined)
    const rawResult = yield* sendRawFor(sessionId, command.method, encodedParams, callOptions)
    if (command.decodeResult !== undefined) {
      return yield* command.decodeResult(rawResult)
    }
    return rawResult as unknown as Result
  })

  const acquireSubscriberQueue = (
    sessionId: Cdp.SessionId | undefined,
    method: string | undefined,
    allSessions: boolean
  ): Effect.Effect<Queue.Queue<RawEvent, Cause.Done | CdpError.CdpError>, CdpError.CdpError, Scope.Scope> =>
    Effect.acquireRelease(
      Effect.map(Queue.unbounded<RawEvent, Cause.Done | CdpError.CdpError>(), (queue) => {
        const sub: EventSubscriber = { sessionId, allSessions, method, queue }
        if (terminalError !== undefined) {
          if (terminalFailed) {
            Queue.failCauseUnsafe(queue, Cause.fail(terminalError))
          } else {
            Queue.endUnsafe(queue)
          }
          return sub
        }
        if (!allSessions && sessionId !== undefined && detachedSessions.has(sessionId)) {
          Queue.endUnsafe(queue)
          return sub
        }
        subscribers.add(sub)
        return sub
      }),
      (sub) =>
        Effect.sync(() => {
          subscribers.delete(sub)
          Queue.endUnsafe(sub.queue)
        })
    ).pipe(Effect.map((sub) => sub.queue))

  const streamFromQueueSingle = (
    queue: Queue.Dequeue<RawEvent, Cause.Done | CdpError.CdpError>
  ): Stream.Stream<RawEvent, CdpError.CdpError> =>
    Stream.fromPull(
      Effect.succeed(
        Queue.take(queue).pipe(Effect.map((event) => [event] as const))
      )
    )

  const rawEventStream = (
    sessionId: Cdp.SessionId | undefined,
    method: string | undefined,
    allSessions: boolean
  ): Stream.Stream<RawEvent, CdpError.CdpError> =>
    Stream.unwrap(
      Effect.map(acquireSubscriberQueue(sessionId, method, allSessions), Stream.fromQueue)
    )

  const decodeEventStream = <Method extends string, Params>(
    event: Cdp.Event<Method, Params>,
    stream: Stream.Stream<RawEvent, CdpError.CdpError>
  ): Stream.Stream<Params, CdpError.CdpError> =>
    event.decodeParams !== undefined
      ? Stream.mapEffect(stream, (raw) => event.decodeParams!(raw.params))
      : Stream.map(stream, (raw) => raw.params as unknown as Params)

  const subscribeRawFor = (
    sessionId: Cdp.SessionId | undefined,
    method: string | undefined,
    allSessions: boolean
  ): Effect.Effect<Stream.Stream<RawEvent, CdpError.CdpError>, CdpError.CdpError, Scope.Scope> =>
    Effect.map(acquireSubscriberQueue(sessionId, method, allSessions), streamFromQueueSingle)

  const makeSessionHandle = (
    sessionId: Cdp.SessionId,
    targetId?: Cdp.TargetId | undefined,
    state?: AttachedSessionState | undefined
  ): CdpSession => {
    const isStateDetached = (): boolean => terminalError === undefined && state?.detached === true
    const guardSend = <A>(eff: Effect.Effect<A, CdpError.CdpError>): Effect.Effect<A, CdpError.CdpError> =>
      state === undefined
        ? eff
        : Effect.suspend(() =>
          isStateDetached()
            ? Effect.fail(closedCdpError(`CDP session ${sessionId} detached`, sessionId))
            : eff
        )
    const guardStream = <A>(stream: Stream.Stream<A, CdpError.CdpError>): Stream.Stream<A, CdpError.CdpError> =>
      state === undefined
        ? stream
        : Stream.suspend(() => (isStateDetached() ? Stream.empty : stream))
    const guardSubscribe = <A>(
      eff: Effect.Effect<Stream.Stream<A, CdpError.CdpError>, CdpError.CdpError, Scope.Scope>
    ): Effect.Effect<Stream.Stream<A, CdpError.CdpError>, CdpError.CdpError, Scope.Scope> =>
      state === undefined
        ? eff
        : Effect.suspend(() => (isStateDetached() ? Effect.succeed(Stream.empty) : eff))
    return {
      [SessionTypeId]: SessionTypeId,
      sessionId,
      targetId,
      send: (command, ...args) => guardSend(sendCommandFor(sessionId, command, args[0] as any, args[1])),
      sendRaw: (method, params, callOptions) => guardSend(sendRawFor(sessionId, method, params, callOptions)),
      events: (event) => guardStream(decodeEventStream(event, rawEventStream(sessionId, event.method, false))),
      eventsRaw: (method) => guardStream(rawEventStream(sessionId, method, false)),
      subscribe: (event) =>
        guardSubscribe(
          Effect.map(
            subscribeRawFor(sessionId, event.method, false),
            (stream) => decodeEventStream(event, stream)
          )
        ),
      subscribeRaw: (method) => guardSubscribe(subscribeRawFor(sessionId, method, false))
    }
  }

  const attach = (
    targetId: Cdp.TargetId,
    callOptions?: SendOptions | undefined
  ): Effect.Effect<CdpSession, CdpError.CdpError, Scope.Scope> =>
    Effect.acquireRelease(
      Effect.gen(function*() {
        const { sessionId } = yield* sendCommandFor(
          undefined,
          Cdp.Target.attachToTarget,
          { targetId, flatten: true },
          callOptions
        )
        detachedSessions.delete(sessionId)
        const state: AttachedSessionState = { detached: false }
        let set = liveAttached.get(sessionId)
        if (set === undefined) {
          set = new Set()
          liveAttached.set(sessionId, set)
        }
        set.add(state)
        return { session: makeSessionHandle(sessionId, targetId, state), state }
      }),
      ({ session, state }) =>
        Effect.gen(function*() {
          const set = liveAttached.get(session.sessionId)
          if (set !== undefined) {
            set.delete(state)
            if (set.size === 0) liveAttached.delete(session.sessionId)
          }
          const alreadyDetached = state.detached || detachedSessions.has(session.sessionId)
          const shouldDetach = terminalError === undefined && !alreadyDetached
          if (!state.detached) {
            markSessionDetached(session.sessionId, `CDP session ${session.sessionId} closed`)
          }
          if (shouldDetach) {
            const id = nextId++
            const frame = JSON.stringify({
              id,
              method: Cdp.Target.detachFromTarget.method,
              params: { sessionId: session.sessionId }
            })
            yield* transport.send(frame).pipe(Effect.ignore)
          }
        })
    ).pipe(Effect.map(({ session }) => session))

  return CdpClient.of({
    [TypeId]: TypeId,
    sessionId: undefined,
    send: (command, ...args) => sendCommandFor(undefined, command, args[0] as any, args[1]),
    sendRaw: (method, params, callOptions) => sendRawFor(undefined, method, params, callOptions),
    events: (event) => decodeEventStream(event, rawEventStream(undefined, event.method, false)),
    eventsRaw: (method, eventOptions) => rawEventStream(undefined, method, eventOptions?.allSessions === true),
    subscribe: (event) =>
      Effect.map(
        subscribeRawFor(undefined, event.method, false),
        (stream) => decodeEventStream(event, stream)
      ),
    subscribeRaw: (method, eventOptions) => subscribeRawFor(undefined, method, eventOptions?.allSessions === true),
    attach,
    session: makeSessionHandle
  })
})

/**
 * Layer that provides {@link CdpClient} from the {@link CdpTransport.CdpTransport}
 * service in context.
 *
 * @stability experimental
 * @category layers
 * @since 0.1.0
 */
export const layer = (options?: {
  readonly timeout?: Duration.Input | undefined
}): Layer.Layer<CdpClient, never, CdpTransport.CdpTransport> => Layer.effect(CdpClient, make(options))

/**
 * Layer that connects a {@link CdpClient} directly to a CDP WebSocket debugger
 * URL.
 *
 * **Example** (Attaching to a target and navigating with typed CDP commands)
 *
 * ```ts
 * import { Effect, Layer, Stream } from "effect"
 * import * as Socket from "effect/socket/Socket"
 * import { Cdp, CdpClient } from "kurogo/cdp"
 * import { Page } from "kurogo/cdp-protocol"
 *
 * const ClientLayer = CdpClient.layerWebSocket("ws://127.0.0.1:9222/devtools/browser/example").pipe(
 *   Layer.provide(Socket.layerWebSocketConstructorGlobal)
 * )
 *
 * const program = Effect.scoped(
 *   Effect.gen(function*() {
 *     const cdp = yield* CdpClient.CdpClient
 *     const { targetId } = yield* cdp.send(Cdp.Target.createTarget, { url: "about:blank" })
 *     const session = yield* cdp.attach(targetId)
 *     yield* session.send(Page.enable)
 *     const loads = yield* session.subscribe(Page.loadEventFired)
 *     yield* session.send(Page.navigate, { url: "https://example.com" })
 *     return yield* Stream.runHead(loads)
 *   })
 * ).pipe(Effect.provide(ClientLayer))
 * ```
 *
 * @stability experimental
 * @category layers
 * @since 0.1.0
 */
export const layerWebSocket = (
  url: string | Effect.Effect<string>,
  options?: {
    readonly timeout?: Duration.Input | undefined
    readonly openTimeout?: Duration.Input | undefined
    readonly protocols?: string | Array<string> | undefined
    readonly headers?: Readonly<Record<string, string>> | undefined
    readonly highWaterMark?: number | undefined
  }
): Layer.Layer<CdpClient, CdpError.CdpError, Socket.WebSocketConstructor> =>
  layer({ timeout: options?.timeout }).pipe(
    Layer.provide(
      CdpTransport.layerWebSocket(url, {
        openTimeout: options?.openTimeout,
        protocols: options?.protocols,
        headers: options?.headers,
        highWaterMark: options?.highWaterMark
      })
    )
  )
