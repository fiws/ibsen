/**
 * Shared test doubles and assertions for `@ibsen/cdp` runtime tests.
 */
import { assert } from "@effect/vitest"
import { Cause, Deferred, Effect, Layer, Queue, Ref, Stream } from "effect"
import { CdpError, CdpTransport } from "@ibsen/cdp"
import * as Socket from "effect/socket/Socket"

export interface SentFrame {
  readonly id: number
  readonly method: string
  readonly params?: Record<string, unknown>
  readonly sessionId?: string
}

/**
 * In-memory `CdpTransport` double backed by queues and a `Ref` counter.
 */
export const makeTransportHarness = Effect.gen(function*() {
  const incoming = yield* Queue.unbounded<string, Cause.Done | CdpError.CdpError>()
  const sent = yield* Ref.make<ReadonlyArray<SentFrame>>([])
  const sentQueue = yield* Queue.unbounded<SentFrame>()

  const transport = CdpTransport.make({
    send: Effect.fnUntraced(function*(frame: string) {
      const parsed = JSON.parse(frame) as SentFrame
      yield* Ref.update(sent, (all) => [...all, parsed])
      yield* Queue.offer(sentQueue, parsed)
    }),
    messages: Stream.fromQueue(incoming)
  })

  const push = (message: unknown) =>
    Queue.offer(incoming, typeof message === "string" ? message : JSON.stringify(message))
  const fail = (error: CdpError.CdpError) => Queue.failCause(incoming, Cause.fail(error))
  const close = () => Queue.end(incoming)
  const nextSent = Queue.take(sentQueue)
  const sentFrames = Ref.get(sent)

  return { transport, push, fail, close, nextSent, sentFrames }
})

export interface WsConnection {
  readonly url: string
  readonly options: Socket.WebSocketConstructorOptions | undefined
  readonly received: Queue.Queue<SentFrame>
  readonly closed: Deferred.Deferred<number>
  readonly send: (message: unknown) => Effect.Effect<void>
  readonly close: (code?: number, reason?: string) => Effect.Effect<void>
}

/**
 * In-memory `Socket.WebSocketConstructor` double for testing `makeWebSocket`
 * and `CdpClient.layerWebSocket` without opening real sockets.
 */
export const wsServer = Effect.gen(function*() {
  const connections = yield* Queue.unbounded<WsConnection>()

  const layer = Layer.succeed(
    Socket.WebSocketConstructor,
    (url, options) => {
      const inbox = Effect.runSync(Queue.unbounded<SentFrame>())
      const closedWith = Deferred.makeUnsafe<number>()
      let listeners: Array<{
        readonly type: "open" | "message" | "error" | "close"
        readonly listener: (event: Socket.WebSocketEvent) => void
        readonly once: boolean
      }> = []

      const dispatch = (type: "open" | "message" | "error" | "close", event: Socket.WebSocketEvent) => {
        const current = listeners
        listeners = current.filter((entry) => !(entry.type === type && entry.once))
        for (const entry of current) {
          if (entry.type === type) entry.listener(event)
        }
      }

      const ws = {
        readyState: 0,
        addEventListener(type, listener, opts) {
          listeners.push({ type, listener, once: opts?.once === true })
          if (type === "open" && ws.readyState === 0) {
            ws.readyState = 1
            queueMicrotask(() => {
              if (ws.readyState === 1) dispatch("open", { type: "open" })
            })
          }
        },
        removeEventListener(type, listener) {
          listeners = listeners.filter((entry) => entry.type !== type || entry.listener !== listener)
        },
        send(data) {
          const text = typeof data === "string" ? data : new TextDecoder().decode(data)
          Queue.offerUnsafe(inbox, JSON.parse(text) as SentFrame)
        },
        close(code = 1000, reason) {
          if (ws.readyState >= 2) return
          ws.readyState = 3
          Deferred.doneUnsafe(closedWith, Effect.succeed(code))
          dispatch("close", { code, reason: reason ?? "" })
        }
      } satisfies Socket.WebSocketLike & { readyState: number }

      Queue.offerUnsafe(connections, {
        url,
        options,
        received: inbox,
        closed: closedWith,
        send: (message) =>
          Effect.sync(() =>
            dispatch("message", {
              data: typeof message === "string" ? message : JSON.stringify(message)
            })
          ),
        close: (code = 1000, reason) =>
          Effect.sync(() => {
            if (ws.readyState >= 2) return
            ws.readyState = 3
            Deferred.doneUnsafe(closedWith, Effect.succeed(code))
            dispatch("close", { code, reason: reason ?? "" })
          })
      })
      return ws
    }
  )

  return { layer, connections }
})

/**
 * Runs `effect`, asserts it fails with a typed `CdpError` whose `reason._tag`
 * equals `tag`, and returns that narrowed reason.
 */
export const expectReason =
  <Tag extends CdpError.CdpErrorReason["_tag"]>(tag: Tag) => <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.map(Effect.flip(effect), (error) => {
      assert.instanceOf(error, CdpError.CdpError)
      assert.isTrue(CdpError.isCdpError(error))
      assert.isTrue(CdpError.isCdpErrorReason(error.reason))
      assert.strictEqual(error.reason._tag, tag)
      return error.reason as Extract<CdpError.CdpErrorReason, { _tag: Tag }>
    })
