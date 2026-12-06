import { Browser, BrowserContext, BrowserError, Locator, Page } from "ibsen"
import { Expect, Play } from "ibsen/testing"
import { assert, describe, it } from "@effect/vitest"
import { Cause, Context, Deferred, Duration, Effect, Exit, Fiber, Schema } from "effect"
import * as TestClock from "effect/testing/TestClock"
import { expectBrowserReason, makeMockBrowser } from "./fixtures.ts"

const okObj = (value: unknown) => ({ result: { result: { type: "object", value } } })
const okStr = (value: string) => ({ result: { result: { type: "string", value } } })

const probeBody = (decl: string): string => {
  const idx = decl.lastIndexOf("const els = resolve(document, spec);")
  return idx === -1 ? decl : decl.slice(idx)
}

const expectAssertionError = (u: unknown): Expect.AssertionError => {
  if (!Expect.isAssertionError(u)) {
    return assert.fail(`expected Expect.AssertionError, received: ${String(u)}`)
  }
  return u
}

/**
 * Extracts and executes the callback passed to `Locator.evaluateAll` inside a
 * CDP `Runtime.callFunctionOn` declaration against fake DOM elements, allowing
 * browser-side probe logic to be unit-tested deterministically.
 */
const runEvaluateAllProbe = (
  decl: string,
  elements: ReadonlyArray<unknown>,
  extraArgs: ReadonlyArray<unknown>
): unknown => {
  const marker = "return ("
  const start = decl.lastIndexOf(marker)
  const suffix = ")(els, ...extra);"
  const end = decl.lastIndexOf(suffix)
  if (start === -1 || end === -1 || end <= start) {
    throw new Error(`Unexpected evaluateAll declaration: ${decl}`)
  }
  const fnSource = decl.slice(start + marker.length, end)
  const fn = new Function(`return (${fnSource})`)() as (
    els: ReadonlyArray<unknown>,
    ...args: ReadonlyArray<unknown>
  ) => unknown
  return fn(elements, ...extraArgs)
}

