import {
  Browser,
  BrowserContext,
  BrowserError,
  BrowserPool,
  Chromium,
  Dialog,
  Frame,
  Intercept,
  Keyboard,
  Locator,
  Page
} from "ibsen"
import { Dialogs, Expect, Network, Play } from "ibsen/testing"
import { assert, describe, it, layer } from "@effect/vitest"
import {
  Cause,
  Context,
  Deferred,
  Duration,
  Effect,
  Exit,
  Fiber,
  Inspectable,
  Layer,
  Option,
  Redacted,
  Schema,
  SchemaTransformation
} from "effect"
import { CdpClient, CdpTransport } from "@ibsen/cdp"
import * as TestClock from "effect/testing/TestClock"
import { makeMockBrowser } from "./fixtures.ts"

class ApiToken extends Context.Service<ApiToken, string>()("test/PlayApiToken") {}
class DecoderConfig extends Context.Service<DecoderConfig, { readonly prefix: string }>()("test/DecoderConfig") {}
class DialogPolicy extends Context.Service<DialogPolicy, string>()("test/DialogPolicy") {}

const OrderPayload = Schema.Struct({
  coupon: Schema.String,
  quantity: Schema.Int
})

const BoardSchema = Schema.Struct({
  count: Schema.Int,
  status: Schema.String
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

const ContextualPayload = Schema.Struct({
  code: PrefixedString
})

const decodeBase64Utf8 = (b64: unknown): string =>
  new TextDecoder().decode(Uint8Array.from(atob(String(b64)), (c) => c.charCodeAt(0)))

const okObj = (value: unknown) => ({ result: { result: { type: "object", value } } })
const okNum = (value: number) => ({ result: { result: { type: "number", value } } })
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

const makeNavAndContentHandler = (
  extra?: (
    cmd: {
      readonly id: number
      readonly method: string
      readonly params?: Record<string, unknown> | undefined
      readonly sessionId?: string | undefined
    },
    pushEvent: (method: string, params?: Record<string, unknown>, sessionId?: string) => void
  ) =>
    | { readonly result: Record<string, unknown> }
    | { readonly error: { readonly code: number; readonly message: string } }
    | undefined
) =>
(
  cmd: {
    readonly id: number
    readonly method: string
    readonly params?: Record<string, unknown> | undefined
    readonly sessionId?: string | undefined
  },
  pushEvent: (method: string, params?: Record<string, unknown>, sessionId?: string) => void
) => {
  const handled = extra?.(cmd, pushEvent)
  if (handled !== undefined) return handled
  if (cmd.method === "Page.navigate") {
    const frameId = String(cmd.params?.frameId ?? "target-1")
    const url = String(cmd.params?.url ?? "about:blank")
    const loaderId = `loader-${cmd.id}`
    queueMicrotask(() => {
      pushEvent("Page.frameNavigated", { frame: { id: frameId, url, name: "" } }, cmd.sessionId)
      pushEvent("Page.lifecycleEvent", { frameId, loaderId, name: "DOMContentLoaded", timestamp: 1 }, cmd.sessionId)
      pushEvent("Page.lifecycleEvent", { frameId, loaderId, name: "load", timestamp: 2 }, cmd.sessionId)
    })
    return { result: { frameId, loaderId } }
  }
  if (cmd.method === "Page.setDocumentContent") {
    const frameId = String(cmd.params?.frameId ?? "target-1")
    queueMicrotask(() => {
      pushEvent(
        "Page.lifecycleEvent",
        { frameId, loaderId: "content", name: "DOMContentLoaded", timestamp: 1 },
        cmd.sessionId
      )
      pushEvent("Page.lifecycleEvent", { frameId, loaderId: "content", name: "load", timestamp: 2 }, cmd.sessionId)
    })
    return { result: {} }
  }
  return undefined
}

describe("ibsen/testing", () => {
  describe("Expect", () => {
    it.effect("covers visibility, presence, count, and element state assertions with atomic probes", () =>
      Effect.gen(function*() {
        let bannerVisCalls = 0
        let spinnerVisCalls = 0
        let detachCountCalls = 0
        let listCountCalls = 0
        let enabledCalls = 0
        let checkedCalls = 0
        let focusedCalls = 0

        const mock = yield* makeMockBrowser((cmd) => {
          if (cmd.method !== "Runtime.callFunctionOn") return undefined
          const decl = String(cmd.params?.functionDeclaration ?? "")
          const body = probeBody(decl)
          const args = (cmd.params?.arguments as Array<{ value?: { selector?: string } }>) ?? []
          const selector = args[0]?.value?.selector

          // Atomic visibility probe (Expect.visible / Expect.hidden)
          if (body.includes("anyVisible")) {
            if (selector === ".banner") {
              bannerVisCalls++
              return okObj({ count: 1, anyVisible: bannerVisCalls >= 2 })
            }
            if (selector === ".spinner") {
              spinnerVisCalls++
              return okObj({ count: 1, anyVisible: spinnerVisCalls === 1 })
            }
            if (selector === ".missing") {
              return okObj({ count: 0, anyVisible: false })
            }
            if (selector === ".duplicate-vis") {
              return okObj({ count: 2, anyVisible: true })
            }
            if (selector === ".multi-hidden") {
              return okObj({ count: 3, anyVisible: false })
            }
            if (selector === ".always-vis") {
              return okObj({ count: 1, anyVisible: true })
            }
            return okObj({ count: 1, anyVisible: false })
          }

          // Locator.count (Expect.attached / Expect.detached / Expect.count)
          if (decl.includes("return resolve(document, spec).length;")) {
            if (selector === ".single") return okNum(1)
            if (selector === ".many") return okNum(3)
            if (selector === ".none") return okNum(0)
            if (selector === ".detaching") {
              detachCountCalls++
              return okNum(detachCountCalls < 3 ? 1 : 0)
            }
            if (selector === ".growing") {
              listCountCalls++
              return okNum(listCountCalls < 2 ? 1 : 3)
            }
            return okNum(0)
          }

          // Atomic probeDisabled (Expect.enabled / Expect.disabled)
          if (body.includes("aria-disabled")) {
            if (selector === ".missing") return okObj({ status: "none" })
            if (selector === ".duplicate") return okObj({ status: "multiple", count: 2 })
            if (selector === ".enabling") {
              enabledCalls++
              return okObj({ status: "ok", value: enabledCalls < 2 })
            }
            if (selector === ".btn-disabled") return okObj({ status: "ok", value: true })
            return okObj({ status: "ok", value: false })
          }

          // Atomic probeChecked (Expect.checked / Expect.unchecked)
          if (body.includes("aria-checked")) {
            if (selector === ".missing") return okObj({ status: "none" })
            if (selector === ".duplicate") return okObj({ status: "multiple", count: 3 })
            if (selector === ".toggle") {
              checkedCalls++
              return okObj({ status: "ok", value: checkedCalls >= 2 })
            }
            if (selector === ".chk-off") return okObj({ status: "ok", value: false })
            return okObj({ status: "ok", value: true })
          }

          // Atomic probeFocused (Expect.focused)
          if (body.includes("activeElement")) {
            if (selector === ".missing") return okObj({ status: "none" })
            if (selector === ".duplicate") return okObj({ status: "multiple", count: 2 })
            if (selector === ".focusing") {
              focusedCalls++
              return okObj({ status: "ok", value: focusedCalls >= 2 })
            }
            return okObj({ status: "ok", value: false })
          }

          return undefined
        })

        yield* Effect.gen(function*() {
          // visible: polls until visible
          const visFiber = yield* Expect.visible(Locator.css(".banner")).pipe(Effect.forkChild)
          yield* TestClock.adjust("50 millis")
          yield* Fiber.join(visFiber)
          assert.strictEqual(bannerVisCalls, 2)

          // visible: 0 elements fails with Mismatch
          const vis0Fiber = yield* Expect.visible(Locator.css(".missing"), { timeout: "50 millis" }).pipe(
            Effect.flip,
            Effect.forkChild
          )
          yield* TestClock.adjust("60 millis")
          const vis0Err = expectAssertionError(yield* Fiber.join(vis0Fiber))
          assert.strictEqual(vis0Err.actual, "hidden or not found")

          // visible: >1 elements fails with strict-mode violation
          const visDupFiber = yield* Expect.visible(Locator.css(".duplicate-vis"), { timeout: "50 millis" }).pipe(
            Effect.flip,
            Effect.forkChild
          )
          yield* TestClock.adjust("60 millis")
          const visDupErr = expectAssertionError(yield* Fiber.join(visDupFiber))
          assert.include(visDupErr.actual ?? "", "strict mode violation")

          // hidden: 0 elements passes, multiple all-hidden passes, polls visible -> hidden, timeout failure
          yield* Locator.css(".missing").pipe(Expect.hidden)
          yield* Expect.hidden(Locator.css(".multi-hidden"))
          const hidFiber = yield* Locator.css(".spinner").pipe(Expect.hidden(), Effect.forkChild)
          yield* TestClock.adjust("50 millis")
          yield* Fiber.join(hidFiber)
          assert.strictEqual(spinnerVisCalls, 2)

          const hidFailFiber = yield* Expect.hidden(Locator.css(".always-vis"), { timeout: "50 millis" }).pipe(
            Effect.flip,
            Effect.forkChild
          )
          yield* TestClock.adjust("60 millis")
          const hidFailErr = expectAssertionError(yield* Fiber.join(hidFailFiber))
          assert.strictEqual(hidFailErr.actual, "visible")

          // attached (1 & >1) and detached (0, polling 1 -> 0, timeout failure)
          yield* Expect.attached(Locator.css(".single"))
          yield* Locator.css(".many").pipe(Expect.attached)
          yield* Expect.detached(Locator.css(".none"))

          const detachFiber = yield* Locator.css(".detaching").pipe(Expect.detached(), Effect.forkChild)
          yield* TestClock.adjust("50 millis")
          yield* TestClock.adjust("50 millis")
          yield* Fiber.join(detachFiber)
          assert.strictEqual(detachCountCalls, 3)

          const detachFailFiber = yield* Expect.detached(Locator.css(".single"), { timeout: "50 millis" }).pipe(
            Effect.flip,
            Effect.forkChild
          )
          yield* TestClock.adjust("60 millis")
          const detachFailErr = expectAssertionError(yield* Fiber.join(detachFailFiber))
          assert.strictEqual(detachFailErr.actual, "1 matching element")

          // count: exact number, predicate polling, predicate throw, and mismatch failure
          yield* Expect.count(Locator.css(".many"), 3)
          const countFiber = yield* Locator.css(".growing").pipe(
            Expect.count((n) => n >= 2),
            Effect.forkChild
          )
          yield* TestClock.adjust("50 millis")
          yield* Fiber.join(countFiber)
          assert.strictEqual(listCountCalls, 2)

          const countThrowFiber = yield* Expect.count(
            Locator.css(".many"),
            () => {
              throw new Error("bad predicate")
            },
            { timeout: "50 millis" }
          ).pipe(Effect.flip, Effect.forkChild)
          yield* TestClock.adjust("60 millis")
          const countThrowErr = expectAssertionError(yield* Fiber.join(countThrowFiber))
          assert.include(countThrowErr.actual ?? "", "bad predicate")
          assert.instanceOf(countThrowErr.cause, Error)

          // enabled / disabled / checked / unchecked / focused
          const enFiber = yield* Locator.css(".enabling").pipe(Expect.enabled(), Effect.forkChild)
          yield* TestClock.adjust("50 millis")
          yield* Fiber.join(enFiber)
          yield* Locator.css(".btn-disabled").pipe(Expect.disabled)

          const chkFiber = yield* Expect.checked(Locator.css(".toggle")).pipe(Effect.forkChild)
          yield* TestClock.adjust("50 millis")
          yield* Fiber.join(chkFiber)
          yield* Locator.css(".chk-off").pipe(Expect.unchecked)

          const focFiber = yield* Locator.css(".focusing").pipe(Expect.focused(), Effect.forkChild)
          yield* TestClock.adjust("50 millis")
          yield* Fiber.join(focFiber)

          // Strict mode failures (0 & >1) on state assertions
          for (
            const assertion of [
              Expect.enabled(Locator.css(".missing"), { timeout: "0 millis" }),
              Expect.checked(Locator.css(".duplicate"), { timeout: "0 millis" }),
              Expect.focused(Locator.css(".missing"), { timeout: "0 millis" })
            ]
          ) {
            const err = yield* Effect.flip(assertion)
            assert.isTrue(Expect.isAssertionError(err))
          }
        }).pipe(Page.withIsolated(), Effect.provide(mock.layer))
      }))

    it.effect("covers text, containsText, texts, value, attribute, className, url, and title assertions", () =>
      Effect.gen(function*() {
        let textCalls = 0
        let urlValue = "https://app.test/loading"
        let titleValue = "  Checkout  "

        const mock = yield* makeMockBrowser((cmd) => {
          if (cmd.method !== "Runtime.callFunctionOn") return undefined
          const decl = String(cmd.params?.functionDeclaration ?? "")
          const body = probeBody(decl)
          const args = (cmd.params?.arguments as Array<{ value?: unknown }>) ?? []
          const spec = args[0]?.value as { selector?: string } | undefined
          const selector = spec?.selector

          if (decl.includes("window.location.href")) {
            return okStr(urlValue)
          }
          if (decl.includes("document.title")) {
            return okStr(titleValue)
          }
          // Locator.allInnerTexts MUST be checked before probeInnerText
          if (decl.includes("map((el) => el.innerText")) {
            if (selector === ".items") return okObj(["  Alpha ", "Beta 2"])
            if (selector === ".empty-list") return okObj([])
            return okObj(["OnlyOne"])
          }
          // probeInnerText
          if (body.includes("el.innerText ?? \"\"")) {
            if (selector === ".counter") {
              textCalls++
              return okObj({ status: "ok", value: textCalls < 3 ? "  Count: 1  " : "  Count: 42  " })
            }
            if (selector === ".duplicate") {
              return okObj({ status: "multiple", count: 2 })
            }
            return okObj({ status: "ok", value: "Hello World" })
          }
          // probeInputValue
          if (body.includes("el.value")) {
            if (selector === ".padded") return okObj({ status: "ok", value: " ada " })
            return okObj({ status: "ok", value: "ada@example.com" })
          }
          // probeAttribute
          if (body.includes("getAttribute(attrName)")) {
            const attrName = String(args[1]?.value ?? "")
            if (attrName === "class") {
              if (selector === ".no-class") return okObj({ status: "ok", value: null })
              return okObj({ status: "ok", value: "btn active primary" })
            }
            if (attrName === "data-missing") return okObj({ status: "ok", value: null })
            if (attrName === "data-padded") return okObj({ status: "ok", value: " spaced " })
            return okObj({ status: "ok", value: "val-123" })
          }
          return undefined
        })

        yield* Effect.gen(function*() {
          // text: trimmed string + RegExp with /g and /y flags across retries without mutating lastIndex
          const counter = Locator.css(".counter").pipe(Locator.describe("Counter"))
          const globalRe = /Count:\s*42/g
          globalRe.lastIndex = 5
          const textFiber = yield* Expect.text(counter, globalRe).pipe(Effect.forkChild)
          yield* TestClock.adjust("50 millis")
          yield* TestClock.adjust("50 millis")
          yield* Fiber.join(textFiber)
          assert.strictEqual(textCalls, 3)
          assert.strictEqual(globalRe.lastIndex, 5)
          yield* counter.pipe(Expect.text("Count: 42"))

          const stickyMatchRe = /Hello/y
          stickyMatchRe.lastIndex = 3
          yield* Expect.text(Locator.css(".msg"), stickyMatchRe)
          assert.strictEqual(stickyMatchRe.lastIndex, 3)

          const stickyNoMatchRe = /World/y
          stickyNoMatchRe.lastIndex = 6
          const stickyErr = yield* Expect.text(Locator.css(".msg"), stickyNoMatchRe, { timeout: "0 millis" }).pipe(
            Effect.flip
          )
          assert.isTrue(Expect.isAssertionError(stickyErr))
          assert.strictEqual(stickyNoMatchRe.lastIndex, 6)

          // text: strict mode >1 violation
          const dupErr = expectAssertionError(
            yield* Expect.text(Locator.css(".duplicate"), "x", { timeout: "0 millis" }).pipe(Effect.flip)
          )
          assert.include(dupErr.actual ?? "", "strict mode violation")

          // containsText: substring, RegExp, mismatch
          yield* Locator.css(".msg").pipe(Expect.containsText("World"))
          yield* Expect.containsText(Locator.css(".msg"), /hello/i)
          const containsErr = yield* Expect.containsText(Locator.css(".msg"), "Missing", { timeout: "0 millis" }).pipe(
            Effect.flip
          )
          assert.isTrue(Expect.isAssertionError(containsErr))

          // texts: ordered strings + RegExp, empty [], length mismatch, order mismatch
          yield* Expect.texts(Locator.css(".items"), ["Alpha", /^Beta \d+$/])
          yield* Locator.css(".empty-list").pipe(Expect.texts([]))
          const lenErr = yield* Expect.texts(Locator.css(".items"), ["Alpha"], { timeout: "0 millis" }).pipe(
            Effect.flip
          )
          assert.isTrue(Expect.isAssertionError(lenErr))
          const orderErr = yield* Expect.texts(Locator.css(".items"), ["Beta 2", "Alpha"], {
            timeout: "0 millis"
          }).pipe(Effect.flip)
          assert.isTrue(Expect.isAssertionError(orderErr))

          // value: exact untrimmed equality & RegExp
          yield* Locator.css("input").pipe(Expect.value("ada@example.com"))
          yield* Expect.value(Locator.css("input"), /@example\.com$/)
          yield* Expect.value(Locator.css(".padded"), " ada ")
          const untrimmedValErr = yield* Expect.value(Locator.css(".padded"), "ada", { timeout: "0 millis" }).pipe(
            Effect.flip
          )
          assert.isTrue(Expect.isAssertionError(untrimmedValErr))

          // attribute: string (untrimmed), RegExp, null (absent passes, present fails), missing against string
          yield* Locator.css(".btn").pipe(Expect.attribute("data-id", "val-123"))
          yield* Expect.attribute(Locator.css(".btn"), "data-id", /^val-\d+$/)
          yield* Expect.attribute(Locator.css(".btn"), "data-missing", null)
          yield* Expect.attribute(Locator.css(".btn"), "data-padded", " spaced ")
          const attrTrimErr = yield* Expect.attribute(Locator.css(".btn"), "data-padded", "spaced", {
            timeout: "0 millis"
          }).pipe(Effect.flip)
          assert.isTrue(Expect.isAssertionError(attrTrimErr))

          const attrPresentErr = expectAssertionError(
            yield* Expect.attribute(Locator.css(".btn"), "data-id", null, {
              timeout: "0 millis"
            }).pipe(Effect.flip)
          )
          assert.strictEqual(attrPresentErr.actual, "\"val-123\"")

          const attrMissingErr = expectAssertionError(
            yield* Expect.attribute(Locator.css(".btn"), "data-missing", "yes", {
              timeout: "0 millis"
            }).pipe(Effect.flip)
          )
          assert.strictEqual(attrMissingErr.actual, "null")

          // className: exact token, partial non-match, RegExp, missing class attr
          yield* Locator.css(".btn").pipe(Expect.className("active"))
          yield* Expect.className(Locator.css(".btn"), /active\s+primary/)
          const partialClassErr = yield* Expect.className(Locator.css(".btn"), "act", { timeout: "0 millis" }).pipe(
            Effect.flip
          )
          assert.isTrue(Expect.isAssertionError(partialClassErr))
          const noClassErr = yield* Expect.className(Locator.css(".no-class"), "btn", { timeout: "0 millis" }).pipe(
            Effect.flip
          )
          assert.isTrue(Expect.isAssertionError(noClassErr))

          // title: trimmed string & RegExp
          yield* Expect.title("Checkout")
          yield* Expect.title(/Check/)
          titleValue = "Other"
          const titleErr = yield* Expect.title("Checkout", { timeout: "0 millis" }).pipe(Effect.flip)
          assert.isTrue(Expect.isAssertionError(titleErr))

          // url: exact string, RegExp (polling), predicate, unparseable URL, thrown predicate error
          const pageId = yield* Page.id
          const sessionId = mock.sessionForTarget(pageId)
          const urlFiber = yield* Expect.url(/\/orders\/\d+/).pipe(Effect.forkChild)
          yield* Effect.yieldNow
          urlValue = "https://app.test/orders/42?tab=items"
          mock.pushEvent(
            "Page.frameNavigated",
            {
              frame: {
                id: pageId,
                loaderId: "loader-2",
                url: urlValue,
                domainAndRegistry: "app.test",
                securityOrigin: "https://app.test",
                mimeType: "text/html",
                secureContextType: "Secure",
                crossOriginIsolatedContextType: "NotIsolated",
                gatedAPIFeatures: []
              }
            },
            sessionId
          )
          yield* TestClock.adjust("50 millis")
          yield* Fiber.join(urlFiber)

          yield* Expect.url("https://app.test/orders/42?tab=items")
          yield* Expect.url((u) => u.pathname === "/orders/42" && u.searchParams.get("tab") === "items")

          const predThrowErr = expectAssertionError(
            yield* Expect.url(
              () => {
                throw new Error("url predicate boom")
              },
              { timeout: "0 millis" }
            ).pipe(Effect.flip)
          )
          assert.include(predThrowErr.actual ?? "", "url predicate boom")
          assert.instanceOf(predThrowErr.cause, Error)

          // Unparseable URL treated as mismatch rather than throwing
          urlValue = "not a valid url"
          mock.pushEvent(
            "Page.frameNavigated",
            {
              frame: {
                id: pageId,
                loaderId: "loader-3",
                url: urlValue,
                domainAndRegistry: "",
                securityOrigin: "",
                mimeType: "text/html",
                secureContextType: "InsecureScheme",
                crossOriginIsolatedContextType: "NotIsolated",
                gatedAPIFeatures: []
              }
            },
            sessionId
          )
          const waitInvalidUrl = yield* Expect.url("not a valid url").pipe(Effect.forkChild)
          yield* TestClock.adjust("50 millis")
          yield* Fiber.join(waitInvalidUrl)
          const invalidUrlErr = expectAssertionError(
            yield* Expect.url((u) => u.protocol === "https:", { timeout: "0 millis" }).pipe(Effect.flip)
          )
          assert.strictEqual(invalidUrlErr.actual, "\"not a valid url\"")
        }).pipe(Page.withIsolated(), Effect.provide(mock.layer))
      }))

    it.effect("verifies guards, AssertionError.message formatting, Expect.not, and Expect.poll edge cases", () =>
      Effect.gen(function*() {
        let spinnerCalls = 0
        let disabledState = false
        let detachedCalls = 0

        const mock = yield* makeMockBrowser((cmd) => {
          if (cmd.method !== "Runtime.callFunctionOn") return undefined
          const body = probeBody(String(cmd.params?.functionDeclaration ?? ""))
          const args = (cmd.params?.arguments as Array<{ value?: { selector?: string } }>) ?? []
          const selector = args[0]?.value?.selector

          if (body.includes("anyVisible")) {
            if (selector === ".spinner") {
              spinnerCalls++
              return okObj({ count: 1, anyVisible: spinnerCalls === 1 })
            }
            if (selector === ".detached") {
              detachedCalls++
              return okObj({ count: 0, anyVisible: false })
            }
            return okObj({ count: 1, anyVisible: true })
          }
          if (body.includes("aria-disabled")) {
            if (selector === ".missing") return okObj({ status: "none" })
            if (selector === ".duplicate") return okObj({ status: "multiple", count: 2 })
            return okObj({ status: "ok", value: disabledState })
          }
          return undefined
        })

        // Guards & AssertionError.message formatting
        const visAssertion = Expect.visible(Locator.css(".spinner"))
        assert.isTrue(Expect.isAssertion(visAssertion))
        assert.isFalse(Expect.isAssertion(Effect.void))
        assert.isFalse(Expect.isAssertion(null))

        const errBoth = new Expect.AssertionError({
          assertion: "Expect.text",
          expected: "text \"ok\"",
          actual: "\"no\"",
          description: "Submit",
          selector: "button.submit",
          duration: "100ms"
        })
        assert.isTrue(Expect.isAssertionError(errBoth))
        assert.isFalse(Expect.isAssertionError(new Error("nope")))
        assert.include(errBoth.message, "Expect.text [Submit] (\"button.submit\") failed after 100ms")
        assert.include(errBoth.message, "Expected: text \"ok\"")
        assert.include(errBoth.message, "Received: \"no\"")

        const errDescOnly = new Expect.AssertionError({
          assertion: "Expect.visible",
          expected: "visible",
          description: "Hero"
        })
        assert.include(errDescOnly.message, "Expect.visible [Hero] failed")

        const errSelOnly = new Expect.AssertionError({
          assertion: "Expect.visible",
          expected: "visible",
          selector: ".hero"
        })
        assert.include(errSelOnly.message, "Expect.visible (\".hero\") failed")

        const errNeither = new Expect.AssertionError({
          assertion: "Expect.url",
          expected: "URL"
        })
        assert.strictEqual(errNeither.message, "Expect.url failed\n  Expected: URL")

        yield* Effect.gen(function*() {
          // Expect.not: polls until hidden, passes on detached element, data-first & data-last
          const notVisFiber = yield* Expect.not(Expect.visible(Locator.css(".spinner"))).pipe(Effect.forkChild)
          yield* TestClock.adjust("50 millis")
          yield* Fiber.join(notVisFiber)
          assert.strictEqual(spinnerCalls, 2)

          yield* Expect.visible(Locator.css(".detached")).pipe(Expect.not())
          assert.strictEqual(detachedCalls, 1)

          // Double negation restores positive semantics
          yield* Expect.not(Expect.not(Expect.visible(Locator.css(".always"))))

          // Option merging: inner timeout preserved unless outer overrides
          const innerTimeoutFiber = yield* Expect.visible(Locator.css(".always"), { timeout: "100 millis" }).pipe(
            Expect.not(),
            Effect.flip,
            Effect.forkChild
          )
          yield* TestClock.adjust("110 millis")
          const innerTimeoutErr = expectAssertionError(yield* Fiber.join(innerTimeoutFiber))
          assert.strictEqual(innerTimeoutErr.duration, "100ms")

          const overrideTimeoutFiber = yield* Expect.visible(Locator.css(".always"), { timeout: "5 seconds" }).pipe(
            Expect.not({ timeout: "60 millis" }),
            Effect.flip,
            Effect.forkChild
          )
          yield* TestClock.adjust("70 millis")
          const overrideTimeoutErr = expectAssertionError(yield* Fiber.join(overrideTimeoutFiber))
          assert.strictEqual(overrideTimeoutErr.duration, "60ms")

          // Strict element present & mismatched passes under Expect.not; 0 or >1 still fails!
          disabledState = false
          yield* Expect.not(Expect.disabled(Locator.css(".btn")))
          const missingNotErr = expectAssertionError(
            yield* Expect.not(
              Expect.disabled(Locator.css(".missing").pipe(Locator.describe("Missing submit")), { timeout: "0 millis" })
            ).pipe(Effect.flip)
          )
          assert.include(missingNotErr.message, "Missing submit")
          assert.include(missingNotErr.actual ?? "", "0 matching elements")

          const dupNotErr = expectAssertionError(
            yield* Expect.not(
              Expect.disabled(Locator.css(".duplicate"), { timeout: "0 millis" })
            ).pipe(Effect.flip)
          )
          assert.include(dupNotErr.actual ?? "", "strict mode violation")

          // Unregistered custom Assertion fallback path:
          // - inverts AssertionError -> passes
          const customFail = Object.defineProperty(
            Effect.fail(new Expect.AssertionError({ assertion: "custom", expected: "x" })),
            Expect.AssertionTypeId,
            { value: Expect.AssertionTypeId, enumerable: false }
          ) as unknown as Expect.Assertion<never, never>
          yield* Expect.not(customFail)

          // - inner succeeds -> fails with AssertionError
          const customPass = Object.defineProperty(
            Effect.void,
            Expect.AssertionTypeId,
            { value: Expect.AssertionTypeId, enumerable: false }
          ) as unknown as Expect.Assertion<never, never>
          const customPassErr = expectAssertionError(
            yield* Expect.not(customPass, { timeout: "0 millis" }).pipe(Effect.flip)
          )
          assert.strictEqual(customPassErr.actual, "assertion succeeded")

          // - non-AssertionError (e.g. ClosedError / custom E) is NOT inverted and re-fails immediately!
          const customNonAssertionErr = Object.defineProperty(
            Effect.fail("fatal-boom" as const),
            Expect.AssertionTypeId,
            { value: Expect.AssertionTypeId, enumerable: false }
          ) as unknown as Expect.Assertion<"fatal-boom", never>
          const propagated = yield* Expect.not(customNonAssertionErr, { timeout: "1 second" }).pipe(Effect.flip)
          assert.strictEqual(propagated, "fatal-boom")

          // Expect.poll: boolean false -> true, throwing callback, undefined passes, data-last, custom label
          let boolCalls = 0
          const boolFiber = yield* Effect.sync(() => ++boolCalls).pipe(
            Expect.poll((n) => n >= 3, { interval: "25 millis", label: "count >= 3" }),
            Effect.forkChild
          )
          yield* TestClock.adjust("25 millis")
          yield* TestClock.adjust("25 millis")
          yield* Fiber.join(boolFiber)
          assert.strictEqual(boolCalls, 3)

          // undefined return passes immediately
          yield* Expect.poll(Effect.succeed(1), () => undefined)

          // boolean timeout with custom label & explicit timeout overriding Browser.withDefaultTimeout
          const boolTimeoutFiber = yield* Expect.poll(
            Effect.succeed(0),
            (n) => n > 0,
            { timeout: "80 millis", label: "positive check" }
          ).pipe(Browser.withDefaultTimeout("10 seconds"), Effect.flip, Effect.forkChild)
          yield* TestClock.adjust("90 millis")
          const boolTimeoutErr = yield* Fiber.join(boolTimeoutFiber)
          assert.isTrue(Expect.isAssertionError(boolTimeoutErr))
          assert.strictEqual(boolTimeoutErr.assertion, "positive check")
          assert.strictEqual(boolTimeoutErr.duration, "80ms")

          // Retryable errors: SchemaError, TimeoutError, StrictModeError, transient CDP & BiDi ProtocolError
          const retryableErrors: Array<unknown> = [
            Schema.decodeUnknownExit(Schema.Int)("not-an-int").pipe(
              Exit.match({ onFailure: (c) => Cause.squash(c), onSuccess: () => undefined })
            ),
            new BrowserError.BrowserError({
              reason: new BrowserError.TimeoutError({ operation: "op", duration: "10ms" })
            }),
            new BrowserError.BrowserError({
              reason: new BrowserError.StrictModeError({ selector: ".x", count: 2 })
            }),
            new BrowserError.BrowserError({
              reason: new BrowserError.ProtocolError({
                method: "Runtime.callFunctionOn",
                description: "Cannot find context with specified id"
              })
            }),
            new BrowserError.BrowserError({
              reason: new BrowserError.ProtocolError({
                method: "script.callFunction",
                code: "no such frame",
                description: "Browsing context has been discarded"
              })
            })
          ]
          let retryIdx = 0
          const retryFiber = yield* Expect.poll(
            Effect.suspend(() => {
              if (retryIdx < retryableErrors.length) {
                return Effect.fail(retryableErrors[retryIdx++])
              }
              return Effect.succeed("recovered")
            }),
            (v) => v === "recovered",
            { interval: "10 millis", timeout: "1 second" }
          ).pipe(Effect.forkChild)
          for (let i = 0; i < retryableErrors.length; i++) {
            yield* TestClock.adjust("10 millis")
          }
          yield* Fiber.join(retryFiber)
          assert.strictEqual(retryIdx, retryableErrors.length)

          // Non-retryable error fails IMMEDIATELY without sleeping or retrying
          let nonRetryAttempts = 0
          const closedErr = new BrowserError.BrowserError({
            reason: new BrowserError.ClosedError({ target: "page" })
          })
          const immediateClosed = yield* Expect.poll(
            Effect.suspend(() => {
              nonRetryAttempts++
              return Effect.fail(closedErr)
            }),
            () => true,
            { timeout: "5 seconds" }
          ).pipe(Effect.flip)
          assert.strictEqual(immediateClosed, closedErr)
          assert.strictEqual(nonRetryAttempts, 1)

          // timeout: "0 millis" runs exactly once without sleeping
          let zeroAttempts = 0
          const zeroErr = yield* Expect.poll(
            Effect.sync(() => ++zeroAttempts),
            () => false,
            { timeout: "0 millis" }
          ).pipe(Effect.flip)
          assert.isTrue(Expect.isAssertionError(zeroErr))
          assert.strictEqual(zeroAttempts, 1)
          assert.strictEqual(zeroErr.duration, "0")

          // timeout: Duration.infinity polls indefinitely until match
          let infAttempts = 0
          const infFiber = yield* Expect.poll(
            Effect.sync(() => ++infAttempts),
            (n) => n === 4,
            { timeout: Duration.infinity, interval: "20 millis" }
          ).pipe(Effect.forkChild)
          yield* TestClock.adjust("20 millis")
          yield* TestClock.adjust("20 millis")
          yield* TestClock.adjust("20 millis")
          yield* Fiber.join(infFiber)
          assert.strictEqual(infAttempts, 4)
        }).pipe(Page.withIsolated(), Effect.provide(mock.layer))
      }))
  })

  describe("Network", () => {
    it.effect("preserves native pushdown in Fetch.enable for define(method/RegExp/resourceType/predicate) and implements Pipeable/Inspectable", () =>
      Effect.gen(function*() {
        const fetchEnableParams: Array<Record<string, unknown>> = []
        const mock = yield* makeMockBrowser((cmd) => {
          if (cmd.method === "Fetch.enable") {
            fetchEnableParams.push(cmd.params ?? {})
            return { result: {} }
          }
          return undefined
        })

        const CreateOrder = Network.define("CreateOrder", {
          method: "post",
          url: "https://app.test/api/orders*",
          resourceType: "fetch",
          predicate: (req) => req.url.includes("v2")
        })
        const regexWithTypeUrl = /\/api\/items\/\d+/g
        regexWithTypeUrl.lastIndex = 7
        const RegexWithType = Network.define("RegexWithType", {
          url: regexWithTypeUrl,
          resourceType: ["fetch", "xhr"]
        })

        assert.isTrue(Network.isRequestDef(CreateOrder))
        assert.isFalse(Network.isRequestDef({ name: "fake" }))
        assert.strictEqual(CreateOrder.pipe((d) => d.name), "CreateOrder")
        assert.deepStrictEqual(CreateOrder.toJSON(), {
          _id: "ibsen/testing/Network/RequestDef",
          name: "CreateOrder",
          method: "post"
        })
        assert.include(Inspectable.toStringUnknown(CreateOrder), "CreateOrder")

        yield* Effect.gen(function*() {
          const pageId = yield* Page.id
          const sessionId = mock.sessionForTarget(pageId)

          yield* Effect.scoped(
            Effect.gen(function*() {
              const play = yield* Play.make({ hold: [CreateOrder, RegexWithType] })
              yield* play.run(
                Effect.sync(() => {
                  // Wrong method -> should NOT be held by CreateOrder
                  mock.pushEvent(
                    "Fetch.requestPaused",
                    {
                      requestId: "wrong-method",
                      request: { url: "https://app.test/api/orders?v2=1", method: "GET", headers: {} },
                      frameId: pageId,
                      resourceType: "Fetch"
                    },
                    sessionId
                  )
                  // Fails predicate -> should NOT be held by CreateOrder
                  mock.pushEvent(
                    "Fetch.requestPaused",
                    {
                      requestId: "wrong-pred",
                      request: { url: "https://app.test/api/orders?v1=1", method: "POST", headers: {} },
                      frameId: pageId,
                      resourceType: "Fetch"
                    },
                    sessionId
                  )
                  // Matches CreateOrder (case-insensitive method + predicate)
                  mock.pushEvent(
                    "Fetch.requestPaused",
                    {
                      requestId: "ok-order",
                      request: { url: "https://app.test/api/orders?v2=1", method: "POST", headers: {} },
                      frameId: pageId,
                      resourceType: "Fetch"
                    },
                    sessionId
                  )
                  // Matches RegexWithType (RegExp + resourceType)
                  mock.pushEvent(
                    "Fetch.requestPaused",
                    {
                      requestId: "ok-item",
                      request: { url: "https://app.test/api/items/99", method: "GET", headers: {} },
                      frameId: pageId,
                      resourceType: "XHR"
                    },
                    sessionId
                  )
                }),
                "fire requests"
              )
              yield* play.network.expectExact([CreateOrder, RegexWithType])
              yield* play.network.fulfillJson(CreateOrder, { id: 1 })
              yield* play.network.fulfillJson(RegexWithType, { id: 99 })
              yield* play.network.expectNone()
            })
          )
        }).pipe(Page.withIsolated(), Effect.provide(mock.layer))

        // Verify caller-owned RegExp.lastIndex was never mutated
        assert.strictEqual(regexWithTypeUrl.lastIndex, 7)

        // Verify Fetch.enable pushed down native urlPattern and resourceType (NOT bare wildcard {})
        assert.isAbove(fetchEnableParams.length, 0)
        const allPatterns = fetchEnableParams.flatMap(
          (p) => (p.patterns as Array<Record<string, unknown>> | undefined) ?? []
        )
        assert.isTrue(
          allPatterns.some((pat) =>
            pat.urlPattern === "*://*/api/orders*" || String(pat.urlPattern ?? "").includes("/api/orders")
          ),
          `expected urlPattern pushdown in Fetch.enable, got: ${JSON.stringify(allPatterns)}`
        )
        assert.isTrue(
          allPatterns.some((pat) => pat.resourceType === "Fetch" || pat.resourceType === "XHR"),
          `expected resourceType pushdown in Fetch.enable, got: ${JSON.stringify(allPatterns)}`
        )
      }))

    it.effect("runs Play end-to-end with hold, expectExact (Schema body), fulfillJson, fluent expect, poll, and expectNone", () =>
      Effect.gen(function*() {
        let currentStatus = "idle"
        const fulfilledBodies: Array<string> = []
        const fulfilledDeferred = yield* Deferred.make<void>()

        const mock = yield* makeMockBrowser(makeNavAndContentHandler((cmd, pushEvent) => {
          if (cmd.method === "Fetch.fulfillRequest") {
            fulfilledBodies.push(decodeBase64Utf8(cmd.params?.body))
            currentStatus = "confirmed:ord_123"
            Deferred.doneUnsafe(fulfilledDeferred, Effect.void)
            return { result: {} }
          }
          if (cmd.method === "Runtime.callFunctionOn") {
            const decl = String(cmd.params?.functionDeclaration ?? "")
            const body = probeBody(decl)
            if (decl.includes("point: { x, y }")) {
              return okObj({ status: "ok", point: { x: 10, y: 10 } })
            }
            if (body.includes("aria-disabled")) {
              return okObj({ status: "ok", value: currentStatus === "submitting" })
            }
            if (body.includes("el.innerText ?? \"\"")) {
              return okObj({ status: "ok", value: currentStatus })
            }
            if (decl.includes("board-snapshot")) {
              return okObj({ count: 1, status: currentStatus })
            }
          }
          if (cmd.method === "Input.dispatchMouseEvent" && cmd.params?.type === "mouseReleased") {
            currentStatus = "submitting"
            const sessionId = cmd.sessionId
            queueMicrotask(() => {
              pushEvent(
                "Fetch.requestPaused",
                {
                  requestId: "req-order-1",
                  request: {
                    url: "https://app.test/api/orders?dryRun=false",
                    method: "POST",
                    headers: { "content-type": "application/json" },
                    postData: JSON.stringify({ coupon: "SAVE10", quantity: 2 })
                  },
                  frameId: "target-1",
                  resourceType: "Fetch"
                },
                sessionId
              )
            })
            return { result: {} }
          }
          return undefined
        }))

        const submitBtn = Locator.css("button.submit").pipe(Locator.describe("Submit button"))
        const statusText = Locator.css(".status").pipe(Locator.describe("Order status"))
        const CreateOrder = Network.define("CreateOrder", {
          method: "POST",
          url: "**/api/orders*",
          body: OrderPayload
        })

        const capturedCoupons: Array<string> = []

        yield* Effect.scoped(
          Effect.gen(function*() {
            const play = yield* Play.make({
              url: "https://app.test/checkout",
              routes: Intercept.route(
                "**/api/health",
                () => Effect.map(ApiToken, (token) => Intercept.jsonUnsafe({ token }))
              ),
              hold: [CreateOrder],
              failOnPageError: true
            })
            assert.isTrue(Play.isPlay(play))
            assert.isFalse(Play.isPlay({}))

            yield* play.click(submitBtn)
            yield* play.expect(submitBtn).toBeDisabled()
            yield* play.network.expectExact(CreateOrder, (req) => {
              assert.strictEqual(req.body.coupon, "SAVE10")
              assert.strictEqual(req.body.quantity, 2)
              assert.strictEqual(req.searchParams.get("dryRun"), "false")
              capturedCoupons.push(req.body.coupon)
            })
            yield* play.network.fulfillJson(CreateOrder, { orderId: "ord_123" })
            yield* play.expect(statusText).toHaveText("confirmed:ord_123")
            yield* play.expect.poll(
              Page.evaluate(BoardSchema, () => ({ count: 0, status: "board-snapshot" })),
              (board) => {
                assert.strictEqual(board.count, 1)
                assert.strictEqual(board.status, "confirmed:ord_123")
              }
            )
            yield* play.network.expectNone()
            yield* play.expect.noPageErrors()
            yield* play.expect.noConsoleErrors()
            assert.isAbove(play.transcript.length, 0)
            assert.deepStrictEqual(play.pageErrors, [])
            assert.deepStrictEqual(play.consoleErrors, [])
          })
        ).pipe(
          Page.withIsolated(),
          Effect.provideService(ApiToken, "secret-token"),
          Effect.provide(mock.layer)
        )

        yield* Deferred.await(fulfilledDeferred)
        assert.deepStrictEqual(capturedCoupons, ["SAVE10"])
        assert.strictEqual(fulfilledBodies.length, 1)
        assert.deepStrictEqual(JSON.parse(fulfilledBodies[0]), { orderId: "ord_123" })
      }))

    it.effect("covers play.network.mock, expect (inspected skipping, effectful check, timeout), expectExact overloads, resolve, abort, proceed, and fulfillJson", () =>
      Effect.gen(function*() {
        const fetchActions: Array<{ readonly method: string; readonly params: Record<string, unknown> }> = []
        const mock = yield* makeMockBrowser((cmd) => {
          if (
            cmd.method === "Fetch.fulfillRequest" ||
            cmd.method === "Fetch.failRequest" ||
            cmd.method === "Fetch.continueRequest"
          ) {
            fetchActions.push({ method: cmd.method, params: cmd.params ?? {} })
            return { result: {} }
          }
          return undefined
        })

        const ReqA = Network.define("ReqA", { method: "POST", url: "**/api/a*" })
        const ReqB = Network.define("ReqB", { method: "GET", url: "**/api/b*" })

        yield* Effect.gen(function*() {
          const pageId = yield* Page.id
          const sessionId = mock.sessionForTarget(pageId)
          const fire = (requestId: string, url: string, method = "POST", postData?: string) =>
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

          const seenA: Array<string> = []

          yield* Effect.scoped(
            Effect.gen(function*() {
              const play = yield* Play.make()
              yield* play.network.mock(
                Intercept.route("**/api/mocked", () => Effect.map(ApiToken, (t) => Intercept.jsonUnsafe({ token: t })))
              )
              yield* play.network.hold(ReqA, ReqB)
              yield* play.run(
                Effect.all([
                  fire("m-1", "https://app.test/api/mocked", "GET"),
                  fire("a-1", "https://app.test/api/a?n=1", "POST", "body-1"),
                  fire("b-1", "https://app.test/api/b", "GET"),
                  fire("a-2", "https://app.test/api/a?n=2", "POST", "body-2")
                ], { discard: true }),
                "fire mocked + A1 + B1 + A2"
              )
              yield* play.network.expect(ReqA, (req) =>
                Effect.map(ApiToken, (tok) => {
                  assert.strictEqual(tok, "tok-1")
                  assert.strictEqual(Option.getOrUndefined(req.body), "body-1")
                  seenA.push(req.searchParams.get("n") ?? "")
                }))
              yield* play.network.expect(ReqA, (req) => {
                assert.strictEqual(Option.getOrUndefined(req.body), "body-2")
                seenA.push(req.searchParams.get("n") ?? "")
              })
              yield* play.network.expectExact([ReqB, ReqA, ReqA])
              yield* play.network.resolve(ReqA, (req) => Intercept.jsonUnsafe({ resolved: req.searchParams.get("n") }))
              yield* play.network.resolve(
                ReqA,
                (req) => Effect.map(ApiToken, (t) => Intercept.jsonUnsafe({ t, n: req.searchParams.get("n") }))
              )
              yield* play.network.resolve(ReqB, Intercept.jsonUnsafe({ b: true }))
              yield* play.network.expectExact([])
              yield* play.network.expectNone()

              yield* play.run(
                Effect.all([
                  fire("a-3", "https://app.test/api/a?n=3", "POST"),
                  fire("b-2", "https://app.test/api/b?x=1", "GET"),
                  fire("b-3", "https://app.test/api/b?x=2", "GET"),
                  fire("b-4", "https://app.test/api/b?x=3", "GET")
                ], { discard: true }),
                "fire 4 more"
              )
              yield* play.network.resolve(ReqA, Intercept.abort())
              yield* play.network.resolve(ReqB, Intercept.abort("timed-out"))
              yield* play.network.resolve(ReqB, Intercept.proceed())
              yield* play.network.resolve(
                ReqB,
                Intercept.proceed({ url: "https://app.test/api/b-override", method: "PUT" })
              )
              yield* play.network.expectNone()

              yield* play.run(fire("b-5", "https://app.test/api/b?single=1", "GET"), "fire single B")
              yield* play.network.expectExact(ReqB, { timeout: "1 second" })
              yield* play.network.fulfillJson(ReqB, { ok: true }, { status: 201 })
            })
          )

          assert.deepStrictEqual(seenA, ["1", "2"])

          const fails = fetchActions.filter((a) => a.method === "Fetch.failRequest")
          assert.strictEqual(fails.length, 2)
          assert.strictEqual(fails[0].params.errorReason, "BlockedByClient")
          assert.strictEqual(fails[1].params.errorReason, "TimedOut")

          const conts = fetchActions.filter((a) => a.method === "Fetch.continueRequest")
          assert.strictEqual(conts.length, 2)
          assert.strictEqual(conts[1].params.url, "https://app.test/api/b-override")
          assert.strictEqual(conts[1].params.method, "PUT")

          // fulfillJson is lazy: circular object fails inside Effect with AssertionError, NOT sync throw
          const circular: Record<string, unknown> = {}
          circular.self = circular
          const circErr = yield* Effect.scoped(
            Effect.gen(function*() {
              const play = yield* Play.make({ hold: [ReqA] })
              const lazyStep = play.network.fulfillJson(ReqA, circular)
              return yield* lazyStep
            })
          ).pipe(Effect.flip)
          assert.isTrue(Play.isPlayError(circErr))
          assert.isTrue(Expect.isAssertionError(circErr.cause))

          // resolve callback sync throw -> AssertionError (guarded, not defect)
          const resolveThrowErr = yield* Effect.scoped(
            Effect.gen(function*() {
              const play = yield* Play.make({ hold: [ReqA] })
              yield* play.run(fire("a-throw", "https://app.test/api/a", "POST"), "fire")
              return yield* play.network.resolve(ReqA, () => {
                throw new Error("resolve callback crash")
              })
            })
          ).pipe(Effect.flip)
          assert.isTrue(Play.isPlayError(resolveThrowErr))
          assert.include(expectAssertionError(resolveThrowErr.cause).actual ?? "", "resolve callback crash")

          // expectNone fails when held requests remain pending
          const expectNoneErr = yield* Effect.scoped(
            Effect.gen(function*() {
              const play = yield* Play.make({ hold: [ReqA] })
              yield* play.run(fire("a-left", "https://app.test/api/a", "POST"), "fire")
              yield* play.network.expect(ReqA)
              return yield* play.network.expectNone()
            })
          ).pipe(Effect.flip)
          assert.isTrue(Play.isPlayError(expectNoneErr))
          assert.include(expectAssertionError(expectNoneErr.cause).actual ?? "", "ReqA")

          // expect timeout includes pending queue; expectExact timeout includes duration
          const expectReady = yield* Deferred.make<void>()
          const expectTimeoutFiber = yield* Effect.scoped(
            Effect.gen(function*() {
              const play = yield* Play.make({ hold: [ReqA, ReqB] })
              yield* play.run(fire("b-only", "https://app.test/api/b", "GET"), "fire B only")
              yield* play.network.expect(ReqB)
              yield* play.run(Deferred.succeed(expectReady, undefined), "signal ready")
              return yield* play.network.expect(ReqA, { timeout: "50 millis" })
            })
          ).pipe(Effect.flip, Effect.forkChild)
          yield* Deferred.await(expectReady)
          yield* Effect.yieldNow
          yield* TestClock.adjust("60 millis")
          const expectTimeoutErr = yield* Fiber.join(expectTimeoutFiber)
          assert.isTrue(Play.isPlayError(expectTimeoutErr))
          assert.include(expectAssertionError(expectTimeoutErr.cause).actual ?? "", "ReqB")

          const exactReady = yield* Deferred.make<void>()
          const exactTimeoutFiber = yield* Effect.scoped(
            Effect.gen(function*() {
              const play = yield* Play.make({ hold: [ReqA] })
              yield* play.run(Deferred.succeed(exactReady, undefined), "signal ready")
              return yield* play.network.expectExact(ReqA, { timeout: "50 millis" })
            })
          ).pipe(Effect.flip, Effect.forkChild)
          yield* Deferred.await(exactReady)
          yield* Effect.yieldNow
          yield* TestClock.adjust("60 millis")
          const exactTimeoutErr = yield* Fiber.join(exactTimeoutFiber)
          assert.isTrue(Play.isPlayError(exactTimeoutErr))
          assert.strictEqual(expectAssertionError(exactTimeoutErr.cause).duration, "50ms")
        }).pipe(
          Page.withIsolated(),
          Effect.provideService(ApiToken, "tok-1"),
          Effect.provide(mock.layer)
        )
      }))

    it.effect("handles decodeMatchedRequest errors (empty, invalid JSON, schema mismatch) and DecodingServices", () =>
      Effect.gen(function*() {
        const mock = yield* makeMockBrowser()
        const TypedReq = Network.define("TypedReq", {
          method: "POST",
          url: "**/api/typed",
          body: OrderPayload
        })
        const CtxReq = Network.define("CtxReq", {
          method: "POST",
          url: "**/api/ctx",
          body: ContextualPayload
        })

        yield* Effect.gen(function*() {
          const pageId = yield* Page.id
          const sessionId = mock.sessionForTarget(pageId)
          const fire = (requestId: string, url: string, postData?: string) =>
            Effect.sync(() => {
              mock.pushEvent(
                "Fetch.requestPaused",
                {
                  requestId,
                  request: { url, method: "POST", headers: {}, ...(postData !== undefined ? { postData } : {}) },
                  frameId: pageId,
                  resourceType: "Fetch"
                },
                sessionId
              )
            })

          // 1. Empty body -> AssertionError
          const emptyErr = yield* Effect.scoped(
            Effect.gen(function*() {
              const play = yield* Play.make({ hold: [TypedReq] })
              yield* play.run(fire("e1", "https://app.test/api/typed"), "fire empty")
              return yield* play.network.expect(TypedReq)
            })
          ).pipe(Effect.flip)
          assert.isTrue(Play.isPlayError(emptyErr))
          assert.include(expectAssertionError(emptyErr.cause).actual ?? "", "empty request body")

          // 2. Invalid JSON -> AssertionError
          const badJsonErr = yield* Effect.scoped(
            Effect.gen(function*() {
              const play = yield* Play.make({ hold: [TypedReq] })
              yield* play.run(fire("e2", "https://app.test/api/typed", "{not json"), "fire bad json")
              return yield* play.network.expect(TypedReq)
            })
          ).pipe(Effect.flip)
          assert.isTrue(Play.isPlayError(badJsonErr))
          assert.include(expectAssertionError(badJsonErr.cause).expected, "valid JSON")

          // 3. Schema validation failure -> AssertionError
          const badSchemaErr = yield* Effect.scoped(
            Effect.gen(function*() {
              const play = yield* Play.make({ hold: [TypedReq] })
              yield* play.run(
                fire("e3", "https://app.test/api/typed", JSON.stringify({ coupon: 123 })),
                "fire bad schema"
              )
              return yield* play.network.expect(TypedReq)
            })
          ).pipe(Effect.flip)
          assert.isTrue(Play.isPlayError(badSchemaErr))
          assert.include(expectAssertionError(badSchemaErr.cause).expected, "matching schema")

          // 4. Body schema with DecodingServices (RDef) works in expect, while static fulfillJson needs no RDef
          let decodedCode = ""
          yield* Effect.scoped(
            Effect.gen(function*() {
              const play = yield* Play.make({ hold: [CtxReq] })
              yield* play.run(fire("e4", "https://app.test/api/ctx", JSON.stringify({ code: "ABC" })), "fire ctx")
              yield* play.network.expectExact(CtxReq, (req) => {
                decodedCode = req.body.code
              })
              yield* play.network.fulfillJson(CtxReq, { ok: true })
            })
          ).pipe(Effect.provideService(DecoderConfig, { prefix: "PRE" }))
          assert.strictEqual(decodedCode, "PRE:ABC")

          // Static fulfillJson on CtxReq does NOT require DecoderConfig
          yield* Effect.scoped(
            Effect.gen(function*() {
              const play = yield* Play.make({ hold: [CtxReq] })
              yield* play.run(fire("e5", "https://app.test/api/ctx"), "fire ctx static")
              yield* play.network.fulfillJson(CtxReq, { ok: true })
            })
          )
        }).pipe(Page.withIsolated(), Effect.provide(mock.layer))
      }))
  })

  describe("Dialogs", () => {
    it.effect("covers play.dialogs.expect (overloads, effectful handler/check, FIFO, mismatches, thrown handler), expectAllConsumed, during, and dialogs fallback", () =>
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

          // 1. FIFO, options-object (with/without match), dynamic/effectful handler & check
          const seenMessages: Array<string> = []
          yield* Effect.scoped(
            Effect.gen(function*() {
              const play = yield* Play.make()
              yield* play.dialogs.expect({
                action: Dialogs.accept(),
                check: (d) => {
                  seenMessages.push(`action-only:${d.message}`)
                }
              })
              yield* play.dialogs.expect({
                match: { type: "prompt", message: "  Enter code  ", defaultValue: "init" },
                action: (d) => Effect.map(DialogPolicy, (pol) => Dialogs.accept(`${pol}:${d.defaultValue}`)),
                check: (d) =>
                  Effect.map(DialogPolicy, (pol) => {
                    seenMessages.push(`effectful:${pol}:${d.message}`)
                  })
              })
              yield* play.run(fireDialog("alert", "First"), "trigger 1")
              yield* play.run(fireDialog("prompt", "Enter code", "init"), "trigger 2")
              yield* play.dialogs.expectAllConsumed()
            })
          ).pipe(Effect.provideService(DialogPolicy, "POL"))

          assert.deepStrictEqual(seenMessages, ["action-only:First", "effectful:POL:Enter code"])
          assert.strictEqual(decisions[0].accept, true)
          assert.strictEqual(decisions[1].accept, true)
          assert.strictEqual(decisions[1].promptText, "POL:init")

          // 2. Mismatches (type, message, defaultValue, check, thrown action) still answer dialog without deadlock
          decisions.length = 0
          const typeMismatchErr = yield* Effect.scoped(
            Effect.gen(function*() {
              const play = yield* Play.make()
              yield* play.dialogs.expect({ match: { type: "confirm" }, action: Dialogs.accept() })
              return yield* play.run(fireDialog("alert", "Wrong type"), "trigger alert")
            })
          ).pipe(Effect.flip)
          assert.isTrue(Play.isPlayError(typeMismatchErr))
          assert.include(typeMismatchErr.message, "expected dialog type \"confirm\", received \"alert\"")
          assert.strictEqual(decisions.length, 1)
          assert.strictEqual(decisions[0].accept, true)

          decisions.length = 0
          const defaultValErr = yield* Effect.scoped(
            Effect.gen(function*() {
              const play = yield* Play.make()
              yield* play.dialogs.expect({
                match: { type: "prompt", defaultValue: "expected-def" },
                action: Dialogs.accept("x")
              })
              return yield* play.run(fireDialog("prompt", "Name?", "wrong-def"), "trigger prompt")
            })
          ).pipe(Effect.flip)
          assert.isTrue(Play.isPlayError(defaultValErr))
          assert.include(defaultValErr.message, "defaultValue")
          assert.strictEqual(decisions.length, 1)

          // Thrown action handler still dismisses dialog (no deadlock!) and fails step
          decisions.length = 0
          const thrownHandlerErr = yield* Effect.scoped(
            Effect.gen(function*() {
              const play = yield* Play.make()
              yield* play.dialogs.expect({
                match: { type: "confirm" },
                action: () => {
                  throw new Error("handler exploded")
                }
              })
              return yield* play.run(fireDialog("confirm", "Boom?"), "trigger confirm")
            })
          ).pipe(Effect.flip)
          assert.isTrue(Play.isPlayError(thrownHandlerErr))
          assert.include(thrownHandlerErr.message, "handler exploded")
          assert.strictEqual(decisions.length, 1)
          assert.strictEqual(decisions[0].accept, false)

          // Multiple mismatches inside one step reported together
          decisions.length = 0
          const multiMismatchErr = yield* Effect.scoped(
            Effect.gen(function*() {
              const play = yield* Play.make()
              yield* play.dialogs.expect({ match: { type: "confirm" }, action: Dialogs.accept() })
              yield* play.dialogs.expect({ match: { message: "Expected" }, action: Dialogs.accept() })
              return yield* play.run(
                fireDialog("alert", "A").pipe(Effect.andThen(fireDialog("alert", "B"))),
                "trigger two mismatched"
              )
            })
          ).pipe(Effect.flip)
          assert.isTrue(Play.isPlayError(multiMismatchErr))
          assert.include(multiMismatchErr.message, "1. expected dialog type")
          assert.include(multiMismatchErr.message, "2. expected dialog message")

          // 3. Unconsumed expectations fail at expectAllConsumed AND at scope close (end-of-scope defect)
          const unconsumedErr = yield* Effect.scoped(
            Effect.gen(function*() {
              const play = yield* Play.make()
              yield* play.dialogs.expect({ match: { type: "alert", message: "Never" }, action: Dialogs.dismiss })
              return yield* play.dialogs.expectAllConsumed()
            })
          ).pipe(Effect.flip)
          assert.isTrue(Play.isPlayError(unconsumedErr))
          assert.strictEqual(unconsumedErr.stepLabel, "Dialogs.expectAllConsumed()")
          assert.include(unconsumedErr.message, "1 unconsumed")

          const unconsumedEndExit = yield* Effect.exit(
            Effect.scoped(
              Effect.gen(function*() {
                const play = yield* Play.make()
                yield* play.dialogs.expect({ match: { type: "alert", message: "Never" }, action: Dialogs.dismiss })
              })
            )
          )
          assert.isTrue(Exit.isFailure(unconsumedEndExit))
          if (Exit.isFailure(unconsumedEndExit)) {
            const squashed = Cause.squash(unconsumedEndExit.cause)
            assert.isTrue(Play.isPlayError(squashed))
            if (Play.isPlayError(squashed)) {
              assert.strictEqual(squashed.stepLabel, "play end-check (dialogs)")
              assert.include(squashed.message, "1 unconsumed")
            }
          }

          // 4. Standalone Dialogs.during: returning A, missing dialog, mismatch, thrown handler
          decisions.length = 0
          const standaloneRes = yield* Dialogs.during(
            fireDialog("prompt", "Name?", "def").pipe(Effect.as(42)),
            {
              match: { type: "prompt", message: "Name?" },
              action: (d) => Effect.map(DialogPolicy, (p) => Dialogs.accept(`${p}-${d.defaultValue}`)),
              check: (d) => {
                assert.strictEqual(d.defaultValue, "def")
              }
            }
          ).pipe(Effect.provideService(DialogPolicy, "OK"))
          assert.strictEqual(standaloneRes, 42)
          assert.strictEqual(decisions[0].promptText, "OK-def")

          decisions.length = 0
          const actionFirstRes = yield* Dialogs.during(
            fireDialog("alert", "Hi").pipe(Effect.as("done")),
            Dialogs.dismiss
          )
          assert.strictEqual(actionFirstRes, "done")
          assert.strictEqual(decisions[0].accept, false)

          const noDialogErr = expectAssertionError(
            yield* Dialogs.during(Effect.succeed("x"), Dialogs.accept()).pipe(Effect.flip)
          )
          assert.strictEqual(noDialogErr.actual, "no dialog was opened")

          const duringMismatchErr = expectAssertionError(
            yield* Dialogs.during(
              fireDialog("alert", "Oops"),
              { match: { type: "confirm" }, action: Dialogs.accept() }
            ).pipe(Effect.flip)
          )
          assert.include(duringMismatchErr.actual ?? "", "expected dialog type \"confirm\"")

          decisions.length = 0
          const duringThrowErr = expectAssertionError(
            yield* Dialogs.during(
              fireDialog("confirm", "Sure?"),
              () => {
                throw new Error("during handler fail")
              }
            ).pipe(Effect.flip)
          )
          assert.include(duringThrowErr.actual ?? "", "during handler fail")
          assert.instanceOf(duringThrowErr.cause, Error)
          assert.strictEqual(decisions[0].accept, false)

          // Effectful check failure in during & expect; global RegExp matcher never mutates caller lastIndex
          decisions.length = 0
          const dialogGlobalRe = /Confirm\s+\d+/g
          dialogGlobalRe.lastIndex = 4
          const duringCheckFailErr = expectAssertionError(
            yield* Dialogs.during(
              fireDialog("confirm", "Confirm 42"),
              {
                match: { type: "confirm", message: dialogGlobalRe },
                action: Dialogs.accept(),
                check: () => Effect.fail("effectful during check failed")
              }
            ).pipe(Effect.flip)
          )
          assert.strictEqual(duringCheckFailErr.actual, "effectful during check failed")
          assert.strictEqual(duringCheckFailErr.cause, "effectful during check failed")
          assert.strictEqual(dialogGlobalRe.lastIndex, 4)
          assert.strictEqual(decisions.length, 1)
          assert.strictEqual(decisions[0].accept, true)

          decisions.length = 0
          const expectCheckFailErr = yield* Effect.scoped(
            Effect.gen(function*() {
              const play = yield* Play.make()
              yield* play.dialogs.expect({
                match: { type: "confirm", message: dialogGlobalRe },
                action: Dialogs.accept(),
                check: () => Effect.fail("effectful expect check failed")
              })
              return yield* play.run(fireDialog("confirm", "Confirm 99"), "trigger confirm")
            })
          ).pipe(Effect.flip)
          assert.isTrue(Play.isPlayError(expectCheckFailErr))
          assert.include(expectCheckFailErr.message, "effectful expect check failed")
          assert.strictEqual(dialogGlobalRe.lastIndex, 4)
          assert.strictEqual(decisions.length, 1)
          assert.strictEqual(decisions[0].accept, true)

          // 5. dialogs: "accept" | "dismiss" | handler + precedence over fallback
          decisions.length = 0
          yield* Effect.scoped(
            Effect.gen(function*() {
              const play = yield* Play.make({ dialogs: "accept" })
              yield* play.dialogs.expect({ match: { type: "confirm" }, action: Dialogs.dismiss })
              yield* play.run(fireDialog("confirm", "C1"), "expected confirm (dismiss beats fallback)")
              yield* play.run(fireDialog("alert", "A1"), "fallback alert (accept)")
            })
          )
          assert.strictEqual(decisions[0].accept, false)
          assert.strictEqual(decisions[1].accept, true)

          decisions.length = 0
          yield* Effect.scoped(
            Effect.gen(function*() {
              const play = yield* Play.make({ dialogs: "dismiss" })
              yield* play.run(fireDialog("confirm", "C2"), "fallback dismiss")
            })
          )
          assert.strictEqual(decisions[0].accept, false)

          decisions.length = 0
          yield* Effect.scoped(
            Effect.gen(function*() {
              const play = yield* Play.make({
                dialogs: (d) => Effect.map(DialogPolicy, (p) => Dialogs.accept(`${p}:${d.message}`))
              })
              yield* play.run(fireDialog("prompt", "Q"), "custom effectful fallback")
            })
          ).pipe(Effect.provideService(DialogPolicy, "CUSTOM"))
          assert.strictEqual(decisions[0].accept, true)
          assert.strictEqual(decisions[0].promptText, "CUSTOM:Q")
        }).pipe(Page.withIsolated(), Effect.provide(mock.layer))
      }))
  })

  describe("Play", () => {
    it.effect("aborts held requests via Fetch.failRequest (NOT continueRequest) BEFORE Fetch.disable on failure and exit", () =>
      Effect.gen(function*() {
        const events: Array<string> = []
        const mock = yield* makeMockBrowser((cmd) => {
          if (cmd.method === "Fetch.failRequest") {
            events.push(`fail:${cmd.params?.requestId}`)
            return { result: {} }
          }
          if (cmd.method === "Fetch.continueRequest") {
            events.push(`continue:${cmd.params?.requestId}`)
            return { result: {} }
          }
          if (cmd.method === "Fetch.disable") {
            events.push("disable")
            return { result: {} }
          }
          return undefined
        })

        const SaveOrder = Network.define("SaveOrder", { method: "POST", url: "**/api/orders" })
        const failureHooksCalled: Array<Play.FailureContext> = []

        const err = yield* Effect.scoped(
          Effect.gen(function*() {
            const pageId = yield* Page.id
            const sessionId = mock.sessionForTarget(pageId)
            const play = yield* Play.make({
              hold: [SaveOrder],
              onFailure: (ctx) =>
                Effect.sync(() => {
                  failureHooksCalled.push(ctx)
                })
            })
            yield* play.run(
              Effect.sync(() => {
                mock.pushEvent(
                  "Fetch.requestPaused",
                  {
                    requestId: "dup-1",
                    request: { url: "https://app.test/api/orders", method: "POST", headers: {} },
                    frameId: pageId,
                    resourceType: "Fetch"
                  },
                  sessionId
                )
                mock.pushEvent(
                  "Fetch.requestPaused",
                  {
                    requestId: "dup-2",
                    request: { url: "https://app.test/api/orders", method: "POST", headers: {} },
                    frameId: pageId,
                    resourceType: "Fetch"
                  },
                  sessionId
                )
              }),
              "trigger two duplicate POSTs"
            )
            return yield* play.network.expectExact(SaveOrder)
          })
        ).pipe(Effect.flip, Page.withIsolated(), Effect.provide(mock.layer))

        assert.isTrue(Play.isPlayError(err))
        assert.strictEqual(err.stepLabel, "Network.expectExact(SaveOrder)")
        assert.strictEqual(err.pendingRequests.length, 2)
        assert.strictEqual(failureHooksCalled.length, 1)
        assert.include(err.message, "Pending held requests:")

        assert.isFalse(
          events.some((e) => e.startsWith("continue:")),
          `unexpected continueRequest: ${events.join(", ")}`
        )
        const fail1Idx = events.indexOf("fail:dup-1")
        const fail2Idx = events.indexOf("fail:dup-2")
        const disableIdx = events.indexOf("disable")
        assert.isAbove(fail1Idx, -1)
        assert.isAbove(fail2Idx, -1)
        assert.isAbove(disableIdx, Math.max(fail1Idx, fail2Idx))
      }))

    it.effect("wraps scoped combinator failures in PlayError, invokes onFailure, and supports dialogs inside inPopup/inTab", () =>
      Effect.gen(function*() {
        const dialogDecisions: Array<{ readonly sessionId?: string | undefined; readonly accept: unknown }> = []
        const mock = yield* makeMockBrowser(makeNavAndContentHandler((cmd) => {
          if (cmd.method === "Page.handleJavaScriptDialog") {
            dialogDecisions.push({ sessionId: cmd.sessionId, accept: cmd.params?.accept })
            return { result: {} }
          }
          if (cmd.method === "Runtime.callFunctionOn") {
            const decl = String(cmd.params?.functionDeclaration ?? "")
            const args = (cmd.params?.arguments as Array<{ value?: { selector?: string } }>) ?? []
            const selector = args[0]?.value?.selector
            if (selector === "div.not-iframe" && decl.includes("return { count:")) {
              return okObj({ count: 1 })
            }
            if (selector === "div.not-iframe" && decl.includes("els.length === 1 ? els[0] : null")) {
              return { result: { result: { type: "object", objectId: "not-iframe-obj" } } }
            }
          }
          if (cmd.method === "DOM.describeNode" && cmd.params?.objectId === "not-iframe-obj") {
            return {
              result: {
                node: { nodeId: 1, backendNodeId: 1, nodeType: 1, nodeName: "DIV", localName: "div", nodeValue: "" }
              }
            }
          }
          return undefined
        }))

        yield* Effect.gen(function*() {
          // 1. withinFrame combinator failure wrapped in PlayError + triggers onFailure
          let hookedLabel: string | undefined = undefined
          const frameFailErr = yield* Effect.scoped(
            Effect.gen(function*() {
              const play = yield* Play.make({
                onFailure: (ctx) =>
                  Effect.sync(() => {
                    hookedLabel = ctx.stepLabel
                  })
              })
              return yield* play.withinFrame(Locator.css("div.not-iframe"), (frame) => frame.run(Effect.void, "never"))
            })
          ).pipe(Effect.flip)
          assert.isTrue(Play.isPlayError(frameFailErr))
          assert.include(frameFailErr.stepLabel, "withinFrame")
          assert.strictEqual(hookedLabel, frameFailErr.stepLabel)

          // 2. inPopup combinator trigger failure wrapped in PlayError + triggers onFailure
          hookedLabel = undefined
          const popupFailErr = yield* Effect.scoped(
            Effect.gen(function*() {
              const play = yield* Play.make({
                onFailure: (ctx) =>
                  Effect.sync(() => {
                    hookedLabel = ctx.stepLabel
                  })
              })
              return yield* play.inPopup(Effect.fail("popup-trigger-boom"), (popup) => popup.run(Effect.void, "never"))
            })
          ).pipe(Effect.flip)
          assert.isTrue(Play.isPlayError(popupFailErr))
          assert.strictEqual(popupFailErr.stepLabel, "inPopup")
          assert.strictEqual(hookedLabel, "inPopup")

          // 3. play.dialogs.expect works on main page AND inside inPopup AND inside inTab!
          const ctxId = yield* BrowserContext.id
          const mainPageId = yield* Page.id
          const mainSessionId = mock.sessionForTarget(mainPageId)

          yield* Effect.scoped(
            Effect.gen(function*() {
              const play = yield* Play.make()
              yield* play.dialogs.expect({ match: { type: "alert", message: "main-alert" }, action: Dialogs.accept() })
              yield* play.run(
                Effect.sync(() => {
                  mock.pushEvent(
                    "Page.javascriptDialogOpening",
                    { url: "https://app.test", message: "main-alert", type: "alert", defaultPrompt: "" },
                    mainSessionId
                  )
                }).pipe(Effect.andThen(Effect.yieldNow), Effect.andThen(Effect.yieldNow)),
                "fire main dialog"
              )

              yield* play.inPopup(
                Effect.sync(() => {
                  mock.pushEvent("Target.targetCreated", {
                    targetInfo: {
                      targetId: "popup-dlg-1",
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
                    yield* popup.dialogs.expect({
                      match: { type: "confirm", message: "popup-confirm" },
                      action: Dialogs.accept()
                    })
                    const popId = yield* Page.id
                    const popSession = mock.sessionForTarget(popId)
                    yield* popup.run(
                      Effect.sync(() => {
                        mock.pushEvent(
                          "Page.javascriptDialogOpening",
                          {
                            url: "https://app.test/popup",
                            message: "popup-confirm",
                            type: "confirm",
                            defaultPrompt: ""
                          },
                          popSession
                        )
                      }).pipe(Effect.andThen(Effect.yieldNow), Effect.andThen(Effect.yieldNow)),
                      "fire popup dialog"
                    )
                  })
              )

              yield* play.withTabs((tabs) =>
                tabs.inTab("secondary", (tab) =>
                  Effect.gen(function*() {
                    yield* tab.dialogs.expect({
                      match: { type: "prompt", message: "tab-prompt" },
                      action: Dialogs.accept("yes")
                    })
                    const tabId = yield* Page.id
                    const tabSession = mock.sessionForTarget(tabId)
                    yield* tab.run(
                      Effect.sync(() => {
                        mock.pushEvent(
                          "Page.javascriptDialogOpening",
                          { url: "https://app.test/tab", message: "tab-prompt", type: "prompt", defaultPrompt: "" },
                          tabSession
                        )
                      }).pipe(Effect.andThen(Effect.yieldNow), Effect.andThen(Effect.yieldNow)),
                      "fire tab dialog"
                    )
                  }))
              )

              yield* play.dialogs.expectAllConsumed()
            })
          )

          assert.strictEqual(dialogDecisions.length, 3)
          const uniqueSessions = new Set(dialogDecisions.map((d) => d.sessionId))
          assert.strictEqual(uniqueSessions.size, 3)
        }).pipe(Page.withNew, BrowserContext.withNew(), Effect.provide(mock.layer))
      }))

    it.effect("supports withinFrame (single & nested), withTabs/inTab, asPersona, reusable piped helpers, and return values", () =>
      Effect.gen(function*() {
        let firstFrameSession: string | undefined = undefined
        const mock = yield* makeMockBrowser(makeNavAndContentHandler((cmd) => {
          if (cmd.method === "Page.getFrameTree") {
            if (firstFrameSession === undefined) {
              firstFrameSession = cmd.sessionId
            }
            if (cmd.sessionId !== firstFrameSession) {
              return undefined
            }
            return {
              result: {
                frameTree: {
                  frame: {
                    id: "frame-main",
                    loaderId: "l-main",
                    url: "https://app.test/main",
                    domainAndRegistry: "",
                    securityOrigin: "https://app.test",
                    mimeType: "text/html",
                    secureContextType: "Secure",
                    crossOriginIsolatedContextType: "NotIsolated",
                    gatedAPIFeatures: []
                  },
                  childFrames: [{
                    frame: {
                      id: "frame-outer",
                      parentId: "frame-main",
                      loaderId: "l-outer",
                      url: "https://app.test/outer",
                      domainAndRegistry: "",
                      securityOrigin: "https://app.test",
                      mimeType: "text/html",
                      secureContextType: "Secure",
                      crossOriginIsolatedContextType: "NotIsolated",
                      gatedAPIFeatures: []
                    },
                    childFrames: [{
                      frame: {
                        id: "frame-inner",
                        parentId: "frame-outer",
                        loaderId: "l-inner",
                        url: "https://app.test/inner",
                        domainAndRegistry: "",
                        securityOrigin: "https://app.test",
                        mimeType: "text/html",
                        secureContextType: "Secure",
                        crossOriginIsolatedContextType: "NotIsolated",
                        gatedAPIFeatures: []
                      }
                    }]
                  }]
                }
              }
            }
          }
          if (cmd.method === "Runtime.callFunctionOn") {
            const decl = String(cmd.params?.functionDeclaration ?? "")
            const args = (cmd.params?.arguments as Array<{ value?: { selector?: string } }>) ?? []
            const selector = args[0]?.value?.selector
            if (selector === "iframe#outer" && decl.includes("return { count:")) return okObj({ count: 1 })
            if (selector === "iframe#outer" && decl.includes("els.length === 1 ? els[0] : null")) {
              return { result: { result: { type: "object", objectId: "outer-iframe-obj" } } }
            }
            if (selector === "iframe#inner" && decl.includes("return { count:")) return okObj({ count: 1 })
            if (selector === "iframe#inner" && decl.includes("els.length === 1 ? els[0] : null")) {
              return { result: { result: { type: "object", objectId: "inner-iframe-obj" } } }
            }
            if (cmd.params?.executionContextId === 101 && decl.includes("el.innerText ?? \"\"")) {
              return okObj({ status: "ok", value: "Outer Frame Text" })
            }
            if (cmd.params?.executionContextId === 102 && decl.includes("el.innerText ?? \"\"")) {
              return okObj({ status: "ok", value: "Inner Frame Text" })
            }
          }
          if (cmd.method === "DOM.describeNode") {
            if (cmd.params?.objectId === "outer-iframe-obj") {
              return {
                result: {
                  node: {
                    nodeId: 10,
                    backendNodeId: 10,
                    nodeType: 1,
                    nodeName: "IFRAME",
                    localName: "iframe",
                    nodeValue: "",
                    frameId: "frame-outer"
                  }
                }
              }
            }
            if (cmd.params?.objectId === "inner-iframe-obj") {
              return {
                result: {
                  node: {
                    nodeId: 11,
                    backendNodeId: 11,
                    nodeType: 1,
                    nodeName: "IFRAME",
                    localName: "iframe",
                    nodeValue: "",
                    frameId: "frame-inner"
                  }
                }
              }
            }
          }
          return undefined
        }))

        const observed: Array<string> = []
        const sharedHelper = (play: Play.Play) =>
          play.run(
            Effect.sync(() => {
              observed.push("helper")
              return "helper-result"
            }),
            "shared-helper"
          )

        yield* Effect.gen(function*() {
          const sessions = yield* Browser.makeSessions({
            alice: { userAgent: "Alice/1.0" },
            bob: { userAgent: "Bob/1.0" }
          })

          yield* Effect.gen(function*() {
            const sessionId = (yield* Chromium.cdpSession).sessionId
            mock.pushEvent(
              "Runtime.executionContextCreated",
              {
                context: {
                  id: 101,
                  origin: "https://app.test",
                  name: "",
                  auxData: { frameId: "frame-outer", isDefault: true }
                }
              },
              sessionId
            )
            mock.pushEvent(
              "Runtime.executionContextCreated",
              {
                context: {
                  id: 102,
                  origin: "https://app.test",
                  name: "",
                  auxData: { frameId: "frame-inner", isDefault: true }
                }
              },
              sessionId
            )
            yield* Effect.yieldNow

            yield* Effect.scoped(
              Effect.gen(function*() {
                const play = yield* Play.make()

                // Pipeable reusable helper
                const helperRes = yield* play.pipe(sharedHelper)
                assert.strictEqual(helperRes, "helper-result")

                // Single & nested withinFrame returning values
                const outerOk = yield* play.withinFrame(Locator.css("iframe#outer"), (frame) =>
                  Effect.gen(function*() {
                    yield* frame.expect(Locator.css(".label")).toHaveText("Outer Frame Text")
                    return "outer"
                  }))
                assert.strictEqual(outerOk, "outer")

                yield* play.withinFrame(
                  [Locator.css("iframe#outer"), Locator.css("iframe#inner")],
                  (frame) => frame.expect(Locator.css(".label")).toHaveText("Inner Frame Text")
                )

                // withTabs + inTab preserves tab identity & URL across switches and returns values naturally
                const [tab1Id, tab2Id] = yield* play.withTabs((tabs) =>
                  Effect.gen(function*() {
                    const id1 = yield* tabs.inTab("search", (tab) =>
                      Effect.gen(function*() {
                        yield* tab.goto("https://app.test/search")
                        return yield* Page.id
                      }))
                    const id2 = yield* tabs.inTab("cart", (tab) =>
                      Effect.gen(function*() {
                        yield* tab.goto("https://app.test/cart")
                        return yield* Page.id
                      }))
                    yield* tabs.inTab("search", (tab) =>
                      Effect.gen(function*() {
                        assert.strictEqual(yield* Page.id, id1)
                        yield* tab.expect.url("https://app.test/search")
                      }))
                    return [id1, id2] as const
                  })
                )
                assert.notStrictEqual(tab1Id, tab2Id)

                // asPersona switches isolated persona pages and returns values naturally
                const aliceId = yield* play.asPersona(sessions, "alice", (alice) =>
                  Effect.gen(function*() {
                    yield* alice.goto("https://app.test/alice")
                    return yield* Page.id
                  }))
                const bobId = yield* play.asPersona(sessions, "bob", (bob) =>
                  Effect.gen(function*() {
                    yield* bob.goto("https://app.test/bob")
                    return yield* Page.id
                  }))
                assert.notStrictEqual(aliceId, bobId)

                yield* play.asPersona(sessions, "alice", (alice) =>
                  Effect.gen(function*() {
                    assert.strictEqual(yield* Page.id, aliceId)
                    yield* alice.expect.url("https://app.test/alice")
                  }))
              })
            )

            assert.deepStrictEqual(observed, ["helper"])
          }).pipe(Page.withNew, BrowserContext.withNew())
        }).pipe(Effect.provide(mock.layer))
      }))

    it.effect("applies Play.make/given options in safe pre-navigation order, routes in declaration order, and timeout precedence", () =>
      Effect.gen(function*() {
        const fulfilled: Array<string> = []
        const fulfilledDeferred = yield* Deferred.make<void>()
        const mock = yield* makeMockBrowser(makeNavAndContentHandler((cmd) => {
          if (cmd.method === "Page.navigate" && String(cmd.params?.url ?? "").includes("hang.test")) {
            return { result: { frameId: String(cmd.params?.frameId ?? "target-1"), loaderId: "hang-loader" } }
          }
          if (cmd.method === "Fetch.fulfillRequest") {
            fulfilled.push(decodeBase64Utf8(cmd.params?.body))
            Deferred.doneUnsafe(fulfilledDeferred, Effect.void)
            return { result: {} }
          }
          if (cmd.method === "Runtime.callFunctionOn") {
            const decl = String(cmd.params?.functionDeclaration ?? "")
            if (decl.includes("return resolve(document, spec).length;")) {
              return okNum(0)
            }
          }
          return undefined
        }))

        yield* Effect.gen(function*() {
          const pageId = yield* Page.id
          const sessionId = mock.sessionForTarget(pageId)

          // 1. html with viewport, extraHeaders (Redacted), cookies, storageState, initScript (tuple), routes array
          yield* Effect.scoped(
            Effect.gen(function*() {
              const play = yield* Play.make({
                html: "<h1>Hello</h1>",
                viewport: { width: 1024, height: 768 },
                extraHeaders: { "x-secret": Redacted.make("header-val") },
                cookies: [{ name: "sid", value: "c1", domain: "app.test", path: "/" }],
                storageState: {
                  cookies: [{ name: "st", value: "s1", domain: "app.test", path: "/", httpOnly: false, secure: false }],
                  origins: [{ origin: "https://app.test", localStorage: [{ name: "k", value: "v" }] }]
                },
                initScript: [(tag: string) => {
                  void tag
                }, "arg-1"],
                routes: [
                  Intercept.route("**/api/items/*", () => Intercept.jsonUnsafe({ matched: "specific" })),
                  Intercept.route("**/api/**", () => Intercept.jsonUnsafe({ matched: "fallback" }))
                ],
                waitUntil: "domcontentloaded"
              })
              yield* play.run(
                Effect.sync(() => {
                  mock.pushEvent(
                    "Fetch.requestPaused",
                    {
                      requestId: "r-order-1",
                      request: { url: "https://app.test/api/items/1", method: "GET", headers: {} },
                      frameId: pageId,
                      resourceType: "Fetch"
                    },
                    sessionId
                  )
                }).pipe(Effect.andThen(Deferred.await(fulfilledDeferred))),
                "fire /api/items to verify declaration order"
              )
            })
          )

          assert.strictEqual(fulfilled.length, 1)
          assert.deepStrictEqual(JSON.parse(fulfilled[0]), { matched: "specific" })

          const cmds = yield* mock.sentCommands
          const methods = cmds.map((c) => c.method)
          const setContentIdx = methods.indexOf("Page.setDocumentContent")
          assert.isAbove(setContentIdx, -1)
          assert.isBelow(methods.indexOf("Emulation.setDeviceMetricsOverride"), setContentIdx)
          assert.isBelow(methods.indexOf("Network.setExtraHTTPHeaders"), setContentIdx)
          assert.isBelow(methods.indexOf("Storage.setCookies"), setContentIdx)
          assert.isBelow(methods.indexOf("Page.addScriptToEvaluateOnNewDocument"), setContentIdx)
          assert.isBelow(methods.indexOf("Fetch.enable"), setContentIdx)

          const headerCmd = cmds.find((c) => c.method === "Network.setExtraHTTPHeaders")
          assert.deepStrictEqual(headerCmd?.params?.headers, { "x-secret": "header-val" })

          yield* Effect.scoped(
            Play.make({
              url: "https://app.test/next",
              initScript: () => {},
              referer: "https://app.test/ref",
              waitUntil: "load"
            })
          )
          const cmds2 = yield* mock.sentCommands
          const navCmd = cmds2.find((c) => c.method === "Page.navigate")
          assert.strictEqual(navCmd?.params?.referrer, "https://app.test/ref")

          // 2. Timeout precedence:
          // outer Browser.withDefaultTimeout("5 seconds") overridden by Play.make({ timeout: "80 millis" }),
          // while inner play.withTimeout("30 millis", ...) wins over Play.make({ timeout })!
          const givenReady = yield* Deferred.make<void>()
          const givenTimeoutFiber = yield* Effect.scoped(
            Effect.gen(function*() {
              const play = yield* Play.make({ timeout: "80 millis" })
              yield* play.run(Deferred.succeed(givenReady, undefined), "ready")
              return yield* play.expect(Locator.css(".never")).toBeAttached()
            })
          ).pipe(Browser.withDefaultTimeout("5 seconds"), Effect.flip, Effect.forkChild)
          yield* Deferred.await(givenReady)
          yield* Effect.yieldNow
          yield* TestClock.adjust("90 millis")
          const givenTimeoutErr = yield* Fiber.join(givenTimeoutFiber)
          assert.isTrue(Play.isPlayError(givenTimeoutErr))
          assert.strictEqual(expectAssertionError(givenTimeoutErr.cause).duration, "80ms")

          const innerReady = yield* Deferred.make<void>()
          const innerOverrideFiber = yield* Effect.scoped(
            Effect.gen(function*() {
              const play = yield* Play.make({ timeout: "5 seconds" })
              yield* play.run(Deferred.succeed(innerReady, undefined), "ready")
              return yield* play.withTimeout("30 millis", (timed) => timed.expect(Locator.css(".never")).toBeAttached())
            })
          ).pipe(Effect.flip, Effect.forkChild)
          yield* Deferred.await(innerReady)
          yield* Effect.yieldNow
          yield* TestClock.adjust("40 millis")
          const innerOverrideErr = yield* Fiber.join(innerOverrideFiber)
          assert.isTrue(Play.isPlayError(innerOverrideErr))
          assert.strictEqual(expectAssertionError(innerOverrideErr.cause).duration, "30ms")

          // 3. Play.make({ url, timeout }) applies to the initial navigation itself and pins stack to Play.make
          const navTimeoutFiber = yield* Effect.scoped(
            Play.make({ url: "https://hang.test/slow", timeout: "60 millis" })
          ).pipe(Effect.flip, Effect.forkChild)
          yield* TestClock.adjust("50 millis")
          yield* TestClock.adjust("20 millis")
          const navTimeoutErr = yield* Fiber.join(navTimeoutFiber)
          assert.isTrue(Play.isPlayError(navTimeoutErr))
          assert.include(navTimeoutErr.stack ?? "", "Testing.test.ts")
          if (!BrowserError.isBrowserError(navTimeoutErr.cause)) {
            return assert.fail(`expected BrowserError, received: ${String(navTimeoutErr.cause)}`)
          }
          assert.strictEqual(navTimeoutErr.cause.reason._tag, "TimeoutError")
          if (navTimeoutErr.cause.reason._tag === "TimeoutError") {
            assert.strictEqual(navTimeoutErr.cause.reason.duration, "60ms")
          }
        }).pipe(Page.withIsolated(), Effect.provide(mock.layer))
      }))

    it.effect("covers Expect.poll, error assertions, failOnConsoleError, onFailure, call-site stacks, TestClock durations, and interruption", () =>
      Effect.gen(function*() {
        let pollEvalCalls = 0
        const abortedIds: Array<string> = []
        const continuedIds: Array<string> = []
        const clickedSelectors: Array<string> = []

        const mock = yield* makeMockBrowser((cmd) => {
          if (cmd.method === "Fetch.failRequest") {
            abortedIds.push(String(cmd.params?.requestId))
            return { result: {} }
          }
          if (cmd.method === "Fetch.continueRequest") {
            continuedIds.push(String(cmd.params?.requestId))
            return { result: {} }
          }
          if (cmd.method === "Runtime.callFunctionOn") {
            const decl = String(cmd.params?.functionDeclaration ?? "")
            const args = (cmd.params?.arguments as Array<{ value?: any }>) ?? []
            if (decl.includes("point: { x, y }")) {
              clickedSelectors.push(JSON.stringify(args[0]?.value ?? {}))
              return okObj({ status: "ok", point: { x: 10, y: 10 } })
            }
            if (decl.includes("plain-poll")) {
              pollEvalCalls++
              return okObj({ n: pollEvalCalls, tag: args[0]?.value })
            }
            if (decl.includes("schema-poll")) {
              return okObj({ count: 3, status: String(args[0]?.value ?? "ok") })
            }
            if (decl.includes("bad-schema")) {
              return okObj({ count: "not-an-int", status: "bad" })
            }
            if (decl.includes("isContentEditable")) {
              return okObj({ status: "ok" })
            }
            if (decl.includes("return resolve(document, spec).length;")) {
              return okNum(0)
            }
          }
          return undefined
        })

        yield* Effect.gen(function*() {
          const pageId = yield* Page.id
          const sessionId = mock.sessionForTarget(pageId)

          // 1. Standalone Expect.poll + Page.evaluate
          const plainPollFiber = yield* Page.evaluate(
            (prefix: string) => ({ n: 0, tag: `${prefix}:plain-poll` }),
            "P"
          ).pipe(
            Expect.poll(
              (res) => res.n >= 2 && res.tag === "P",
              { label: "plain-poll", interval: "25 millis" }
            ),
            Effect.forkChild
          )
          yield* TestClock.adjust("25 millis")
          yield* Fiber.join(plainPollFiber)
          assert.strictEqual(pollEvalCalls, 2)

          yield* Page.evaluate(
            BoardSchema,
            (st: string) => ({ count: 0, status: `${st}:schema-poll` }),
            "ready"
          ).pipe(
            Expect.poll((board) => {
              assert.strictEqual(board.count, 3)
              assert.strictEqual(board.status, "ready")
            })
          )

          yield* Expect.not(
            Page.evaluate(
              BoardSchema,
              (st: string) => ({ count: 0, status: `${st}:schema-poll` }),
              "ready"
            ).pipe(Expect.poll((board) => board.count === 99))
          )

          const badSchemaPollFiber = yield* Page.evaluate(
            BoardSchema,
            () => ({ bad: "bad-schema" })
          ).pipe(
            Expect.poll(() => true, { timeout: "50 millis" }),
            Effect.flip,
            Effect.forkChild
          )
          yield* TestClock.adjust("60 millis")
          const badSchemaErr = yield* Fiber.join(badSchemaPollFiber)
          assert.isTrue(Expect.isAssertionError(badSchemaErr))

          // 2. click("Save") string shorthand resolves via Locator.text("Save")
          yield* Effect.scoped(
            Effect.gen(function*() {
              const play = yield* Play.make()
              yield* play.click("Save")
            })
          )
          assert.strictEqual(clickedSelectors.length, 1)
          assert.include(clickedSelectors[0], "Save")

          // 3. expect.noConsoleErrors ignores log/warn, fails on console.error; expect.noPageErrors fails on pageError
          const consoleErr = yield* Effect.scoped(
            Effect.gen(function*() {
              const play = yield* Play.make()
              yield* play.run(
                Effect.sync(() => {
                  mock.pushEvent(
                    "Runtime.consoleAPICalled",
                    { type: "log", args: [{ type: "string", value: "info" }], executionContextId: 1, timestamp: 1 },
                    sessionId
                  )
                  mock.pushEvent(
                    "Runtime.consoleAPICalled",
                    { type: "warning", args: [{ type: "string", value: "warn" }], executionContextId: 1, timestamp: 1 },
                    sessionId
                  )
                  mock.pushEvent(
                    "Runtime.consoleAPICalled",
                    {
                      type: "error",
                      args: [{ type: "string", value: "fatal console err" }],
                      executionContextId: 1,
                      timestamp: 1
                    },
                    sessionId
                  )
                }).pipe(Effect.andThen(Effect.yieldNow), Effect.andThen(Effect.yieldNow)),
                "emit log, warn, error"
              )
              return yield* play.expect.noConsoleErrors()
            })
          ).pipe(Effect.flip)
          assert.isTrue(Play.isPlayError(consoleErr))
          assert.deepStrictEqual(consoleErr.consoleErrors, ["fatal console err"])
          assert.include(consoleErr.message, "Console errors:")
          assert.include(consoleErr.stack ?? "", "Testing.test.ts")

          // failOnConsoleError: true races active steps immediately
          const consoleRaceReady = yield* Deferred.make<void>()
          const consoleRaceFiber = yield* Effect.scoped(
            Effect.gen(function*() {
              const play = yield* Play.make({ failOnConsoleError: true })
              yield* play.run(Deferred.succeed(consoleRaceReady, undefined), "ready")
              return yield* play.expect(Locator.css(".never-exists")).toBeAttached({ timeout: "30 seconds" })
            })
          ).pipe(Effect.flip, Effect.forkChild)
          yield* Deferred.await(consoleRaceReady)
          yield* Effect.yieldNow
          mock.pushEvent(
            "Runtime.consoleAPICalled",
            {
              type: "error",
              args: [{ type: "string", value: "instant console crash" }],
              executionContextId: 1,
              timestamp: 1
            },
            sessionId
          )
          const consoleRaceErr = yield* Fiber.join(consoleRaceFiber)
          assert.isTrue(Play.isPlayError(consoleRaceErr))
          assert.deepStrictEqual(consoleRaceErr.consoleErrors, ["instant console crash"])

          const pageErrFail = yield* Effect.scoped(
            Effect.gen(function*() {
              const play = yield* Play.make()
              yield* play.run(
                Effect.sync(() => {
                  mock.pushEvent(
                    "Runtime.exceptionThrown",
                    {
                      timestamp: 1,
                      exceptionDetails: {
                        exceptionId: 1,
                        text: "Uncaught",
                        lineNumber: 1,
                        columnNumber: 1,
                        exception: { type: "object", description: "TypeError: exploded" }
                      }
                    },
                    sessionId
                  )
                }).pipe(Effect.andThen(Effect.yieldNow), Effect.andThen(Effect.yieldNow)),
                "emit pageError"
              )
              return yield* play.expect.noPageErrors()
            })
          ).pipe(Effect.flip)
          assert.isTrue(Play.isPlayError(pageErrFail))
          assert.strictEqual(pageErrFail.pageErrors.length, 1)

          // 4. onFailure gets Page | Frame + custom R, multiple hooks run in order, failing hook swallowed;
          //    also verifies TestClock durations, unlabeled <effect>, automatic redaction & deduplication,
          //    and nested PlayError not double-wrapped
          const hookLog: Array<string> = []
          const nestedErr = yield* Effect.scoped(
            Effect.gen(function*() {
              const play = yield* Play.make()
              const inner = yield* Play.make()
              return yield* play.run(inner.run(Effect.fail("inner-err"), "inner-boom"))
            })
          ).pipe(Effect.flip)
          assert.isTrue(Play.isPlayError(nestedErr))
          assert.isFalse(Play.isPlayError(nestedErr.cause))
          assert.strictEqual(nestedErr.stepLabel, "inner-boom")

          // Verify TestClock duration, transcript formatting, call-site stack, and end-check skipped on primary failure
          hookLog.length = 0
          const timedFiber = yield* Effect.scoped(
            Effect.gen(function*() {
              const play = yield* Play.make()
              yield* play.onFailure((ctx) =>
                Effect.gen(function*() {
                  const pid = yield* Page.id
                  const fid = yield* Frame.id
                  const tok = yield* ApiToken
                  hookLog.push(`hook1:${pid === fid}:${tok}:${ctx.stepLabel}`)
                  return yield* Effect.die("hook1-defect-swallowed")
                })
              )
              yield* play.onFailure(() =>
                Effect.sync(() => {
                  hookLog.push("hook2:ran")
                })
              )
              // Queue an unconsumed dialog to verify end-check does NOT run & mask the primary failure!
              yield* play.dialogs.expect({ match: { type: "alert", message: "never" }, action: Dialogs.dismiss })
              yield* play.run(Effect.sleep("150 millis"))
              yield* play.run(
                Effect.gen(function*() {
                  yield* Keyboard.press("Enter")
                  yield* Keyboard.press("Enter")
                  yield* Locator.fill(
                    Locator.css("input[type=password]").pipe(Locator.describe("Password")),
                    Redacted.make("top-secret")
                  )
                })
              )
              return yield* play.run(Effect.die("unexpected-defect"), "die-step")
            })
          ).pipe(
            Effect.provideService(ApiToken, "tok-fail"),
            Effect.flip,
            Effect.forkChild
          )
          yield* TestClock.adjust("150 millis")
          const timedErr = yield* Fiber.join(timedFiber)
          assert.isTrue(Play.isPlayError(timedErr))
          assert.isFalse(Play.isPlayError(new Error("x")))
          assert.strictEqual(timedErr.stepLabel, "die-step")
          assert.strictEqual(timedErr.transcript[1].label, "<effect>")
          assert.strictEqual(timedErr.transcript[1].durationMs, 150)
          assert.strictEqual(
            timedErr.transcript[2].label,
            "Keyboard.press \"Enter\" -> Locator.fill [Password] <redacted>"
          )
          assert.notInclude(timedErr.message, "top-secret")
          assert.include(timedErr.message, "unexpected-defect")
          assert.include(timedErr.stack ?? "", "Testing.test.ts")
          assert.deepStrictEqual(hookLog, ["hook1:true:tok-fail:die-step", "hook2:ran"])

          // 5. Pure fiber interruption propagates unwrapped (Cause.hasInterruptsOnly) while aborting held requests
          //    and NOT invoking onFailure hooks
          let interruptHookRan = false
          const HeldReq = Network.define("HeldReq", { method: "POST", url: "**/api/hang" })
          const ready = yield* Deferred.make<void>()
          const interruptFiber = yield* Effect.scoped(
            Effect.gen(function*() {
              const play = yield* Play.make({
                hold: [HeldReq],
                onFailure: () =>
                  Effect.sync(() => {
                    interruptHookRan = true
                  })
              })
              yield* play.run(
                Effect.sync(() => {
                  mock.pushEvent(
                    "Fetch.requestPaused",
                    {
                      requestId: "int-req-1",
                      request: { url: "https://app.test/api/hang", method: "POST", headers: {} },
                      frameId: pageId,
                      resourceType: "Fetch"
                    },
                    sessionId
                  )
                }),
                "fire"
              )
              yield* play.network.expect(HeldReq)
              return yield* play.run(Deferred.succeed(ready, undefined).pipe(Effect.andThen(Effect.never)), "block")
            })
          ).pipe(Effect.forkChild)

          yield* Deferred.await(ready)
          yield* Fiber.interrupt(interruptFiber)
          const exit = yield* Fiber.await(interruptFiber)
          if (!Exit.isFailure(exit)) {
            return assert.fail("expected interrupted failure exit")
          }
          assert.isTrue(Cause.hasInterruptsOnly(exit.cause))
          assert.isFalse(interruptHookRan)
          assert.deepStrictEqual(abortedIds, ["int-req-1"])
          assert.deepStrictEqual(continuedIds, [])
        }).pipe(Page.withIsolated(), Effect.provide(mock.layer))
      }))

    it.effect("tracks child-page errors in inPopup/inTab/asPersona and races failOnPageError immediately", () =>
      Effect.gen(function*() {
        const mock = yield* makeMockBrowser(makeNavAndContentHandler((cmd) => {
          if (cmd.method === "Page.navigate" && String(cmd.params?.url ?? "").includes("hang-crash.test")) {
            return { result: { frameId: String(cmd.params?.frameId ?? "target-1"), loaderId: "hang-crash-loader" } }
          }
          if (cmd.method === "Runtime.callFunctionOn") {
            const decl = String(cmd.params?.functionDeclaration ?? "")
            if (decl.includes("return resolve(document, spec).length;")) {
              return okNum(0)
            }
          }
          return undefined
        }))

        const pushPageError = (sessionId: string | undefined, description: string) =>
          mock.pushEvent(
            "Runtime.exceptionThrown",
            {
              timestamp: 1,
              exceptionDetails: {
                exceptionId: 1,
                text: "Uncaught",
                lineNumber: 1,
                columnNumber: 1,
                exception: { type: "object", description }
              }
            },
            sessionId
          )

        const pushConsoleError = (sessionId: string | undefined, text: string) =>
          mock.pushEvent(
            "Runtime.consoleAPICalled",
            {
              type: "error",
              args: [{ type: "string", value: text }],
              executionContextId: 1,
              timestamp: 1
            },
            sessionId
          )

        yield* Effect.gen(function*() {
          const sessions = yield* Browser.makeSessions({
            alice: { userAgent: "Alice/1.0" },
            bob: { userAgent: "Bob/1.0" }
          })

          yield* Effect.gen(function*() {
            const mainPageId = yield* Page.id
            const mainSession = mock.sessionForTarget(mainPageId)
            const ctxId = yield* BrowserContext.id.pipe(
              Effect.provideService(BrowserContext.BrowserContext, yield* Page.context)
            )

            // 1. inPopup captures popup pageError & console.error
            const popupErr = yield* Effect.scoped(
              Effect.gen(function*() {
                const play = yield* Play.make()
                yield* play.inPopup(
                  Effect.sync(() => {
                    mock.pushEvent("Target.targetCreated", {
                      targetInfo: {
                        targetId: "popup-err-1",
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
                    popup.run(
                      Effect.gen(function*() {
                        const popSession = mock.sessionForTarget(yield* Page.id)
                        pushPageError(popSession, "ReferenceError: popup boom")
                        pushConsoleError(popSession, "popup console failure")
                        yield* Effect.yieldNow
                        yield* Effect.yieldNow
                      }),
                      "crash popup"
                    )
                )
                return yield* play.expect.noPageErrors()
              })
            ).pipe(Effect.flip)
            assert.isTrue(Play.isPlayError(popupErr))
            assert.deepStrictEqual(popupErr.pageErrors, ["ReferenceError: popup boom"])
            assert.deepStrictEqual(popupErr.consoleErrors, ["popup console failure"])

            // 2. inTab captures tab errors without double-counting when re-entering the same tab
            const tabErr = yield* Effect.scoped(
              Effect.gen(function*() {
                const play = yield* Play.make()
                yield* play.withTabs((tabs) =>
                  Effect.gen(function*() {
                    yield* tabs.inTab("worker", (tab) => tab.goto("https://app.test/worker"))
                    yield* tabs.inTab("worker", (tab) =>
                      tab.run(
                        Effect.gen(function*() {
                          const tabSession = mock.sessionForTarget(yield* Page.id)
                          pushConsoleError(tabSession, "tab console failure")
                          pushPageError(tabSession, "TypeError: tab boom")
                          yield* Effect.yieldNow
                          yield* Effect.yieldNow
                        }),
                        "crash worker tab"
                      ))
                  })
                )
                return yield* play.expect.noConsoleErrors()
              })
            ).pipe(Effect.flip)
            assert.isTrue(Play.isPlayError(tabErr))
            assert.deepStrictEqual(tabErr.consoleErrors, ["tab console failure"])
            assert.deepStrictEqual(tabErr.pageErrors, ["TypeError: tab boom"])

            // 3. asPersona captures persona errors (including background errors on Alice while in Bob),
            //    and unsubscribes cleanly on scope exit so later plays start fresh
            let aliceSession: string | undefined = undefined
            const personaErr = yield* Effect.scoped(
              Effect.gen(function*() {
                const play = yield* Play.make()
                yield* play.asPersona(sessions, "alice", (alice) =>
                  alice.run(
                    Effect.gen(function*() {
                      aliceSession = mock.sessionForTarget(yield* Page.id)
                    }),
                    "capture alice session"
                  ))
                yield* play.asPersona(sessions, "bob", (bob) =>
                  bob.run(
                    Effect.gen(function*() {
                      pushPageError(aliceSession, "Error: alice background crash")
                      pushConsoleError(aliceSession, "alice background console err")
                      yield* Effect.yieldNow
                      yield* Effect.yieldNow
                    }),
                    "trigger background crash on alice"
                  ))
                return yield* play.expect.noPageErrors()
              })
            ).pipe(Effect.flip)
            assert.isTrue(Play.isPlayError(personaErr))
            assert.deepStrictEqual(personaErr.pageErrors, ["Error: alice background crash"])
            assert.deepStrictEqual(personaErr.consoleErrors, ["alice background console err"])

            // Subsequent play using the same persona sessions sees ZERO stale errors
            yield* Effect.scoped(
              Effect.gen(function*() {
                const play = yield* Play.make()
                yield* play.asPersona(sessions, "alice", () => Effect.void)
                yield* play.expect.noPageErrors()
                yield* play.expect.noConsoleErrors()
              })
            )

            // 4. failOnPageError: true races active steps IMMEDIATELY without waiting out assertion timeout!
            let hookCalled = false
            const waitingStarted = yield* Deferred.make<void>()
            const raceFiber = yield* Effect.scoped(
              Effect.gen(function*() {
                const play = yield* Play.make({
                  failOnPageError: true,
                  onFailure: () =>
                    Effect.sync(() => {
                      hookCalled = true
                    })
                })
                yield* play.run(Deferred.succeed(waitingStarted, undefined), "signal waiting")
                return yield* play.expect(Locator.css(".never-exists")).toBeAttached({ timeout: "30 seconds" })
              })
            ).pipe(Effect.flip, Effect.forkChild)

            yield* Deferred.await(waitingStarted)
            yield* Effect.yieldNow
            pushPageError(mainSession, "Error: instant main crash")
            const raceErr = yield* Fiber.join(raceFiber)
            assert.isTrue(Play.isPlayError(raceErr))
            assert.strictEqual(raceErr.stepLabel, "Expect.attached \".never-exists\"")
            assert.deepStrictEqual(raceErr.pageErrors, ["Error: instant main crash"])
            assert.isTrue(hookCalled)
            if (!BrowserError.isBrowserError(raceErr.cause) || raceErr.cause.reason._tag !== "EvaluationError") {
              return assert.fail(`expected EvaluationError cause, received: ${String(raceErr.cause)}`)
            }
            assert.include(raceErr.cause.message, "instant main crash")

            // 5. failOnPageError: true also races immediately when a CHILD TAB crashes during an active step
            const childWaitReady = yield* Deferred.make<void>()
            let childTabSession: string | undefined = undefined
            const childRaceFiber = yield* Effect.scoped(
              Effect.gen(function*() {
                const play = yield* Play.make({ failOnPageError: true })
                return yield* play.withTabs((tabs) =>
                  tabs.inTab("child", (tab) =>
                    Effect.gen(function*() {
                      childTabSession = mock.sessionForTarget(yield* Page.id)
                      yield* tab.run(Deferred.succeed(childWaitReady, undefined), "signal child wait")
                      return yield* tab.expect(Locator.css(".never-in-child")).toBeAttached({ timeout: "30 seconds" })
                    }))
                )
              })
            ).pipe(Effect.flip, Effect.forkChild)

            yield* Deferred.await(childWaitReady)
            yield* Effect.yieldNow
            pushPageError(childTabSession, "Error: instant child tab crash")
            const childRaceErr = yield* Fiber.join(childRaceFiber)
            assert.isTrue(Play.isPlayError(childRaceErr))
            assert.strictEqual(
              childRaceErr.stepLabel,
              "withTabs > inTab(\"child\") > Expect.attached \".never-in-child\""
            )
            assert.deepStrictEqual(childRaceErr.pageErrors, ["Error: instant child tab crash"])

            // 6. failOnPageError: true also races hanging Play.make({ url }) navigation
            const navRaceFiber = yield* Effect.scoped(
              Play.make({ url: "https://hang-crash.test/app", failOnPageError: true, timeout: "30 seconds" })
            ).pipe(Effect.flip, Effect.forkChild)
            yield* Effect.yieldNow
            yield* Effect.yieldNow
            pushPageError(mainSession, "Error: crash during navigation")
            const navRaceErr = yield* Fiber.join(navRaceFiber)
            assert.isTrue(Play.isPlayError(navRaceErr))
            assert.strictEqual(navRaceErr.stepLabel, "given.url \"https://hang-crash.test/app\"")
            assert.deepStrictEqual(navRaceErr.pageErrors, ["Error: crash during navigation"])

            // 7. failOnPageError: false does NOT abort waiting steps
            const noRaceReady = yield* Deferred.make<void>()
            const noRaceFiber = yield* Effect.scoped(
              Effect.gen(function*() {
                const play = yield* Play.make({ failOnPageError: false })
                yield* play.run(Deferred.succeed(noRaceReady, undefined), "ready")
                yield* play.run(Effect.sleep("50 millis"))
              })
            ).pipe(Effect.forkChild)
            yield* Deferred.await(noRaceReady)
            yield* Effect.yieldNow
            pushPageError(mainSession, "Error: ignored when failOnPageError=false")
            yield* Effect.yieldNow
            yield* TestClock.adjust("50 millis")
            yield* Fiber.join(noRaceFiber)
          }).pipe(Page.withIsolated())
        }).pipe(Effect.provide(mock.layer))
      }))

    it.effect("lexically scopes given({ timeout }) inside withTimeout without leaking and lazily parses withTimeout durations", () =>
      Effect.gen(function*() {
        const mock = yield* makeMockBrowser((cmd) => {
          if (cmd.method === "Runtime.callFunctionOn") {
            const decl = String(cmd.params?.functionDeclaration ?? "")
            if (decl.includes("return resolve(document, spec).length;")) {
              return okNum(0)
            }
          }
          return undefined
        })

        yield* Effect.gen(function*() {
          // 1. given({ timeout }) inside withTimeout applies to subsequent steps inside that block
          const innerReady = yield* Deferred.make<void>()
          const innerFiber = yield* Effect.scoped(
            Effect.gen(function*() {
              const play = yield* Play.make({ timeout: "200 millis" })
              return yield* play.withTimeout("100 millis", (timed) =>
                Effect.gen(function*() {
                  yield* timed.given({ timeout: "40 millis" })
                  yield* timed.run(Deferred.succeed(innerReady, undefined), "ready")
                  return yield* timed.expect(Locator.css(".never")).toBeAttached()
                }))
            })
          ).pipe(Effect.flip, Effect.forkChild)
          yield* Deferred.await(innerReady)
          yield* Effect.yieldNow
          yield* TestClock.adjust("50 millis")
          const innerErr = yield* Fiber.join(innerFiber)
          assert.isTrue(Play.isPlayError(innerErr))
          assert.strictEqual(expectAssertionError(innerErr.cause).duration, "40ms")

          // 2. After withTimeout exits, outer timeout is restored with zero leak
          const afterOuterReady = yield* Deferred.make<void>()
          const afterOuterFiber = yield* Effect.scoped(
            Effect.gen(function*() {
              const play = yield* Play.make({ timeout: "200 millis" })
              yield* play.withTimeout("100 millis", (timed) => timed.given({ timeout: "40 millis" }))
              yield* play.run(Deferred.succeed(afterOuterReady, undefined), "ready")
              return yield* play.expect(Locator.css(".never")).toBeAttached()
            })
          ).pipe(Effect.flip, Effect.forkChild)
          yield* Deferred.await(afterOuterReady)
          yield* Effect.yieldNow
          yield* TestClock.adjust("210 millis")
          const afterOuterErr = yield* Fiber.join(afterOuterFiber)
          assert.isTrue(Play.isPlayError(afterOuterErr))
          assert.strictEqual(expectAssertionError(afterOuterErr.cause).duration, "200ms")

          // 3. When root never set a timeout, exiting withTimeout restores ambient DefaultTimeout
          const afterAmbientReady = yield* Deferred.make<void>()
          const afterAmbientFiber = yield* Effect.scoped(
            Effect.gen(function*() {
              const play = yield* Play.make()
              yield* play.withTimeout("100 millis", (timed) => timed.given({ timeout: "40 millis" }))
              yield* play.run(Deferred.succeed(afterAmbientReady, undefined), "ready")
              return yield* play.expect(Locator.css(".never")).toBeAttached()
            })
          ).pipe(Browser.withDefaultTimeout("160 millis"), Effect.flip, Effect.forkChild)
          yield* Deferred.await(afterAmbientReady)
          yield* Effect.yieldNow
          yield* TestClock.adjust("170 millis")
          const afterAmbientErr = yield* Fiber.join(afterAmbientFiber)
          assert.isTrue(Play.isPlayError(afterAmbientErr))
          assert.strictEqual(expectAssertionError(afterAmbientErr.cause).duration, "160ms")

          // 4. End-of-scope check (dialogs) runs onFailure under the root timeout cell, not an exited withTimeout cell
          let postCheckHookTimeout: Duration.Duration | undefined = undefined
          const postCheckExit = yield* Effect.exit(
            Effect.scoped(
              Effect.gen(function*() {
                const play = yield* Play.make({
                  timeout: "75 millis",
                  onFailure: () =>
                    Effect.flatMap(Browser.DefaultTimeout, (t) =>
                      Effect.sync(() => {
                        postCheckHookTimeout = t
                      }))
                })
                yield* play.withTimeout("20 millis", (timed) => timed.given({ timeout: "10 millis" }))
                yield* play.dialogs.expect({ match: { type: "alert", message: "never" }, action: Dialogs.dismiss })
              })
            )
          )
          assert.isTrue(Exit.isFailure(postCheckExit))
          if (Exit.isFailure(postCheckExit)) {
            const squashed = Cause.squash(postCheckExit.cause)
            assert.isTrue(Play.isPlayError(squashed))
            if (Play.isPlayError(squashed)) {
              assert.strictEqual(squashed.stepLabel, "play end-check (dialogs)")
            }
          }
          assert.isDefined(postCheckHookTimeout)
          assert.strictEqual(Duration.format(postCheckHookTimeout!), "75ms")

          // 5. withTimeout defers invalid duration parsing (no sync throw at construction time)
          const invalidDurErr = yield* Effect.scoped(
            Effect.gen(function*() {
              const play = yield* Play.make()
              return yield* play.withTimeout("not-a-valid-duration" as any, () => Effect.void)
            })
          ).pipe(Effect.flip)
          assert.isTrue(Play.isPlayError(invalidDurErr))
          assert.strictEqual(invalidDurErr.stepLabel, "withTimeout(not-a-valid-duration)")
        }).pipe(Page.withIsolated(), Effect.provide(mock.layer))
      }))

    it.effect("does not replay stale pageErrors when re-enabling failOnPageError and races pageErrors before entering inTab/asPersona/withClock", () =>
      Effect.gen(function*() {
        const baseMock = yield* makeMockBrowser()
        let blockMethod: string | undefined = undefined
        let blockedSignal: Deferred.Deferred<void> | undefined = undefined
        let heldFrame: string | undefined = undefined

        const gatedTransport = CdpTransport.make({
          send: (frame) => {
            const cmd = JSON.parse(frame) as { readonly method: string }
            if (blockMethod !== undefined && cmd.method === blockMethod) {
              heldFrame = frame
              const sig = blockedSignal
              return sig !== undefined ? Effect.asVoid(Deferred.succeed(sig, undefined)) : Effect.void
            }
            return baseMock.transport.send(frame)
          },
          messages: baseMock.transport.messages
        })

        const releaseHeldFrame = Effect.suspend(() => {
          const frame = heldFrame
          heldFrame = undefined
          return frame !== undefined ? baseMock.transport.send(frame) : Effect.void
        })

        const gatedLayer = Chromium.layerFromCdp().pipe(
          Layer.provide(CdpClient.layer()),
          Layer.provide(Layer.succeed(CdpTransport.CdpTransport, gatedTransport))
        )

        const pushPageError = (sessionId: string | undefined, description: string) =>
          baseMock.pushEvent(
            "Runtime.exceptionThrown",
            {
              timestamp: 1,
              exceptionDetails: {
                exceptionId: 1,
                text: "Uncaught",
                lineNumber: 1,
                columnNumber: 1,
                exception: { type: "object", description }
              }
            },
            sessionId
          )

        yield* Effect.gen(function*() {
          const sessions = yield* Browser.makeSessions({
            alice: { userAgent: "Alice/1.0" }
          })

          yield* Effect.gen(function*() {
            const mainPageId = yield* Page.id
            const mainSession = baseMock.sessionForTarget(mainPageId)

            // 1. Toggling failOnPageError false -> true does NOT replay stale pageErrors
            yield* Effect.scoped(
              Effect.gen(function*() {
                const play = yield* Play.make({ failOnPageError: false })
                yield* play.run(
                  Effect.sync(() => {
                    pushPageError(mainSession, "Error: stale error while disabled")
                  }).pipe(Effect.andThen(Effect.yieldNow), Effect.andThen(Effect.yieldNow)),
                  "emit stale error"
                )
                yield* play.given({ failOnPageError: true })
                yield* play.run(Effect.void, "subsequent step succeeds without stale replay")
              })
            )

            // 2. Stale error is still recorded in pageErrors for expect.noPageErrors() and fresh errors fail immediately
            const staleExpectErr = yield* Effect.scoped(
              Effect.gen(function*() {
                const play = yield* Play.make({ failOnPageError: false })
                yield* play.run(
                  Effect.sync(() => {
                    pushPageError(mainSession, "Error: stale-recorded")
                  }).pipe(Effect.andThen(Effect.yieldNow), Effect.andThen(Effect.yieldNow)),
                  "emit stale error"
                )
                yield* play.given({ failOnPageError: true })
                return yield* play.expect.noPageErrors()
              })
            ).pipe(Effect.flip)
            assert.isTrue(Play.isPlayError(staleExpectErr))
            assert.deepStrictEqual(staleExpectErr.pageErrors, ["Error: stale-recorded"])

            const freshErr = yield* Effect.scoped(
              Effect.gen(function*() {
                const play = yield* Play.make({ failOnPageError: false })
                yield* play.run(
                  Effect.sync(() => {
                    pushPageError(mainSession, "Error: stale-first")
                  }).pipe(Effect.andThen(Effect.yieldNow), Effect.andThen(Effect.yieldNow)),
                  "emit stale"
                )
                yield* play.given({ failOnPageError: true })
                return yield* play.run(
                  Effect.sync(() => {
                    pushPageError(mainSession, "Error: fresh-fatal")
                  }).pipe(Effect.andThen(Effect.yieldNow), Effect.andThen(Effect.yieldNow)),
                  "emit fresh"
                )
              })
            ).pipe(Effect.flip)
            assert.isTrue(Play.isPlayError(freshErr))
            assert.deepStrictEqual(freshErr.pageErrors, ["Error: stale-first", "Error: fresh-fatal"])
            assert.include(String(freshErr.cause), "fresh-fatal")

            // 3. raceFatalErrorBeforeEnter on inTab aborts before entering inner callback
            let innerTabRan = false
            const tabBlocked = yield* Deferred.make<void>()
            blockMethod = "Target.createTarget"
            blockedSignal = tabBlocked
            const tabRaceFiber = yield* Effect.scoped(
              Effect.gen(function*() {
                const play = yield* Play.make({ failOnPageError: true })
                return yield* play.withTabs((tabs) =>
                  tabs.inTab("slow-tab", (tab) =>
                    tab.run(
                      Effect.sync(() => {
                        innerTabRan = true
                      }),
                      "never runs"
                    ))
                )
              })
            ).pipe(Effect.flip, Effect.forkChild)
            yield* Deferred.await(tabBlocked)
            blockMethod = undefined
            blockedSignal = undefined
            pushPageError(mainSession, "Error: crash before inTab enters")
            yield* Effect.yieldNow
            yield* Effect.yieldNow
            yield* releaseHeldFrame
            const tabRaceErr = yield* Fiber.join(tabRaceFiber)
            assert.isTrue(Play.isPlayError(tabRaceErr))
            assert.strictEqual(tabRaceErr.stepLabel, "withTabs > inTab(\"slow-tab\")")
            assert.include(String(tabRaceErr.cause), "crash before inTab enters")
            assert.isFalse(innerTabRan)

            // 4. raceFatalErrorBeforeEnter on asPersona aborts before entering inner callback
            let innerPersonaRan = false
            const personaBlocked = yield* Deferred.make<void>()
            blockMethod = "Target.createTarget"
            blockedSignal = personaBlocked
            const personaRaceFiber = yield* Effect.scoped(
              Effect.gen(function*() {
                const play = yield* Play.make({ failOnPageError: true })
                return yield* play.asPersona(sessions, "alice", (alice) =>
                  alice.run(
                    Effect.sync(() => {
                      innerPersonaRan = true
                    }),
                    "never runs"
                  ))
              })
            ).pipe(Effect.flip, Effect.forkChild)
            yield* Deferred.await(personaBlocked)
            blockMethod = undefined
            blockedSignal = undefined
            pushPageError(mainSession, "Error: crash before asPersona enters")
            yield* Effect.yieldNow
            yield* Effect.yieldNow
            yield* releaseHeldFrame
            const personaRaceErr = yield* Fiber.join(personaRaceFiber)
            assert.isTrue(Play.isPlayError(personaRaceErr))
            assert.strictEqual(personaRaceErr.stepLabel, "asPersona(\"alice\")")
            assert.include(String(personaRaceErr.cause), "crash before asPersona enters")
            assert.isFalse(innerPersonaRan)

            // 5. raceFatalErrorBeforeEnter on withClock aborts before entering inner callback
            let innerClockRan = false
            const clockBlocked = yield* Deferred.make<void>()
            blockMethod = "Page.addScriptToEvaluateOnNewDocument"
            blockedSignal = clockBlocked
            const clockRaceFiber = yield* Effect.scoped(
              Effect.gen(function*() {
                const play = yield* Play.make({ failOnPageError: true })
                return yield* play.withClock("2026-01-01T00:00:00Z", (clocked) =>
                  clocked.run(
                    Effect.sync(() => {
                      innerClockRan = true
                    }),
                    "never runs"
                  ))
              })
            ).pipe(Effect.flip, Effect.forkChild)
            yield* Deferred.await(clockBlocked)
            blockMethod = undefined
            blockedSignal = undefined
            pushPageError(mainSession, "Error: crash before withClock enters")
            yield* Effect.yieldNow
            yield* Effect.yieldNow
            yield* releaseHeldFrame
            const clockRaceErr = yield* Fiber.join(clockRaceFiber)
            assert.isTrue(Play.isPlayError(clockRaceErr))
            assert.strictEqual(clockRaceErr.stepLabel, "withClock(2026-01-01T00:00:00Z)")
            assert.include(String(clockRaceErr.cause), "crash before withClock enters")
            assert.isFalse(innerClockRan)
          }).pipe(Page.withIsolated())
        }).pipe(Effect.provide(gatedLayer))
      }))

    it.effect("auto-installs active dialogs on child pages without shadowing outer handlers and scopes child-page resources to child blocks", () =>
      Effect.gen(function*() {
        const dialogDecisions: Array<{
          readonly sessionId?: string | undefined
          readonly accept: unknown
          readonly promptText?: unknown
        }> = []
        const removedScripts: Array<{ readonly sessionId?: string | undefined; readonly id: string }> = []
        const mock = yield* makeMockBrowser((cmd) => {
          if (cmd.method === "Page.handleJavaScriptDialog") {
            dialogDecisions.push({
              sessionId: cmd.sessionId,
              accept: cmd.params?.accept,
              promptText: cmd.params?.promptText
            })
            return { result: {} }
          }
          if (cmd.method === "Page.removeScriptToEvaluateOnNewDocument") {
            removedScripts.push({
              sessionId: cmd.sessionId,
              id: String(cmd.params?.identifier ?? "")
            })
            return { result: {} }
          }
          return undefined
        })

        const fireDialogOn = (
          sessionId: string | undefined,
          type: "alert" | "confirm" | "prompt",
          message: string
        ) =>
          Effect.sync(() => {
            mock.pushEvent(
              "Page.javascriptDialogOpening",
              { url: "https://app.test", message, type, defaultPrompt: "" },
              sessionId
            )
          }).pipe(Effect.andThen(Effect.yieldNow), Effect.andThen(Effect.yieldNow))

        yield* Effect.gen(function*() {
          const ctxId = yield* BrowserContext.id
          const mainPageId = yield* Page.id
          const mainSession = mock.sessionForTarget(mainPageId)

          // 1. Inactive DialogController does NOT shadow an outer Dialog.withHandler
          const outerHandled: Array<string> = []
          yield* Effect.scoped(
            Effect.gen(function*() {
              const play = yield* Play.make()
              yield* play.run(fireDialogOn(mainSession, "prompt", "outer-prompt"), "fire outer dialog")
            })
          ).pipe(
            Dialog.withHandler((d) =>
              Effect.sync(() => {
                outerHandled.push(d.message)
                return Dialog.accept("from-outer")
              })
            )
          )
          assert.deepStrictEqual(outerHandled, ["outer-prompt"])
          assert.strictEqual(dialogDecisions.length, 1)
          assert.strictEqual(dialogDecisions[0].promptText, "from-outer")

          // 2. Active dialog fallback on main page automatically handles dialogs in inPopup & inTab
          dialogDecisions.length = 0
          yield* Effect.scoped(
            Effect.gen(function*() {
              const play = yield* Play.make({ dialogs: "accept" })
              yield* play.inPopup(
                Effect.sync(() => {
                  mock.pushEvent("Target.targetCreated", {
                    targetInfo: {
                      targetId: "popup-auto-dlg",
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
                  popup.run(
                    Effect.flatMap(Page.id, (id) => fireDialogOn(mock.sessionForTarget(id), "confirm", "popup-auto")),
                    "fire dialog on popup"
                  )
              )
              yield* play.withTabs((tabs) =>
                tabs.inTab("t1", (tab) =>
                  tab.run(
                    Effect.flatMap(Page.id, (id) => fireDialogOn(mock.sessionForTarget(id), "confirm", "tab-auto")),
                    "fire dialog on tab"
                  ))
              )
            })
          )
          assert.strictEqual(dialogDecisions.length, 2)
          assert.strictEqual(dialogDecisions[0].accept, true)
          assert.strictEqual(dialogDecisions[1].accept, true)
          assert.notStrictEqual(dialogDecisions[0].sessionId, mainSession)
          assert.notStrictEqual(dialogDecisions[1].sessionId, mainSession)

          // 3. Dialog fallback set inside a child tab stays scoped to that tab and does not leak to main page
          dialogDecisions.length = 0
          yield* Effect.scoped(
            Effect.gen(function*() {
              const play = yield* Play.make()
              yield* play.withTabs((tabs) =>
                tabs.inTab("child-first", (tab) =>
                  Effect.gen(function*() {
                    yield* tab.given({ dialogs: "accept" })
                    const tabId = yield* Page.id
                    yield* tab.run(fireDialogOn(mock.sessionForTarget(tabId), "confirm", "on-child"), "fire on child")
                  }))
              )
              yield* play.run(fireDialogOn(mainSession, "confirm", "main-after-child"), "fire on main page")
            })
          )
          assert.strictEqual(dialogDecisions.length, 2)
          assert.notStrictEqual(dialogDecisions[0].sessionId, mainSession)
          assert.strictEqual(dialogDecisions[0].accept, true)
          assert.strictEqual(dialogDecisions[1].sessionId, mainSession)
          assert.strictEqual(dialogDecisions[1].accept, false)

          // 4. Child-page scope attachment cleans up initScript & BrowserClock when inPopup / withTabs exits
          removedScripts.length = 0
          let popupSession: string | undefined = undefined
          let tabSession: string | undefined = undefined
          let popupRemovedBeforeExit = false
          let tabRemovedBeforeExit = false
          let tabClockInstalledOnReentry = false

          yield* Effect.scoped(
            Effect.gen(function*() {
              const play = yield* Play.make()
              yield* play.inPopup(
                Effect.sync(() => {
                  mock.pushEvent("Target.targetCreated", {
                    targetInfo: {
                      targetId: "popup-scope-1",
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
                    yield* popup.given({
                      initScript: () => {},
                      clock: "2026-01-01T00:00:00Z"
                    })
                    popupSession = mock.sessionForTarget(yield* Page.id)
                    assert.isTrue(yield* popup.clock.isInstalled())
                  })
              )
              popupRemovedBeforeExit = removedScripts.some((r) => r.sessionId === popupSession)

              yield* play.withTabs((tabs) =>
                Effect.gen(function*() {
                  yield* tabs.inTab("scoped-tab", (tab) =>
                    Effect.gen(function*() {
                      yield* tab.given({ clock: "2026-02-01T00:00:00Z" })
                      tabSession = mock.sessionForTarget(yield* Page.id)
                    }))
                  yield* tabs.inTab("scoped-tab", (tab) =>
                    Effect.gen(function*() {
                      tabClockInstalledOnReentry = yield* tab.clock.isInstalled()
                    }))
                })
              )
              tabRemovedBeforeExit = removedScripts.some((r) => r.sessionId === tabSession)
            })
          )
          assert.isTrue(popupRemovedBeforeExit)
          assert.isTrue(tabClockInstalledOnReentry)
          assert.isTrue(tabRemovedBeforeExit)
        }).pipe(Page.withNew, BrowserContext.withNew(), Effect.provide(mock.layer))
      }))

    it.effect("releases held requests before onFailure hooks (preserving pendingRequests) and propagates or preserves onFailure timeouts", () =>
      Effect.gen(function*() {
        const events: Array<string> = []
        const mock = yield* makeMockBrowser((cmd) => {
          if (cmd.method === "Fetch.failRequest") {
            events.push(`fail:${cmd.params?.requestId}`)
            return { result: {} }
          }
          if (cmd.method === "Fetch.disable") {
            events.push("disable")
            return { result: {} }
          }
          return undefined
        })

        const SaveReq = Network.define("SaveReq", { method: "POST", url: "**/api/save" })

        yield* Effect.gen(function*() {
          const pageId = yield* Page.id
          const sessionId = mock.sessionForTarget(pageId)

          // 1. releaseAll runs BEFORE onFailure hooks (so Page.screenshot() cannot deadlock),
          //    while PlayError.pendingRequests preserves the pending requests snapshot at failure time!
          let hookSawPendingAborted = false
          const err1 = yield* Effect.scoped(
            Effect.gen(function*() {
              const play = yield* Play.make({
                hold: [SaveReq],
                onFailure: () =>
                  Effect.sync(() => {
                    hookSawPendingAborted = events.includes("fail:held-before-hook")
                    events.push("onFailure:ran")
                  })
              })
              yield* play.run(
                Effect.sync(() => {
                  mock.pushEvent(
                    "Fetch.requestPaused",
                    {
                      requestId: "held-before-hook",
                      request: { url: "https://app.test/api/save", method: "POST", headers: {} },
                      frameId: pageId,
                      resourceType: "Fetch"
                    },
                    sessionId
                  )
                }),
                "fire held request"
              )
              yield* play.network.expect(SaveReq)
              return yield* play.run(Effect.fail("step-failed"), "boom")
            })
          ).pipe(Effect.flip)

          assert.isTrue(Play.isPlayError(err1))
          assert.strictEqual(err1.pendingRequests.length, 1)
          assert.include(err1.pendingRequests[0], "SaveReq")
          assert.isTrue(hookSawPendingAborted)
          assert.isBelow(events.indexOf("fail:held-before-hook"), events.indexOf("onFailure:ran"))
          assert.isBelow(events.indexOf("onFailure:ran"), events.indexOf("disable"))

          // 2. onFailure inherits active play timeout from Play.make({ timeout }) and play.withTimeout(...)
          let observedGivenTimeout: Duration.Duration | undefined = undefined
          yield* Effect.scoped(
            Effect.gen(function*() {
              const play = yield* Play.make({
                timeout: "55 millis",
                onFailure: () =>
                  Effect.flatMap(Browser.DefaultTimeout, (t) =>
                    Effect.sync(() => {
                      observedGivenTimeout = t
                    }))
              })
              return yield* play.run(Effect.fail("boom"), "fail-given")
            })
          ).pipe(Effect.flip)
          assert.isDefined(observedGivenTimeout)
          assert.strictEqual(Duration.format(observedGivenTimeout!), "55ms")

          let observedWithTimeout: Duration.Duration | undefined = undefined
          yield* Effect.scoped(
            Effect.gen(function*() {
              const play = yield* Play.make({
                onFailure: () =>
                  Effect.flatMap(Browser.DefaultTimeout, (t) =>
                    Effect.sync(() => {
                      observedWithTimeout = t
                    }))
              })
              return yield* play.withTimeout("35 millis", (timed) => timed.run(Effect.fail("boom"), "fail-withTimeout"))
            })
          ).pipe(Effect.flip)
          assert.isDefined(observedWithTimeout)
          assert.strictEqual(Duration.format(observedWithTimeout!), "35ms")

          // 3. onFailure preserves explicit Browser.withDefaultTimeout(...) wrapped specifically around
          //    play.onFailure(...) when no active timeout override is present at the failure site
          let observedHookOwnTimeout: Duration.Duration | undefined = undefined
          yield* Effect.scoped(
            Effect.gen(function*() {
              const play = yield* Play.make()
              yield* play.onFailure(() =>
                Effect.flatMap(Browser.DefaultTimeout, (t) =>
                  Effect.sync(() => {
                    observedHookOwnTimeout = t
                  }))
              ).pipe(Browser.withDefaultTimeout("65 millis"))
              return yield* play.run(Effect.fail("boom"), "fail-no-active-timeout")
            })
          ).pipe(Effect.flip)
          assert.isDefined(observedHookOwnTimeout)
          assert.strictEqual(Duration.format(observedHookOwnTimeout!), "65ms")

          // 4. onFailure also fires when test fails outside a play step (e.g. plain Effect.fail in Effect.gen)
          let bodyFailLabel: string | undefined = undefined
          yield* Effect.scoped(
            Effect.gen(function*() {
              const play = yield* Play.make({
                onFailure: (ctx) =>
                  Effect.sync(() => {
                    bodyFailLabel = ctx.stepLabel
                  })
              })
              void play
              return yield* Effect.fail("raw-body-error")
            })
          ).pipe(Effect.flip)
          assert.strictEqual(bodyFailLabel, "test body")
        }).pipe(Page.withIsolated(), Effect.provide(mock.layer))
      }))

    it.effect("snapshots pendingRequests, pageErrors, and consoleErrors in onFailure FailureContext before releaseAll", () =>
      Effect.gen(function*() {
        let failCreateTarget = false
        let emitNoiseOnRelease = false
        let nextExceptionId = 1

        const mock = yield* makeMockBrowser((cmd, pushEvent) => {
          if (cmd.method === "Fetch.failRequest") {
            if (emitNoiseOnRelease) {
              pushEvent(
                "Runtime.exceptionThrown",
                {
                  timestamp: 2,
                  exceptionDetails: {
                    exceptionId: nextExceptionId++,
                    text: "Uncaught",
                    lineNumber: 1,
                    columnNumber: 1,
                    exception: { type: "object", description: "TypeError: post-release page noise" }
                  }
                },
                cmd.sessionId
              )
              pushEvent(
                "Runtime.consoleAPICalled",
                {
                  type: "error",
                  args: [{ type: "string", value: "post-release console noise" }],
                  executionContextId: 1,
                  timestamp: 2
                },
                cmd.sessionId
              )
            }
            return { result: {} }
          }
          if (cmd.method === "Target.createTarget" && failCreateTarget) {
            return { error: { code: -32000, message: "tab-open-failed" } }
          }
          if (cmd.method === "Page.navigate" && cmd.params?.url === "https://app.test/setup-fail") {
            queueMicrotask(() => {
              pushEvent(
                "Runtime.exceptionThrown",
                {
                  timestamp: 1,
                  exceptionDetails: {
                    exceptionId: nextExceptionId++,
                    text: "Uncaught",
                    lineNumber: 1,
                    columnNumber: 1,
                    exception: { type: "object", description: "TypeError: setup page boom" }
                  }
                },
                cmd.sessionId
              )
            })
            return { result: { frameId: String(cmd.params?.frameId ?? "target-1"), loaderId: "setup-loader" } }
          }
          return undefined
        })

        const SaveReq = Network.define("SaveReq", { method: "POST", url: "**/api/save*" })

        yield* Effect.gen(function*() {
          const pageId = yield* Page.id
          const sessionId = mock.sessionForTarget(pageId)

          const seedDiagnostics = Effect.fnUntraced(function*(
            play: Play.Play,
            requestId: string,
            url: string,
            pageErr: string,
            consoleErr: string
          ) {
            mock.pushEvent(
              "Fetch.requestPaused",
              {
                requestId,
                request: { url, method: "POST", headers: {} },
                frameId: pageId,
                resourceType: "Fetch"
              },
              sessionId
            )
            mock.pushEvent(
              "Runtime.exceptionThrown",
              {
                timestamp: 1,
                exceptionDetails: {
                  exceptionId: nextExceptionId++,
                  text: "Uncaught",
                  lineNumber: 1,
                  columnNumber: 1,
                  exception: { type: "object", description: pageErr }
                }
              },
              sessionId
            )
            mock.pushEvent(
              "Runtime.consoleAPICalled",
              {
                type: "error",
                args: [{ type: "string", value: consoleErr }],
                executionContextId: 1,
                timestamp: 1
              },
              sessionId
            )
            yield* play.network.expect(SaveReq)
            yield* Effect.yieldNow
            yield* Effect.yieldNow
            assert.strictEqual(play.pageErrors.length, 1)
            assert.strictEqual(play.consoleErrors.length, 1)
          })

          const expectSingleContext = (ctxs: ReadonlyArray<Play.FailureContext>): Play.FailureContext => {
            assert.strictEqual(ctxs.length, 1)
            return ctxs[0]
          }

          // 1. Step failure (failStep)
          const stepContexts: Array<Play.FailureContext> = []
          let stepPendingInHook = -1
          const stepErr = yield* Effect.scoped(
            Effect.gen(function*() {
              const play = yield* Play.make({ hold: [SaveReq] })
              yield* play.onFailure((ctx) =>
                Effect.sync(() => {
                  stepContexts.push(ctx)
                  stepPendingInHook = play.network.pending.length
                })
              )
              yield* seedDiagnostics(
                play,
                "req-step",
                "https://app.test/api/save-step",
                "TypeError: step page boom",
                "step console boom"
              )
              return yield* play.run(Effect.fail("step-failed"), "boom")
            })
          ).pipe(Effect.flip)

          assert.isTrue(Play.isPlayError(stepErr))
          assert.strictEqual(stepPendingInHook, 0)
          const stepCtx = expectSingleContext(stepContexts)
          assert.strictEqual(stepCtx.stepLabel, "boom")
          assert.strictEqual(stepCtx.error, "step-failed")
          assert.deepStrictEqual(stepCtx.pendingRequests, ["SaveReq (POST https://app.test/api/save-step)"])
          assert.deepStrictEqual(stepCtx.pageErrors, ["TypeError: step page boom"])
          assert.deepStrictEqual(stepCtx.consoleErrors, ["step console boom"])
          assert.deepStrictEqual(stepCtx.pendingRequests, stepErr.pendingRequests)
          assert.deepStrictEqual(stepCtx.pageErrors, stepErr.pageErrors)
          assert.deepStrictEqual(stepCtx.consoleErrors, stepErr.consoleErrors)

          // 2. End-of-scope check failure (checkEndOfPlay -> buildEndFailure)
          const endContexts: Array<Play.FailureContext> = []
          let endPendingInHook = -1
          const endExit = yield* Effect.scoped(
            Effect.gen(function*() {
              const play = yield* Play.make({ hold: [SaveReq] })
              yield* play.onFailure((ctx) =>
                Effect.sync(() => {
                  endContexts.push(ctx)
                  endPendingInHook = play.network.pending.length
                })
              )
              yield* seedDiagnostics(
                play,
                "req-end",
                "https://app.test/api/save-end",
                "TypeError: end page boom",
                "end console boom"
              )
            })
          ).pipe(Effect.exit)

          if (!Exit.isFailure(endExit)) {
            return assert.fail("expected end-of-scope check failure")
          }
          const endErr = Cause.squash(endExit.cause)
          if (!Play.isPlayError(endErr)) {
            return assert.fail(`expected PlayError, received: ${String(endErr)}`)
          }
          assert.strictEqual(endPendingInHook, 0)
          const endCtx = expectSingleContext(endContexts)
          assert.strictEqual(endCtx.stepLabel, "play end-check (network)")
          assert.deepStrictEqual(endCtx.pendingRequests, ["SaveReq (POST https://app.test/api/save-end)"])
          assert.deepStrictEqual(endCtx.pageErrors, ["TypeError: end page boom"])
          assert.deepStrictEqual(endCtx.consoleErrors, ["end console boom"])
          assert.deepStrictEqual(endCtx.pendingRequests, endErr.pendingRequests)
          assert.deepStrictEqual(endCtx.pageErrors, endErr.pageErrors)
          assert.deepStrictEqual(endCtx.consoleErrors, endErr.consoleErrors)

          // 3a. Raw non-PlayError test-body failure (Effect.fail) snapshots strictly BEFORE releaseAll
          emitNoiseOnRelease = true
          const bodyContexts: Array<Play.FailureContext> = []
          let bodyPendingInHook = -1
          const bodyErr = yield* Effect.scoped(
            Effect.gen(function*() {
              const play = yield* Play.make({ hold: [SaveReq] })
              yield* play.onFailure((ctx) =>
                Effect.sync(() => {
                  bodyContexts.push(ctx)
                  bodyPendingInHook = play.network.pending.length
                })
              )
              yield* seedDiagnostics(
                play,
                "req-body",
                "https://app.test/api/save-body",
                "TypeError: body page boom",
                "body console boom"
              )
              return yield* Effect.fail("raw-body-error")
            })
          ).pipe(Effect.flip)
          emitNoiseOnRelease = false

          assert.strictEqual(bodyErr, "raw-body-error")
          assert.strictEqual(bodyPendingInHook, 0)
          const bodyCtx = expectSingleContext(bodyContexts)
          assert.strictEqual(bodyCtx.stepLabel, "test body")
          assert.strictEqual(bodyCtx.error, "raw-body-error")
          assert.deepStrictEqual(bodyCtx.pendingRequests, ["SaveReq (POST https://app.test/api/save-body)"])
          assert.deepStrictEqual(bodyCtx.pageErrors, ["TypeError: body page boom"])
          assert.deepStrictEqual(bodyCtx.consoleErrors, ["body console boom"])

          // 3b. Raw test-body thrown Error (defect) snapshots BEFORE releaseAll
          const throwContexts: Array<Play.FailureContext> = []
          let throwPendingInHook = -1
          const throwExit = yield* Effect.scoped(
            Effect.gen(function*() {
              const play = yield* Play.make({ hold: [SaveReq] })
              yield* play.onFailure((ctx) =>
                Effect.sync(() => {
                  throwContexts.push(ctx)
                  throwPendingInHook = play.network.pending.length
                })
              )
              yield* seedDiagnostics(
                play,
                "req-throw",
                "https://app.test/api/save-throw",
                "TypeError: throw page boom",
                "throw console boom"
              )
              throw new Error("sync-body-throw")
            })
          ).pipe(Effect.exit)

          assert.isTrue(Exit.isFailure(throwExit))
          assert.strictEqual(throwPendingInHook, 0)
          const throwCtx = expectSingleContext(throwContexts)
          assert.strictEqual(throwCtx.stepLabel, "test body")
          assert.instanceOf(throwCtx.error, Error)
          assert.strictEqual((throwCtx.error as Error).message, "sync-body-throw")
          assert.deepStrictEqual(throwCtx.pendingRequests, ["SaveReq (POST https://app.test/api/save-throw)"])
          assert.deepStrictEqual(throwCtx.pageErrors, ["TypeError: throw page boom"])
          assert.deepStrictEqual(throwCtx.consoleErrors, ["throw console boom"])

          // 4. inTab entry failure (failEntry in makeTabbedCursor)
          failCreateTarget = true
          const tabContexts: Array<Play.FailureContext> = []
          let tabPendingInHook = -1
          const tabErr = yield* Effect.scoped(
            Effect.gen(function*() {
              const play = yield* Play.make({ hold: [SaveReq] })
              yield* play.onFailure((ctx) =>
                Effect.sync(() => {
                  tabContexts.push(ctx)
                  tabPendingInHook = play.network.pending.length
                })
              )
              yield* seedDiagnostics(
                play,
                "req-tab",
                "https://app.test/api/save-tab",
                "TypeError: tab page boom",
                "tab console boom"
              )
              return yield* play.withTabs((tabs) => tabs.inTab("broken", (tab) => tab.run(Effect.void, "never")))
            })
          ).pipe(Effect.flip)
          failCreateTarget = false

          assert.isTrue(Play.isPlayError(tabErr))
          assert.strictEqual(tabErr.stepLabel, "withTabs > inTab(\"broken\")")
          assert.strictEqual(tabPendingInHook, 0)
          const tabCtx = expectSingleContext(tabContexts)
          assert.strictEqual(tabCtx.stepLabel, "withTabs > inTab(\"broken\")")
          assert.deepStrictEqual(tabCtx.pendingRequests, ["SaveReq (POST https://app.test/api/save-tab)"])
          assert.deepStrictEqual(tabCtx.pageErrors, ["TypeError: tab page boom"])
          assert.deepStrictEqual(tabCtx.consoleErrors, ["tab console boom"])
          assert.deepStrictEqual(tabCtx.pendingRequests, tabErr.pendingRequests)
          assert.deepStrictEqual(tabCtx.pageErrors, tabErr.pageErrors)
          assert.deepStrictEqual(tabCtx.consoleErrors, tabErr.consoleErrors)

          // 5. Setup failure inside Play.make (cursor.given -> failStep -> lastFailure)
          const setupContexts: Array<Play.FailureContext> = []
          const setupErr = yield* Effect.scoped(
            Play.make({
              url: "https://app.test/setup-fail",
              failOnPageError: true,
              onFailure: (ctx) =>
                Effect.sync(() => {
                  setupContexts.push(ctx)
                })
            })
          ).pipe(Effect.flip)

          assert.isTrue(Play.isPlayError(setupErr))
          const setupCtx = expectSingleContext(setupContexts)
          assert.strictEqual(setupCtx.stepLabel, setupErr.stepLabel)
          assert.deepStrictEqual(setupCtx.pageErrors, ["TypeError: setup page boom"])
          assert.deepStrictEqual(setupCtx.pendingRequests, [])
          assert.deepStrictEqual(setupCtx.consoleErrors, [])

          // 6. Foreign/manual PlayError preserves this play's pre-release diagnostics in test-body context
          const manualErr = new Play.PlayError({
            stepIndex: 99,
            stepLabel: "manual",
            transcript: [],
            pendingRequests: [],
            pageErrors: [],
            consoleErrors: [],
            cause: "manual-cause"
          })
          const manualContexts: Array<Play.FailureContext> = []
          const caughtManual = yield* Effect.scoped(
            Effect.gen(function*() {
              const play = yield* Play.make({ hold: [SaveReq] })
              yield* play.onFailure((ctx) =>
                Effect.sync(() => {
                  manualContexts.push(ctx)
                })
              )
              yield* seedDiagnostics(
                play,
                "req-manual",
                "https://app.test/api/save-manual",
                "TypeError: manual page boom",
                "manual console boom"
              )
              return yield* Effect.fail(manualErr)
            })
          ).pipe(Effect.flip)

          assert.strictEqual(caughtManual, manualErr)
          const manualCtx = expectSingleContext(manualContexts)
          assert.strictEqual(manualCtx.stepLabel, "test body")
          assert.strictEqual(manualCtx.error, manualErr)
          assert.deepStrictEqual(manualCtx.pendingRequests, ["SaveReq (POST https://app.test/api/save-manual)"])
          assert.deepStrictEqual(manualCtx.pageErrors, ["TypeError: manual page boom"])
          assert.deepStrictEqual(manualCtx.consoleErrors, ["manual console boom"])
        }).pipe(Page.withIsolated(), Effect.provide(mock.layer))
      }))

    it.effect("Play.open acquires an isolated page with context options from BrowserPool and closes it cleanly", () =>
      Effect.gen(function*() {
        const mock = yield* makeMockBrowser()
        const poolLayer = BrowserPool.layerFromBrowser().pipe(Layer.provide(mock.layer))

        yield* Effect.gen(function*() {
          const pageId = yield* Effect.scoped(
            Effect.gen(function*() {
              const play = yield* Play.open({
                context: { viewport: { width: 900, height: 600 } }
              })
              return yield* play.run(Page.id, "read page id")
            })
          )
          assert.isAbove(pageId.length, 0)
          const cmds = yield* mock.sentCommands
          assert.isTrue(
            cmds.some(
              (c) =>
                c.method === "Emulation.setDeviceMetricsOverride" &&
                c.params?.width === 900 &&
                c.params?.height === 600
            )
          )
        }).pipe(Effect.provide(Layer.merge(mock.layer, poolLayer)))
      }))

    it.effect("cleans up failed Play.open / Play.make immediately without leaking pool slots or phantom end-check defects", () =>
      Effect.gen(function*() {
        let onFailureCalls = 0
        const mock = yield* makeMockBrowser((cmd) => {
          if (cmd.method === "Page.navigate") {
            const targetUrl = String(cmd.params?.url ?? "")
            if (targetUrl.includes("crash-on-load")) {
              return { result: { frameId: "f", errorText: "net::ERR_CONNECTION_REFUSED" } }
            }
            return { result: { frameId: "f" } }
          }
          return undefined
        })
        const poolLayer = BrowserPool.layerFromBrowser({ maxPages: 2 }).pipe(Layer.provide(mock.layer))

        // Inside one shared Scope, repeatedly fail Play.open (> maxPagesPerBrowser = 2) and catch with Effect.flip:
        // must neither deadlock the pool nor die with a phantom end-of-scope defect on scope close!
        yield* Effect.scoped(
          Effect.gen(function*() {
            for (let i = 0; i < 4; i++) {
              const err = yield* Play.open({
                url: `https://crash-on-load.test/${i}`,
                failOnPageError: true,
                onFailure: () =>
                  Effect.sync(() => {
                    onFailureCalls += 1
                  })
              }).pipe(Effect.flip)
              assert.isTrue(Play.isPlayError(err))
            }

            // A subsequent healthy Play.open still acquires a slot immediately
            const healthy = yield* Play.open({ url: "https://healthy.test/" })
            assert.isTrue(Play.isPlay(healthy))
          })
        ).pipe(Effect.provide(Layer.merge(mock.layer, poolLayer)))
        assert.strictEqual(onFailureCalls, 4)

        // Same for failed Play.make inside a shared Page scope: no phantom end-check defect when outer scope exits cleanly
        yield* Effect.scoped(
          Effect.gen(function*() {
            const pageId = yield* Page.id
            const sessionId = mock.sessionForTarget(pageId)
            const err = yield* Play.make({
              failOnPageError: true,
              url: "https://crash-on-load.test/make"
            }).pipe(Effect.flip)
            assert.isTrue(Play.isPlayError(err))
            // Even if a pageError was emitted before Play.make failed, no orphaned finalizer remains on outer Scope
            mock.pushEvent(
              "Runtime.exceptionThrown",
              {
                timestamp: 1,
                exceptionDetails: {
                  exceptionId: 1,
                  text: "Uncaught",
                  lineNumber: 1,
                  columnNumber: 1,
                  exception: { type: "object", description: "Error: late" }
                }
              },
              sessionId
            )
            yield* Effect.yieldNow
          })
        ).pipe(Page.withIsolated(), Effect.provide(mock.layer))
      }))

    it.effect("covers play.expect.all child-cursor binding & noPageErrors aggregation, given guard disabling, dialogs.during numbering, navigation void/ignoreCache/lazy timeout, withClock default, and TabbedPlay prototype", () =>
      Effect.gen(function*() {
        const reloadParams: Array<Record<string, unknown>> = []
        const evalContextIds: Array<unknown> = []
        let activePageId = "target-1"

        const mock = yield* makeMockBrowser(
          makeNavAndContentHandler((cmd, pushEvent) => {
            if (cmd.method === "Page.navigate") {
              const frameId = activePageId
              const url = String(cmd.params?.url ?? "about:blank")
              const loaderId = `loader-${cmd.id}`
              queueMicrotask(() => {
                pushEvent("Page.frameNavigated", { frame: { id: frameId, url, name: "" } }, cmd.sessionId)
                pushEvent(
                  "Page.lifecycleEvent",
                  { frameId, loaderId, name: "DOMContentLoaded", timestamp: 1 },
                  cmd.sessionId
                )
                pushEvent("Page.lifecycleEvent", { frameId, loaderId, name: "load", timestamp: 2 }, cmd.sessionId)
              })
              return { result: { frameId, loaderId } }
            }
            if (cmd.method === "Page.reload") {
              reloadParams.push((cmd.params as Record<string, unknown>) ?? {})
              const frameId = activePageId
              const loaderId = `reload-${cmd.id}`
              queueMicrotask(() => {
                pushEvent(
                  "Page.frameNavigated",
                  { frame: { id: frameId, url: "https://app.test/page", name: "" } },
                  cmd.sessionId
                )
                pushEvent(
                  "Page.lifecycleEvent",
                  { frameId, loaderId, name: "DOMContentLoaded", timestamp: 1 },
                  cmd.sessionId
                )
                pushEvent("Page.lifecycleEvent", { frameId, loaderId, name: "load", timestamp: 2 }, cmd.sessionId)
              })
              return { result: {} }
            }
            if (cmd.method === "Page.getNavigationHistory") {
              return {
                result: {
                  currentIndex: 1,
                  entries: [
                    { id: 1, url: "https://app.test/prev", title: "Prev" },
                    { id: 2, url: "https://app.test/curr", title: "Curr" },
                    { id: 3, url: "https://app.test/next", title: "Next" }
                  ]
                }
              }
            }
            if (cmd.method === "Page.navigateToHistoryEntry") {
              const frameId = activePageId
              const loaderId = `hist-${cmd.id}`
              queueMicrotask(() => {
                pushEvent(
                  "Page.frameNavigated",
                  { frame: { id: frameId, url: "https://app.test/hist", name: "" } },
                  cmd.sessionId
                )
                pushEvent(
                  "Page.lifecycleEvent",
                  { frameId, loaderId, name: "DOMContentLoaded", timestamp: 1 },
                  cmd.sessionId
                )
                pushEvent("Page.lifecycleEvent", { frameId, loaderId, name: "load", timestamp: 2 }, cmd.sessionId)
              })
              return { result: {} }
            }
            if (cmd.method === "Page.getFrameTree") {
              return {
                result: {
                  frameTree: {
                    frame: {
                      id: activePageId,
                      loaderId: "l-main",
                      url: "https://app.test/",
                      domainAndRegistry: "",
                      securityOrigin: "https://app.test",
                      mimeType: "text/html",
                      secureContextType: "Secure",
                      crossOriginIsolatedContextType: "NotIsolated",
                      gatedAPIFeatures: []
                    },
                    childFrames: [{
                      frame: {
                        id: "child-frame-1",
                        parentId: activePageId,
                        loaderId: "l-child",
                        url: "https://app.test/sub",
                        domainAndRegistry: "",
                        securityOrigin: "https://app.test",
                        mimeType: "text/html",
                        secureContextType: "Secure",
                        crossOriginIsolatedContextType: "NotIsolated",
                        gatedAPIFeatures: []
                      }
                    }]
                  }
                }
              }
            }
            if (cmd.method === "DOM.describeNode" && cmd.params?.objectId === "iframe-node-1") {
              return {
                result: {
                  node: {
                    nodeId: 20,
                    backendNodeId: 20,
                    nodeType: 1,
                    nodeName: "IFRAME",
                    localName: "iframe",
                    nodeValue: "",
                    frameId: "child-frame-1"
                  }
                }
              }
            }
            if (cmd.method === "Runtime.callFunctionOn") {
              const decl = String(cmd.params?.functionDeclaration ?? "")
              const ctxId = cmd.params?.executionContextId
              const args = (cmd.params?.arguments as Array<{ value?: any }>) ?? []
              const sel = String(args[0]?.value?.selector ?? "")
              if (decl.includes("document.title")) {
                return okStr("Host Page")
              }
              if (decl.includes("point: { x, y }")) {
                return okObj({ status: "ok", point: { x: 10, y: 10 } })
              }
              if (sel === "iframe.sub" && decl.includes("return { count:")) {
                return okObj({ count: 1 })
              }
              if (sel === "iframe.sub" && decl.includes("els.length === 1 ? els[0] : null")) {
                return { result: { result: { type: "object", objectId: "iframe-node-1" } } }
              }
              if (sel === ".inner-only") {
                evalContextIds.push(ctxId)
                return okObj({ count: 1, anyVisible: ctxId === 202 })
              }
              if (sel === ".never-visible") {
                return okObj({ count: 1, anyVisible: false })
              }
            }
            return undefined
          })
        )

        yield* Effect.gen(function*() {
          const pageId = yield* Page.id
          activePageId = pageId
          const sessionId = mock.sessionForTarget(pageId)
          mock.pushEvent(
            "Runtime.executionContextCreated",
            {
              context: {
                id: 202,
                origin: "https://app.test",
                name: "",
                auxData: { frameId: "child-frame-1", isDefault: true }
              }
            },
            sessionId
          )
          yield* Effect.yieldNow

          // 1. play.expect.all preserves child-cursor Frame/timeout binding and aggregates noPageErrors/noConsoleErrors
          yield* Effect.scoped(
            Effect.gen(function*() {
              const play = yield* Play.make()
              yield* play.withinFrame(Locator.css("iframe.sub"), (frame) =>
                play.expect.all(
                  play.expect.title("Host Page"),
                  frame.expect(Locator.css(".inner-only")).toBeVisible({ timeout: "0 millis" }),
                  play.expect.noPageErrors(),
                  play.expect.noConsoleErrors()
                ))
              // No double recording from noPageErrors / noConsoleErrors inside expect.all: only 1 step recorded!
              assert.strictEqual(play.transcript.length, 1)
              assert.include(evalContextIds, 202)

              // Child timeout binding inside play.expect.all
              const timedFailFiber = yield* play.withTimeout("40 millis", (timed) =>
                play.expect.all(
                  timed.expect(Locator.css(".never-visible")).toBeVisible(),
                  play.expect.title("Host Page")
                )).pipe(Effect.flip, Effect.forkChild)
              yield* TestClock.adjust("50 millis")
              const timedFail = yield* Fiber.join(timedFailFiber)
              assert.isTrue(Play.isPlayError(timedFail))
              assert.include(timedFail.message, "40ms")

              // Emit both pageError & consoleError, then verify play.expect.all aggregates all 3 failures concurrently
              mock.pushEvent(
                "Runtime.exceptionThrown",
                {
                  timestamp: 1,
                  exceptionDetails: {
                    exceptionId: 1,
                    text: "Uncaught",
                    lineNumber: 1,
                    columnNumber: 1,
                    exception: { type: "object", description: "Error: page-boom" }
                  }
                },
                sessionId
              )
              mock.pushEvent(
                "Runtime.consoleAPICalled",
                {
                  type: "error",
                  args: [{ type: "string", value: "console-boom" }],
                  executionContextId: 1,
                  timestamp: 1
                },
                sessionId
              )
              yield* Effect.yieldNow
              yield* Effect.yieldNow

              const aggErr = yield* play.expect.all(
                play.expect(Locator.css(".never-visible")).toBeVisible({ timeout: "0 millis" }),
                play.expect.noPageErrors(),
                play.expect.noConsoleErrors()
              ).pipe(Effect.flip)
              assert.isTrue(Play.isPlayError(aggErr))
              assert.include(aggErr.stepLabel, "Play.expect.noPageErrors()")
              assert.include(aggErr.stepLabel, "Play.expect.noConsoleErrors()")
              assert.include(aggErr.message, "3 of 3 failed:")
              assert.include(aggErr.message, "page-boom")
              assert.include(aggErr.message, "console-boom")
            })
          )

          // 2. play.given({ failOnPageError: false }) and failOnConsoleError: false unblock after catching a fatal error
          yield* Effect.scoped(
            Effect.gen(function*() {
              const play = yield* Play.make({ failOnPageError: true, failOnConsoleError: true })
              mock.pushEvent(
                "Runtime.exceptionThrown",
                {
                  timestamp: 1,
                  exceptionDetails: {
                    exceptionId: 1,
                    text: "Uncaught",
                    lineNumber: 1,
                    columnNumber: 1,
                    exception: { type: "object", description: "Error: expected-crash" }
                  }
                },
                sessionId
              )
              mock.pushEvent(
                "Runtime.consoleAPICalled",
                {
                  type: "error",
                  args: [{ type: "string", value: "expected-console-crash" }],
                  executionContextId: 1,
                  timestamp: 1
                },
                sessionId
              )
              yield* Effect.yieldNow
              yield* Effect.yieldNow

              const caught = yield* Effect.exit(play.expect.title("Host Page"))
              assert.isTrue(Exit.isFailure(caught))

              // Now disable both guards via play.given — must NOT be blocked by the previous fatal errors!
              yield* play.given({ failOnPageError: false, failOnConsoleError: false })
              yield* play.expect.title("Host Page")
            })
          )

          // 3. play.dialogs.during(play.click(...), ...) keeps monotonic transcript step numbering (1, then 2)
          yield* Effect.scoped(
            Effect.gen(function*() {
              const play = yield* Play.make()
              yield* play.dialogs.during(
                play.click(Locator.css(".delete-btn")).pipe(
                  Effect.tap(() =>
                    Effect.sync(() => {
                      mock.pushEvent(
                        "Page.javascriptDialogOpening",
                        { url: "https://app.test", message: "Delete?", type: "confirm", defaultPrompt: "" },
                        sessionId
                      )
                    }).pipe(Effect.andThen(Effect.yieldNow), Effect.andThen(Effect.yieldNow))
                  )
                ),
                Dialogs.accept()
              )
              assert.deepStrictEqual(
                play.transcript.map((s) => s.index),
                [1, 2]
              )
              assert.include(play.transcript[0].label, "Locator.click")
              assert.include(play.transcript[1].label, "Dialogs.during")

              // Failing dialogs.during(play.click(...), ...) also keeps monotonic numbering (3, then failed 4)
              const missingDialogErr = yield* play.dialogs.during(
                play.click(Locator.css(".delete-btn")),
                Dialogs.accept()
              ).pipe(Effect.flip)
              assert.isTrue(Play.isPlayError(missingDialogErr))
              assert.strictEqual(missingDialogErr.stepIndex, 4)
              assert.deepStrictEqual(
                missingDialogErr.transcript.map((s) => s.index),
                [1, 2, 3, 4]
              )
            })
          )

          // 4. Navigation methods return void at runtime, forward ignoreCache, fail lazily on invalid timeout,
          //    withClock works with 1 arg, and TabbedPlay inherits Object.prototype
          yield* Effect.scoped(
            Effect.gen(function*() {
              const play = yield* Play.make()
              const gotoRes = yield* play.goto("https://app.test/page")
              const reloadRes = yield* play.reload({ ignoreCache: true })
              const backRes = yield* play.goBack()
              const fwdRes = yield* play.goForward()
              assert.strictEqual(gotoRes, undefined)
              assert.strictEqual(reloadRes, undefined)
              assert.strictEqual(backRes, undefined)
              assert.strictEqual(fwdRes, undefined)
              assert.strictEqual(reloadParams.at(-1)?.ignoreCache, true)

              // Invalid timeout fails lazily as PlayError (does not throw synchronously at construction time!)
              const badTimeoutEffect = play.goto("https://app.test/bad-timeout", { timeout: "not-a-duration" as any })
              const badTimeoutErr = yield* badTimeoutEffect.pipe(Effect.flip)
              assert.isTrue(Play.isPlayError(badTimeoutErr))

              // withClock without options defaults cleanly
              yield* play.withClock((clocked) =>
                Effect.gen(function*() {
                  const installed = yield* clocked.clock.isInstalled()
                  assert.isTrue(installed)
                })
              )

              // TabbedPlay inherits Object.prototype (String(tabs) does not throw)
              yield* play.withTabs((tabs) =>
                Effect.sync(() => {
                  assert.strictEqual(String(tabs), "[object Object]")
                  assert.isTrue(Object.prototype.hasOwnProperty.call(tabs, "inTab"))
                })
              )
            })
          )
        }).pipe(Page.withIsolated(), Effect.provide(mock.layer))
      }))
  })
})

// Verify Play.open with @effect/vitest layer(BrowserPool, { excludeTestServices: true })
let poolTitleCalls = 0
const mockPoolLayer = Layer.unwrap(
  Effect.map(
    makeMockBrowser(makeNavAndContentHandler((cmd) => {
      if (cmd.method === "Runtime.callFunctionOn") {
        const decl = String(cmd.params?.functionDeclaration ?? "")
        if (decl.includes("document.title")) {
          poolTitleCalls++
          return okStr(poolTitleCalls >= 2 ? "Pool Play" : "Loading...")
        }
      }
      return undefined
    })),
    (mock) => BrowserPool.layerFromBrowser().pipe(Layer.provide(mock.layer))
  )
)

layer(mockPoolLayer, { excludeTestServices: true })("Play.open with @effect/vitest BrowserPool layer", (it) => {
  it.effect("acquires isolated page from BrowserPool, polls on live clock, and supports withTabs", () =>
    Effect.gen(function*() {
      const play = yield* Play.open({
        timeout: "1 second",
        context: { viewport: { width: 1280, height: 720 } }
      })
      yield* play.expect.title("Pool Play", { interval: "10 millis" })
      yield* play.withTabs((tabs) =>
        tabs.inTab("second", (tab) =>
          Effect.gen(function*() {
            yield* tab.goto("https://app.test/tab-2")
            yield* tab.expect.url("https://app.test/tab-2")
          }))
      )
    }))

  it.effect("times out cleanly on live clock when title never matches", () =>
    Effect.gen(function*() {
      const play = yield* Play.open()
      const err = yield* play.expect.title("Never Matches", { timeout: "30 millis", interval: "10 millis" }).pipe(
        Effect.flip
      )
      assert.isTrue(Play.isPlayError(err))
    }))
})

// Verify Play.make with @effect/vitest layer(Page.Page only, without Frame.Frame) auto-provides Frame.Frame
const mockPageOnlyLayer: Layer.Layer<Page.Page, BrowserError.BrowserError> = Layer.unwrap(
  Effect.map(
    makeMockBrowser((cmd) => {
      if (cmd.method === "Runtime.callFunctionOn") {
        const decl = String(cmd.params?.functionDeclaration ?? "")
        if (decl.includes("document.title")) return okStr("Page Layer Play")
        if (decl.includes("el.innerText ?? \"\"")) return okObj({ status: "ok", value: "Frame OK" })
      }
      return undefined
    }),
    (mock) =>
      Layer.effect(
        Page.Page,
        Effect.flatMap(Page.Page, (p) => Effect.succeed(p))
      ).pipe(
        Layer.provide(Page.layerIsolated()),
        Layer.provide(mock.layer)
      )
  )
)

layer(mockPageOnlyLayer)("Play.make with @effect/vitest Page-only layer", (it) => {
  it.effect("auto-derives Frame.Frame from Page.Page when layer only supplies Page.Page", () =>
    Effect.gen(function*() {
      const play = yield* Play.make()
      yield* play.expect.title("Page Layer Play")
      yield* play.expect(Locator.css(".status")).toHaveText("Frame OK")
    }))
})

describe("Play cursor isolation and fatal-error consumption", () => {
  it.effect("isolates child timeout/failOnPageError/dialogs/onFailure, clears consumed fatal errors, and unholds requests during onFailure", () =>
    Effect.gen(function*() {
      const Save = Network.define("Save", { method: "POST", url: "https://app.test/api/save" })
      const continued: Array<string> = []
      const hookLog: Array<string> = []

      const mock = yield* makeMockBrowser((cmd) => {
        if (cmd.method === "Fetch.continueRequest") {
          continued.push(String(cmd.params?.requestId ?? ""))
          return { result: {} }
        }
        if (cmd.method === "Runtime.callFunctionOn") {
          const decl = String(cmd.params?.functionDeclaration ?? "")
          if (decl.includes("point: { x, y }")) {
            return { result: { result: { type: "object", value: { status: "ok", point: { x: 10, y: 10 } } } } }
          }
          if (decl.includes("el.checked")) {
            return { result: { result: { type: "object", value: { status: "ok", value: true } } } }
          }
          return { result: { result: { type: "object", value: { status: "ok" } } } }
        }
        return undefined
      })

      yield* Effect.gen(function*() {
        const ctxId = yield* BrowserContext.id
        const mainId = yield* Page.id
        const mainSession = mock.sessionForTarget(mainId)

        const err = yield* Effect.scoped(
          Effect.gen(function*() {
            const play = yield* Play.make({
              timeout: "5 seconds",
              failOnPageError: true,
              hold: [Save]
            })

            // Exercise previously uncovered Play cursor helpers
            const loc = Locator.css("#btn")
            yield* play.dblclick(loc)
            yield* play.blur(loc)
            yield* play.uncheck(loc)
            yield* play.scrollIntoViewIfNeeded(loc)

            // 1. Consumed fatal pageError is NOT sticky when caught by caller
            const caught = yield* play.run(
              Effect.sync(() => {
                mock.pushEvent(
                  "Runtime.exceptionThrown",
                  {
                    timestamp: 1,
                    exceptionDetails: { exceptionId: 1, text: "transient crash", lineNumber: 0, columnNumber: 0 }
                  },
                  mainSession
                )
              }).pipe(Effect.andThen(Effect.yieldNow), Effect.andThen(Effect.yieldNow)),
              "trigger crash"
            ).pipe(Effect.flip)
            assert.isTrue(Play.isPlayError(caught))
            // Subsequent step succeeds without re-failing on the consumed pageError
            yield* play.run(Effect.void, "after caught crash")

            // 2. Child popup cursor isolates timeout, failOnPageError, dialog queue, and scoped onFailure hook
            yield* play.dialogs.expect({ match: { type: "alert", message: "main-only" }, action: Dialogs.accept() })
            yield* play.inPopup(
              Effect.sync(() => {
                mock.pushEvent("Target.targetCreated", {
                  targetInfo: {
                    targetId: "pop-iso",
                    type: "page",
                    title: "Pop",
                    url: "https://app.test/pop",
                    attached: false,
                    openerId: mainId,
                    browserContextId: ctxId
                  }
                })
              }),
              (popup) =>
                Effect.gen(function*() {
                  yield* popup.given({
                    timeout: "250 millis",
                    failOnPageError: false,
                    onFailure: () =>
                      Effect.sync(() => {
                        hookLog.push("popup-hook")
                      })
                  })
                  const popSession = mock.sessionForTarget(yield* Page.id)
                  // Popup page error is ignored because popup disabled failOnPageError
                  yield* popup.run(
                    Effect.sync(() => {
                      mock.pushEvent(
                        "Runtime.exceptionThrown",
                        {
                          timestamp: 2,
                          exceptionDetails: { exceptionId: 2, text: "popup-ignored", lineNumber: 0, columnNumber: 0 }
                        },
                        popSession
                      )
                      // Popup dialog does NOT steal main page's queued "main-only" expectation
                      mock.pushEvent(
                        "Page.javascriptDialogOpening",
                        { url: "https://app.test/pop", message: "popup-unexpected", type: "alert", defaultPrompt: "" },
                        popSession
                      )
                    }).pipe(Effect.andThen(Effect.yieldNow), Effect.andThen(Effect.yieldNow)),
                    "popup error and dialog"
                  )
                })
            )

            // Main timeout was NOT mutated to 250ms by popup.given
            const rootTimeout = yield* play.run(Browser.DefaultTimeout, "read root timeout")
            assert.strictEqual(Duration.toMillis(rootTimeout!), 5000)

            // Main page's queued dialog is STILL unconsumed and now consumes cleanly on main page
            yield* play.run(
              Effect.sync(() => {
                mock.pushEvent(
                  "Page.javascriptDialogOpening",
                  { url: "https://app.test", message: "main-only", type: "alert", defaultPrompt: "" },
                  mainSession
                )
              }).pipe(Effect.andThen(Effect.yieldNow), Effect.andThen(Effect.yieldNow)),
              "fire main dialog"
            )
            yield* play.dialogs.expectAllConsumed()

            // 3. New requests triggered while onFailure runs bypass released hold routes instead of deadlocking
            yield* play.onFailure(() =>
              Effect.sync(() => {
                hookLog.push("root-hook")
                mock.pushEvent(
                  "Fetch.requestPaused",
                  {
                    requestId: "req-during-hook",
                    request: { url: "https://app.test/api/save", method: "POST", headers: {} }
                  },
                  mainSession
                )
              }).pipe(Effect.andThen(Effect.yieldNow), Effect.andThen(Effect.yieldNow))
            )

            return yield* play.run(Effect.fail("final-boom"), "fail intentionally")
          })
        ).pipe(Effect.flip)

        assert.isTrue(Play.isPlayError(err))
        // Cleanly exited popup's onFailure hook must NOT run on unrelated later root failure
        assert.deepStrictEqual(hookLog, ["root-hook"])
        assert.include(continued, "req-during-hook")

        // 4. Scoped onFailure hook inside a failing popup DOES run on a PlayError step failure,
        //    whereas a caught popup failure with the same primitive error message does NOT leak.
        const scopedHooks: Array<string> = []
        const popupStepErr = yield* Effect.scoped(
          Effect.gen(function*() {
            const play = yield* Play.make()
            const caughtPopup = yield* play.inPopup(
              Effect.sync(() => {
                mock.pushEvent("Target.targetCreated", {
                  targetInfo: {
                    targetId: "pop-caught",
                    type: "page",
                    title: "Caught",
                    url: "https://app.test/caught",
                    attached: false,
                    openerId: mainId,
                    browserContextId: ctxId
                  }
                })
              }),
              (popup) =>
                Effect.gen(function*() {
                  yield* popup.onFailure(() =>
                    Effect.sync(() => {
                      scopedHooks.push("caught-popup-hook")
                    })
                  )
                  return yield* popup.run(Effect.fail("same-msg"), "caught failure")
                })
            ).pipe(Effect.flip)
            assert.isTrue(Play.isPlayError(caughtPopup))

            return yield* play.inPopup(
              Effect.sync(() => {
                mock.pushEvent("Target.targetCreated", {
                  targetInfo: {
                    targetId: "pop-fail",
                    type: "page",
                    title: "Fail",
                    url: "https://app.test/fail",
                    attached: false,
                    openerId: mainId,
                    browserContextId: ctxId
                  }
                })
              }),
              (popup) =>
                Effect.gen(function*() {
                  yield* popup.onFailure(() =>
                    Effect.sync(() => {
                      scopedHooks.push("active-popup-hook")
                    })
                  )
                  return yield* popup.run(Effect.fail("same-msg"), "active failure")
                })
            )
          })
        ).pipe(Effect.flip)
        assert.isTrue(Play.isPlayError(popupStepErr))
        assert.deepStrictEqual(scopedHooks, ["active-popup-hook"])

        // 5. Uncaught pageError occurring AFTER entering inPopup is NOT swallowed by outer raceFatalErrorBeforeEnter
        const innerPageErrExit = yield* Effect.exit(
          Effect.scoped(
            Effect.gen(function*() {
              const play = yield* Play.make({ failOnPageError: true })
              yield* play.inPopup(
                Effect.sync(() => {
                  mock.pushEvent("Target.targetCreated", {
                    targetInfo: {
                      targetId: "pop-err",
                      type: "page",
                      title: "Err",
                      url: "https://app.test/err",
                      attached: false,
                      openerId: mainId,
                      browserContextId: ctxId
                    }
                  })
                }),
                (_popup) =>
                  Effect.sync(() => {
                    mock.pushEvent(
                      "Runtime.exceptionThrown",
                      {
                        timestamp: 3,
                        exceptionDetails: {
                          exceptionId: 3,
                          text: "must-not-be-swallowed",
                          lineNumber: 0,
                          columnNumber: 0
                        }
                      },
                      mainSession
                    )
                  }).pipe(Effect.andThen(Effect.yieldNow), Effect.andThen(Effect.yieldNow))
              )
            })
          )
        )
        assert.isTrue(Exit.isFailure(innerPageErrExit))
        if (Exit.isFailure(innerPageErrExit)) {
          assert.include(String(Cause.squash(innerPageErrExit.cause)), "must-not-be-swallowed")
        }
      }).pipe(Page.withNew, BrowserContext.withNew(), Effect.provide(mock.layer))
    }))
})
