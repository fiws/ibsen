import {
  type Browser,
  type BrowserClock,
  BrowserContext,
  type BrowserError,
  type BrowserPool,
  type Dialog,
  type Frame,
  Intercept,
  Locator,
  Page
} from "ibsen"
import { Dialogs, Expect, Network, Play } from "ibsen/testing"
import { Context, DateTime, Effect, type Option, Schema, SchemaTransformation, type Scope } from "effect"
import { describe, expect, it } from "tstyche"

class ApiToken extends Context.Service<ApiToken, string>()("typetest/ApiToken") {}
class OtherService extends Context.Service<OtherService, number>()("typetest/OtherService") {}
class DecoderDep extends Context.Service<DecoderDep, string>()("typetest/DecoderDep") {}
class DialogDep extends Context.Service<DialogDep, string>()("typetest/DialogDep") {}
class CheckDep extends Context.Service<CheckDep, boolean>()("typetest/CheckDep") {}

const OrderBody = Schema.Struct({
  coupon: Schema.String,
  total: Schema.Number
})

class BoardModel extends Schema.Class<BoardModel>("BoardModel")({
  count: Schema.Int
}) {}

const ContextualString = Schema.String.pipe(
  Schema.decodeTo(
    Schema.String,
    SchemaTransformation.transformEffect({
      decode: (s) => Effect.map(DecoderDep, (p) => `${p}:${s}`),
      encode: (s) => Effect.succeed(s)
    })
  )
)

const ContextualBody = Schema.Struct({
  code: ContextualString
})

