import { assert, describe, it } from "@effect/vitest"
import { type Cause, Effect, Fiber, Queue, Stream } from "effect"
import { BidiClient, BidiTransport } from "kurogo/bidi"
import type { BidiError } from "kurogo/bidi"
import * as Protocol from "kurogo/bidi-protocol"
import * as BrowsingContext from "kurogo/bidi-protocol/BrowsingContext"
import * as Permissions from "kurogo/bidi-protocol/Permissions"
import * as Script from "kurogo/bidi-protocol/Script"
import * as Session from "kurogo/bidi-protocol/Session"

describe("kurogo/bidi-protocol", () => {
  it("exports all W3C WebDriver BiDi and Permissions modules from the barrel", () => {
    assert.strictEqual(Protocol.Session.status.method, "session.status")
    assert.strictEqual(Protocol.Session.new$.method, "session.new")
    assert.strictEqual(Protocol.Browser.createUserContext.method, "browser.createUserContext")
    assert.strictEqual(Protocol.BrowsingContext.navigate.method, "browsingContext.navigate")
    assert.strictEqual(Protocol.Emulation.setGeolocationOverride.method, "emulation.setGeolocationOverride")
    assert.strictEqual(Protocol.Input.performActions.method, "input.performActions")
    assert.strictEqual(Protocol.Log.entryAdded.method, "log.entryAdded")
    assert.strictEqual(Protocol.Network.addIntercept.method, "network.addIntercept")
    assert.strictEqual(Protocol.Permissions.setPermission.method, "permissions.setPermission")
    assert.strictEqual(Protocol.Script.evaluate.method, "script.evaluate")
    assert.strictEqual(Protocol.Storage.getCookies.method, "storage.getCookies")
    assert.strictEqual(Protocol.WebExtension.install.method, "webExtension.install")
  })

  it.effect("drives BidiClient with generated Session, BrowsingContext, Script, and Permissions modules", () =>
    Effect.gen(function*() {
      const incoming = yield* Queue.unbounded<string, Cause.Done | BidiError.BidiError>()
      const sent = yield* Queue.unbounded<{
        readonly id: number
        readonly method: string
        readonly params: Record<string, unknown>
      }>()

      const transport = BidiTransport.make({
        send: (frame) => Queue.offer(sent, JSON.parse(frame)).pipe(Effect.asVoid),
        messages: Stream.fromQueue(incoming)
      })

      const client = yield* BidiClient.make().pipe(Effect.provideService(BidiTransport.BidiTransport, transport))

      // Session.new$
      const newFiber = yield* Effect.forkChild(
        client.send(Session.new$, { capabilities: { alwaysMatch: { browserName: "firefox" } } })
      )
      const newReq = yield* Queue.take(sent)
      assert.strictEqual(newReq.method, "session.new")
      yield* Queue.offer(
        incoming,
        JSON.stringify({
          type: "success",
          id: newReq.id,
          result: {
            sessionId: "S1",
            capabilities: {
              acceptInsecureCerts: false,
              browserName: "firefox",
              browserVersion: "135.0",
              platformName: "linux",
              setWindowRect: true,
              userAgent: "Mozilla/5.0"
            }
          }
        })
      )
      const sessionInfo = yield* Fiber.join(newFiber)
      assert.strictEqual(sessionInfo.sessionId, "S1")
      assert.strictEqual(sessionInfo.capabilities.browserName, "firefox")

      // BrowsingContext.load event + BrowsingContext.navigate
      const loads = yield* client.subscribe(BrowsingContext.load)
      const navFiber = yield* Effect.forkChild(
        client.send(BrowsingContext.navigate, {
          context: "ctx-1",
          url: "https://effect.website",
          wait: "complete"
        })
      )
      const navReq = yield* Queue.take(sent)
      assert.strictEqual(navReq.method, "browsingContext.navigate")
      yield* Queue.offer(
        incoming,
        JSON.stringify({
          type: "event",
          method: "browsingContext.load",
          params: {
            context: "ctx-1",
            navigation: "nav-1",
            timestamp: 1234,
            url: "https://effect.website"
          }
        })
      )
      yield* Queue.offer(
        incoming,
        JSON.stringify({
          type: "success",
          id: navReq.id,
          result: {
            navigation: "nav-1",
            url: "https://effect.website"
          }
        })
      )
      const navResult = yield* Fiber.join(navFiber)
      assert.strictEqual(navResult.navigation, "nav-1")
      const loadEvents = yield* Stream.runCollect(Stream.take(loads, 1))
      assert.strictEqual(loadEvents[0].url, "https://effect.website")

      // Script.evaluate
      const evalFiber = yield* Effect.forkChild(
        client.send(Script.evaluate, {
          expression: "1 + 1",
          target: { context: "ctx-1" },
          awaitPromise: true
        })
      )
      const evalReq = yield* Queue.take(sent)
      assert.strictEqual(evalReq.method, "script.evaluate")
      yield* Queue.offer(
        incoming,
        JSON.stringify({
          type: "success",
          id: evalReq.id,
          result: {
            type: "success",
            realm: "realm-1",
            result: { type: "number", value: 2 }
          }
        })
      )
      const evalResult = yield* Fiber.join(evalFiber)
      assert.strictEqual(evalResult.type, "success")
      if (evalResult.type !== "success") return assert.fail("expected success evalResult")
      assert.strictEqual(evalResult.result.type, "number")
      if (evalResult.result.type !== "number") return assert.fail("expected number remote value")
      assert.strictEqual(evalResult.result.value, 2)

      // Permissions.setPermission (void result)
      const permFiber = yield* Effect.forkChild(
        client.send(Permissions.setPermission, {
          descriptor: { name: "notifications" },
          state: "granted",
          origin: "https://effect.website"
        })
      )
      const permReq = yield* Queue.take(sent)
      assert.strictEqual(permReq.method, "permissions.setPermission")
      yield* Queue.offer(incoming, JSON.stringify({ type: "success", id: permReq.id, result: {} }))
      yield* Fiber.join(permFiber)
    }))
})
