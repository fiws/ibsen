import { Browser, Chromium, Frame, Keyboard, Locator, Page } from "ibsen"
import { assert, describe, it } from "@effect/vitest"
import { Effect, Equal, Fiber, Hash, HashSet, Layer, Option, Redacted, Schema } from "effect"
import * as TestClock from "effect/testing/TestClock"
import { expectBrowserReason, makeCdpFrameTree, makeMockBrowser } from "./fixtures.ts"

declare const __name: <T>(target: T, name: string) => T

const Article = Schema.Struct({
  title: Schema.String,
  publishedAt: Schema.Date,
  links: Schema.Array(Schema.String)
})

class UserCard extends Schema.Class<UserCard>("UserCard")({
  name: Schema.String,
  age: Schema.Number
}) {}

describe("Locator & Evaluate", () => {
  it("constructs pure unbound pipeable Locators with structural Equal, Hash, Inspectable, and describe", () => {
    const a = Locator.css("article").pipe(Locator.find(Locator.css("h1")), Locator.first)
    const b = Locator.first(Locator.find(Locator.css("article"), Locator.css("h1")))
    const c = Locator.css("article").pipe(Locator.find(Locator.css("h1")), Locator.last)

    assert.isTrue(Locator.isLocator(a))
    assert.strictEqual(a.selector, "article >> h1 >> nth=0")
    assert.strictEqual(c.selector, "article >> h1 >> nth=-1")
    assert.strictEqual(a.description, undefined)
    assert.isTrue(Equal.equals(a, b))
    assert.strictEqual(Hash.hash(a), Hash.hash(b))
    assert.isFalse(Equal.equals(a, c))
    assert.deepStrictEqual(a.toJSON(), {
      _id: "ibsen/Locator",
      selector: "article >> h1 >> nth=0"
    })
    assert.notInclude(Object.keys(a), "_spec")
    assert.notInclude(Object.keys(a), "description")

    // Locator.describe (data-last and data-first)
    const describedA = a.pipe(Locator.describe("Article headline"))
    const describedA2 = Locator.describe(a, "Article headline")
    const describedOther = a.pipe(Locator.describe("Other headline"))

    assert.strictEqual(describedA.selector, "article >> h1 >> nth=0")
    assert.strictEqual(describedA.description, "Article headline")
    assert.isTrue(Equal.equals(describedA, describedA2))
    assert.strictEqual(Hash.hash(describedA), Hash.hash(describedA2))
    assert.isFalse(Equal.equals(describedA, a))
    assert.isFalse(Equal.equals(describedA, describedOther))
    assert.deepStrictEqual(describedA.toJSON(), {
      _id: "ibsen/Locator",
      selector: "article >> h1 >> nth=0",
      description: "Article headline"
    })

    // Description propagation across combinators
    assert.strictEqual(describedA.pipe(Locator.first).description, "Article headline")
    assert.strictEqual(describedA.pipe(Locator.filter({ hasText: "News" })).description, "Article headline")
    assert.strictEqual(describedA.pipe(Locator.inFrame(Locator.css("iframe#main"))).description, "Article headline")
    assert.strictEqual(describedA.pipe(Locator.find(Locator.css("span"))).description, undefined)
    assert.strictEqual(Locator.css("section").pipe(Locator.find(describedA)).description, "Article headline")
    assert.strictEqual(describedA.pipe(Locator.or(Locator.css("h2"))).description, undefined)

    const inIframe = Locator.role("button", { name: "Save" }).pipe(
      Locator.inFrame(Locator.css("iframe#main"))
    )
    assert.strictEqual(inIframe.selector, "iframe#main >> role=button[name=\"Save\"]")
  })

  it("maintains structural Equal and Hash consistency across all Locator variants", () => {
    const assertEq = (a: Locator.Locator, b: Locator.Locator) => {
      assert.isTrue(Equal.equals(a, b))
      assert.strictEqual(Hash.hash(a), Hash.hash(b))
    }

    // Role with options (including RegExp, booleans, level, NaN)
    const roleA = Locator.role("heading", { name: /^Title$/i, level: 2, disabled: false, includeHidden: true })
    const roleB = Locator.role("heading", { name: /^Title$/i, level: 2, disabled: false, includeHidden: true })
    const roleDiff = Locator.role("heading", { name: /^Title$/, level: 2, disabled: false, includeHidden: true })
    assertEq(roleA, roleB)
    assert.isFalse(Equal.equals(roleA, roleDiff))
    assertEq(Locator.role("heading", { level: Number.NaN }), Locator.role("heading", { level: Number.NaN }))

    // Text, Label, Placeholder, TestId (exact / RegExp flags)
    assertEq(Locator.text("Hello", { exact: true }), Locator.text("Hello", { exact: true }))
    assert.isFalse(Equal.equals(Locator.text("Hello", { exact: true }), Locator.text("Hello", { exact: false })))
    assertEq(Locator.label(/email/i), Locator.label(/email/i))
    assertEq(Locator.placeholder("Search..."), Locator.placeholder("Search..."))
    assertEq(Locator.testId("submit-btn"), Locator.testId("submit-btn"))

    // Filter, And, Or, InFrame, Nth (-0/+0), and invalidReason
    const filterA = Locator.css("li").pipe(
      Locator.filter({
        has: Locator.css(".badge"),
        hasNot: Locator.css(".muted"),
        hasText: "Active",
        hasNotText: /off/i
      })
    )
    const filterB = Locator.css("li").pipe(
      Locator.filter({
        has: Locator.css(".badge"),
        hasNot: Locator.css(".muted"),
        hasText: "Active",
        hasNotText: /off/i
      })
    )
    assertEq(filterA, filterB)
    assert.strictEqual(
      filterA.selector,
      "li >> filter(has=.badge, hasNot=.muted, hasText=\"Active\", hasNotText=/off/i)"
    )
    assert.isFalse(Equal.equals(filterA, Locator.css("li").pipe(Locator.filter({ hasText: "Active" }))))

    assertEq(
      Locator.css("button").pipe(Locator.and(Locator.text("Save"))),
      Locator.css("button").pipe(Locator.and(Locator.text("Save")))
    )
    assertEq(
      Locator.css("a").pipe(Locator.or(Locator.css("button"))),
      Locator.css("a").pipe(Locator.or(Locator.css("button")))
    )

    const nestedA = Locator.css("button").pipe(
      Locator.inFrame(Locator.css("iframe#inner")),
      Locator.inFrame(Locator.css("iframe#outer"))
    )
    const nestedB = Locator.css("button").pipe(
      Locator.inFrame(Locator.css("iframe#inner")),
      Locator.inFrame(Locator.css("iframe#outer"))
    )
    const nestedSwapped = Locator.css("button").pipe(
      Locator.inFrame(Locator.css("iframe#outer")),
      Locator.inFrame(Locator.css("iframe#inner"))
    )
    assertEq(nestedA, nestedB)
    assert.isFalse(Equal.equals(nestedA, nestedSwapped))

    assertEq(Locator.css("li").pipe(Locator.nth(-0)), Locator.css("li").pipe(Locator.nth(0)))

    const invalidA = Locator.css("a").pipe(
      Locator.inFrame(Locator.css("iframe#a")),
      Locator.and(Locator.css("b").pipe(Locator.inFrame(Locator.css("iframe#b"))))
    )
    const invalidB = Locator.css("a").pipe(
      Locator.inFrame(Locator.css("iframe#a")),
      Locator.and(Locator.css("b").pipe(Locator.inFrame(Locator.css("iframe#b"))))
    )
    assertEq(invalidA, invalidB)

    // HashSet deduplication
    const set = HashSet.fromIterable([roleA, roleB, filterA, filterB, nestedA, nestedB])
    assert.strictEqual(HashSet.size(set), 3)
    assert.isTrue(HashSet.has(set, roleB))
    assert.isTrue(HashSet.has(set, filterB))
    assert.isFalse(HashSet.has(set, nestedSwapped))
  })

  it.effect("evaluates variadic functions, decodes Schema.Struct and Schema.Class across Page, Frame, and Locator", () =>
    Effect.gen(function*() {
      const mock = yield* makeMockBrowser((cmd) => {
        if (cmd.method === "Runtime.callFunctionOn") {
          const decl = String(cmd.params?.functionDeclaration ?? "")
          const args = (cmd.params?.arguments as Array<{ value?: unknown; unserializableValue?: string }>) ?? []
          if (decl.includes("throw new Error")) {
            return {
              result: {
                result: { type: "object", subtype: "error" },
                exceptionDetails: {
                  exceptionId: 1,
                  text: "Uncaught",
                  lineNumber: 0,
                  columnNumber: 12,
                  exception: { type: "object", description: "Error: boom" }
                }
              }
            }
          }
          if (decl.includes("return { count:")) {
            return { result: { result: { type: "object", value: { count: 1 } } } }
          }
          if (decl.includes("els.length === 1 ? els[0] : null")) {
            return { result: { result: { type: "object", objectId: "el-card-1" } } }
          }
          if (decl.includes("publishedAt")) {
            return {
              result: {
                result: {
                  type: "object",
                  value: {
                    title: `Title for ${String(args[0]?.value)}`,
                    publishedAt: "2026-11-23T12:00:00.000Z",
                    links: ["https://effect.website"]
                  }
                }
              }
            }
          }
          if (decl.includes("user-card-all")) {
            const suffix = String(args[1]?.value ?? "")
            return {
              result: {
                result: {
                  type: "object",
                  value: [{ name: `Ada-${suffix}`, age: 36 }]
                }
              }
            }
          }
          if (decl.includes("user-card-one")) {
            const suffix = String(args[0]?.value ?? "")
            return {
              result: {
                result: {
                  type: "object",
                  value: { name: `Grace-${suffix}`, age: 42 }
                }
              }
            }
          }
          if (decl.includes("invalid-schema")) {
            return { result: { result: { type: "object", value: { title: 123 } } } }
          }
          if (decl.includes("plain-all")) {
            return {
              result: {
                result: {
                  type: "object",
                  value: [`all:${String(args[1]?.value ?? "")}`]
                }
              }
            }
          }
          if (decl.includes("(this, ...args)")) {
            return {
              result: {
                result: {
                  type: "string",
                  value: `el:${String(args[0]?.value ?? "")}`
                }
              }
            }
          }
          return {
            result: {
              result: {
                type: "object",
                value: {
                  first: args[0]?.value,
                  second: args[1]?.unserializableValue
                }
              }
            }
          }
        }
        return undefined
      })

      yield* Effect.gen(function*() {
        const evalRes = yield* Page.evaluate(
          (selector, n) => ({ first: selector, second: String(n) }),
          "article h1",
          Number.NaN
        )
        assert.deepStrictEqual(evalRes, { first: "article h1", second: "NaN" })

        // Unified Page.evaluate with Schema.Struct (Schema.toCodecJson decodes Date)
        const article = yield* Page.evaluate(
          Article,
          (sel) => ({ title: sel, publishedAt: "", links: [] }),
          "article h1"
        )
        assert.strictEqual(article.title, "Title for article h1")
        assert.instanceOf(article.publishedAt, Date)
        assert.deepStrictEqual(article.links, ["https://effect.website"])

        // Unified Page.evaluate & Frame.evaluate with Schema.Class (typeof === "function")
        const pageUser = yield* Page.evaluate(
          UserCard,
          (tag) => ({ name: `user-card-one:${tag}`, age: 0 }),
          "page"
        )
        assert.instanceOf(pageUser, UserCard)
        assert.strictEqual(pageUser.name, "Grace-page")
        assert.strictEqual(pageUser.age, 42)

        const frameUser = yield* Frame.evaluate(
          UserCard,
          (tag) => ({ name: `user-card-one:${tag}`, age: 0 }),
          "frame"
        )
        assert.instanceOf(frameUser, UserCard)
        assert.strictEqual(frameUser.name, "Grace-frame")

        // 4-way Locator.evaluate (data-first & data-last, Schema.Class & plain)
        const card = Locator.css("div.card")
        const locUserPipe = yield* card.pipe(
          Locator.evaluate(UserCard, (_el, tag) => ({ name: `user-card-one:${tag}`, age: 0 }), "pipe")
        )
        assert.instanceOf(locUserPipe, UserCard)
        assert.strictEqual(locUserPipe.name, "Grace-pipe")

        const locUserFirst = yield* Locator.evaluate(
          card,
          UserCard,
          (_el, tag) => ({ name: `user-card-one:${tag}`, age: 0 }),
          "first"
        )
        assert.instanceOf(locUserFirst, UserCard)
        assert.strictEqual(locUserFirst.name, "Grace-first")

        const locPlainPipe = yield* card.pipe(
          Locator.evaluate((el, prefix) => `${prefix}:${el.tagName}`, "p1")
        )
        assert.strictEqual(locPlainPipe, "el:p1")

        const locPlainFirst = yield* Locator.evaluate(
          card,
          (el, prefix) => `${prefix}:${el.tagName}`,
          "p2"
        )
        assert.strictEqual(locPlainFirst, "el:p2")

        // 4-way Locator.evaluateAll (data-first & data-last, Schema & plain)
        const Users = Schema.Array(UserCard)
        const allUsersPipe = yield* card.pipe(
          Locator.evaluateAll(Users, (_els, tag) => [{ name: `user-card-all:${tag}`, age: 0 }], "a1")
        )
        assert.strictEqual(allUsersPipe.length, 1)
        assert.instanceOf(allUsersPipe[0], UserCard)
        assert.strictEqual(allUsersPipe[0].name, "Ada-a1")

        const allUsersFirst = yield* Locator.evaluateAll(
          card,
          Users,
          (_els, tag) => [{ name: `user-card-all:${tag}`, age: 0 }],
          "a2"
        )
        assert.instanceOf(allUsersFirst[0], UserCard)
        assert.strictEqual(allUsersFirst[0].name, "Ada-a2")

        const allPlainPipe = yield* card.pipe(
          Locator.evaluateAll((els, tag) => els.map(() => `plain-all:${tag}`), "b1")
        )
        assert.deepStrictEqual(allPlainPipe, ["all:b1"])

        const allPlainFirst = yield* Locator.evaluateAll(
          card,
          (els, tag) => els.map(() => `plain-all:${tag}`),
          "b2"
        )
        assert.deepStrictEqual(allPlainFirst, ["all:b2"])

        // Schema mismatch fails with SchemaError
        const schemaErr = yield* Page.evaluate(Article, () => "invalid-schema").pipe(Effect.flip)
        assert.strictEqual(schemaErr._tag, "SchemaError")

        // Remote JS exception fails with BrowserError(EvaluationError)
        const evalErr = yield* Page.evaluate(() => {
          throw new Error("boom")
        }).pipe(expectBrowserReason("EvaluationError"))
        assert.strictEqual(evalErr.exceptionDescription, "Error: boom")
      }).pipe(Page.withIsolated(), Effect.provide(mock.layer))
    }))

  it.effect("retries transient navigation errors in waitFor, enforces strict mode, respects DefaultTimeout, and enriches errors with Locator.describe", () =>
    Effect.gen(function*() {
      let readyCalls = 0
      const mock = yield* makeMockBrowser((cmd) => {
        if (cmd.method === "Runtime.callFunctionOn") {
          const decl = String(cmd.params?.functionDeclaration ?? "")
          const args = (cmd.params?.arguments as Array<{ value?: { _tag?: string; selector?: string } }>) ?? []
          const spec = args[0]?.value
          if (spec?.selector === "article h1") {
            readyCalls++
            if (readyCalls === 1) {
              return { error: { code: -32000, message: "Execution context was destroyed." } }
            }
            if (readyCalls === 2) {
              return { result: { result: { type: "object", value: { count: 0, visible: false } } } }
            }
            return { result: { result: { type: "object", value: { count: 1, visible: true } } } }
          }
          if (spec?.selector === ".paywall-banner") {
            return { result: { result: { type: "object", value: { count: 0, visible: false } } } }
          }
          if (spec?.selector === ".duplicate") {
            return { result: { result: { type: "object", value: { count: 3, visible: true } } } }
          }
          if (spec?.selector === ".never-appears") {
            return { result: { result: { type: "object", value: { count: 0, visible: false } } } }
          }
          if (spec?.selector === "div#readonly" && decl.includes("isContentEditable")) {
            return { result: { result: { type: "object", value: { status: "not-editable" } } } }
          }
        }
        return undefined
      })

      yield* Effect.gen(function*() {
        // Race two locators while one hits a transient context-destroyed error before becoming visible
        const raceFiber = yield* Effect.raceFirst(
          Locator.css("article h1").pipe(Locator.waitFor(), Effect.as("ready" as const)),
          Locator.waitFor(Locator.css(".paywall-banner")).pipe(Effect.as("paywalled" as const))
        ).pipe(Effect.forkChild)

        yield* TestClock.adjust("50 millis")
        yield* TestClock.adjust("50 millis")
        const outcome = yield* Fiber.join(raceFiber)
        assert.strictEqual(outcome, "ready")

        // Strict mode failure when >1 element matches, with Locator.describe label threaded into message
        const dup = Locator.css(".duplicate").pipe(Locator.describe("Checkout submit button"))
        const strictErr = yield* dup.pipe(Locator.waitFor, expectBrowserReason("StrictModeError"))
        assert.strictEqual(strictErr.count, 3)
        assert.strictEqual(strictErr.selector, ".duplicate")
        assert.include(strictErr.message, "Checkout submit button")
        assert.include(strictErr.message, ".duplicate")

        // ActionabilityError enriched with Locator.describe label
        const readonlyDiv = Locator.css("div#readonly").pipe(Locator.describe("Coupon input"))
        const actErr = yield* readonlyDiv.pipe(Locator.fill("SAVE10"), expectBrowserReason("ActionabilityError"))
        assert.strictEqual(actErr.action, "fill")
        assert.strictEqual(actErr.selector, "div#readonly")
        assert.include(actErr.description, "Coupon input")
        assert.include(actErr.message, "Coupon input")

        // Ambient Browser.withDefaultTimeout produces BrowserError(TimeoutError) enriched with Locator.describe
        const missing = Locator.css(".never-appears").pipe(Locator.describe("Order confirmation banner"))
        const timeoutFiber = yield* Locator.waitFor(missing, "visible").pipe(
          Browser.withDefaultTimeout("120 millis"),
          expectBrowserReason("TimeoutError"),
          Effect.forkChild
        )
        yield* TestClock.adjust("150 millis")
        const timeoutErr = yield* Fiber.join(timeoutFiber)
        assert.strictEqual(timeoutErr.operation, "waitFor")
        assert.strictEqual(timeoutErr.selector, ".never-appears")
        assert.include(timeoutErr.message, "Order confirmation banner")
        assert.include(timeoutErr.message, ".never-appears")
      }).pipe(Page.withIsolated(), Effect.provide(mock.layer))
    }))

  it.effect("Browser.withDefaultTimeout('Infinity') disables a browser-level defaultTimeout", () =>
    Effect.gen(function*() {
      let polls = 0
      const mock = yield* makeMockBrowser((cmd) => {
        if (cmd.method === "Runtime.callFunctionOn") {
          polls++
          if (polls < 4) {
            return { result: { result: { type: "object", value: { count: 0, visible: false } } } }
          }
          return { result: { result: { type: "object", value: { count: 1, visible: true } } } }
        }
        return undefined
      })

      const browserLayer = Chromium.layerFromCdp({ defaultTimeout: "80 millis" }).pipe(Layer.provide(mock.cdpLayer))

      yield* Effect.gen(function*() {
        // Without override, 80ms timeout expires before the 4th poll (150ms)
        const fiber = yield* Locator.css(".slow").pipe(
          Locator.waitFor(),
          Browser.withDefaultTimeout("Infinity"),
          Effect.forkChild
        )
        yield* TestClock.adjust("50 millis")
        yield* TestClock.adjust("50 millis")
        yield* TestClock.adjust("50 millis")
        yield* Fiber.join(fiber)
        assert.isAtLeast(polls, 4)
      }).pipe(Page.withIsolated(), Effect.provide(browserLayer))
    }))

  it.effect("dispatches dual data-first and data-last click, fill (including Redacted), selectOption, setInputFiles, and reads over CDP", () =>
    Effect.gen(function*() {
      const fillValues: Array<unknown> = []
      const mock = yield* makeMockBrowser((cmd) => {
        if (cmd.method === "Runtime.callFunctionOn") {
          const decl = String(cmd.params?.functionDeclaration ?? "")
          const args = (cmd.params?.arguments as Array<{ value?: unknown }>) ?? []
          if (decl.includes("point: { x, y }")) {
            return { result: { result: { type: "object", value: { status: "ok", point: { x: 40, y: 20 } } } } }
          }
          if (decl.includes("isContentEditable")) {
            fillValues.push(args[1]?.value)
            return { result: { result: { type: "object", value: { status: "ok" } } } }
          }
          if (decl.includes("option-not-found")) {
            return {
              result: {
                result: { type: "object", value: { status: "ok", selected: ["de"] } }
              }
            }
          }
          if (decl.includes("return resolve(document, spec).length;")) {
            return { result: { result: { type: "number", value: 2 } } }
          }
          if (decl.includes("el.innerText ?? \"\"")) {
            return { result: { result: { type: "object", value: { status: "ok", value: "Hello" } } } }
          }
          if (decl.includes("el.focus && el.focus()")) {
            return { result: { result: { type: "object", value: { status: "ok", value: undefined } } } }
          }
          if (decl.includes("return { count:")) {
            return { result: { result: { type: "object", value: { count: 1 } } } }
          }
          if (decl.includes("els.length === 1 ? els[0] : null")) {
            return { result: { result: { type: "object", objectId: "el-obj-1" } } }
          }
          if (decl.includes("not-multiple")) {
            return { result: { result: { type: "object", value: { status: "ok" } } } }
          }
          if (decl.includes("(this, ...args)")) {
            return { result: { result: { type: "string", value: "DIV" } } }
          }
        }
        return undefined
      })

      yield* Effect.gen(function*() {
        const submit = Locator.css("button.submit")
        // Bare pipe, data-last call, data-last with options, data-first
        yield* submit.pipe(Locator.click)
        yield* submit.pipe(Locator.click())
        yield* submit.pipe(Locator.click({ force: true }))
        yield* Locator.click(submit)

        yield* Locator.css("input[name=password]").pipe(Locator.fill(Redacted.make("s3cr3t")))
        yield* Locator.fill(Locator.css("input[name=confirm]"), Redacted.make("s3cr3t-2"))
        assert.deepStrictEqual(fillValues, ["s3cr3t", "s3cr3t-2"])

        yield* Locator.css("input[name=pin]").pipe(Locator.pressSequentially(Redacted.make("42")))
        yield* Keyboard.insertText(Redacted.make("otp"))

        assert.strictEqual(yield* Locator.css("li").pipe(Locator.count), 2)
        assert.strictEqual(yield* Locator.innerText(Locator.css("h1")), "Hello")

        const selected = yield* Locator.css("select#country").pipe(Locator.selectOption("de"))
        assert.deepStrictEqual(selected, ["de"])

        yield* Locator.setInputFiles(Locator.css("input[type=file]"), "/tmp/report.pdf")
        const tagName = yield* Locator.css("div.card").pipe(Locator.evaluate((el) => el.tagName))
        assert.strictEqual(tagName, "DIV")
      }).pipe(Page.withIsolated(), Effect.provide(mock.layer))

      const cmds = yield* mock.sentCommands
      assert.strictEqual(
        cmds.filter((c) => c.method === "Input.dispatchMouseEvent" && c.params?.type === "mousePressed").length,
        4
      )
      assert.isDefined(cmds.find((c) => c.method === "Input.dispatchMouseEvent" && c.params?.type === "mouseReleased"))
      const keyEvents = cmds
        .filter((c) => c.method === "Input.dispatchKeyEvent")
        .map((c) => [c.params?.type, c.params?.key])
      assert.deepStrictEqual(keyEvents, [
        ["keyDown", "4"],
        ["keyUp", "4"],
        ["keyDown", "2"],
        ["keyUp", "2"]
      ])
      assert.isDefined(cmds.find((c) => c.method === "Input.insertText" && c.params?.text === "otp"))
      assert.isDefined(cmds.find((c) => c.method === "DOM.setFileInputFiles" && c.params?.objectId === "el-obj-1"))
      assert.isDefined(cmds.find((c) => c.method === "Runtime.releaseObject" && c.params?.objectId === "el-obj-1"))
    }))

  it.effect("recovers from stale cached executionContextId by falling back to globalThis", () =>
    Effect.gen(function*() {
      const mock = yield* makeMockBrowser((cmd) => {
        if (cmd.method === "Runtime.callFunctionOn") {
          if (cmd.params?.executionContextId === 1) {
            return { error: { code: -32000, message: "Cannot find context with specified id" } }
          }
          if (cmd.params?.objectId === "global-1") {
            return { result: { result: { type: "string", value: "Recovered Title" } } }
          }
        }
        return undefined
      })

      yield* Effect.gen(function*() {
        const pageId = yield* Page.id
        const frameId = yield* Frame.id

        mock.pushEvent(
          "Runtime.executionContextCreated",
          {
            context: {
              id: 1,
              origin: "about:blank",
              name: "",
              auxData: { frameId, isDefault: true }
            }
          },
          mock.sessionForTarget(pageId)
        )
        // Allow the background subscriber fiber to record executionContextId = 1
        yield* Effect.yieldNow

        const title = yield* Page.title
        assert.strictEqual(title, "Recovered Title")
      }).pipe(Page.withIsolated(), Effect.provide(mock.layer))
    }))

  it.effect("fill auto-waits for visibility and enabledness and fails on non-editable elements", () =>
    Effect.gen(function*() {
      let attempts = 0
      const mock = yield* makeMockBrowser((cmd) => {
        if (cmd.method === "Runtime.callFunctionOn") {
          const args = (cmd.params?.arguments as Array<{ value?: { _tag?: string; selector?: string } }>) ?? []
          const spec = args[0]?.value
          if (spec?.selector === "input#delayed") {
            attempts++
            if (attempts === 1) return { result: { result: { type: "object", value: { status: "none" } } } }
            if (attempts === 2) return { result: { result: { type: "object", value: { status: "not-visible" } } } }
            if (attempts === 3) return { result: { result: { type: "object", value: { status: "disabled" } } } }
            return { result: { result: { type: "object", value: { status: "ok" } } } }
          }
          if (spec?.selector === "div#readonly") {
            return { result: { result: { type: "object", value: { status: "not-editable" } } } }
          }
        }
        return undefined
      })

      yield* Effect.gen(function*() {
        const fillFiber = yield* Locator.css("input#delayed").pipe(Locator.fill("hello"), Effect.forkChild)
        yield* TestClock.adjust("50 millis")
        yield* TestClock.adjust("50 millis")
        yield* TestClock.adjust("50 millis")
        yield* Fiber.join(fillFiber)
        assert.strictEqual(attempts, 4)

        const err = yield* Locator.fill(Locator.css("div#readonly"), "hello").pipe(
          expectBrowserReason("ActionabilityError")
        )
        assert.strictEqual(err.action, "fill")
        assert.include(err.description, "contenteditable")
      }).pipe(Page.withIsolated(), Effect.provide(mock.layer))
    }))

  it.effect("element Locator.screenshot honors omitBackground and injects bundler __name guard in evaluate", () =>
    Effect.gen(function*() {
      const evalDecls: Array<string> = []
      const mock = yield* makeMockBrowser((cmd) => {
        if (cmd.method === "Runtime.callFunctionOn") {
          const decl = String(cmd.params?.functionDeclaration ?? "")
          if (decl.includes("scrollIntoView")) {
            return { result: { result: { type: "object", value: { status: "ok", value: undefined } } } }
          }
          if (decl.includes("r.width === 0 && r.height === 0")) {
            return {
              result: {
                result: {
                  type: "object",
                  value: { status: "ok", value: { x: 10, y: 20, width: 100, height: 50 } }
                }
              }
            }
          }
          if (decl.includes("return { count:")) {
            return { result: { result: { type: "object", value: { count: 1 } } } }
          }
          if (decl.includes("els.length === 1 ? els[0] : null")) {
            return { result: { result: { type: "object", objectId: "el-guard-1" } } }
          }
          evalDecls.push(decl)
          return { result: { result: { type: "number", value: 42 } } }
        }
        return undefined
      })

      yield* Effect.gen(function*() {
        const badge = Locator.css(".badge")
        const bytes = yield* badge.pipe(Locator.screenshot({ omitBackground: true }))
        assert.isAbove(bytes.byteLength, 0)

        yield* Page.evaluate(() => __name(() => 42, "pageHelper")())
        yield* badge.pipe(Locator.evaluate(() => __name(() => 42, "elHelper")()))
        yield* Locator.evaluateAll(badge, () => __name(() => 42, "allHelper")())
      }).pipe(Page.withIsolated(), Effect.provide(mock.layer))

      const cmds = yield* mock.sentCommands
      const bgOverrides = cmds.filter((c) => c.method === "Emulation.setDefaultBackgroundColorOverride")
      assert.strictEqual(bgOverrides.length, 2)
      assert.deepStrictEqual(bgOverrides[0].params?.color, { r: 0, g: 0, b: 0, a: 0 })
      assert.deepStrictEqual(bgOverrides[1].params, {})

      const capture = cmds.find((c) => c.method === "Page.captureScreenshot")
      assert.deepStrictEqual(capture?.params?.clip, { x: 10, y: 20, width: 100, height: 50, scale: 1 })

      // Execute all 3 evaluate declarations in a realm without a global __name helper
      assert.strictEqual(evalDecls.length, 3)
      const pageFn = new Function(`return (${evalDecls[0]})`)() as () => number
      assert.strictEqual(pageFn(), 42)
      const elFn = new Function(`return (${evalDecls[1]})`)() as (this: unknown) => number
      assert.strictEqual(elFn.call({ tagName: "DIV" }), 42)
      const mockDoc = { nodeType: 9, querySelectorAll: () => [{ tagName: "DIV" }] }
      const allFn = new Function("document", "globalThis", `return (${evalDecls[2]})`)(mockDoc, {}) as (
        spec: unknown
      ) => number
      assert.strictEqual(allFn({ _tag: "Css", selector: ".badge" }), 42)
    }))

  it.effect("handles clear error reporting, readonly auto-wait, native value setter, selectOption auto-wait, and strict InFrame", () =>
    Effect.gen(function*() {
      let readonlyAttempts = 0
      let selectAttempts = 0
      let fillDecl = ""
      let clickDecl = ""

      const mock = yield* makeMockBrowser((cmd) => {
        if (cmd.method === "Runtime.callFunctionOn") {
          const decl = String(cmd.params?.functionDeclaration ?? "")
          const args = (cmd.params?.arguments as Array<{ value?: { _tag?: string; selector?: string } }>) ?? []
          const spec = args[0]?.value

          if (spec?._tag === "InFrame") {
            return {
              result: {
                result: {
                  type: "object",
                  value: { __ibsen_locator_envelope__: true, ok: false, strictModeCount: 2 }
                }
              }
            }
          }

          if (decl.includes("HTMLInputElement")) {
            fillDecl = decl
            if (spec?.selector === "input#ro") {
              readonlyAttempts++
              return readonlyAttempts < 3
                ? { result: { result: { type: "object", value: { status: "readonly" } } } }
                : { result: { result: { type: "object", value: { status: "ok" } } } }
            }
            if (spec?.selector === "div#not-input") {
              return { result: { result: { type: "object", value: { status: "not-editable" } } } }
            }
          }

          if (decl.includes("point: { x, y }")) {
            clickDecl = decl
            return { result: { result: { type: "object", value: { status: "ok", point: { x: 1, y: 1 } } } } }
          }

          if (decl.includes("option-not-found")) {
            if (spec?.selector === "select#async") {
              selectAttempts++
              return selectAttempts < 3
                ? { result: { result: { type: "object", value: { status: "option-not-found" } } } }
                : { result: { result: { type: "object", value: { status: "ok", selected: ["us"] } } } }
            }
            if (spec?.selector === "div#not-select") {
              return { result: { result: { type: "object", value: { status: "not-select" } } } }
            }
          }
        }
        return undefined
      })

      yield* Effect.gen(function*() {
        // fill auto-waits while readonly
        const fillFiber = yield* Locator.fill(Locator.css("input#ro"), "abc").pipe(Effect.forkChild)
        yield* TestClock.adjust("50 millis")
        yield* TestClock.adjust("50 millis")
        yield* Fiber.join(fillFiber)
        assert.strictEqual(readonlyAttempts, 3)

        yield* Locator.click(Locator.css("button#ok"))

        // Behaviorally execute captured fill & click helpers against mock DOM elements:
        // - disabled elements fail BEFORE scrollIntoView
        // - enabled inputs use native HTMLInputElement.prototype.value setter and scrollIntoView
        let nativeSetterCalls: Array<string> = []
        class MockHTMLInputElement {
          get value(): string {
            return ""
          }
          set value(v: string) {
            nativeSetterCalls.push(v)
          }
        }
        const mockWin = {
          HTMLInputElement: MockHTMLInputElement,
          Event: class MockEvent {
            readonly type: string
            constructor(type: string) {
              this.type = type
            }
          },
          getComputedStyle: () => ({ visibility: "visible", display: "block" })
        }
        const makeEl = (tagName: string, disabled: boolean) => {
          const state = { scrolled: false }
          const el = tagName === "INPUT" ? new MockHTMLInputElement() : {}
          Object.assign(el, {
            tagName,
            isConnected: true,
            disabled,
            readOnly: false,
            ownerDocument: { defaultView: mockWin },
            getAttribute: () => null,
            hasAttribute: () => false,
            getBoundingClientRect: () => ({ x: 10, y: 20, left: 10, top: 20, width: 40, height: 20 }),
            scrollIntoView: () => {
              state.scrolled = true
            },
            dispatchEvent: () => true
          })
          return { el, state }
        }
        const disabledInput = makeEl("INPUT", true)
        const enabledInput = makeEl("INPUT", false)
        const disabledBtn = makeEl("BUTTON", true)
        const enabledBtn = makeEl("BUTTON", false)
        const domDoc = {
          nodeType: 9,
          defaultView: mockWin,
          querySelectorAll: (sel: string) => {
            if (sel === "input#disabled") return [disabledInput.el]
            if (sel === "input#enabled") return [enabledInput.el]
            if (sel === "button#disabled") return [disabledBtn.el]
            if (sel === "button#enabled") return [enabledBtn.el]
            return []
          }
        }
        const realmGlobal: Record<PropertyKey, unknown> = {}
        const runFill = new Function("document", "window", "globalThis", `return (${fillDecl})`)(
          domDoc,
          mockWin,
          realmGlobal
        ) as (spec: unknown, val: string, force: boolean) => { readonly value: { readonly status: string } }
        assert.strictEqual(runFill({ _tag: "Css", selector: "input#disabled" }, "x", false).value.status, "disabled")
        assert.isFalse(disabledInput.state.scrolled)
        assert.strictEqual(runFill({ _tag: "Css", selector: "input#enabled" }, "hello", false).value.status, "ok")
        assert.isTrue(enabledInput.state.scrolled)
        assert.deepStrictEqual(nativeSetterCalls, ["hello"])

        const runClick = new Function("document", "window", "globalThis", `return (${clickDecl})`)(
          domDoc,
          mockWin,
          realmGlobal
        ) as (
          spec: unknown,
          force: boolean,
          requireEnabled: boolean,
          pos: null,
          toTop: boolean
        ) => {
          readonly value: { readonly status: string; readonly point?: { readonly x: number; readonly y: number } }
        }
        assert.strictEqual(
          runClick({ _tag: "Css", selector: "button#disabled" }, false, true, null, true).value.status,
          "disabled"
        )
        assert.isFalse(disabledBtn.state.scrolled)
        const clickOk = runClick({ _tag: "Css", selector: "button#enabled" }, false, true, null, true).value
        assert.strictEqual(clickOk.status, "ok")
        assert.isTrue(enabledBtn.state.scrolled)
        assert.deepStrictEqual(clickOk.point, { x: 30, y: 30 })

        // clear reports action: "clear" (not "fill")
        const clearErr = yield* Locator.css("div#not-input").pipe(
          Locator.clear,
          expectBrowserReason("ActionabilityError")
        )
        assert.strictEqual(clearErr.action, "clear")

        // selectOption auto-waits for missing options without wiping existing selection
        const selectFiber = yield* Locator.selectOption(Locator.css("select#async"), "us").pipe(Effect.forkChild)
        yield* TestClock.adjust("50 millis")
        yield* TestClock.adjust("50 millis")
        const selected = yield* Fiber.join(selectFiber)
        assert.deepStrictEqual(selected, ["us"])
        assert.strictEqual(selectAttempts, 3)

        const notSelectErr = yield* Locator.selectOption(Locator.css("div#not-select"), "x").pipe(
          expectBrowserReason("ActionabilityError")
        )
        assert.strictEqual(notSelectErr.action, "selectOption")

        // Ambiguous inFrame locator enforces strict mode
        const frameStrictErr = yield* Locator.css("button").pipe(
          Locator.inFrame(Locator.css("iframe")),
          Locator.click,
          expectBrowserReason("StrictModeError")
        )
        assert.strictEqual(frameStrictErr.count, 2)
      }).pipe(Page.withIsolated(), Effect.provide(mock.layer))
    }))

  it.effect("preserves parent locator and frameChain in chained inFrame, rejects cross-frame combinations, and excludes hidden inputs from textbox role", () =>
    Effect.gen(function*() {
      const capturedSpecs: Array<unknown> = []
      let capturedHelperDecl = ""

      const mock = yield* makeMockBrowser((cmd) => {
        if (cmd.method === "Runtime.callFunctionOn") {
          if (capturedHelperDecl === "") {
            capturedHelperDecl = String(cmd.params?.functionDeclaration ?? "")
          }
          const args = (cmd.params?.arguments as Array<{ value?: unknown }>) ?? []
          capturedSpecs.push(args[0]?.value)
          return { result: { result: { type: "number", value: 1 } } }
        }
        return undefined
      })

      yield* Effect.gen(function*() {
        // 1. Chained inFrame preserves parent locator
        const sidebarFrame = Locator.css("#sidebar").pipe(Locator.find(Locator.css("iframe.panel")))
        assert.strictEqual(sidebarFrame.selector, "#sidebar >> iframe.panel")
        const sidebarBtn = Locator.css("button.save").pipe(Locator.inFrame(sidebarFrame))
        assert.strictEqual(sidebarBtn.selector, "#sidebar >> iframe.panel >> button.save")
        yield* Locator.count(sidebarBtn)

        // 2. Nested inFrame -> find -> inFrame preserves full chain
        const outerFrame = Locator.css("iframe#outer")
        const innerFrame = Locator.css("div.wrap").pipe(
          Locator.find(Locator.css("iframe#inner")),
          Locator.inFrame(outerFrame)
        )
        assert.strictEqual(innerFrame.selector, "iframe#outer >> div.wrap >> iframe#inner")
        const nestedBtn = Locator.css("button.go").pipe(Locator.inFrame(innerFrame))
        assert.strictEqual(nestedBtn.selector, "iframe#outer >> frame >> div.wrap >> iframe#inner >> button.go")
        yield* Locator.count(nestedBtn)

        // 3. InFrame filter({ has }), and/or lift shared frameChain properly
        const inFrameFiltered = Locator.css(".card").pipe(
          Locator.inFrame(outerFrame),
          Locator.filter({ has: Locator.css("button").pipe(Locator.inFrame(outerFrame)) })
        )
        yield* Locator.count(inFrameFiltered)

        const inFrameCombined = Locator.css("span").pipe(
          Locator.inFrame(
            Locator.css(".a").pipe(
              Locator.inFrame(outerFrame),
              Locator.or(Locator.css(".b").pipe(Locator.inFrame(outerFrame))),
              Locator.find(Locator.css("iframe#inner"))
            )
          )
        )
        yield* Locator.count(inFrameCombined)

        // 4. Cross-frame combinations across different inFrame chains fail cleanly
        const frameA = Locator.css("iframe#a")
        const frameB = Locator.css("iframe#b")

        const diffFrameAnd = Locator.css("button").pipe(
          Locator.inFrame(frameA),
          Locator.and(Locator.css("button").pipe(Locator.inFrame(frameB)))
        )
        const diffFrameLocatorsErr = yield* Locator.count(diffFrameAnd).pipe(
          expectBrowserReason("ActionabilityError")
        )
        assert.include(diffFrameLocatorsErr.description, "different frames")

        const rhsInvalidErr = yield* Locator.css("div").pipe(
          Locator.or(diffFrameAnd),
          Locator.evaluate((el) => el.tagName),
          expectBrowserReason("ActionabilityError")
        )
        assert.include(rhsInvalidErr.description, "different frames")

        const diffFrameFilterErr = yield* Locator.count(
          Locator.css(".card").pipe(
            Locator.inFrame(frameA),
            Locator.filter({ has: Locator.css("button").pipe(Locator.inFrame(frameB)) })
          )
        ).pipe(expectBrowserReason("ActionabilityError"))
        assert.include(diffFrameFilterErr.description, "different frames")

        // Propagates through further chaining and inFrame
        const derivedErr = yield* Locator.count(
          Locator.css("span").pipe(
            Locator.inFrame(diffFrameAnd.pipe(Locator.first, Locator.find(Locator.css("iframe"))))
          )
        ).pipe(expectBrowserReason("ActionabilityError"))
        assert.include(derivedErr.description, "different frames")
      }).pipe(Page.withIsolated(), Effect.provide(mock.layer))

      assert.deepStrictEqual(capturedSpecs[0], {
        _tag: "InFrame",
        frameChain: [
          {
            _tag: "Chain",
            parent: { _tag: "Css", selector: "#sidebar" },
            child: { _tag: "Css", selector: "iframe.panel" }
          }
        ],
        inner: { _tag: "Css", selector: "button.save" }
      })

      assert.deepStrictEqual(capturedSpecs[1], {
        _tag: "InFrame",
        frameChain: [
          { _tag: "Css", selector: "iframe#outer" },
          {
            _tag: "Chain",
            parent: { _tag: "Css", selector: "div.wrap" },
            child: { _tag: "Css", selector: "iframe#inner" }
          }
        ],
        inner: { _tag: "Css", selector: "button.go" }
      })

      assert.deepStrictEqual(capturedSpecs[2], {
        _tag: "InFrame",
        frameChain: [{ _tag: "Css", selector: "iframe#outer" }],
        inner: {
          _tag: "Filter",
          base: { _tag: "Css", selector: ".card" },
          has: { _tag: "Css", selector: "button" }
        }
      })

      assert.deepStrictEqual(capturedSpecs[3], {
        _tag: "InFrame",
        frameChain: [
          { _tag: "Css", selector: "iframe#outer" },
          {
            _tag: "Chain",
            parent: {
              _tag: "Or",
              left: { _tag: "Css", selector: ".a" },
              right: { _tag: "Css", selector: ".b" }
            },
            child: { _tag: "Css", selector: "iframe#inner" }
          }
        ],
        inner: { _tag: "Css", selector: "span" }
      })

      const mockWindow = {
        getComputedStyle: () => ({ visibility: "visible", display: "inline-block" })
      }
      const makeMockInput = (type: string) => ({
        tagName: "INPUT",
        isConnected: true,
        ownerDocument: { defaultView: mockWindow },
        getBoundingClientRect: () => ({ width: 100, height: 20 }),
        getAttribute: (name: string) => name === "type" ? type : null,
        hasAttribute: (name: string) => name === "type"
      })
      const mockDoc = {
        nodeType: 9,
        querySelectorAll: (sel: string) => sel.includes("input") ? [makeMockInput("hidden"), makeMockInput("text")] : []
      }
      const helperKey = Symbol.for("__ibsen_locator_v2")
      try {
        delete (globalThis as Record<PropertyKey, unknown>)[helperKey]
        const countInDoc = new Function("document", `return (${capturedHelperDecl})`)(mockDoc) as (
          spec: unknown
        ) => number
        assert.strictEqual(countInDoc({ _tag: "Role", role: "textbox" }), 1)
        assert.strictEqual(countInDoc({ _tag: "Role", role: "textbox", options: { includeHidden: true } }), 1)
      } finally {
        delete (globalThis as Record<PropertyKey, unknown>)[helperKey]
      }
    }))

  it.effect("navigates nested iframes via Frame.within, Frame.layerWithin, Frame.inChild, Frame.inParent, Frame.inMain, and Frame.children", () =>
    Effect.gen(function*() {
      const mock = yield* makeMockBrowser((cmd) => {
        if (cmd.method === "Page.getFrameTree") {
          return {
            result: makeCdpFrameTree(
              {
                id: "target-1",
                loaderId: "loader-main",
                url: "https://app.example/",
                name: "",
                domainAndRegistry: "app.example"
              },
              [
                {
                  frame: {
                    id: "frame-outer",
                    parentId: "target-1",
                    loaderId: "loader-outer",
                    url: "https://app.example/outer",
                    name: "outer-frame",
                    domainAndRegistry: "app.example"
                  },
                  childFrames: [{
                    frame: {
                      id: "frame-inner",
                      parentId: "frame-outer",
                      loaderId: "loader-inner",
                      url: "https://app.example/inner",
                      name: "inner-frame",
                      domainAndRegistry: "app.example"
                    }
                  }]
                },
                {
                  frame: {
                    id: "frame-side",
                    parentId: "target-1",
                    loaderId: "loader-side",
                    url: "https://app.example/sidebar",
                    name: "sidebar",
                    domainAndRegistry: "app.example"
                  }
                }
              ]
            )
          }
        }
        if (cmd.method === "Runtime.callFunctionOn") {
          const decl = String(cmd.params?.functionDeclaration ?? "")
          const execCtx = cmd.params?.executionContextId
          const args = (cmd.params?.arguments as Array<{ value?: { selector?: string } }>) ?? []
          const selector = args[0]?.value?.selector

          if (decl.includes("return { count:")) {
            return { result: { result: { type: "object", value: { count: 1 } } } }
          }
          if (decl.includes("els.length === 1 ? els[0] : null")) {
            if (selector === "iframe#outer") {
              return { result: { result: { type: "object", objectId: "obj-iframe-outer" } } }
            }
            if (selector === "iframe#inner" && execCtx === 10) {
              return { result: { result: { type: "object", objectId: "obj-iframe-inner" } } }
            }
          }
          if (decl.includes("el.innerText ?? \"\"")) {
            const label = execCtx === 20 ? "inner-text" : execCtx === 10 ? "outer-text" : "main-text"
            return { result: { result: { type: "object", value: { status: "ok", value: label } } } }
          }
          return { result: { result: { type: "string", value: `ctx-${String(execCtx ?? "main")}` } } }
        }
        if (cmd.method === "DOM.describeNode") {
          if (cmd.params?.objectId === "obj-iframe-outer") {
            return { result: { node: { nodeId: 1, nodeName: "IFRAME", localName: "iframe", frameId: "frame-outer" } } }
          }
          if (cmd.params?.objectId === "obj-iframe-inner") {
            return { result: { node: { nodeId: 2, nodeName: "IFRAME", localName: "iframe", frameId: "frame-inner" } } }
          }
        }
        return undefined
      })

      yield* Effect.gen(function*() {
        const pageId = yield* Page.id
        const sessionId = mock.sessionForTarget(pageId)

        // Provide execution contexts for child frames
        mock.pushEvent(
          "Runtime.executionContextCreated",
          {
            context: {
              id: 10,
              origin: "https://app.example",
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
              id: 20,
              origin: "https://app.example",
              name: "",
              auxData: { frameId: "frame-inner", isDefault: true }
            }
          },
          sessionId
        )
        yield* Effect.yieldNow

        // Frame.children returns immutable FrameInfo snapshots
        const topChildren = yield* Frame.children
        assert.deepStrictEqual(topChildren, [
          {
            id: "frame-outer",
            parentId: "target-1",
            name: "outer-frame",
            url: "https://app.example/outer"
          },
          {
            id: "frame-side",
            parentId: "target-1",
            name: "sidebar",
            url: "https://app.example/sidebar"
          }
        ])

        // Frame.within single iframe (data-last) — Page.url still reads top-level tab URL!
        const outerResult = yield* Effect.gen(function*() {
          const fId = yield* Frame.id
          const fUrl = yield* Frame.url
          const tabUrl = yield* Page.url
          const heading = yield* Locator.css("h1").pipe(Locator.innerText)
          return { fId, fUrl, tabUrl, heading }
        }).pipe(Frame.within(Locator.css("iframe#outer")))

        assert.deepStrictEqual(outerResult, {
          fId: "frame-outer",
          fUrl: "https://app.example/outer",
          tabUrl: "https://app.example/",
          heading: "outer-text"
        })

        // Frame.within variadic outer-to-inner (data-last and data-first)
        const innerPipe = yield* Effect.gen(function*() {
          const innerId = yield* Frame.id
          const innerText = yield* Locator.css("h1").pipe(Locator.innerText)
          const parentId = yield* Frame.id.pipe(Frame.inParent)
          const mainId = yield* Frame.id.pipe(Frame.inMain)
          return { innerId, innerText, parentId, mainId }
        }).pipe(Frame.within(Locator.css("iframe#outer"), Locator.css("iframe#inner")))

        assert.deepStrictEqual(innerPipe, {
          innerId: "frame-inner",
          innerText: "inner-text",
          parentId: "frame-outer",
          mainId: "target-1"
        })

        const innerDataFirst = yield* Frame.within(
          Frame.id,
          Locator.css("iframe#outer"),
          Locator.css("iframe#inner")
        )
        assert.strictEqual(innerDataFirst, "frame-inner")

        // Frame.layerWithin provides the nested child Frame as a Layer
        const viaLayer = yield* Effect.gen(function*() {
          return {
            id: yield* Frame.id,
            text: yield* Locator.innerText(Locator.css("h1"))
          }
        }).pipe(
          Effect.provide(Frame.layerWithin(Locator.css("iframe#outer"), Locator.css("iframe#inner")))
        )
        assert.deepStrictEqual(viaLayer, { id: "frame-inner", text: "inner-text" })

        // Frame.inChild by index, name/URL string, RegExp (without mutating lastIndex), and predicate
        assert.strictEqual(yield* Frame.id.pipe(Frame.inChild(1)), "frame-side")
        assert.strictEqual(yield* Frame.inChild(Frame.id, "sidebar"), "frame-side")
        const statefulRe = /outer/g
        statefulRe.lastIndex = 99
        assert.strictEqual(yield* Frame.id.pipe(Frame.inChild(statefulRe)), "frame-outer")
        assert.strictEqual(statefulRe.lastIndex, 99)
        assert.strictEqual(
          yield* Frame.id.pipe(Frame.inChild((info) => info.url.endsWith("/sidebar"))),
          "frame-side"
        )

        // Frame.inChild fails with ActionabilityError when no child matches
        const missingChildErr = yield* Frame.id.pipe(
          Frame.inChild("does-not-exist"),
          expectBrowserReason("ActionabilityError")
        )
        assert.strictEqual(missingChildErr.action, "inChild")

        // Frame.inParent on main frame fails with ActionabilityError
        const noParentErr = yield* Frame.id.pipe(
          Frame.inParent,
          expectBrowserReason("ActionabilityError")
        )
        assert.strictEqual(noParentErr.action, "inParent")
      }).pipe(Page.withIsolated(), Effect.provide(mock.layer))
    }))

  it.effect("evaluateAll wraps return values in a tagged envelope so user { __strictMode: true } never collides", () =>
    Effect.gen(function*() {
      const mockDoc = {
        nodeType: 9,
        querySelectorAll: (sel: string) =>
          sel === "iframe"
            ? [{ contentDocument: null }, { contentDocument: null }]
            : [{ tagName: "DIV" }]
      }
      const asyncEnvelopes: Array<Promise<unknown>> = []
      const mock = yield* makeMockBrowser((cmd) => {
        if (cmd.method === "Runtime.callFunctionOn") {
          const decl = String(cmd.params?.functionDeclaration ?? "")
          const args = ((cmd.params?.arguments as Array<{ value?: unknown }>) ?? []).map((a) => a.value)
          try {
            const fn = new Function("document", `return (${decl})`)
            const evaluated = fn(mockDoc)(...args)
            if (evaluated && typeof evaluated.then === "function") {
              asyncEnvelopes.push(evaluated)
              return {
                result: {
                  result: {
                    type: "object",
                    value: {
                      __ibsen_locator_envelope__: true,
                      ok: true,
                      value: { __strictMode: true, count: 3 }
                    }
                  }
                }
              }
            }
            if (typeof evaluated === "number" && Number.isNaN(evaluated)) {
              return { result: { result: { type: "number", unserializableValue: "NaN" } } }
            }
            if (typeof evaluated === "bigint") {
              return { result: { result: { type: "bigint", unserializableValue: `${evaluated.toString()}n` } } }
            }
            return { result: { result: { type: typeof evaluated, value: evaluated } } }
          } catch (err) {
            return {
              result: {
                result: { type: "object", subtype: "error" },
                exceptionDetails: {
                  exceptionId: 1,
                  text: "Uncaught",
                  lineNumber: 0,
                  columnNumber: 0,
                  exception: { type: "object", description: String(err) }
                }
              }
            }
          }
        }
        return undefined
      })

      yield* Effect.gen(function*() {
        const syncResult = yield* Locator.css("div").pipe(
          Locator.evaluateAll(() => ({ __strictMode: true, count: 2 }))
        )
        assert.deepStrictEqual(syncResult, { __strictMode: true, count: 2 })

        // Adversarial object matching the internal envelope shape still round-trips safely
        const spoofedEnvelope = yield* Locator.css("div").pipe(
          Locator.evaluateAll(() => ({
            __ibsen_locator_envelope__: true,
            ok: false,
            strictModeCount: 99
          }))
        )
        assert.deepStrictEqual(spoofedEnvelope, {
          __ibsen_locator_envelope__: true,
          ok: false,
          strictModeCount: 99
        })

        // Top-level unserializable primitives pass through unwrapped so CDP unserializableValue works
        const nanResult = yield* Locator.css("div").pipe(
          Locator.evaluateAll(() => Number.NaN)
        )
        assert.isTrue(Number.isNaN(nanResult))

        const bigintResult = yield* Locator.css("div").pipe(
          Locator.evaluateAll(() => 42n)
        )
        assert.strictEqual(bigintResult, 42n)

        const asyncResult = yield* Locator.css("div").pipe(
          Locator.evaluateAll(async () => ({ __strictMode: true, count: 3 }))
        )
        assert.deepStrictEqual(asyncResult, { __strictMode: true, count: 3 })
        assert.strictEqual(asyncEnvelopes.length, 1)
        assert.deepStrictEqual(yield* Effect.promise(() => asyncEnvelopes[0]), {
          __ibsen_locator_envelope__: true,
          ok: true,
          value: { __strictMode: true, count: 3 }
        })

        // User-thrown { __strictMode: true } must surface as EvaluationError, not StrictModeError
        yield* Locator.css("div").pipe(
          Locator.evaluateAll(() => {
            throw { __strictMode: true, count: 9 }
          }),
          expectBrowserReason("EvaluationError")
        )

        // Genuine ambiguous InFrame still fails with StrictModeError
        const strictErr = yield* Locator.css("button").pipe(
          Locator.inFrame(Locator.css("iframe")),
          Locator.count,
          expectBrowserReason("StrictModeError")
        )
        assert.strictEqual(strictErr.count, 2)
      }).pipe(Page.withIsolated(), Effect.provide(mock.layer))
    }))

  it.effect("caches locator helper per execution context, recovers on cache miss, and handles Page.waitForFunction retries & errors", () =>
    Effect.gen(function*() {
      const seenDecls: Array<string> = []
      let waitCalls = 0
      let simulateCacheMiss = false
      const mock = yield* makeMockBrowser((cmd) => {
        if (cmd.method === "Runtime.callFunctionOn") {
          const decl = String(cmd.params?.functionDeclaration ?? "")
          seenDecls.push(decl)
          if (decl.includes("wait-fn-ok")) {
            waitCalls++
            if (waitCalls === 1) {
              return { error: { code: -32000, message: "Execution context was destroyed." } }
            }
            if (waitCalls === 2) {
              return { result: { result: { type: "undefined" } } }
            }
            return { result: { result: { type: "string", value: "ready!" } } }
          }
          if (decl.includes("wait-fn-throw")) {
            return {
              result: {
                result: { type: "object", subtype: "error" },
                exceptionDetails: {
                  exceptionId: 1,
                  text: "Uncaught",
                  lineNumber: 0,
                  columnNumber: 0,
                  exception: { type: "object", description: "Error: wait boom" }
                }
              }
            }
          }
          if (simulateCacheMiss && decl.includes("miss: true")) {
            simulateCacheMiss = false
            return {
              result: {
                result: {
                  type: "object",
                  value: { __ibsen_locator_envelope__: true, miss: true }
                }
              }
            }
          }
          return {
            result: {
              result: {
                type: "object",
                value: {
                  __ibsen_locator_envelope__: true,
                  ok: true,
                  value: { status: "ok", value: "ok" }
                }
              }
            }
          }
        }
        return undefined
      })

      yield* Effect.gen(function*() {
        const pageId = yield* Page.id
        const frameId = yield* Frame.id
        const sessionId = mock.sessionForTarget(pageId)

        mock.pushEvent(
          "Runtime.executionContextCreated",
          {
            context: { id: 100, origin: "https://example.com", name: "", auxData: { frameId, isDefault: true } }
          },
          sessionId
        )
        yield* Effect.yieldNow

        // Call 1 sends full installer helper; Call 2 in same executionContextId uses compact cached invoker
        yield* Locator.css(".item").pipe(Locator.innerText)
        yield* Locator.css(".item").pipe(Locator.innerText)
        assert.isAbove(seenDecls[0]!.length, 2000)
        assert.isBelow(seenDecls[1]!.length, seenDecls[0]!.length / 5)

        // Verify behaviorally that Call 2 misses on a cold realm and hits once Call 1 primes the realm
        const itemDoc = {
          nodeType: 9,
          querySelectorAll: (sel: string) => sel === ".item" ? [{ innerText: "Hello" }] : []
        }
        const coldRes = (new Function("document", "globalThis", `return (${seenDecls[1]})`)(itemDoc, {}) as (
          spec: unknown
        ) => { readonly miss?: boolean })({ _tag: "Css", selector: ".item" })
        assert.isTrue(coldRes.miss)
        const primedGlobal: Record<PropertyKey, unknown> = {}
        const firstRes = (new Function("document", "globalThis", `return (${seenDecls[0]})`)(itemDoc, primedGlobal) as (
          spec: unknown
        ) => { readonly ok?: boolean; readonly value?: { readonly status: string; readonly value: string } })({
          _tag: "Css",
          selector: ".item"
        })
        assert.isTrue(firstRes.ok)
        assert.deepStrictEqual(firstRes.value, { status: "ok", value: "Hello" })
        const cachedRes =
          (new Function("document", "globalThis", `return (${seenDecls[1]})`)(itemDoc, primedGlobal) as (
            spec: unknown
          ) => { readonly ok?: boolean; readonly value?: { readonly status: string; readonly value: string } })({
            _tag: "Css",
            selector: ".item"
          })
        assert.isTrue(cachedRes.ok)
        assert.deepStrictEqual(cachedRes.value, { status: "ok", value: "Hello" })

        // Cache miss triggers transparent fallback to full installer
        simulateCacheMiss = true
        yield* Locator.css(".item").pipe(Locator.innerText)
        assert.isBelow(seenDecls[2]!.length, seenDecls[0]!.length / 5)
        assert.isAbove(seenDecls[3]!.length, 2000)

        // New executionContextId invalidates cache immediately without a miss roundtrip
        mock.pushEvent(
          "Runtime.executionContextCreated",
          {
            context: { id: 101, origin: "https://example.com", name: "", auxData: { frameId, isDefault: true } }
          },
          sessionId
        )
        yield* Effect.yieldNow
        yield* Effect.yieldNow
        yield* Locator.css(".item").pipe(Locator.innerText)
        assert.isAbove(seenDecls[4]!.length, 2000)

        // Page.waitForFunction retries transient errors + falsy slices using fast adaptive schedule
        const waitFiber = yield* Page.waitForFunction(() => "wait-fn-ok").pipe(Effect.forkChild)
        yield* TestClock.adjust("10 millis")
        assert.strictEqual(yield* Fiber.join(waitFiber), "ready!")
        assert.strictEqual(waitCalls, 3)

        // Page.waitForFunction propagates evaluation exceptions immediately
        const waitErr = yield* Page.waitForFunction(() => "wait-fn-throw").pipe(
          expectBrowserReason("EvaluationError")
        )
        assert.strictEqual(waitErr.exceptionDescription, "Error: wait boom")
      }).pipe(Page.withIsolated(), Effect.provide(mock.layer))
    }))

  it.effect("translates single & nested offset iframe coordinates with borders/padding for Frame.within and Locator.inFrame with zero extra RPCs on main & same-origin frames", () =>
    Effect.gen(function*() {
      // Build a real nested mock DOM (topWin -> outerIframe -> outerWin -> innerIframe -> innerWin -> #btn)
      const makeMockStyle = (bl: number, bt: number, pl: number, pt: number) => ({
        visibility: "visible",
        display: "block",
        borderLeftWidth: `${bl}px`,
        borderTopWidth: `${bt}px`,
        paddingLeft: `${pl}px`,
        paddingTop: `${pt}px`
      })
      const styleMap = new Map<object, ReturnType<typeof makeMockStyle>>()

      const topWin: Record<string, unknown> = {
        scrollX: 0,
        scrollY: 300,
        frameElement: null,
        getComputedStyle: (el: object) => styleMap.get(el) ?? makeMockStyle(0, 0, 0, 0)
      }
      topWin.top = topWin

      const outerWin: Record<string, unknown> = {
        scrollX: 0,
        scrollY: 0,
        top: topWin,
        getComputedStyle: (el: object) => styleMap.get(el) ?? makeMockStyle(0, 0, 0, 0)
      }

      const innerWin: Record<string, unknown> = {
        scrollX: 0,
        scrollY: 0,
        top: topWin,
        getComputedStyle: (el: object) => styleMap.get(el) ?? makeMockStyle(0, 0, 0, 0)
      }

      const mainBtn = {
        isConnected: true,
        disabled: false,
        tagName: "BUTTON",
        getAttribute: () => null,
        scrollIntoView: () => {},
        getBoundingClientRect: () => ({ x: 10, y: 20, left: 10, top: 20, width: 80, height: 30 })
      }
      const leafBtn = {
        isConnected: true,
        disabled: false,
        tagName: "BUTTON",
        getAttribute: () => null,
        scrollIntoView: () => {},
        getBoundingClientRect: () => ({ x: 15, y: 25, left: 15, top: 25, width: 100, height: 40 })
      }

      const innerDoc: Record<string, unknown> = {
        nodeType: 9,
        defaultView: innerWin,
        querySelectorAll: (sel: string) => sel === "#btn" ? [leafBtn] : []
      }
      ;(leafBtn as Record<string, unknown>).ownerDocument = innerDoc

      const innerIframe: Record<string, unknown> = {
        isConnected: true,
        tagName: "IFRAME",
        contentDocument: innerDoc,
        getBoundingClientRect: () => ({ x: 20, y: 30, left: 20, top: 30, width: 220, height: 160 })
      }
      styleMap.set(innerIframe, makeMockStyle(5, 4, 7, 3))
      innerWin.frameElement = innerIframe

      const outerDoc: Record<string, unknown> = {
        nodeType: 9,
        defaultView: outerWin,
        querySelectorAll: (sel: string) => sel === "#inner" ? [innerIframe] : []
      }
      innerIframe.ownerDocument = outerDoc

      const outerIframe: Record<string, unknown> = {
        isConnected: true,
        tagName: "IFRAME",
        contentDocument: outerDoc,
        getBoundingClientRect: () => ({ x: 40, y: 60, left: 40, top: 60, width: 320, height: 240 })
      }
      styleMap.set(outerIframe, makeMockStyle(10, 8, 12, 6))
      outerWin.frameElement = outerIframe

      const topDoc: Record<string, unknown> = {
        nodeType: 9,
        defaultView: topWin,
        querySelectorAll: (sel: string) => sel === "#outer" ? [outerIframe] : sel === "#main-btn" ? [mainBtn] : []
      }
      ;(mainBtn as Record<string, unknown>).ownerDocument = topDoc
      outerIframe.ownerDocument = topDoc

      // Per-context global caches so helper caching mirrors real browser realms
      const realmGlobals: Record<string, Record<PropertyKey, unknown>> = {
        main: {},
        outer: {},
        inner: {}
      }

      const evalInRealm = (
        realm: "main" | "outer" | "inner",
        decl: string,
        args: ReadonlyArray<unknown>
      ): unknown => {
        const doc = realm === "inner" ? innerDoc : realm === "outer" ? outerDoc : topDoc
        const win = realm === "inner" ? innerWin : realm === "outer" ? outerWin : topWin
        const fn = new Function("document", "window", "globalThis", `return (${decl})`)
        return fn(doc, win, realmGlobals[realm])(...args)
      }

      const mock = yield* makeMockBrowser((cmd) => {
        if (cmd.method === "Page.getFrameTree") {
          return {
            result: makeCdpFrameTree(
              { id: "target-1", loaderId: "l-main", url: "https://app.test/" },
              [{
                frame: { id: "frame-outer", parentId: "target-1", loaderId: "l-outer", url: "https://app.test/outer" },
                childFrames: [{
                  frame: {
                    id: "frame-inner",
                    parentId: "frame-outer",
                    loaderId: "l-inner",
                    url: "https://app.test/inner"
                  }
                }]
              }]
            )
          }
        }
        if (cmd.method === "DOM.describeNode") {
          if (cmd.params?.objectId === "obj-outer") {
            return { result: { node: { nodeId: 1, nodeName: "IFRAME", localName: "iframe", frameId: "frame-outer" } } }
          }
          if (cmd.params?.objectId === "obj-inner") {
            return { result: { node: { nodeId: 2, nodeName: "IFRAME", localName: "iframe", frameId: "frame-inner" } } }
          }
        }
        if (cmd.method === "Runtime.callFunctionOn") {
          const decl = String(cmd.params?.functionDeclaration ?? "")
          const execCtx = cmd.params?.executionContextId
          const args = ((cmd.params?.arguments as Array<{ value?: unknown }>) ?? []).map((a) => a.value)
          const realm = execCtx === 20 ? "inner" : execCtx === 10 ? "outer" : "main"

          if (decl.includes("els.length === 1 ? els[0] : null")) {
            const spec = args[0] as { readonly selector?: string } | undefined
            if (spec?.selector === "#outer") return { result: { result: { type: "object", objectId: "obj-outer" } } }
            if (spec?.selector === "#inner") return { result: { result: { type: "object", objectId: "obj-inner" } } }
          }

          const value = evalInRealm(realm, decl, args)
          return { result: { result: { type: typeof value, value } } }
        }
        return undefined
      })

      // Expected nested offset:
      // outer content box: (40 + 10 + 12, 60 + 8 + 6) = (62, 74)
      // inner content box: (20 + 5 + 7, 30 + 4 + 3) = (32, 37)
      // leafBtn local rect: (15, 25, 100, 40) -> top-level viewport: (109, 136, 100, 40), center: (159, 156)
      // topWin.scrollY = 300 -> CDP screenshot clip y = 136 + 300 = 436
      const expectedBox = { x: 109, y: 136, width: 100, height: 40 }

      yield* Effect.gen(function*() {
        const pageId = yield* Page.id
        const sessionId = mock.sessionForTarget(pageId)
        mock.pushEvent(
          "Runtime.executionContextCreated",
          {
            context: {
              id: 10,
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
              id: 20,
              origin: "https://app.test",
              name: "",
              auxData: { frameId: "frame-inner", isDefault: true }
            }
          },
          sessionId
        )
        yield* Effect.yieldNow

        // 1. Main frame fast path
        const mainBox = yield* Locator.boundingBox(Locator.css("#main-btn"))
        assert.deepStrictEqual(Option.getOrUndefined(mainBox), { x: 10, y: 20, width: 80, height: 30 })
        yield* Locator.click(Locator.css("#main-btn"))
        yield* Locator.hover(Locator.css("#main-btn"))
        yield* Locator.screenshot(Locator.css("#main-btn"))

        // 2. Nested Locator.inFrame (runs on main frame)
        const nestedInFrame = Locator.css("#btn").pipe(
          Locator.inFrame(Locator.css("#inner")),
          Locator.inFrame(Locator.css("#outer"))
        )
        assert.deepStrictEqual(Option.getOrUndefined(yield* Locator.boundingBox(nestedInFrame)), expectedBox)
        yield* Locator.click(nestedInFrame)
        yield* Locator.hover(nestedInFrame)
        yield* Locator.screenshot(nestedInFrame)

        // 3. Nested Frame.within (runs in inner frame execution context)
        yield* Frame.within(Locator.css("#outer"), Locator.css("#inner"))(
          Effect.gen(function*() {
            assert.deepStrictEqual(Option.getOrUndefined(yield* Locator.boundingBox(Locator.css("#btn"))), expectedBox)
            yield* Locator.click(Locator.css("#btn"))
            yield* Locator.hover(Locator.css("#btn"))
            yield* Locator.screenshot(Locator.css("#btn"))
          })
        )
      }).pipe(Page.withIsolated(), Effect.provide(mock.layer))

      const cmds = yield* mock.sentCommands
      const pressed = cmds.filter((c) => c.method === "Input.dispatchMouseEvent" && c.params?.type === "mousePressed")
      assert.strictEqual(pressed.length, 3)
      // Main frame click at (10 + 40, 20 + 15) = (50, 35)
      assert.strictEqual(pressed[0]?.params?.x, 50)
      assert.strictEqual(pressed[0]?.params?.y, 35)
      // Nested Locator.inFrame click at (159, 156)
      assert.strictEqual(pressed[1]?.params?.x, 159)
      assert.strictEqual(pressed[1]?.params?.y, 156)
      // Nested Frame.within click at (159, 156)
      assert.strictEqual(pressed[2]?.params?.x, 159)
      assert.strictEqual(pressed[2]?.params?.y, 156)

      const shots = cmds.filter((c) => c.method === "Page.captureScreenshot")
      assert.strictEqual(shots.length, 3)
      assert.deepStrictEqual(shots[0]?.params?.clip, { x: 10, y: 320, width: 80, height: 30, scale: 1 })
      assert.deepStrictEqual(shots[1]?.params?.clip, { x: 109, y: 436, width: 100, height: 40, scale: 1 })
      assert.deepStrictEqual(shots[2]?.params?.clip, { x: 109, y: 436, width: 100, height: 40, scale: 1 })

      // Zero extra CDP RPCs on main frame and same-origin iframes!
      assert.strictEqual(cmds.filter((c) => c.method === "DOM.getFrameOwner").length, 0)
      assert.strictEqual(cmds.filter((c) => c.method === "DOM.getBoxModel").length, 0)
      assert.strictEqual(cmds.filter((c) => c.method === "Page.getLayoutMetrics").length, 0)
    }))

  it.effect("does not misclassify user EvaluationError mentioning execution context as transient", () =>
    Effect.gen(function*() {
      let calls = 0
      const mock = yield* makeMockBrowser((cmd) => {
        if (cmd.method === "Runtime.callFunctionOn") {
          calls += 1
          return {
            result: {
              result: { type: "object", subtype: "error" },
              exceptionDetails: {
                exceptionId: calls,
                text: "Uncaught",
                lineNumber: 0,
                columnNumber: 0,
                exception: {
                  type: "object",
                  description: calls === 1
                    ? "Error: Invalid execution context"
                    : "Error: Cannot find context in registry"
                }
              }
            }
          }
        }
        return undefined
      })

      yield* Effect.gen(function*() {
        const err1 = yield* Page.waitForFunction(() => true).pipe(
          expectBrowserReason("EvaluationError")
        )
        assert.include(err1.exceptionDescription ?? "", "Invalid execution context")
        assert.strictEqual(calls, 1)

        const err2 = yield* Page.waitForFunction(() => true).pipe(
          expectBrowserReason("EvaluationError")
        )
        assert.include(err2.exceptionDescription ?? "", "Cannot find context in registry")
        assert.strictEqual(calls, 2)
      }).pipe(Page.withIsolated(), Effect.provide(mock.layer))
    }))

  it.effect("primes locator helper cache on primitive results, enforces selectOption multi-criteria && / empty criteria, and handles DOM role/name/realm events", () =>
    Effect.gen(function*() {
      const decls: Array<string> = []
      let fillDecl = ""
      let selectDecl = ""
      const selectArgs: Array<unknown> = []

      const mock = yield* makeMockBrowser((cmd) => {
        if (cmd.method === "Runtime.callFunctionOn") {
          const decl = String(cmd.params?.functionDeclaration ?? "")
          decls.push(decl)
          if (decl.includes("isContentEditable")) {
            fillDecl = decl
            return { result: { result: { type: "object", value: { status: "ok" } } } }
          }
          if (decl.includes("option-not-found")) {
            selectDecl = decl
            const args = cmd.params?.arguments as ReadonlyArray<{ readonly value?: unknown }> | undefined
            if (args !== undefined) {
              selectArgs.push(args.map((a) => a.value))
            }
            return { result: { result: { type: "object", value: { status: "ok", selected: ["de"] } } } }
          }
          return { result: { result: { type: "number", value: 3 } } }
        }
        return undefined
      })

      yield* Effect.gen(function*() {
        const pageId = yield* Page.id
        const sessionId = mock.sessionForTarget(pageId)
        mock.pushEvent(
          "Runtime.executionContextCreated",
          { context: { id: 7, origin: "https://app.test", name: "", auxData: { frameId: pageId, isDefault: true } } },
          sessionId
        )
        yield* Effect.yieldNow

        // 1. Primitive return (count -> number) primes the helper cache for subsequent calls
        assert.strictEqual(yield* Locator.count(Locator.css(".a")), 3)
        assert.strictEqual(yield* Locator.count(Locator.css(".b")), 3)
        assert.isAbove(decls[0]!.length, 2000)
        assert.isBelow(decls[1]!.length, 600)

        // Empty object, array containing empty object, and non-object items fail with ActionabilityError
        for (const invalid of [{}, [{}], [null]] as ReadonlyArray<unknown>) {
          const callsBeforeEmpty = decls.length
          const emptyErr = yield* Locator.selectOption(
            Locator.css("select#country"),
            invalid as Locator.SelectOption
          ).pipe(
            expectBrowserReason("ActionabilityError")
          )
          assert.strictEqual(emptyErr.action, "selectOption")
          assert.strictEqual(decls.length, callsBeforeEmpty)
        }

        // Capture fill and selectOption declarations (executed with helper primed via runCount)
        yield* Locator.fill(Locator.css("input#name"), "Ada")
        yield* Locator.selectOption(Locator.css("select#country"), { value: "de", label: "Germany" })
        yield* Locator.selectOption(Locator.css("select#country"), [
          { label: "Germany" },
          { index: 0 },
          "us"
        ])
        assert.deepStrictEqual(
          (selectArgs[1] as ReadonlyArray<unknown>)[1],
          [{ label: "Germany" }, { index: 0 }, { value: "us" }]
        )
      }).pipe(Page.withIsolated(), Effect.provide(mock.layer))

      // 3. Execute captured DOM helpers against mock DOM elements
      class ChildRealmEvent {
        readonly type: string
        readonly init: Record<string, unknown> | undefined
        constructor(type: string, init?: Record<string, unknown>) {
          this.type = type
          this.init = init
        }
      }
      const mockWindow = {
        Event: ChildRealmEvent,
        getComputedStyle: () => ({ visibility: "visible", display: "block" })
      }
      const makeBox = () => ({ width: 80, height: 24 })

      const dispatchedFill: Array<ChildRealmEvent> = []
      const fillInput = {
        tagName: "INPUT",
        isConnected: true,
        readOnly: false,
        value: "",
        ownerDocument: { defaultView: mockWindow },
        getBoundingClientRect: makeBox,
        dispatchEvent: (ev: ChildRealmEvent) => {
          dispatchedFill.push(ev)
        }
      }

      const dispatchedSelect: Array<ChildRealmEvent> = []
      const optDe = { value: "de", label: "Germany", textContent: "Germany", selected: false }
      const optFr = { value: "fr", label: "France", textContent: "France", selected: false }
      const selectEl = {
        tagName: "SELECT",
        isConnected: true,
        multiple: false,
        options: [optDe, optFr],
        ownerDocument: { defaultView: mockWindow },
        getBoundingClientRect: makeBox,
        dispatchEvent: (ev: ChildRealmEvent) => {
          dispatchedSelect.push(ev)
        }
      }

      const uppercaseRoleBtn = {
        tagName: "DIV",
        isConnected: true,
        innerText: "Save",
        textContent: "Save",
        firstElementChild: null,
        ownerDocument: { defaultView: mockWindow },
        getBoundingClientRect: makeBox,
        getAttribute: (name: string) => name === "role" ? "BUTTON" : null,
        hasAttribute: (name: string) => name === "role"
      }
      const hiddenTextBtn = {
        tagName: "BUTTON",
        isConnected: true,
        innerText: "",
        textContent: "HiddenOnly",
        firstElementChild: {},
        ownerDocument: { defaultView: mockWindow },
        getBoundingClientRect: makeBox,
        getAttribute: () => null,
        hasAttribute: () => false
      }

      const mockDoc = {
        nodeType: 9,
        getElementsByTagName: () => [],
        querySelectorAll: (sel: string) => {
          if (sel === "input#name") return [fillInput]
          if (sel === "select#country") return [selectEl]
          if (sel.includes("button") || sel.includes("[role]")) return [uppercaseRoleBtn, hiddenTextBtn]
          return []
        }
      }

      const helperKey = Symbol.for("__ibsen_locator_v2")
      try {
        delete (globalThis as Record<PropertyKey, unknown>)[helperKey]
        const runCount = new Function("document", `return (${decls[0]})`)(mockDoc) as (spec: unknown) => number
        // Case-insensitive explicit role="BUTTON" matches role("button")
        assert.strictEqual(
          runCount({ _tag: "Role", role: "button", options: { name: { kind: "string", value: "Save" } } }),
          1
        )
        // innerText === "" does NOT fall back to textContent ("HiddenOnly")
        assert.strictEqual(
          runCount({ _tag: "Role", role: "button", options: { name: { kind: "string", value: "HiddenOnly" } } }),
          0
        )

        const runFill = new Function("document", `return (${fillDecl})`)(mockDoc) as (
          spec: unknown,
          val: string,
          force: boolean
        ) => { readonly value: { readonly status: string } }
        assert.strictEqual(runFill({ _tag: "Css", selector: "input#name" }, "Ada", false).value.status, "ok")
        assert.strictEqual(dispatchedFill.length, 2)
        assert.instanceOf(dispatchedFill[0], ChildRealmEvent)
        assert.strictEqual(dispatchedFill[0]?.type, "input")
        assert.deepStrictEqual(dispatchedFill[0]?.init, { bubbles: true, composed: true })
        assert.strictEqual(dispatchedFill[1]?.type, "change")

        const runSelect = new Function("document", `return (${selectDecl})`)(mockDoc) as (
          spec: unknown,
          criteria: ReadonlyArray<Record<string, unknown>>
        ) => { readonly value: { readonly status: string; readonly selected?: ReadonlyArray<string> } }
        // Multi-criteria uses && (mismatched label must NOT match)
        assert.strictEqual(
          runSelect({ _tag: "Css", selector: "select#country" }, [{ value: "de", label: "France" }]).value.status,
          "option-not-found"
        )
        // Multi-criteria matching all fields succeeds and uses win.Event with composed: true on input
        const okSel = runSelect({ _tag: "Css", selector: "select#country" }, [{
          value: "de",
          label: "Germany",
          index: 0
        }])
        assert.deepStrictEqual(okSel.value, { status: "ok", selected: ["de"] })
        assert.strictEqual(dispatchedSelect.length, 2)
        assert.instanceOf(dispatchedSelect[0], ChildRealmEvent)
        assert.strictEqual(dispatchedSelect[0]?.type, "input")
        assert.deepStrictEqual(dispatchedSelect[0]?.init, { bubbles: true, composed: true })
      } finally {
        delete (globalThis as Record<PropertyKey, unknown>)[helperKey]
      }
    }))

  it.effect("fixes non-textbox input roles, select[size>1] listbox, scoped Label + aria-labelledby, TestId exact whitespace, and composite timeout operation & 1x budget", () =>
    Effect.gen(function*() {
      const decls: Array<string> = []
      const mock = yield* makeMockBrowser((cmd) => {
        if (cmd.method === "Runtime.callFunctionOn") {
          decls.push(String(cmd.params?.functionDeclaration ?? ""))
          // Return empty/not-found for timeout tests unless testing helper capture
          return { result: { result: { type: "object", value: { status: "not-found" } } } }
        }
        return undefined
      }, { defaultTimeout: "100 millis" })

      // 1. Capture full locator helper source from a count call and verify behavioral DOM semantics
      const helperMock = yield* makeMockBrowser((cmd) => {
        if (cmd.method === "Runtime.callFunctionOn") {
          decls.push(String(cmd.params?.functionDeclaration ?? ""))
          return { result: { result: { type: "number", value: 0 } } }
        }
        return undefined
      })
      yield* Locator.count(Locator.css(".seed")).pipe(Page.withIsolated(), Effect.provide(helperMock.layer))

      const helperKey = Symbol.for("__ibsen_locator_v2")
      try {
        delete (globalThis as Record<PropertyKey, unknown>)[helperKey]
        const mockWindow = {
          getComputedStyle: () => ({ visibility: "visible", display: "block" })
        }
        const visibleBase = {
          isConnected: true,
          ownerDocument: { defaultView: mockWindow },
          getBoundingClientRect: () => ({ width: 100, height: 24 })
        }
        const inputs = ["text", "email", "file", "date", "color", "password"].map((type) => ({
          ...visibleBase,
          tagName: "INPUT",
          getAttribute: (name: string) => name === "type" ? type : null,
          hasAttribute: (name: string) => name === "type"
        }))
        const selectSingle = {
          ...visibleBase,
          tagName: "SELECT",
          multiple: false,
          size: 1,
          getAttribute: () => null,
          hasAttribute: () => false
        }
        const selectSized = {
          ...visibleBase,
          tagName: "SELECT",
          multiple: false,
          size: 4,
          getAttribute: () => null,
          hasAttribute: () => false
        }

        const insideInput: Record<string, unknown> = {
          tagName: "INPUT",
          id: "inside-in",
          getAttribute: () => null,
          hasAttribute: () => false
        }
        const outsideInput: Record<string, unknown> = {
          tagName: "INPUT",
          id: "outside-in",
          getAttribute: () => null,
          hasAttribute: () => false
        }
        const labelHeading = { textContent: "Account Email" }
        const ariaLabelledInput = {
          tagName: "INPUT",
          getAttribute: (name: string) => name === "aria-labelledby" ? "lbl-head" : null,
          hasAttribute: (name: string) => name === "aria-labelledby",
          getRootNode: () => mockDoc
        }
        const extLabel = {
          tagName: "LABEL",
          textContent: "External Label",
          control: insideInput,
          getAttribute: () => null
        }
        const secondExtLabel = {
          tagName: "LABEL",
          textContent: "Secondary Label",
          control: insideInput,
          getAttribute: () => null
        }
        insideInput.labels = [extLabel, secondExtLabel]
        const outLabel = {
          tagName: "LABEL",
          textContent: "Outside Target",
          control: outsideInput,
          getAttribute: () => null
        }

        const container = {
          nodeType: 1,
          contains: (el: unknown) => el === insideInput || el === ariaLabelledInput,
          querySelectorAll: (sel: string) => {
            if (sel.includes("input")) return [outLabel, insideInput, ariaLabelledInput]
            return []
          }
        }
        const exactTestIdEl = {
          tagName: "DIV",
          getAttribute: (name: string) => name === "data-testid" ? "my-id" : null
        }
        const paddedTestIdEl = {
          tagName: "DIV",
          getAttribute: (name: string) => name === "data-testid" ? " my-id " : null
        }

        const mockDoc = {
          nodeType: 9,
          getElementById: (id: string) => id === "lbl-head" ? labelHeading : null,
          querySelectorAll: (sel: string) => {
            if (sel === "input,textarea,[role]") return inputs
            if (sel === "select,[role]") return [selectSingle, selectSized]
            if (sel === ".scope") return [container]
            if (sel === "[data-testid=\"my-id\"]") return [exactTestIdEl]
            if (sel === "[data-testid]") return [exactTestIdEl, paddedTestIdEl]
            if (sel === "label,[aria-label],[aria-labelledby]") return [ariaLabelledInput]
            return []
          }
        }

        const runCount = new Function("document", `return (${decls[0]})`)(mockDoc) as (spec: unknown) => number

        // Only text and email are textbox; file/date/color/password must NOT match textbox
        assert.strictEqual(runCount({ _tag: "Role", role: "textbox" }), 2)
        // <select size="4"> maps to listbox, <select size="1"> maps to combobox
        assert.strictEqual(runCount({ _tag: "Role", role: "listbox" }), 1)
        assert.strictEqual(runCount({ _tag: "Role", role: "combobox" }), 1)
        // aria-labelledby resolves in Label locator
        assert.strictEqual(
          runCount({ _tag: "Label", matcher: { kind: "string", value: "Account Email", exact: true } }),
          1
        )
        // Parent-scoped Label excludes target outside container (outLabel -> outsideInput)
        assert.strictEqual(
          runCount({
            _tag: "Chain",
            parent: { _tag: "Css", selector: ".scope" },
            child: { _tag: "Label", matcher: { kind: "string", value: "Outside Target", exact: true } }
          }),
          0
        )
        // Parent-scoped Label matches insideInput by individual label or combined labels when multiple labels exist
        assert.strictEqual(
          runCount({
            _tag: "Chain",
            parent: { _tag: "Css", selector: ".scope" },
            child: { _tag: "Label", matcher: { kind: "string", value: "External Label", exact: true } }
          }),
          1
        )
        assert.strictEqual(
          runCount({
            _tag: "Chain",
            parent: { _tag: "Css", selector: ".scope" },
            child: { _tag: "Label", matcher: { kind: "string", value: "Secondary Label", exact: true } }
          }),
          1
        )
        // TestId exact match matches strictly ("my-id" only, NOT " my-id ")
        assert.strictEqual(
          runCount({ _tag: "TestId", matcher: { kind: "string", value: "my-id", exact: true } }),
          1
        )
      } finally {
        delete (globalThis as Record<PropertyKey, unknown>)[helperKey]
      }

      // 2. Composite operations report their own TimeoutError.operation and enforce a single 1x timeout budget
      yield* Effect.gen(function*() {
        const pressFiber = yield* Locator.press(Locator.css("#missing"), "Enter").pipe(
          expectBrowserReason("TimeoutError"),
          Effect.forkChild
        )
        yield* TestClock.adjust("100 millis")
        const pressErr = yield* Fiber.join(pressFiber)
        assert.strictEqual(pressErr.operation, "press")

        const pressSeqFiber = yield* Locator.pressSequentially(Locator.css("#missing"), "hi").pipe(
          expectBrowserReason("TimeoutError"),
          Effect.forkChild
        )
        yield* TestClock.adjust("100 millis")
        const pressSeqErr = yield* Fiber.join(pressSeqFiber)
        assert.strictEqual(pressSeqErr.operation, "pressSequentially")

        const checkFiber = yield* Locator.check(Locator.css("#missing")).pipe(
          expectBrowserReason("TimeoutError"),
          Effect.forkChild
        )
        yield* TestClock.adjust("100 millis")
        const checkErr = yield* Fiber.join(checkFiber)
        assert.strictEqual(checkErr.operation, "check")

        const shotFiber = yield* Locator.screenshot(Locator.css("#missing")).pipe(
          expectBrowserReason("TimeoutError"),
          Effect.forkChild
        )
        yield* TestClock.adjust("100 millis")
        const shotErr = yield* Fiber.join(shotFiber)
        assert.strictEqual(shotErr.operation, "screenshot")
      }).pipe(Page.withIsolated(), Effect.provide(mock.layer))
    }))

  it.effect("covers hardened AccName, Text script/style exclusion, Shadow DOM piercing, /v regex, non-fillable inputs, obscured click, and previously uncovered Locator helpers", () =>
    Effect.gen(function*() {
      const capturedDecls: Array<{ readonly decl: string; readonly args: ReadonlyArray<unknown> }> = []
      const mock = yield* makeMockBrowser((cmd) => {
        if (cmd.method === "Runtime.callFunctionOn") {
          const decl = String(cmd.params?.functionDeclaration ?? "")
          const args = ((cmd.params?.arguments as Array<{ value?: unknown }>) ?? []).map((a) => a.value)
          capturedDecls.push({ decl, args })
          if (decl.includes("point: { x, y }")) {
            return { result: { result: { type: "object", value: { status: "ok", point: { x: 12, y: 18 } } } } }
          }
          const body = decl.includes("const els =")
            ? decl.slice(decl.lastIndexOf("const els ="))
            : decl.includes("return resolve(document, spec)")
            ? decl.slice(decl.lastIndexOf("return resolve(document, spec)"))
            : decl
          if (body.includes("el.blur")) {
            return { result: { result: { type: "object", value: { status: "ok" } } } }
          }
          if (body.includes("scrollIntoView")) {
            return { result: { result: { type: "object", value: { status: "ok" } } } }
          }
          if (body.includes("el.innerHTML")) {
            return { result: { result: { type: "object", value: { status: "ok", value: "<b>hi</b>" } } } }
          }
          if (body.includes("el.value")) {
            return { result: { result: { type: "object", value: { status: "ok", value: "typed" } } } }
          }
          if (body.includes("el.checked")) {
            return { result: { result: { type: "object", value: { status: "ok", value: true } } } }
          }
          if (body.includes("!isDisabled(el)")) {
            return { result: { result: { type: "object", value: { status: "ok", value: true } } } }
          }
          if (body.includes("isDisabled(el)")) {
            return { result: { result: { type: "object", value: { status: "ok", value: false } } } }
          }
          if (body.includes("textContent")) {
            return { result: { result: { type: "object", value: ["one", "two"] } } }
          }
          if (body.includes("isVisible(els[0])")) {
            return { result: { result: { type: "boolean", value: true } } }
          }
          return { result: { result: { type: "number", value: 1 } } }
        }
        return undefined
      })

      // 1. Cover Locator.isFilePayload + previously untested query/action helpers
      assert.isTrue(Locator.isFilePayload({ name: "a.txt", buffer: new Uint8Array([1]) }))
      assert.isFalse(Locator.isFilePayload("a.txt"))

      yield* Effect.gen(function*() {
        const loc = Locator.css("#item")
        assert.isTrue(yield* Locator.isVisible(loc))
        assert.isFalse(yield* Locator.isHidden(loc))
        assert.isTrue(yield* Locator.isEnabled(loc))
        assert.isFalse(yield* Locator.isDisabled(loc))
        assert.isTrue(yield* Locator.isChecked(loc))
        assert.strictEqual(yield* Locator.innerHTML(loc), "<b>hi</b>")
        assert.strictEqual(yield* Locator.inputValue(loc), "typed")
        assert.deepStrictEqual(yield* Locator.allTextContents(loc), ["one", "two"])
        yield* Locator.dblclick(loc)
        yield* Locator.blur(loc)
        yield* Locator.uncheck(loc)
        yield* Locator.scrollIntoViewIfNeeded(loc)
      }).pipe(Page.withIsolated(), Effect.provide(mock.layer))

      // 2. Execute the captured RESOLVE_HELPER_SOURCE behaviorally in-memory
      const fullDecl = capturedDecls.find((c) => c.decl.includes("__installHelper"))?.decl
      assert.isDefined(fullDecl)
      const fakeGlobal: Record<symbol, any> = {}
      const initFn = new Function("document", "globalThis", `return (${fullDecl})`)(
        { querySelectorAll: () => [] },
        fakeGlobal
      ) as (spec: unknown) => unknown
      initFn({ _tag: "Css", selector: "x" })
      const helperSym = Object.getOwnPropertySymbols(fakeGlobal)[0]
      const helper = helperSym !== undefined ? fakeGlobal[helperSym] : undefined
      assert.isDefined(helper)

      const makeEl = (
        tag: string,
        opts: {
          readonly attrs?: Record<string, string>
          readonly text?: string
          readonly visible?: boolean
          readonly children?: Array<any>
          readonly shadowChildren?: Array<any>
          readonly closestMatch?: ReadonlySet<string>
          readonly matchesSet?: ReadonlySet<string>
          readonly value?: string
        } = {}
      ) => {
        const attrs = opts.attrs ?? {}
        const visible = opts.visible ?? true
        const el: any = {
          nodeType: 1,
          tagName: tag.toUpperCase(),
          isConnected: true,
          textContent: opts.text ?? "",
          innerText: opts.text ?? "",
          value: opts.value ?? "",
          children: opts.children ?? [],
          firstElementChild: (opts.children ?? [])[0] ?? null,
          nextElementSibling: null,
          parentNode: null,
          getAttribute: (name: string) => (Object.hasOwn(attrs, name) ? attrs[name] : null),
          hasAttribute: (name: string) => Object.hasOwn(attrs, name),
          getBoundingClientRect: () =>
            visible ? { left: 0, top: 0, width: 100, height: 30 } : { left: 0, top: 0, width: 0, height: 0 },
          closest: (sel: string) => {
            if (opts.closestMatch?.has(sel)) return el
            for (const part of sel.split(",")) {
              if (opts.closestMatch?.has(part.trim())) return el
            }
            return null
          },
          matches: (sel: string) => opts.matchesSet?.has(sel) ?? false,
          getRootNode: () => el._rootNode ?? el.ownerDocument,
          querySelectorAll: () => []
        }
        for (let i = 0; i < el.children.length; i++) {
          el.children[i].parentNode = el
          el.children[i].nextElementSibling = el.children[i + 1] ?? null
        }
        if (opts.shadowChildren !== undefined) {
          const sr: any = {
            nodeType: 11,
            host: el,
            children: opts.shadowChildren,
            querySelectorAll: (sel: string) =>
              opts.shadowChildren!.filter((c) => sel === "*" || c.tagName.toLowerCase() === sel || c.matches(sel))
          }
          for (const sc of opts.shadowChildren) sc._rootNode = sr
          el.shadowRoot = sr
        }
        return el
      }

      const fakeWin = {
        getComputedStyle: (el: any) => ({
          display: el.getBoundingClientRect().width > 0 ? "block" : "none",
          visibility: "visible"
        })
      }
      const lblRef = makeEl("span", { text: "From LabelledBy" })
      const labelledBtn = makeEl("button", {
        attrs: { "aria-labelledby": "lbl-1", "aria-label": "From AriaLabel", title: "Tooltip" },
        text: "Inner"
      })
      const titledBtn = makeEl("button", { attrs: { title: "Submit form" }, text: "Save" })
      const blankAriaBtn = makeEl("button", { attrs: { "aria-label": "   " }, text: "Fallback" })
      const hiddenAriaBtn = makeEl("button", { attrs: { "aria-hidden": "true" }, text: "Secret" })
      const expandedFalseBtn = makeEl("button", { attrs: { "aria-expanded": "false" }, text: "Collapsed" })
      const noExpandedBtn = makeEl("button", { text: "Plain" })
      const plainTable = makeEl("table")
      const gridTable = makeEl("table", { attrs: { role: "grid" } })
      const plainTd = makeEl("td", { text: "cell-val" })
      const nestedPlainTd = makeEl("td", { text: "nested-cell" })
      nestedPlainTd.closest = (sel: string) => (sel.includes("table") ? plainTable : null)
      const gridTd = makeEl("td", { text: "grid-val" })
      gridTd.closest = (sel: string) => (sel.includes("grid") ? gridTable : null)
      const decorativeImg = makeEl("img", { attrs: { alt: "" } })
      const scriptEl = makeEl("script", { text: "const x = \"Submit\";", visible: false })
      const hiddenKid = makeEl("span", { text: "Submit", visible: false })
      const visibleParent = makeEl("div", { text: "Submit", children: [hiddenKid] })
      const hiddenStandalone = makeEl("div", { text: "Hidden Banner", visible: false })
      const shadowBtn = makeEl("button", { text: "Shadow Click", matchesSet: new Set(["button", "#sbtn"]) })
      const shadowSlot = makeEl("slot")
      const shadowSlotBtn = makeEl("button", { children: [shadowSlot] })
      const slottedSpan = makeEl("span", { text: "Slotted" })
      slottedSpan.assignedSlot = shadowSlot
      const shadowHost = makeEl("div", { shadowChildren: [shadowBtn, shadowSlotBtn] })
      const fieldsetDisabledInput = makeEl("input", { matchesSet: new Set([":disabled"]) })
      const fileInput = makeEl("input", { attrs: { type: "file" } })
      const checkboxInput = makeEl("input", { attrs: { type: "checkbox" } })
      const checkboxLabel = makeEl("label", { closestMatch: new Set(["label"]) })
      checkboxLabel.control = checkboxInput
      const textInput = makeEl("input", { attrs: { type: "email" } })
      const overlay = makeEl("div")
      const allLight = [
        labelledBtn,
        titledBtn,
        blankAriaBtn,
        hiddenAriaBtn,
        expandedFalseBtn,
        noExpandedBtn,
        plainTd,
        nestedPlainTd,
        gridTd,
        decorativeImg,
        scriptEl,
        visibleParent,
        hiddenStandalone,
        shadowHost
      ]
      const docEl = makeEl("html", { children: allLight })
      const rootDoc: any = {
        nodeType: 9,
        defaultView: fakeWin,
        documentElement: docEl,
        getElementById: (id: string) => (id === "lbl-1" ? lblRef : null),
        getElementsByTagName: () => [],
        elementFromPoint: (x: number) =>
          x === 5
            ? overlay
            : x === 30
            ? slottedSpan
            : x === 40
            ? checkboxLabel
            : x === 50
            ? null
            : titledBtn,
        querySelectorAll: (sel: string) => {
          if (sel === "*") return [...allLight, hiddenKid]
          if (sel.includes("button")) {
            return [labelledBtn, titledBtn, blankAriaBtn, hiddenAriaBtn, expandedFalseBtn, noExpandedBtn]
          }
          if (sel.includes("td")) return [plainTd, nestedPlainTd, gridTd]
          if (sel.includes("img")) return [decorativeImg]
          if (sel.includes("aria-labelledby")) return [labelledBtn]
          return []
        }
      }
      for (
        const el of [
          docEl,
          ...allLight,
          hiddenKid,
          lblRef,
          shadowBtn,
          shadowSlot,
          shadowSlotBtn,
          slottedSpan,
          fieldsetDisabledInput,
          fileInput,
          checkboxInput,
          checkboxLabel,
          textInput,
          overlay
        ]
      ) {
        el.ownerDocument = rootDoc
      }

      // AccName precedence: aria-labelledby > aria-label > innerText > title; whitespace aria-label falls through
      assert.deepStrictEqual(
        helper.resolve(rootDoc, {
          _tag: "Role",
          role: "button",
          options: { name: { kind: "string", value: "From LabelledBy", exact: true } }
        }),
        [labelledBtn]
      )
      assert.deepStrictEqual(
        helper.resolve(rootDoc, {
          _tag: "Role",
          role: "button",
          options: { name: { kind: "string", value: "Save", exact: true } }
        }),
        [titledBtn]
      )
      assert.deepStrictEqual(
        helper.resolve(rootDoc, {
          _tag: "Role",
          role: "button",
          options: { name: { kind: "string", value: "Fallback", exact: true } }
        }),
        [blankAriaBtn]
      )
      // aria-hidden excluded unless includeHidden: true
      assert.deepStrictEqual(
        helper.resolve(rootDoc, {
          _tag: "Role",
          role: "button",
          options: { name: { kind: "string", value: "Secret", exact: true } }
        }),
        []
      )
      // expanded: false only matches elements with explicit aria-expanded="false"
      assert.deepStrictEqual(
        helper.resolve(rootDoc, { _tag: "Role", role: "button", options: { expanded: false } }),
        [expandedFalseBtn]
      )
      // td -> cell (including plain table nested in grid) vs gridcell; img[alt=""] -> presentation
      assert.deepStrictEqual(helper.resolve(rootDoc, { _tag: "Role", role: "cell" }), [plainTd, nestedPlainTd])
      assert.deepStrictEqual(helper.resolve(rootDoc, { _tag: "Role", role: "gridcell" }), [gridTd])
      assert.deepStrictEqual(helper.resolve(rootDoc, { _tag: "Role", role: "img" }), [])
      // Label precedence: non-empty aria-labelledby supersedes aria-label (does not fall through)
      assert.deepStrictEqual(
        helper.resolve(rootDoc, { _tag: "Label", matcher: { kind: "string", value: "From AriaLabel", exact: true } }),
        []
      )
      // Text skips <script>, avoids hidden child suppressing visible parent AND avoids strict-mode duplicate hidden child
      assert.deepStrictEqual(
        helper.resolve(rootDoc, { _tag: "Text", matcher: { kind: "string", value: "Submit", exact: true } }),
        [visibleParent]
      )
      // Standalone hidden elements still resolve for Expect.hidden / Locator.count
      assert.deepStrictEqual(
        helper.resolve(rootDoc, { _tag: "Text", matcher: { kind: "string", value: "Hidden Banner", exact: true } }),
        [hiddenStandalone]
      )
      // ES2024 /v nested character class regex matches without false-negative needle pruning
      assert.deepStrictEqual(
        helper.resolve(rootDoc, { _tag: "Text", matcher: { kind: "regex", value: "[[a-z]&&[sS]]ubmit", flags: "vi" } }),
        [visibleParent]
      )
      // Open Shadow DOM piercing
      assert.deepStrictEqual(helper.resolve(rootDoc, { _tag: "Css", selector: "#sbtn" }), [shadowBtn])
      // isDisabled checks :disabled (<fieldset disabled>), isFillableControl rejects non-text inputs, hit test checks overlay/slot/label/null
      assert.isTrue(helper.isDisabled(fieldsetDisabledInput))
      assert.isFalse(helper.isFillableControl(fileInput))
      assert.isFalse(helper.isFillableControl(checkboxInput))
      assert.isTrue(helper.isFillableControl(textInput))
      assert.isFalse(helper.isHitUnobscured(titledBtn, 5, 5))
      assert.isTrue(helper.isHitUnobscured(titledBtn, 20, 5))
      assert.isTrue(helper.isHitUnobscured(shadowSlotBtn, 30, 5))
      assert.isTrue(helper.isHitUnobscured(checkboxInput, 40, 5))
      assert.isFalse(helper.isHitUnobscured(titledBtn, 50, 5))
    }))
})
