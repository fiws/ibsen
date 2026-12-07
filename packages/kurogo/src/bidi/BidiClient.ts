/**
 * Scoped W3C WebDriver BiDi JSON-RPC client.
 *
 * `BidiClient` correlates outgoing commands with incoming `"success"` /
 * `"error"` responses by integer `id` and routes incoming `"event"` messages to
 * filtered `Stream` subscribers. Closing the client's `Scope` interrupts the
 * reader fiber, fails any remaining in-flight commands with
 * {@link BidiError.ClosedError}, and ends active event streams cleanly.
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
import type * as Bidi from "./Bidi.ts"
import * as BidiError from "./BidiError.ts"
import * as BidiTransport from "./BidiTransport.ts"

/**
 * Runtime type identifier for {@link BidiClient} instances.
 *
 * @stability experimental
 * @category type IDs
 * @since 0.1.0
 */
export const TypeId = "~kurogo/bidi/BidiClient" as const

/**
 * Per-command call options shared by `send` and `sendRaw`.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export interface SendOptions {
  /**
   * Maximum time to wait for the remote end to reply to this command.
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
 * `params` argument; commands with required properties enforce passing
 * `params`.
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
 * An untyped incoming WebDriver BiDi event frame.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export interface RawEvent {
  readonly method: string
  readonly params: Readonly<Record<string, unknown>>
}

/**
 * A scoped W3C WebDriver BiDi client connected to a
 * {@link BidiTransport.BidiTransport}.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export interface BidiClient {
  readonly [TypeId]: typeof TypeId

  /**
   * Sends a typed WebDriver BiDi {@link Bidi.Command} and resolves with its
   * decoded result.
   */
  readonly send: <Method extends string, Params, Result>(
    command: Bidi.Command<Method, Params, Result>,
    ...args: CommandArgs<Params>
  ) => Effect.Effect<Result, BidiError.BidiError>

  /**
   * Sends an arbitrary WebDriver BiDi command by method name without a
   * descriptor.
   */
  readonly sendRaw: (
    method: string,
    params?: Readonly<Record<string, unknown>> | undefined,
    options?: SendOptions | undefined
  ) => Effect.Effect<Readonly<Record<string, unknown>>, BidiError.BidiError>

  /**
   * Returns a lazy `Stream` of payloads for a typed WebDriver BiDi
   * {@link Bidi.Event}.
   *
   * **Gotchas**
   *
   * Subscription starts when the stream begins running. To guarantee that
   * events triggered by a subsequent command are not missed, call
   * `subscribe` before sending the command. Remote-end event delivery still
   * requires sending `session.subscribe`.
   */
  readonly events: <Method extends string, Params>(
    event: Bidi.Event<Method, Params>
  ) => Stream.Stream<Params, BidiError.BidiError>

  /**
   * Eagerly registers a local subscription for a typed WebDriver BiDi
   * {@link Bidi.Event} in the current `Scope` and returns a `Stream` backed by
   * that subscription.
   */
  readonly subscribe: <Method extends string, Params>(
    event: Bidi.Event<Method, Params>
  ) => Effect.Effect<Stream.Stream<Params, BidiError.BidiError>, BidiError.BidiError, Scope.Scope>

  /**
   * Returns a lazy `Stream` of raw WebDriver BiDi events, optionally filtered
   * to a single method name.
   */
  readonly eventsRaw: (method?: string | undefined) => Stream.Stream<RawEvent, BidiError.BidiError>

  /**
   * Eagerly subscribes to raw WebDriver BiDi events in the current `Scope`,
   * optionally filtered to a single method name.
   */
  readonly subscribeRaw: (
    method?: string | undefined
  ) => Effect.Effect<Stream.Stream<RawEvent, BidiError.BidiError>, BidiError.BidiError, Scope.Scope>
}

/**
 * Service tag for the active {@link BidiClient}.
 *
 * @stability experimental
 * @category services
 * @since 0.1.0
 */
export const BidiClient: Context.Service<BidiClient, BidiClient> = Context.Service<BidiClient>("kurogo/bidi/BidiClient")

/**
 * Returns whether a value is a {@link BidiClient}.
 *
 * @stability experimental
 * @category guards
 * @since 0.1.0
 */
export const isBidiClient = (u: unknown): u is BidiClient => Predicate.hasProperty(u, TypeId)

