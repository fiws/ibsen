import {
  Context,
  DateTime,
  Effect,
  type FileSystem,
  Layer,
  type Predicate,
  Redacted,
  Schema,
  type Scope,
  type Stream
} from "effect"
import type * as HttpBody from "effect/http/HttpBody"
import type * as HttpClient from "effect/http/HttpClient"
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner"
import type * as Socket from "effect/socket/Socket"
import type { Html } from "effect/ui/html"
import {
  Browser,
  BrowserClock,
  BrowserContext,
  BrowserError,
  BrowserPool,
  Chromium,
  Dialog,
  Download,
  FileChooser,
  Firefox,
  Frame,
  Intercept,
  Keyboard,
  Locator,
  Mouse,
  Page,
  TinyBrowser
} from "kurogo"
import * as BidiSession from "kurogo/bidi-protocol/Session"
import * as CdpPage from "kurogo/cdp-protocol/Page"
import { describe, expect, it } from "tstyche"

class LoggerTag extends Context.Service<LoggerTag, string>()("test/LoggerTag") {}
class AuthTag extends Context.Service<AuthTag, string>()("test/AuthTag") {}

const Article = Schema.Struct({
  title: Schema.String,
  publishedAt: Schema.Date
})

class UserModel extends Schema.Class<UserModel>("UserModel")({
  name: Schema.String,
  age: Schema.Number
}) {}

declare const browserHandle: Browser.Browser
declare const contextHandle: BrowserContext.BrowserContext
declare const pageHandle: Page.Page
declare const frameHandle: Frame.Frame
declare const downloadHandle: Download.Download
declare const fileChooserHandle: FileChooser.FileChooser
declare const unknownValue: unknown
declare const browserEffect: Effect.Effect<void, BrowserError.BrowserError>

