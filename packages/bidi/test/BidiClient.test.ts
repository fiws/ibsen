import { assert, describe, it } from "@effect/vitest"
import { type Cause, Effect, Exit, Fiber, Layer, Option, Queue, Schema, Scope, Stream } from "effect"
import { Bidi, BidiClient, BidiError, BidiTransport } from "@ibsen/bidi"
import * as Socket from "effect/socket/Socket"
import * as TestClock from "effect/testing/TestClock"

const makeMockTransport = Effect.fnUntraced(function*(
  handler?: (
    cmd: { readonly id: number; readonly method: string; readonly params: Record<string, unknown> },
    push: (msg: unknown) => void
  ) => void
) {
  const incoming = yield* Queue.unbounded<string, Cause.Done | BidiError.BidiError>()
  const sent: Array<{ readonly id: number; readonly method: string; readonly params: Record<string, unknown> }> = []

  const push = (msg: unknown) => {
    Queue.offerUnsafe(incoming, typeof msg === "string" ? msg : JSON.stringify(msg))
  }

  const transport = BidiTransport.make({
    send: (frame) =>
      Effect.sync(() => {
        const parsed = JSON.parse(frame) as {
          readonly id: number
          readonly method: string
          readonly params: Record<string, unknown>
        }
        sent.push(parsed)
        handler?.(parsed, push)
      }),
    messages: Stream.fromQueue(incoming)
  })

  return { transport, sent, push, incoming }
})

