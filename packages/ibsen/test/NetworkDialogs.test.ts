import { Browser, BrowserContext, BrowserError, Intercept, Page } from "ibsen"
import { Dialogs, Expect, Network, Play } from "ibsen/testing"
import { assert, describe, it } from "@effect/vitest"
import {
  Cause,
  Context,
  Deferred,
  Duration,
  Effect,
  Exit,
  Fiber,
  Layer,
  Option,
  Schema,
  SchemaTransformation,
  Scope
} from "effect"
import * as TestClock from "effect/testing/TestClock"
import { type HeldCdpReply, makeControllableCdpBrowser, makeMockBrowser } from "./fixtures.ts"

class ApiToken extends Context.Service<ApiToken, string>()("test/NetworkDialogsApiToken") {}
class DecoderConfig extends Context.Service<DecoderConfig, { readonly prefix: string }>()(
  "test/NetworkDialogsDecoderConfig"
) {}
class EncoderConfig extends Context.Service<EncoderConfig, { readonly suffix: string }>()(
  "test/NetworkDialogsEncoderConfig"
) {}
class DialogPolicy extends Context.Service<DialogPolicy, string>()("test/NetworkDialogsPolicy") {}

const OrderBody = Schema.Struct({
  coupon: Schema.String,
  quantity: Schema.Int
})

const OrderResponse = Schema.Struct({
  orderId: Schema.String,
  total: Schema.Int
})

const EncodedNumberResponse = Schema.Struct({
  id: Schema.String,
  amount: Schema.NumberFromString
})

const PrefixedString = Schema.String.pipe(
  Schema.decodeTo(
    Schema.String,
    SchemaTransformation.transformEffect({
      decode: (s) => Effect.map(DecoderConfig, (cfg) => `${cfg.prefix}:${s}`),
      encode: (s) => Effect.succeed(s)
    })
  )
)

const SuffixedString = Schema.String.pipe(
  Schema.decodeTo(
    Schema.String,
    SchemaTransformation.transformEffect({
      decode: (s) => Effect.succeed(s),
      encode: (s) => Effect.map(EncoderConfig, (cfg) => `${s}:${cfg.suffix}`)
    })
  )
)

const ContextualBody = Schema.Struct({
  code: PrefixedString
})

const ContextualResponse = Schema.Struct({
  tag: SuffixedString
})

const decodeBase64Utf8 = (b64: unknown): string =>
  b64 === undefined ? "" : new TextDecoder().decode(Uint8Array.from(atob(String(b64)), (c) => c.charCodeAt(0)))

const expectAssertionError = (u: unknown): Expect.AssertionError => {
  if (!Expect.isAssertionError(u)) {
    return assert.fail(`expected Expect.AssertionError, received: ${String(u)}`)
  }
  return u
}

const getHeader = (
  headers: unknown,
  name: string
): string | undefined => {
  if (!Array.isArray(headers)) return undefined
  const lower = name.toLowerCase()
  const entry = headers.find((h) =>
    typeof h === "object" && h !== null && String((h as { name?: unknown }).name).toLowerCase() === lower
  ) as { value?: unknown } | undefined
  return entry !== undefined ? String(entry.value) : undefined
}