interface PendingCommand {
  readonly method: string
  readonly deferred: Deferred.Deferred<Readonly<Record<string, unknown>>, BidiError.BidiError>
}

interface EventSubscriber {
  readonly method: string | undefined
  readonly queue: Queue.Queue<RawEvent, Cause.Done | BidiError.BidiError>
}

const closedBidiError = (description: string): BidiError.BidiError =>
  new BidiError.BidiError({
    reason: new BidiError.ClosedError({ description })
  })

/**
 * Creates a scoped {@link BidiClient} over the
 * {@link BidiTransport.BidiTransport} service in context.
 *
 * **Details**
 *
 * Forks a single scoped reader fiber that parses incoming frames, settles
 * pending command responses, and dispatches events to active subscribers.
 * Closing the scope interrupts the reader fiber, fails any remaining pending
 * commands with {@link BidiError.ClosedError}, and ends active event streams
 * cleanly.
 *
 * @stability experimental
 * @category constructors
 * @since 0.1.0
 */
export const make: (options?: {
  /**
   * Default timeout applied to every command that does not specify its own
   * `timeout`. When omitted, commands wait until the remote end replies or the
   * fiber is interrupted.
   */
  readonly timeout?: Duration.Input | undefined
}) => Effect.Effect<BidiClient, never, Scope.Scope | BidiTransport.BidiTransport> = Effect.fnUntraced(
  function*(options?: {
    readonly timeout?: Duration.Input | undefined
  }) {
    const transport = yield* BidiTransport.BidiTransport
    const defaultTimeout = options?.timeout

    let nextId = 1
    let terminalError: BidiError.BidiError | undefined = undefined
    let terminalFailed = false
    const pending = new Map<number, PendingCommand>()
    const subscribers = new Set<EventSubscriber>()

    const shutdownAll = (error: BidiError.BidiError, failSubscribers: boolean) => {
      if (terminalError === undefined) {
        terminalError = error
        terminalFailed = failSubscribers
      }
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

    const handleFrame = (frame: string): Effect.Effect<void, BidiError.BidiError> =>
      Effect.suspend(() => {
        let parsed: unknown
        try {
          parsed = JSON.parse(frame)
        } catch (cause) {
          return Effect.fail(
            new BidiError.BidiError({
              reason: new BidiError.ProtocolError({
                description: "Invalid BiDi JSON frame",
                cause
              })
            })
          )
        }

        if (!Predicate.isObject(parsed)) {
          return Effect.fail(
            new BidiError.BidiError({
              reason: new BidiError.ProtocolError({
                description: "BiDi wire frame must be a JSON object"
              })
            })
          )
        }

        const messageType = parsed.type

        if (messageType === "success") {
          if (typeof parsed.id !== "number") {
            return Effect.fail(
              new BidiError.BidiError({
                reason: new BidiError.ProtocolError({
                  description: "BiDi success frame is missing numeric id"
                })
              })
            )
          }
          const entry = pending.get(parsed.id)
          if (entry === undefined) return Effect.void
          pending.delete(parsed.id)
          const result = Predicate.isObject(parsed.result) ? parsed.result : {}
          Deferred.doneUnsafe(entry.deferred, Effect.succeed(result))
          return Effect.void
        }

        if (messageType === "error") {
          const errorCode = typeof parsed.error === "string" ? parsed.error : undefined
          const description = typeof parsed.message === "string" ? parsed.message : "BiDi protocol error"
          const stacktrace = typeof parsed.stacktrace === "string" ? parsed.stacktrace : undefined

          if (typeof parsed.id === "number") {
            const entry = pending.get(parsed.id)
            if (entry === undefined) return Effect.void
            pending.delete(parsed.id)
            Deferred.doneUnsafe(
              entry.deferred,
              Effect.fail(
                new BidiError.BidiError({
                  reason: new BidiError.ProtocolError({
                    method: entry.method,
                    error: errorCode,
                    description,
                    stacktrace
                  })
                })
              )
            )
            return Effect.void
          }

          // Per W3C WebDriver BiDi ErrorResponse (`id: js-uint / null`), unattributed
          // errors (`id: null`) cannot be correlated to a specific command and should
          // not tear down unrelated in-flight commands or active event streams.
          if (parsed.id === null) {
            return Effect.void
          }

          return Effect.fail(
            new BidiError.BidiError({
              reason: new BidiError.ProtocolError({
                error: errorCode,
                description: "BiDi error frame is missing numeric or null id",
                stacktrace
              })
            })
          )
        }

        if (messageType === "event") {
          if (typeof parsed.method !== "string") {
            return Effect.fail(
              new BidiError.BidiError({
                reason: new BidiError.ProtocolError({
                  description: "BiDi event frame is missing string method"
                })
              })
            )
          }
          const params = Predicate.isObject(parsed.params) ? parsed.params : {}
          const event: RawEvent = { method: parsed.method, params }
          for (const sub of subscribers) {
            if (sub.method !== undefined && sub.method !== event.method) continue
            Queue.offerUnsafe(sub.queue, event)
          }
          return Effect.void
        }

        return Effect.fail(
          new BidiError.BidiError({
            reason: new BidiError.ProtocolError({
              description: "BiDi wire frame has unrecognized message type"
            })
          })
        )
      })

    yield* Stream.runForEach(transport.messages, handleFrame).pipe(
      Effect.onExit((exit) =>
        Effect.sync(() => {
          if (Exit.isFailure(exit)) {
            if (Cause.hasInterruptsOnly(exit.cause)) {
              shutdownAll(closedBidiError("BiDi client closed"), false)
              return
            }
            const squashed = Cause.squash(exit.cause)
            const error = BidiError.isBidiError(squashed)
              ? squashed
              : new BidiError.BidiError({
                reason: new BidiError.TransportError({
                  description: "BiDi transport stream failed",
                  cause: squashed
                })
              })
            shutdownAll(error, true)
            return
          }
          shutdownAll(closedBidiError("BiDi transport closed"), false)
        })
      ),
      Effect.ignore,
      Effect.forkScoped
    )

    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        shutdownAll(closedBidiError("BiDi client closed"), false)
      })
    )

    const sendRaw = (
      method: string,
      params?: Readonly<Record<string, unknown>> | undefined,
      callOptions?: SendOptions | undefined
    ): Effect.Effect<Readonly<Record<string, unknown>>, BidiError.BidiError> =>
      Effect.suspend(() => {
        if (terminalError !== undefined) return Effect.fail(terminalError)

        const id = nextId++
        const deferred = Deferred.makeUnsafe<Readonly<Record<string, unknown>>, BidiError.BidiError>()
        pending.set(id, { method, deferred })

        // W3C WebDriver BiDi requires `params` to be present on every command object.
        const payload = { id, method, params: params ?? {} }

        let frame: string
        try {
          frame = JSON.stringify(payload)
        } catch (cause) {
          pending.delete(id)
          return Effect.fail(
            new BidiError.BidiError({
              reason: new BidiError.ValidationError({
                description: `Failed to serialize BiDi params for ${method}`,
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
                  new BidiError.BidiError({
                    reason: new BidiError.TimeoutError({ method })
                  })
                )
            })
          )
      })

    const sendCommand = Effect.fnUntraced(function*<Method extends string, Params, Result>(
      command: Bidi.Command<Method, Params, Result>,
      params: Params | undefined,
      callOptions?: SendOptions | undefined
    ) {
      const encodedParams = command.encodeParams !== undefined
        ? yield* command.encodeParams(params as Params)
        : (params as Readonly<Record<string, unknown>> | undefined)
      const rawResult = yield* sendRaw(command.method, encodedParams, callOptions)
      if (command.decodeResult !== undefined) {
        return yield* command.decodeResult(rawResult)
      }
      return rawResult as unknown as Result
    })

    const send: BidiClient["send"] = (<Method extends string, Params, Result>(
      command: Bidi.Command<Method, Params, Result>,
      ...args: CommandArgs<Params>
    ) => sendCommand(command, args[0] as Params | undefined, args[1])) as BidiClient["send"]

    const acquireSubscriberQueue = (
      method: string | undefined
    ): Effect.Effect<Queue.Queue<RawEvent, Cause.Done | BidiError.BidiError>, BidiError.BidiError, Scope.Scope> =>
      Effect.acquireRelease(
        Effect.map(Queue.unbounded<RawEvent, Cause.Done | BidiError.BidiError>(), (queue) => {
          const sub: EventSubscriber = { method, queue }
          if (terminalError !== undefined) {
            if (terminalFailed) {
              Queue.failCauseUnsafe(queue, Cause.fail(terminalError))
            } else {
              Queue.endUnsafe(queue)
            }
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
      queue: Queue.Dequeue<RawEvent, Cause.Done | BidiError.BidiError>
    ): Stream.Stream<RawEvent, BidiError.BidiError> =>
      Stream.fromPull(
        Effect.succeed(
          Queue.take(queue).pipe(Effect.map((event) => [event] as const))
        )
      )

    const subscribeRaw: BidiClient["subscribeRaw"] = (method) =>
      Effect.map(acquireSubscriberQueue(method), streamFromQueueSingle)

    const eventsRaw: BidiClient["eventsRaw"] = (method) =>
      Stream.unwrap(Effect.map(acquireSubscriberQueue(method), Stream.fromQueue))

    const mapTypedEvent = <Method extends string, Params>(
      event: Bidi.Event<Method, Params>,
      stream: Stream.Stream<RawEvent, BidiError.BidiError>
    ): Stream.Stream<Params, BidiError.BidiError> =>
      event.decodeParams !== undefined
        ? Stream.mapEffect(stream, (raw) => event.decodeParams!(raw.params))
        : Stream.map(stream, (raw) => raw.params as unknown as Params)

    const subscribe: BidiClient["subscribe"] = (event) =>
      Effect.map(subscribeRaw(event.method), (stream) => mapTypedEvent(event, stream))

    const events: BidiClient["events"] = (event) => mapTypedEvent(event, eventsRaw(event.method))

    return BidiClient.of({
      [TypeId]: TypeId,
      send,
      sendRaw,
      events,
      subscribe,
      eventsRaw,
      subscribeRaw
    })
  }
)

/**
 * Layer that provides {@link BidiClient} from the
 * {@link BidiTransport.BidiTransport} service in context.
 *
 * @stability experimental
 * @category layers
 * @since 0.1.0
 */
export const layer = (options?: {
  readonly timeout?: Duration.Input | undefined
}): Layer.Layer<BidiClient, never, BidiTransport.BidiTransport> => Layer.effect(BidiClient, make(options))

/**
 * Creates a scoped {@link BidiClient} connected directly to a WebDriver BiDi
 * WebSocket URL.
 *
 * @stability experimental
 * @category constructors
 * @since 0.1.0
 */
export const makeWebSocket = (
  url: string | Effect.Effect<string>,
  options?: {
    readonly timeout?: Duration.Input | undefined
    readonly openTimeout?: Duration.Input | undefined
    readonly protocols?: string | Array<string> | undefined
    readonly headers?: Readonly<Record<string, string>> | undefined
    readonly highWaterMark?: number | undefined
  }
): Effect.Effect<BidiClient, BidiError.BidiError, Scope.Scope | Socket.WebSocketConstructor> =>
  Effect.flatMap(
    BidiTransport.makeWebSocket(url, {
      openTimeout: options?.openTimeout,
      protocols: options?.protocols,
      headers: options?.headers,
      highWaterMark: options?.highWaterMark
    }),
    (transport) =>
      make({ timeout: options?.timeout }).pipe(Effect.provideService(BidiTransport.BidiTransport, transport))
  )

/**
 * Layer that provides {@link BidiClient} connected directly to a WebDriver BiDi
 * WebSocket URL.
 *
 * **Example** (Starting a WebDriver BiDi session and subscribing to log events)
 *
 * ```ts
 * import { Effect, Layer, Stream } from "effect"
 * import * as Socket from "effect/socket/Socket"
 * import { BidiClient } from "kurogo/bidi"
 * import { Log, Session } from "kurogo/bidi-protocol"
 *
 * const ClientLayer = BidiClient.layerWebSocket("ws://127.0.0.1:9222/session").pipe(
 *   Layer.provide(Socket.layerWebSocketConstructorGlobal)
 * )
 *
 * const program = Effect.scoped(
 *   Effect.gen(function*() {
 *     const bidi = yield* BidiClient.BidiClient
 *     yield* bidi.send(Session.new$, { capabilities: {} })
 *     const entries = yield* bidi.subscribe(Log.entryAdded)
 *     yield* bidi.send(Session.subscribe, { events: ["log.entryAdded"] })
 *     return yield* Stream.runHead(entries)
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
): Layer.Layer<BidiClient, BidiError.BidiError, Socket.WebSocketConstructor> =>
  Layer.effect(BidiClient, makeWebSocket(url, options))