describe("BidiClient & Bidi", () => {
  it.effect("sends commands with required params object, correlates success/error responses, and streams events", () =>
    Effect.gen(function*() {
      const mock = yield* makeMockTransport((cmd, push) => {
        if (cmd.method === "session.status") {
          push({ type: "success", id: cmd.id, result: { ready: true, message: "ready" } })
          return
        }
        if (cmd.method === "browsingContext.navigate") {
          if (cmd.params.url === "https://fail.test") {
            push({
              type: "error",
              id: cmd.id,
              error: "no such frame",
              message: "Context not found",
              stacktrace: "at frame"
            })
            return
          }
          push({ type: "success", id: cmd.id, result: { navigation: "nav-1", url: cmd.params.url } })
        }
      })

      const navigate = Bidi.command<
        { readonly context: string; readonly url: string },
        { readonly navigation: string | null; readonly url: string }
      >()("browsingContext.navigate")

      const loadEvent = Bidi.event<{ readonly context: string; readonly url: string }>()("browsingContext.load")

      const clientLayer = BidiClient.layer().pipe(
        Layer.provide(Layer.succeed(BidiTransport.BidiTransport, mock.transport))
      )

      yield* Effect.scoped(
        Effect.gen(function*() {
          const client = yield* BidiClient.BidiClient
          assert.isTrue(BidiClient.isBidiClient(client))
          assert.isTrue(Bidi.isCommand(navigate))
          assert.isTrue(Bidi.isEvent(loadEvent))

          const status = yield* client.send(Bidi.Session.status)
          assert.deepStrictEqual(status, { ready: true, message: "ready" })
          // BiDi requires params object even for void commands
          assert.deepStrictEqual(mock.sent[0].params, {})

          const navRes = yield* client.send(navigate, { context: "ctx-1", url: "https://example.com" })
          assert.strictEqual(navRes.navigation, "nav-1")

          const err = yield* client.send(navigate, { context: "missing", url: "https://fail.test" }).pipe(Effect.flip)
          assert.isTrue(BidiError.isBidiError(err))
          assert.isTrue(BidiError.isBidiErrorReason(err.reason))
          assert.strictEqual(err.reason._tag, "ProtocolError")
          if (err.reason._tag === "ProtocolError") {
            assert.strictEqual(err.reason.method, "browsingContext.navigate")
            assert.strictEqual(err.reason.error, "no such frame")
            assert.strictEqual(err.reason.stacktrace, "at frame")
          }

          const stream = yield* client.subscribe(loadEvent)
          mock.push({
            type: "event",
            method: "browsingContext.domContentLoaded",
            params: { context: "ctx-1", url: "https://example.com" }
          })
          mock.push({
            type: "event",
            method: "browsingContext.load",
            params: { context: "ctx-1", url: "https://example.com/1" }
          })
          mock.push({
            type: "event",
            method: "browsingContext.load",
            params: { context: "ctx-1", url: "https://example.com/2" }
          })

          // Sequential partial reads on a scoped subscription must not drop buffered events
          const first = yield* Stream.runCollect(Stream.take(stream, 1))
          const second = yield* Stream.runCollect(Stream.take(stream, 1))
          assert.deepStrictEqual(first, [{ context: "ctx-1", url: "https://example.com/1" }])
          assert.deepStrictEqual(second, [{ context: "ctx-1", url: "https://example.com/2" }])
        })
      ).pipe(Effect.provide(clientLayer))
    }))

  it.effect("correlates out-of-order concurrent commands, isolates id:null errors, and cleans up interrupted calls", () =>
    Effect.gen(function*() {
      const mock = yield* makeMockTransport()
      const echo = Bidi.command<{ readonly n: number }, { readonly n: number }>()("custom.echo")

      yield* Effect.scoped(
        Effect.gen(function*() {
          const client = yield* BidiClient.make().pipe(
            Effect.provideService(BidiTransport.BidiTransport, mock.transport)
          )

          const f1 = yield* Effect.forkChild(client.send(echo, { n: 1 }))
          const f2 = yield* Effect.forkChild(client.send(echo, { n: 2 }))
          const f3 = yield* Effect.forkChild(client.send(echo, { n: 3 }))
          yield* Effect.yieldNow

          assert.strictEqual(mock.sent.length, 3)

          // Unattributed error (`id: null`) must not poison unrelated in-flight commands
          mock.push({ type: "error", id: null, error: "invalid argument", message: "bad frame" })

          // Interrupt f2 and resolve f3 before f1 (out-of-order)
          yield* Fiber.interrupt(f2)
          mock.push({ type: "success", id: mock.sent[2].id, result: { n: 3 } })
          mock.push({ type: "success", id: mock.sent[1].id, result: { n: 2 } })
          mock.push({ type: "success", id: mock.sent[0].id, result: { n: 1 } })

          assert.deepStrictEqual(yield* Fiber.join(f3), { n: 3 })
          assert.deepStrictEqual(yield* Fiber.join(f1), { n: 1 })
        })
      )
    }))

  it.effect("handles malformed frames and transport EOF cleanly", () =>
    Effect.gen(function*() {
      const hang = Bidi.command("custom.hang")

      // Malformed success frame missing numeric id fails pending commands with ProtocolError
      const badMock = yield* makeMockTransport()
      yield* Effect.scoped(
        Effect.gen(function*() {
          const client = yield* BidiClient.make().pipe(
            Effect.provideService(BidiTransport.BidiTransport, badMock.transport)
          )
          const pending = yield* client.send(hang).pipe(Effect.flip, Effect.forkChild)
          yield* Effect.yieldNow
          badMock.push({ type: "success", result: {} })
          const err = yield* Fiber.join(pending)
          assert.strictEqual(err.reason._tag, "ProtocolError")
          assert.include(err.reason.message, "numeric id")
        })
      )

      // Transport EOF ends event streams cleanly and fails pending commands with ClosedError
      const eofMock = yield* makeMockTransport()
      yield* Effect.scoped(
        Effect.gen(function*() {
          const client = yield* BidiClient.make().pipe(
            Effect.provideService(BidiTransport.BidiTransport, eofMock.transport)
          )
          const events = yield* client.subscribeRaw()
          const pending = yield* client.send(hang).pipe(Effect.flip, Effect.forkChild)
          yield* Effect.yieldNow
          Queue.endUnsafe(eofMock.incoming)
          const err = yield* Fiber.join(pending)
          assert.strictEqual(err.reason._tag, "ClosedError")
          const remaining = yield* Stream.runCollect(events)
          assert.deepStrictEqual(remaining, [])
        })
      )
    }))

  it.effect("supports commandSchema, eventSchema, timeouts, and scope close cleanup", () =>
    Effect.gen(function*() {
      const mock = yield* makeMockTransport((cmd, push) => {
        if (cmd.method === "custom.echo") {
          push({ type: "success", id: cmd.id, result: { echoed: cmd.params.text } })
        }
        // custom.hang intentionally never replies
      })

      const echo = Bidi.commandSchema("custom.echo", {
        params: Schema.Struct({ text: Schema.String }),
        result: Schema.Struct({ echoed: Schema.String })
      })
      const hang = Bidi.command("custom.hang")
      const customEv = Bidi.eventSchema("custom.ev", Schema.Struct({ count: Schema.Number }))

      const clientLayer = BidiClient.layer({ timeout: "30 millis" }).pipe(
        Layer.provide(Layer.succeed(BidiTransport.BidiTransport, mock.transport))
      )

      yield* Effect.scoped(
        Effect.gen(function*() {
          const client = yield* BidiClient.BidiClient

          const res = yield* client.send(echo, { text: "hi" })
          assert.deepStrictEqual(res, { echoed: "hi" })

          const timeoutFiber = yield* client.send(hang).pipe(Effect.flip, Effect.forkChild)
          yield* TestClock.adjust("50 millis")
          const timeoutErr = yield* Fiber.join(timeoutFiber)
          assert.strictEqual(timeoutErr.reason._tag, "TimeoutError")

          const evStream = yield* client.subscribe(customEv)
          mock.push({ type: "event", method: "custom.ev", params: { count: "bad" } })
          const decodeErr = yield* Stream.runHead(evStream).pipe(Effect.flip)
          assert.strictEqual(decodeErr.reason._tag, "ValidationError")
        })
      ).pipe(Effect.provide(clientLayer))

      // Closing scope fails pending commands with ClosedError
      const pendingMock = yield* makeMockTransport()
      const scope = yield* Scope.make()
      const client = yield* BidiClient.make().pipe(
        Effect.provideService(BidiTransport.BidiTransport, pendingMock.transport),
        Scope.provide(scope)
      )
      const pendingFiber = yield* client.send(hang).pipe(Effect.flip, Effect.forkChild)
      yield* Effect.yieldNow
      yield* Scope.close(scope, Exit.void)
      const closedErr = yield* Fiber.join(pendingFiber)
      assert.strictEqual(closedErr.reason._tag, "ClosedError")
    }))

  it.effect("connects over WebSocket via BidiClient.layerWebSocket", () =>
    Effect.gen(function*() {
      const wsLayer = Layer.succeed(Socket.WebSocketConstructor, () => {
        const listeners: Array<{
          readonly type: "open" | "message" | "error" | "close"
          readonly listener: (event: Socket.WebSocketEvent) => void
        }> = []
        const dispatch = (type: "open" | "message" | "error" | "close", event: Socket.WebSocketEvent) => {
          for (const entry of listeners.slice()) {
            if (entry.type === type) entry.listener(event)
          }
        }
        const ws = {
          readyState: 0,
          addEventListener(type, listener) {
            listeners.push({ type, listener })
            if (type === "open" && ws.readyState === 0) {
              ws.readyState = 1
              queueMicrotask(() => dispatch("open", { type: "open" }))
            }
          },
          removeEventListener(type, listener) {
            const idx = listeners.findIndex((e) => e.type === type && e.listener === listener)
            if (idx !== -1) listeners.splice(idx, 1)
          },
          send(data) {
            const cmd = JSON.parse(String(data)) as { id: number; method: string }
            const reply = { type: "success", id: cmd.id, result: { ready: true, message: "ws-ok" } }
            queueMicrotask(() => dispatch("message", { data: JSON.stringify(reply) }))
          },
          close() {
            ws.readyState = 3
            dispatch("close", { code: 1000, reason: "" })
          }
        } satisfies Socket.WebSocketLike & { readyState: number }
        return ws
      })

      const status = yield* Effect.flatMap(BidiClient.BidiClient, (c) => c.send(Bidi.Session.status)).pipe(
        Effect.provide(BidiClient.layerWebSocket("ws://127.0.0.1:9222/session").pipe(Layer.provide(wsLayer)))
      )
      assert.deepStrictEqual(status, { ready: true, message: "ws-ok" })
    }))

  it("formats BidiError reason messages", () => {
    const proto = new BidiError.BidiError({
      reason: new BidiError.ProtocolError({
        method: "browsingContext.navigate",
        error: "no such frame",
        description: "Frame missing"
      })
    })
    assert.include(proto.message, "browsingContext.navigate")
    assert.include(proto.message, "no such frame")

    const timeout = new BidiError.BidiError({
      reason: new BidiError.TimeoutError({ method: "session.status" })
    })
    assert.include(timeout.message, "session.status")

    const transport = new BidiError.BidiError({
      reason: new BidiError.TransportError({ closeCode: 1006, description: "Socket dropped" })
    })
    assert.include(transport.message, "Socket dropped")
    assert.isTrue(Option.isNone(Option.none()))
  })
})