describe("ibsen/testing Network & Dialogs ergonomics", () => {
  describe("play.network.expectExact & options-object overloads", () => {
    it.effect("expectExact([A, B]) does not mark entries inspected so follow-up expect(A, check) inspects the same held requests", () =>
      Effect.gen(function*() {
        const fulfilled: Array<{ readonly requestId: string; readonly body: string }> = []
        const mock = yield* makeMockBrowser((cmd) => {
          if (cmd.method === "Fetch.fulfillRequest") {
            fulfilled.push({
              requestId: String(cmd.params?.requestId ?? ""),
              body: decodeBase64Utf8(cmd.params?.body)
            })
            return { result: {} }
          }
          return undefined
        })

        const ReqA = Network.define("ReqA", {
          method: "POST",
          url: "**/api/a*",
          body: OrderBody
        })
        const ReqB = Network.define("ReqB", {
          method: "GET",
          url: "**/api/b*"
        })

        yield* Effect.gen(function*() {
          const pageId = yield* Page.id
          const sessionId = mock.sessionForTarget(pageId)
          const fire = (requestId: string, url: string, method: string, postData?: string) =>
            Effect.sync(() => {
              mock.pushEvent(
                "Fetch.requestPaused",
                {
                  requestId,
                  request: { url, method, headers: {}, ...(postData !== undefined ? { postData } : {}) },
                  frameId: pageId,
                  resourceType: "Fetch"
                },
                sessionId
              )
            })

          const seenA: Array<number> = []
          const seenB: Array<string> = []

          yield* Effect.scoped(
            Effect.gen(function*() {
              const play = yield* Play.make()
              yield* play.network.hold(ReqA, ReqB)
              yield* play.run(
                Effect.all([
                  fire("a-1", "https://app.test/api/a", "POST", JSON.stringify({ coupon: "ONE", quantity: 1 })),
                  fire("b-1", "https://app.test/api/b?tag=beta", "GET"),
                  fire("a-2", "https://app.test/api/a", "POST", JSON.stringify({ coupon: "TWO", quantity: 2 }))
                ], { discard: true }),
                "fire A1, B1, A2"
              )
              // Array form verifies exact multiset without prematurely marking entries inspected!
              yield* play.network.expectExact([ReqB, ReqA, ReqA])
              assert.strictEqual(play.network.pending.length, 3)
              // Follow-up expect inspects those exact held requests without hanging!
              yield* play.network.expect(ReqA, {
                check: (req) => {
                  assert.strictEqual(req.body.coupon, "ONE")
                  seenA.push(req.body.quantity)
                }
              })
              yield* play.network.expect(ReqA, (req) => {
                assert.strictEqual(req.body.coupon, "TWO")
                seenA.push(req.body.quantity)
              })
              yield* play.network.expect(ReqB, {
                check: (req) => {
                  seenB.push(req.searchParams.get("tag") ?? "")
                },
                timeout: "1 second"
              })
              yield* play.network.fulfillJson(ReqA, { ok: 1 })
              yield* play.network.fulfillJson(ReqA, { ok: 2 })
              yield* play.network.fulfillJson(ReqB, { ok: "b" })
              yield* play.network.expectNone()
            })
          )

          assert.deepStrictEqual(seenA, [1, 2])
          assert.deepStrictEqual(seenB, ["beta"])
          assert.strictEqual(fulfilled.length, 3)
        }).pipe(Page.withIsolated(), Effect.provide(mock.layer))
      }))

    it.effect("supports options-object play.network.expectExact(def, { check, timeout })", () =>
      Effect.gen(function*() {
        const mock = yield* makeMockBrowser()
        const CreateOrder = Network.define("CreateOrder", {
          method: "POST",
          url: "**/api/orders",
          body: OrderBody
        })

        yield* Effect.gen(function*() {
          const pageId = yield* Page.id
          const sessionId = mock.sessionForTarget(pageId)
          const fireOrder = (requestId: string, coupon: string, quantity: number) =>
            Effect.sync(() => {
              mock.pushEvent(
                "Fetch.requestPaused",
                {
                  requestId,
                  request: {
                    url: "https://app.test/api/orders",
                    method: "POST",
                    headers: {},
                    postData: JSON.stringify({ coupon, quantity })
                  },
                  frameId: pageId,
                  resourceType: "Fetch"
                },
                sessionId
              )
            })

          const seen: Array<string> = []
          yield* Effect.scoped(
            Effect.gen(function*() {
              const play = yield* Play.make()
              yield* play.network.hold(CreateOrder)
              yield* play.run(fireOrder("ord-1", "SAVE20", 3), "fire order 1")
              yield* play.network.expectExact(CreateOrder, {
                check: (req) =>
                  Effect.map(ApiToken, (tok) => {
                    seen.push(`${tok}:${req.body.coupon}:${req.body.quantity}`)
                  }),
                timeout: "1 second"
              })
              yield* play.network.fulfillJson(CreateOrder, { ok: true })
              yield* play.network.expectNone()
            })
          ).pipe(Effect.provideService(ApiToken, "TOK"))

          assert.deepStrictEqual(seen, ["TOK:SAVE20:3"])

          // Options-object check failure -> AssertionError
          const checkFail = yield* Effect.scoped(
            Effect.gen(function*() {
              const play = yield* Play.make()
              yield* play.network.hold(CreateOrder)
              yield* play.run(fireOrder("ord-2", "BAD", 1), "fire order 2")
              return yield* play.network.expectExact(CreateOrder, {
                check: () => {
                  throw new Error("coupon rejected")
                }
              })
            })
          ).pipe(Effect.flip)
          assert.isTrue(Play.isPlayError(checkFail))
          assert.include(expectAssertionError(checkFail.cause).actual ?? "", "coupon rejected")

          // Options-object timeout respects timeout
          const ready = yield* Deferred.make<void>()
          const timeoutFiber = yield* Effect.scoped(
            Effect.gen(function*() {
              const play = yield* Play.make()
              yield* play.network.hold(CreateOrder)
              yield* play.run(Deferred.succeed(ready, undefined), "ready")
              return yield* play.network.expectExact(CreateOrder, { timeout: "40 millis" })
            })
          ).pipe(Effect.flip, Effect.forkChild)
          yield* Deferred.await(ready)
          yield* Effect.yieldNow
          yield* TestClock.adjust("50 millis")
          const timeoutErr = yield* Fiber.join(timeoutFiber)
          assert.isTrue(Play.isPlayError(timeoutErr))
          assert.strictEqual(expectAssertionError(timeoutErr.cause).duration, "40ms")
        }).pipe(Page.withIsolated(), Effect.provide(mock.layer))
      }))
  })

  describe("Network fulfillment upgrades (response schema, dynamic fulfillJson, shorthands)", () => {
    it.effect("supports Network.define with response schema encoding and DecodingServices isolation", () =>
      Effect.gen(function*() {
        const fulfilled: Array<{
          readonly requestId: string
          readonly status: number
          readonly headers: unknown
          readonly body: string
        }> = []
        const mock = yield* makeMockBrowser((cmd) => {
          if (cmd.method === "Fetch.fulfillRequest") {
            fulfilled.push({
              requestId: String(cmd.params?.requestId ?? ""),
              status: Number(cmd.params?.responseCode ?? 0),
              headers: cmd.params?.responseHeaders,
              body: decodeBase64Utf8(cmd.params?.body)
            })
            return { result: {} }
          }
          return undefined
        })

        const CreateOrder = Network.define("CreateOrder", {
          method: "POST",
          url: "**/api/orders",
          body: OrderBody,
          response: OrderResponse
        })

        const GetInvoice = Network.define("GetInvoice", {
          method: "GET",
          url: "**/api/invoices/*",
          response: EncodedNumberResponse
        })

        const CtxEndpoint = Network.define("CtxEndpoint", {
          method: "POST",
          url: /\/api\/ctx$/,
          resourceType: "fetch",
          body: ContextualBody,
          response: ContextualResponse
        })

        const Ping = Network.define("Ping", { url: "**/api/ping" })

        yield* Effect.gen(function*() {
          const pageId = yield* Page.id
          const sessionId = mock.sessionForTarget(pageId)
          const fire = (requestId: string, url: string, method: string, postData?: string) =>
            Effect.sync(() => {
              mock.pushEvent(
                "Fetch.requestPaused",
                {
                  requestId,
                  request: { url, method, headers: {}, ...(postData !== undefined ? { postData } : {}) },
                  frameId: pageId,
                  resourceType: "Fetch"
                },
                sessionId
              )
            })

          assert.isTrue(Network.isRequestDef(CtxEndpoint))

          yield* Effect.scoped(
            Effect.gen(function*() {
              const play = yield* Play.make({ hold: [CreateOrder, GetInvoice, Ping, CtxEndpoint] })
              yield* play.run(
                Effect.all([
                  fire("o-1", "https://app.test/api/orders", "POST", JSON.stringify({ coupon: "VIP", quantity: 4 })),
                  fire("i-1", "https://app.test/api/invoices/9", "GET"),
                  fire("c-1", "https://app.test/api/ctx", "POST", JSON.stringify({ code: "HELLO" })),
                  fire("p-1", "https://app.test/api/ping", "GET")
                ], { discard: true }),
                "fire all"
              )
              // Dynamic sync callback on fulfillJson with body decoding + response schema
              yield* play.network.fulfillJson(
                CreateOrder,
                (req) => ({ orderId: `ord_${req.body.coupon}`, total: req.body.quantity * 10 }),
                { status: 201, headers: { "x-order": "ok" } }
              )
              // Response schema encodes NumberFromString (number -> string on wire!)
              yield* play.network.fulfillJson(GetInvoice, { id: "inv-9", amount: 99 })
              // Dynamic effectful callback with DecodingServices + EncodingServices + custom service
              yield* play.network.fulfillJson(
                CtxEndpoint,
                (req) => Effect.map(ApiToken, (tok) => ({ tag: `${tok}-${req.body.code}` }))
              )
              yield* play.network.fulfillJson(Ping, { pong: true })
              yield* play.network.expectNone()
            })
          ).pipe(
            Effect.provideService(ApiToken, "API"),
            Effect.provideService(DecoderConfig, { prefix: "DEC" }),
            Effect.provideService(EncoderConfig, { suffix: "ENC" })
          )

          assert.strictEqual(fulfilled.length, 4)
          assert.strictEqual(fulfilled[0].status, 201)
          assert.strictEqual(getHeader(fulfilled[0].headers, "x-order"), "ok")
          assert.deepStrictEqual(JSON.parse(fulfilled[0].body), { orderId: "ord_VIP", total: 40 })
          // NumberFromString encoded 99 as "99"!
          assert.deepStrictEqual(JSON.parse(fulfilled[1].body), { id: "inv-9", amount: "99" })
          // Both DecodingServices (DEC:HELLO) and EncodingServices (...:ENC) ran!
          assert.deepStrictEqual(JSON.parse(fulfilled[2].body), { tag: "API-DEC:HELLO:ENC" })
          assert.deepStrictEqual(JSON.parse(fulfilled[3].body), { pong: true })

          // Static fulfillJson on CtxEndpoint drops DecoderConfig (only EncoderConfig needed!)
          fulfilled.length = 0
          yield* Effect.scoped(
            Effect.gen(function*() {
              const play = yield* Play.make({ hold: [CtxEndpoint] })
              yield* play.run(fire("c-2", "https://app.test/api/ctx", "POST"), "fire ctx static")
              yield* play.network.fulfillJson(CtxEndpoint, { tag: "STATIC" })
              yield* play.network.expectNone()
            })
          ).pipe(Effect.provideService(EncoderConfig, { suffix: "S" }))
          assert.deepStrictEqual(JSON.parse(fulfilled[0].body), { tag: "STATIC:S" })

          // Runtime response schema validation failure fails lazily with AssertionError (SchemaError cause)
          const badSchemaErr = yield* Effect.scoped(
            Effect.gen(function*() {
              const play = yield* Play.make({ hold: [CreateOrder] })
              return yield* play.network.fulfillJson(CreateOrder, { orderId: "bad", total: 1.5 })
            })
          ).pipe(Effect.flip)
          assert.isTrue(Play.isPlayError(badSchemaErr))
          assert.include(expectAssertionError(badSchemaErr.cause).expected, "response body matching schema")

          // Dynamic fulfillJson callback sync throw -> AssertionError (not defect)
          const cbThrowErr = yield* Effect.scoped(
            Effect.gen(function*() {
              const play = yield* Play.make({ hold: [CreateOrder] })
              yield* play.run(
                fire("o-err", "https://app.test/api/orders", "POST", JSON.stringify({ coupon: "X", quantity: 1 })),
                "fire"
              )
              return yield* play.network.fulfillJson(CreateOrder, () => {
                throw new Error("json callback boom")
              })
            })
          ).pipe(Effect.flip)
          assert.isTrue(Play.isPlayError(cbThrowErr))
          assert.include(expectAssertionError(cbThrowErr.cause).actual ?? "", "json callback boom")

          // Dynamic fulfillJson callback Effect failure propagates EData into PlayError.cause
          const cbEffectErr = yield* Effect.scoped(
            Effect.gen(function*() {
              const play = yield* Play.make({ hold: [CreateOrder] })
              yield* play.run(
                fire("o-eff", "https://app.test/api/orders", "POST", JSON.stringify({ coupon: "X", quantity: 1 })),
                "fire"
              )
              return yield* play.network.fulfillJson(CreateOrder, () => Effect.fail("custom-json-err" as const))
            })
          ).pipe(Effect.flip)
          assert.isTrue(Play.isPlayError(cbEffectErr))
          assert.strictEqual(cbEffectErr.cause, "custom-json-err")
        }).pipe(Page.withIsolated(), Effect.provide(mock.layer))
      }))

    it.effect("supports play.network.resolve with Intercept.text, Intercept.html, and Intercept.empty", () =>
      Effect.gen(function*() {
        const fulfilled: Array<{
          readonly requestId: string
          readonly status: number
          readonly statusText?: string | undefined
          readonly headers: unknown
          readonly body: string
        }> = []
        const mock = yield* makeMockBrowser((cmd) => {
          if (cmd.method === "Fetch.fulfillRequest") {
            fulfilled.push({
              requestId: String(cmd.params?.requestId ?? ""),
              status: Number(cmd.params?.responseCode ?? 0),
              statusText: cmd.params?.responsePhrase as string | undefined,
              headers: cmd.params?.responseHeaders,
              body: decodeBase64Utf8(cmd.params?.body)
            })
            return { result: {} }
          }
          return undefined
        })

        const CtxReq = Network.define("CtxReq", {
          method: "POST",
          url: "**/api/text*",
          body: ContextualBody
        })
        const HtmlReq = Network.define("HtmlReq", { url: "**/api/page*" })
        const StatusReq = Network.define("StatusReq", { url: "**/api/status*" })

        yield* Effect.gen(function*() {
          const pageId = yield* Page.id
          const sessionId = mock.sessionForTarget(pageId)
          const fire = (requestId: string, url: string, method = "GET", postData?: string) =>
            Effect.sync(() => {
              mock.pushEvent(
                "Fetch.requestPaused",
                {
                  requestId,
                  request: { url, method, headers: {}, ...(postData !== undefined ? { postData } : {}) },
                  frameId: pageId,
                  resourceType: "Fetch"
                },
                sessionId
              )
            })

          // Static resolve on CtxReq drops DecoderConfig!
          yield* Effect.scoped(
            Effect.gen(function*() {
              const play = yield* Play.make({ hold: [CtxReq, HtmlReq, StatusReq] })
              yield* play.run(
                Effect.all([
                  fire("t-1", "https://app.test/api/text", "POST"),
                  fire("h-1", "https://app.test/api/page", "GET"),
                  fire("s-1", "https://app.test/api/status", "DELETE"),
                  fire("s-2", "https://app.test/api/status", "POST")
                ], { discard: true }),
                "fire static"
              )
              yield* play.network.resolve(
                CtxReq,
                Intercept.text("col1,col2", {
                  status: 201,
                  contentType: "text/csv",
                  headers: { "x-kind": "csv" }
                })
              )
              yield* play.network.resolve(
                HtmlReq,
                Intercept.html("<h1>Hello</h1>", { status: 200, headers: { "x-html": "yes" } })
              )
              yield* play.network.resolve(StatusReq, Intercept.empty({ status: 204 }))
              yield* play.network.resolve(
                StatusReq,
                Intercept.empty({
                  status: 503,
                  statusText: "Service Unavailable",
                  headers: { "retry-after": "10" }
                })
              )
              yield* play.network.expectNone()
            })
          )

          assert.strictEqual(fulfilled.length, 4)
          assert.strictEqual(fulfilled[0].status, 201)
          assert.strictEqual(fulfilled[0].body, "col1,col2")
          assert.strictEqual(getHeader(fulfilled[0].headers, "content-type"), "text/csv")
          assert.strictEqual(getHeader(fulfilled[0].headers, "x-kind"), "csv")

          assert.strictEqual(fulfilled[1].status, 200)
          assert.strictEqual(fulfilled[1].body, "<h1>Hello</h1>")
          assert.strictEqual(getHeader(fulfilled[1].headers, "content-type"), "text/html; charset=utf-8")
          assert.strictEqual(getHeader(fulfilled[1].headers, "x-html"), "yes")

          assert.strictEqual(fulfilled[2].status, 204)
          assert.strictEqual(fulfilled[2].body, "")

          assert.strictEqual(fulfilled[3].status, 503)
          assert.strictEqual(fulfilled[3].statusText, "Service Unavailable")
          assert.strictEqual(getHeader(fulfilled[3].headers, "retry-after"), "10")
          assert.strictEqual(fulfilled[3].body, "")

          // Dynamic resolve callbacks with body decoding and services
          fulfilled.length = 0
          yield* Effect.scoped(
            Effect.gen(function*() {
              const play = yield* Play.make({ hold: [CtxReq, HtmlReq] })
              yield* play.run(
                Effect.all([
                  fire("t-2", "https://app.test/api/text", "POST", JSON.stringify({ code: "ABC" })),
                  fire("h-2", "https://app.test/api/page?name=Ada", "GET")
                ], { discard: true }),
                "fire dynamic"
              )
              yield* play.network.resolve(
                CtxReq,
                (req) => Effect.map(ApiToken, (tok) => Intercept.text(`${tok}:${req.body.code}`))
              )
              yield* play.network.resolve(HtmlReq, (req) => Intercept.html(`<p>${req.searchParams.get("name")}</p>`))
              yield* play.network.expectNone()
            })
          ).pipe(
            Effect.provideService(ApiToken, "T"),
            Effect.provideService(DecoderConfig, { prefix: "P" })
          )

          assert.strictEqual(fulfilled[0].body, "T:P:ABC")
          assert.strictEqual(getHeader(fulfilled[0].headers, "content-type"), "text/plain; charset=utf-8")
          assert.strictEqual(fulfilled[1].body, "<p>Ada</p>")
          assert.strictEqual(getHeader(fulfilled[1].headers, "content-type"), "text/html; charset=utf-8")

          // Verify step labels appear cleanly in PlayError on timeout
          const ready = yield* Deferred.make<void>()
          const labelFiber = yield* Effect.scoped(
            Effect.gen(function*() {
              const play = yield* Play.make({ hold: [StatusReq] })
              yield* play.run(Deferred.succeed(ready, undefined), "ready")
              return yield* play.network.resolve(StatusReq, Intercept.empty({ status: 404 }), { timeout: "20 millis" })
            })
          ).pipe(Effect.flip, Effect.forkChild)
          yield* Deferred.await(ready)
          yield* Effect.yieldNow
          yield* TestClock.adjust("30 millis")
          const labelErr = yield* Fiber.join(labelFiber)
          assert.isTrue(Play.isPlayError(labelErr))
          assert.strictEqual(labelErr.stepLabel, "Network.resolve(StatusReq)")
        }).pipe(Page.withIsolated(), Effect.provide(mock.layer))
      }))
  })

  describe("End-of-scope acknowledgement & keepPending", () => {
    it.effect("fails at scope close on unresolved held requests unless marked keepPending, and aborts cleanly", () =>
      Effect.gen(function*() {
        const failedIds: Array<string> = []
        const mock = yield* makeMockBrowser((cmd) => {
          if (cmd.method === "Fetch.failRequest") {
            failedIds.push(String(cmd.params?.requestId ?? ""))
            return { result: {} }
          }
          return undefined
        })

        const SaveOrder = Network.define("SaveOrder", { method: "POST", url: "**/api/orders" })
        const UnheldReq = Network.define("UnheldReq", { method: "GET", url: "**/api/unheld" })

        yield* Effect.gen(function*() {
          const pageId = yield* Page.id
          const sessionId = mock.sessionForTarget(pageId)
          const fire = (requestId: string) =>
            Effect.sync(() => {
              mock.pushEvent(
                "Fetch.requestPaused",
                {
                  requestId,
                  request: { url: "https://app.test/api/orders", method: "POST", headers: {} },
                  frameId: pageId,
                  resourceType: "Fetch"
                },
                sessionId
              )
            })

          // 1. Leaving a held request unresolved fails at scope close as a PlayError defect pinned to Play.make
          let hookRan = false
          const endExit = yield* Effect.exit(
            Effect.scoped(
              Effect.gen(function*() {
                const play = yield* Play.make({
                  hold: [SaveOrder],
                  onFailure: () =>
                    Effect.sync(() => {
                      hookRan = true
                    })
                })
                yield* play.run(fire("ord-unres-1"), "fire order")
                yield* play.network.expect(SaveOrder)
              })
            )
          )
          assert.isTrue(Exit.isFailure(endExit))
          assert.isTrue(hookRan)
          if (Exit.isFailure(endExit)) {
            const squashed = Cause.squash(endExit.cause)
            assert.isTrue(Play.isPlayError(squashed))
            if (Play.isPlayError(squashed)) {
              assert.strictEqual(squashed.stepLabel, "play end-check (network)")
              assert.include(squashed.message, "1 unresolved: SaveOrder")
              assert.include(squashed.stack ?? "", "NetworkDialogs.test.ts")
            }
          }
          assert.deepStrictEqual(failedIds, ["ord-unres-1"])

          // 2. Marking keepPending(SaveOrder) allows scope close to succeed while still aborting cleanly on teardown
          failedIds.length = 0
          yield* Effect.scoped(
            Effect.gen(function*() {
              const play = yield* Play.make({ hold: [SaveOrder] })
              yield* play.run(fire("ord-kept-1"), "fire kept order")
              yield* play.network.expect(SaveOrder)
              yield* play.network.keepPending(SaveOrder)
              assert.strictEqual(play.network.pending.length, 1)
              assert.isTrue(play.network.pending[0].kept)
            })
          )
          assert.deepStrictEqual(failedIds, ["ord-kept-1"])

          // 3. Resolving the kept request clears the keepPending mark so a subsequent forgotten request still fails!
          failedIds.length = 0
          const secondEndExit = yield* Effect.exit(
            Effect.scoped(
              Effect.gen(function*() {
                const play = yield* Play.make({ hold: [SaveOrder] })
                yield* play.run(fire("ord-kept-2"), "fire first")
                yield* play.network.keepPending(SaveOrder)
                yield* play.network.fulfillJson(SaveOrder, { ok: true })
                yield* play.run(fire("ord-forgot-2"), "fire second")
                yield* play.network.expect(SaveOrder)
              })
            )
          )
          assert.isTrue(Exit.isFailure(secondEndExit))
          if (Exit.isFailure(secondEndExit)) {
            const squashed = Cause.squash(secondEndExit.cause)
            assert.isTrue(Play.isPlayError(squashed))
            if (Play.isPlayError(squashed)) {
              assert.strictEqual(squashed.stepLabel, "play end-check (network)")
            }
          }
          assert.deepStrictEqual(failedIds, ["ord-forgot-2"])

          // 4. Calling keepPending on an unheld definition fails cleanly with PlayError
          const badKeepErr = yield* Effect.scoped(
            Effect.gen(function*() {
              const play = yield* Play.make()
              return yield* play.network.keepPending(UnheldReq)
            })
          ).pipe(Effect.flip)
          assert.isTrue(Play.isPlayError(badKeepErr))
          assert.include(expectAssertionError(badKeepErr.cause).actual ?? "", "UnheldReq is not held")

          // 5. Catching a step failure with Effect.exit does NOT prematurely abort held requests or fire onFailure!
          failedIds.length = 0
          let prematureHook = false
          yield* Effect.scoped(
            Effect.gen(function*() {
              const play = yield* Play.make({
                hold: [SaveOrder],
                onFailure: () =>
                  Effect.sync(() => {
                    prematureHook = true
                  })
              })
              yield* play.run(fire("ord-survive"), "fire order")
              yield* play.network.expect(SaveOrder)
              const failedStep = yield* Effect.exit(play.network.expectNone())
              assert.isTrue(Exit.isFailure(failedStep))
              assert.isFalse(prematureHook)
              assert.deepStrictEqual(failedIds, [])
              assert.strictEqual(play.network.pending.length, 1)
              // Can still resolve the held request after catching the failed assertion!
              yield* play.network.fulfillJson(SaveOrder, { recovered: true })
              yield* play.network.expectNone()
            })
          )
          assert.isFalse(prematureHook)
          assert.deepStrictEqual(failedIds, [])
        }).pipe(Page.withIsolated(), Effect.provide(mock.layer))
      }))
  })

  describe("Network non-blocking observation (record, expectRecorded, recorded)", () => {
    it.effect("records requests without blocking, composes with mocks, waits reactively, decodes bodies, and isolates plays", () =>
      Effect.gen(function*() {
        const continuedIds: Array<string> = []
        const fulfilled: Array<{ readonly requestId: string; readonly body: string }> = []
        const mock = yield* makeMockBrowser((cmd) => {
          if (cmd.method === "Fetch.continueRequest") {
            continuedIds.push(String(cmd.params?.requestId ?? ""))
            return { result: {} }
          }
          if (cmd.method === "Fetch.fulfillRequest") {
            fulfilled.push({
              requestId: String(cmd.params?.requestId ?? ""),
              body: decodeBase64Utf8(cmd.params?.body)
            })
            return { result: {} }
          }
          return undefined
        })

        const Analytics = Network.define("Analytics", {
          method: "POST",
          url: "**/api/analytics",
          body: Schema.Struct({ event: Schema.String, count: Schema.Int })
        })
        const Telemetry = Network.define("Telemetry", { url: "**/api/telemetry" })

        yield* Effect.gen(function*() {
          const pageId = yield* Page.id
          const sessionId = mock.sessionForTarget(pageId)
          const fire = (requestId: string, url: string, method: string, postData?: string) =>
            Effect.sync(() => {
              mock.pushEvent(
                "Fetch.requestPaused",
                {
                  requestId,
                  request: { url, method, headers: {}, ...(postData !== undefined ? { postData } : {}) },
                  frameId: pageId,
                  resourceType: "Fetch"
                },
                sessionId
              )
            })

          const seenEvents: Array<string> = []
          let snapshotCount = -1

          // 1. Unmocked requests continue immediately (non-blocking!), while mocked requests still get fulfilled!
          yield* Effect.scoped(
            Effect.gen(function*() {
              const play = yield* Play.make({
                routes: Intercept.mockJson("**/api/analytics", { accepted: true })
              })
              yield* play.network.record(Analytics, Telemetry)
              // Duplicate record call on same page is idempotent (no duplicate entries)
              yield* play.network.record(Analytics)
              yield* play.run(
                Effect.all([
                  fire("an-1", "https://app.test/api/analytics", "POST", JSON.stringify({ event: "view", count: 1 })),
                  fire("an-2", "https://app.test/api/analytics", "POST", JSON.stringify({ event: "click", count: 2 })),
                  fire("tel-1", "https://app.test/api/telemetry", "POST", "ping")
                ], { discard: true }),
                "fire mocked analytics + unmocked telemetry"
              )
              // None of the recorded requests are held!
              yield* play.network.expectNone()
              // Sequential expectRecorded inspects 1st then 2nd in order (options-object & callback)
              yield* play.network.expectRecorded(Analytics, {
                check: (req) => {
                  seenEvents.push(`${req.body.event}:${req.body.count}`)
                }
              })
              yield* play.network.expectRecorded(Analytics, (req) =>
                Effect.map(ApiToken, (tok) => {
                  seenEvents.push(`${tok}:${req.body.event}:${req.body.count}`)
                }))
              yield* play.network.expectRecorded(Telemetry, (req) => {
                assert.strictEqual(Option.getOrUndefined(req.body), "ping")
              })
              // play.network.recorded returns all recorded entries without mutating inspected state
              const all = yield* play.network.recorded(Analytics)
              snapshotCount = all.length
              assert.strictEqual(all[0].body.event, "view")
              assert.strictEqual(all[1].body.event, "click")
            })
          ).pipe(Effect.provideService(ApiToken, "TOK"))

          assert.deepStrictEqual(seenEvents, ["view:1", "TOK:click:2"])
          assert.strictEqual(snapshotCount, 2)
          assert.deepStrictEqual(continuedIds, ["tel-1"])
          assert.strictEqual(fulfilled.length, 2)
          assert.deepStrictEqual(JSON.parse(fulfilled[0].body), { accepted: true })

          // 2. Reactive waiting: expectRecorded waits for a request fired asynchronously later
          const waitingReady = yield* Deferred.make<void>()
          const reactiveFiber = yield* Effect.scoped(
            Effect.gen(function*() {
              const play = yield* Play.make({ record: [Telemetry] })
              yield* play.run(Deferred.succeed(waitingReady, undefined), "signal waiting")
              yield* play.network.expectRecorded(Telemetry, {
                check: (req) => {
                  assert.strictEqual(Option.getOrUndefined(req.body), "delayed")
                },
                timeout: "1 second"
              })
            })
          ).pipe(Effect.forkChild)
          yield* Deferred.await(waitingReady)
          yield* Effect.yieldNow
          yield* fire("tel-late", "https://app.test/api/telemetry", "POST", "delayed")
          yield* Fiber.join(reactiveFiber)

          // 3. Play isolation: new play sees 0 recorded entries from previous plays
          const freshCount = yield* Effect.scoped(
            Effect.gen(function*() {
              const play = yield* Play.make()
              return (yield* play.network.recorded(Analytics)).length
            })
          )
          assert.strictEqual(freshCount, 0)

          // 4. Forgetting play.network.record(def) fails immediately with actionable AssertionError
          const notRecordedErr = yield* Effect.scoped(
            Effect.gen(function*() {
              const play = yield* Play.make()
              return yield* play.network.expectRecorded(Analytics)
            })
          ).pipe(Effect.flip)
          assert.isTrue(Play.isPlayError(notRecordedErr))
          assert.include(
            expectAssertionError(notRecordedErr.cause).actual ?? "",
            "call play.network.record(Analytics) first"
          )

          // 5. Timeout on expectRecorded fails with AssertionError + duration
          const timeoutReady = yield* Deferred.make<void>()
          const timeoutFiber = yield* Effect.scoped(
            Effect.gen(function*() {
              const play = yield* Play.make({ record: [Telemetry] })
              yield* play.run(Deferred.succeed(timeoutReady, undefined), "ready")
              return yield* play.network.expectRecorded(Telemetry, { timeout: "45 millis" })
            })
          ).pipe(Effect.flip, Effect.forkChild)
          yield* Deferred.await(timeoutReady)
          yield* Effect.yieldNow
          yield* TestClock.adjust("50 millis")
          const timeoutErr = yield* Fiber.join(timeoutFiber)
          assert.isTrue(Play.isPlayError(timeoutErr))
          assert.strictEqual(expectAssertionError(timeoutErr.cause).duration, "45ms")
        }).pipe(Page.withIsolated(), Effect.provide(mock.layer))
      }))
  })

  describe("Dialogs ergonomics (dual during, options-object expect, expectAllConsumed)", () => {
    it.effect("supports pipeable dual Dialogs.during, options-object play.dialogs.expect, and expectAllConsumed", () =>
      Effect.gen(function*() {
        const decisions: Array<Record<string, unknown>> = []
        const mock = yield* makeMockBrowser((cmd) => {
          if (cmd.method === "Page.handleJavaScriptDialog") {
            decisions.push(cmd.params ?? {})
            return { result: {} }
          }
          return undefined
        })

        yield* Effect.gen(function*() {
          const pageId = yield* Page.id
          const sessionId = mock.sessionForTarget(pageId)

          const fireDialog = (
            type: "alert" | "confirm" | "prompt",
            message: string,
            defaultPrompt = ""
          ) =>
            Effect.sync(() => {
              mock.pushEvent(
                "Page.javascriptDialogOpening",
                { url: "https://app.test", message, type, defaultPrompt },
                sessionId
              )
            }).pipe(Effect.andThen(Effect.yieldNow), Effect.andThen(Effect.yieldNow))

          // 1. Options-object play.dialogs.expect({ match?, action, check? }) + expectAllConsumed()
          const checked: Array<string> = []
          yield* Effect.scoped(
            Effect.gen(function*() {
              const play = yield* Play.make()
              yield* play.dialogs.expect({ action: Dialogs.accept() })
              yield* play.dialogs.expect({
                match: { type: "prompt", message: /enter/i, defaultValue: "init" },
                action: (d) => Effect.map(DialogPolicy, (pol) => Dialogs.accept(`${pol}:${d.defaultValue}`)),
                check: (d) =>
                  Effect.map(DialogPolicy, (pol) => {
                    checked.push(`${pol}:${d.message}`)
                  })
              })
              yield* play.run(fireDialog("alert", "Notice"), "fire alert")
              yield* play.run(fireDialog("prompt", "Enter code", "init"), "fire prompt")
              yield* play.dialogs.expectAllConsumed()
            })
          ).pipe(Effect.provideService(DialogPolicy, "POL"))

          assert.deepStrictEqual(checked, ["POL:Enter code"])
          assert.strictEqual(decisions.length, 2)
          assert.strictEqual(decisions[0].accept, true)
          assert.strictEqual(decisions[1].accept, true)
          assert.strictEqual(decisions[1].promptText, "POL:init")

          // 2. play.dialogs.expectAllConsumed fails with its own label & assertion name when unconsumed
          const unconsumedErr = yield* Effect.scoped(
            Effect.gen(function*() {
              const play = yield* Play.make()
              yield* play.dialogs.expect({
                match: { type: "confirm", message: "Delete?" },
                action: Dialogs.dismiss
              })
              return yield* play.dialogs.expectAllConsumed()
            })
          ).pipe(Effect.flip)
          assert.isTrue(Play.isPlayError(unconsumedErr))
          assert.strictEqual(unconsumedErr.stepLabel, "Dialogs.expectAllConsumed()")
          assert.strictEqual(expectAssertionError(unconsumedErr.cause).assertion, "Dialogs.expectAllConsumed")
          assert.include(unconsumedErr.message, "1 unconsumed")

          // 3. Data-last pipeable standalone Dialogs.during (options-object & 1-arg action shorthand)
          decisions.length = 0
          const pipedOptsRes = yield* fireDialog("prompt", "Rename", "old").pipe(
            Effect.as("renamed"),
            Dialogs.during({
              match: { type: "prompt", message: "Rename" },
              action: (d) => Effect.map(DialogPolicy, (p) => Dialogs.accept(`${p}-${d.defaultValue}`)),
              check: (d) => {
                assert.strictEqual(d.defaultValue, "old")
              }
            }),
            Effect.provideService(DialogPolicy, "NEW")
          )
          assert.strictEqual(pipedOptsRes, "renamed")
          assert.strictEqual(decisions[0].promptText, "NEW-old")

          decisions.length = 0
          const pipedActionRes = yield* fireDialog("alert", "Saved").pipe(
            Effect.as(123),
            Dialogs.during(Dialogs.dismiss)
          )
          assert.strictEqual(pipedActionRes, 123)
          assert.strictEqual(decisions[0].accept, false)

          decisions.length = 0
          const pipedMatcherRes = yield* fireDialog("confirm", "Continue?").pipe(
            Effect.as(true),
            Dialogs.during({ match: { type: "confirm", message: "Continue?" }, action: Dialogs.accept() })
          )
          assert.strictEqual(pipedMatcherRes, true)
          assert.strictEqual(decisions[0].accept, true)

          // 4. Data-first Dialogs.during with options object & play.dialogs.during
          decisions.length = 0
          const dataFirstOptsRes = yield* Dialogs.during(
            fireDialog("confirm", "Proceed?").pipe(Effect.as("ok")),
            {
              match: { type: "confirm" },
              action: Dialogs.accept(),
              check: (d) => {
                assert.strictEqual(d.message, "Proceed?")
              }
            }
          )
          assert.strictEqual(dataFirstOptsRes, "ok")
          assert.strictEqual(decisions[0].accept, true)

          decisions.length = 0
          const playDuringRes = yield* Effect.scoped(
            Effect.gen(function*() {
              const play = yield* Play.make()
              return yield* play.dialogs.during(
                fireDialog("confirm", "Proceed?").pipe(Effect.as("via-play")),
                { match: { type: "confirm" }, action: Dialogs.accept() }
              )
            })
          )
          assert.strictEqual(playDuringRes, "via-play")
          assert.strictEqual(decisions[0].accept, true)

          // 5. Pipeable Dialogs.during failure on mismatch & missing dialog
          const mismatchErr = expectAssertionError(
            yield* fireDialog("alert", "Wrong").pipe(
              Dialogs.during({
                match: { type: "confirm" },
                action: Dialogs.accept()
              }),
              Effect.flip
            )
          )
          assert.include(mismatchErr.actual ?? "", "expected dialog type \"confirm\"")

          const noDialogErr = expectAssertionError(
            yield* Effect.succeed("noop").pipe(
              Dialogs.during({ action: Dialogs.accept() }),
              Effect.flip
            )
          )
          assert.strictEqual(noDialogErr.actual, "no dialog was opened")
        }).pipe(Page.withIsolated(), Effect.provide(mock.layer))
      }))
  })

  describe("Regression coverage (fallback dialog mismatches, browser defaultTimeout, settlement, multi-page network, callback defects)", () => {
    it.effect("records mismatch from Play.make({ dialogs: handler }) fallback failures while still dismissing safely", () =>
      Effect.gen(function*() {
        const decisions: Array<Record<string, unknown>> = []
        const mock = yield* makeMockBrowser((cmd) => {
          if (cmd.method === "Page.handleJavaScriptDialog") {
            decisions.push(cmd.params ?? {})
            return { result: {} }
          }
          return undefined
        })

        yield* Effect.gen(function*() {
          const pageId = yield* Page.id
          const sessionId = mock.sessionForTarget(pageId)
          const fireDialog = (type: "alert" | "confirm" | "prompt", message: string) =>
            Effect.sync(() => {
              mock.pushEvent(
                "Page.javascriptDialogOpening",
                { url: "https://app.test", message, type, defaultPrompt: "" },
                sessionId
              )
            }).pipe(Effect.andThen(Effect.yieldNow), Effect.andThen(Effect.yieldNow))

          // 1. Sync throw in dialogs fallback dismisses safely AND fails step with mismatch
          const syncErr = yield* Effect.scoped(
            Effect.gen(function*() {
              const play = yield* Play.make({
                dialogs: () => {
                  throw new Error("fallback sync boom")
                }
              })
              return yield* play.run(fireDialog("confirm", "Delete?"), "trigger fallback dialog")
            })
          ).pipe(Effect.flip)
          assert.isTrue(Play.isPlayError(syncErr))
          assert.include(expectAssertionError(syncErr.cause).actual ?? "", "fallback sync boom")
          assert.strictEqual(decisions.length, 1)
          assert.strictEqual(decisions[0].accept, false)

          // 2. Effectful defect in dialogs fallback dismisses safely AND fails step with mismatch
          decisions.length = 0
          const effErr = yield* Effect.scoped(
            Effect.gen(function*() {
              const play = yield* Play.make({
                dialogs: () => Effect.die("fallback effect boom")
              })
              return yield* play.run(fireDialog("alert", "Notice"), "trigger effectful fallback dialog")
            })
          ).pipe(Effect.flip)
          assert.isTrue(Play.isPlayError(effErr))
          assert.include(expectAssertionError(effErr.cause).actual ?? "", "fallback effect boom")
          assert.strictEqual(decisions.length, 1)
          assert.strictEqual(decisions[0].accept, false)
        }).pipe(Page.withIsolated(), Effect.provide(mock.layer))
      }))

    it.effect("honors browser-level defaultTimeout in play.network.expect, expectExact, and expectRecorded with proper precedence", () =>
      Effect.gen(function*() {
        const mock = yield* makeMockBrowser(undefined, { defaultTimeout: "90 millis" })
        const Ping = Network.define("Ping", { url: "**/api/ping" })

        yield* Effect.gen(function*() {
          const pageId = yield* Page.id
          const sessionId = mock.sessionForTarget(pageId)

          const expectNetworkTimeoutDuration = (err: unknown, expectedDuration: string) => {
            assert.isTrue(Play.isPlayError(err))
            const assertErr = expectAssertionError((err as Play.PlayError).cause)
            if (assertErr.duration !== undefined) {
              assert.strictEqual(assertErr.duration, expectedDuration)
              return
            }
            if (!BrowserError.isBrowserError(assertErr.cause) || assertErr.cause.reason._tag !== "TimeoutError") {
              return assert.fail(`expected TimeoutError cause, received: ${String(assertErr.cause)}`)
            }
            assert.strictEqual(assertErr.cause.reason.duration, expectedDuration)
          }

          // 1. expect falls back to browser defaultTimeout (90ms)
          const r1 = yield* Deferred.make<void>()
          const f1 = yield* Effect.scoped(
            Effect.gen(function*() {
              const play = yield* Play.make({ hold: [Ping] })
              yield* play.run(Deferred.succeed(r1, undefined), "ready")
              return yield* play.network.expect(Ping)
            })
          ).pipe(Effect.flip, Effect.forkChild)
          yield* Deferred.await(r1)
          yield* Effect.yieldNow
          yield* TestClock.adjust("100 millis")
          expectNetworkTimeoutDuration(yield* Fiber.join(f1), "90ms")

          // 2. expectExact falls back to browser defaultTimeout (90ms)
          const r2 = yield* Deferred.make<void>()
          const f2 = yield* Effect.scoped(
            Effect.gen(function*() {
              const play = yield* Play.make({ hold: [Ping] })
              yield* play.run(Deferred.succeed(r2, undefined), "ready")
              return yield* play.network.expectExact(Ping)
            })
          ).pipe(Effect.flip, Effect.forkChild)
          yield* Deferred.await(r2)
          yield* Effect.yieldNow
          yield* TestClock.adjust("100 millis")
          expectNetworkTimeoutDuration(yield* Fiber.join(f2), "90ms")

          // 3. expectRecorded falls back to browser defaultTimeout (90ms)
          const r3 = yield* Deferred.make<void>()
          const f3 = yield* Effect.scoped(
            Effect.gen(function*() {
              const play = yield* Play.make({ record: [Ping] })
              yield* play.run(Deferred.succeed(r3, undefined), "ready")
              return yield* play.network.expectRecorded(Ping)
            })
          ).pipe(Effect.flip, Effect.forkChild)
          yield* Deferred.await(r3)
          yield* Effect.yieldNow
          yield* TestClock.adjust("100 millis")
          expectNetworkTimeoutDuration(yield* Fiber.join(f3), "90ms")

          // 4. Ambient Browser.withDefaultTimeout overrides browser defaultTimeout
          const r4 = yield* Deferred.make<void>()
          const f4 = yield* Effect.scoped(
            Effect.gen(function*() {
              const play = yield* Play.make({ hold: [Ping] })
              yield* play.run(Deferred.succeed(r4, undefined), "ready")
              return yield* play.network.expect(Ping)
            })
          ).pipe(Browser.withDefaultTimeout("45 millis"), Effect.flip, Effect.forkChild)
          yield* Deferred.await(r4)
          yield* Effect.yieldNow
          yield* TestClock.adjust("50 millis")
          expectNetworkTimeoutDuration(yield* Fiber.join(f4), "45ms")

          // 5. Explicit per-call timeout overrides both ambient and browser defaultTimeout
          const r5 = yield* Deferred.make<void>()
          const f5 = yield* Effect.scoped(
            Effect.gen(function*() {
              const play = yield* Play.make({ hold: [Ping] })
              yield* play.run(Deferred.succeed(r5, undefined), "ready")
              return yield* play.network.expect(Ping, { timeout: "25 millis" })
            })
          ).pipe(Browser.withDefaultTimeout("45 millis"), Effect.flip, Effect.forkChild)
          yield* Deferred.await(r5)
          yield* Effect.yieldNow
          yield* TestClock.adjust("30 millis")
          expectNetworkTimeoutDuration(yield* Fiber.join(f5), "25ms")

          // 6. Ambient Browser.withDefaultTimeout(Duration.infinity) overrides finite browser defaultTimeout
          const r6 = yield* Deferred.make<void>()
          const f6 = yield* Effect.scoped(
            Effect.gen(function*() {
              const play = yield* Play.make({ hold: [Ping] })
              yield* play.run(Deferred.succeed(r6, undefined), "ready")
              yield* play.network.expect(Ping)
              yield* play.network.fulfillJson(Ping, { ok: true })
            })
          ).pipe(Browser.withDefaultTimeout(Duration.infinity), Effect.forkChild)
          yield* Deferred.await(r6)
          yield* Effect.yieldNow
          yield* TestClock.adjust("200 millis")
          mock.pushEvent(
            "Fetch.requestPaused",
            {
              requestId: "inf-ping",
              request: { url: "https://app.test/api/ping", method: "GET", headers: {} },
              frameId: pageId,
              resourceType: "Fetch"
            },
            sessionId
          )
          yield* Fiber.join(f6)
        }).pipe(Page.withIsolated(), Effect.provide(mock.layer))
      }))

    it.effect("settles play.network.resolve deterministically without yieldNow and avoids deadlock on Intercept.fallback()", () =>
      Effect.gen(function*() {
        const events: Array<string> = []
        const mock = yield* makeMockBrowser((cmd) => {
          if (cmd.method === "Fetch.fulfillRequest") {
            events.push(`fulfill:${cmd.params?.requestId}:${decodeBase64Utf8(cmd.params?.body)}`)
            return { result: {} }
          }
          if (cmd.method === "Fetch.failRequest") {
            events.push(`fail:${cmd.params?.requestId}`)
            return { result: {} }
          }
          if (cmd.method === "Fetch.continueRequest") {
            events.push(`continue:${cmd.params?.requestId}`)
            return { result: {} }
          }
          return undefined
        })

        const Req = Network.define("Req", { url: "**/api/settle*" })

        yield* Effect.gen(function*() {
          const pageId = yield* Page.id
          const sessionId = mock.sessionForTarget(pageId)
          const fire = (requestId: string, url: string) =>
            Effect.sync(() => {
              mock.pushEvent(
                "Fetch.requestPaused",
                {
                  requestId,
                  request: { url, method: "GET", headers: {} },
                  frameId: pageId,
                  resourceType: "Fetch"
                },
                sessionId
              )
            })

          yield* Effect.scoped(
            Effect.gen(function*() {
              const play = yield* Play.make()
              yield* play.network.mock(Intercept.mockJson("**/api/settle*", { from: "fallback-mock" }))
              yield* play.network.hold(Req)
              yield* play.run(
                Effect.all([
                  fire("r-1", "https://app.test/api/settle?n=1"),
                  fire("r-2", "https://app.test/api/settle?n=2"),
                  fire("r-3", "https://app.test/api/settle?n=3"),
                  fire("r-4", "https://app.test/api/settle?n=4")
                ], { discard: true }),
                "fire 4"
              )
              yield* play.network.fulfillJson(Req, { n: 1 })
              assert.deepStrictEqual(events, ["fulfill:r-1:{\"n\":1}"])

              yield* play.network.resolve(Req, Intercept.abort())
              assert.deepStrictEqual(events, ["fulfill:r-1:{\"n\":1}", "fail:r-2"])

              yield* play.network.resolve(Req, Intercept.proceed())
              assert.deepStrictEqual(events, ["fulfill:r-1:{\"n\":1}", "fail:r-2", "continue:r-3"])

              yield* play.network.resolve(Req, () => Intercept.fallback())
              yield* play.network.expectNone()
            })
          )

          assert.isTrue(events.includes("fulfill:r-4:{\"from\":\"fallback-mock\"}"))
        }).pipe(Page.withIsolated(), Effect.provide(mock.layer))
      }))

    it.effect("deduplicates hold per page, aborts child-page holds on child scope exit, and scopes record per page", () =>
      Effect.gen(function*() {
        const fetchEvents: Array<{ readonly sessionId: string | undefined; readonly event: string }> = []
        const mock = yield* makeMockBrowser((cmd) => {
          if (cmd.method === "Fetch.failRequest") {
            fetchEvents.push({ sessionId: cmd.sessionId, event: `fail:${cmd.params?.requestId}` })
            return { result: {} }
          }
          if (cmd.method === "Fetch.disable") {
            fetchEvents.push({ sessionId: cmd.sessionId, event: "disable" })
            return { result: {} }
          }
          return undefined
        })

        const JobReq = Network.define("JobReq", { url: "**/api/jobs*" })
        const TrackReq = Network.define("TrackReq", { url: "**/api/track*" })

        yield* Effect.gen(function*() {
          const ctxId = yield* BrowserContext.id
          const mainPageId = yield* Page.id
          const mainSession = mock.sessionForTarget(mainPageId)

          const fireOn = (sessionId: string | undefined, frameId: string, requestId: string, url: string) =>
            Effect.sync(() => {
              mock.pushEvent(
                "Fetch.requestPaused",
                {
                  requestId,
                  request: { url, method: "GET", headers: {} },
                  frameId,
                  resourceType: "Fetch"
                },
                sessionId
              )
            })

          // 1. Duplicate hold on same page is idempotent; holding on popup is independent
          //    and aborts pending popup requests BEFORE Fetch.disable when inPopup exits!
          let popupSession: string | undefined = undefined
          yield* Effect.scoped(
            Effect.gen(function*() {
              const play = yield* Play.make()
              yield* play.network.hold(JobReq)
              yield* play.network.hold(JobReq)
              yield* play.run(fireOn(mainSession, mainPageId, "main-job", "https://app.test/api/jobs"), "fire main job")
              yield* play.network.expectExact(JobReq)

              yield* play.inPopup(
                Effect.sync(() => {
                  mock.pushEvent("Target.targetCreated", {
                    targetInfo: {
                      targetId: "popup-net-1",
                      type: "page",
                      title: "Popup",
                      url: "https://app.test/popup",
                      attached: false,
                      openerId: mainPageId,
                      browserContextId: ctxId
                    }
                  })
                }),
                (popup) =>
                  Effect.gen(function*() {
                    yield* popup.network.hold(JobReq)
                    yield* popup.network.hold(JobReq)
                    const popId = yield* Page.id
                    popupSession = mock.sessionForTarget(popId)
                    yield* popup.run(
                      fireOn(popupSession, popId, "pop-job", "https://app.test/api/jobs"),
                      "fire popup job"
                    )
                    yield* popup.network.expectExact([JobReq])
                    assert.strictEqual(popup.network.pending.length, 1)
                    assert.strictEqual(play.network.pending.length, 1)
                    yield* popup.network.keepPending(JobReq)
                    yield* popup.network.expectNone()
                  })
              )

              const popEvents = fetchEvents.filter((e) => e.sessionId === popupSession).map((e) => e.event)
              const failIdx = popEvents.indexOf("fail:pop-job")
              const disableIdx = popEvents.indexOf("disable")
              assert.isAbove(failIdx, -1, `expected pop-job to be aborted on popup exit: ${popEvents.join(", ")}`)
              assert.isAbove(disableIdx, failIdx, `expected abort before Fetch.disable: ${popEvents.join(", ")}`)

              // Marking popup's JobReq keepPending did NOT mark main page's JobReq kept!
              assert.strictEqual(play.network.pending.length, 1)
              assert.isFalse(play.network.pending[0].kept)

              const mainMatched = yield* play.network.expectExact(JobReq)
              assert.strictEqual(mainMatched.url, "https://app.test/api/jobs")
              yield* play.network.fulfillJson(JobReq, { done: true })
              yield* play.network.expectNone()
            })
          )

          // 1b. Unresolved held requests in inPopup / withTabs WITHOUT keepPending fail child exit check
          const popupUnkeptErr = yield* Effect.scoped(
            Effect.gen(function*() {
              const play = yield* Play.make()
              return yield* play.inPopup(
                Effect.sync(() => {
                  mock.pushEvent("Target.targetCreated", {
                    targetInfo: {
                      targetId: "popup-net-unkept",
                      type: "page",
                      title: "Popup Unkept",
                      url: "https://app.test/popup-unkept",
                      attached: false,
                      openerId: mainPageId,
                      browserContextId: ctxId
                    }
                  })
                }),
                (popup) =>
                  Effect.gen(function*() {
                    yield* popup.network.hold(JobReq)
                    const popId = yield* Page.id
                    const popSess = mock.sessionForTarget(popId)
                    yield* popup.run(
                      fireOn(popSess, popId, "pop-unkept-1", "https://app.test/api/jobs"),
                      "fire unkept popup job"
                    )
                    yield* popup.network.expect(JobReq)
                  })
              )
            })
          ).pipe(Effect.flip)
          assert.isTrue(Play.isPlayError(popupUnkeptErr))
          assert.strictEqual(popupUnkeptErr.stepLabel, "inPopup end-check (network)")

          const tabsUnkeptErr = yield* Effect.scoped(
            Effect.gen(function*() {
              const play = yield* Play.make()
              return yield* play.withTabs((tabs) =>
                tabs.inTab("worker", (tab) =>
                  Effect.gen(function*() {
                    yield* tab.network.hold(JobReq)
                    const tabId = yield* Page.id
                    const tabSess = mock.sessionForTarget(tabId)
                    yield* tab.run(
                      fireOn(tabSess, tabId, "tab-unkept-1", "https://app.test/api/jobs"),
                      "fire unkept tab job"
                    )
                    yield* tab.network.expect(JobReq)
                  }))
              )
            })
          ).pipe(Effect.flip)
          assert.isTrue(Play.isPlayError(tabsUnkeptErr))
          assert.strictEqual(tabsUnkeptErr.stepLabel, "withTabs end-check (network)")

          // 2. Per-page record tracking: play.network.record(TrackReq) on Page A does NOT satisfy
          //    tab.network.expectRecorded(TrackReq) on Page B AND tab.network.recorded(TrackReq) does NOT leak Page A's entries!
          const notRecordedOnTabErr = yield* Effect.scoped(
            Effect.gen(function*() {
              const play = yield* Play.make({ record: [TrackReq] })
              yield* play.run(
                fireOn(mainSession, mainPageId, "rec-main-1", "https://app.test/api/track"),
                "fire main track"
              )
              const mainRec = yield* play.network.expectRecorded(TrackReq)
              assert.strictEqual(mainRec.url, "https://app.test/api/track")

              const tabSnapshotLen = yield* play.withTabs((tabs) =>
                tabs.inTab("other", (tab) => Effect.map(tab.network.recorded(TrackReq), (list) => list.length))
              )
              assert.strictEqual(tabSnapshotLen, 0)

              return yield* play.withTabs((tabs) =>
                tabs.inTab("other", (tab) => tab.network.expectRecorded(TrackReq, { timeout: "30 seconds" }))
              )
            })
          ).pipe(Effect.flip)
          assert.isTrue(Play.isPlayError(notRecordedOnTabErr))
          assert.include(
            expectAssertionError(notRecordedOnTabErr.cause).actual ?? "",
            "not being recorded on the current page"
          )
        }).pipe(Page.withNew, BrowserContext.withNew(), Effect.provide(mock.layer))
      }))

    it.effect("converts effectful callback defects to AssertionError while preserving typed E failures and pure interrupts", () =>
      Effect.gen(function*() {
        const mock = yield* makeMockBrowser()
        const Req = Network.define("Req", {
          method: "POST",
          url: "**/api/defect*",
          body: OrderBody
        })

        yield* Effect.gen(function*() {
          const pageId = yield* Page.id
          const sessionId = mock.sessionForTarget(pageId)
          const fire = (requestId: string) =>
            Effect.sync(() => {
              mock.pushEvent(
                "Fetch.requestPaused",
                {
                  requestId,
                  request: {
                    url: "https://app.test/api/defect",
                    method: "POST",
                    headers: {},
                    postData: JSON.stringify({ coupon: "ACTUAL", quantity: 1 })
                  },
                  frameId: pageId,
                  resourceType: "Fetch"
                },
                sessionId
              )
            })

          // 1. Defect inside Effect returned by expect check -> AssertionError
          const expectDefectErr = yield* Effect.scoped(
            Effect.gen(function*() {
              const play = yield* Play.make({ hold: [Req] })
              yield* play.run(fire("d-1"), "fire")
              return yield* play.network.expect(Req, (req) =>
                Effect.sync(() => {
                  assert.strictEqual(req.body.coupon, "EXPECTED")
                }))
            })
          ).pipe(Effect.flip)
          assert.isTrue(Play.isPlayError(expectDefectErr))
          const expectAssertErr = expectAssertionError(expectDefectErr.cause)
          assert.include(expectAssertErr.actual ?? "", "ACTUAL")
          assert.isDefined(expectAssertErr.cause)

          // 2. Effect.die inside fulfillJson dynamic callback -> AssertionError with cause
          const fulfillDefectErr = yield* Effect.scoped(
            Effect.gen(function*() {
              const play = yield* Play.make({ hold: [Req] })
              yield* play.run(fire("d-2"), "fire")
              return yield* play.network.fulfillJson(Req, () => Effect.die("fulfill-defect-boom"))
            })
          ).pipe(Effect.flip)
          assert.isTrue(Play.isPlayError(fulfillDefectErr))
          const fulfillAssertErr = expectAssertionError(fulfillDefectErr.cause)
          assert.strictEqual(fulfillAssertErr.cause, "fulfill-defect-boom")

          // 3. Effect.die inside expectRecorded check -> AssertionError with cause
          const recDefectErr = yield* Effect.scoped(
            Effect.gen(function*() {
              const play = yield* Play.make({ record: [Req] })
              yield* play.run(fire("d-3"), "fire")
              return yield* play.network.expectRecorded(Req, () => Effect.die("recorded-defect-boom"))
            })
          ).pipe(Effect.flip)
          assert.isTrue(Play.isPlayError(recDefectErr))
          const recAssertErr = expectAssertionError(recDefectErr.cause)
          assert.strictEqual(recAssertErr.cause, "recorded-defect-boom")

          // 4. Typed E failure inside callback is preserved untouched (NOT wrapped in AssertionError)
          const typedErr = yield* Effect.scoped(
            Effect.gen(function*() {
              const play = yield* Play.make({ hold: [Req] })
              yield* play.run(fire("d-4"), "fire")
              return yield* play.network.expect(Req, () => Effect.fail("typed-callback-error" as const))
            })
          ).pipe(Effect.flip)
          assert.isTrue(Play.isPlayError(typedErr))
          assert.strictEqual(typedErr.cause, "typed-callback-error")

          // 5. Pure interrupt inside callback propagates as pure interruption (NOT AssertionError or PlayError)
          const interruptExit = yield* Effect.exit(
            Effect.scoped(
              Effect.gen(function*() {
                const play = yield* Play.make({ hold: [Req] })
                yield* play.run(fire("d-5"), "fire")
                return yield* play.network.expect(Req, () => Effect.interrupt)
              })
            )
          )
          assert.isTrue(Exit.isFailure(interruptExit))
          if (Exit.isFailure(interruptExit)) {
            assert.isTrue(Cause.hasInterruptsOnly(interruptExit.cause))
          }
        }).pipe(Page.withIsolated(), Effect.provide(mock.layer))
      }))

    it.effect("returns MatchedRequest from expect/expectExact/expectRecorded, prevents concurrent queue races, makes keepPending atomic/per-entry, and honors declaration order in hold", () =>
      Effect.gen(function*() {
        const fulfilledBodies: Array<{ readonly requestId: string; readonly body: string }> = []
        const mock = yield* makeMockBrowser((cmd) => {
          if (cmd.method === "Fetch.fulfillRequest") {
            fulfilledBodies.push({
              requestId: String(cmd.params?.requestId),
              body: Buffer.from(String(cmd.params?.body ?? ""), "base64").toString("utf8")
            })
            return { result: {} }
          }
          return undefined
        })

        const ItemReq = Network.define("ItemReq", {
          method: "POST",
          url: "**/api/items",
          body: OrderBody,
          response: Schema.Struct({ echoed: Schema.String })
        })
        const UnheldReq = Network.define("UnheldReq", { url: "**/api/unheld" })
        const SpecificReq = Network.define("SpecificReq", { url: "**/api/v2/special" })
        const BroadReq = Network.define("BroadReq", { url: "**/api/v2/**" })

        yield* Effect.gen(function*() {
          const pageId = yield* Page.id
          const sessionId = mock.sessionForTarget(pageId)
          const fireItem = (requestId: string, coupon: string, quantity: number) =>
            Effect.sync(() => {
              mock.pushEvent(
                "Fetch.requestPaused",
                {
                  requestId,
                  request: {
                    url: "https://app.test/api/items",
                    method: "POST",
                    headers: { "content-type": "application/json" },
                    postData: JSON.stringify({ coupon, quantity })
                  },
                  frameId: pageId,
                  resourceType: "Fetch"
                },
                sessionId
              )
            })

          // 1. Single-def expect, expectExact, and expectRecorded return decoded MatchedRequest<Body>
          yield* Effect.scoped(
            Effect.gen(function*() {
              const play = yield* Play.make({ hold: [ItemReq], record: [ItemReq] })
              yield* play.run(fireItem("ret-1", "SAVE10", 2), "fire ret-1")
              const exactReq = yield* play.network.expectExact(ItemReq)
              assert.strictEqual(exactReq.body.coupon, "SAVE10")
              assert.strictEqual(exactReq.body.quantity, 2)
              yield* play.network.fulfillJson(ItemReq, { echoed: exactReq.body.coupon })

              yield* play.run(fireItem("ret-2", "SAVE20", 3), "fire ret-2")
              const expReq = yield* play.network.expect(ItemReq)
              assert.strictEqual(expReq.body.coupon, "SAVE20")
              assert.strictEqual(expReq.body.quantity, 3)
              yield* play.network.fulfillJson(ItemReq, { echoed: expReq.body.coupon })
            })
          )

          yield* Effect.scoped(
            Effect.gen(function*() {
              const play = yield* Play.make({ record: [ItemReq] })
              yield* play.run(fireItem("rec-ret-1", "REC99", 5), "fire rec-ret-1")
              const recReq = yield* play.network.expectRecorded(ItemReq)
              assert.strictEqual(recReq.body.coupon, "REC99")
              assert.strictEqual(recReq.body.quantity, 5)
            })
          )

          // 2. Concurrent expect + resolve on 2 queued requests claim distinct entries (no TOCTOU race!)
          fulfilledBodies.length = 0
          yield* Effect.scoped(
            Effect.gen(function*() {
              const play = yield* Play.make({ hold: [ItemReq] })
              yield* play.run(fireItem("conc-1", "FIRST", 1), "fire conc-1")
              yield* play.run(fireItem("conc-2", "SECOND", 2), "fire conc-2")

              const [m1, m2] = yield* Effect.all(
                [
                  play.network.expect(ItemReq, () => Effect.yieldNow),
                  play.network.expect(ItemReq, () => Effect.yieldNow)
                ],
                { concurrency: "unbounded" }
              )
              assert.deepStrictEqual([m1.body.coupon, m2.body.coupon].sort(), ["FIRST", "SECOND"])

              yield* Effect.all(
                [
                  play.network.fulfillJson(
                    ItemReq,
                    (req) => Effect.yieldNow.pipe(Effect.as({ echoed: req.body.coupon }))
                  ),
                  play.network.fulfillJson(
                    ItemReq,
                    (req) => Effect.yieldNow.pipe(Effect.as({ echoed: req.body.coupon }))
                  )
                ],
                { concurrency: "unbounded" }
              )
              yield* play.network.expectNone()
            })
          )
          assert.strictEqual(fulfilledBodies.length, 2)
          assert.deepStrictEqual(
            fulfilledBodies.map((f) => JSON.parse(f.body).echoed).sort(),
            ["FIRST", "SECOND"]
          )

          // 3. keepPending(ItemReq, UnheldReq) is atomic (does NOT mark ItemReq kept on error),
          //    and per-entry keepPending catches a second unexpected ItemReq fired afterward!
          const atomicExit = yield* Effect.exit(
            Effect.scoped(
              Effect.gen(function*() {
                const play = yield* Play.make({ hold: [ItemReq] })
                yield* play.run(fireItem("kp-atomic-1", "A", 1), "fire kp-atomic-1")
                yield* play.network.expect(ItemReq)
                const kpErr = yield* play.network.keepPending(ItemReq, UnheldReq).pipe(Effect.flip)
                assert.isTrue(Play.isPlayError(kpErr))
                assert.isFalse(play.network.pending[0].kept)
              })
            )
          )
          assert.isTrue(Exit.isFailure(atomicExit))

          const extraReqExit = yield* Effect.exit(
            Effect.scoped(
              Effect.gen(function*() {
                const play = yield* Play.make({ hold: [ItemReq] })
                yield* play.run(fireItem("kp-first", "ONE", 1), "fire first")
                yield* play.network.expect(ItemReq)
                yield* play.network.keepPending(ItemReq)
                assert.isTrue(play.network.pending[0].kept)
                // A second unexpected request fired AFTER keepPending is NOT kept and must fail end-check
                yield* play.run(fireItem("kp-extra", "TWO", 2), "fire unexpected second")
                yield* play.network.expect(ItemReq)
                assert.isFalse(play.network.pending[1].kept)
              })
            )
          )
          assert.isTrue(Exit.isFailure(extraReqExit))
          if (Exit.isFailure(extraReqExit)) {
            const squashed = Cause.squash(extraReqExit.cause)
            assert.isTrue(Play.isPlayError(squashed))
            if (Play.isPlayError(squashed)) {
              assert.strictEqual(squashed.stepLabel, "play end-check (network)")
              assert.include(squashed.message, "1 unresolved: ItemReq")
            }
          }

          // 4. hold: [SpecificReq, BroadReq] matches in declaration order (SpecificReq wins over BroadReq)
          yield* Effect.scoped(
            Effect.gen(function*() {
              const play = yield* Play.make({ hold: [SpecificReq, BroadReq] })
              yield* play.run(
                Effect.sync(() => {
                  mock.pushEvent(
                    "Fetch.requestPaused",
                    {
                      requestId: "decl-1",
                      request: { url: "https://app.test/api/v2/special", method: "GET", headers: {} },
                      frameId: pageId,
                      resourceType: "Fetch"
                    },
                    sessionId
                  )
                }),
                "fire special"
              )
              const matched = yield* play.network.expectExact(SpecificReq)
              assert.strictEqual(matched.url, "https://app.test/api/v2/special")
              yield* play.network.fulfillJson(SpecificReq, { ok: true })
            })
          )
        }).pipe(Page.withIsolated(), Effect.provide(mock.layer))
      }))
  })

  describe("HeldRequest handles (Fix #2)", () => {
    it.effect("resolves and fulfills concurrent requests out of order, avoids double body decoding, drops DecodingServices, and fails fast on settled/resolving/foreign handles", () =>
      Effect.gen(function*() {
        const events: Array<{ readonly kind: string; readonly requestId: string; readonly body?: string }> = []
        const mock = yield* makeMockBrowser((cmd) => {
          if (cmd.method === "Fetch.fulfillRequest") {
            events.push({
              kind: "fulfill",
              requestId: String(cmd.params?.requestId ?? ""),
              body: decodeBase64Utf8(cmd.params?.body)
            })
            return { result: {} }
          }
          if (cmd.method === "Fetch.failRequest") {
            events.push({ kind: "fail", requestId: String(cmd.params?.requestId ?? "") })
            return { result: {} }
          }
          return undefined
        })

        let decodeCount = 0
        const CountingBody = Schema.Struct({
          query: Schema.String.pipe(
            Schema.decodeTo(
              Schema.String,
              SchemaTransformation.transformEffect({
                decode: (s) =>
                  Effect.map(DecoderConfig, (cfg) => {
                    decodeCount += 1
                    return `${cfg.prefix}:${s}`
                  }),
                encode: (s) => Effect.succeed(s)
              })
            )
          )
        })

        const SearchReq = Network.define("SearchReq", {
          method: "POST",
          url: "**/api/search",
          body: CountingBody,
          response: ContextualResponse
        })

        yield* Effect.gen(function*() {
          const pageId = yield* Page.id
          const sessionId = mock.sessionForTarget(pageId)
          const fireSearch = (requestId: string, query: string) =>
            Effect.sync(() => {
              mock.pushEvent(
                "Fetch.requestPaused",
                {
                  requestId,
                  request: {
                    url: "https://app.test/api/search",
                    method: "POST",
                    headers: { "content-type": "application/json" },
                    postData: JSON.stringify({ query })
                  },
                  frameId: pageId,
                  resourceType: "Fetch"
                },
                sessionId
              )
            })

          // 1. Out-of-order fulfillJson + zero double-decoding + DecodingServices not needed when fulfilling by HeldRequest
          yield* Effect.scoped(
            Effect.gen(function*() {
              const play = yield* Play.make({ hold: [SearchReq], record: [SearchReq] })
              yield* play.run(
                Effect.all([fireSearch("s-1", "a"), fireSearch("s-2", "ab")], { discard: true }),
                "fire concurrent searches"
              )

              const [first, second] = yield* Effect.all([
                play.network.expect(SearchReq),
                play.network.expect(SearchReq)
              ]).pipe(Effect.provideService(DecoderConfig, { prefix: "Q" }))

              assert.isTrue(Network.isHeldRequest(first))
              assert.isTrue(Network.isHeldRequest(second))
              assert.isFalse(Network.isHeldRequest({ url: first.url }))
              assert.strictEqual(first.body.query, "Q:a")
              assert.strictEqual(second.body.query, "Q:ab")
              assert.strictEqual(decodeCount, 2)

              // expectRecorded and recorded still return plain MatchedRequest (not HeldRequest)
              const rec = yield* play.network.expectRecorded(SearchReq).pipe(
                Effect.provideService(DecoderConfig, { prefix: "R" })
              )
              assert.isFalse(Network.isHeldRequest(rec))
              const allRec = yield* play.network.recorded(SearchReq).pipe(
                Effect.provideService(DecoderConfig, { prefix: "R" })
              )
              assert.isFalse(Network.isHeldRequest(allRec[0]))

              const beforeResolveDecodes = decodeCount

              // Fulfill SECOND before FIRST without DecoderConfig in scope; EncoderConfig still runs!
              yield* play.network.fulfillJson(second, (req) => ({ tag: `res-${req.body.query}` })).pipe(
                Effect.provideService(EncoderConfig, { suffix: "E" })
              )
              yield* play.network.fulfillJson(first, (req) => ({ tag: `res-${req.body.query}` })).pipe(
                Effect.provideService(EncoderConfig, { suffix: "E" })
              )
              assert.strictEqual(decodeCount, beforeResolveDecodes)
              yield* play.network.expectNone()

              // Resolving / fulfilling / keepPending an already-resolved HeldRequest fails fast without waiting
              const againFulfill = yield* play.network.fulfillJson(
                first,
                { tag: "late" }
              ).pipe(Effect.provideService(EncoderConfig, { suffix: "E" }), Effect.flip)
              assert.include(
                expectAssertionError(againFulfill.cause).actual ?? "",
                "already resolved, aborted, or closed"
              )

              const againResolve = yield* play.network.resolve(
                second,
                Intercept.empty()
              ).pipe(Effect.flip)
              assert.include(
                expectAssertionError(againResolve.cause).actual ?? "",
                "already resolved, aborted, or closed"
              )

              const againKeep = yield* play.network.keepPending(first).pipe(Effect.flip)
              assert.include(expectAssertionError(againKeep.cause).actual ?? "", "already resolved, aborted, or closed")
            })
          )

          assert.deepStrictEqual(events, [
            { kind: "fulfill", requestId: "s-2", body: JSON.stringify({ tag: "res-Q:ab:E" }) },
            { kind: "fulfill", requestId: "s-1", body: JSON.stringify({ tag: "res-Q:a:E" }) }
          ])

          // 2. Single-def expectExact returns HeldRequest; resolve(held, cb) reuses decoded body; failed callback/schema leaves entry recoverable; concurrent resolve(held) fails fast
          events.length = 0
          yield* Effect.scoped(
            Effect.gen(function*() {
              const play = yield* Play.make({ hold: [SearchReq] })
              yield* play.run(fireSearch("s-3", "exact"), "fire s-3")
              const exactHeld = yield* play.network.expectExact(SearchReq).pipe(
                Effect.provideService(DecoderConfig, { prefix: "X" })
              )
              assert.isTrue(Network.isHeldRequest(exactHeld))
              const decBefore = decodeCount

              // Bad static schema payload fails lazily and releases resolving claim
              const badResp = yield* play.network.fulfillJson(exactHeld, { tag: 123 as any }).pipe(
                Effect.provideService(EncoderConfig, { suffix: "E" }),
                Effect.flip
              )
              assert.include(expectAssertionError(badResp.cause).expected, "response body matching schema")

              // Concurrent resolve of the same HeldRequest fails fast with "already being resolved"
              const entered = yield* Deferred.make<void>()
              const release = yield* Deferred.make<void>()
              const firstFiber = yield* play.network.resolve(exactHeld, (req) =>
                Effect.gen(function*() {
                  yield* Deferred.succeed(entered, undefined)
                  yield* Deferred.await(release)
                  return Intercept.text(`ok:${req.body.query}`)
                })).pipe(Effect.forkChild)
              yield* Deferred.await(entered)
              const dupErr = yield* play.network.resolve(exactHeld, Intercept.abort()).pipe(Effect.flip)
              assert.include(expectAssertionError(dupErr.cause).actual ?? "", "already being resolved")
              yield* Deferred.succeed(release, undefined)
              yield* Fiber.join(firstFiber)
              assert.strictEqual(decodeCount, decBefore)
              yield* play.network.expectNone()

              // Aborted entry fails fast on subsequent resolve
              yield* play.run(fireSearch("s-4", "abort"), "fire s-4")
              const abortHeld = yield* play.network.expect(SearchReq).pipe(
                Effect.provideService(DecoderConfig, { prefix: "A" })
              )
              yield* play.network.resolve(abortHeld, Intercept.abort())
              const afterAbort = yield* play.network.resolve(abortHeld, Intercept.empty()).pipe(Effect.flip)
              assert.include(
                expectAssertionError(afterAbort.cause).actual ?? "",
                "already resolved, aborted, or closed"
              )
            })
          )
          assert.deepStrictEqual(events, [
            { kind: "fulfill", requestId: "s-3", body: "ok:X:exact" },
            { kind: "fail", requestId: "s-4" }
          ])

          // 3. Per-entry keepPending(held) marks only that entry; foreign & forged HeldRequests fail cleanly & atomically
          yield* Effect.scoped(
            Effect.gen(function*() {
              const playA = yield* Play.make({ hold: [SearchReq] })
              const playB = yield* Play.make()
              yield* playA.run(
                Effect.all([fireSearch("s-a1", "keep"), fireSearch("s-a2", "resolve")], { discard: true }),
                "fire pair on playA"
              )
              const [h1, h2] = yield* Effect.all([
                playA.network.expect(SearchReq),
                playA.network.expect(SearchReq)
              ]).pipe(Effect.provideService(DecoderConfig, { prefix: "K" }))

              // Foreign HeldRequest from playA rejected by playB without touching playA's entry
              const foreignResolve = yield* playB.network.resolve(h1, Intercept.empty()).pipe(Effect.flip)
              assert.include(expectAssertionError(foreignResolve.cause).actual ?? "", "belongs to a different Play")
              const foreignFulfill = yield* playB.network.fulfillJson(h1, { tag: "x" }).pipe(
                Effect.provideService(EncoderConfig, { suffix: "E" }),
                Effect.flip
              )
              assert.include(expectAssertionError(foreignFulfill.cause).actual ?? "", "belongs to a different Play")
              const foreignKeep = yield* playB.network.keepPending(h1).pipe(Effect.flip)
              assert.include(expectAssertionError(foreignKeep.cause).actual ?? "", "belongs to a different Play")
              assert.strictEqual(playA.network.pending.length, 2)
              assert.isFalse(playA.network.pending[0].kept)

              // Forged HeldRequest rejected cleanly and atomically
              const forged = { [Network.HeldRequestTypeId]: {} } as unknown as Network.HeldRequest
              const forgedErr = yield* playA.network.keepPending(h1, forged).pipe(Effect.flip)
              assert.include(expectAssertionError(forgedErr.cause).actual ?? "", "invalid or foreign")
              assert.isFalse(playA.network.pending[0].kept)

              // Mark only h1 kept; h2 stays unkept and is the sole visible request to expectExact
              yield* playA.network.keepPending(h1)
              assert.isTrue(playA.network.pending[0].kept)
              assert.isFalse(playA.network.pending[1].kept)

              // Resolving h2 succeeds; atomic keepPending(h1, h2) now fails because h2 is resolved
              yield* playA.network.resolve(h2, Intercept.empty())
              const atomicSettled = yield* playA.network.keepPending(SearchReq, h2).pipe(Effect.flip)
              assert.include(
                expectAssertionError(atomicSettled.cause).actual ?? "",
                "already resolved, aborted, or closed"
              )
            })
          )
        }).pipe(Page.withIsolated(), Effect.provide(mock.layer))
      }))
  })

  describe("keepPending exclusion in expectExact & expectNone (Fix #3)", () => {
    it.effect("excludes kept entries by default, supports includeKept: true, reports kept diagnostics, and allows explicit def/handle targeting", () =>
      Effect.gen(function*() {
        const mock = yield* makeMockBrowser()
        const StreamReq = Network.define("StreamReq", { url: "**/api/stream" })
        const OrderReq = Network.define("OrderReq", { method: "POST", url: "**/api/order" })
        const OtherReq = Network.define("OtherReq", { url: "**/api/other" })

        yield* Effect.gen(function*() {
          const pageId = yield* Page.id
          const sessionId = mock.sessionForTarget(pageId)
          const fire = (requestId: string, url: string, method = "GET") =>
            Effect.sync(() => {
              mock.pushEvent(
                "Fetch.requestPaused",
                {
                  requestId,
                  request: { url, method, headers: {} },
                  frameId: pageId,
                  resourceType: "Fetch"
                },
                sessionId
              )
            })

          yield* Effect.scoped(
            Effect.gen(function*() {
              const play = yield* Play.make({ hold: [StreamReq, OrderReq, OtherReq] })
              yield* play.run(fire("st-1", "https://app.test/api/stream"), "fire stream")
              const streamHeld = yield* play.network.expect(StreamReq)
              yield* play.network.keepPending(streamHeld)

              // pending still surfaces kept entries with kept: true
              assert.strictEqual(play.network.pending.length, 1)
              assert.isTrue(play.network.pending[0].kept)

              // expectNone() and expectExact([]) pass by default when only kept entries exist
              yield* play.network.expectNone()
              yield* play.network.expectExact([])

              // includeKept: true fails on both
              const noneIncErr = yield* play.network.expectNone({ includeKept: true }).pipe(Effect.flip)
              assert.include(expectAssertionError(noneIncErr.cause).actual ?? "", "StreamReq")
              const emptyIncErr = yield* play.network.expectExact([], { includeKept: true }).pipe(Effect.flip)
              assert.include(expectAssertionError(emptyIncErr.cause).actual ?? "", "StreamReq")

              // expectExact(OrderReq) waits reactively instead of waking immediately on kept StreamReq
              const waitFiber = yield* play.network.expectExact(OrderReq, { timeout: "1 second" }).pipe(
                Effect.forkChild
              )
              yield* Effect.yieldNow
              yield* play.run(fire("ord-1", "https://app.test/api/order", "POST"), "fire delayed order")
              const orderHeld = yield* Fiber.join(waitFiber)
              assert.strictEqual(orderHeld.url, "https://app.test/api/order")

              // expectNone() fails with unkept entry AND appends (kept: StreamReq ...)
              const noneDiag = yield* play.network.expectNone().pipe(Effect.flip)
              const noneActual = expectAssertionError(noneDiag.cause).actual ?? ""
              assert.include(noneActual, "OrderReq")
              assert.include(noneActual, "(kept: StreamReq")

              // expectExact([OrderReq, OtherReq]) ignores kept StreamReq and waits for OtherReq
              const multiFiber = yield* play.network.expectExact([OrderReq, OtherReq], { timeout: "1 second" }).pipe(
                Effect.forkChild
              )
              yield* Effect.yieldNow
              yield* play.run(fire("oth-1", "https://app.test/api/other"), "fire other")
              yield* Fiber.join(multiFiber)

              // expectExact(OrderReq, { includeKept: true }) fails when kept StreamReq is also present
              yield* play.network.resolve(OtherReq, Intercept.empty())
              const incMismatch = yield* play.network.expectExact(OrderReq, { includeKept: true }).pipe(Effect.flip)
              const incActual = expectAssertionError(incMismatch.cause).actual ?? ""
              assert.include(incActual, "StreamReq")
              assert.include(incActual, "OrderReq")

              // Timeout diagnostic on expectExact(OrderReq) reports "none (kept: StreamReq ...)"
              yield* play.network.resolve(orderHeld, Intercept.empty())
              const timeoutFiber = yield* play.network.expectExact(OrderReq, { timeout: "30 millis" }).pipe(
                Effect.flip,
                Effect.forkChild
              )
              yield* Effect.yieldNow
              yield* TestClock.adjust("40 millis")
              const timeoutErr = yield* Fiber.join(timeoutFiber)
              assert.include(expectAssertionError(timeoutErr.cause).actual ?? "", "none (kept: StreamReq")

              // Array expectExact failure appends (kept: ...)
              const arrFail = yield* play.network.expectExact([OrderReq], { timeout: "0 millis" }).pipe(Effect.flip)
              assert.include(expectAssertionError(arrFail.cause).actual ?? "", "none (kept: StreamReq")

              // Single-def expectExact(StreamReq, { includeKept: true }) matches the kept entry
              const matchedKept = yield* play.network.expectExact(StreamReq, { includeKept: true })
              assert.strictEqual(matchedKept.url, "https://app.test/api/stream")

              // Explicit resolve(def, ...) still targets a kept entry!
              yield* play.network.fulfillJson(StreamReq, { closed: true })
              yield* play.network.expectNone({ includeKept: true })

              // Explicit expect(def) also targets an uninspected pre-kept entry
              yield* play.network.keepPending(StreamReq)
              yield* play.run(fire("st-2", "https://app.test/api/stream"), "fire pre-kept stream")
              const preKeptHeld = yield* play.network.expect(StreamReq)
              assert.isTrue(play.network.pending[0].kept)
              yield* play.network.expectNone()
              yield* play.network.resolve(preKeptHeld, Intercept.empty())
            })
          )
        }).pipe(Page.withIsolated(), Effect.provide(mock.layer))
      }))
  })

  describe("Relative baseUrl resolution & native pushdown (Fix #4)", () => {
    it.effect("resolves relative Network.define url patterns against BrowserContext.baseUrl, preserves globs/escapes, keeps native Fetch.enable pushdown, and isolates contexts", () =>
      Effect.gen(function*() {
        const fetchEnableParams: Array<Record<string, unknown>> = []
        const mock = yield* makeMockBrowser((cmd) => {
          if (cmd.method === "Fetch.enable") {
            fetchEnableParams.push(cmd.params ?? {})
            return { result: {} }
          }
          return undefined
        })

        const RootExact = Network.define("RootExact", { method: "POST", url: "/api/orders", resourceType: "fetch" })
        const RootWild = Network.define("RootWild", { url: "/api/orders/*" })
        const RootQuery = Network.define("RootQuery", { url: "/api/items?page=*" })
        const RootBrace = Network.define("RootBrace", { url: "/api/{a,b}" })
        const RootEscaped = Network.define("RootEscaped", { url: "/api/raw\\?literal=1" })
        const RootEncoded = Network.define("RootEncoded", { url: "/api/%7Bid%7D" })
        const RootDoubleStar = Network.define("RootDoubleStar", { url: "/api/deep/**" })
        const BareRel = Network.define("BareRel", { url: "orders/list" })
        const DotRel = Network.define("DotRel", { url: "./orders/detail" })
        const ParentRel = Network.define("ParentRel", { url: "../shared/info" })
        const SentinelRel = Network.define("SentinelRel", { url: "/api/EFFGLOB/{x,y}" })
        const AbsUrl = Network.define("AbsUrl", { url: "https://other.test/api/abs" })
        const ProtoRel = Network.define("ProtoRel", { url: "//cdn.test/lib.js" })
        const GlobWild = Network.define("GlobWild", { url: "**/api/wild" })
        const GlobScheme = Network.define("GlobScheme", { url: "http*://any.test/ping" })
        const QMarkStart = Network.define("QMarkStart", { url: "?lead" })
        const BraceStart = Network.define("BraceStart", { url: "{http,https}://brace.test/ok" })

        const fireOn = (
          sessionId: string | undefined,
          frameId: string,
          requestId: string,
          url: string,
          method = "GET"
        ) =>
          Effect.sync(() => {
            mock.pushEvent(
              "Fetch.requestPaused",
              {
                requestId,
                request: { url, method, headers: {} },
                frameId,
                resourceType: "Fetch"
              },
              sessionId
            )
          })

        // 1. Subpath baseUrl WITH trailing slash: root-relative vs bare/dot/parent relative, globs, escapes, pushdown
        yield* Effect.gen(function*() {
          const pageId = yield* Page.id
          const sessionId = mock.sessionForTarget(pageId)
          yield* Effect.scoped(
            Effect.gen(function*() {
              const play = yield* Play.make({
                hold: [
                  RootExact,
                  RootWild,
                  RootQuery,
                  RootBrace,
                  RootEscaped,
                  RootEncoded,
                  RootDoubleStar,
                  BareRel,
                  DotRel,
                  ParentRel,
                  SentinelRel,
                  AbsUrl,
                  ProtoRel,
                  GlobWild,
                  GlobScheme,
                  QMarkStart,
                  BraceStart
                ],
                record: [RootExact]
              })

              const allPatterns = fetchEnableParams.flatMap(
                (p) => (p.patterns as Array<Record<string, unknown>> | undefined) ?? []
              )
              const pushedUrls = allPatterns.map((p) => p.urlPattern).filter((u): u is string => typeof u === "string")
              assert.include(pushedUrls, "https://app.test/api/orders")
              assert.include(pushedUrls, "https://app.test/api/orders/*")
              assert.include(pushedUrls, "https://app.test/api/items?page=*")
              assert.include(pushedUrls, "https://app.test/app/sub/orders/list")
              assert.include(pushedUrls, "https://app.test/app/sub/orders/detail")
              assert.include(pushedUrls, "https://app.test/app/shared/info")
              assert.include(pushedUrls, "https://other.test/api/abs")
              assert.include(pushedUrls, "//cdn.test/lib.js")
              assert.include(pushedUrls, "http*://any.test/ping")
              assert.include(pushedUrls, "?lead")
              // Brace expansion & ** do NOT push down urlPattern
              assert.isFalse(pushedUrls.some((u) => u.includes("{a,b}") || u.includes("%7Ba,b%7D")))
              assert.isFalse(pushedUrls.some((u) => u.includes("/api/deep/**")))

              yield* play.run(
                Effect.all([
                  fireOn(sessionId, pageId, "r-exact", "https://app.test/api/orders", "POST"),
                  fireOn(sessionId, pageId, "r-wild", "https://app.test/api/orders/42"),
                  fireOn(sessionId, pageId, "r-query", "https://app.test/api/items?page=3"),
                  fireOn(sessionId, pageId, "r-brace-a", "https://app.test/api/a"),
                  fireOn(sessionId, pageId, "r-brace-b", "https://app.test/api/b"),
                  fireOn(sessionId, pageId, "r-brace-c", "https://app.test/api/c"), // should NOT match
                  fireOn(sessionId, pageId, "r-esc-ok", "https://app.test/api/raw?literal=1"),
                  fireOn(sessionId, pageId, "r-esc-no", "https://app.test/api/rawXliteral=1"), // \? must be literal ?
                  fireOn(sessionId, pageId, "r-enc", "https://app.test/api/%7Bid%7D"),
                  fireOn(sessionId, pageId, "r-deep", "https://app.test/api/deep/x/y"),
                  fireOn(sessionId, pageId, "r-bare", "https://app.test/app/sub/orders/list"),
                  fireOn(sessionId, pageId, "r-dot", "https://app.test/app/sub/orders/detail"),
                  fireOn(sessionId, pageId, "r-parent", "https://app.test/app/shared/info"),
                  fireOn(sessionId, pageId, "r-sent", "https://app.test/api/EFFGLOB/y"),
                  fireOn(sessionId, pageId, "r-abs", "https://other.test/api/abs"),
                  fireOn(sessionId, pageId, "r-wild-g", "https://third.test/api/wild"),
                  fireOn(sessionId, pageId, "r-gscheme", "https://any.test/ping"),
                  fireOn(sessionId, pageId, "r-bstart", "https://brace.test/ok")
                ], { discard: true }),
                "fire relative & non-relative requests"
              )

              yield* play.network.expectExact([
                RootExact,
                RootWild,
                RootQuery,
                RootBrace,
                RootBrace,
                RootEscaped,
                RootEncoded,
                RootDoubleStar,
                BareRel,
                DotRel,
                ParentRel,
                SentinelRel,
                AbsUrl,
                GlobWild,
                GlobScheme,
                BraceStart
              ])
              // record() also resolved RootExact against baseUrl
              const recExact = yield* play.network.expectRecorded(RootExact)
              assert.strictEqual(recExact.url, "https://app.test/api/orders")

              yield* play.network.keepPending(
                RootExact,
                RootWild,
                RootQuery,
                RootBrace,
                RootEscaped,
                RootEncoded,
                RootDoubleStar,
                BareRel,
                DotRel,
                ParentRel,
                SentinelRel,
                AbsUrl,
                GlobWild,
                GlobScheme,
                BraceStart
              )
            })
          )
        }).pipe(Page.withIsolated({ baseUrl: "https://app.test/app/sub/" }), Effect.provide(mock.layer))

        // 2. Reusing the SAME RequestDef in a context with subpath baseUrl WITHOUT trailing slash resolves against parent dir (no mutation of def.matcher!)
        fetchEnableParams.length = 0
        yield* Effect.gen(function*() {
          const pageId = yield* Page.id
          const sessionId = mock.sessionForTarget(pageId)
          yield* Effect.scoped(
            Effect.gen(function*() {
              const play = yield* Play.make({ hold: [RootExact, BareRel] })
              const pushedUrls = fetchEnableParams
                .flatMap((p) => (p.patterns as Array<Record<string, unknown>> | undefined) ?? [])
                .map((p) => p.urlPattern)
              assert.include(pushedUrls, "https://staging.test/api/orders")
              assert.include(pushedUrls, "https://staging.test/orders/list")
              yield* play.run(
                fireOn(sessionId, pageId, "st-exact", "https://staging.test/api/orders", "POST"),
                "fire staging"
              )
              yield* play.network.expectExact(RootExact)
              yield* play.network.fulfillJson(RootExact, { ok: true })
            })
          )
        }).pipe(Page.withIsolated({ baseUrl: "https://staging.test/v1" }), Effect.provide(mock.layer))

        // 3. Context WITHOUT baseUrl keeps raw relative pattern unchanged
        fetchEnableParams.length = 0
        yield* Effect.gen(function*() {
          yield* Effect.scoped(
            Effect.gen(function*() {
              yield* Play.make({ hold: [RootExact] })
              const pushedUrls = fetchEnableParams
                .flatMap((p) => (p.patterns as Array<Record<string, unknown>> | undefined) ?? [])
                .map((p) => p.urlPattern)
              assert.include(pushedUrls, "/api/orders")
            })
          )
        }).pipe(Page.withIsolated(), Effect.provide(mock.layer))
      }))
  })

  describe("Page-scoped network hold operations & cross-page HeldRequest (Fix #6)", () => {
    it.effect("scopes pending, expect, expectExact, resolve(def), fulfillJson(def), expectNone, and keepPending(def)/preKeptCounts per page while supporting cross-page HeldRequest and global end-checks", () =>
      Effect.gen(function*() {
        const fulfilledIds: Array<string> = []
        const failedIds: Array<string> = []
        const mock = yield* makeMockBrowser((cmd) => {
          if (cmd.method === "Fetch.fulfillRequest") {
            fulfilledIds.push(String(cmd.params?.requestId ?? ""))
            return { result: {} }
          }
          if (cmd.method === "Fetch.failRequest") {
            failedIds.push(String(cmd.params?.requestId ?? ""))
            return { result: {} }
          }
          return undefined
        })

        const JobReq = Network.define("JobReq", { url: "**/api/jobs*" })

        const fireOn = (sessionId: string | undefined, frameId: string, requestId: string, url: string) =>
          Effect.sync(() => {
            mock.pushEvent(
              "Fetch.requestPaused",
              {
                requestId,
                request: { url, method: "GET", headers: {} },
                frameId,
                resourceType: "Fetch"
              },
              sessionId
            )
          })

        // 1. withTabs / inTab: isolated pending, expectNone, expectExact, expect/resolve timeout, keepPending validation, preKeptCounts, and cross-page HeldRequest
        yield* Effect.gen(function*() {
          const mainPageId = yield* Page.id
          const mainSession = mock.sessionForTarget(mainPageId)

          yield* Effect.scoped(
            Effect.gen(function*() {
              const play = yield* Play.make({ hold: [JobReq] })
              yield* play.run(
                fireOn(mainSession, mainPageId, "main-1", "https://app.test/api/jobs?p=main"),
                "fire main"
              )
              const mainHeld = yield* play.network.expectExact(JobReq)

              // Child cursor sharing the same page (withTimeout) sees main page's pending requests
              yield* play.withTimeout("1 second", (timed) =>
                Effect.sync(() => {
                  assert.strictEqual(timed.network.pending.length, 1)
                }))

              yield* play.withTabs((tabs) =>
                tabs.inTab("worker", (tab) =>
                  Effect.gen(function*() {
                    const tabPageId = yield* Page.id
                    const tabSession = mock.sessionForTarget(tabPageId)

                    // Before holding on tab: pending is empty, expectNone passes, keepPending(JobReq) fails
                    assert.strictEqual(tab.network.pending.length, 0)
                    yield* tab.network.expectNone()

                    const unheldOnTab = yield* tab.network.keepPending(JobReq).pipe(Effect.flip)
                    assert.include(
                      expectAssertionError(unheldOnTab.cause).actual ?? "",
                      "not held on the current page"
                    )

                    // expect(JobReq) and resolve(JobReq) on tab do NOT steal main's request
                    const tabExpFiber = yield* tab.network.expect(JobReq, { timeout: "25 millis" }).pipe(
                      Effect.flip,
                      Effect.forkChild
                    )
                    yield* Effect.yieldNow
                    yield* TestClock.adjust("30 millis")
                    const tabExpErr = yield* Fiber.join(tabExpFiber)
                    assert.isTrue(Play.isPlayError(tabExpErr))
                    // PlayError.pendingRequests still reports global pending requests across all pages!
                    assert.strictEqual(tabExpErr.pendingRequests.length, 1)

                    const tabResFiber = yield* tab.network.fulfillJson(JobReq, { x: 1 }, { timeout: "25 millis" }).pipe(
                      Effect.flip,
                      Effect.forkChild
                    )
                    yield* Effect.yieldNow
                    yield* TestClock.adjust("30 millis")
                    assert.isTrue(Play.isPlayError(yield* Fiber.join(tabResFiber)))
                    assert.strictEqual(play.network.pending.length, 1)

                    // Page-scoped preKeptCounts: pre-keeping JobReq on tab does NOT keep a new JobReq on main!
                    yield* tab.network.hold(JobReq)
                    yield* tab.network.keepPending(JobReq)
                    yield* play.run(
                      fireOn(mainSession, mainPageId, "main-2", "https://app.test/api/jobs?p=main2"),
                      "fire main-2"
                    )
                    const mainHeld2 = yield* play.network.expect(JobReq)
                    assert.isFalse(play.network.pending[1].kept)

                    // Subsequent JobReq on tab consumes tab's pre-kept slot
                    yield* tab.run(
                      fireOn(tabSession, tabPageId, "tab-1", "https://app.test/api/jobs?p=tab1"),
                      "fire tab-1"
                    )
                    yield* tab.network.expect(JobReq)
                    assert.strictEqual(tab.network.pending.length, 1)
                    assert.isTrue(tab.network.pending[0].kept)
                    yield* tab.network.expectNone()

                    // Explicit cross-page HeldRequest handle works across cursors of the same Play!
                    yield* tab.network.fulfillJson(mainHeld, { crossPage: true })
                    yield* tab.network.keepPending(mainHeld2)
                    assert.strictEqual(play.network.pending.length, 1)
                    assert.isTrue(play.network.pending[0].kept)
                  }))
              )

              // Child-page HeldRequest aborted on inPopup exit fails fast when resolved later from parent cursor
              const ctxId = yield* BrowserContext.id
              const escapedPopupHeld = yield* play.inPopup(
                Effect.sync(() => {
                  mock.pushEvent("Target.targetCreated", {
                    targetInfo: {
                      targetId: "popup-escaped-held",
                      type: "page",
                      title: "Popup Escaped",
                      url: "https://app.test/popup-escaped",
                      attached: false,
                      openerId: mainPageId,
                      browserContextId: ctxId
                    }
                  })
                }),
                (popup) =>
                  Effect.gen(function*() {
                    yield* popup.network.hold(JobReq)
                    const pId = yield* Page.id
                    yield* popup.run(
                      fireOn(mock.sessionForTarget(pId), pId, "pop-escaped-1", "https://app.test/api/jobs?p=pop"),
                      "fire popup escaped"
                    )
                    const held = yield* popup.network.expectExact(JobReq)
                    yield* popup.network.keepPending(held)
                    return held
                  })
              )
              const escapedErr = yield* play.network.fulfillJson(
                escapedPopupHeld,
                { late: true }
              ).pipe(Effect.flip)
              assert.include(
                expectAssertionError(escapedErr.cause).actual ?? "",
                "already resolved, aborted, or closed"
              )

              // Direct route-handler interruption mid-callback (closing the page scope directly runs
              // interceptManager.close -> stopListener, completing entry.released without completing entry.decision)
              const pageScope = yield* Scope.make()
              const closingPage = Context.get(
                yield* Layer.build(Page.layer).pipe(Scope.provide(pageScope)),
                Page.Page
              )
              const midInterruptErr = yield* Effect.scoped(
                Effect.gen(function*() {
                  const isolatedPlay = yield* Play.make({ hold: [JobReq] })
                  const pId = yield* Page.id
                  yield* isolatedPlay.run(
                    fireOn(mock.sessionForTarget(pId), pId, "page-mid-1", "https://app.test/api/jobs?p=mid"),
                    "fire page mid"
                  )
                  const held = yield* isolatedPlay.network.expectExact(JobReq)
                  const entered = yield* Deferred.make<void>()
                  const release = yield* Deferred.make<void>()
                  const resolveFiber = yield* isolatedPlay.network.resolve(held, () =>
                    Effect.gen(function*() {
                      yield* Deferred.succeed(entered, undefined)
                      yield* Deferred.await(release)
                      return Intercept.empty()
                    })).pipe(Effect.flip, Effect.forkChild)
                  yield* Deferred.await(entered)
                  yield* Scope.close(pageScope, Exit.void)
                  yield* Deferred.succeed(release, undefined)
                  return yield* Fiber.join(resolveFiber)
                })
              ).pipe(Effect.provideService(Page.Page, closingPage))
              assert.isTrue(Play.isPlayError(midInterruptErr))
              assert.include(
                expectAssertionError(midInterruptErr.cause).actual ?? "",
                "closed or aborted before resolution"
              )
            })
          )
        }).pipe(Page.withNew, BrowserContext.withNew(), Effect.provide(mock.layer))

        assert.deepStrictEqual(fulfilledIds, ["main-1"])
        assert.isTrue(failedIds.includes("tab-1"))
        assert.isTrue(failedIds.includes("main-2"))
        assert.isTrue(failedIds.includes("pop-escaped-1"))

        // 2. asPersona: Alice & Bob queues are isolated per page, and unkept request on Alice still fails checkEndOfPlay!
        failedIds.length = 0
        const personaExit = yield* Effect.gen(function*() {
          const sessions = yield* Browser.makeSessions({ alice: {}, bob: {} })
          return yield* Effect.exit(
            Effect.scoped(
              Effect.gen(function*() {
                const play = yield* Play.make()
                yield* play.asPersona(sessions, "alice", (alice) =>
                  Effect.gen(function*() {
                    yield* alice.network.hold(JobReq)
                    const aId = yield* Page.id
                    yield* alice.run(
                      fireOn(mock.sessionForTarget(aId), aId, "alice-job", "https://app.test/api/jobs?u=alice"),
                      "fire alice job"
                    )
                    yield* alice.network.expectExact(JobReq)
                  }))
                yield* play.asPersona(sessions, "bob", (bob) =>
                  Effect.gen(function*() {
                    assert.strictEqual(bob.network.pending.length, 0)
                    yield* bob.network.expectNone()
                  }))
                assert.strictEqual(play.network.pending.length, 0)
                yield* play.network.expectNone()
              })
            )
          ).pipe(Page.withIsolated())
        }).pipe(Effect.scoped, Effect.provide(mock.layer))
        assert.isTrue(Exit.isFailure(personaExit))
        if (Exit.isFailure(personaExit)) {
          const squashed = Cause.squash(personaExit.cause)
          assert.isTrue(Play.isPlayError(squashed))
          if (Play.isPlayError(squashed)) {
            assert.strictEqual(squashed.stepLabel, "play end-check (network)")
            assert.include(squashed.message, "1 unresolved: JobReq")
          }
        }
        assert.deepStrictEqual(failedIds, ["alice-job"])
      }))

    it.effect("rejects Promise-returning network and dialog check callbacks at runtime", () =>
      Effect.gen(function*() {
        const mock = yield* makeMockBrowser((cmd) => {
          if (cmd.method === "Page.handleJavaScriptDialog") return { result: {} }
          return undefined
        })
        const Ping = Network.define("Ping", { url: "/api/ping" })

        yield* Effect.gen(function*() {
          const pageId = yield* Page.id
          const sessionId = mock.sessionForTarget(pageId)
          const fireReq = (requestId: string) =>
            Effect.sync(() => {
              mock.pushEvent(
                "Fetch.requestPaused",
                {
                  requestId,
                  request: { url: "https://app.test/api/ping", method: "GET", headers: {} },
                  frameId: pageId,
                  resourceType: "Fetch"
                },
                sessionId
              )
            })
          const fireDialog = Effect.sync(() => {
            mock.pushEvent(
              "Page.javascriptDialogOpening",
              { url: "https://app.test", message: "Confirm?", type: "confirm", defaultPrompt: "" },
              sessionId
            )
          }).pipe(Effect.andThen(Effect.yieldNow), Effect.andThen(Effect.yieldNow))

          // Standalone Dialogs.during rejects async check
          const duringErr = yield* fireDialog.pipe(
            Dialogs.during({
              action: Dialogs.dismiss,
              check: (async () => {
                throw new Error("should not go unhandled")
              }) as any
            }),
            Effect.flip
          )
          const duringAssertion = expectAssertionError(duringErr)
          assert.include(duringAssertion.actual ?? "", "must not return a Promise")

          yield* Effect.scoped(
            Effect.gen(function*() {
              const play = yield* Play.make({ hold: [Ping] })
              yield* play.run(fireReq("p-1"), "fire p-1")
              const netErr1 = yield* play.network.expect(
                Ping,
                (async () => {
                  throw new Error("rejected async network check")
                }) as any
              ).pipe(Effect.flip)
              assert.include(netErr1.message, "Network check callback must not return a Promise")

              // Effect succeeding with a rejected Promise is also rejected
              const netErr2 = yield* play.network.expect(
                Ping,
                (() => Effect.sync((): unknown => Promise.reject(new Error("yielded rejected promise")))) as any
              ).pipe(Effect.flip)
              assert.include(netErr2.message, "Network check callback must not return a Promise")

              yield* play.network.resolve(Ping, Intercept.empty())

              // play.dialogs.expect rejects async check
              yield* play.dialogs.expect({
                action: Dialogs.dismiss,
                check: (async () => {
                  throw new Error("rejected async dialog check")
                }) as any
              })
              const dlgErr = yield* play.run(fireDialog, "trigger dialog").pipe(Effect.flip)
              assert.include(dlgErr.message, "Dialog check callback must not return a Promise")

              // play.dialogs.expect also rejects Effect yielding a rejected Promise
              yield* play.dialogs.expect({
                action: Dialogs.dismiss,
                check: (() => Effect.sync((): unknown => Promise.reject(new Error("yielded dialog promise")))) as any
              })
              const dlgErr2 = yield* play.run(fireDialog, "trigger dialog 2").pipe(Effect.flip)
              assert.include(dlgErr2.message, "Dialog check callback must not return a Promise")
            })
          )
        }).pipe(Page.withIsolated({ baseUrl: "https://app.test" }), Effect.provide(mock.layer))
      }))

    it.effect("awaits concurrent hold/record registration and guards single-def expectExact inspecting state", () =>
      Effect.gen(function*() {
        const Items = Network.define("Items", { method: "GET", url: "/api/items" })
        const fetchEnableSeen = yield* Deferred.make<void>()
        const slowCheckStarted = yield* Deferred.make<void>()
        const releaseSlowCheck = yield* Deferred.make<void>()
        let fetchEnableCount = 0
        let heldFetchEnable: HeldCdpReply | undefined = undefined

        const mock = yield* makeControllableCdpBrowser((cmd, { hold }) => {
          if (cmd.method === "Fetch.enable") {
            fetchEnableCount += 1
            if (fetchEnableCount === 1 || fetchEnableCount === 2) {
              heldFetchEnable = hold()
              Deferred.doneUnsafe(fetchEnableSeen, Effect.void)
              return true
            }
          }
          return false
        })

        yield* Effect.gen(function*() {
          const play = yield* Play.make()
          // Concurrent hold calls for the same def overlap while Fetch.enable is in flight:
          // only one Fetch.enable is sent and neither caller resolves until registration completes.
          const holdA = yield* play.network.hold(Items).pipe(Effect.forkChild)
          const holdB = yield* play.network.hold(Items).pipe(Effect.forkChild)
          yield* Deferred.await(fetchEnableSeen)
          yield* Effect.yieldNow
          assert.strictEqual(fetchEnableCount, 1)
          assert.isUndefined(holdA.pollUnsafe())
          assert.isUndefined(holdB.pollUnsafe())
          heldFetchEnable!.respond({})
          yield* Fiber.join(holdA)
          yield* Fiber.join(holdB)
          assert.strictEqual(fetchEnableCount, 1)

          // Interrupting the leading hold fiber lets a concurrent follower retry and complete cleanly.
          const Items2 = Network.define("Items2", { method: "GET", url: "/api/items-2" })
          const leader = yield* play.network.hold(Items2).pipe(Effect.forkChild)
          const follower = yield* play.network.hold(Items2).pipe(Effect.forkChild)
          yield* Effect.yieldNow
          yield* Effect.yieldNow
          assert.strictEqual(fetchEnableCount, 2)
          assert.isUndefined(follower.pollUnsafe())
          const interruptFiber = yield* Fiber.interrupt(leader).pipe(Effect.forkChild)
          yield* Effect.yieldNow
          heldFetchEnable!.respond({})
          yield* Fiber.join(interruptFiber)
          yield* Fiber.join(follower)
          assert.isAtLeast(fetchEnableCount, 3)

          const pageId = yield* Page.id
          const sessionId = mock.sessionForTarget(pageId)
          mock.pushEvent(
            "Fetch.requestPaused",
            { requestId: "req-inspect-1", request: { url: "https://app.test/api/items", method: "GET", headers: {} } },
            sessionId
          )
          yield* Effect.yieldNow

          // Start a slow expect() that holds entry.inspecting = true
          const firstFiber = yield* play.network.expect(
            Items,
            () => Deferred.succeed(slowCheckStarted, undefined).pipe(Effect.andThen(Deferred.await(releaseSlowCheck)))
          ).pipe(Effect.forkChild)
          yield* Deferred.await(slowCheckStarted)

          // Concurrent expectExact with 0ms timeout must NOT clobber entry.inspecting while firstFiber runs
          const exactErr = yield* play.network.expectExact(Items, { timeout: "0 millis" }).pipe(Effect.flip)
          assert.include(exactErr.message, "already being inspected")

          yield* Deferred.succeed(releaseSlowCheck, undefined)
          const req = yield* Fiber.join(firstFiber)
          yield* play.network.fulfillJson(req, { ok: true })
        }).pipe(Page.withIsolated({ baseUrl: "https://app.test" }), Effect.provide(mock.layer))
      }))
  })
})
