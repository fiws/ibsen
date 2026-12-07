/**
 * Frame transports for `BidiClient`.
 *
 * A {@link BidiTransport} exchanges serialized JSON text frames with a
 * WebDriver BiDi remote end over WebSocket (`makeWebSocket`, `makeSocket`) or
 * an in-memory test transport (`make`).
 *
 * @stability experimental
 * @since 0.1.0
 */
import * as Context from "effect/Context"
import type * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Predicate from "effect/Predicate"
import type * as Scope from "effect/Scope"
import * as Socket from "effect/socket/Socket"
import * as Stream from "effect/Stream"
import * as BidiError from "./BidiError.ts"

/**
 * Runtime type identifier for {@link BidiTransport} instances.
 *
 * @stability experimental
 * @category type IDs
 * @since 0.1.0
 */
export const TypeId = "~kurogo/bidi/BidiTransport" as const

/**
 * Bidirectional WebDriver BiDi JSON frame transport.
 *
 * **Details**
 *
 * `send` transmits a single serialized BiDi JSON frame. `messages` is a stream
 * of incoming serialized BiDi JSON frames from the remote peer.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export interface BidiTransport {
  readonly [TypeId]: typeof TypeId
  readonly send: (frame: string) => Effect.Effect<void, BidiError.BidiError>
  readonly messages: Stream.Stream<string, BidiError.BidiError>
}

/**
 * Service tag for the active {@link BidiTransport}.
 *
 * @stability experimental
 * @category services
 * @since 0.1.0
 */
export const BidiTransport: Context.Service<BidiTransport, BidiTransport> = Context.Service<BidiTransport>(
  "kurogo/bidi/BidiTransport"
)

/**
 * Returns whether a value is a {@link BidiTransport}.
 *
 * @stability experimental
 * @category guards
 * @since 0.1.0
 */
export const isBidiTransport = (u: unknown): u is BidiTransport => Predicate.hasProperty(u, TypeId)

/**
 * Constructs a {@link BidiTransport} from a send function and incoming message
 * stream.
 *
 * **When to use**
 *
 * Use to implement custom transports or scripted in-memory transports for
 * testing.
 *
 * @stability experimental
 * @category constructors
 * @since 0.1.0
 */
export const make = (options: {
  readonly send: (frame: string) => Effect.Effect<void, BidiError.BidiError>
  readonly messages: Stream.Stream<string, BidiError.BidiError>
}): BidiTransport =>
  BidiTransport.of({
    [TypeId]: TypeId,
    send: options.send,
    messages: options.messages
  })

const socketErrorToBidiError = (error: Socket.SocketError): BidiError.BidiError => {
  if (error.reason._tag === "SocketCloseError") {
    return new BidiError.BidiError({
      reason: new BidiError.TransportError({
        closeCode: error.reason.code,
        description: error.reason.closeReason ?? error.message,
        cause: error
      })
    })
  }
  return new BidiError.BidiError({
    reason: new BidiError.TransportError({
      description: error.message,
      cause: error
    })
  })
}

/**
 * Creates a scoped {@link BidiTransport} backed by an Effect `Socket`.
 *
 * **Details**
 *
 * Acquiring this transport dials the socket immediately so connection errors
 * fail fast during acquisition. Closing the scope closes the underlying socket.
 *
 * @stability experimental
 * @category constructors
 * @since 0.1.0
 */
export const makeSocket: (
  socket: Socket.Socket
) => Effect.Effect<BidiTransport, BidiError.BidiError, Scope.Scope> = Effect.fnUntraced(
  function*(socket: Socket.Socket) {
    const writer = yield* socket.writer
    const pull = yield* Socket.readerString(socket).pipe(Effect.mapError(socketErrorToBidiError))
    const mappedPull = Effect.mapError(pull, socketErrorToBidiError)

    return make({
      send: (frame) => writer.write(frame).pipe(Effect.mapError(socketErrorToBidiError)),
      messages: Stream.fromPull(Effect.succeed(mappedPull))
    })
  }
)

/**
 * Layer that provides {@link BidiTransport} from the `Socket` service in
 * context.
 *
 * @stability experimental
 * @category layers
 * @since 0.1.0
 */
export const layerSocket: Layer.Layer<BidiTransport, BidiError.BidiError, Socket.Socket> = Layer.effect(
  BidiTransport,
  Effect.flatMap(Socket.Socket, makeSocket)
)

/**
 * Creates a scoped {@link BidiTransport} connected to a WebDriver BiDi
 * WebSocket URL.
 *
 * @stability experimental
 * @category constructors
 * @since 0.1.0
 */
export const makeWebSocket = (
  url: string | Effect.Effect<string>,
  options?: {
    readonly openTimeout?: Duration.Input | undefined
    readonly protocols?: string | Array<string> | undefined
    readonly headers?: Readonly<Record<string, string>> | undefined
    readonly highWaterMark?: number | undefined
  }
): Effect.Effect<BidiTransport, BidiError.BidiError, Scope.Scope | Socket.WebSocketConstructor> =>
  Effect.flatMap(Socket.makeWebSocket(url, options), makeSocket)

/**
 * Layer that provides {@link BidiTransport} connected to a WebDriver BiDi
 * WebSocket URL.
 *
 * **Example** (Providing a WebSocket transport to `BidiClient.layer`)
 *
 * ```ts
 * import { Layer } from "effect"
 * import * as Socket from "effect/socket/Socket"
 * import { BidiClient, BidiTransport } from "kurogo/bidi"
 *
 * const TransportLayer = BidiTransport.layerWebSocket("ws://127.0.0.1:9222/session", {
 *   openTimeout: "5 seconds"
 * }).pipe(Layer.provide(Socket.layerWebSocketConstructorGlobal))
 *
 * const ClientLayer = BidiClient.layer({ timeout: "10 seconds" }).pipe(
 *   Layer.provide(TransportLayer)
 * )
 * ```
 *
 * @stability experimental
 * @category layers
 * @since 0.1.0
 */
export const layerWebSocket = (
  url: string | Effect.Effect<string>,
  options?: {
    readonly openTimeout?: Duration.Input | undefined
    readonly protocols?: string | Array<string> | undefined
    readonly headers?: Readonly<Record<string, string>> | undefined
    readonly highWaterMark?: number | undefined
  }
): Layer.Layer<BidiTransport, BidiError.BidiError, Socket.WebSocketConstructor> =>
  Layer.effect(BidiTransport, makeWebSocket(url, options))
