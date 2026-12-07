/**
 * Frame transports for `CdpClient`.
 *
 * A `CdpTransport` exchanges serialized JSON text frames with a CDP target over
 * WebSocket (`makeWebSocket`, `makeSocket`) or Chromium's NUL-delimited
 * `--remote-debugging-pipe` (`makePipe`, `makeChildProcess`).
 *
 * @stability experimental
 * @since 0.1.0
 */
import * as Cause from "effect/Cause"
import * as Context from "effect/Context"
import type * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Layer from "effect/Layer"
import * as Predicate from "effect/Predicate"
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner"
import type * as Pull from "effect/Pull"
import * as Queue from "effect/Queue"
import type * as Scope from "effect/Scope"
import type * as Sink from "effect/Sink"
import * as Socket from "effect/socket/Socket"
import * as Stream from "effect/Stream"
import * as CdpError from "./CdpError.ts"

/**
 * Runtime type identifier for `CdpTransport` instances.
 *
 * @stability experimental
 * @category type IDs
 * @since 0.1.0
 */
export const TypeId = "~kurogo/cdp/CdpTransport" as const

/**
 * Bidirectional CDP JSON frame transport.
 *
 * **Details**
 *
 * `send` transmits a single serialized CDP JSON frame. `messages` is a stream
 * of incoming serialized CDP JSON frames from the remote peer.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export interface CdpTransport {
  readonly [TypeId]: typeof TypeId
  readonly send: (frame: string) => Effect.Effect<void, CdpError.CdpError>
  readonly messages: Stream.Stream<string, CdpError.CdpError>
}

/**
 * Service tag for the active {@link CdpTransport}.
 *
 * @stability experimental
 * @category services
 * @since 0.1.0
 */
export const CdpTransport: Context.Service<CdpTransport, CdpTransport> = Context.Service<CdpTransport>(
  "kurogo/cdp/CdpTransport"
)

/**
 * Returns whether a value is a {@link CdpTransport}.
 *
 * @stability experimental
 * @category guards
 * @since 0.1.0
 */
export const isCdpTransport = (u: unknown): u is CdpTransport => Predicate.hasProperty(u, TypeId)

/**
 * Constructs a {@link CdpTransport} from a send function and incoming message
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
  readonly send: (frame: string) => Effect.Effect<void, CdpError.CdpError>
  readonly messages: Stream.Stream<string, CdpError.CdpError>
}): CdpTransport =>
  CdpTransport.of({
    [TypeId]: TypeId,
    send: options.send,
    messages: options.messages
  })

const socketErrorToCdpError = (error: Socket.SocketError): CdpError.CdpError => {
  if (error.reason._tag === "SocketCloseError") {
    return new CdpError.CdpError({
      reason: new CdpError.TransportError({
        closeCode: error.reason.code,
        description: error.reason.closeReason ?? error.message,
        cause: error
      })
    })
  }
  return new CdpError.CdpError({
    reason: new CdpError.TransportError({
      description: error.message,
      cause: error
    })
  })
}

/**
 * Creates a scoped {@link CdpTransport} backed by an Effect `Socket`.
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
) => Effect.Effect<CdpTransport, CdpError.CdpError, Scope.Scope> = Effect.fnUntraced(function*(socket: Socket.Socket) {
  const writer = yield* socket.writer
  const pull = yield* Socket.readerString(socket).pipe(Effect.mapError(socketErrorToCdpError))
  const mappedPull = Effect.mapError(pull, socketErrorToCdpError)

  return make({
    send: (frame) => writer.write(frame).pipe(Effect.mapError(socketErrorToCdpError)),
    messages: Stream.fromPull(Effect.succeed(mappedPull))
  })
})

/**
 * Layer that provides {@link CdpTransport} from the `Socket` service in context.
 *
 * @stability experimental
 * @category layers
 * @since 0.1.0
 */
export const layerSocket: Layer.Layer<CdpTransport, CdpError.CdpError, Socket.Socket> = Layer.effect(
  CdpTransport,
  Effect.flatMap(Socket.Socket, makeSocket)
)

