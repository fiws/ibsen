import * as Page from "@ibsen/cdp-protocol/Page"
import * as Runtime from "@ibsen/cdp-protocol/Runtime"
import * as Target from "@ibsen/cdp-protocol/Target"
import { assert, describe, it } from "@effect/vitest"
import { type Cause, Effect, Fiber, Queue, Stream } from "effect"
import { CdpClient, CdpTransport } from "@ibsen/cdp"
import type { CdpError } from "@ibsen/cdp"

describe("@ibsen/cdp-protocol", () => {
  it.effect("drives CdpClient with generated Page, Runtime, and Target domain modules", () =>
    Effect.gen(function*() {
      const incoming = yield* Queue.unbounded<string, Cause.Done | CdpError.CdpError>()
      const sent = yield* Queue.unbounded<{
        readonly id: number
        readonly method: string
        readonly params?: Record<string, unknown>
        readonly sessionId?: string
      }>()

      const transport = CdpTransport.make({
        send: (frame) => Queue.offer(sent, JSON.parse(frame)).pipe(Effect.asVoid),
        messages: Stream.fromQueue(incoming)
      })

      const client = yield* CdpClient.make().pipe(Effect.provideService(CdpTransport.CdpTransport, transport))

      // Target.getTargets
      const targetsFiber = yield* Effect.forkChild(client.send(Target.getTargets))
      const targetsReq = yield* Queue.take(sent)
      assert.strictEqual(targetsReq.method, "Target.getTargets")
      yield* Queue.offer(
        incoming,
        JSON.stringify({
          id: targetsReq.id,
          result: {
            targetInfos: [{
              targetId: "T1",
              type: "page",
              title: "Home",
              url: "about:blank",
              attached: false,
              canAccessOpener: false
            }]
          }
        })
      )
      const { targetInfos } = yield* Fiber.join(targetsFiber)
      assert.strictEqual(targetInfos[0].targetId, "T1")

      // Attach to target and use Page.navigate + Page.loadEventFired + Runtime.evaluate
      const attachFiber = yield* Effect.forkChild(client.attach(targetInfos[0].targetId))
      const attachReq = yield* Queue.take(sent)
      yield* Queue.offer(incoming, JSON.stringify({ id: attachReq.id, result: { sessionId: "S1" } }))
      const session = yield* Fiber.join(attachFiber)

      const loads = yield* session.subscribe(Page.loadEventFired)
      const navFiber = yield* Effect.forkChild(session.send(Page.navigate, { url: "https://effect.website" }))
      const navReq = yield* Queue.take(sent)
      assert.strictEqual(navReq.method, "Page.navigate")
      assert.strictEqual(navReq.sessionId, "S1")
      yield* Queue.offer(
        incoming,
        JSON.stringify({ method: "Page.loadEventFired", sessionId: "S1", params: { timestamp: 42 } })
      )
      yield* Queue.offer(incoming, JSON.stringify({ id: navReq.id, sessionId: "S1", result: { frameId: "F1" } }))

      const navResult = yield* Fiber.join(navFiber)
      assert.strictEqual(navResult.frameId, "F1")
      assert.deepStrictEqual(yield* Stream.runCollect(Stream.take(loads, 1)), [{ timestamp: 42 }])

      const evalFiber = yield* Effect.forkChild(session.send(Runtime.evaluate, { expression: "1 + 1" }))
      const evalReq = yield* Queue.take(sent)
      assert.strictEqual(evalReq.method, "Runtime.evaluate")
      yield* Queue.offer(
        incoming,
        JSON.stringify({ id: evalReq.id, sessionId: "S1", result: { result: { type: "number", value: 2 } } })
      )
      const evalResult = yield* Fiber.join(evalFiber)
      assert.strictEqual(evalResult.result.type, "number")
      assert.strictEqual(evalResult.result.value, 2)
    }))
})