describe("kurogo types", () => {
  it("exposes opaque method-free public handles with Inspectable (and Pipeable on value handles)", () => {
    // Service handles: Inspectable, non-Pipeable, method-free
    expect<Browser.Browser>().type.not.toHaveProperty("pipe")
    expect<Browser.Browser>().type.toHaveProperty("toJSON")
    expect<Browser.Browser>().type.not.toHaveProperty("newPage")
    expect<Browser.Browser>().type.not.toHaveProperty("cdp")

    expect<BrowserContext.BrowserContext>().type.not.toHaveProperty("pipe")
    expect<BrowserContext.BrowserContext>().type.toHaveProperty("toJSON")
    expect<BrowserContext.BrowserContext>().type.not.toHaveProperty("newPage")
    expect<BrowserContext.BrowserContext>().type.not.toHaveProperty("browserContextId")

    expect<Frame.Frame>().type.not.toHaveProperty("pipe")
    expect<Frame.Frame>().type.toHaveProperty("toJSON")
    expect<Frame.Frame>().type.not.toHaveProperty("goto")

    expect<Page.Page>().type.not.toHaveProperty("pipe")
    expect<Page.Page>().type.toHaveProperty("toJSON")
    expect<Page.Page>().type.not.toHaveProperty("goto")
    expect<Page.Page>().type.not.toHaveProperty("mainFrame")
    expect<Page.Page>().type.not.toHaveProperty("targetId")

    expect<Page.Tabs>().type.not.toHaveProperty("layerMap")

    expect<BrowserPool.BrowserPool>().type.not.toHaveProperty("pipe")
    expect<BrowserPool.BrowserPool>().type.toHaveProperty("toJSON")
    expect<BrowserPool.BrowserPool>().type.not.toHaveProperty("withPage")

    // Value handles: Pipeable + Inspectable, method-free
    expect<Locator.Locator>().type.toHaveProperty("pipe")
    expect<Locator.Locator>().type.toHaveProperty("toJSON")
    expect<Locator.Locator>().type.not.toHaveProperty("click")

    expect<Download.Download>().type.toHaveProperty("pipe")
    expect<Download.Download>().type.toHaveProperty("toJSON")
    expect<Download.Download>().type.not.toHaveProperty("saveAs")

    expect<FileChooser.FileChooser>().type.toHaveProperty("pipe")
    expect<FileChooser.FileChooser>().type.toHaveProperty("toJSON")
    expect<FileChooser.FileChooser>().type.not.toHaveProperty("setFiles")
  })

  it("co-provides Page | Frame across page layers, combinators, tabs, sessions, and pool", () => {
    expect(Page.layer).type.toBe<
      Layer.Layer<Page.Page | Frame.Frame, BrowserError.BrowserError, BrowserContext.BrowserContext>
    >()
    expect(Page.layerIsolated({ viewport: { width: 1280, height: 800 } })).type.toBe<
      Layer.Layer<Page.Page | Frame.Frame, BrowserError.BrowserError, Browser.Browser>
    >()
    expect(Page.layerGoto("https://example.com", { waitUntil: "load" })).type.toBe<
      Layer.Layer<Page.Page | Frame.Frame, BrowserError.BrowserError, BrowserContext.BrowserContext>
    >()

    const pageAndFrameWorkflow = Effect.gen(function*() {
      const title = yield* Page.title
      const heading = yield* Locator.css("h1").pipe(Locator.innerText)
      return `${title}:${heading}`
    })

    expect(pageAndFrameWorkflow.pipe(Page.withNew)).type.toBe<
      Effect.Effect<string, BrowserError.BrowserError, BrowserContext.BrowserContext>
    >()
    expect(pageAndFrameWorkflow.pipe(Page.withIsolated())).type.toBe<
      Effect.Effect<string, BrowserError.BrowserError, Browser.Browser>
    >()
    expect(Page.withIsolated(pageAndFrameWorkflow, { locale: "en-US" })).type.toBe<
      Effect.Effect<string, BrowserError.BrowserError, Browser.Browser>
    >()

    // Multi-tab workflow via withTabs + inTab
    const tabsWorkflow = pageAndFrameWorkflow.pipe(Page.inTab("checkout"), Page.withTabs)
    expect(tabsWorkflow).type.toBe<
      Effect.Effect<string, BrowserError.BrowserError, BrowserContext.BrowserContext>
    >()

    // Multi-persona sessions via Browser.makeSessions
    const sessionsWorkflow = Effect.gen(function*() {
      const sessions = yield* Browser.makeSessions({
        admin: { locale: "en-US" },
        guest: { locale: "de-DE" }
      })
      const a = yield* pageAndFrameWorkflow.pipe(sessions.withPage("admin"))
      const c = yield* BrowserContext.cookies().pipe(sessions.withContext("guest"))
      const ac = yield* BrowserContext.cookies().pipe(sessions.withPage("admin"))
      expect(ac).type.toBe<ReadonlyArray<BrowserContext.Cookie>>()
      expect(sessions.page("admin")).type.toBe<
        Layer.Layer<BrowserContext.BrowserContext | Page.Page | Frame.Frame, BrowserError.BrowserError>
      >()
      expect(sessions.context("guest")).type.toBe<
        Layer.Layer<BrowserContext.BrowserContext, BrowserError.BrowserError>
      >()
      expect(sessions.withPage).type.not.toBeCallableWith("unknown-persona")
      return { a, c }
    })
    expect(sessionsWorkflow).type.toBe<
      Effect.Effect<
        { a: string; c: ReadonlyArray<BrowserContext.Cookie> },
        BrowserError.BrowserError,
        Browser.Browser | Scope.Scope
      >
    >()

    // BrowserPool.withPage and layerPage co-provide Page | Frame
    const loggedWorkflow = Effect.flatMap(LoggerTag, () => pageAndFrameWorkflow)
    expect(loggedWorkflow.pipe(BrowserPool.withPage("https://example.com", { waitUntil: "domcontentloaded" }))).type
      .toBe<Effect.Effect<string, BrowserError.BrowserError, BrowserPool.BrowserPool | LoggerTag>>()
    expect(BrowserPool.withPage(loggedWorkflow, "https://example.com")).type.toBe<
      Effect.Effect<string, BrowserError.BrowserError, BrowserPool.BrowserPool | LoggerTag>
    >()
    expect(pageAndFrameWorkflow.pipe(BrowserPool.withPage({ viewport: { width: 800, height: 600 } }))).type.toBe<
      Effect.Effect<string, BrowserError.BrowserError, BrowserPool.BrowserPool>
    >()
    expect(pageAndFrameWorkflow.pipe(BrowserPool.withPage())).type.toBe<
      Effect.Effect<string, BrowserError.BrowserError, BrowserPool.BrowserPool>
    >()
    expect(BrowserPool.layerPage()).type.toBe<
      Layer.Layer<Page.Page | Frame.Frame, BrowserError.BrowserError, BrowserPool.BrowserPool>
    >()
    expect(BrowserPool.layerPage("https://example.com", { waitUntil: "load" })).type.toBe<
      Layer.Layer<Page.Page | Frame.Frame, BrowserError.BrowserError, BrowserPool.BrowserPool>
    >()

    // Outer Scope.Scope is preserved by scoped combinators
    const outerScoped: Effect.Effect<string, never, Scope.Scope> = Effect.succeed("ok")
    expect(outerScoped.pipe(Page.withNew)).type.toBe<
      Effect.Effect<string, BrowserError.BrowserError, BrowserContext.BrowserContext | Scope.Scope>
    >()
    expect(outerScoped.pipe(Page.withIsolated())).type.toBe<
      Effect.Effect<string, BrowserError.BrowserError, Browser.Browser | Scope.Scope>
    >()
    expect(outerScoped.pipe(BrowserContext.withNew())).type.toBe<
      Effect.Effect<string, BrowserError.BrowserError, Browser.Browser | Scope.Scope>
    >()
    expect(outerScoped.pipe(BrowserPool.withPage())).type.toBe<
      Effect.Effect<string, BrowserError.BrowserError, BrowserPool.BrowserPool | Scope.Scope>
    >()
    expect(outerScoped.pipe(BrowserPool.withContext())).type.toBe<
      Effect.Effect<string, BrowserError.BrowserError, BrowserPool.BrowserPool | Scope.Scope>
    >()

    // Explicit handle re-provision
    expect(Browser.version.pipe(Browser.withBrowser(browserHandle))).type.toBe<
      Effect.Effect<Browser.BrowserVersion, BrowserError.BrowserError>
    >()
    expect(BrowserContext.cookies().pipe(BrowserContext.withContext(contextHandle))).type.toBe<
      Effect.Effect<ReadonlyArray<BrowserContext.Cookie>, BrowserError.BrowserError>
    >()
    expect(pageAndFrameWorkflow.pipe(Page.withPage(pageHandle))).type.toBe<
      Effect.Effect<string, BrowserError.BrowserError>
    >()
    expect(Frame.title.pipe(Frame.withFrame(frameHandle))).type.toBe<Effect.Effect<string, BrowserError.BrowserError>>()
  })

  it("infers 4-way Schema-aware Locator.evaluate/evaluateAll and unified Page/Frame.evaluate with Types.NoInfer<Args>", () => {
    const card = Locator.css("div.card")

    // Unified Page.evaluate (plain, async, Schema.Struct, Schema.Class, unannotated callback params)
    const pageSync = Page.evaluate((a, b) => ({ a, b }), "hello", 42)
    expect(pageSync).type.toBe<Effect.Effect<{ a: string; b: number }, BrowserError.BrowserError, Page.Page>>()

    const pageAsync = Page.evaluate(async (x) => x * 2, 21)
    expect(pageAsync).type.toBe<Effect.Effect<number, BrowserError.BrowserError, Page.Page>>()

    const pageStruct = Page.evaluate(Article, (sel) => ({ sel }), "h1")
    expect(pageStruct).type.toBe<
      Effect.Effect<typeof Article.Type, BrowserError.BrowserError | Schema.SchemaError, Page.Page>
    >()

    const pageClass = Page.evaluate(UserModel, (name) => ({ name, age: 1 }), "Ada")
    expect(pageClass).type.toBe<
      Effect.Effect<UserModel, BrowserError.BrowserError | Schema.SchemaError, Page.Page>
    >()

    // Unified Frame.evaluate
    const frameClass = Frame.evaluate(UserModel, (name) => ({ name, age: 1 }), "Grace")
    expect(frameClass).type.toBe<
      Effect.Effect<UserModel, BrowserError.BrowserError | Schema.SchemaError, Frame.Frame>
    >()
    const framePlain = Frame.evaluate((n) => n + 1, 10)
    expect(framePlain).type.toBe<Effect.Effect<number, BrowserError.BrowserError, Frame.Frame>>()

    // 4-way Locator.evaluate (data-first & data-last × Schema & plain, unannotated params via NoInfer)
    const locPlainPipe = card.pipe(Locator.evaluate((el, prefix) => `${prefix}:${el.tagName}`, "tag"))
    expect(locPlainPipe).type.toBe<Effect.Effect<string, BrowserError.BrowserError, Frame.Frame>>()

    const locPlainFirst = Locator.evaluate(card, async (el, x, y) => el.clientWidth + x + y, 1, 2)
    expect(locPlainFirst).type.toBe<Effect.Effect<number, BrowserError.BrowserError, Frame.Frame>>()

    const locStructPipe = card.pipe(Locator.evaluate(Article, (el, tag) => ({ title: tag, el }), "h1"))
    expect(locStructPipe).type.toBe<
      Effect.Effect<typeof Article.Type, BrowserError.BrowserError | Schema.SchemaError, Frame.Frame>
    >()

    const locClassPipe = card.pipe(Locator.evaluate(UserModel, (el, age) => ({ name: el.tagName, age }), 30))
    expect(locClassPipe).type.toBe<
      Effect.Effect<UserModel, BrowserError.BrowserError | Schema.SchemaError, Frame.Frame>
    >()

    const locClassFirst = Locator.evaluate(card, UserModel, (el, age) => ({ name: el.tagName, age }), 30)
    expect(locClassFirst).type.toBe<
      Effect.Effect<UserModel, BrowserError.BrowserError | Schema.SchemaError, Frame.Frame>
    >()

    // 4-way Locator.evaluateAll
    const Users = Schema.Array(UserModel)
    const allClassPipe = card.pipe(
      Locator.evaluateAll(Users, (els, n) => els.map((e) => ({ name: e.tagName, age: n })), 5)
    )
    expect(allClassPipe).type.toBe<
      Effect.Effect<ReadonlyArray<UserModel>, BrowserError.BrowserError | Schema.SchemaError, Frame.Frame>
    >()

    const allClassFirst = Locator.evaluateAll(card, Users, (els) => els.map((e) => ({ name: e.tagName, age: 1 })))
    expect(allClassFirst).type.toBe<
      Effect.Effect<ReadonlyArray<UserModel>, BrowserError.BrowserError | Schema.SchemaError, Frame.Frame>
    >()

    const allPlainPipe = card.pipe(Locator.evaluateAll((els, offset) => els.length + offset, 1))
    expect(allPlainPipe).type.toBe<Effect.Effect<number, BrowserError.BrowserError, Frame.Frame>>()

    const allPlainFirst = Locator.evaluateAll(card, (els) => els.length)
    expect(allPlainFirst).type.toBe<Effect.Effect<number, BrowserError.BrowserError, Frame.Frame>>()

    // Negative arg-type & missing-arg rejections
    expect(Page.evaluate).type.not.toBeCallableWith((n: number) => n, "not-a-number")
    expect(Frame.evaluate).type.not.toBeCallableWith((n: number) => n, "not-a-number")
    expect(Locator.evaluate).type.not.toBeCallableWith(card, (_el: Element, n: number) => n, "not-a-number")
    expect(Locator.evaluate).type.not.toBeCallableWith(card, (_el: Element, n: number) => n)
    expect(Locator.evaluate).type.not.toBeCallableWith(UserModel, (_el: Element, n: number) => n, "not-a-number")
    expect(Locator.evaluateAll).type.not.toBeCallableWith(card, (_els: ReadonlyArray<Element>, n: number) => n, "bad")
  })

  it("supports dual Locator ops (R = Frame) and variadic Frame.within", () => {
    const btn = Locator.role("button", { name: "Save" }).pipe(
      Locator.filter({ hasText: "Save" }),
      Locator.describe("Save button"),
      Locator.first
    )

    // Locator.AriaRole reuses Html.AriaRole while keeping open string extension
    expect<Html.AriaRole>().type.toBeAssignableTo<Locator.AriaRole>()
    expect<Locator.AriaRole>().type.toBe<Html.AriaRole | (string & {})>()
    expect(Locator.role("banner")).type.toBe<Locator.Locator>()
    expect(Locator.role("complementary")).type.toBe<Locator.Locator>()
    expect(Locator.role("custom-role")).type.toBe<Locator.Locator>()

    // Dual optional-arg & bare pipe styles
    expect(btn.pipe(Locator.click)).type.toBe<Effect.Effect<void, BrowserError.BrowserError, Frame.Frame>>()
    expect(btn.pipe(Locator.click())).type.toBe<Effect.Effect<void, BrowserError.BrowserError, Frame.Frame>>()
    expect(btn.pipe(Locator.click({ force: true }))).type.toBe<
      Effect.Effect<void, BrowserError.BrowserError, Frame.Frame>
    >()
    expect(Locator.click(btn, { button: "right" })).type.toBe<
      Effect.Effect<void, BrowserError.BrowserError, Frame.Frame>
    >()
    expect(btn.pipe(Locator.screenshot)).type.toBe<Effect.Effect<Uint8Array, BrowserError.BrowserError, Frame.Frame>>()
    expect(btn.pipe(Locator.screenshot({ format: "webp", omitBackground: true }))).type.toBe<
      Effect.Effect<Uint8Array, BrowserError.BrowserError, Frame.Frame>
    >()

    const secret = Redacted.make("s3cr3t")
    expect(btn.pipe(Locator.fill(secret))).type.toBe<Effect.Effect<void, BrowserError.BrowserError, Frame.Frame>>()
    expect(btn.pipe(Locator.pressSequentially(secret))).type.toBe<
      Effect.Effect<void, BrowserError.BrowserError, Frame.Frame>
    >()

    // Variadic Frame.within and Frame.layerWithin
    const outer = Locator.css("iframe#outer")
    const inner = Locator.css("iframe#inner")
    expect(btn.pipe(Locator.click, Frame.within(outer))).type.toBe<
      Effect.Effect<void, BrowserError.BrowserError, Frame.Frame>
    >()
    expect(btn.pipe(Locator.click, Frame.within(outer, inner))).type.toBe<
      Effect.Effect<void, BrowserError.BrowserError, Frame.Frame>
    >()
    expect(Frame.within(Locator.innerText(btn), outer, inner)).type.toBe<
      Effect.Effect<string, BrowserError.BrowserError, Frame.Frame>
    >()
    expect(Frame.layerWithin(outer, inner)).type.toBe<
      Layer.Layer<Frame.Frame, BrowserError.BrowserError, Frame.Frame>
    >()
    expect(Frame.within).type.not.toBeCallableWith()
    expect(Frame.layerWithin).type.not.toBeCallableWith()
    expect(Frame.title.pipe(Frame.inChild("payment"), Frame.inParent, Frame.inMain)).type.toBe<
      Effect.Effect<string, BrowserError.BrowserError, Frame.Frame>
    >()
  })

  it("types race-free Page events, Refinement expectEvent, failOnPageError, and withPopup", () => {
    expect(Page.events("console")).type.toBe<
      Stream.Stream<Page.ConsoleMessage, BrowserError.BrowserError, Page.Page>
    >()
    expect(Page.subscribe("response")).type.toBe<
      Effect.Effect<
        Stream.Stream<Page.NetworkResponse, BrowserError.BrowserError>,
        BrowserError.BrowserError,
        Page.Page | Scope.Scope
      >
    >()
    expect(Page.layerOnEvent("console", () => Effect.map(LoggerTag, () => undefined))).type.toBe<
      Layer.Layer<never, BrowserError.BrowserError, Page.Page | LoggerTag>
    >()

    // Page.expectEvent with Predicate.Refinement narrows result type
    interface ErrorConsoleMessage extends Page.ConsoleMessage {
      readonly type: "error"
    }
    const isErrorConsole: Predicate.Refinement<Page.ConsoleMessage, ErrorConsoleMessage> = (
      m
    ): m is ErrorConsoleMessage => m.type === "error"

    const trigger = Locator.css("button").pipe(Locator.click)
    expect(trigger.pipe(Page.expectEvent("console", isErrorConsole))).type.toBe<
      Effect.Effect<ErrorConsoleMessage, BrowserError.BrowserError, Page.Page | Frame.Frame>
    >()
    expect(Page.expectEvent(trigger, "console", isErrorConsole)).type.toBe<
      Effect.Effect<ErrorConsoleMessage, BrowserError.BrowserError, Page.Page | Frame.Frame>
    >()
    expect(trigger.pipe(Page.expectEvent("response", (r) => r.ok))).type.toBe<
      Effect.Effect<Page.NetworkResponse, BrowserError.BrowserError, Page.Page | Frame.Frame>
    >()

    // Page.failOnPageError (default BrowserError vs custom E2)
    expect(Page.title.pipe(Page.failOnPageError())).type.toBe<
      Effect.Effect<string, BrowserError.BrowserError, Page.Page>
    >()
    expect(Page.failOnPageError(Page.title)).type.toBe<
      Effect.Effect<string, BrowserError.BrowserError, Page.Page>
    >()
    expect(Page.title.pipe(Page.failOnPageError((ev) => ({ _tag: "CustomPageCrash" as const, msg: ev.message })))).type
      .toBe<
        Effect.Effect<
          string,
          BrowserError.BrowserError | { _tag: "CustomPageCrash"; msg: string },
          Page.Page
        >
      >()

    // Page.withPopup dual (excludes Page | Frame from handler R, preserves trigger R)
    const popupHandler = Effect.gen(function*() {
      const log = yield* LoggerTag
      const title = yield* Page.title
      const heading = yield* Locator.css("h1").pipe(Locator.innerText)
      return `${log}:${title}:${heading}`
    })
    expect(trigger.pipe(Page.withPopup(popupHandler, { timeout: "5 seconds" }))).type.toBe<
      Effect.Effect<string, BrowserError.BrowserError, Page.Page | Frame.Frame | LoggerTag>
    >()
    expect(Page.withPopup(trigger, popupHandler)).type.toBe<
      Effect.Effect<string, BrowserError.BrowserError, Page.Page | Frame.Frame | LoggerTag>
    >()
    expect(Page.layerOnPopup(Effect.asVoid(LoggerTag))).type.toBe<
      Layer.Layer<never, BrowserError.BrowserError, Page.Page | LoggerTag>
    >()
  })

  it("types declarative Intercept.Route<R>, Pipeable Action modifiers, and Dialog", () => {
    // Pipeable Action builders & modifiers preserve narrowed action subtypes
    const fulfilled = Intercept.jsonUnsafe({ ok: true }).pipe(
      Intercept.setStatus(201, "Created"),
      Intercept.setHeader("x-token", Redacted.make("secret")),
      Intercept.removeHeader("x-old")
    )
    expect(fulfilled).type.toBe<Intercept.FulfillAction>()
    expect(Intercept.json({ ok: true })).type.toBe<Effect.Effect<Intercept.FulfillAction, HttpBody.HttpBodyError>>()

    const proceeded = Intercept.proceed().pipe(
      Intercept.setUrl("https://api.example/v2"),
      Intercept.setMethod("POST"),
      Intercept.setPostData("{}"),
      Intercept.setHeader("x-api", "1")
    )
    expect(proceeded).type.toBe<Intercept.ProceedAction>()

    const fallen = Intercept.fallback().pipe(
      Intercept.setUrl("https://api.example/v3"),
      Intercept.setHeader("x-trace", "abc")
    )
    expect(fallen).type.toBe<Intercept.FallbackAction>()

    // Modifier type safety
    expect(Intercept.setStatus).type.not.toBeCallableWith(proceeded, 200)
    expect(Intercept.setUrl).type.not.toBeCallableWith(fulfilled, "https://example.com")
    expect(Intercept.abort).type.not.toBeCallableWith("BlockedByClient")

    // Composable Route<R> unioning R across tuple in Intercept.all
    const r1 = Intercept.route("**/api/*", () => Effect.map(LoggerTag, () => Intercept.proceed()))
    const r2 = Intercept.mockJson("**/me", () => Effect.map(AuthTag, (token) => ({ token })))
    const r3 = Intercept.delay("**/api/*", "50 millis")
    const r4 = Intercept.block({ resourceType: ["image", "font"] })
    const combined = Intercept.all([r1, r2, r3, r4])
    expect(combined).type.toBe<Intercept.Route<LoggerTag | AuthTag>>()

    expect(Intercept.layer(combined)).type.toBe<
      Layer.Layer<never, BrowserError.BrowserError, Page.Page | LoggerTag | AuthTag>
    >()
    expect(Intercept.layerContext(combined)).type.toBe<
      Layer.Layer<never, BrowserError.BrowserError, BrowserContext.BrowserContext | LoggerTag | AuthTag>
    >()

    const scopedInner: Effect.Effect<string, never, Scope.Scope> = Effect.succeed("ok")
    expect(scopedInner.pipe(Intercept.withRoute(combined))).type.toBe<
      Effect.Effect<string, BrowserError.BrowserError, Page.Page | Scope.Scope | LoggerTag | AuthTag>
    >()
    expect(scopedInner.pipe(Intercept.withContextRoute(combined))).type.toBe<
      Effect.Effect<
        string,
        BrowserError.BrowserError,
        BrowserContext.BrowserContext | Scope.Scope | LoggerTag | AuthTag
      >
    >()

    // E = never enforced on Intercept.route and Intercept.mockJson
    expect(Intercept.route).type.not.toBeCallableWith("*", () => Effect.fail("unhandled"))
    expect(Intercept.mockJson).type.not.toBeCallableWith("*", () => Effect.fail("unhandled"))
    expect(Intercept.mockJson).type.not.toBeCallableWith("*", Effect.fail("unhandled"))

    // Intercept.middleware data-last & data-first soundness and pipeable inference
    const mwPipeGen = r1.pipe(
      Intercept.middleware((_req, next) =>
        Effect.gen(function*() {
          const auth = yield* AuthTag
          const action = yield* next
          return action._tag === "Fulfill" ? Intercept.setHeader(action, "x-auth", auth) : action
        })
      )
    )
    expect(mwPipeGen).type.toBe<Intercept.Route<LoggerTag | AuthTag>>()

    const mwPipeMap = r1.pipe(
      Intercept.middleware((_req, next) =>
        Effect.map(next, (action) => action._tag === "Proceed" ? Intercept.removeHeader(action, "x-drop") : action)
      )
    )
    expect(mwPipeMap).type.toBe<Intercept.Route<LoggerTag>>()

    const reusableMw = Intercept.middleware((_req, next) =>
      Effect.gen(function*() {
        const auth = yield* AuthTag
        const action = yield* next
        return action._tag === "Proceed" ? Intercept.setHeader(action, "x-auth", auth) : action
      })
    )
    expect(reusableMw(r1)).type.toBe<Intercept.Route<LoggerTag | AuthTag>>()
    expect(reusableMw(r4)).type.toBe<Intercept.Route<AuthTag>>()

    // Data-last middleware next cannot be run without inner route services
    Intercept.middleware((_req, next) => {
      expect(Effect.runSync).type.not.toBeCallableWith(next)
      expect(Effect.runPromise).type.not.toBeCallableWith(next)
      return next
    })

    // Data-first middleware exposes exact R on next and reflects locally provided services
    const mwDataFirst = Intercept.middleware(r1, (_req, next) => {
      expect(next).type.toBe<Effect.Effect<Intercept.Action, never, LoggerTag>>()
      return Effect.provideService(next, LoggerTag, "local")
    })
    expect(mwDataFirst).type.toBe<Intercept.Route<never>>()

    // Dialog module: R propagation, outer Scope preservation, and E = never enforcement
    expect(Dialog.layer(() => Effect.map(LoggerTag, (s) => Dialog.accept(s)))).type.toBe<
      Layer.Layer<never, BrowserError.BrowserError, Page.Page | LoggerTag>
    >()
    expect(scopedInner.pipe(Dialog.withHandler(() => Effect.map(LoggerTag, () => Dialog.dismiss)))).type.toBe<
      Effect.Effect<string, BrowserError.BrowserError, Page.Page | Scope.Scope | LoggerTag>
    >()
    expect(scopedInner.pipe(Dialog.withAutoAccept("yes"))).type.toBe<
      Effect.Effect<string, BrowserError.BrowserError, Page.Page | Scope.Scope>
    >()
    expect(Dialog.layer).type.not.toBeCallableWith(() => Effect.fail("unhandled"))
  })

  it("types Keyboard/Mouse combinators (Mouse.drag R split), Layer transformers, BrowserError narrowing, and send overloads", () => {
    expect(Page.title.pipe(Keyboard.withHeld("Shift"))).type.toBe<
      Effect.Effect<string, BrowserError.BrowserError, Page.Page>
    >()
    expect(Keyboard.shortcut("Control", "KeyA")).type.toBe<
      Effect.Effect<void, BrowserError.BrowserError, Page.Page>
    >()
    expect(Keyboard.shortcut).type.not.toBeCallableWith()

    expect(Mouse.move(10, 20).pipe(Mouse.withButtonDown({ button: "left" }))).type.toBe<
      Effect.Effect<void, BrowserError.BrowserError, Page.Page>
    >()
    // Mouse.drag requires only Page for Points, and Page | Frame when either endpoint is a Locator
    expect(Mouse.drag({ x: 0, y: 0 }, { x: 100, y: 100 })).type.toBe<
      Effect.Effect<void, BrowserError.BrowserError, Page.Page>
    >()
    expect(Mouse.drag(Locator.css("#src"), { x: 100, y: 100 })).type.toBe<
      Effect.Effect<void, BrowserError.BrowserError, Page.Page | Frame.Frame>
    >()
    expect(Mouse.drag(Locator.css("#src"), Locator.css("#dst"))).type.toBe<
      Effect.Effect<void, BrowserError.BrowserError, Page.Page | Frame.Frame>
    >()

    // Browser & BrowserPool Layer transformers
    const configuredBrowserLayer = Chromium.layerLaunch().pipe(
      Browser.withDefaultContext({ viewport: { width: 1280, height: 800 } }),
      Browser.withContextSetup(BrowserContext.grantPermissions(["geolocation"])),
      Browser.withPageSetup(Dialog.layerAutoDismiss)
    )
    expect(configuredBrowserLayer).type.toBe<
      Layer.Layer<
        Browser.Browser,
        BrowserError.BrowserError,
        ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem
      >
    >()

    const configuredPoolLayer = Chromium.layerPool().pipe(
      BrowserPool.withDefaultContext({ locale: "en-US" }),
      BrowserPool.withContextSetup(Intercept.layerContext(Intercept.block({ resourceType: "image" }))),
      BrowserPool.withPageSetup(Page.layerConsoleLogger)
    )
    expect(configuredPoolLayer).type.toBe<
      Layer.Layer<
        BrowserPool.BrowserPool,
        never,
        ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem
      >
    >()

    // withContextSetup / withPageSetup exclude ROut provided by the underlying layer from RSetup
    const browserWithAuth = Layer.merge(Chromium.layerLaunch(), Layer.succeed(AuthTag, "tok")).pipe(
      Browser.withContextSetup(
        Effect.gen(function*() {
          const token = yield* AuthTag
          yield* BrowserContext.setCookies([{ name: "auth", value: token, url: "https://example.com" }])
        })
      ),
      Browser.withPageSetup(
        Effect.gen(function*() {
          const token = yield* AuthTag
          yield* Page.setExtraHeaders({ authorization: token })
        })
      )
    )
    expect(browserWithAuth).type.toBe<
      Layer.Layer<
        Browser.Browser | AuthTag,
        BrowserError.BrowserError,
        ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem
      >
    >()

    const poolWithAuth = Layer.merge(Chromium.layerPool(), Layer.succeed(AuthTag, "tok")).pipe(
      BrowserPool.withContextSetup(
        Effect.gen(function*() {
          const token = yield* AuthTag
          yield* BrowserContext.setCookies([{ name: "auth", value: token, url: "https://example.com" }])
        })
      ),
      BrowserPool.withPageSetup(
        Effect.gen(function*() {
          const token = yield* AuthTag
          yield* Page.setExtraHeaders({ authorization: token })
        })
      )
    )
    expect(poolWithAuth).type.toBe<
      Layer.Layer<
        BrowserPool.BrowserPool | AuthTag,
        never,
        ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem
      >
    >()

    // Chromium.send & Firefox.send overloaded command param inference and rejection
    expect(Chromium.send(CdpPage.bringToFront)).type.toBe<
      Effect.Effect<void, BrowserError.BrowserError, Frame.Frame>
    >()
    expect(Chromium.send(CdpPage.navigate, { url: "https://example.com" })).type.toBe<
      Effect.Effect<CdpPage.NavigateResult, BrowserError.BrowserError, Frame.Frame>
    >()
    expect(Chromium.send).type.not.toBeCallableWith(CdpPage.navigate)

    expect(Firefox.send(BidiSession.status)).type.toBe<
      Effect.Effect<BidiSession.StatusResult, BrowserError.BrowserError, Frame.Frame>
    >()

    // BrowserError.isReason dual narrowing & Effect.catchReason
    if (BrowserError.isReason(unknownValue, "TimeoutError")) {
      expect(unknownValue.reason).type.toBe<BrowserError.TimeoutError>()
    }
    if (BrowserError.isReason("StrictModeError")(unknownValue)) {
      expect(unknownValue.reason).type.toBe<BrowserError.StrictModeError>()
    }

    const handled = browserEffect.pipe(
      Effect.catchReason("BrowserError", "ProtocolError", (err) => {
        expect(err.code).type.toBe<string | number | undefined>()
        return Effect.void
      }),
      Effect.catchReason("BrowserError", "UnsupportedError", (err) => {
        expect(err.feature).type.toBe<string>()
        return Effect.void
      })
    )
    expect(handled).type.toBe<Effect.Effect<void, BrowserError.BrowserError>>()
  })

  it("types dual BrowserClock.withClock, Scope preservation, pool composition, and input rejections", () => {
    const dt = DateTime.makeUnsafe("2026-01-01T00:00:00Z")
    const body: Effect.Effect<number, "custom-err", LoggerTag> = Effect.succeed(1)
    expect(BrowserClock.withClock(body)).type.toBe<
      Effect.Effect<number, "custom-err" | BrowserError.BrowserError, Page.Page | LoggerTag>
    >()
    expect(BrowserClock.withClock(body, { time: dt, mode: "paused" })).type.toBe<
      Effect.Effect<number, "custom-err" | BrowserError.BrowserError, Page.Page | LoggerTag>
    >()
    expect(body.pipe(BrowserClock.withClock())).type.toBe<
      Effect.Effect<number, "custom-err" | BrowserError.BrowserError, Page.Page | LoggerTag>
    >()
    expect(body.pipe(BrowserClock.withClock({ time: new Date(), mode: "fixed" }))).type.toBe<
      Effect.Effect<number, "custom-err" | BrowserError.BrowserError, Page.Page | LoggerTag>
    >()

    // Preserves outer Scope.Scope on inner effect
    const outerScoped: Effect.Effect<void, never, Scope.Scope | LoggerTag> = Effect.void
    expect(outerScoped.pipe(BrowserClock.withClock())).type.toBe<
      Effect.Effect<void, BrowserError.BrowserError, Scope.Scope | Page.Page | LoggerTag>
    >()

    // Composes with BrowserPool.withPageSetup
    expect(BrowserPool.layerFromBrowser().pipe(BrowserPool.withPageSetup(BrowserClock.layer()))).type.toBe<
      Layer.Layer<BrowserPool.BrowserPool, never, Browser.Browser>
    >()

    // BrowserClock.TimeInput reuses DateTime.DateTime.Input
    expect<BrowserClock.TimeInput>().type.toBe<DateTime.DateTime.Input>()
    expect(BrowserClock.setTime({ year: 2026, month: 1, day: 15 })).type.toBe<
      Effect.Effect<void, BrowserError.BrowserError, Page.Page>
    >()
    expect(BrowserClock.setTime({ epochMilliseconds: 1_700_000_000_000 })).type.toBe<
      Effect.Effect<void, BrowserError.BrowserError, Page.Page>
    >()

    // Rejections
    expect(BrowserClock.install).type.not.toBeCallableWith({ mode: "invalid" })
    expect(BrowserClock.withClock).type.not.toBeCallableWith(body, { mode: "invalid" })
    expect(BrowserClock.setTime).type.not.toBeCallableWith(true)
    expect(BrowserClock.setTime).type.not.toBeCallableWith({ bad: true })
    expect(BrowserClock.adjust).type.not.toBeCallableWith({ bad: true })
    expect(BrowserClock.fastForward).type.not.toBeCallableWith({ bad: true })
  })

  it("types Downloads, FileChoosers, FileInput/FilePayload, and pure vs FileSystem-requiring operations", () => {
    // FileInput accepts string, ReadonlyArray<string>, FilePayload, ReadonlyArray<FilePayload>, [], and rejects mixed arrays
    const payload: Locator.FilePayload = {
      name: "report.csv",
      mimeType: "text/csv",
      buffer: new Uint8Array([1, 2, 3])
    }
    const input = Locator.css("input[type='file']")
    expect(Locator.setInputFiles(input, "/tmp/a.txt")).type.toBe<
      Effect.Effect<void, BrowserError.BrowserError, Frame.Frame>
    >()
    expect(Locator.setInputFiles(input, ["/tmp/a.txt", "/tmp/b.txt"])).type.toBe<
      Effect.Effect<void, BrowserError.BrowserError, Frame.Frame>
    >()
    expect(Locator.setInputFiles(input, payload)).type.toBe<
      Effect.Effect<void, BrowserError.BrowserError, Frame.Frame>
    >()
    expect(Locator.setInputFiles(input, [payload])).type.toBe<
      Effect.Effect<void, BrowserError.BrowserError, Frame.Frame>
    >()
    expect(Locator.setInputFiles(input, [])).type.toBe<
      Effect.Effect<void, BrowserError.BrowserError, Frame.Frame>
    >()
    expect(input.pipe(Locator.setInputFiles(payload))).type.toBe<
      Effect.Effect<void, BrowserError.BrowserError, Frame.Frame>
    >()
    expect(Locator.setInputFiles).type.not.toBeCallableWith(input, ["/tmp/a.txt", payload])

    // Page.expectEvent for download and fileChooser
    const trigger: Effect.Effect<void, "trigger-err", Frame.Frame | LoggerTag> = Effect.void
    expect(trigger.pipe(Page.expectEvent("download"))).type.toBe<
      Effect.Effect<Download.Download, "trigger-err" | BrowserError.BrowserError, Page.Page | Frame.Frame | LoggerTag>
    >()
    expect(Page.expectEvent(trigger, "download")).type.toBe<
      Effect.Effect<Download.Download, "trigger-err" | BrowserError.BrowserError, Page.Page | Frame.Frame | LoggerTag>
    >()
    expect(trigger.pipe(Page.expectEvent("fileChooser"))).type.toBe<
      Effect.Effect<
        FileChooser.FileChooser,
        "trigger-err" | BrowserError.BrowserError,
        Page.Page | Frame.Frame | LoggerTag
      >
    >()
    expect(Page.expectEvent(trigger, "fileChooser")).type.toBe<
      Effect.Effect<
        FileChooser.FileChooser,
        "trigger-err" | BrowserError.BrowserError,
        Page.Page | Frame.Frame | LoggerTag
      >
    >()

    // Download.withDownload dual inference + E and R propagation
    const dlHandler = (dl: Download.Download): Effect.Effect<string, "handler-err", AuthTag> =>
      Effect.as(AuthTag, dl.suggestedFilename)
    expect(Download.withDownload(trigger, dlHandler)).type.toBe<
      Effect.Effect<
        string,
        "trigger-err" | "handler-err" | BrowserError.BrowserError,
        Page.Page | Frame.Frame | LoggerTag | AuthTag
      >
    >()
    expect(trigger.pipe(Download.withDownload(dlHandler, { timeout: "5 seconds" }))).type.toBe<
      Effect.Effect<
        string,
        "trigger-err" | "handler-err" | BrowserError.BrowserError,
        Page.Page | Frame.Frame | LoggerTag | AuthTag
      >
    >()

    // FileChooser.withFileChooser dual inference: FileInput shorthand -> void vs handler -> B
    expect(FileChooser.withFileChooser(trigger, payload)).type.toBe<
      Effect.Effect<void, "trigger-err" | BrowserError.BrowserError, Page.Page | Frame.Frame | LoggerTag>
    >()
    expect(trigger.pipe(FileChooser.withFileChooser(["/tmp/a.txt"], { timeout: "2 seconds" }))).type.toBe<
      Effect.Effect<void, "trigger-err" | BrowserError.BrowserError, Page.Page | Frame.Frame | LoggerTag>
    >()
    const fcHandler = (fc: FileChooser.FileChooser): Effect.Effect<boolean, "fc-err", AuthTag> =>
      Effect.as(AuthTag, fc.isMultiple)
    expect(FileChooser.withFileChooser(trigger, fcHandler)).type.toBe<
      Effect.Effect<
        boolean,
        "trigger-err" | "fc-err" | BrowserError.BrowserError,
        Page.Page | Frame.Frame | LoggerTag | AuthTag
      >
    >()
    expect(trigger.pipe(FileChooser.withFileChooser(fcHandler))).type.toBe<
      Effect.Effect<
        boolean,
        "trigger-err" | "fc-err" | BrowserError.BrowserError,
        Page.Page | Frame.Frame | LoggerTag | AuthTag
      >
    >()
    expect(FileChooser.withFileChooser).type.not.toBeCallableWith(trigger, ["/tmp/a.txt", payload])

    // Pure ops (R = never) vs disk-I/O ops (R = FileSystem.FileSystem)
    expect(Download.path(downloadHandle)).type.toBe<Effect.Effect<string, BrowserError.BrowserError>>()
    expect(FileChooser.setFiles(fileChooserHandle, payload)).type.toBe<Effect.Effect<void, BrowserError.BrowserError>>()
    expect(fileChooserHandle.pipe(FileChooser.setFiles(["/tmp/a.txt"]))).type.toBe<
      Effect.Effect<void, BrowserError.BrowserError>
    >()
    expect(FileChooser.setFiles).type.not.toBeCallableWith(fileChooserHandle, ["/tmp/a.txt", payload])

    expect(Download.bytes(downloadHandle)).type.toBe<
      Effect.Effect<Uint8Array, BrowserError.BrowserError, FileSystem.FileSystem>
    >()
    expect(Download.saveAs(downloadHandle, "/tmp/out.csv")).type.toBe<
      Effect.Effect<void, BrowserError.BrowserError, FileSystem.FileSystem>
    >()
    expect(downloadHandle.pipe(Download.saveAs("/tmp/out.csv"))).type.toBe<
      Effect.Effect<void, BrowserError.BrowserError, FileSystem.FileSystem>
    >()

    // BrowserError.isReason("DownloadError") narrowing
    if (BrowserError.isReason(unknownValue, "DownloadError")) {
      expect(unknownValue.reason).type.toBe<BrowserError.DownloadError>()
    }
    if (BrowserError.isReason("DownloadError")(unknownValue)) {
      expect(unknownValue.reason).type.toBe<BrowserError.DownloadError>()
    }
  })

  it("types TinyBrowser, Firefox, and Chromium symmetry and API contract refinements", () => {
    expect(TinyBrowser.layerLaunch({ env: { SECRET: Redacted.make("value") } })).type.toBe<
      Layer.Layer<
        Browser.Browser,
        BrowserError.BrowserError,
        ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Socket.WebSocketConstructor
      >
    >()
    expect(TinyBrowser.layerConnect("http://127.0.0.1:41234", { headers: [["x-key", Redacted.make("k")]] })).type.toBe<
      Layer.Layer<Browser.Browser, BrowserError.BrowserError, Socket.WebSocketConstructor>
    >()
    expect(TinyBrowser.layerWebSocket("ws://127.0.0.1:41234/session")).type.toBe<
      Layer.Layer<Browser.Browser, BrowserError.BrowserError, Socket.WebSocketConstructor>
    >()
    expect(TinyBrowser.layerPool({ max: 2 })).type.toBe<
      Layer.Layer<
        BrowserPool.BrowserPool,
        never,
        ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Socket.WebSocketConstructor
      >
    >()
    expect(TinyBrowser.bidi).type.toBe<typeof Firefox.bidi>()
    expect(TinyBrowser.bidiContext).type.toBe<typeof Firefox.bidiContext>()
    expect(TinyBrowser.send).type.toBe<typeof Firefox.send>()

    const ffConnectOpts: Firefox.ConnectOptions = { headers: [["authorization", Redacted.make("Bearer t")]] }
    expect(Firefox.layerConnect(Effect.succeed("http://127.0.0.1:9222"), ffConnectOpts)).type.toBe<
      Layer.Layer<Browser.Browser, BrowserError.BrowserError, Socket.WebSocketConstructor>
    >()
    const chrConnectOpts: Chromium.ConnectOptions = {
      headers: [["authorization", Redacted.make("Bearer t")]],
      protocols: ["cdp"]
    }
    expect(Chromium.connect(Effect.succeed("http://127.0.0.1:9222"), chrConnectOpts)).type.toBe<
      Effect.Effect<
        Browser.Browser,
        BrowserError.BrowserError,
        Scope.Scope | HttpClient.HttpClient | Socket.WebSocketConstructor
      >
    >()
    expect(Chromium.launch({ env: { SECRET: Redacted.make("s") } })).type.toBe<
      Effect.Effect<
        Browser.Browser,
        BrowserError.BrowserError,
        Scope.Scope | ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem
      >
    >()
    expect(Firefox.launch({ env: { SECRET: Redacted.make("s") } })).type.toBe<
      Effect.Effect<
        Browser.Browser,
        BrowserError.BrowserError,
        Scope.Scope | ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Socket.WebSocketConstructor
      >
    >()

    // Page.Tabs lifecycle helpers & guards
    expect(Page.makeTabs).type.toBe<Effect.Effect<Page.Tabs, never, BrowserContext.BrowserContext | Scope.Scope>>()
    expect(Page.layerTabs).type.toBe<Layer.Layer<Page.Tabs, never, BrowserContext.BrowserContext>>()
    expect(Page.invalidateTab("main")).type.toBe<Effect.Effect<void, never, Page.Tabs>>()

    const unknownVal: unknown = null
    if (Page.isTabs(unknownVal)) {
      expect(unknownVal).type.toBe<Page.Tabs>()
    }
    if (Browser.isSessions(unknownVal)) {
      expect(unknownVal).type.toBe<Browser.Sessions<any>>()
    }

    // Locator.selectOption accepts arrays of objects/strings and rejects empty {}
    const select = Locator.css("select")
    expect(Locator.selectOption(select, [{ label: "One" }, { index: 1 }, "two"])).type.toBe<
      Effect.Effect<ReadonlyArray<string>, BrowserError.BrowserError, Frame.Frame>
    >()
    expect(Locator.selectOption).type.not.toBeCallableWith(select, {})
    expect(Locator.selectOption).type.not.toBeCallableWith(select, [{}])

    // Locator.evaluate preserves Element inference when DOM lib is present
    expect(
      Locator.evaluate(select, (el) => {
        expect(el).type.toBe<Element>()
        return el.tagName
      })
    ).type.toBe<Effect.Effect<string, BrowserError.BrowserError, Frame.Frame>>()

    // waitForFunction narrows out falsy primitives
    expect(Page.waitForFunction(() => Math.random() > 0.5)).type.toBe<
      Effect.Effect<true, BrowserError.BrowserError, Page.Page>
    >()
    expect(Frame.waitForFunction((): "" | "ready" | false | 0 | 0n | null | undefined => "ready")).type.toBe<
      Effect.Effect<"ready", BrowserError.BrowserError, Frame.Frame>
    >()
    expect(Page.waitForFunction((): string | false => "ok")).type.toBe<
      Effect.Effect<string, BrowserError.BrowserError, Page.Page>
    >()
    expect(Page.waitForFunction((): unknown => 1)).type.toBe<
      Effect.Effect<{}, BrowserError.BrowserError, Page.Page>
    >()

    // ignoreHttpsErrors casing
    const ctxOpts: BrowserContext.ContextOptions = { ignoreHttpsErrors: true }
    void ctxOpts
    expect(BrowserContext.layer).type.not.toBeCallableWith({ ignoreHTTPSErrors: true })

    // Page.expectEvent supports { timeout }, optional options variable, and refinements
    const maybeTimeoutOpts: { readonly timeout?: "1 second" | undefined } | undefined = undefined
    expect(Effect.void.pipe(Page.expectEvent("console", { timeout: "2 seconds" }))).type.toBe<
      Effect.Effect<Page.ConsoleMessage, BrowserError.BrowserError, Page.Page>
    >()
    expect(Effect.void.pipe(Page.expectEvent("console", maybeTimeoutOpts))).type.toBe<
      Effect.Effect<Page.ConsoleMessage, BrowserError.BrowserError, Page.Page>
    >()
    expect(Page.expectEvent(Effect.void, "console", maybeTimeoutOpts)).type.toBe<
      Effect.Effect<Page.ConsoleMessage, BrowserError.BrowserError, Page.Page>
    >()
    expect(Page.expectEvent(Effect.void, "console", undefined, { timeout: "2 seconds" })).type.toBe<
      Effect.Effect<Page.ConsoleMessage, BrowserError.BrowserError, Page.Page>
    >()
    expect(
      Page.expectEvent(
        Effect.void,
        "console",
        (m): m is Page.ConsoleMessage & { readonly type: "error" } => m.type === "error",
        { timeout: "2 seconds" }
      )
    ).type.toBe<
      Effect.Effect<Page.ConsoleMessage & { readonly type: "error" }, BrowserError.BrowserError, Page.Page>
    >()

    // Reordered Function.dual combinators preserve 1-arg data-first invocation alongside data-last
    expect(BrowserContext.withNew(BrowserContext.id)).type.toBe<
      Effect.Effect<BrowserContext.ContextId | undefined, BrowserError.BrowserError, Browser.Browser>
    >()
    expect(Page.withIsolated(Page.id)).type.toBe<
      Effect.Effect<Frame.FrameId, BrowserError.BrowserError, Browser.Browser>
    >()
    expect(BrowserPool.withContext(BrowserContext.id)).type.toBe<
      Effect.Effect<BrowserContext.ContextId | undefined, BrowserError.BrowserError, BrowserPool.BrowserPool>
    >()
    expect(BrowserPool.withPage(Page.id)).type.toBe<
      Effect.Effect<Frame.FrameId, BrowserError.BrowserError, BrowserPool.BrowserPool>
    >()
  })
})