/**
 * Creates a scoped {@link CdpTransport} connected to a CDP WebSocket debugger
 * URL.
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
): Effect.Effect<CdpTransport, CdpError.CdpError, Scope.Scope | Socket.WebSocketConstructor> =>
  Effect.flatMap(Socket.makeWebSocket(url, options), makeSocket)

/**
 * Layer that provides {@link CdpTransport} connected to a CDP WebSocket
 * debugger URL.
 *
 * **Example** (Providing a WebSocket transport to `CdpClient.layer`)
 *
 * ```ts
 * import { Layer } from "effect"
 * import * as Socket from "effect/socket/Socket"
 * import { CdpClient, CdpTransport } from "kurogo/cdp"
 *
 * const TransportLayer = CdpTransport.layerWebSocket("ws://127.0.0.1:9222/devtools/browser/example", {
 *   openTimeout: "5 seconds"
 * }).pipe(Layer.provide(Socket.layerWebSocketConstructorGlobal))
 *
 * const ClientLayer = CdpClient.layer({ timeout: "10 seconds" }).pipe(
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
): Layer.Layer<CdpTransport, CdpError.CdpError, Socket.WebSocketConstructor> =>
  Layer.effect(CdpTransport, makeWebSocket(url, options))

const textEncoder = new TextEncoder()

const encodeNulFrame = (frame: string): Uint8Array => {
  const encoded = textEncoder.encode(frame)
  const out = new Uint8Array(encoded.byteLength + 1)
  out.set(encoded, 0)
  out[encoded.byteLength] = 0
  return out
}

const concatBytes = (parts: ReadonlyArray<Uint8Array>, totalLength: number): Uint8Array => {
  if (parts.length === 1) return parts[0]
  const out = new Uint8Array(totalLength)
  let offset = 0
  for (let i = 0; i < parts.length; i++) {
    out.set(parts[i], offset)
    offset += parts[i].byteLength
  }
  return out
}

const pipeNulFrames = <E>(
  stream: Stream.Stream<Uint8Array, E>,
  maxMessageBytes?: number | undefined
): Stream.Stream<string, CdpError.CdpError> =>
  Stream.transformPull(stream, (upstream) =>
    Effect.sync(() => {
      const decoder = new TextDecoder("utf-8")
      let pendingParts: Array<Uint8Array> = []
      let pendingBytes = 0
      let finished = false

      const appendPending = (slice: Uint8Array, copy: boolean): CdpError.CdpError | undefined => {
        if (slice.byteLength === 0) return undefined
        pendingBytes += slice.byteLength
        if (maxMessageBytes !== undefined && pendingBytes > maxMessageBytes) {
          return new CdpError.CdpError({
            reason: new CdpError.ProtocolError({
              description: `CDP pipe message exceeded maxMessageBytes (${maxMessageBytes})`
            })
          })
        }
        pendingParts.push(copy ? slice.slice() : slice)
        return undefined
      }

      const flushFrame = (): string => {
        if (pendingBytes === 0) return ""
        const bytes = concatBytes(pendingParts, pendingBytes)
        pendingParts = []
        pendingBytes = 0
        return decoder.decode(bytes)
      }

      const pull: Pull.Pull<readonly [string, ...Array<string>], CdpError.CdpError> = Effect.suspend(() => {
        if (finished) return Cause.done()
        return upstream.pipe(
          Effect.matchEffect({
            onFailure: (error): Pull.Pull<never, CdpError.CdpError> => {
              finished = true
              if (Cause.isDone(error)) {
                if (pendingBytes > 0) {
                  return Effect.fail(
                    new CdpError.CdpError({
                      reason: new CdpError.TransportError({
                        description: "CDP pipe ended with an incomplete frame"
                      })
                    })
                  )
                }
                return Cause.done()
              }
              return Effect.fail(
                new CdpError.CdpError({
                  reason: new CdpError.TransportError({
                    description: "CDP pipe read failed",
                    cause: error
                  })
                })
              )
            },
            onSuccess: (chunks) => {
              const frames: Array<string> = []
              for (let c = 0; c < chunks.length; c++) {
                const chunk = chunks[c]
                let start = 0
                for (let i = 0; i < chunk.byteLength; i++) {
                  if (chunk[i] === 0) {
                    const slice = chunk.subarray(start, i)
                    if (pendingBytes === 0) {
                      if (maxMessageBytes !== undefined && slice.byteLength > maxMessageBytes) {
                        finished = true
                        return Effect.fail(
                          new CdpError.CdpError({
                            reason: new CdpError.ProtocolError({
                              description: `CDP pipe message exceeded maxMessageBytes (${maxMessageBytes})`
                            })
                          })
                        )
                      }
                      if (slice.byteLength > 0) frames.push(decoder.decode(slice))
                    } else {
                      const overflow = appendPending(slice, false)
                      if (overflow !== undefined) {
                        finished = true
                        return Effect.fail(overflow)
                      }
                      const frame = flushFrame()
                      if (frame.length > 0) frames.push(frame)
                    }
                    start = i + 1
                  }
                }
                if (start < chunk.byteLength) {
                  const overflow = appendPending(chunk.subarray(start), true)
                  if (overflow !== undefined) {
                    finished = true
                    return Effect.fail(overflow)
                  }
                }
              }
              if (frames.length === 0) return pull
              return Effect.succeed(frames as unknown as readonly [string, ...Array<string>])
            }
          })
        )
      })

      return pull
    }))

/**
 * Creates a scoped {@link CdpTransport} over a NUL-delimited byte pipe, such as
 * Chromium's `--remote-debugging-pipe` protocol.
 *
 * **Details**
 *
 * Outgoing frames are UTF-8 encoded and terminated with a single `0x00` byte.
 * Incoming byte chunks are accumulated across chunk boundaries and split on
 * `0x00` before UTF-8 decoding.
 *
 * @stability experimental
 * @category constructors
 * @since 0.1.0
 */
