import { type BrowserError, type Dialog, Frame, Intercept, Locator, Page } from "ibsen"
import { Dialogs, type Expect, Network, Play } from "ibsen/testing"
import { Context, Effect, type Option, Schema, SchemaTransformation, type Scope } from "effect"
import { describe, expect, it } from "tstyche"

class ApiToken extends Context.Service<ApiToken, string>()("typetest/NetworkDialogsApiToken") {}
class DecoderDep extends Context.Service<DecoderDep, string>()("typetest/NetworkDialogsDecoderDep") {}
class EncoderDep extends Context.Service<EncoderDep, string>()("typetest/NetworkDialogsEncoderDep") {}
class DialogDep extends Context.Service<DialogDep, string>()("typetest/NetworkDialogsDialogDep") {}
class CheckDep extends Context.Service<CheckDep, boolean>()("typetest/NetworkDialogsCheckDep") {}

const OrderBody = Schema.Struct({
  coupon: Schema.String,
  quantity: Schema.Int
})

const OrderResponse = Schema.Struct({
  orderId: Schema.String,
  status: Schema.Literals(["created", "queued"])
})

const ContextualDecodeString = Schema.String.pipe(
  Schema.decodeTo(
    Schema.String,
    SchemaTransformation.transformEffect({
      decode: (s) => Effect.map(DecoderDep, (p) => `${p}:${s}`),
      encode: (s) => Effect.succeed(s)
    })
  )
)

const ContextualEncodeString = Schema.String.pipe(
  Schema.decodeTo(
    Schema.String,
    SchemaTransformation.transformEffect({
      decode: (s) => Effect.succeed(s),
      encode: (s) => Effect.map(EncoderDep, (p) => `${s}:${p}`)
    })
  )
)

const ContextualBody = Schema.Struct({
  code: ContextualDecodeString
})

const ContextualResponse = Schema.Struct({
  tag: ContextualEncodeString
})

