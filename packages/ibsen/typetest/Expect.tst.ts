import { Browser, type BrowserError, type Frame, Locator, Page } from "ibsen"
import { Expect, type Play } from "ibsen/testing"
import { Context, Effect } from "effect"
import { describe, expect, it } from "tstyche"

class ApiToken extends Context.Service<ApiToken, string>()("typetest/ExpectApiToken") {}
class CheckDep extends Context.Service<CheckDep, number>()("typetest/ExpectCheckDep") {}

describe("ibsen/testing/Expect types", () => {
  it("types Expect.not across wrapped assertions, double negation, generic wrappers, and rejections", () => {
    const btn = Locator.role("button", { name: "Save" })
    type FrameAssert = Expect.Assertion<BrowserError.BrowserError, Frame.Frame>

    // Direct assertion: data-first and data-last (with & without options)
    expect(Expect.not(Expect.visible(btn))).type.toBe<FrameAssert>()
    expect(Expect.visible(btn).pipe(Expect.not())).type.toBe<FrameAssert>()
    expect(Expect.visible(btn).pipe(Expect.not({ timeout: "1 second" }))).type.toBe<FrameAssert>()

    // Wrapped with Effect.withSpan, Effect.tap, Effect.suspend, Browser.withDefaultTimeout
    const withSpan = Expect.visible(btn).pipe(Effect.withSpan("check-vis"))
    expect(Expect.not(withSpan)).type.toBe<FrameAssert>()
    expect(withSpan.pipe(Expect.not())).type.toBe<FrameAssert>()
    expect(withSpan.pipe(Expect.not({ interval: "25 millis" }))).type.toBe<FrameAssert>()

    const withTap = Expect.visible(btn).pipe(
      Effect.tap(() => Effect.flatMap(ApiToken, (t) => t.length > 0 ? Effect.void : Effect.fail("bad-token" as const)))
    )
    expect(Expect.not(withTap)).type.toBe<
      Expect.Assertion<BrowserError.BrowserError | "bad-token", Frame.Frame | ApiToken>
    >()
    expect(withTap.pipe(Expect.not({ timeout: "500 millis" }))).type.toBe<
      Expect.Assertion<BrowserError.BrowserError | "bad-token", Frame.Frame | ApiToken>
    >()

    const withSuspend = Effect.suspend(() => Expect.visible(btn))
    expect(Expect.not(withSuspend)).type.toBe<FrameAssert>()
    expect(withSuspend.pipe(Expect.not())).type.toBe<FrameAssert>()

    const withTimeout = Expect.visible(btn).pipe(Browser.withDefaultTimeout("2 seconds"))
    expect(Expect.not(withTimeout)).type.toBe<FrameAssert>()

    // Double negation
    expect(Expect.not(Expect.not(Expect.visible(btn)))).type.toBe<FrameAssert>()
    expect(Expect.not(Expect.not(withSpan))).type.toBe<FrameAssert>()

    // Generic assertion wrapper preserves exact Assertion<E, R>
    const negateGeneric = <E, R>(a: Expect.Assertion<E, R>): Expect.Assertion<E, R> => Expect.not(a)
    expect(negateGeneric(Expect.visible(btn))).type.toBe<FrameAssert>()

    // Rejections: non-assertion effects lacking AssertionError in E or non-void A are rejected
    expect(Expect.not).type.not.toBeCallableWith(Locator.click(btn))
    expect(Expect.not).type.not.toBeCallableWith(Effect.void)
    expect(Expect.not).type.not.toBeCallableWith(Page.title)
    const nonVoidAssert: Effect.Effect<string, Expect.AssertionError> = Effect.succeed("x")
    expect(Expect.not).type.not.toBeCallableWith(nonVoidAssert)
  })

  it("types Expect.css, Expect.inViewport, Expect.editable, Expect.textContent, and Expect.url", () => {
    const input = Locator.css("input[name=email]")
    type FrameAssert = Expect.Assertion<BrowserError.BrowserError, Frame.Frame>
    type PageAssert = Expect.Assertion<BrowserError.BrowserError, Page.Page>

    // Expect.css
    expect(Expect.css(input, "color", "rgb(0, 0, 0)")).type.toBe<FrameAssert>()
    expect(Expect.css(input, "color", /^rgb\(/, { timeout: "1 second" })).type.toBe<FrameAssert>()
    expect(input.pipe(Expect.css("display", "block"))).type.toBe<FrameAssert>()
    expect(input.pipe(Expect.css("--accent", /^#/, { interval: "20 millis" }))).type.toBe<FrameAssert>()
    expect(Expect.css).type.not.toBeCallableWith(input, "color", 123)
    expect(Expect.css).type.not.toBeCallableWith(input, 123, "red")

    // Expect.inViewport
    expect(Expect.inViewport(input)).type.toBe<FrameAssert>()
    expect(Expect.inViewport(input, { ratio: 0.5, timeout: "1 second" })).type.toBe<FrameAssert>()
    expect(input.pipe(Expect.inViewport)).type.toBe<FrameAssert>()
    expect(input.pipe(Expect.inViewport())).type.toBe<FrameAssert>()
    expect(input.pipe(Expect.inViewport({ ratio: 1 }))).type.toBe<FrameAssert>()
    expect(Expect.inViewport).type.not.toBeCallableWith(input, { ratio: "half" })

    // Expect.editable
    expect(Expect.editable(input)).type.toBe<FrameAssert>()
    expect(Expect.editable(input, { timeout: "1 second" })).type.toBe<FrameAssert>()
    expect(input.pipe(Expect.editable)).type.toBe<FrameAssert>()
    expect(input.pipe(Expect.editable())).type.toBe<FrameAssert>()
    expect(input.pipe(Expect.editable({ interval: "25 millis" }))).type.toBe<FrameAssert>()

    // Expect.textContent
    expect(Expect.textContent(input, "hidden")).type.toBe<FrameAssert>()
    expect(Expect.textContent(input, /hidden/i, { timeout: "1 second" })).type.toBe<FrameAssert>()
    expect(input.pipe(Expect.textContent("hidden"))).type.toBe<FrameAssert>()
    expect(input.pipe(Expect.textContent(/hidden/, { interval: "25 millis" }))).type.toBe<FrameAssert>()
    expect(Expect.textContent).type.not.toBeCallableWith(input, 42)

    // Expect.attribute boolean support & Expect.attributes
    expect(Expect.attribute(input, "disabled", true)).type.toBe<FrameAssert>()
    expect(Expect.attribute(input, "disabled", false)).type.toBe<FrameAssert>()
    expect(input.pipe(Expect.attribute("disabled", true))).type.toBe<FrameAssert>()
    expect(Expect.attributes(input, { "data-state": "open", disabled: false, required: true, name: /email/ })).type
      .toBe<FrameAssert>()
    expect(input.pipe(Expect.attributes({ "data-state": "open", "data-missing": null }, { timeout: "1 second" }))).type
      .toBe<FrameAssert>()
    expect(Expect.attributes).type.not.toBeCallableWith(input, { "data-x": 123 })

    // Expect.url still requires only Page.Page (not BrowserContext)
    expect(Expect.url("/orders/42")).type.toBe<PageAssert>()
    expect(Expect.url(/\/orders/)).type.toBe<PageAssert>()
    expect(Expect.url((u) => u.pathname === "/orders")).type.toBe<PageAssert>()
  })

  it("types Expect.all error/context aggregation, Play compatibility, and rejections", () => {
    const el = Locator.css(".card")

    // Empty Expect.all()
    expect(Expect.all()).type.toBe<Expect.Assertion<never, never>>()

    // Combines Frame + Page + custom R and E accurately
    const customPoll = Expect.poll(
      Effect.flatMap(ApiToken, (t) => t.length > 0 ? Effect.succeed(1) : Effect.fail("no-token" as const)),
      (n) => n === 1
    )
    const combined = Expect.all(
      Expect.visible(el),
      Expect.css(el, "display", "flex"),
      Expect.url("/cards"),
      Expect.editable(el).pipe(Effect.withSpan("editable-check")),
      customPoll
    )
    expect(combined).type.toBe<
      Expect.Assertion<BrowserError.BrowserError | "no-token", Frame.Frame | Page.Page | ApiToken>
    >()

    // Composes cleanly with Expect.not and Play.run
    expect(Expect.not(combined)).type.toBe<
      Expect.Assertion<BrowserError.BrowserError | "no-token", Frame.Frame | Page.Page | ApiToken>
    >()
    const checkPlayRun = (play: Play.Play) => {
      expect(play.run(combined)).type.toBe<Effect.Effect<void, Play.PlayError, ApiToken>>()
      expect(play.expect.all(combined, play.expect(el).toBeVisible())).type.toBe<
        Effect.Effect<void, Play.PlayError, ApiToken>
      >()
    }
    void checkPlayRun

    // Rejections: non-void effects and non-effects rejected
    expect(Expect.all).type.not.toBeCallableWith(Page.title)
    expect(Expect.all).type.not.toBeCallableWith(el)
  })

  it("types Expect.poll for sync, effectful, union callbacks, BrowserError propagation, and Promise rejections", () => {
    const query: Effect.Effect<number, "query-err", ApiToken> = Effect.succeed(1)
    const btn = Locator.role("button", { name: "Save" })
    const flag = true as boolean

    // Sync boolean & void (data-first & data-last) preserve exact E and R without pollution
    expect(Expect.poll(query, (n) => {
      expect(n).type.toBe<number>()
      return n > 0
    })).type.toBe<Expect.Assertion<"query-err", ApiToken>>()
    expect(query.pipe(Expect.poll((n) => {
      expect(n).type.toBe<number>()
      return n === 1
    }))).type.toBe<Expect.Assertion<"query-err", ApiToken>>()
    expect(Expect.poll(query, (n) => {
      void n
    })).type.toBe<Expect.Assertion<"query-err", ApiToken>>()
    expect(query.pipe(Expect.poll(() => undefined))).type.toBe<Expect.Assertion<"query-err", ApiToken>>()
    expect(Expect.poll(query, () => {
      throw new Error("boom")
    })).type.toBe<Expect.Assertion<"query-err", ApiToken>>()
    expect(Expect.poll(query, Boolean)).type.toBe<Expect.Assertion<"query-err", ApiToken>>()

    // Effectful boolean & void propagate RCheck and keep non-BrowserError failures out of E
    expect(
      Expect.poll(query, (n) => Effect.map(CheckDep, (min) => n >= min))
    ).type.toBe<Expect.Assertion<"query-err", ApiToken | CheckDep>>()
    expect(
      query.pipe(Expect.poll((n) =>
        Effect.gen(function*() {
          const min = yield* CheckDep
          if (n < min) return yield* Effect.fail("too-small" as const)
        })
      ))
    ).type.toBe<Expect.Assertion<"query-err", ApiToken | CheckDep>>()
    expect(
      Expect.poll(query, () => Effect.fail("always-retry" as const))
    ).type.toBe<Expect.Assertion<"query-err", ApiToken>>()
    expect(
      query.pipe(
        Expect.poll(
          Effect.fnUntraced(function*(n) {
            expect(n).type.toBe<number>()
            const min = yield* CheckDep
            return n >= min
          })
        )
      )
    ).type.toBe<Expect.Assertion<"query-err", ApiToken | CheckDep>>()

    // Standalone unpiped data-last Expect.poll preserves types
    const unpiped = Expect.poll((n: number) => Effect.map(CheckDep, (min) => n >= min))
    expect(query.pipe(unpiped)).type.toBe<Expect.Assertion<"query-err", ApiToken | CheckDep>>()

    // Effectful BrowserError propagates in E and deduplicates when effect already carries BrowserError
    expect(
      Expect.poll(query, (n) => Page.title.pipe(Effect.map((t) => t.length === n)))
    ).type.toBe<Expect.Assertion<"query-err" | BrowserError.BrowserError, ApiToken | Page.Page>>()
    expect(
      Expect.poll(Page.title, () => Expect.visible(btn, { timeout: "0 millis" }))
    ).type.toBe<Expect.Assertion<BrowserError.BrowserError, Page.Page | Frame.Frame>>()

    // Conditional sync | Effect union callbacks and union of Effects
    expect(
      Expect.poll(query, (n) => n === 0 ? true : Effect.map(CheckDep, (min) => n >= min))
    ).type.toBe<Expect.Assertion<"query-err", ApiToken | CheckDep>>()
    expect(
      query.pipe(
        Expect.poll((n) => {
          if (n === 0) return
          return Effect.asVoid(CheckDep)
        })
      )
    ).type.toBe<Expect.Assertion<"query-err", ApiToken | CheckDep>>()
    expect(
      Expect.poll(query, (n) =>
        flag
          ? Effect.map(CheckDep, (min) => n >= min)
          : Expect.visible(btn, { timeout: "0 millis" }))
    ).type.toBe<Expect.Assertion<"query-err" | BrowserError.BrowserError, ApiToken | CheckDep | Frame.Frame>>()

    // Composes with Expect.not
    expect(
      Expect.not(Expect.poll(query, (n) => Effect.map(CheckDep, (min) => n >= min)))
    ).type.toBe<Expect.Assertion<"query-err", ApiToken | CheckDep>>()

    // Generic wrappers remain clean
    const wrapBool = <A, E, R>(eff: Effect.Effect<A, E, R>, pred: (a: A) => boolean) => Expect.poll(eff, pred)
    expect(wrapBool(query, (n) => n > 0)).type.toBe<Expect.Assertion<"query-err", ApiToken>>()
    const wrapVoid = <A, E, R>(eff: Effect.Effect<A, E, R>, check: (a: A) => boolean | void) => Expect.poll(eff, check)
    expect(wrapVoid(query, () => {})).type.toBe<Expect.Assertion<"query-err", ApiToken>>()

    // Rejections: Promise / async / PromiseLike (direct, union, and inside Effect) and invalid returns
    const promiseLike: PromiseLike<boolean> = Promise.resolve(true)
    expect(Expect.poll).type.not.toBeCallableWith(query, async (n: number) => n > 0)
    expect(Expect.poll).type.not.toBeCallableWith(query, async () => {})
    expect(Expect.poll).type.not.toBeCallableWith(query, () => Promise.resolve(true))
    expect(Expect.poll).type.not.toBeCallableWith(query, () => Promise.resolve())
    expect(Expect.poll).type.not.toBeCallableWith(query, () => promiseLike)
    expect(Expect.poll).type.not.toBeCallableWith(query, () => flag ? true : Promise.resolve(false))
    // @effect-diagnostics-next-line promiseInEffectSuccess:off intentionally testing type-level Promise rejection
    expect(Expect.poll).type.not.toBeCallableWith(query, () => Effect.succeed(Promise.resolve(true)))
    // @effect-diagnostics-next-line promiseInEffectSuccess:off intentionally testing type-level Promise rejection
    expect(Expect.poll).type.not.toBeCallableWith(query, () => Effect.succeed(Promise.resolve()))
    expect(Expect.poll).type.not.toBeCallableWith(
      query,
      // oxlint-disable-next-line unicorn/no-thenable -- testing thenable rejection
      () => ({ then: (resolve: (v: boolean) => void) => resolve(true) })
    )
    expect(Expect.poll).type.not.toBeCallableWith(query, () => Effect.succeed("not-bool"))
    expect(Expect.poll).type.not.toBeCallableWith(query, () => Page.title)
    expect(Expect.poll).type.not.toBeCallableWith(query, () => 123)
    expect(Expect.poll).type.not.toBeCallableWith(query, () => "str")
    // Data-last rejections
    expect(Expect.poll).type.not.toBeCallableWith(async (n: number) => n > 0)
    expect(Expect.poll).type.not.toBeCallableWith(() => Promise.resolve())
    // @effect-diagnostics-next-line promiseInEffectSuccess:off intentionally testing type-level Promise rejection
    expect(Expect.poll).type.not.toBeCallableWith(() => Effect.succeed(Promise.resolve(true)))
    expect(Expect.poll).type.not.toBeCallableWith(() => Page.title)

    // play.expect.poll eliminates Page | Frame from R | RCheck, preserves custom services, and rejects Promises
    const checkPlayPoll = (play: Play.Play) => {
      expect(play.expect.poll(query, (n) => {
        expect(n).type.toBe<number>()
        return n > 0
      })).type.toBe<Effect.Effect<void, Play.PlayError, ApiToken>>()

      expect(
        play.expect.poll(query, (n) => {
          void n
        })
      ).type.toBe<Effect.Effect<void, Play.PlayError, ApiToken>>()

      expect(
        play.expect.poll(Effect.succeed("ok"), (expected) =>
          Effect.gen(function*() {
            const title = yield* Page.title
            const count = yield* Locator.count(btn)
            return title === expected && count > 0
          }))
      ).type.toBe<Effect.Effect<void, Play.PlayError>>()

      expect(
        play.expect.poll(query, (n) =>
          Effect.gen(function*() {
            yield* Page.title
            yield* Locator.count(btn)
            const min = yield* CheckDep
            if (n < min) return yield* Effect.fail("too-small" as const)
          }))
      ).type.toBe<Effect.Effect<void, Play.PlayError, ApiToken | CheckDep>>()

      expect(
        play.expect.poll(Effect.succeed(1), (n) =>
          flag
            ? n > 0
            : Effect.all([Page.title, CheckDep]).pipe(Effect.map(([t, min]) => t.length >= min)))
      ).type.toBe<Effect.Effect<void, Play.PlayError, CheckDep>>()

      expect(
        play.expect.poll(
          Effect.succeed(1),
          Effect.fnUntraced(function*(n) {
            yield* Locator.count(btn)
            const min = yield* CheckDep
            return n >= min
          })
        )
      ).type.toBe<Effect.Effect<void, Play.PlayError, CheckDep>>()

      expect(play.expect.poll).type.not.toBeCallableWith(query, async (n: number) => n > 0)
      expect(play.expect.poll).type.not.toBeCallableWith(query, async () => {})
      expect(play.expect.poll).type.not.toBeCallableWith(query, () => Promise.resolve(true))
      expect(play.expect.poll).type.not.toBeCallableWith(query, () => promiseLike)
      expect(play.expect.poll).type.not.toBeCallableWith(query, () => flag ? true : Promise.resolve(false))
      // @effect-diagnostics-next-line promiseInEffectSuccess:off intentionally testing type-level Promise rejection
      expect(play.expect.poll).type.not.toBeCallableWith(query, () => Effect.succeed(Promise.resolve(true)))
      expect(play.expect.poll).type.not.toBeCallableWith(query, () => Effect.succeed("not-bool"))
      expect(play.expect.poll).type.not.toBeCallableWith(query, () => Page.title)
      expect(play.expect.poll).type.not.toBeCallableWith(query, () => 123)
    }
    void checkPlayPoll
  })
})
