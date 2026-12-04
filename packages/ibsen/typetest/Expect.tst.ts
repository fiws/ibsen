import { Browser, type BrowserError, type Frame, Locator, Page } from "ibsen"
import { Expect, type Play } from "ibsen/testing"
import { Context, Effect } from "effect"
import { describe, expect, it } from "tstyche"

class ApiToken extends Context.Service<ApiToken, string>()("typetest/ExpectApiToken") {}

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
})