describe("ibsen/testing Network & Dialogs ergonomic types", () => {
  it("types Network.define with response schema and RequestDef utility types", () => {
    const RawReq = Network.define("RawReq", { url: "**/api/raw" })
    const TypedOrder = Network.define("TypedOrder", {
      method: "POST",
      url: "**/api/orders",
      body: OrderBody,
      response: OrderResponse
    })
    const ResponseOnly = Network.define("ResponseOnly", {
      url: /\/api\/status/,
      response: OrderResponse
    })
    const CtxBoth = Network.define("CtxBoth", {
      method: "POST",
      url: "**/api/ctx",
      body: ContextualBody,
      response: ContextualResponse
    })

    expect(RawReq).type.toBe<Network.RequestDef<Option.Option<string>, never, unknown, never>>()
    expect(TypedOrder).type.toBe<
      Network.RequestDef<typeof OrderBody.Type, never, typeof OrderResponse.Type, never>
    >()
    expect(ResponseOnly).type.toBe<
      Network.RequestDef<Option.Option<string>, never, typeof OrderResponse.Type, never>
    >()
    expect(CtxBoth).type.toBe<
      Network.RequestDef<typeof ContextualBody.Type, DecoderDep, typeof ContextualResponse.Type, EncoderDep>
    >()

    expect<Network.RequestDef.Response<typeof TypedOrder>>().type.toBe<{
      readonly orderId: string
      readonly status: "created" | "queued"
    }>()
    expect<Network.RequestDef.Response<typeof RawReq>>().type.toBe<unknown>()
    expect<Network.RequestDef.ResponseContext<typeof CtxBoth>>().type.toBe<EncoderDep>()

    // Covariance of Response & REnc ensures RequestDef with response schema (including REnc !== never)
    // works in Play.make({ hold, record }) & play.network.hold without propagating DecoderDep or EncoderDep
    expect(Play.make({ url: "/checkout", hold: [TypedOrder, ResponseOnly, CtxBoth] })).type.toBe<
      Effect.Effect<Play.Play, Play.PlayError, Page.Page | Scope.Scope>
    >()
    expect(Play.make({ hold: [CtxBoth], record: [TypedOrder] })).type.toBe<
      Effect.Effect<Play.Play, Play.PlayError, Page.Page | Scope.Scope>
    >()
    expect(Play.make({ html: "<p/>", hold: [CtxBoth] })).type.toBe<
      Effect.Effect<Play.Play, Play.PlayError, Page.Page | Scope.Scope>
    >()

    const checkHold = (play: Play.Play) => {
      expect(play.network.hold(TypedOrder, CtxBoth)).type.toBe<Effect.Effect<void, Play.PlayError>>()
      expect(play.network.keepPending(TypedOrder, CtxBoth)).type.toBe<Effect.Effect<void, Play.PlayError>>()
      expect(play.network.keepPending).type.not.toBeCallableWith()
    }
    void checkHold

    // Removed 3-arg and bare-matcher forms rejected
    expect(Network.define).type.not.toBeCallableWith("Bad", "**/api/bad")
    expect(Network.define).type.not.toBeCallableWith("Bad", "**/api/bad", { method: "GET" })
  })

  it("types options-object play.network.expect and play.network.expectExact", () => {
    const CtxReq = Network.define("CtxReq", {
      method: "POST",
      url: "**/api/ctx",
      body: ContextualBody
    })
    const RawReq = Network.define("RawReq", { url: "**/api/raw" })

    const check = (play: Play.Play) => {
      expect(
        play.network.expect(CtxReq, {
          check: (req) => {
            expect(req.body).type.toBe<{ readonly code: string }>()
            return Effect.flatMap(CheckDep, (ok) => ok ? Effect.void : Effect.fail("expect-err" as const))
          },
          timeout: "1 second"
        })
      ).type.toBe<
        Effect.Effect<Network.MatchedRequest<{ readonly code: string }>, Play.PlayError, DecoderDep | CheckDep>
      >()

      expect(play.network.expect(RawReq, { timeout: "500 millis" })).type.toBe<
        Effect.Effect<Network.MatchedRequest<Option.Option<string>>, Play.PlayError>
      >()

      expect(
        play.network.expectExact(CtxReq, {
          check: (req) => {
            expect(req.body).type.toBe<{ readonly code: string }>()
            return Effect.flatMap(CheckDep, (ok) => ok ? Effect.void : Effect.fail("exact-err" as const))
          },
          timeout: "1 second"
        })
      ).type.toBe<
        Effect.Effect<Network.MatchedRequest<{ readonly code: string }>, Play.PlayError, DecoderDep | CheckDep>
      >()

      // Callbacks reading Page.Page | Frame.Frame eliminate Page | Frame from R
      expect(
        play.network.expectExact(RawReq, () =>
          Effect.gen(function*() {
            yield* Page.title
            yield* Locator.count(Locator.css(".item"))
          }))
      ).type.toBe<Effect.Effect<Network.MatchedRequest<Option.Option<string>>, Play.PlayError>>()

      expect(
        play.network.mock(
          Intercept.route(
            "**/page-info",
            Effect.fnUntraced(function*() {
              const pid = yield* Page.id
              const fid = yield* Frame.id
              return Intercept.jsonUnsafe({ pid, fid })
            })
          )
        )
      ).type.toBe<Effect.Effect<void, Play.PlayError>>()

      expect(play.network.expectExact([RawReq, CtxReq], { timeout: "1 second" })).type.toBe<
        Effect.Effect<void, Play.PlayError>
      >()

      // Rejects passing check callback for array form and removed 3-arg (def, check, options) forms
      expect(play.network.expectExact).type.not.toBeCallableWith([RawReq], { check: () => {} })
      expect(play.network.expect).type.not.toBeCallableWith(RawReq, () => {}, { timeout: "1 second" })
      expect(play.network.expectExact).type.not.toBeCallableWith(RawReq, () => {}, { timeout: "1 second" })
    }
    void check
  })

  it("types dynamic play.network.fulfillJson, response schema checking, and RDef omission", () => {
    const RawReq = Network.define("RawReq", { url: "**/api/raw" })
    const TypedOrder = Network.define("TypedOrder", {
      method: "POST",
      url: "**/api/orders",
      body: OrderBody,
      response: OrderResponse
    })
    const CtxWithResp = Network.define("CtxWithResp", {
      method: "POST",
      url: "**/api/ctx-resp",
      body: ContextualBody,
      response: OrderResponse
    })
    const CtxEncoder = Network.define("CtxEncoder", {
      method: "POST",
      url: "**/api/ctx-enc",
      body: ContextualBody,
      response: ContextualResponse
    })

    const check = (play: Play.Play) => {
      // Static fulfillJson type-checks against response schema and drops RDef
      expect(play.network.fulfillJson(TypedOrder, { orderId: "1", status: "created" })).type.toBe<
        Effect.Effect<void, Play.PlayError>
      >()
      expect(play.network.fulfillJson(CtxWithResp, { orderId: "1", status: "queued" })).type.toBe<
        Effect.Effect<void, Play.PlayError>
      >()
      // Static fulfillJson with EncodingServices propagates REnc while dropping RDef
      expect(play.network.fulfillJson(CtxEncoder, { tag: "ok" })).type.toBe<
        Effect.Effect<void, Play.PlayError, EncoderDep>
      >()

      // Dynamic sync callback infers req.body, type-checks response, propagates RDef | REnc
      expect(
        play.network.fulfillJson(CtxWithResp, (req) => {
          expect(req.body.code).type.toBe<string>()
          return { orderId: req.body.code, status: "created" }
        })
      ).type.toBe<Effect.Effect<void, Play.PlayError, DecoderDep>>()

      // Dynamic effectful callback propagates RDef | REnc | RData
      expect(
        play.network.fulfillJson(CtxEncoder, (req) => {
          expect(req.body.code).type.toBe<string>()
          return Effect.flatMap(ApiToken, (tok) =>
            tok.length > 0
              ? Effect.succeed({ tag: `${tok}:${req.body.code}` })
              : Effect.fail("empty-token" as const))
        })
      ).type.toBe<Effect.Effect<void, Play.PlayError, DecoderDep | EncoderDep | ApiToken>>()

      // Dynamic callback on untyped def (Response = unknown) propagates RData
      expect(
        play.network.fulfillJson(RawReq, (req) => {
          expect(req.body).type.toBe<Option.Option<string>>()
          return Effect.map(ApiToken, (t) => ({ t, url: req.url }))
        })
      ).type.toBe<Effect.Effect<void, Play.PlayError, ApiToken>>()

      // Union callback (sync | Effect) propagates RData on both untyped and typed response defs
      const flag = true as boolean
      expect(
        play.network.fulfillJson(RawReq, () => flag ? { ok: true } : Effect.map(ApiToken, (t) => ({ ok: t })))
      ).type.toBe<Effect.Effect<void, Play.PlayError, ApiToken>>()
      expect(
        play.network.fulfillJson(CtxWithResp, (req) =>
          flag
            ? { orderId: req.body.code, status: "created" }
            : Effect.map(ApiToken, (t) => ({ orderId: t, status: "queued" })))
      ).type.toBe<Effect.Effect<void, Play.PlayError, DecoderDep | ApiToken>>()

      // Failing Effect callback & unconditionally throwing callback
      expect(
        play.network.fulfillJson(TypedOrder, () => Effect.fail("boom" as const))
      ).type.toBe<Effect.Effect<void, Play.PlayError>>()
      expect(
        play.network.fulfillJson(CtxWithResp, () => {
          throw new Error("sync boom")
        })
      ).type.toBe<Effect.Effect<void, Play.PlayError, DecoderDep>>()

      // Rejections on response schema mismatch, excess properties, & bare Effect as static data
      expect(play.network.fulfillJson).type.not.toBeCallableWith(TypedOrder, { orderId: "1", status: "bad" })
      expect(play.network.fulfillJson).type.not.toBeCallableWith(TypedOrder, { orderId: 123, status: "created" })
      expect(play.network.fulfillJson).type.not.toBeCallableWith(TypedOrder, {
        orderId: "1",
        status: "created",
        extra: 1
      })
      expect(play.network.fulfillJson).type.not.toBeCallableWith(TypedOrder, () => ({ orderId: "1", status: "bad" }))
      expect(play.network.fulfillJson).type.not.toBeCallableWith(
        TypedOrder,
        () => Effect.succeed({ orderId: "1", status: "bad" })
      )
      expect(play.network.fulfillJson).type.not.toBeCallableWith(RawReq, Effect.succeed({ a: 1 }))
    }
    void check
  })

  it("types play.network.record, play.network.expectRecorded, and play.network.recorded", () => {
    const RawReq = Network.define("RawReq", { url: "**/api/raw" })
    const CtxReq = Network.define("CtxReq", {
      method: "POST",
      url: "**/api/ctx",
      body: ContextualBody
    })

    const check = (play: Play.Play) => {
      expect(play.network.record(RawReq, CtxReq)).type.toBe<Effect.Effect<void, Play.PlayError>>()
      expect(play.network.record).type.not.toBeCallableWith()

      expect(
        play.network.expectRecorded(CtxReq, {
          check: (req) => {
            expect(req.body.code).type.toBe<string>()
            return Effect.flatMap(CheckDep, (ok) => ok ? Effect.void : Effect.fail("rec-err" as const))
          },
          timeout: "1 second"
        })
      ).type.toBe<
        Effect.Effect<Network.MatchedRequest<{ readonly code: string }>, Play.PlayError, DecoderDep | CheckDep>
      >()

      expect(play.network.expectRecorded(RawReq)).type.toBe<
        Effect.Effect<Network.MatchedRequest<Option.Option<string>>, Play.PlayError>
      >()
      expect(play.network.expectRecorded).type.not.toBeCallableWith(RawReq, () => {}, { timeout: "1 second" })

      expect(play.network.recorded(CtxReq)).type.toBe<
        Effect.Effect<
          ReadonlyArray<Network.MatchedRequest<{ readonly code: string }>>,
          Play.PlayError,
          DecoderDep
        >
      >()
    }
    void check
  })

  it("types play.dialogs.expect, standalone & play Dialogs.during, and play.dialogs.expectAllConsumed", () => {
    // Dual standalone Dialogs.during (data-last pipeable & data-first: 1-arg action & options object)
    const trigger: Effect.Effect<number, "trig-err", ApiToken> = Effect.succeed(1)

    expect(
      trigger.pipe(
        Dialogs.during({
          match: { type: "prompt" },
          action: (d) => Effect.map(DialogDep, () => Dialogs.accept(d.defaultValue)),
          check: () => Effect.asVoid(CheckDep)
        })
      )
    ).type.toBe<
      Effect.Effect<
        number,
        "trig-err" | BrowserError.BrowserError | Expect.AssertionError,
        Page.Page | ApiToken | DialogDep | CheckDep
      >
    >()

    expect(
      trigger.pipe(Dialogs.during(Dialogs.accept()))
    ).type.toBe<
      Effect.Effect<
        number,
        "trig-err" | BrowserError.BrowserError | Expect.AssertionError,
        Page.Page | ApiToken
      >
    >()

    expect(
      Dialogs.during(trigger, {
        match: { type: "confirm" },
        action: Dialogs.accept()
      })
    ).type.toBe<
      Effect.Effect<
        number,
        "trig-err" | BrowserError.BrowserError | Expect.AssertionError,
        Page.Page | ApiToken
      >
    >()

    expect(Dialogs.during).type.not.toBeCallableWith({ match: { type: "modal" }, action: Dialogs.dismiss })
    expect(Dialogs.during).type.not.toBeCallableWith({ type: "confirm" }, Dialogs.dismiss)
    expect(Dialogs.during).type.not.toBeCallableWith(trigger, { match: { type: "modal" }, action: Dialogs.dismiss })
    expect(Dialogs.during).type.not.toBeCallableWith(trigger, { type: "confirm" }, Dialogs.dismiss)

    const checkPlay = (play: Play.Play) => {
      expect(
        play.dialogs.expect({
          match: { type: "prompt", message: /name/i },
          action: Effect.fnUntraced(function*(d) {
            expect(d).type.toBe<Dialog.Dialog>()
            yield* Page.id
            yield* Frame.id
            const ans = yield* DialogDep
            return Dialogs.accept(ans)
          }),
          check: (d) => {
            expect(d).type.toBe<Dialog.Dialog>()
            return Effect.gen(function*() {
              yield* Page.title
              yield* CheckDep
            })
          }
        })
      ).type.toBe<Effect.Effect<void, Play.PlayError, DialogDep | CheckDep>>()

      expect(play.dialogs.expect({ action: Dialogs.dismiss })).type.toBe<Effect.Effect<void, Play.PlayError>>()
      expect(play.dialogs.expect(Dialogs.accept())).type.toBe<Effect.Effect<void, Play.PlayError>>()

      expect(
        play.dialogs.during(trigger, {
          match: { type: "prompt" },
          action: Effect.fnUntraced(function*(d) {
            yield* Page.id
            yield* Frame.id
            yield* DialogDep
            return Dialogs.accept(d.defaultValue)
          }),
          check: () => Effect.all([Locator.count(Locator.css(".x")), CheckDep], { discard: true })
        })
      ).type.toBe<Effect.Effect<number, Play.PlayError, ApiToken | DialogDep | CheckDep>>()

      expect(play.dialogs.expectAllConsumed()).type.toBe<Effect.Effect<void, Play.PlayError>>()

      expect(play.dialogs.expect).type.not.toBeCallableWith({ match: { type: "modal" }, action: Dialogs.dismiss })
      expect(play.dialogs.expect).type.not.toBeCallableWith({ match: { type: "confirm" } })
      expect(play.dialogs.expect).type.not.toBeCallableWith({ type: "confirm" }, Dialogs.dismiss)
    }
    void checkPlay
  })
})