describe("ibsen/testing types", () => {
  it("types all Expect assertions (data-first & data-last), guards, variance, Expect.not, Expect.poll, and rejections", () => {
    const btn = Locator.role("button", { name: "Save" })
    type FrameAssert = Expect.Assertion<BrowserError.BrowserError, Frame.Frame>
    type PageAssert = Expect.Assertion<BrowserError.BrowserError, Page.Page>

    // Data-first and data-last (with & without options)
    expect(Expect.visible(btn)).type.toBe<FrameAssert>()
    expect(Expect.visible(btn, { timeout: "1 second" })).type.toBe<FrameAssert>()
    expect(btn.pipe(Expect.visible)).type.toBe<FrameAssert>()
    expect(btn.pipe(Expect.visible({ interval: "20 millis" }))).type.toBe<FrameAssert>()

    expect(Expect.hidden(btn)).type.toBe<FrameAssert>()
    expect(btn.pipe(Expect.hidden)).type.toBe<FrameAssert>()
    expect(btn.pipe(Expect.hidden({ timeout: "1 second" }))).type.toBe<FrameAssert>()

    expect(Expect.attached(btn)).type.toBe<FrameAssert>()
    expect(btn.pipe(Expect.attached)).type.toBe<FrameAssert>()
    expect(Expect.detached(btn)).type.toBe<FrameAssert>()
    expect(btn.pipe(Expect.detached({ timeout: "500 millis" }))).type.toBe<FrameAssert>()

    expect(Expect.count(btn, 2)).type.toBe<FrameAssert>()
    expect(btn.pipe(Expect.count((n) => {
      expect(n).type.toBe<number>()
      return n > 0
    }))).type.toBe<FrameAssert>()

    expect(Expect.enabled(btn)).type.toBe<FrameAssert>()
    expect(btn.pipe(Expect.enabled)).type.toBe<FrameAssert>()
    expect(Expect.disabled(btn)).type.toBe<FrameAssert>()
    expect(btn.pipe(Expect.disabled)).type.toBe<FrameAssert>()
    expect(Expect.checked(btn)).type.toBe<FrameAssert>()
    expect(btn.pipe(Expect.checked)).type.toBe<FrameAssert>()
    expect(Expect.unchecked(btn)).type.toBe<FrameAssert>()
    expect(btn.pipe(Expect.unchecked)).type.toBe<FrameAssert>()
    expect(Expect.focused(btn)).type.toBe<FrameAssert>()
    expect(btn.pipe(Expect.focused)).type.toBe<FrameAssert>()

    expect(Expect.text(btn, "Save")).type.toBe<FrameAssert>()
    expect(btn.pipe(Expect.text(/Save/))).type.toBe<FrameAssert>()
    expect(Expect.containsText(btn, "Sav")).type.toBe<FrameAssert>()
    expect(btn.pipe(Expect.containsText(/Sav/))).type.toBe<FrameAssert>()
    expect(Expect.texts(btn, ["A", /B/])).type.toBe<FrameAssert>()
    expect(btn.pipe(Expect.texts(["A"]))).type.toBe<FrameAssert>()

    expect(Expect.value(btn, "v")).type.toBe<FrameAssert>()
    expect(btn.pipe(Expect.value(/v/))).type.toBe<FrameAssert>()
    expect(Expect.attribute(btn, "aria-disabled", null)).type.toBe<FrameAssert>()
    expect(btn.pipe(Expect.attribute("data-id", /^id-/))).type.toBe<FrameAssert>()
    expect(Expect.className(btn, "active")).type.toBe<FrameAssert>()
    expect(btn.pipe(Expect.className(/active/))).type.toBe<FrameAssert>()

    expect(Expect.url("https://app.test")).type.toBe<PageAssert>()
    expect(Expect.url(/\/orders/)).type.toBe<PageAssert>()
    expect(
      Expect.url((u) => {
        expect(u).type.toBe<URL>()
        return u.pathname === "/orders"
      })
    ).type.toBe<PageAssert>()
    expect(Expect.title("Shop")).type.toBe<PageAssert>()

    // Expect.not (data-first & data-last) preserves E and R
    expect(Expect.not(Expect.visible(btn))).type.toBe<FrameAssert>()
    expect(Expect.visible(btn).pipe(Expect.not())).type.toBe<FrameAssert>()
    expect(Expect.visible(btn).pipe(Expect.not({ timeout: "2 seconds" }))).type.toBe<FrameAssert>()

    // Expect.poll (data-first & data-last) preserves E and R
    const customQuery: Effect.Effect<number, "custom-err", ApiToken> = Effect.succeed(1)
    expect(Expect.poll(customQuery, (n) => {
      expect(n).type.toBe<number>()
      return n > 0
    })).type.toBe<Expect.Assertion<"custom-err", ApiToken>>()
    expect(
      customQuery.pipe(Expect.poll((n) => n === 1, { label: "check" }))
    ).type.toBe<Expect.Assertion<"custom-err", ApiToken>>()

    // Covariance & assignability to Effect
    expect<Expect.Assertion<never, never>>().type.toBeAssignableTo<
      Expect.Assertion<BrowserError.BrowserError, Frame.Frame>
    >()
    expect<FrameAssert>().type.toBeAssignableTo<
      Effect.Effect<void, Expect.AssertionError | BrowserError.BrowserError, Frame.Frame>
    >()

    // Type guards narrow unknown
    const unknownVal: unknown = null
    if (Expect.isAssertion(unknownVal)) {
      expect(unknownVal).type.toBe<Expect.Assertion<unknown, unknown>>()
    }
    if (Expect.isAssertionError(unknownVal)) {
      expect(unknownVal).type.toBe<Expect.AssertionError>()
    }

    // Rejections
    expect(Expect.not).type.not.toBeCallableWith(Locator.click(btn))
    expect(Expect.count).type.not.toBeCallableWith(btn, "not-a-number")
    expect(Expect.attribute).type.not.toBeCallableWith(btn, "data-x", 123)
  })

  it("types Network.RequestDef variance/utility types and PlayNetwork methods", () => {
    const RawReq = Network.define("RawReq", { method: "GET", url: "**/api/items" })
    const TypedReq = Network.define("TypedReq", {
      method: "POST",
      url: "**/api/orders",
      body: OrderBody
    })
    const CtxReq = Network.define("CtxReq", {
      method: "POST",
      url: "**/api/ctx",
      body: ContextualBody
    })

    expect(RawReq).type.toBe<Network.RequestDef<Option.Option<string>, never>>()
    expect(TypedReq).type.toBe<Network.RequestDef<typeof OrderBody.Type, never>>()
    expect(CtxReq).type.toBe<Network.RequestDef<typeof ContextualBody.Type, DecoderDep>>()

    // RequestDef utility types, covariance, Pipeable, Inspectable, guard
    expect<Network.RequestDef.Body<typeof TypedReq>>().type.toBe<{ readonly coupon: string; readonly total: number }>()
    expect<Network.RequestDef.Context<typeof CtxReq>>().type.toBe<DecoderDep>()
    expect<Network.RequestDef<never, never>>().type.toBeAssignableTo<Network.RequestDef<unknown, ApiToken>>()
    expect<typeof RawReq>().type.toHaveProperty("pipe")
    expect<typeof RawReq>().type.toHaveProperty("toJSON")

    const u: unknown = null
    if (Network.isRequestDef(u)) {
      expect(u).type.toBe<Network.RequestDef<any, any, any, any>>()
    }

    const checkPlayNetwork = (play: Play.Play) => {
      // hold variadic & rejects 0 args
      expect(play.network.hold(RawReq, TypedReq)).type.toBe<Effect.Effect<void, Play.PlayError>>()
      expect(play.network.hold).type.not.toBeCallableWith()

      // pending inspection
      expect(play.network.pending).type.toBe<ReadonlyArray<Play.PendingRequest>>()

      // mock propagates route R
      expect(
        play.network.mock(Intercept.route("**/me", () => Effect.map(ApiToken, (t) => Intercept.jsonUnsafe({ t }))))
      ).type.toBe<Effect.Effect<void, Play.PlayError, ApiToken>>()

      // expect: raw vs schema, sync vs effectful check, returns HeldRequest<Body> and propagates RDef
      expect(
        play.network.expect(RawReq, (req) => {
          expect(req.body).type.toBe<Option.Option<string>>()
        })
      ).type.toBe<Effect.Effect<Network.HeldRequest<Option.Option<string>>, Play.PlayError>>()

      expect(
        play.network.expect(CtxReq, (req) => {
          expect(req.body).type.toBe<{ readonly code: string }>()
          return Effect.flatMap(CheckDep, (ok) => ok ? Effect.void : Effect.fail("check-err" as const))
        })
      ).type.toBe<
        Effect.Effect<Network.HeldRequest<{ readonly code: string }>, Play.PlayError, DecoderDep | CheckDep>
      >()

      // expectExact: single with options returns HeldRequest<Body>, array multiset returns void (no RDef)
      expect(play.network.expectExact(CtxReq, { timeout: "1 second" })).type.toBe<
        Effect.Effect<Network.HeldRequest<{ readonly code: string }>, Play.PlayError, DecoderDep>
      >()
      expect(play.network.expectExact([RawReq, CtxReq], { timeout: "1 second" })).type.toBe<
        Effect.Effect<void, Play.PlayError>
      >()
      expect(play.network.expectExact).type.not.toBeCallableWith([RawReq], () => {})

      // Static resolve and fulfillJson DROP RDef
      expect(play.network.resolve(CtxReq, Intercept.jsonUnsafe({ ok: true }))).type.toBe<
        Effect.Effect<void, Play.PlayError>
      >()
      expect(play.network.fulfillJson(CtxReq, { ok: true })).type.toBe<Effect.Effect<void, Play.PlayError>>()
      expect(play.network.resolve(CtxReq, Intercept.abort("timed-out"))).type.toBe<
        Effect.Effect<void, Play.PlayError>
      >()
      expect(play.network.resolve(CtxReq, Intercept.proceed())).type.toBe<Effect.Effect<void, Play.PlayError>>()

      // Callback resolve propagates RDef | RAction
      expect(
        play.network.resolve(CtxReq, (req) => {
          expect(req.body.code).type.toBe<string>()
          return Effect.flatMap(ApiToken, (t) => Intercept.json({ t, code: req.body.code }))
        })
      ).type.toBe<Effect.Effect<void, Play.PlayError, DecoderDep | ApiToken>>()

      expect(play.network.expectNone()).type.toBe<Effect.Effect<void, Play.PlayError>>()
    }
    void checkPlayNetwork
  })

  it("types Play.make, Play.open, guards, fluent assertions, actions, clock, and scoped sub-cursors", () => {
    const btn = Locator.css("button")
    const dt = DateTime.makeUnsafe("2026-01-01T00:00:00Z")

    const u: unknown = null
    if (Play.isPlay(u)) {
      expect(u).type.toBe<Play.Play>()
    }
    if (Play.isPlayError(u)) {
      expect(u).type.toBe<Play.PlayError>()
    }

    // Play.make & Play.open basic and service-carrying options
    expect(Play.make()).type.toBe<Effect.Effect<Play.Play, Play.PlayError, Page.Page | Scope.Scope>>()
    expect(Play.make({ url: "/app", waitUntil: "load", referer: "https://ref.test", clock: true })).type.toBe<
      Effect.Effect<Play.Play, Play.PlayError, Page.Page | Scope.Scope>
    >()
    expect(Play.make({ html: "<p>hi</p>", waitUntil: "domcontentloaded", clock: dt })).type.toBe<
      Effect.Effect<Play.Play, Play.PlayError, Page.Page | Scope.Scope>
    >()
    expect(
      Play.make({
        url: "/app",
        routes: Intercept.route("**/me", () => Effect.map(ApiToken, (t) => Intercept.jsonUnsafe({ t }))),
        onFailure: () => Effect.all([Page.title, Locator.count(btn), OtherService], { discard: true })
      })
    ).type.toBe<Effect.Effect<Play.Play, Play.PlayError, Page.Page | Scope.Scope | ApiToken | OtherService>>()

    expect(Play.open()).type.toBe<Effect.Effect<Play.Play, Play.PlayError, BrowserPool.BrowserPool | Scope.Scope>>()
    expect(
      Play.open({
        context: { viewport: { width: 1280, height: 720 } },
        url: "/app",
        clock: { time: 0, mode: "fixed" },
        onFailure: () => Effect.all([Page.title, Locator.count(btn), ApiToken], { discard: true })
      })
    ).type.toBe<Effect.Effect<Play.Play, Play.PlayError, BrowserPool.BrowserPool | Scope.Scope | ApiToken>>()

    // Optional PlayOptions<CustomR> | undefined is accepted by make, open, and given
    const maybeOpts = undefined as Play.PlayOptions<ApiToken> | undefined
    expect(Play.make(maybeOpts)).type.toBe<
      Effect.Effect<Play.Play, Play.PlayError, Page.Page | Scope.Scope | ApiToken>
    >()
    expect(Play.open(maybeOpts)).type.toBe<
      Effect.Effect<Play.Play, Play.PlayError, BrowserPool.BrowserPool | Scope.Scope | ApiToken>
    >()

    // Navigation option mutual exclusion rejections
    expect(Play.make).type.not.toBeCallableWith({ referer: "https://ref.test" })
    expect(Play.make).type.not.toBeCallableWith({ waitUntil: "load" })
    expect(Play.make).type.not.toBeCallableWith({ html: "<p>hi</p>", referer: "https://ref.test" })
    expect(Play.make).type.not.toBeCallableWith({ url: "/app", html: "<p>hi</p>" })
    expect(Play.make).type.not.toBeCallableWith({ url: "/app", clock: { mode: "bad" } })
    expect(Play.make).type.not.toBeCallableWith({ context: { viewport: { width: 800, height: 600 } } })

    // Expect.poll + Page.evaluate (standalone)
    expect(
      Page.evaluate(BoardModel, () => ({ count: 1 })).pipe(
        Expect.poll((b) => {
          expect(b).type.toBe<BoardModel>()
        })
      )
    ).type.toBe<Expect.Assertion<BrowserError.BrowserError | Schema.SchemaError, Page.Page>>()

    expect(
      Page.evaluate(ContextualBody, (prefix: string) => ({ code: prefix }), "X").pipe(
        Expect.poll((b) => {
          expect(b.code).type.toBe<string>()
        })
      )
    ).type.toBe<Expect.Assertion<BrowserError.BrowserError | Schema.SchemaError, Page.Page | DecoderDep>>()

    const checkCursor = (play: Play.Play, sessions: Browser.Sessions<"admin" | "guest">) => {
      // Pipeable cursor
      expect(play).type.toHaveProperty("pipe")

      // String shorthand on click (only click accepts string; others require Locator)
      expect(play.click("Save")).type.toBe<Effect.Effect<void, Play.PlayError>>()
      expect(play.click(btn)).type.toBe<Effect.Effect<void, Play.PlayError>>()
      expect(play.fill).type.not.toBeCallableWith("input", "text")

      // Escape hatch play.run eliminates Page | Frame and preserves A & custom R
      const customStep: Effect.Effect<string, "custom", Page.Page | Frame.Frame | ApiToken> = Effect.succeed("ok")
      expect(play.run(customStep, "custom")).type.toBe<Effect.Effect<string, Play.PlayError, ApiToken>>()

      // Fluent assertions
      expect(play.expect(btn).toBeVisible()).type.toBe<Effect.Effect<void, Play.PlayError>>()
      expect(play.expect(btn).not.toBeVisible()).type.toBe<Effect.Effect<void, Play.PlayError>>()
      expect(play.expect(btn).toHaveAttribute("disabled")).type.toBe<Effect.Effect<void, Play.PlayError>>()
      expect(play.expect(btn).toHaveAttribute("disabled", false)).type.toBe<Effect.Effect<void, Play.PlayError>>()
      expect(play.expect(btn).toHaveAttributes({ "data-state": "open", disabled: false })).type.toBe<
        Effect.Effect<void, Play.PlayError>
      >()
      expect(play.expect.url("/orders")).type.toBe<Effect.Effect<void, Play.PlayError>>()
      expect(play.expect.not.title("Bad")).type.toBe<Effect.Effect<void, Play.PlayError>>()
      expect(play.expect.noPageErrors()).type.toBe<Effect.Effect<void, Play.PlayError>>()
      expect(play.expect.noConsoleErrors()).type.toBe<Effect.Effect<void, Play.PlayError>>()
      expect(play.expect.all).type.not.toBeCallableWith(Page.title)
      expect(play.reload({ ignoreCache: true, waitUntil: "load" })).type.toBe<Effect.Effect<void, Play.PlayError>>()
      expect(play.given(maybeOpts)).type.toBe<Effect.Effect<void, Play.PlayError, ApiToken>>()
      expect(play.withClock((clocked) => clocked.clock.adjust("1 second"))).type.toBe<
        Effect.Effect<void, Play.PlayError>
      >()
      expect(
        play.expect.poll(
          Page.evaluate(ContextualBody, (prefix: string) => ({ code: prefix }), "X"),
          (b) => {
            expect(b.code).type.toBe<string>()
          }
        )
      ).type.toBe<Effect.Effect<void, Play.PlayError, DecoderDep>>()

      // onFailure eliminates Page.Page | Frame.Frame, keeps custom R, and exposes FailureContext snapshots
      expect<Play.FailureContext["pendingRequests"]>().type.toBe<Play.PlayError["pendingRequests"]>()
      expect<Play.FailureContext["pageErrors"]>().type.toBe<Play.PlayError["pageErrors"]>()
      expect<Play.FailureContext["consoleErrors"]>().type.toBe<Play.PlayError["consoleErrors"]>()
      expect(
        play.onFailure((ctx) => {
          expect(ctx).type.toBe<Play.FailureContext>()
          expect(ctx.stepIndex).type.toBe<number>()
          expect(ctx.stepLabel).type.toBe<string>()
          expect(ctx.transcript).type.toBe<ReadonlyArray<Play.StepRecord>>()
          expect(ctx.pendingRequests).type.toBe<ReadonlyArray<string>>()
          expect(ctx.pageErrors).type.toBe<ReadonlyArray<string>>()
          expect(ctx.consoleErrors).type.toBe<ReadonlyArray<string>>()
          expect(ctx.error).type.toBe<unknown>()
          return Effect.gen(function*() {
            yield* Page.title
            yield* Locator.count(btn)
            yield* ApiToken
          })
        })
      ).type.toBe<Effect.Effect<void, never, ApiToken>>()

      // Clock sub-controller
      expect(play.clock.adjust("5 minutes")).type.toBe<Effect.Effect<void, Play.PlayError>>()
      expect(play.clock.pause()).type.toBe<Effect.Effect<void, Play.PlayError>>()
      expect(play.clock.resume()).type.toBe<Effect.Effect<void, Play.PlayError>>()
      expect(play.clock.currentTimeMillis()).type.toBe<Effect.Effect<number, Play.PlayError>>()
      expect(play.clock.state()).type.toBe<Effect.Effect<BrowserClock.ClockState, Play.PlayError>>()
      expect(play.clock.isInstalled()).type.toBe<Effect.Effect<boolean, Play.PlayError>>()

      // Scoped child cursors preserve return value A, error union E | PlayError, and custom R
      expect(
        play.withinFrame(Locator.css("iframe"), (frame) =>
          Effect.gen(function*() {
            yield* frame.click(btn)
            return yield* ApiToken
          }))
      ).type.toBe<Effect.Effect<string, Play.PlayError, ApiToken>>()

      expect(
        play.withinFrame([Locator.css("iframe#a"), Locator.css("iframe#b")], (frame) => frame.expect(btn).toBeVisible())
      ).type.toBe<Effect.Effect<void, Play.PlayError>>()
      expect(play.withinFrame).type.not.toBeCallableWith([], () => Effect.void)

      expect(
        play.inPopup(Effect.asVoid(OtherService), (popup) =>
          Effect.gen(function*() {
            yield* popup.expect.title("Popup")
            return yield* Effect.flatMap(
              ApiToken,
              (t) => t.length > 0 ? Effect.succeed(42) : Effect.fail("e1" as const)
            )
          }))
      ).type.toBe<Effect.Effect<number, Play.PlayError | "e1", OtherService | ApiToken>>()

      // withTabs exposes TabbedPlay with inTab; base Play does NOT have inTab
      expect(play).type.not.toHaveProperty("inTab")
      expect(
        play.withTabs((tabs) =>
          tabs.inTab("checkout", (tab) =>
            Effect.gen(function*() {
              yield* tab.expect.title("Checkout")
              return yield* ApiToken
            }))
        )
      ).type.toBe<Effect.Effect<string, Play.PlayError, ApiToken>>()

      expect(
        play.withClock(dt, (clocked) =>
          Effect.gen(function*() {
            yield* clocked.clock.adjust("1 second")
            return yield* clocked.clock.currentTimeMillis()
          }))
      ).type.toBe<Effect.Effect<number, Play.PlayError>>()
      expect(play.withClock).type.not.toBeCallableWith({ mode: "bad" }, () => Effect.void)

      expect(
        play.withTimeout("2 seconds", (timed) =>
          Effect.gen(function*() {
            yield* timed.expect(btn).toBeVisible()
            return "ok" as const
          }))
      ).type.toBe<Effect.Effect<"ok", Play.PlayError>>()

      expect(
        play.asPersona(sessions, "admin", (admin) =>
          Effect.gen(function*() {
            yield* BrowserContext.BrowserContext
            yield* admin.expect.title("Admin")
            return yield* ApiToken
          }))
      ).type.toBe<Effect.Effect<string, Play.PlayError, ApiToken>>()
      expect(play.asPersona).type.not.toBeCallableWith(sessions, "unknown", () => Effect.void)

      // Dialogs
      expect(
        play.dialogs.expect({
          match: { type: "prompt" },
          action: (d) => {
            expect(d).type.toBe<Dialog.Dialog>()
            return Effect.map(DialogDep, (ans) => Dialogs.accept(ans))
          }
        })
      ).type.toBe<Effect.Effect<void, Play.PlayError, DialogDep>>()
    }
    void checkCursor
  })
})