export const makePipe: <E>(options: {
  readonly input: Sink.Sink<void, Uint8Array, never, E>
  readonly output: Stream.Stream<Uint8Array, E>
  readonly maxMessageBytes?: number | undefined
}) => Effect.Effect<CdpTransport, never, Scope.Scope> = Effect.fnUntraced(function*<E>(options: {
  readonly input: Sink.Sink<void, Uint8Array, never, E>
  readonly output: Stream.Stream<Uint8Array, E>
  readonly maxMessageBytes?: number | undefined
}) {
  const outgoing = yield* Queue.unbounded<Uint8Array, Cause.Done>()
  let closedError: CdpError.CdpError | undefined = undefined

  yield* Stream.fromQueue(outgoing).pipe(
    Stream.run(options.input),
    Effect.onExit((exit) =>
      Effect.sync(() => {
        if (closedError === undefined) {
          closedError = Exit.isFailure(exit) && !Cause.hasInterruptsOnly(exit.cause)
            ? new CdpError.CdpError({
              reason: new CdpError.TransportError({
                description: "CDP pipe write failed",
                cause: Cause.squash(exit.cause)
              })
            })
            : new CdpError.CdpError({
              reason: new CdpError.ClosedError({ description: "CDP pipe closed" })
            })
        }
        Queue.endUnsafe(outgoing)
      })
    ),
    Effect.ignore,
    Effect.forkScoped
  )

  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      if (closedError === undefined) {
        closedError = new CdpError.CdpError({
          reason: new CdpError.ClosedError({ description: "CDP pipe transport closed" })
        })
      }
      Queue.endUnsafe(outgoing)
    })
  )

  const send = (frame: string): Effect.Effect<void, CdpError.CdpError> =>
    Effect.suspend(() => {
      if (closedError !== undefined) return Effect.fail(closedError)
      const bytes = encodeNulFrame(frame)
      if (!Queue.offerUnsafe(outgoing, bytes)) {
        return Effect.fail(
          closedError ?? new CdpError.CdpError({
            reason: new CdpError.ClosedError({ description: "CDP pipe closed" })
          })
        )
      }
      return Effect.void
    })

  return make({
    send,
    messages: pipeNulFrames(options.output, options.maxMessageBytes)
  })
})

/**
 * Layer that provides {@link CdpTransport} over a NUL-delimited byte pipe.
 *
 * @stability experimental
 * @category layers
 * @since 0.1.0
 */
export const layerPipe = <E>(options: {
  readonly input: Sink.Sink<void, Uint8Array, never, E>
  readonly output: Stream.Stream<Uint8Array, E>
  readonly maxMessageBytes?: number | undefined
}): Layer.Layer<CdpTransport> => Layer.effect(CdpTransport, makePipe(options))

/**
 * Creates a scoped {@link CdpTransport} connected to a browser child process
 * launched with `--remote-debugging-pipe`.
 *
 * **Details**
 *
 * By default, writes NUL-delimited commands to file descriptor `3` and reads
 * NUL-delimited responses and events from file descriptor `4`, matching
 * Chromium's pipe convention. Configure `additionalFds` on `ChildProcess.make`
 * with `{ fd3: { type: "input" }, fd4: { type: "output" } }`.
 *
 * @stability experimental
 * @category constructors
 * @since 0.1.0
 */
export const makeChildProcess = (
  handle: ChildProcessSpawner.ChildProcessHandle,
  options?: {
    readonly inputFd?: number | undefined
    readonly outputFd?: number | undefined
    readonly maxMessageBytes?: number | undefined
  }
): Effect.Effect<CdpTransport, never, Scope.Scope> =>
  makePipe({
    input: handle.getInputFd(options?.inputFd ?? 3),
    output: handle.getOutputFd(options?.outputFd ?? 4),
    maxMessageBytes: options?.maxMessageBytes
  })