describe("ibsen/testing/Expect", () => {
  describe("Expect.not via Context.Reference", () => {
    it.effect("preserves fast probe negation through Effect.withSpan, Effect.tap, Effect.suspend, and nested wrappers", () =>
      Effect.gen(function*() {
        let hiddenCalls = 0
        let spinnerCalls = 0
        let alwaysCalls = 0
        let pollCalls = 0

        const mock = yield* makeMockBrowser((cmd) => {
          if (cmd.method !== "Runtime.callFunctionOn") return undefined
          const body = probeBody(String(cmd.params?.functionDeclaration ?? ""))
          const args = (cmd.params?.arguments as Array<{ value?: { selector?: string } }>) ?? []
          const selector = args[0]?.value?.selector

          if (body.includes("anyVisible")) {
            if (selector === ".hidden-now") {
              hiddenCalls++
              return okObj({ count: 1, anyVisible: false })
            }
            if (selector === ".spinner") {
              spinnerCalls++
              return okObj({ count: 1, anyVisible: spinnerCalls === 1 })
            }
            if (selector === ".always-vis") {
              alwaysCalls++
              return okObj({ count: 1, anyVisible: true })
            }
            return okObj({ count: 1, anyVisible: true })
          }
          if (body.includes("aria-disabled")) {
            if (selector === ".missing") return okObj({ status: "none" })
            if (selector === ".duplicate") return okObj({ status: "multiple", count: 2 })
            return okObj({ status: "ok", value: false })
          }
          if (body.includes("getPropertyValue")) {
            if (selector === ".duplicate") return okObj({ status: "multiple", count: 2 })
            return okObj({ status: "ok", value: "rgb(0, 0, 0)" })
          }
          return undefined
        })

        yield* Effect.gen(function*() {
          // 1. Effect.withSpan: passes immediately at t=0 in 1 call even with inner 5s timeout (no slow fallback!)
          yield* Expect.visible(Locator.css(".hidden-now"), { timeout: "5 seconds" }).pipe(
            Effect.withSpan("check-hidden"),
            Expect.not()
          )
          assert.strictEqual(hiddenCalls, 1)

          // 2. Effect.suspend: passes immediately at t=0 in 1 call without waiting out inner 5s timeout
          yield* Expect.not(
            Effect.suspend(() => Expect.visible(Locator.css(".hidden-now"), { timeout: "5 seconds" }))
          )
          assert.strictEqual(hiddenCalls, 2)

          // 3. Effect.tap + Effect.withSpan: polls until hidden, runs tap ONCE on success,
          //    and does NOT accidentally negate an assertion inside tap!
          let tapRuns = 0
          const tappedWrapped = Expect.visible(Locator.css(".spinner"), { timeout: "5 seconds" }).pipe(
            Effect.withSpan("wait-spinner"),
            Effect.tap(() =>
              Effect.sync(() => {
                tapRuns++
              }).pipe(Effect.andThen(Expect.visible(Locator.css(".always-vis"), { timeout: "0 millis" })))
            )
          )
          const spinFiber = yield* Expect.not(tappedWrapped).pipe(Effect.forkChild)
          yield* TestClock.adjust("50 millis")
          yield* Fiber.join(spinFiber)
          assert.strictEqual(spinnerCalls, 2)
          assert.strictEqual(tapRuns, 1)
          assert.strictEqual(alwaysCalls, 1)

          // 4. Failure through wrappers: tap does NOT run, inner timeout preserved, AssertionError clearly negated
          let failTapRuns = 0
          const failWrapped = Expect.visible(
            Locator.css(".always-vis").pipe(Locator.describe("Sticky Banner")),
            { timeout: "100 millis" }
          ).pipe(
            Effect.withSpan("banner-check"),
            Effect.tap(() =>
              Effect.sync(() => {
                failTapRuns++
              })
            )
          )
          const failFiber = yield* Expect.not(failWrapped).pipe(Effect.flip, Effect.forkChild)
          yield* TestClock.adjust("110 millis")
          const failErr = expectAssertionError(yield* Fiber.join(failFiber))
          assert.strictEqual(failTapRuns, 0)
          assert.strictEqual(failErr.assertion, "Expect.not(Expect.visible)")
          assert.strictEqual(failErr.expected, "element not to be visible")
          assert.strictEqual(failErr.actual, "visible")
          assert.strictEqual(failErr.selector, ".always-vis")
          assert.strictEqual(failErr.description, "Sticky Banner")
          assert.strictEqual(failErr.duration, "100ms")

          // 5. Outer Expect.not options override inner options & inner Browser.withDefaultTimeout
          const overrideWrapped = Expect.visible(Locator.css(".always-vis")).pipe(
            Browser.withDefaultTimeout("5 seconds"),
            Effect.withSpan("override-test")
          )
          const overrideFiber = yield* Expect.not(overrideWrapped, { timeout: "60 millis" }).pipe(
            Effect.flip,
            Effect.forkChild
          )
          yield* TestClock.adjust("70 millis")
          const overrideErr = expectAssertionError(yield* Fiber.join(overrideFiber))
          assert.strictEqual(overrideErr.assertion, "Expect.not(Expect.visible)")
          assert.strictEqual(overrideErr.duration, "60ms")

          // 6. Inner Browser.withDefaultTimeout honored when outer Expect.not omits timeout
          const ambientWrapped = Expect.visible(Locator.css(".always-vis")).pipe(
            Browser.withDefaultTimeout("80 millis"),
            Effect.withSpan("ambient-inner")
          )
          const ambientFiber = yield* Expect.not(ambientWrapped).pipe(Effect.flip, Effect.forkChild)
          yield* TestClock.adjust("90 millis")
          const ambientErr = expectAssertionError(yield* Fiber.join(ambientFiber))
          assert.strictEqual(ambientErr.duration, "80ms")

          // 7. Strict 0 / >1 Unavailable errors still fail under Expect.not through wrappers
          const missingErr = expectAssertionError(
            yield* Expect.not(
              Expect.enabled(Locator.css(".missing"), { timeout: "0 millis" }).pipe(Effect.withSpan("strict-0"))
            ).pipe(Effect.flip)
          )
          assert.strictEqual(missingErr.assertion, "Expect.not(Expect.enabled)")
          assert.strictEqual(missingErr.expected, "element not to be enabled")
          assert.include(missingErr.actual ?? "", "0 matching elements")

          const dupErr = expectAssertionError(
            yield* Expect.not(
              Expect.css(Locator.css(".duplicate"), "color", "rgb(0, 0, 0)", { timeout: "0 millis" }).pipe(
                Effect.tap(() => Effect.void)
              )
            ).pipe(Effect.flip)
          )
          assert.strictEqual(dupErr.assertion, "Expect.not(Expect.css)")
          assert.include(dupErr.actual ?? "", "strict mode violation")

          // 8. Reusability: executing the same negated assertion twice works cleanly
          const reusable = Expect.not(Expect.visible(Locator.css(".hidden-now"), { timeout: "5 seconds" }))
          yield* reusable
          yield* reusable
          assert.strictEqual(hiddenCalls, 4)

          // 9. Expect.poll wrapped in Effect.withSpan uses fast probe negation
          const negatedPoll = Expect.poll(
            Effect.sync(() => {
              pollCalls++
              return pollCalls
            }),
            (n) => n === 1,
            { timeout: "5 seconds" }
          ).pipe(Effect.withSpan("poll-span"), Expect.not())
          const pollFiber = yield* negatedPoll.pipe(Effect.forkChild)
          yield* TestClock.adjust("50 millis")
          yield* Fiber.join(pollFiber)
          assert.strictEqual(pollCalls, 2)

          // 10. Play transcript labels negated Expect assertions cleanly
          const playErr = yield* Effect.scoped(
            Effect.gen(function*() {
              const play = yield* Play.make()
              return yield* play.expect(Locator.css(".always-vis")).not.toBeVisible({ timeout: "0 millis" })
            })
          ).pipe(Effect.flip)
          assert.isTrue(Play.isPlayError(playErr))
          assert.strictEqual(playErr.stepLabel, "Expect.not(Expect.visible \".always-vis\")")
          assert.include(playErr.message, "Expect.not(Expect.visible)")
        }).pipe(Page.withIsolated(), Effect.provide(mock.layer))
      }))

    it.effect("handles double/triple negation and non-probe fallback edge cases", () =>
      Effect.gen(function*() {
        const mock = yield* makeMockBrowser((cmd) => {
          if (cmd.method !== "Runtime.callFunctionOn") return undefined
          const body = probeBody(String(cmd.params?.functionDeclaration ?? ""))
          const args = (cmd.params?.arguments as Array<{ value?: { selector?: string } }>) ?? []
          const selector = args[0]?.value?.selector

          if (body.includes("anyVisible")) {
            if (selector === ".hidden") return okObj({ count: 1, anyVisible: false })
            return okObj({ count: 1, anyVisible: true })
          }
          return undefined
        })

        yield* Effect.gen(function*() {
          // Double negation restores positive semantics even across Effect.withSpan wrappers
          yield* Expect.not(
            Expect.not(
              Expect.visible(Locator.css(".vis"), { timeout: "5 seconds" }).pipe(Effect.withSpan("inner"))
            ).pipe(Effect.withSpan("outer"))
          )

          // Double negation fails with positive AssertionError message and respects outer timeout override
          const dblFailFiber = yield* Expect.not(
            Expect.not(
              Expect.visible(Locator.css(".hidden"), { timeout: "5 seconds" }).pipe(Effect.withSpan("inner")),
              { timeout: "2 seconds" }
            ),
            { timeout: "75 millis" }
          ).pipe(Effect.flip, Effect.forkChild)
          yield* TestClock.adjust("80 millis")
          const dblFailErr = expectAssertionError(yield* Fiber.join(dblFailFiber))
          assert.strictEqual(dblFailErr.assertion, "Expect.visible")
          assert.strictEqual(dblFailErr.expected, "element to be visible")
          assert.strictEqual(dblFailErr.duration, "75ms")

          // Triple negation restores negated semantics
          yield* Expect.not(Expect.not(Expect.not(Expect.visible(Locator.css(".hidden"), { timeout: "5 seconds" }))))
          const tripleFailErr = expectAssertionError(
            yield* Expect.not(
              Expect.not(Expect.not(Expect.visible(Locator.css(".vis"), { timeout: "0 millis" })))
            ).pipe(Effect.flip)
          )
          assert.strictEqual(tripleFailErr.assertion, "Expect.not(Expect.visible)")
          assert.strictEqual(tripleFailErr.expected, "element not to be visible")

          // Non-probe fallback: retries until AssertionError occurs
          let customAttempts = 0
          const customEventuallyFails: Effect.Effect<void, Expect.AssertionError> = Effect.suspend(() => {
            customAttempts++
            return customAttempts < 3
              ? Effect.void
              : Effect.fail(new Expect.AssertionError({ assertion: "custom", expected: "x", actual: "y" }))
          })
          const customFiber = yield* Expect.not(customEventuallyFails, {
            timeout: "500 millis",
            interval: "50 millis"
          }).pipe(Effect.forkChild)
          yield* TestClock.adjust("50 millis")
          yield* TestClock.adjust("50 millis")
          yield* Fiber.join(customFiber)
          assert.strictEqual(customAttempts, 3)

          // Non-probe fallback: times out cleanly when inner always succeeds
          const customAlwaysPass: Effect.Effect<void, Expect.AssertionError> = Effect.void
          const customTimeoutFiber = yield* Expect.not(customAlwaysPass, {
            timeout: "100 millis",
            interval: "50 millis"
          }).pipe(Effect.flip, Effect.forkChild)
          yield* TestClock.adjust("110 millis")
          const customTimeoutErr = expectAssertionError(yield* Fiber.join(customTimeoutFiber))
          assert.strictEqual(customTimeoutErr.assertion, "Expect.not")
          assert.strictEqual(customTimeoutErr.expected, "assertion not to succeed")
          assert.strictEqual(customTimeoutErr.actual, "assertion succeeded")
          assert.strictEqual(customTimeoutErr.duration, "100ms")

          // Non-probe fallback: hanging inner effect still respects timeout
          const customHanging: Effect.Effect<void, Expect.AssertionError> = Effect.never
          const hangFiber = yield* Expect.not(customHanging, { timeout: "60 millis" }).pipe(
            Effect.flip,
            Effect.forkChild
          )
          yield* TestClock.adjust("70 millis")
          const hangErr = expectAssertionError(yield* Fiber.join(hangFiber))
          assert.strictEqual(hangErr.assertion, "Expect.not")
          assert.strictEqual(hangErr.duration, "60ms")

          // Non-probe fallback: non-AssertionError propagates immediately without waiting or inverting
          const customFatal: Effect.Effect<void, Expect.AssertionError | "fatal-err"> = Effect.fail(
            "fatal-err" as const
          )
          const fatalResult = yield* Expect.not(customFatal, { timeout: "5 seconds" }).pipe(Effect.flip)
          assert.strictEqual(fatalResult, "fatal-err")

          // Non-probe fallback: defects are never inverted or swallowed
          const customDefect: Effect.Effect<void, Expect.AssertionError> = Effect.die("unexpected-bug")
          const defectExit = yield* Effect.exit(Expect.not(customDefect, { timeout: "1 second" }))
          assert.isTrue(Exit.isFailure(defectExit))
          if (Exit.isFailure(defectExit)) {
            assert.isTrue(Cause.hasDies(defectExit.cause))
          }

          // Double negation on non-probe assertions (including hanging inner timeout)
          yield* Expect.not(Expect.not(customAlwaysPass))
          const customAlwaysFail: Effect.Effect<void, Expect.AssertionError> = Effect.fail(
            new Expect.AssertionError({ assertion: "custom.check", expected: "truthy", actual: "falsy" })
          )
          const dblCustomErr = expectAssertionError(
            yield* Expect.not(Expect.not(customAlwaysFail, { timeout: "0 millis" })).pipe(Effect.flip)
          )
          assert.strictEqual(dblCustomErr.assertion, "custom.check")
          assert.strictEqual(dblCustomErr.expected, "truthy")
          assert.strictEqual(dblCustomErr.actual, "falsy")

          // Regression (b): double negation of hanging non-probe must fail on inner guard timeout, not invert to pass
          const dblHangFiber = yield* Expect.not(
            Expect.not(customHanging, { timeout: "60 millis" })
          ).pipe(Effect.flip, Effect.forkChild)
          yield* TestClock.adjust("70 millis")
          const dblHangErr = expectAssertionError(yield* Fiber.join(dblHangFiber))
          assert.strictEqual(dblHangErr.assertion, "Expect.not")
          assert.strictEqual(dblHangErr.expected, "assertion to succeed")
          assert.strictEqual(dblHangErr.duration, "60ms")

          // Regression (a): Expect.not inside Effect.tap after an already-claimed outer Expect.not stays negated
          yield* Expect.not(
            Expect.visible(Locator.css(".hidden"), { timeout: "5 seconds" }).pipe(
              Effect.tap(() => Expect.not(Expect.visible(Locator.css(".hidden"), { timeout: "5 seconds" })))
            )
          )
          const tapInnerNegFail = expectAssertionError(
            yield* Expect.not(
              Expect.visible(Locator.css(".hidden"), { timeout: "5 seconds" }).pipe(
                Effect.tap(() => Expect.not(Expect.visible(Locator.css(".vis"), { timeout: "0 millis" })))
              )
            ).pipe(Effect.flip)
          )
          assert.strictEqual(tapInnerNegFail.assertion, "Expect.not(Expect.visible)")
          assert.strictEqual(tapInnerNegFail.expected, "element not to be visible")
        }).pipe(Page.withIsolated(), Effect.provide(mock.layer))
      }))
  })

  describe("Expect.url with BrowserContext baseUrl", () => {
    it.effect("resolves relative string URLs against baseUrl while preserving absolute URLs, RegExp, predicates, and contexts without baseUrl", () =>
      Effect.gen(function*() {
        let currentUrl = "about:blank"

        const mock = yield* makeMockBrowser((cmd, pushEvent) => {
          if (cmd.method === "Page.navigate") {
            const frameId = String(cmd.params?.frameId ?? "target-1")
            const url = String(cmd.params?.url ?? "about:blank")
            currentUrl = url
            const loaderId = `loader-${cmd.id}`
            queueMicrotask(() => {
              pushEvent(
                "Page.frameNavigated",
                {
                  frame: {
                    id: frameId,
                    loaderId,
                    url,
                    name: "",
                    domainAndRegistry: "",
                    securityOrigin: "",
                    mimeType: "text/html",
                    secureContextType: "Secure",
                    crossOriginIsolatedContextType: "NotIsolated",
                    gatedAPIFeatures: []
                  }
                },
                cmd.sessionId
              )
              pushEvent(
                "Page.lifecycleEvent",
                { frameId, loaderId, name: "DOMContentLoaded", timestamp: 1 },
                cmd.sessionId
              )
              pushEvent("Page.lifecycleEvent", { frameId, loaderId, name: "load", timestamp: 2 }, cmd.sessionId)
            })
            return { result: { frameId, loaderId } }
          }
          if (cmd.method === "Runtime.callFunctionOn") {
            const decl = String(cmd.params?.functionDeclaration ?? "")
            if (decl.includes("window.location.href")) {
              return okStr(currentUrl)
            }
          }
          return undefined
        })

        // 1. Page.withIsolated({ baseUrl }) with subpath base URL
        yield* Effect.gen(function*() {
          yield* Page.goto("/orders/42?tab=items")
          yield* Expect.url("/orders/42?tab=items")
          yield* Expect.url("https://app.test/orders/42?tab=items")
          yield* Expect.url(/\/orders\/42/)
          yield* Expect.url((u) => u.pathname === "/orders/42" && u.searchParams.get("tab") === "items")

          // Negated relative URL passes immediately when URL differs, fails with resolved URL when matching
          yield* Expect.not(Expect.url("/login", { timeout: "5 seconds" }))
          const negMatchErr = expectAssertionError(
            yield* Expect.not(Expect.url("/orders/42?tab=items", { timeout: "0 millis" })).pipe(Effect.flip)
          )
          assert.strictEqual(negMatchErr.assertion, "Expect.not(Expect.url)")
          assert.strictEqual(negMatchErr.expected, "URL not matching \"https://app.test/orders/42?tab=items\"")

          // Mismatch reports resolved URL in Expected
          const mismatchErr = expectAssertionError(
            yield* Expect.url("/login", { timeout: "0 millis" }).pipe(Effect.flip)
          )
          assert.strictEqual(mismatchErr.expected, "URL matching \"https://app.test/login\"")
          assert.strictEqual(mismatchErr.actual, "\"https://app.test/orders/42?tab=items\"")

          // Dot-relative and bare-relative paths resolve against baseUrl directory
          yield* Page.goto("rules/new")
          yield* Expect.url("./rules/new")
          yield* Expect.url("rules/new")
          yield* Expect.url("/app/rules/new")

          yield* Page.goto("../login")
          yield* Expect.url("../login")
          yield* Expect.url("/login")

          // Absolute URLs on different origins and special schemes are preserved verbatim
          yield* Page.goto("https://other.example.com/status")
          yield* Expect.url("https://other.example.com/status")
          yield* Page.goto("about:blank")
          yield* Expect.url("about:blank")

          // Works seamlessly with Play.make({ url })
          yield* Effect.scoped(
            Effect.gen(function*() {
              const play = yield* Play.make({ url: "/checkout" })
              yield* play.expect.url("/checkout")
            })
          )
        }).pipe(
          Page.withIsolated({ baseUrl: "https://app.test/app/" }),
          Effect.provide(mock.layer)
        )

        // 2. Browser.withDefaultContext({ baseUrl }) propagates baseUrl into new contexts/pages
        yield* Effect.gen(function*() {
          yield* Page.goto("/dashboard")
          yield* Expect.url("/dashboard")
        }).pipe(
          Page.withNew,
          BrowserContext.withNew(),
          Effect.provide(mock.layer.pipe(Browser.withDefaultContext({ baseUrl: "https://default.test" })))
        )

        // 3. Context without baseUrl keeps relative string un-resolved
        yield* Effect.gen(function*() {
          yield* Page.goto("https://app.test/orders")
          yield* Expect.url("https://app.test/orders")
          const noBaseErr = expectAssertionError(
            yield* Expect.url("/orders", { timeout: "0 millis" }).pipe(Effect.flip)
          )
          assert.strictEqual(noBaseErr.expected, "URL matching \"/orders\"")
          assert.strictEqual(noBaseErr.actual, "\"https://app.test/orders\"")
        }).pipe(
          Page.withIsolated(),
          Effect.provide(mock.layer)
        )
      }))
  })

  describe("New web-first assertions", () => {
    it.effect("covers Expect.css (dual, polling, RegExp, custom properties, strictness, Expect.not)", () =>
      Effect.gen(function*() {
        let colorCalls = 0

        const mock = yield* makeMockBrowser((cmd) => {
          if (cmd.method !== "Runtime.callFunctionOn") return undefined
          const decl = String(cmd.params?.functionDeclaration ?? "")
          const body = probeBody(decl)
          if (!body.includes("getPropertyValue")) return undefined

          const args = (cmd.params?.arguments as Array<{ value?: unknown }>) ?? []
          const selector = (args[0]?.value as { selector?: string } | undefined)?.selector
          const propName = String(args[1]?.value ?? "")

          if (selector === ".missing") {
            return okObj(runEvaluateAllProbe(decl, [], [propName]))
          }
          if (selector === ".duplicate") {
            return okObj(runEvaluateAllProbe(decl, [{}, {}], [propName]))
          }

          const computed: Record<string, string> = {
            color: selector === ".animating" && ++colorCalls < 2 ? "rgb(128, 128, 128)" : "rgb(255, 0, 0)",
            "background-color": "rgba(0, 0, 0, 0)",
            "--theme-accent": "  #00ff00  "
          }
          const fakeEl = {
            ownerDocument: {
              defaultView: {
                getComputedStyle: () => ({
                  getPropertyValue: (p: string) => computed[p] ?? ""
                })
              }
            }
          }
          return okObj(runEvaluateAllProbe(decl, [fakeEl], [propName]))
        })

        yield* Effect.gen(function*() {
          // Polling until CSS color updates + data-first
          const animFiber = yield* Expect.css(Locator.css(".animating"), "color", "rgb(255, 0, 0)").pipe(
            Effect.forkChild
          )
          yield* TestClock.adjust("50 millis")
          yield* Fiber.join(animFiber)
          assert.strictEqual(colorCalls, 2)

          // Data-last + RegExp with /g flag preserving lastIndex
          const re = /rgb\(\d+,\s*0,\s*0\)/g
          re.lastIndex = 4
          yield* Locator.css(".box").pipe(Expect.css("color", re))
          assert.strictEqual(re.lastIndex, 4)

          // Custom CSS property trims whitespace
          yield* Locator.css(".box").pipe(Expect.css("--theme-accent", "#00ff00"))

          // Mismatch error formatting
          const err = expectAssertionError(
            yield* Expect.css(
              Locator.css(".box").pipe(Locator.describe("Alert")),
              "color",
              "rgb(0, 0, 255)",
              { timeout: "0 millis" }
            ).pipe(Effect.flip)
          )
          assert.strictEqual(err.assertion, "Expect.css")
          assert.strictEqual(err.expected, "CSS property \"color\" to be \"rgb(0, 0, 255)\"")
          assert.strictEqual(err.actual, "\"rgb(255, 0, 0)\"")
          assert.include(err.message, "Expect.css [Alert] (\".box\")")

          // Expect.not fast negation
          yield* Expect.not(Expect.css(Locator.css(".box"), "color", "rgb(0, 0, 255)", { timeout: "5 seconds" }))

          // Strictness (0 and >1) fails even under Expect.not
          const zeroErr = expectAssertionError(
            yield* Expect.not(Expect.css(Locator.css(".missing"), "color", "red", { timeout: "0 millis" })).pipe(
              Effect.flip
            )
          )
          assert.include(zeroErr.actual ?? "", "0 matching elements")

          const dupErr = expectAssertionError(
            yield* Expect.css(Locator.css(".duplicate"), "color", "red", { timeout: "0 millis" }).pipe(Effect.flip)
          )
          assert.include(dupErr.actual ?? "", "strict mode violation")
        }).pipe(Page.withIsolated(), Effect.provide(mock.layer))
      }))

    it.effect("covers Expect.inViewport (dual, polling, geometry/visibility branches, ratio, strictness, Expect.not)", () =>
      Effect.gen(function*() {
        let scrollCalls = 0

        const makeFakeEl = (opts: {
          readonly isConnected?: boolean
          readonly display?: string
          readonly visibility?: string
          readonly rect: { left: number; top: number; right: number; bottom: number; width: number; height: number }
          readonly vw?: number
          readonly vh?: number
        }) => ({
          isConnected: opts.isConnected ?? true,
          getBoundingClientRect: () => opts.rect,
          ownerDocument: {
            documentElement: { clientWidth: opts.vw ?? 1000, clientHeight: opts.vh ?? 800 },
            defaultView: {
              innerWidth: opts.vw ?? 1000,
              innerHeight: opts.vh ?? 800,
              getComputedStyle: () => ({
                display: opts.display ?? "block",
                visibility: opts.visibility ?? "visible"
              })
            }
          }
        })

        const mock = yield* makeMockBrowser((cmd) => {
          if (cmd.method !== "Runtime.callFunctionOn") return undefined
          const decl = String(cmd.params?.functionDeclaration ?? "")
          const body = probeBody(decl)
          if (!body.includes("viewportWidth")) return undefined

          const args = (cmd.params?.arguments as Array<{ value?: unknown }>) ?? []
          const selector = (args[0]?.value as { selector?: string } | undefined)?.selector
          const minRatio = args[1]?.value ?? null

          if (selector === ".missing") return okObj(runEvaluateAllProbe(decl, [], [minRatio]))
          if (selector === ".duplicate") return okObj(runEvaluateAllProbe(decl, [{}, {}], [minRatio]))

          let el: unknown
          if (selector === ".scrolling") {
            scrollCalls++
            el = makeFakeEl({
              rect: scrollCalls < 2
                ? { left: 0, top: 900, right: 200, bottom: 1000, width: 200, height: 100 }
                : { left: 0, top: 100, right: 200, bottom: 200, width: 200, height: 100 }
            })
          } else if (selector === ".partial") {
            // 100x100 box, half inside viewport (top=750..850 in 800px viewport -> ratio 0.5)
            el = makeFakeEl({
              rect: { left: 10, top: 750, right: 110, bottom: 850, width: 100, height: 100 }
            })
          } else if (selector === ".edge-touching") {
            // Touches left edge at x=0 with zero overlap area
            el = makeFakeEl({
              rect: { left: -100, top: 10, right: 0, bottom: 110, width: 100, height: 100 }
            })
          } else if (selector === ".zero-size") {
            el = makeFakeEl({
              rect: { left: 10, top: 10, right: 10, bottom: 110, width: 0, height: 100 }
            })
          } else if (selector === ".display-none") {
            el = makeFakeEl({
              display: "none",
              rect: { left: 10, top: 10, right: 110, bottom: 110, width: 100, height: 100 }
            })
          } else if (selector === ".disconnected") {
            el = makeFakeEl({
              isConnected: false,
              rect: { left: 10, top: 10, right: 110, bottom: 110, width: 100, height: 100 }
            })
          } else {
            el = makeFakeEl({
              rect: { left: 10, top: 10, right: 110, bottom: 110, width: 100, height: 100 }
            })
          }

          return okObj(runEvaluateAllProbe(decl, [el], [minRatio]))
        })

        yield* Effect.gen(function*() {
          // Polling outside -> inside viewport
          const scrollFiber = yield* Locator.css(".scrolling").pipe(Expect.inViewport(), Effect.forkChild)
          yield* TestClock.adjust("50 millis")
          yield* Fiber.join(scrollFiber)
          assert.strictEqual(scrollCalls, 2)

          // Bare pipe & data-first
          yield* Locator.css(".hero").pipe(Expect.inViewport)
          yield* Expect.inViewport(Locator.css(".hero"))

          // Partial overlap: passes default and ratio: 0.5, fails ratio: 0.75
          yield* Expect.inViewport(Locator.css(".partial"))
          yield* Locator.css(".partial").pipe(Expect.inViewport({ ratio: 0.5 }))
          const ratioErr = expectAssertionError(
            yield* Expect.inViewport(Locator.css(".partial"), { ratio: 0.75, timeout: "0 millis" }).pipe(Effect.flip)
          )
          assert.strictEqual(ratioErr.assertion, "Expect.inViewport")
          assert.strictEqual(ratioErr.expected, "element to be in viewport (ratio >= 0.75)")
          assert.strictEqual(ratioErr.actual, "outside viewport")

          // Edge-touching, zero-size, display:none, disconnected are all outside viewport
          for (const sel of [".edge-touching", ".zero-size", ".display-none", ".disconnected"]) {
            const err = expectAssertionError(
              yield* Expect.inViewport(Locator.css(sel), { timeout: "0 millis" }).pipe(Effect.flip)
            )
            assert.strictEqual(err.actual, "outside viewport")
            yield* Expect.not(Expect.inViewport(Locator.css(sel), { timeout: "5 seconds" }))
          }

          // Strictness (0 and >1) fails even under Expect.not
          const zeroErr = expectAssertionError(
            yield* Expect.not(Expect.inViewport(Locator.css(".missing"), { timeout: "0 millis" })).pipe(Effect.flip)
          )
          assert.include(zeroErr.actual ?? "", "0 matching elements")

          const dupErr = expectAssertionError(
            yield* Expect.inViewport(Locator.css(".duplicate"), { timeout: "0 millis" }).pipe(Effect.flip)
          )
          assert.include(dupErr.actual ?? "", "strict mode violation")
        }).pipe(Page.withIsolated(), Effect.provide(mock.layer))
      }))

    it.effect("covers Expect.editable (dual, polling, input/textarea/select/contenteditable/disabled/readonly/strictness)", () =>
      Effect.gen(function*() {
        let unlockingCalls = 0

        const makeFakeEl = (opts: {
          readonly tagName: string
          readonly disabled?: boolean
          readonly readOnly?: boolean
          readonly isContentEditable?: boolean
          readonly matchesDisabled?: boolean
          readonly attrs?: Record<string, string>
        }) => ({
          tagName: opts.tagName,
          disabled: opts.disabled ?? false,
          readOnly: opts.readOnly ?? false,
          isContentEditable: opts.isContentEditable ?? false,
          getAttribute: (name: string) => opts.attrs?.[name] ?? null,
          matches: (sel: string) => sel === ":disabled" && (opts.matchesDisabled ?? false)
        })

        const mock = yield* makeMockBrowser((cmd) => {
          if (cmd.method !== "Runtime.callFunctionOn") return undefined
          const decl = String(cmd.params?.functionDeclaration ?? "")
          const body = probeBody(decl)
          if (!body.includes("isContentEditable")) return undefined

          const args = (cmd.params?.arguments as Array<{ value?: { selector?: string } }>) ?? []
          const selector = args[0]?.value?.selector

          if (selector === ".missing") return okObj(runEvaluateAllProbe(decl, [], []))
          if (selector === ".duplicate") return okObj(runEvaluateAllProbe(decl, [{}, {}], []))

          const map: Record<string, unknown> = {
            ".input": makeFakeEl({ tagName: "INPUT" }),
            ".textarea": makeFakeEl({ tagName: "TEXTAREA" }),
            ".select": makeFakeEl({ tagName: "SELECT" }),
            ".ce": makeFakeEl({ tagName: "DIV", isContentEditable: true }),
            ".aria-box": makeFakeEl({ tagName: "DIV", attrs: { role: "textbox" } }),
            ".disabled-prop": makeFakeEl({ tagName: "INPUT", disabled: true }),
            ".disabled-fieldset": makeFakeEl({ tagName: "INPUT", matchesDisabled: true }),
            ".aria-disabled": makeFakeEl({ tagName: "INPUT", attrs: { "aria-disabled": "true" } }),
            ".readonly-prop": makeFakeEl({ tagName: "INPUT", readOnly: true }),
            ".aria-readonly": makeFakeEl({
              tagName: "DIV",
              isContentEditable: true,
              attrs: { "aria-readonly": "true" }
            }),
            ".plain-div": makeFakeEl({ tagName: "DIV" })
          }

          if (selector === ".unlocking") {
            unlockingCalls++
            const el = makeFakeEl({ tagName: "INPUT", readOnly: unlockingCalls < 2 })
            return okObj(runEvaluateAllProbe(decl, [el], []))
          }

          return okObj(runEvaluateAllProbe(decl, [map[selector ?? ""] ?? makeFakeEl({ tagName: "DIV" })], []))
        })

        yield* Effect.gen(function*() {
          // Editable elements: input, textarea, select, contenteditable, aria role=textbox
          yield* Expect.editable(Locator.css(".input"))
          yield* Locator.css(".textarea").pipe(Expect.editable)
          yield* Locator.css(".select").pipe(Expect.editable())
          yield* Expect.editable(Locator.css(".ce"))
          yield* Expect.editable(Locator.css(".aria-box"))

          // Polling readonly -> editable
          const unlockFiber = yield* Expect.editable(Locator.css(".unlocking")).pipe(Effect.forkChild)
          yield* TestClock.adjust("50 millis")
          yield* Fiber.join(unlockFiber)
          assert.strictEqual(unlockingCalls, 2)

          // Disabled variants fail with actual: "disabled" and pass under Expect.not
          for (const sel of [".disabled-prop", ".disabled-fieldset", ".aria-disabled"]) {
            const err = expectAssertionError(
              yield* Expect.editable(Locator.css(sel), { timeout: "0 millis" }).pipe(Effect.flip)
            )
            assert.strictEqual(err.assertion, "Expect.editable")
            assert.strictEqual(err.actual, "disabled")
            yield* Expect.not(Expect.editable(Locator.css(sel), { timeout: "5 seconds" }))
          }

          // Readonly variants fail with actual: "readonly"
          for (const sel of [".readonly-prop", ".aria-readonly"]) {
            const err = expectAssertionError(
              yield* Expect.editable(Locator.css(sel), { timeout: "0 millis" }).pipe(Effect.flip)
            )
            assert.strictEqual(err.actual, "readonly")
            yield* Expect.not(Expect.editable(Locator.css(sel), { timeout: "5 seconds" }))
          }

          // Non-editable element fails with actual: "not editable"
          const divErr = expectAssertionError(
            yield* Expect.editable(Locator.css(".plain-div"), { timeout: "0 millis" }).pipe(Effect.flip)
          )
          assert.strictEqual(divErr.actual, "not editable")

          // Strictness (0 and >1) fails even under Expect.not
          const zeroErr = expectAssertionError(
            yield* Expect.not(Expect.editable(Locator.css(".missing"), { timeout: "0 millis" })).pipe(Effect.flip)
          )
          assert.include(zeroErr.actual ?? "", "0 matching elements")

          const dupErr = expectAssertionError(
            yield* Expect.editable(Locator.css(".duplicate"), { timeout: "0 millis" }).pipe(Effect.flip)
          )
          assert.include(dupErr.actual ?? "", "strict mode violation")
        }).pipe(Page.withIsolated(), Effect.provide(mock.layer))
      }))

    it.effect("covers Expect.textContent (dual, polling, hidden text, RegExp, strictness, Expect.not)", () =>
      Effect.gen(function*() {
        let hiddenTextCalls = 0

        const mock = yield* makeMockBrowser((cmd) => {
          if (cmd.method !== "Runtime.callFunctionOn") return undefined
          const decl = String(cmd.params?.functionDeclaration ?? "")
          const body = probeBody(decl)
          if (!body.includes("textContent")) return undefined

          const args = (cmd.params?.arguments as Array<{ value?: { selector?: string } }>) ?? []
          const selector = args[0]?.value?.selector

          if (selector === ".missing") return okObj(runEvaluateAllProbe(decl, [], []))
          if (selector === ".duplicate") return okObj(runEvaluateAllProbe(decl, [{}, {}], []))
          if (selector === ".updating") {
            hiddenTextCalls++
            return okObj(
              runEvaluateAllProbe(decl, [{ textContent: hiddenTextCalls < 2 ? "  loading  " : "  ready: 99  " }], [])
            )
          }
          if (selector === ".null-tc") {
            return okObj(runEvaluateAllProbe(decl, [{ textContent: null }], []))
          }
          return okObj(runEvaluateAllProbe(decl, [{ textContent: "  hidden payload  " }], []))
        })

        yield* Effect.gen(function*() {
          // Polling + RegExp with /g preserving lastIndex
          const re = /ready:\s*\d+/g
          re.lastIndex = 3
          const tcFiber = yield* Expect.textContent(Locator.css(".updating"), re).pipe(Effect.forkChild)
          yield* TestClock.adjust("50 millis")
          yield* Fiber.join(tcFiber)
          assert.strictEqual(hiddenTextCalls, 2)
          assert.strictEqual(re.lastIndex, 3)

          // Trimmed string match (data-last) & null textContent -> ""
          yield* Locator.css(".sr-only").pipe(Expect.textContent("hidden payload"))
          yield* Expect.textContent(Locator.css(".null-tc"), "")

          // Mismatch error formatting
          const err = expectAssertionError(
            yield* Expect.textContent(Locator.css(".sr-only"), "other", { timeout: "0 millis" }).pipe(Effect.flip)
          )
          assert.strictEqual(err.assertion, "Expect.textContent")
          assert.strictEqual(err.expected, "textContent \"other\"")
          assert.strictEqual(err.actual, "\"  hidden payload  \"")

          // Fast negation via Expect.not
          yield* Expect.not(Expect.textContent(Locator.css(".sr-only"), "other", { timeout: "5 seconds" }))

          // Strictness (0 and >1) fails even under Expect.not
          const zeroErr = expectAssertionError(
            yield* Expect.not(Expect.textContent(Locator.css(".missing"), "x", { timeout: "0 millis" })).pipe(
              Effect.flip
            )
          )
          assert.include(zeroErr.actual ?? "", "0 matching elements")

          const dupErr = expectAssertionError(
            yield* Expect.textContent(Locator.css(".duplicate"), "x", { timeout: "0 millis" }).pipe(Effect.flip)
          )
          assert.include(dupErr.actual ?? "", "strict mode violation")
        }).pipe(Page.withIsolated(), Effect.provide(mock.layer))
      }))

    it.effect("covers Expect.all (concurrency, structured failure aggregation, fast non-assertion errors, Expect.not isolation, Play integration)", () =>
      Effect.gen(function*() {
        let aCalls = 0
        let bCalls = 0

        const mock = yield* makeMockBrowser((cmd) => {
          if (cmd.method !== "Runtime.callFunctionOn") return undefined
          const body = probeBody(String(cmd.params?.functionDeclaration ?? ""))
          const args = (cmd.params?.arguments as Array<{ value?: { selector?: string } }>) ?? []
          const selector = args[0]?.value?.selector

          if (body.includes("anyVisible")) {
            if (selector === ".a-ready") {
              aCalls++
              return okObj({ count: 1, anyVisible: aCalls >= 2 })
            }
            if (selector === ".b-ready") {
              bCalls++
              return okObj({ count: 1, anyVisible: bCalls >= 3 })
            }
            if (selector === ".always-vis") return okObj({ count: 1, anyVisible: true })
            return okObj({ count: 1, anyVisible: false })
          }
          if (body.includes("el.innerText ?? \"\"")) {
            return okObj({ status: "ok", value: "Actual Text" })
          }
          return undefined
        })

        yield* Effect.gen(function*() {
          // Guard & empty Expect.all()
          const emptyAll = Expect.all()
          assert.isTrue(Expect.isAssertion(emptyAll))
          yield* emptyAll

          // Concurrent polling: .a-ready passes at 50ms, .b-ready passes at 100ms -> total 100ms (not 150ms)
          const concurrentFiber = yield* Expect.all(
            Expect.visible(Locator.css(".a-ready")),
            Expect.visible(Locator.css(".b-ready"))
          ).pipe(Effect.forkChild)
          yield* TestClock.adjust("50 millis")
          yield* TestClock.adjust("50 millis")
          yield* Fiber.join(concurrentFiber)
          assert.strictEqual(aCalls, 2)
          assert.strictEqual(bCalls, 3)

          // Aggregates multiple failures concurrently with 1-based indices, full messages, and structured cause
          const multiFailFiber = yield* Expect.all(
            Expect.visible(Locator.css(".never-vis"), { timeout: "50 millis" }),
            Expect.visible(Locator.css(".always-vis"), { timeout: "50 millis" }),
            Expect.text(Locator.css(".label"), "Expected Text", { timeout: "100 millis" })
          ).pipe(Effect.flip, Effect.forkChild)
          yield* TestClock.adjust("100 millis")
          const multiErr = expectAssertionError(yield* Fiber.join(multiFailFiber))
          assert.strictEqual(multiErr.assertion, "Expect.all")
          assert.strictEqual(multiErr.expected, "all 3 assertions to pass")
          assert.include(multiErr.message, "2 of 3 failed:")
          assert.include(multiErr.message, "1. Expect.visible (\".never-vis\") failed after 50ms")
          assert.include(multiErr.message, "3. Expect.text (\".label\") failed after 100ms")
          assert.isTrue(Array.isArray(multiErr.cause))
          assert.strictEqual((multiErr.cause as ReadonlyArray<unknown>).length, 2)

          // Single failure attaches that single AssertionError as cause
          const singleFailErr = expectAssertionError(
            yield* Expect.all(
              Expect.visible(Locator.css(".always-vis"), { timeout: "0 millis" }),
              Expect.text(Locator.css(".label"), "Wrong", { timeout: "0 millis" })
            ).pipe(Effect.flip)
          )
          assert.include(singleFailErr.message, "1 of 2 failed:")
          assert.isTrue(Expect.isAssertionError(singleFailErr.cause))

          // Non-AssertionError fails fast without waiting for slower sibling assertion
          const fatalErr = yield* Expect.all(
            Effect.fail(
              new BrowserError.BrowserError({
                reason: new BrowserError.ClosedError({ target: "page" })
              })
            ),
            Expect.visible(Locator.css(".never-vis"), { timeout: "5 seconds" })
          ).pipe(Effect.flip)
          assert.isTrue(BrowserError.isBrowserError(fatalErr))

          // Expect.not(Expect.all(a, b)) follows De Morgan's law (passes when any assertion fails, fails when all pass)
          yield* Expect.not(
            Expect.all(
              Expect.visible(Locator.css(".always-vis"), { timeout: "0 millis" }),
              Expect.visible(Locator.css(".never-vis"), { timeout: "0 millis" })
            )
          )
          const notAllPassErr = expectAssertionError(
            yield* Expect.not(
              Expect.all(
                Expect.visible(Locator.css(".always-vis"), { timeout: "0 millis" }),
                Expect.text(Locator.css(".label"), "Actual Text", { timeout: "0 millis" })
              ),
              { timeout: "0 millis" }
            ).pipe(Effect.flip)
          )
          assert.strictEqual(notAllPassErr.assertion, "Expect.not")
          assert.strictEqual(notAllPassErr.actual, "assertion succeeded")

          // Composes directly with Play.expect.all (both raw Expect.* and fluent play.expect(loc).*)
          yield* Effect.scoped(
            Effect.gen(function*() {
              const play = yield* Play.make()
              yield* play.expect.all(
                play.expect(Locator.css(".always-vis")).toBeVisible(),
                play.expect(Locator.css(".label")).toHaveText("Actual Text")
              )
            })
          )

          const playFail = yield* Effect.scoped(
            Effect.gen(function*() {
              const play = yield* Play.make()
              return yield* play.expect.all(
                play.expect(Locator.css(".never-vis")).toBeVisible({ timeout: "0 millis" }),
                play.expect(Locator.css(".label")).toHaveText("Nope", { timeout: "0 millis" })
              )
            })
          ).pipe(Effect.flip)
          assert.isTrue(Play.isPlayError(playFail))
          assert.strictEqual(
            playFail.stepLabel,
            "Expect.all(Expect.visible \".never-vis\", Expect.text \".label\" \"Nope\")"
          )
          assert.include(playFail.message, "2 of 2 failed:")
        }).pipe(Page.withIsolated(), Effect.provide(mock.layer))
      }))
  })

  describe("Regression coverage (probes, iframe clipping, ratio validation, browser defaultTimeout)", () => {
    it.effect("checks :disabled in probeDisabled, non-editable input types in probeEditable, and null ownerDocument in probeFocused", () =>
      Effect.gen(function*() {
        const makeEditableEl = (opts: {
          readonly tagName: string
          readonly type?: string
          readonly attrs?: Record<string, string>
          readonly disabled?: boolean
          readonly readOnly?: boolean
          readonly isContentEditable?: boolean
          readonly matchesDisabled?: boolean
          readonly omitMatches?: boolean
        }) => ({
          tagName: opts.tagName,
          ...(opts.type !== undefined ? { type: opts.type } : {}),
          disabled: opts.disabled ?? false,
          readOnly: opts.readOnly ?? false,
          isContentEditable: opts.isContentEditable ?? false,
          getAttribute: (name: string) => opts.attrs?.[name] ?? null,
          ...(opts.omitMatches
            ? {}
            : { matches: (sel: string) => sel === ":disabled" && (opts.matchesDisabled ?? false) })
        })

        const focusedEl: Record<string, unknown> = {}
        focusedEl.ownerDocument = { activeElement: focusedEl }
        const detachedDocEl = { ownerDocument: null }
        const undefDocEl = { ownerDocument: undefined }

        const mock = yield* makeMockBrowser((cmd) => {
          if (cmd.method !== "Runtime.callFunctionOn") return undefined
          const decl = String(cmd.params?.functionDeclaration ?? "")
          const body = probeBody(decl)
          const args = (cmd.params?.arguments as Array<{ value?: { selector?: string } }>) ?? []
          const selector = args[0]?.value?.selector ?? ""

          if (body.includes("isContentEditable")) {
            const nonEditableTypes = ["hidden", "button", "submit", "reset", "image", "checkbox", "radio", "file"]
            for (const t of nonEditableTypes) {
              if (selector === `.input-${t}`) {
                return okObj(runEvaluateAllProbe(decl, [makeEditableEl({ tagName: "INPUT", type: t })], []))
              }
            }
            if (selector === ".input-attr-fallback") {
              return okObj(
                runEvaluateAllProbe(
                  decl,
                  [makeEditableEl({ tagName: "INPUT", type: "", attrs: { type: " CHECKBOX " } })],
                  []
                )
              )
            }
            const editableTypes = ["text", "email", "date", "number", "color", "range", "custom-unknown"]
            for (const t of editableTypes) {
              if (selector === `.input-${t}`) {
                return okObj(runEvaluateAllProbe(decl, [makeEditableEl({ tagName: "INPUT", type: t })], []))
              }
            }
            if (selector === ".input-default") {
              return okObj(runEvaluateAllProbe(decl, [makeEditableEl({ tagName: "INPUT" })], []))
            }
            if (selector === ".aria-disabled-pseudo") {
              return okObj(
                runEvaluateAllProbe(
                  decl,
                  [makeEditableEl({ tagName: "DIV", attrs: { role: "textbox" }, matchesDisabled: true })],
                  []
                )
              )
            }
            return undefined
          }

          if (body.includes("aria-disabled")) {
            if (selector === ".fieldset-disabled") {
              return okObj(
                runEvaluateAllProbe(decl, [makeEditableEl({ tagName: "BUTTON", matchesDisabled: true })], [])
              )
            }
            if (selector === ".no-matches-fn") {
              return okObj(
                runEvaluateAllProbe(decl, [makeEditableEl({ tagName: "BUTTON", omitMatches: true })], [])
              )
            }
            return undefined
          }

          if (body.includes("activeElement")) {
            if (selector === ".null-doc") return okObj(runEvaluateAllProbe(decl, [detachedDocEl], []))
            if (selector === ".undef-doc") return okObj(runEvaluateAllProbe(decl, [undefDocEl], []))
            if (selector === ".is-focused") return okObj(runEvaluateAllProbe(decl, [focusedEl], []))
            return undefined
          }

          return undefined
        })

        yield* Effect.gen(function*() {
          // Item 2: probeDisabled honors :disabled pseudo-class (e.g. inside <fieldset disabled>)
          yield* Expect.disabled(Locator.css(".fieldset-disabled"))
          yield* Expect.not(Expect.enabled(Locator.css(".fieldset-disabled"), { timeout: "5 seconds" }))
          const enabledErr = expectAssertionError(
            yield* Expect.enabled(Locator.css(".fieldset-disabled"), { timeout: "0 millis" }).pipe(Effect.flip)
          )
          assert.strictEqual(enabledErr.actual, "disabled")
          yield* Expect.enabled(Locator.css(".no-matches-fn"))

          // Item 2: probeEditable excludes non-editable <input> types (including attribute fallback)
          for (
            const sel of [
              ".input-hidden",
              ".input-button",
              ".input-submit",
              ".input-reset",
              ".input-image",
              ".input-checkbox",
              ".input-radio",
              ".input-file",
              ".input-attr-fallback"
            ]
          ) {
            const err = expectAssertionError(
              yield* Expect.editable(Locator.css(sel), { timeout: "0 millis" }).pipe(Effect.flip)
            )
            assert.strictEqual(err.actual, "not editable", `expected ${sel} to be not editable`)
            yield* Expect.not(Expect.editable(Locator.css(sel), { timeout: "5 seconds" }))
          }

          // Item 2: probeEditable keeps editable <input> types and missing/unknown types
          for (
            const sel of [
              ".input-text",
              ".input-email",
              ".input-date",
              ".input-number",
              ".input-color",
              ".input-range",
              ".input-custom-unknown",
              ".input-default"
            ]
          ) {
            yield* Expect.editable(Locator.css(sel))
          }

          // Item 2: non-form editable role matching :disabled reports "disabled"
          const ariaDisErr = expectAssertionError(
            yield* Expect.editable(Locator.css(".aria-disabled-pseudo"), { timeout: "0 millis" }).pipe(Effect.flip)
          )
          assert.strictEqual(ariaDisErr.actual, "disabled")

          // Item 17: probeFocused guards el.ownerDocument?.activeElement when ownerDocument is null/undefined
          yield* Expect.focused(Locator.css(".is-focused"))
          for (const sel of [".null-doc", ".undef-doc"]) {
            const focusErr = expectAssertionError(
              yield* Expect.focused(Locator.css(sel), { timeout: "0 millis" }).pipe(Effect.flip)
            )
            assert.strictEqual(focusErr.actual, "not focused")
            yield* Expect.not(Expect.focused(Locator.css(sel), { timeout: "5 seconds" }))
          }
        }).pipe(Page.withIsolated(), Effect.provide(mock.layer))
      }))

    it.effect("clips Expect.inViewport through same-origin ancestor iframes and validates ratio lazily with EvaluationError", () =>
      Effect.gen(function*() {
        let probeInvocations = 0

        const makeWin = (
          vw: number,
          vh: number,
          frameElement: unknown,
          styleMap?: WeakMap<object, Record<string, string>>
        ) => {
          const doc = {
            documentElement: { clientWidth: vw, clientHeight: vh },
            defaultView: undefined as unknown
          }
          const win: Record<string, unknown> = {
            innerWidth: vw,
            innerHeight: vh,
            getComputedStyle: (el: object) =>
              styleMap?.get(el) ?? {
                display: "block",
                visibility: "visible",
                borderLeftWidth: "0px",
                borderTopWidth: "0px",
                borderRightWidth: "0px",
                borderBottomWidth: "0px",
                paddingLeft: "0px",
                paddingTop: "0px",
                paddingRight: "0px",
                paddingBottom: "0px"
              }
          }
          if (typeof frameElement === "function") {
            Object.defineProperty(win, "frameElement", { get: frameElement as () => unknown })
          } else {
            win.frameElement = frameElement
          }
          doc.defaultView = win
          return { doc, win }
        }

        const makeEl = (
          doc: unknown,
          rect: { left: number; top: number; right: number; bottom: number; width: number; height: number },
          isConnected = true
        ) => ({
          isConnected,
          getBoundingClientRect: () => rect,
          ownerDocument: doc
        })

        const mock = yield* makeMockBrowser((cmd) => {
          if (cmd.method !== "Runtime.callFunctionOn") return undefined
          const decl = String(cmd.params?.functionDeclaration ?? "")
          const body = probeBody(decl)
          if (!body.includes("viewportWidth")) return undefined
          probeInvocations++

          const args = (cmd.params?.arguments as Array<{ value?: unknown }>) ?? []
          const selector = (args[0]?.value as { selector?: string } | undefined)?.selector ?? ""
          const minRatio = args[1]?.value ?? null

          const styles = new WeakMap<object, Record<string, string>>()

          if (selector === ".iframe-partial") {
            // Top viewport 1000x800; iframe at top=750..1250 with 10px border + 10px padding -> contentTop=770.
            // Element inside iframe at top=10..110 (100x100) -> top-level y=780..880 -> clipped to 780..800 => ratio 0.2.
            const top = makeWin(1000, 800, null, styles)
            const iframeEl = makeEl(top.doc, { left: 0, top: 750, right: 500, bottom: 1250, width: 500, height: 500 })
            styles.set(iframeEl, {
              display: "block",
              visibility: "visible",
              borderLeftWidth: "0px",
              borderTopWidth: "10px",
              borderRightWidth: "0px",
              borderBottomWidth: "0px",
              paddingLeft: "0px",
              paddingTop: "10px",
              paddingRight: "0px",
              paddingBottom: "0px"
            })
            const inner = makeWin(480, 480, iframeEl, styles)
            const el = makeEl(inner.doc, { left: 10, top: 10, right: 110, bottom: 110, width: 100, height: 100 })
            return okObj(runEvaluateAllProbe(decl, [el], [minRatio]))
          }

          if (selector === ".iframe-below-fold") {
            const top = makeWin(1000, 800, null, styles)
            const iframeEl = makeEl(top.doc, { left: 0, top: 900, right: 500, bottom: 1300, width: 500, height: 400 })
            const inner = makeWin(500, 400, iframeEl, styles)
            const el = makeEl(inner.doc, { left: 10, top: 10, right: 110, bottom: 110, width: 100, height: 100 })
            return okObj(runEvaluateAllProbe(decl, [el], [minRatio]))
          }

          if (selector === ".iframe-hidden" || selector === ".iframe-disconnected") {
            const top = makeWin(1000, 800, null, styles)
            const iframeEl = makeEl(
              top.doc,
              { left: 0, top: 0, right: 500, bottom: 500, width: 500, height: 500 },
              selector !== ".iframe-disconnected"
            )
            if (selector === ".iframe-hidden") {
              styles.set(iframeEl, { display: "block", visibility: "hidden" })
            }
            const inner = makeWin(500, 500, iframeEl, styles)
            const el = makeEl(inner.doc, { left: 10, top: 10, right: 110, bottom: 110, width: 100, height: 100 })
            return okObj(runEvaluateAllProbe(decl, [el], [minRatio]))
          }

          if (selector === ".iframe-cross-origin") {
            const inner = makeWin(500, 500, () => {
              throw new Error("SecurityError: Blocked a frame with origin")
            }, styles)
            const el = makeEl(inner.doc, { left: 10, top: 10, right: 110, bottom: 110, width: 100, height: 100 })
            return okObj(runEvaluateAllProbe(decl, [el], [minRatio]))
          }

          if (selector === ".iframe-nested") {
            // Top 1000x800 -> outer iframe top=600..900 -> inner iframe top=150..350 (top-level 750..950)
            // Element inside inner iframe top=0..100 (100x100) -> top-level 750..850 -> clipped to 750..800 => ratio 0.5.
            const top = makeWin(1000, 800, null, styles)
            const outerFrame = makeEl(top.doc, { left: 0, top: 600, right: 500, bottom: 900, width: 500, height: 300 })
            const mid = makeWin(500, 300, outerFrame, styles)
            const innerFrame = makeEl(mid.doc, { left: 0, top: 150, right: 400, bottom: 350, width: 400, height: 200 })
            const leaf = makeWin(400, 200, innerFrame, styles)
            const el = makeEl(leaf.doc, { left: 10, top: 0, right: 110, bottom: 100, width: 100, height: 100 })
            return okObj(runEvaluateAllProbe(decl, [el], [minRatio]))
          }

          const top = makeWin(1000, 800, null, styles)
          const el = makeEl(top.doc, { left: 10, top: 10, right: 110, bottom: 110, width: 100, height: 100 })
          return okObj(runEvaluateAllProbe(decl, [el], [minRatio]))
        })

        yield* Effect.gen(function*() {
          // Same-origin iframe clipping with border + padding (visible ratio = 0.2)
          yield* Expect.inViewport(Locator.css(".iframe-partial"))
          yield* Expect.inViewport(Locator.css(".iframe-partial"), { ratio: 0.2 })
          const partialErr = expectAssertionError(
            yield* Expect.inViewport(Locator.css(".iframe-partial"), { ratio: 0.3, timeout: "0 millis" }).pipe(
              Effect.flip
            )
          )
          assert.strictEqual(partialErr.actual, "outside viewport")

          // Nested 2-level same-origin iframes (visible ratio = 0.5)
          yield* Expect.inViewport(Locator.css(".iframe-nested"), { ratio: 0.5 })
          const nestedErr = expectAssertionError(
            yield* Expect.inViewport(Locator.css(".iframe-nested"), { ratio: 0.6, timeout: "0 millis" }).pipe(
              Effect.flip
            )
          )
          assert.strictEqual(nestedErr.actual, "outside viewport")

          // Below-fold, hidden, and disconnected ancestor iframes are outside viewport
          for (const sel of [".iframe-below-fold", ".iframe-hidden", ".iframe-disconnected"]) {
            const err = expectAssertionError(
              yield* Expect.inViewport(Locator.css(sel), { timeout: "0 millis" }).pipe(Effect.flip)
            )
            assert.strictEqual(err.actual, "outside viewport")
          }

          // Cross-origin frameElement access throws SecurityError -> safely falls back to iframe's own viewport
          yield* Expect.inViewport(Locator.css(".iframe-cross-origin"), { ratio: 1 })

          // Valid boundary ratios 0 and 1 pass on fully visible element
          yield* Expect.inViewport(Locator.css(".ok"), { ratio: 0 })
          yield* Expect.inViewport(Locator.css(".ok"), { ratio: 1 })

          // Invalid ratios are validated lazily (no sync throw), fail immediately with EvaluationError
          // without invoking probes, and are NOT inverted by Expect.not
          const probesBeforeInvalid = probeInvocations
          for (const badRatio of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -0.1, 1.1]) {
            const lazyAssertion = Expect.inViewport(Locator.css(".ok"), { ratio: badRatio })
            assert.isTrue(Expect.isAssertion(lazyAssertion))
            const err = yield* lazyAssertion.pipe(expectBrowserReason("EvaluationError"))
            assert.include(err.message, "ratio")
            const notErr = yield* Expect.not(lazyAssertion).pipe(expectBrowserReason("EvaluationError"))
            assert.include(notErr.message, "ratio")
          }
          assert.strictEqual(probeInvocations, probesBeforeInvalid)
        }).pipe(Page.withIsolated(), Effect.provide(mock.layer))
      }))

    it.effect("honors browser-level defaultTimeout in Expect.* and Expect.not, and keeps 0ms + ambient negation guards working cleanly", () =>
      Effect.gen(function*() {
        const mock = yield* makeMockBrowser(
          (cmd) => {
            if (cmd.method !== "Runtime.callFunctionOn") return undefined
            const body = probeBody(String(cmd.params?.functionDeclaration ?? ""))
            const args = (cmd.params?.arguments as Array<{ value?: { selector?: string } }>) ?? []
            const selector = args[0]?.value?.selector
            if (body.includes("anyVisible")) {
              if (selector === ".always") return okObj({ count: 1, anyVisible: true })
              return okObj({ count: 0, anyVisible: false })
            }
            return undefined
          },
          { defaultTimeout: "120 millis" }
        )

        yield* Effect.gen(function*() {
          // 1. Expect.* falls back to browser-level defaultTimeout (120ms) when no explicit or ambient timeout is set
          const visFiber = yield* Expect.visible(Locator.css(".never")).pipe(Effect.flip, Effect.forkChild)
          yield* TestClock.adjust("130 millis")
          const visErr = expectAssertionError(yield* Fiber.join(visFiber))
          assert.strictEqual(visErr.duration, "120ms")

          // 2. Expect.not fast probe negation honors browser-level defaultTimeout (120ms)
          const notVisFiber = yield* Expect.not(Expect.visible(Locator.css(".always"))).pipe(
            Effect.flip,
            Effect.forkChild
          )
          yield* TestClock.adjust("130 millis")
          const notVisErr = expectAssertionError(yield* Fiber.join(notVisFiber))
          assert.strictEqual(notVisErr.duration, "120ms")

          // 3. Expect.not non-probe fallback honors browser-level defaultTimeout (120ms) AND guards hanging custom assertions
          const hangingCustom = Object.defineProperty(
            Effect.never,
            Expect.AssertionTypeId,
            { value: Expect.AssertionTypeId, enumerable: false }
          ) as unknown as Expect.Assertion<never, never>
          const hangFiber = yield* Expect.not(hangingCustom).pipe(Effect.flip, Effect.forkChild)
          yield* TestClock.adjust("130 millis")
          const hangErr = expectAssertionError(yield* Fiber.join(hangFiber))
          assert.strictEqual(hangErr.assertion, "Expect.not")
          assert.strictEqual(hangErr.duration, "120ms")

          // 4. Ambient Browser.withDefaultTimeout overrides browser-level defaultTimeout
          const ambientFiber = yield* Expect.visible(Locator.css(".never")).pipe(
            Browser.withDefaultTimeout("70 millis"),
            Effect.flip,
            Effect.forkChild
          )
          yield* TestClock.adjust("80 millis")
          const ambientErr = expectAssertionError(yield* Fiber.join(ambientFiber))
          assert.strictEqual(ambientErr.duration, "70ms")

          // 5. Explicit options.timeout overrides both ambient and browser-level defaultTimeout
          const explicitFiber = yield* Expect.visible(Locator.css(".never"), { timeout: "40 millis" }).pipe(
            Browser.withDefaultTimeout("70 millis"),
            Effect.flip,
            Effect.forkChild
          )
          yield* TestClock.adjust("50 millis")
          const explicitErr = expectAssertionError(yield* Fiber.join(explicitFiber))
          assert.strictEqual(explicitErr.duration, "40ms")

          // 6. { timeout: "0 millis" } works cleanly on async probes without clobbering inner RPCs
          yield* Expect.visible(Locator.css(".always"), { timeout: "0 millis" })
          yield* Expect.poll(
            Effect.yieldNow.pipe(Effect.as("ready")),
            (v) => v === "ready",
            { timeout: Duration.zero }
          )
        }).pipe(Page.withIsolated(), Effect.provide(mock.layer))
      }))

    it.effect("Expect.attributes and Expect.attribute cover real probe execution, booleans, __proto__, strictness, empty {}, and /g RegExp", () =>
      Effect.gen(function*() {
        const attrs = new Map<string, string>([
          ["data-state", "open"],
          ["aria-expanded", "true"],
          ["data-id", "item-42"],
          ["readonly", ""]
        ])
        const fakeEl = {
          getAttribute: (name: string) => attrs.has(name) ? attrs.get(name)! : null
        }
        const mock = yield* makeMockBrowser((cmd) => {
          if (cmd.method !== "Runtime.callFunctionOn") return undefined
          const decl = String(cmd.params?.functionDeclaration ?? "")
          if (decl.includes("document.title")) {
            return { result: { result: { type: "string", value: "Panel Demo" } } }
          }
          const args = (cmd.params?.arguments as Array<{ value?: unknown }>) ?? []
          const selector = String((args[0]?.value as { selector?: string } | undefined)?.selector ?? "")
          const extra = args.slice(1).map((a) => a.value)
          const els = selector === ".none"
            ? []
            : selector === ".multi"
            ? [fakeEl, fakeEl]
            : [fakeEl]
          const res = runEvaluateAllProbe(decl, els, extra)
          return okObj(res)
        })

        yield* Effect.gen(function*() {
          const el = Locator.css(".panel")
          const globalRe = /^item-\d+$/g
          globalRe.lastIndex = 5

          // Positive matches including empty-string boolean attribute (`readonly=""`), `/g` RegExp, `__proto__` absence, and empty `{}`
          yield* Expect.attributes(el, {
            "data-state": "open",
            "aria-expanded": true,
            readonly: true,
            "data-id": globalRe,
            disabled: false,
            "data-missing": null,
            ...Object.defineProperty({}, "__proto__", { value: false, enumerable: true })
          })
          assert.strictEqual(globalRe.lastIndex, 5)
          yield* Expect.attributes(el, {})
          yield* el.pipe(Expect.attributes({ "data-state": "open", disabled: false }))
          yield* Expect.not(Expect.attributes(el, { "data-state": "closed" }, { timeout: "0 millis" }))

          // Standalone Expect.attribute boolean support
          yield* Expect.attribute(el, "readonly", true)
          yield* Expect.attribute(el, "disabled", false)
          yield* Expect.not(Expect.attribute(el, "disabled", true, { timeout: "0 millis" }))

          // Empty `{}` formatting when negated fails cleanly without double space
          const emptyNegErr = expectAssertionError(
            yield* Expect.not(Expect.attributes(el, {}, { timeout: "0 millis" })).pipe(Effect.flip)
          )
          assert.strictEqual(emptyNegErr.expected, "attributes not matching {}")

          // Strictness (0 and >1 elements fail both positive and negated)
          const noneErr = expectAssertionError(
            yield* Expect.attributes(Locator.css(".none"), { "data-state": "open" }, { timeout: "0 millis" }).pipe(
              Effect.flip
            )
          )
          assert.include(noneErr.actual ?? "", "0 matching elements")
          const multiNegErr = expectAssertionError(
            yield* Expect.not(
              Expect.attributes(Locator.css(".multi"), { "data-state": "closed" }, { timeout: "0 millis" })
            ).pipe(Effect.flip)
          )
          assert.include(multiNegErr.actual ?? "", "2")

          // Fluent play.expect(locator).toHaveAttribute / .toHaveAttributes / .not.*
          yield* Effect.scoped(
            Effect.gen(function*() {
              const play = yield* Play.make()
              yield* play.expect(el).toHaveAttribute("data-state")
              yield* play.expect(el).toHaveAttribute("readonly")
              yield* play.expect(el).toHaveAttribute("data-state", "open")
              yield* play.expect(el).toHaveAttribute("data-id", /^item-\d+$/)
              yield* play.expect(el).toHaveAttribute("disabled", false)
              yield* play.expect(el).toHaveAttribute("disabled", null)
              yield* play.expect(el).not.toHaveAttribute("disabled", true, { timeout: "0 millis" })
              yield* play.expect(el).not.toHaveAttribute("data-state", "closed", { timeout: "0 millis" })
              yield* play.expect(el).toHaveAttributes({
                "data-state": "open",
                "aria-expanded": true,
                readonly: true,
                disabled: false
              })
              yield* play.expect(el).not.toHaveAttributes({ "data-state": "closed" }, { timeout: "0 millis" })
              yield* play.expect.title("Panel Demo")
              yield* play.expect.not.url(/never-matches/, { timeout: "0 millis" })
              yield* play.expect.not.title("Never Matches", { timeout: "0 millis" })

              // Verify toHaveAttribute("disabled") consistently reports Expect.attribute (not Expect.attributes)
              const missingAttrFail = yield* play.expect(el).toHaveAttribute("disabled", undefined, {
                timeout: "0 millis"
              }).pipe(Effect.flip)
              assert.isTrue(Play.isPlayError(missingAttrFail))
              assert.strictEqual(expectAssertionError(missingAttrFail.cause).assertion, "Expect.attribute")
            })
          )

          const failErr = expectAssertionError(
            yield* Expect.attributes(
              el,
              {
                "data-state": "closed",
                "aria-expanded": false,
                disabled: true,
                "data-id": /^other-/
              },
              { timeout: "0 millis" }
            ).pipe(Effect.flip)
          )
          assert.strictEqual(failErr.assertion, "Expect.attributes")
          assert.include(failErr.actual ?? "", "data-state:")
          assert.include(failErr.actual ?? "", "aria-expanded:")
          assert.include(failErr.actual ?? "", "disabled:")
          assert.include(failErr.actual ?? "", "data-id:")
        }).pipe(Page.withIsolated(), Effect.provide(mock.layer))
      }))
  })

  describe("Expect.poll effectful checks and Promise rejection", () => {
    class ExpectedThreshold extends Context.Service<ExpectedThreshold, number>()("test/ExpectedThreshold") {}

    it.effect("supports sync boolean/void, effectful boolean/void, service propagation, and sync|Effect union callbacks", () =>
      Effect.gen(function*() {
        // Sync boolean & void/throwing assert (data-first and data-last)
        let syncCount = 0
        const syncBoolFiber = yield* Expect.poll(
          Effect.sync(() => ++syncCount),
          (n) => n === 2,
          { interval: "25 millis", label: "sync-bool" }
        ).pipe(Effect.forkChild)
        yield* TestClock.adjust("25 millis")
        yield* Fiber.join(syncBoolFiber)
        assert.strictEqual(syncCount, 2)

        let syncAssertCount = 0
        const syncAssertFiber = yield* Effect.sync(() => ++syncAssertCount).pipe(
          Expect.poll((n) => {
            assert.strictEqual(n, 2)
          }, { interval: "25 millis" }),
          Effect.forkChild
        )
        yield* TestClock.adjust("25 millis")
        yield* Fiber.join(syncAssertFiber)
        assert.strictEqual(syncAssertCount, 2)

        const syncThrowErr = expectAssertionError(
          yield* Expect.poll(
            Effect.succeed(1),
            () => {
              throw new Error("sync assert failed")
            },
            { timeout: "0 millis" }
          ).pipe(Effect.flip)
        )
        assert.strictEqual(syncThrowErr.actual, "sync assert failed")
        assert.instanceOf(syncThrowErr.cause, Error)

        // Effectful boolean (retries false -> true; timeout omits cause)
        let effBoolCount = 0
        const effBoolFiber = yield* Expect.poll(
          Effect.sync(() => ++effBoolCount),
          (n) => Effect.map(ExpectedThreshold, (threshold) => n >= threshold),
          { interval: "25 millis", label: "eff-bool" }
        ).pipe(Effect.provideService(ExpectedThreshold, 3), Effect.forkChild)
        yield* TestClock.adjust("25 millis")
        yield* TestClock.adjust("25 millis")
        yield* Fiber.join(effBoolFiber)
        assert.strictEqual(effBoolCount, 3)

        const effBoolTimeout = expectAssertionError(
          yield* Effect.succeed({ count: 1 }).pipe(
            Expect.poll(() => Effect.succeed(false), { timeout: "0 millis", label: "eff-false" }),
            Effect.flip
          )
        )
        assert.strictEqual(effBoolTimeout.assertion, "eff-false")
        assert.strictEqual(effBoolTimeout.actual, "{\"count\":1}")
        assert.strictEqual(effBoolTimeout.cause, undefined)

        // Effectful void & data-last service propagation
        let voidChecked = false
        yield* Effect.succeed(7).pipe(
          Expect.poll((n) =>
            Effect.gen(function*() {
              const threshold = yield* ExpectedThreshold
              assert.strictEqual(n, threshold)
              voidChecked = true
            })
          ),
          Effect.provideService(ExpectedThreshold, 7)
        )
        assert.isTrue(voidChecked)

        // Conditional union sync | Effect callback across sync false, Effect.fail, Effect.succeed(true), and sync undefined
        let unionCount = 0
        const unionFiber = yield* Expect.poll(
          Effect.sync(() => ++unionCount),
          (n) => {
            if (n === 1) return false
            if (n === 2) return Effect.fail("not-ready-yet" as const)
            return Effect.map(ExpectedThreshold, (t) => n >= t)
          },
          { interval: "20 millis" }
        ).pipe(Effect.provideService(ExpectedThreshold, 3), Effect.forkChild)
        yield* TestClock.adjust("20 millis")
        yield* TestClock.adjust("20 millis")
        yield* Fiber.join(unionFiber)
        assert.strictEqual(unionCount, 3)

        yield* Expect.poll(
          Effect.succeed(0),
          (n) => {
            if (n === 0) return
            return Effect.asVoid(ExpectedThreshold)
          }
        ).pipe(Effect.provideService(ExpectedThreshold, 1))
      }))

    it.effect("retries effectful typed failures and defects with cause, propagates interruption and BrowserError semantics", () =>
      Effect.gen(function*() {
        // Effect.fail retries until success
        let failCalls = 0
        const failRecoverFiber = yield* Expect.poll(
          Effect.sync(() => ++failCalls),
          (n) => n < 3 ? Effect.fail(`attempt-${n}`) : Effect.void,
          { interval: "20 millis" }
        ).pipe(Effect.forkChild)
        yield* TestClock.adjust("20 millis")
        yield* TestClock.adjust("20 millis")
        yield* Fiber.join(failRecoverFiber)
        assert.strictEqual(failCalls, 3)

        // Effect.fail timeout preserves actual and cause
        const domainErr = new Error("order still pending")
        const failTimeoutFiber = yield* Expect.poll(
          Effect.succeed("pending"),
          () => Effect.fail(domainErr),
          { timeout: "60 millis", interval: "20 millis", label: "order-ready" }
        ).pipe(Effect.flip, Effect.forkChild)
        yield* TestClock.adjust("70 millis")
        const failTimeoutErr = expectAssertionError(yield* Fiber.join(failTimeoutFiber))
        assert.strictEqual(failTimeoutErr.assertion, "order-ready")
        assert.strictEqual(failTimeoutErr.actual, "order still pending")
        assert.strictEqual(failTimeoutErr.cause, domainErr)
        assert.strictEqual(failTimeoutErr.duration, "60ms")

        // String typed failure preserves string in actual and cause
        const strFailErr = expectAssertionError(
          yield* Expect.poll(
            Effect.succeed(1),
            () => Effect.fail("still-loading" as const),
            { timeout: "0 millis" }
          ).pipe(Effect.flip)
        )
        assert.strictEqual(strFailErr.actual, "still-loading")
        assert.strictEqual(strFailErr.cause, "still-loading")

        // SchemaError in check is treated as a retryable Mismatch (and counts as Mismatch under Expect.not)
        const schemaErr = Schema.decodeUnknownExit(Schema.Int)("bad").pipe(
          Exit.match({ onFailure: (c) => Cause.squash(c), onSuccess: () => undefined })
        )
        const schemaMismatch = expectAssertionError(
          yield* Expect.poll(Effect.succeed("bad"), () => Effect.fail(schemaErr), { timeout: "0 millis" }).pipe(
            Effect.flip
          )
        )
        assert.strictEqual(schemaMismatch.cause, schemaErr)
        yield* Expect.not(
          Expect.poll(Effect.succeed("bad"), () => Effect.fail(schemaErr), { timeout: "5 seconds" })
        )

        // Effectful defects (Effect.die and throw inside Effect.gen) retry until success and capture cause on timeout
        let defectCalls = 0
        const defectRecoverFiber = yield* Expect.poll(
          Effect.sync(() => ++defectCalls),
          (n) =>
            Effect.gen(function*() {
              assert.strictEqual(n, 3)
            }),
          { interval: "20 millis" }
        ).pipe(Effect.forkChild)
        yield* TestClock.adjust("20 millis")
        yield* TestClock.adjust("20 millis")
        yield* Fiber.join(defectRecoverFiber)
        assert.strictEqual(defectCalls, 3)

        const dieErr = new Error("effectful defect")
        const dieTimeoutErr = expectAssertionError(
          yield* Expect.poll(Effect.succeed(1), () => Effect.die(dieErr), { timeout: "0 millis" }).pipe(Effect.flip)
        )
        assert.strictEqual(dieTimeoutErr.actual, "effectful defect")
        assert.strictEqual(dieTimeoutErr.cause, dieErr)

        // Interruption inside check propagates immediately without retrying
        let interruptCalls = 0
        const interruptExit = yield* Effect.exit(
          Expect.poll(
            Effect.sync(() => ++interruptCalls),
            () => Effect.interrupt,
            { timeout: "5 seconds" }
          )
        )
        assert.isTrue(Exit.isFailure(interruptExit))
        if (Exit.isFailure(interruptExit)) {
          assert.isTrue(Cause.hasInterruptsOnly(interruptExit.cause))
        }
        assert.strictEqual(interruptCalls, 1)

        // External fiber interruption while check is suspended propagates immediately without retrying
        let extInterruptCalls = 0
        const entered = yield* Deferred.make<void>()
        const extFiber = yield* Expect.poll(
          Effect.sync(() => ++extInterruptCalls),
          () => Deferred.succeed(entered, undefined).pipe(Effect.andThen(Effect.never)),
          { timeout: "5 seconds" }
        ).pipe(Effect.forkChild)
        yield* Deferred.await(entered)
        yield* Fiber.interrupt(extFiber)
        const extExit = yield* Fiber.await(extFiber)
        assert.isTrue(Exit.isFailure(extExit))
        if (Exit.isFailure(extExit)) {
          assert.isTrue(Cause.hasInterruptsOnly(extExit.cause))
        }
        assert.strictEqual(extInterruptCalls, 1)

        // Hanging effectful check still honors poll timeout
        const hangFiber = yield* Expect.poll(
          Effect.succeed(1),
          () => Effect.never,
          { timeout: "60 millis", label: "hanging-check" }
        ).pipe(Effect.flip, Effect.forkChild)
        yield* TestClock.adjust("70 millis")
        const hangErr = expectAssertionError(yield* Fiber.join(hangFiber))
        assert.strictEqual(hangErr.assertion, "hanging-check")
        assert.strictEqual(hangErr.duration, "60ms")

        // Non-retryable BrowserError in check fails fast immediately and is NOT inverted by Expect.not
        const closedErr = new BrowserError.BrowserError({
          reason: new BrowserError.ClosedError({ target: "page" })
        })
        let closedCalls = 0
        const closedResult = yield* Expect.poll(
          Effect.sync(() => ++closedCalls),
          () => Effect.fail(closedErr),
          { timeout: "5 seconds" }
        ).pipe(Effect.flip)
        assert.strictEqual(closedResult, closedErr)
        assert.strictEqual(closedCalls, 1)

        let negClosedCalls = 0
        const negClosedResult = yield* Expect.not(
          Expect.poll(
            Effect.sync(() => ++negClosedCalls),
            () => Effect.fail(closedErr),
            { timeout: "5 seconds" }
          )
        ).pipe(Effect.flip)
        assert.strictEqual(negClosedResult, closedErr)
        assert.strictEqual(negClosedCalls, 1)

        // Retryable BrowserError in check retries in positive mode and does NOT falsely pass under Expect.not
        const transientErr = new BrowserError.BrowserError({
          reason: new BrowserError.ProtocolError({
            method: "Runtime.callFunctionOn",
            description: "Cannot find context with specified id"
          })
        })
        let transientCalls = 0
        const transientFiber = yield* Expect.poll(
          Effect.sync(() => ++transientCalls),
          (n) => n < 3 ? Effect.fail(transientErr) : Effect.succeed(true),
          { interval: "20 millis", timeout: "1 second" }
        ).pipe(Effect.forkChild)
        yield* TestClock.adjust("20 millis")
        yield* TestClock.adjust("20 millis")
        yield* Fiber.join(transientFiber)
        assert.strictEqual(transientCalls, 3)

        const negTransientFiber = yield* Expect.not(
          Expect.poll(
            Effect.succeed(1),
            () => Effect.fail(transientErr),
            { interval: "20 millis", timeout: "50 millis" }
          )
        ).pipe(Effect.flip, Effect.forkChild)
        yield* TestClock.adjust("60 millis")
        const negTransientErr = expectAssertionError(yield* Fiber.join(negTransientFiber))
        assert.strictEqual(negTransientErr.assertion, "Expect.not(Expect.poll)")
        assert.strictEqual(negTransientErr.cause, transientErr)

        // Multi-failure Causes inspect all Fail reasons (non-retryable BrowserError beats earlier mismatch/retryable/defect)
        let multiClosedCalls = 0
        const multiClosed = yield* Expect.poll(
          Effect.sync(() => ++multiClosedCalls),
          () => Effect.failCause(Cause.combine(Cause.fail("other" as const), Cause.fail(closedErr))),
          { timeout: "5 seconds" }
        ).pipe(Effect.flip)
        assert.strictEqual(multiClosed, closedErr)
        assert.strictEqual(multiClosedCalls, 1)

        let multiNegClosedCalls = 0
        const multiNegClosed = yield* Expect.not(
          Expect.poll(
            Effect.sync(() => ++multiNegClosedCalls),
            () => Effect.failCause(Cause.combine(Cause.fail("other" as const), Cause.fail(closedErr))),
            { timeout: "5 seconds" }
          )
        ).pipe(Effect.flip)
        assert.strictEqual(multiNegClosed, closedErr)
        assert.strictEqual(multiNegClosedCalls, 1)

        let multiTransientThenClosedCalls = 0
        const multiTransientThenClosed = yield* Expect.poll(
          Effect.sync(() => ++multiTransientThenClosedCalls),
          () => Effect.failCause(Cause.combine(Cause.fail(transientErr), Cause.fail(closedErr))),
          { timeout: "5 seconds" }
        ).pipe(Effect.flip)
        assert.strictEqual(multiTransientThenClosed, closedErr)
        assert.strictEqual(multiTransientThenClosedCalls, 1)

        let multiDieThenClosedCalls = 0
        const multiDieThenClosed = yield* Expect.poll(
          Effect.sync(() => ++multiDieThenClosedCalls),
          () => Effect.failCause(Cause.combine(Cause.die(new Error("defect")), Cause.fail(closedErr))),
          { timeout: "5 seconds" }
        ).pipe(Effect.flip)
        assert.strictEqual(multiDieThenClosed, closedErr)
        assert.strictEqual(multiDieThenClosedCalls, 1)

        const multiNegTransientFiber = yield* Expect.not(
          Expect.poll(
            Effect.succeed(1),
            () => Effect.failCause(Cause.combine(Cause.fail("other" as const), Cause.fail(transientErr))),
            { interval: "20 millis", timeout: "50 millis" }
          )
        ).pipe(Effect.flip, Effect.forkChild)
        yield* TestClock.adjust("60 millis")
        const multiNegTransientErr = expectAssertionError(yield* Fiber.join(multiNegTransientFiber))
        assert.strictEqual(multiNegTransientErr.assertion, "Expect.not(Expect.poll)")
        assert.strictEqual(multiNegTransientErr.cause, transientErr)
      }))

    it.effect("preserves Expect.not semantics and NegationRef isolation for effectful Expect.poll checks", () =>
      Effect.gen(function*() {
        let bannerChecks = 0
        const mock = yield* makeMockBrowser((cmd) => {
          if (cmd.method !== "Runtime.callFunctionOn") return undefined
          const body = probeBody(String(cmd.params?.functionDeclaration ?? ""))
          const args = (cmd.params?.arguments as Array<{ value?: { selector?: string } }>) ?? []
          const selector = args[0]?.value?.selector
          if (body.includes("anyVisible")) {
            if (selector === ".banner") {
              bannerChecks++
              return okObj({ count: 1, anyVisible: bannerChecks === 1 })
            }
            if (selector === ".always-hidden") {
              return okObj({ count: 1, anyVisible: false })
            }
          }
          return undefined
        })

        yield* Effect.gen(function*() {
          // Effect.succeed(true) -> Effect.succeed(false)
          let boolCalls = 0
          const boolNegFiber = yield* Expect.not(
            Expect.poll(
              Effect.sync(() => ++boolCalls),
              (n) => Effect.succeed(n === 1),
              { timeout: "5 seconds", interval: "25 millis" }
            )
          ).pipe(Effect.forkChild)
          yield* TestClock.adjust("25 millis")
          yield* Fiber.join(boolNegFiber)
          assert.strictEqual(boolCalls, 2)

          // Effect.void -> Effect.fail passes under Expect.not
          let failCalls = 0
          const failNegFiber = yield* Expect.not(
            Expect.poll(
              Effect.sync(() => ++failCalls),
              (n) => n === 1 ? Effect.void : Effect.fail("no-longer-holds"),
              { timeout: "5 seconds", interval: "25 millis" }
            )
          ).pipe(Effect.forkChild)
          yield* TestClock.adjust("25 millis")
          yield* Fiber.join(failNegFiber)
          assert.strictEqual(failCalls, 2)

          // Effect.void -> Effect.die passes under Expect.not
          yield* Expect.not(
            Expect.poll(Effect.succeed(1), () => Effect.die(new Error("boom")), { timeout: "5 seconds" })
          )

          // NegationRef isolation: inner Expect.visible runs in positive mode (not double-negated!)
          const isolatedFiber = yield* Expect.not(
            Expect.poll(
              Effect.succeed(".banner"),
              (sel) => Expect.visible(Locator.css(sel), { timeout: "0 millis" }),
              { timeout: "5 seconds", interval: "25 millis", label: "banner-visible" }
            )
          ).pipe(Effect.forkChild)
          yield* TestClock.adjust("25 millis")
          yield* Fiber.join(isolatedFiber)
          assert.strictEqual(bannerChecks, 2)

          // Inner Expect.not inside effectful check remains negated
          const innerNegErr = expectAssertionError(
            yield* Expect.not(
              Expect.poll(
                Effect.succeed(".always-hidden"),
                (sel) => Expect.not(Expect.visible(Locator.css(sel), { timeout: "0 millis" })),
                { timeout: "0 millis", label: "hidden-check" }
              )
            ).pipe(Effect.flip)
          )
          assert.strictEqual(innerNegErr.assertion, "Expect.not(hidden-check)")
          assert.strictEqual(innerNegErr.expected, "polled check not to pass")
        }).pipe(Page.withIsolated(), Effect.provide(mock.layer))
      }))

    it.effect("fails fast on Promise/thenable returns without retrying, inverting, or unhandled rejections", () =>
      Effect.gen(function*() {
        const expectedMessages = new Set([
          "async boom",
          "direct reject",
          "thenable boom",
          "hostile then",
          "inner reject",
          "getter error"
        ])
        const unhandled: Array<unknown> = []
        yield* Effect.acquireRelease(
          Effect.sync(() => {
            const onUnhandled = (reason: unknown) => {
              if (reason instanceof Error && expectedMessages.has(reason.message)) {
                unhandled.push(reason)
              }
            }
            process.on("unhandledRejection", onUnhandled)
            return onUnhandled
          }),
          (onUnhandled) =>
            Effect.sync(() => {
              process.off("unhandledRejection", onUnhandled)
            })
        )

        const assertPromiseDefect = Effect.fnUntraced(function*(
          effect: Effect.Effect<void, unknown>,
          expectedAttempts: () => number
        ) {
          const exit = yield* Effect.exit(effect)
          assert.isTrue(Exit.isFailure(exit))
          if (Exit.isFailure(exit)) {
            assert.isTrue(Cause.hasDies(exit.cause))
            const defect = Cause.squash(exit.cause)
            assert.instanceOf(defect, TypeError)
            assert.include(defect.message, "must not return a Promise")
          }
          assert.strictEqual(expectedAttempts(), 1)
        })

        yield* Effect.gen(function*() {
          // 1. async returning resolved boolean
          let a1 = 0
          yield* assertPromiseDefect(
            Expect.poll(
              Effect.sync(() => ++a1),
              (async () => true) as unknown as (n: number) => boolean,
              { timeout: "5 seconds" }
            ),
            () => a1
          )

          // 2. async throwing (rejected Promise)
          let a2 = 0
          yield* assertPromiseDefect(
            Expect.poll(
              Effect.sync(() => ++a2),
              (async () => {
                throw new Error("async boom")
              }) as unknown as (n: number) => void,
              { timeout: "5 seconds" }
            ),
            () => a2
          )

          // 3. Direct Promise.reject
          let a3 = 0
          yield* assertPromiseDefect(
            Expect.poll(
              Effect.sync(() => ++a3),
              (() => Promise.reject(new Error("direct reject"))) as unknown as (n: number) => void,
              { timeout: "5 seconds" }
            ),
            () => a3
          )

          // 4. Custom thenable reads `.then` once and suppresses rejection
          let a4 = 0
          let thenGetterReads = 0
          yield* assertPromiseDefect(
            Expect.poll(
              Effect.sync(() => ++a4),
              (() => ({
                // oxlint-disable-next-line unicorn/no-thenable -- testing thenable rejection
                get then() {
                  thenGetterReads++
                  return (_onOk: unknown, onErr: (reason: unknown) => void) => {
                    onErr(new Error("thenable boom"))
                  }
                }
              })) as unknown as (n: number) => void,
              { timeout: "5 seconds" }
            ),
            () => a4
          )
          assert.strictEqual(thenGetterReads, 1)

          // 5. Hostile thenable whose `.then` throws synchronously
          let a5 = 0
          yield* assertPromiseDefect(
            Expect.poll(
              Effect.sync(() => ++a5),
              (() => ({
                // oxlint-disable-next-line unicorn/no-thenable -- testing thenable rejection
                then() {
                  throw new Error("hostile then")
                }
              })) as unknown as (n: number) => void,
              { timeout: "5 seconds" }
            ),
            () => a5
          )

          // 6. Callable function thenable
          let a6 = 0
          yield* assertPromiseDefect(
            Expect.poll(
              Effect.sync(() => ++a6),
              // oxlint-disable-next-line unicorn/no-thenable -- testing thenable rejection
              (() => Object.assign(() => {}, { then: () => {} })) as unknown as (n: number) => void,
              { timeout: "5 seconds" }
            ),
            () => a6
          )

          // 7. Effect succeeding with resolved Promise
          let a7 = 0
          yield* assertPromiseDefect(
            Expect.poll(
              Effect.sync(() => ++a7),
              // @effect-diagnostics-next-line promiseInEffectSuccess:off intentionally testing runtime Promise rejection
              (() => Effect.succeed(Promise.resolve(true))) as unknown as (n: number) => Effect.Effect<boolean>,
              { timeout: "5 seconds" }
            ),
            () => a7
          )

          // 8. Effect succeeding with rejected Promise
          let a8 = 0
          yield* assertPromiseDefect(
            Expect.poll(
              Effect.sync(() => ++a8),
              // @effect-diagnostics-next-line promiseInEffectSuccess:off intentionally testing runtime Promise rejection
              (() => Effect.succeed(Promise.reject(new Error("inner reject")))) as unknown as (
                n: number
              ) => Effect.Effect<void>,
              { timeout: "5 seconds" }
            ),
            () => a8
          )

          // 9. Expect.not does NOT invert Promise defect into a pass
          let a9 = 0
          yield* assertPromiseDefect(
            Expect.not(
              Expect.poll(
                Effect.sync(() => ++a9),
                (async () => true) as unknown as (n: number) => boolean,
                { timeout: "5 seconds" }
              )
            ),
            () => a9
          )

          // 10. Non-thenable `{ then: 123 }` and throwing `.then` getter do not raise unhandled errors
          // oxlint-disable-next-line unicorn/no-thenable -- testing non-callable then property
          yield* Expect.poll(Effect.succeed(1), (() => ({ then: 123 })) as unknown as (n: number) => void)
          yield* Expect.poll(
            Effect.succeed(1),
            (() => ({
              // oxlint-disable-next-line unicorn/no-thenable -- testing throwing then getter
              get then() {
                throw new Error("getter error")
              }
            })) as unknown as (n: number) => void
          )

          // Flush microtasks/turn so any unhandledRejection would have fired
          yield* Effect.promise(() => new Promise<void>((resolve) => setImmediate(resolve)))
          assert.deepStrictEqual(unhandled, [])
        })
      }))

    it.effect("supports effectful checks, Page/Frame elimination, and Promise rejection in play.expect.poll", () =>
      Effect.gen(function*() {
        let countCalls = 0
        const mock = yield* makeMockBrowser((cmd) => {
          if (cmd.method !== "Runtime.callFunctionOn") return undefined
          const decl = String(cmd.params?.functionDeclaration ?? "")
          if (decl.includes("document.title")) {
            return okStr("Orders")
          }
          if (decl.includes("els.length")) {
            countCalls++
            return { result: { result: { type: "number", value: countCalls >= 2 ? 3 : 1 } } }
          }
          return undefined
        })

        const expectedMessages = new Set(["play async boom", "play inner reject"])
        const unhandled: Array<unknown> = []
        yield* Effect.acquireRelease(
          Effect.sync(() => {
            const onUnhandled = (reason: unknown) => {
              if (reason instanceof Error && expectedMessages.has(reason.message)) {
                unhandled.push(reason)
              }
            }
            process.on("unhandledRejection", onUnhandled)
            return onUnhandled
          }),
          (onUnhandled) =>
            Effect.sync(() => {
              process.off("unhandledRejection", onUnhandled)
            })
        )

        yield* Effect.gen(function*() {
          const play = yield* Play.make()

          // Effectful check using Page.title, Locator.count (Frame), and custom ExpectedThreshold service
          const fiber = yield* play.expect.poll(
            Effect.succeed("Orders"),
            (expectedTitle) =>
              Effect.gen(function*() {
                const title = yield* Page.title
                const items = yield* Locator.count(Locator.css(".row"))
                const threshold = yield* ExpectedThreshold
                return title === expectedTitle && items >= threshold
              }),
            { interval: "25 millis", label: "orders-ready" }
          ).pipe(Effect.provideService(ExpectedThreshold, 3), Effect.forkChild)
          yield* TestClock.adjust("25 millis")
          yield* Fiber.join(fiber)
          assert.strictEqual(countCalls, 2)

          // Union sync | Effect callback on play.expect.poll
          let unionStep = 0
          const unionFiber = yield* play.expect.poll(
            Effect.sync(() => ++unionStep),
            (n) => n === 1 ? false : Page.title.pipe(Effect.map((t) => t === "Orders")),
            { interval: "20 millis" }
          ).pipe(Effect.forkChild)
          yield* TestClock.adjust("20 millis")
          yield* Fiber.join(unionFiber)
          assert.strictEqual(unionStep, 2)

          // Effect.fail timeout wraps AssertionError + cause inside PlayError with step label
          const innerErr = new Error("still syncing")
          const failFiber = yield* play.expect.poll(
            Effect.succeed("sync"),
            () => Effect.fail(innerErr),
            { timeout: "40 millis", interval: "20 millis", label: "sync-done" }
          ).pipe(Effect.flip, Effect.forkChild)
          yield* TestClock.adjust("50 millis")
          const playFail = yield* Fiber.join(failFiber)
          assert.isTrue(Play.isPlayError(playFail))
          assert.strictEqual(playFail.stepLabel, "sync-done")
          const assertionErr = expectAssertionError(playFail.cause)
          assert.strictEqual(assertionErr.cause, innerErr)

          // Non-retryable BrowserError in check fails fast on attempt 1 wrapped in PlayError
          const closedErr = new BrowserError.BrowserError({
            reason: new BrowserError.ClosedError({ target: "page" })
          })
          let closedAttempts = 0
          const closedFail = yield* play.expect.poll(
            Effect.sync(() => ++closedAttempts),
            () => Effect.fail(closedErr),
            { timeout: "5 seconds" }
          ).pipe(Effect.flip)
          assert.isTrue(Play.isPlayError(closedFail))
          assert.strictEqual(closedFail.cause, closedErr)
          assert.strictEqual(closedAttempts, 1)

          // Interruption propagates cleanly (not wrapped in PlayError)
          let intAttempts = 0
          const intExit = yield* Effect.exit(
            play.expect.poll(Effect.sync(() => ++intAttempts), () => Effect.interrupt, { timeout: "5 seconds" })
          )
          assert.isTrue(Exit.isFailure(intExit))
          if (Exit.isFailure(intExit)) {
            assert.isTrue(Cause.hasInterruptsOnly(intExit.cause))
          }
          assert.strictEqual(intAttempts, 1)

          // Promise / Effect<Promise> fails fast on attempt 1 wrapped in PlayError with TypeError cause & no unhandled rejection
          let asyncAttempts = 0
          const asyncFail = yield* play.expect.poll(
            Effect.sync(() => ++asyncAttempts),
            (async () => {
              throw new Error("play async boom")
            }) as unknown as (n: number) => void,
            { timeout: "5 seconds" }
          ).pipe(Effect.flip)
          assert.isTrue(Play.isPlayError(asyncFail))
          assert.instanceOf(asyncFail.cause, TypeError)
          assert.include(asyncFail.cause.message, "must not return a Promise")
          assert.strictEqual(asyncAttempts, 1)

          let innerPromiseAttempts = 0
          const innerPromiseFail = yield* play.expect.poll(
            Effect.sync(() => ++innerPromiseAttempts),
            // @effect-diagnostics-next-line promiseInEffectSuccess:off intentionally testing runtime Promise rejection
            (() => Effect.succeed(Promise.reject(new Error("play inner reject")))) as unknown as (
              n: number
            ) => Effect.Effect<void>,
            { timeout: "5 seconds" }
          ).pipe(Effect.flip)
          assert.isTrue(Play.isPlayError(innerPromiseFail))
          assert.instanceOf(innerPromiseFail.cause, TypeError)
          assert.strictEqual(innerPromiseAttempts, 1)

          yield* Effect.promise(() => new Promise<void>((resolve) => setImmediate(resolve)))
          assert.deepStrictEqual(unhandled, [])
        }).pipe(
          Effect.scoped,
          Page.withIsolated(),
          Effect.provide(mock.layer)
        )
      }))

    it.effect("resolves Expect.not(Expect.all) single-shot, overrides shorter DefaultTimeout, and rejects throwing count/url predicates under Expect.not", () =>
      Effect.gen(function*() {
        const mock = yield* makeMockBrowser((cmd) => {
          if (cmd.method === "Runtime.callFunctionOn") {
            const args = (cmd.params?.arguments as Array<{ value?: { selector?: string } }>) ?? []
            const sel = args[0]?.value?.selector
            if (sel === ".present") return { result: { result: { type: "number", value: 1 } } }
            if (sel === ".missing") return { result: { result: { type: "number", value: 0 } } }
          }
          if (cmd.method === "Page.getFrameTree") {
            return {
              result: {
                frameTree: {
                  frame: {
                    id: "target-1",
                    loaderId: "l1",
                    url: "https://app.test/items",
                    domainAndRegistry: "app.test"
                  }
                }
              }
            }
          }
          return undefined
        })

        yield* Effect.gen(function*() {
          // 1. Expect.not(Expect.all(...)) passes immediately even when outer timeout < inner timeout
          yield* Expect.not(
            Expect.all(
              Expect.attached(Locator.css(".present"), { timeout: "10 seconds" }),
              Expect.attached(Locator.css(".missing"), { timeout: "10 seconds" })
            ),
            { timeout: "200 millis" }
          )

          // 2. Explicit { timeout } overrides a shorter ambient Browser.DefaultTimeout for inner probe
          let observedTimeout: Duration.Duration | undefined = undefined
          yield* Expect.poll(
            Effect.map(Browser.DefaultTimeout, (t) => {
              observedTimeout = t
              return true
            }),
            (ok) => ok,
            { timeout: "10 seconds" }
          ).pipe(Browser.withDefaultTimeout("1 second"))
          assert.isDefined(observedTimeout)
          assert.strictEqual(Duration.toMillis(observedTimeout!), 10_000)

          // 2b. Explicit { timeout: "0 millis" } preserves ambient DefaultTimeout so single-shot probe can complete
          let zeroObservedTimeout: Duration.Duration | undefined = undefined
          yield* Expect.poll(
            Effect.map(Browser.DefaultTimeout, (t) => {
              zeroObservedTimeout = t
              return true
            }),
            (ok) => ok,
            { timeout: "0 millis" }
          ).pipe(Browser.withDefaultTimeout("1 second"))
          assert.isDefined(zeroObservedTimeout)
          assert.strictEqual(Duration.toMillis(zeroObservedTimeout!), 1_000)

          // 3. Throwing predicates in Expect.count and Expect.url do NOT falsely pass under Expect.not
          const countErr = yield* Expect.not(
            Expect.count(Locator.css(".present"), () => {
              throw new ReferenceError("count predicate bug")
            }),
            { timeout: "0 millis" }
          ).pipe(Effect.flip)
          assert.isTrue(Expect.isAssertionError(countErr))
          if (Expect.isAssertionError(countErr)) {
            assert.include(countErr.actual ?? "", "count predicate bug")
          }

          const urlErr = yield* Expect.not(
            Expect.url(() => {
              throw new ReferenceError("url predicate bug")
            }),
            { timeout: "0 millis" }
          ).pipe(Effect.flip)
          assert.isTrue(Expect.isAssertionError(urlErr))
          if (Expect.isAssertionError(urlErr)) {
            assert.include(urlErr.actual ?? "", "url predicate bug")
          }
        }).pipe(Page.withIsolated(), Effect.provide(mock.layer))
      }))
  })
})
