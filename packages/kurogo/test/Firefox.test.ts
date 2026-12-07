import { assert, describe, it } from "@effect/vitest"
import {
  type Cause,
  ConfigProvider,
  Deferred,
  Effect,
  Exit,
  Fiber,
  FileSystem,
  Layer,
  Option,
  Queue,
  Redacted,
  Schema,
  Scope,
  Stream
} from "effect"
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner"
import * as TestClock from "effect/testing/TestClock"
import {
  Browser,
  BrowserClock,
  BrowserContext,
  BrowserPool,
  Chromium,
  Dialog,
  Download,
  Firefox,
  Frame,
  Intercept,
  Keyboard,
  Locator,
  Mouse,
  Page
} from "kurogo"
import { BidiClient, BidiError, BidiTransport } from "kurogo/bidi"
import * as BrowsingContext from "kurogo/bidi-protocol/BrowsingContext"
import * as Session from "kurogo/bidi-protocol/Session"
import {
  expectBrowserReason,
  type HeldBidiReply,
  makeBidiHandshakeWebSocketLayer,
  makeControllableBidiBrowser,
  makeErrorWebSocketLayer,
  makeMockBidiBrowser,
  makeMockBrowser,
  makeMockChildProcessHandle,
  makeMockExecutableFs,
  makeMockWebSocketLayer
} from "./fixtures.ts"

const makeNetworkReq = (id: string, url = `https://example.com/${id}`) => ({
  request: id,
  url,
  method: "GET",
  headers: [],
  cookies: [],
  headersSize: 0,
  bodySize: 0,
  destination: "",
  initiatorType: "fetch",
  timings: {
    timeOrigin: 0,
    requestTime: 0,
    redirectStart: 0,
    redirectEnd: 0,
    fetchStart: 0,
    dnsStart: 0,
    dnsEnd: 0,
    connectStart: 0,
    connectEnd: 0,
    tlsStart: 0,
    requestStart: 0,
    responseStart: 0,
    responseEnd: 0
  }
})

describe("Firefox / BiDi backend", () => {
  it.effect("resolves executablePath, ConfigProvider env vars, channel precedence, and fails with LaunchError", () =>
    Effect.gen(function*() {
      const existing = new Set(["/opt/firefox/firefox", "/env/firefox", "/usr/bin/firefox-esr"])
      const fs = makeMockExecutableFs((path) => existing.has(path))

      const explicit = yield* Firefox.resolveExecutable({ executablePath: "/opt/firefox/firefox" }).pipe(
        Effect.provideService(FileSystem.FileSystem, fs)
      )
      assert.strictEqual(explicit, "/opt/firefox/firefox")

      const fromEnv = yield* Firefox.resolveExecutable().pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(
          ConfigProvider.ConfigProvider,
          ConfigProvider.fromEnv({ env: { FIREFOX_PATH: "/env/firefox" } })
        )
      )
      assert.strictEqual(fromEnv, "/env/firefox")

      // Explicit channel must take precedence over FIREFOX_PATH
      const byChannel = yield* Firefox.resolveExecutable({ channel: "firefox-esr" }).pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(
          ConfigProvider.ConfigProvider,
          ConfigProvider.fromEnv({ env: { FIREFOX_PATH: "/env/firefox" } })
        )
      )
      assert.strictEqual(byChannel, "/usr/bin/firefox-esr")

      const err = yield* Firefox.resolveExecutable({ executablePath: "/missing/firefox" }).pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        expectBrowserReason("LaunchError")
      )
      assert.strictEqual(err.executablePath, "/missing/firefox")
    }))

  it.effect("launches Firefox with --remote-debugging-port=0, writes user.js prefs, and connects over WebSocket", () =>
    Effect.gen(function*() {
      let spawnedCommand = ""
      let spawnedArgs: ReadonlyArray<string> = []
      let writtenPrefs = ""
      let connectedUrl = ""

      const encoder = new TextEncoder()
      const stderrStream = Stream.make(
        encoder.encode("WebDriver BiDi listening on ws://127.0.0.1:41234\n")
      )

      const mockHandle = makeMockChildProcessHandle({ pid: 9001, stderr: stderrStream })

      const spawner = ChildProcessSpawner.make((command) => {
        if (command._tag === "StandardCommand") {
          spawnedCommand = command.command
          spawnedArgs = command.args as ReadonlyArray<string>
        }
        return Effect.succeed(mockHandle)
      })

      const fs = makeMockExecutableFs((path) => path === "/usr/bin/firefox", {
        makeTempDirectoryScoped: () => Effect.succeed("/tmp/kurogo-firefox-test-profile"),
        writeFileString: (_path, content) =>
          Effect.sync(() => {
            writtenPrefs = content
          })
      })

      const wsLayer = makeBidiHandshakeWebSocketLayer({
        sessionId: "ff-1",
        userAgent: "Firefox/161.0",
        onConnect: (url) => {
          connectedUrl = url
        }
      })

      const ver = yield* Browser.version.pipe(
        Effect.provide(
          Firefox.layerLaunch({
            executablePath: "/usr/bin/firefox",
            prefs: { "intl.accept_languages": "en-US" },
            args: ["--safe-mode"]
          }).pipe(
            Layer.provide(Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner)),
            Layer.provide(Layer.succeed(FileSystem.FileSystem, fs)),
            Layer.provide(wsLayer)
          )
        )
      )

      assert.strictEqual(spawnedCommand, "/usr/bin/firefox")
      assert.include(spawnedArgs, "--headless")
      assert.include(spawnedArgs, "--remote-debugging-port=0")
      assert.include(spawnedArgs, "/tmp/kurogo-firefox-test-profile")
      assert.include(spawnedArgs, "--safe-mode")
      assert.include(writtenPrefs, "\"remote.active-protocols\", 1")
      assert.include(writtenPrefs, "\"intl.accept_languages\", \"en-US\"")
      assert.strictEqual(connectedUrl, "ws://127.0.0.1:41234/session")
      assert.strictEqual(ver.product, "firefox/161.0")
    }))

  it.effect("drives navigation, evaluation, screenshots, PDF, cookies, permissions, dialogs, and interception", () =>
    Effect.gen(function*() {
      const dialogHandled = yield* Deferred.make<Record<string, unknown>>()
      const fulfilled = yield* Deferred.make<Record<string, unknown>>()

      const mock = yield* makeMockBidiBrowser((cmd, pushEvent) => {
        if (cmd.method === "browsingContext.navigate" && cmd.params.url === "https://ok.test") {
          pushEvent("network.responseCompleted", {
            context: cmd.params.context,
            isBlocked: false,
            navigation: "nav-1",
            redirectCount: 0,
            timestamp: 100,
            request: {
              ...makeNetworkReq("req-doc", "https://ok.test"),
              destination: "document",
              initiatorType: null
            },
            response: {
              url: "https://ok.test",
              protocol: "http/1.1",
              status: 200,
              statusText: "OK",
              fromCache: false,
              headers: [{ name: "content-type", value: { type: "string", value: "text/html" } }],
              mimeType: "text/html",
              bytesReceived: 10,
              headersSize: 10,
              bodySize: 10,
              content: { size: 10 }
            }
          })
          return { result: { navigation: "nav-1", url: "https://ok.test" } }
        }
        if (cmd.method === "browsingContext.navigate" && cmd.params.url === "https://bad.test") {
          return { error: "unknown error", message: "NS_ERROR_UNKNOWN_HOST" }
        }
        if (cmd.method === "browsingContext.traverseHistory") {
          return { error: "no such history entry", message: "At history boundary" }
        }
        if (cmd.method === "script.callFunction") {
          const fnDecl = String(cmd.params.functionDeclaration ?? "")
          if (fnDecl.includes("throw new Error")) {
            return {
              result: {
                type: "exception",
                realm: "r1",
                exceptionDetails: {
                  text: "boom",
                  lineNumber: 1,
                  columnNumber: 2,
                  exception: { type: "string", value: "Error: boom" },
                  stackTrace: { callFrames: [{ functionName: "test", url: "test.js", lineNumber: 0, columnNumber: 0 }] }
                }
              }
            }
          }
          return {
            result: {
              type: "success",
              realm: "r1",
              result: {
                type: "object",
                value: [
                  ["title", { type: "string", value: "Hello" }],
                  ["count", { type: "number", value: 42 }]
                ]
              }
            }
          }
        }
        if (cmd.method === "browsingContext.handleUserPrompt") {
          Deferred.doneUnsafe(dialogHandled, Effect.succeed(cmd.params))
          return { result: {} }
        }
        if (cmd.method === "network.provideResponse") {
          Deferred.doneUnsafe(fulfilled, Effect.succeed(cmd.params))
          return { result: {} }
        }
        if (cmd.method === "storage.getCookies") {
          return {
            result: {
              cookies: [{
                name: "sid",
                value: { type: "string", value: "abc" },
                domain: "ok.test",
                path: "/",
                size: 6,
                httpOnly: true,
                secure: true,
                sameSite: "lax"
              }],
              partitionKey: {}
            }
          }
        }
        return undefined
      })

      yield* Effect.gen(function*() {
        const bidiClient = yield* Firefox.bidi
        assert.isTrue(BidiClient.isBidiClient(bidiClient))

        // Calling Chromium.cdp on a Firefox browser fails with UnsupportedError
        const cdpErr = yield* Chromium.cdp.pipe(expectBrowserReason("UnsupportedError"))
        assert.strictEqual(cdpErr.feature, "cdp")

        yield* Effect.gen(function*() {
          const pageId = yield* Page.id
          assert.strictEqual(yield* Firefox.bidiContext, pageId)

          const openPages = yield* BrowserContext.pages
          assert.strictEqual(openPages.length, 1)
          assert.strictEqual(openPages[0]?.id, pageId)

          // goto + NavigationResponse
          const navRes = yield* Page.goto("https://ok.test")
          assert.isTrue(Option.isSome(navRes))
          if (Option.isSome(navRes)) {
            assert.strictEqual(navRes.value.status, 200)
          }

          // goto network failure -> NavigationError
          const navErr = yield* Page.goto("https://bad.test").pipe(expectBrowserReason("NavigationError"))
          assert.include(navErr.errorText, "NS_ERROR_UNKNOWN_HOST")

          // goBack at history boundary -> Option.none()
          assert.isTrue(Option.isNone(yield* Page.goBack()))

          // Unified Schema-aware Page.evaluate + EvaluationError
          const decoded = yield* Page.evaluate(
            Schema.Struct({ title: Schema.String, count: Schema.Number }),
            () => ({ title: "Hello", count: 42 })
          )
          assert.deepStrictEqual(decoded, { title: "Hello", count: 42 })

          const evalErr = yield* Page.evaluate(() => {
            throw new Error("boom")
          }).pipe(expectBrowserReason("EvaluationError"))
          assert.strictEqual(evalErr.text, "boom")

          // screenshot quality scaling (80 -> 0.8) & PDF inches -> cm conversion
          const shot = yield* Page.screenshot({ format: "jpeg", quality: 80, fullPage: true })
          assert.strictEqual(new TextDecoder().decode(shot), "fake-png")
          const shotCmd = mock.sent.find((c) => c.method === "browsingContext.captureScreenshot")
          assert.deepStrictEqual(shotCmd?.params.format, { type: "image/jpeg", quality: 0.8 })
          assert.strictEqual(shotCmd?.params.origin, "document")

          const pdf = yield* Page.pdf({ paperWidth: 10, marginTop: 1, pageRanges: "1-2, 4" })
          assert.strictEqual(new TextDecoder().decode(pdf), "%PDF-1.4")
          const pdfCmd = mock.sent.find((c) => c.method === "browsingContext.print")
          assert.deepStrictEqual(pdfCmd?.params.page, { width: 25.4 })
          assert.deepStrictEqual(pdfCmd?.params.margin, { top: 2.54 })
          assert.deepStrictEqual(pdfCmd?.params.pageRanges, ["1-2", "4"])

          // Cookies & Permissions
          yield* BrowserContext.setCookies([{ name: "sid", value: Redacted.make("abc"), url: "https://ok.test/app" }])
          const gotCookies = yield* BrowserContext.cookies(["https://ok.test/app"])
          assert.strictEqual(gotCookies.length, 1)
          assert.strictEqual(gotCookies[0].sameSite, "Lax")

          yield* BrowserContext.grantPermissions(["notifications"], { origin: "https://ok.test" })
          const permNoOrigin = yield* BrowserContext.grantPermissions(["notifications"]).pipe(
            expectBrowserReason("UnsupportedError")
          )
          assert.include(permNoOrigin.feature, "origin")
          yield* BrowserContext.clearPermissions

          // Dialogs via Dialog.layer
          yield* Effect.gen(function*() {
            mock.pushEvent("browsingContext.userPromptOpened", {
              context: pageId,
              handler: "ignore",
              message: "Password?",
              type: "prompt",
              defaultValue: ""
            })
            const handled = yield* Deferred.await(dialogHandled)
            assert.deepStrictEqual(handled, { context: pageId, accept: true, userText: "secret-answer" })
          }).pipe(
            Effect.provide(Dialog.layer(() => Dialog.accept(Redacted.make("secret-answer"))))
          )

          // Interception via Intercept.layer + automatic network.removeIntercept on scope close
          yield* Effect.gen(function*() {
            mock.pushEvent("network.beforeRequestSent", {
              context: pageId,
              isBlocked: true,
              navigation: null,
              redirectCount: 0,
              timestamp: 200,
              request: makeNetworkReq("req-api-1", "https://ok.test/api/users")
            })
            const provideParams = yield* Deferred.await(fulfilled)
            assert.strictEqual(provideParams.request, "req-api-1")
            assert.strictEqual(provideParams.statusCode, 201)
          }).pipe(
            Effect.provide(
              Intercept.layer(Intercept.route("**/api/*", () => Intercept.fulfill({ status: 201, body: "mocked" })))
            )
          )
          assert.isDefined(mock.sent.find((c) => c.method === "network.removeIntercept"))

          // Console events via Page.expectEvent (eager subscribe before trigger)
          const msg = yield* Effect.sync(() => {
            mock.pushEvent("log.entryAdded", {
              type: "console",
              level: "info",
              method: "log",
              source: { realm: "r1", context: pageId },
              text: "hi bidi",
              timestamp: 300,
              args: [{ type: "string", value: "hi bidi" }]
            })
          }).pipe(Page.expectEvent("console", (entry) => entry.text.includes("bidi")))
          assert.strictEqual(msg.text, "hi bidi")
        }).pipe(
          Page.withNew,
          BrowserContext.withNew({
            ignoreHttpsErrors: true,
            proxy: { server: "http://proxy.local:8080", bypass: ["localhost"] },
            viewport: { width: 1024, height: 768 },
            userAgent: "CustomAgent/1.0"
          })
        )
      }).pipe(Effect.provide(mock.layer))
    }))

  it.effect("supports purely ambient Firefox.bidi, Firefox.bidiContext, and Firefox.send (R = Frame)", () =>
    Effect.gen(function*() {
      const mock = yield* makeMockBidiBrowser((cmd) => {
        if (cmd.method === "browsingContext.activate" && cmd.params.context === "missing-ctx") {
          return { error: "no such frame", message: "No such browsing context" }
        }
        return undefined
      })

      // Use BrowserPool so only Page | Frame is provided (Browser is NOT in R)
      const poolLayer = BrowserPool.layerFromBrowser().pipe(Layer.provide(mock.layer))

      yield* Effect.gen(function*() {
        const ctxId = yield* Firefox.bidiContext
        assert.strictEqual(ctxId, yield* Frame.id)

        // Firefox.send with void-param command (no params required)
        const status = yield* Firefox.send(Session.status)
        assert.isTrue(status.ready)

        // Firefox.send with typed params command
        const tree = yield* Firefox.send(BrowsingContext.getTree, { root: ctxId })
        assert.strictEqual(tree.contexts[0]?.context, ctxId)

        // Firefox.send maps BiDi protocol errors into BrowserError.ProtocolError
        const protoErr = yield* Firefox.send(BrowsingContext.activate, { context: "missing-ctx" }).pipe(
          expectBrowserReason("ProtocolError")
        )
        assert.strictEqual(protoErr.code, "no such frame")
      }).pipe(
        BrowserPool.withPage(),
        Effect.provide(poolLayer)
      )

      // Handle capture & re-provision via Browser.withBrowser / Frame.withFrame
      yield* Effect.gen(function*() {
        const browserHandle = yield* Browser.Browser
        const client = yield* Firefox.bidi.pipe(Browser.withBrowser(browserHandle))
        assert.isTrue(BidiClient.isBidiClient(client))

        yield* Effect.gen(function*() {
          const frameHandle = yield* Frame.Frame
          const id = yield* Firefox.bidiContext.pipe(Frame.withFrame(frameHandle))
          assert.isTrue(id.startsWith("ctx-"))
        }).pipe(Page.withIsolated())
      }).pipe(Effect.provide(mock.layer))
    }))

  it.effect("resolves nested iframes in BiDi via Frame.within (contentWindow WindowProxy + getTree hydration)", () =>
    Effect.gen(function*() {
      const mock = yield* makeMockBidiBrowser((cmd) => {
        if (cmd.method === "browsingContext.getTree") {
          const root = String(cmd.params.root ?? "ctx-1")
          if (root === "iframe-outer") {
            return {
              result: {
                contexts: [{
                  children: [],
                  clientWindow: "win-1",
                  context: "iframe-outer",
                  originalOpener: null,
                  parent: "ctx-1",
                  url: "https://embed.test/outer",
                  userContext: "default"
                }]
              }
            }
          }
          if (root === "iframe-inner") {
            return {
              result: {
                contexts: [{
                  children: [],
                  clientWindow: "win-1",
                  context: "iframe-inner",
                  originalOpener: null,
                  parent: "iframe-outer",
                  url: "https://embed.test/inner",
                  userContext: "default"
                }]
              }
            }
          }
        }
        if (cmd.method === "script.callFunction") {
          const fnDecl = String(cmd.params.functionDeclaration ?? "")
          const target = cmd.params.target as { readonly context?: string } | undefined
          const args = cmd.params.arguments as ReadonlyArray<{ readonly value?: unknown }> | undefined
          const serializedArg = JSON.stringify(args ?? [])

          // Locator count probe
          if (fnDecl.includes("resolve(document, spec).length")) {
            return {
              result: {
                type: "success",
                realm: "r1",
                result: { type: "object", value: [["count", { type: "number", value: 1 }]] }
              }
            }
          }

          // Locator resolveElementHandle
          if (fnDecl.includes("els.length === 1 ? els[0] : null")) {
            if (serializedArg.includes("#not-a-frame")) {
              return {
                result: {
                  type: "success",
                  realm: "r1",
                  result: { type: "node", sharedId: "node-div", handle: "h-div" }
                }
              }
            }
            if (target?.context === "iframe-outer") {
              return {
                result: {
                  type: "success",
                  realm: "r1",
                  result: { type: "node", sharedId: "node-inner", handle: "h-inner" }
                }
              }
            }
            return {
              result: {
                type: "success",
                realm: "r1",
                result: { type: "node", sharedId: "node-outer", handle: "h-outer" }
              }
            }
          }

          // extractIframeWindow evaluation on resolved element handle
          if (fnDecl.includes("contentWindow")) {
            const thisRef = cmd.params.this as { readonly handle?: string } | undefined
            if (thisRef?.handle === "h-div") {
              return {
                result: {
                  type: "success",
                  realm: "r1",
                  result: {
                    type: "object",
                    value: [
                      ["__notFrame", { type: "boolean", value: true }],
                      ["tag", { type: "string", value: "div" }]
                    ]
                  }
                }
              }
            }
            if (thisRef?.handle === "h-inner") {
              return {
                result: {
                  type: "success",
                  realm: "r1",
                  result: { type: "window", value: { context: "iframe-inner" } }
                }
              }
            }
            return {
              result: {
                type: "success",
                realm: "r1",
                result: { type: "window", value: { context: "iframe-outer" } }
              }
            }
          }
        }
        return undefined
      })

      yield* Effect.gen(function*() {
        const mainId = yield* Page.id

        // Single-level Frame.within
        const outerInfo = yield* Effect.gen(function*() {
          const bidiCtx = yield* Firefox.bidiContext
          const url = yield* Frame.url
          const tabId = yield* Page.id
          return { bidiCtx, url, tabId }
        }).pipe(Frame.within(Locator.css("#outer-iframe")))

        assert.strictEqual(outerInfo.bidiCtx, "iframe-outer")
        assert.strictEqual(outerInfo.url, "https://embed.test/outer")
        assert.strictEqual(outerInfo.tabId, mainId)

        // Variadic outer-to-inner Frame.within + Frame.inParent + Frame.inMain
        const nested = yield* Effect.gen(function*() {
          const innerId = yield* Firefox.bidiContext
          const innerUrl = yield* Frame.url
          const parentId = yield* Frame.inParent(Firefox.bidiContext)
          const rootId = yield* Frame.inMain(Firefox.bidiContext)
          return { innerId, innerUrl, parentId, rootId }
        }).pipe(Frame.within(Locator.css("#outer-iframe"), Locator.css("#inner-iframe")))

        assert.strictEqual(nested.innerId, "iframe-inner")
        assert.strictEqual(nested.innerUrl, "https://embed.test/inner")
        assert.strictEqual(nested.parentId, "iframe-outer")
        assert.strictEqual(nested.rootId, mainId)

        // Non-iframe element fails fast with ActionabilityError including Locator.describe label
        const notFrameErr = yield* Frame.url.pipe(
          Frame.within(Locator.css("#not-a-frame").pipe(Locator.describe("widget box"))),
          expectBrowserReason("ActionabilityError")
        )
        assert.strictEqual(notFrameErr.action, "resolveChildFrame")
        assert.include(notFrameErr.description ?? "", "widget box")
        assert.include(notFrameErr.description ?? "", "<div>")
      }).pipe(Page.withIsolated(), Effect.provide(mock.layer))

      // Verify browsingContext.getTree hydration and script.disown cleanup occurred
      assert.isDefined(
        mock.sent.find((c) => c.method === "browsingContext.getTree" && c.params.root === "iframe-outer")
      )
      assert.isDefined(
        mock.sent.find((c) => c.method === "browsingContext.getTree" && c.params.root === "iframe-inner")
      )
      assert.isTrue(mock.sent.some((c) => c.method === "script.disown"))
    }))

  it.effect("handles BiDi Page.withPopup and Browser.withDefaultContext / withContextSetup / withPageSetup", () =>
    Effect.gen(function*() {
      const setupOrder: Array<string> = []
      const mock = yield* makeMockBidiBrowser((cmd) => {
        if (cmd.method === "browsingContext.getTree" && cmd.params.root === "popup-ctx-1") {
          return {
            result: {
              contexts: [{
                children: [],
                clientWindow: "win-1",
                context: "popup-ctx-1",
                originalOpener: "ctx-1",
                url: "https://popup.test/auth",
                userContext: "uc-1"
              }]
            }
          }
        }
        return undefined
      })

      const configuredBrowser = mock.layer.pipe(
        Browser.withDefaultContext({ viewport: { width: 1280, height: 720 }, userAgent: "ConfiguredFF/1.0" }),
        Browser.withContextSetup(
          Effect.sync(() => {
            setupOrder.push("context-setup")
          })
        ),
        Browser.withPageSetup(
          Effect.gen(function*() {
            const ctxId = yield* Firefox.bidiContext
            setupOrder.push(`page-setup:${ctxId}`)
          })
        )
      )

      yield* Effect.gen(function*() {
        const parentId = yield* Page.id
        const popupResult = yield* Effect.sync(() => {
          mock.pushEvent("browsingContext.contextCreated", {
            children: [],
            clientWindow: "win-1",
            context: "popup-ctx-1",
            originalOpener: parentId,
            parent: null,
            url: "https://popup.test/auth",
            userContext: "uc-1",
            hasPlannedNavigation: false
          })
        }).pipe(
          Page.withPopup(
            Effect.gen(function*() {
              return {
                popupCtx: yield* Firefox.bidiContext,
                popupUrl: yield* Page.url
              }
            })
          )
        )

        assert.strictEqual(popupResult.popupCtx, "popup-ctx-1")
        assert.strictEqual(popupResult.popupUrl, "https://popup.test/auth")
      }).pipe(Page.withIsolated(), Effect.provide(configuredBrowser))

      // Popup closed automatically when withPopup handler exited
      assert.isDefined(
        mock.sent.find((c) => c.method === "browsingContext.close" && c.params.context === "popup-ctx-1")
      )
      // Default context options + setup ordering verified
      assert.deepStrictEqual(setupOrder, ["context-setup", "page-setup:ctx-1"])
      const uaCmd = mock.sent.find((c) => c.method === "emulation.setUserAgentOverride")
      assert.strictEqual(uaCmd?.params.userAgent, "ConfiguredFF/1.0")
      const vpCmd = mock.sent.find((c) => c.method === "browsingContext.setViewport")
      assert.deepStrictEqual(vpCmd?.params.viewport, { width: 1280, height: 720 })
    }))

  it.effect("fails with UnsupportedError when calling Firefox escape hatches on a Chromium browser", () =>
    Effect.gen(function*() {
      const mockCdp = yield* makeMockBrowser()
      yield* Effect.gen(function*() {
        const err1 = yield* Firefox.bidi.pipe(expectBrowserReason("UnsupportedError"))
        assert.strictEqual(err1.feature, "bidi")

        yield* Effect.gen(function*() {
          const err2 = yield* Firefox.bidiContext.pipe(expectBrowserReason("UnsupportedError"))
          assert.strictEqual(err2.feature, "bidiContext")

          const err3 = yield* Firefox.send(Session.status).pipe(expectBrowserReason("UnsupportedError"))
          assert.strictEqual(err3.feature, "bidi")
        }).pipe(Page.withIsolated())
      }).pipe(Effect.provide(mockCdp.layer))
    }))

  it.effect("maps every BidiErrorReason variant into protocol-agnostic BrowserErrorReason", () =>
    Effect.gen(function*() {
      const cases = [
        {
          reason: new BidiError.TransportError({ closeCode: 1006, description: "dropped" }),
          expectedTag: "TransportError" as const
        },
        {
          reason: new BidiError.ProtocolError({
            method: "browsingContext.activate",
            error: "invalid argument",
            description: "bad"
          }),
          expectedTag: "ProtocolError" as const
        },
        {
          reason: new BidiError.ValidationError({ description: "schema" }),
          expectedTag: "ProtocolError" as const
        },
        {
          reason: new BidiError.ClosedError({ description: "closed" }),
          expectedTag: "ClosedError" as const
        },
        {
          reason: new BidiError.TimeoutError({ method: "browsingContext.activate" }),
          expectedTag: "TimeoutError" as const
        }
      ] as const

      let nextFailure: BidiError.BidiError | undefined = undefined
      const mock = yield* makeControllableBidiBrowser((cmd, { fail }) => {
        if (cmd.method === "browsingContext.activate" && nextFailure !== undefined) {
          fail(nextFailure)
          return true
        }
      })

      yield* Page.withIsolated(
        Effect.gen(function*() {
          const ctxId = yield* Firefox.bidiContext
          for (const { expectedTag, reason } of cases) {
            const bidiErr = new BidiError.BidiError({ reason })
            nextFailure = bidiErr
            const mapped = yield* Firefox.send(BrowsingContext.activate, { context: ctxId }).pipe(
              expectBrowserReason(expectedTag)
            )
            assert.strictEqual(mapped.cause, bidiErr)
          }
        })
      ).pipe(Effect.provide(mock.layer))
    }))

  it.effect("handles socks4 proxy, lazy mouse.wheel coordinates, circular evaluate args, and duplicate BiDi headers", () =>
    Effect.gen(function*() {
      const capturedCallArgs: Array<unknown> = []
      const mock = yield* makeMockBidiBrowser((cmd, pushEvent) => {
        if (cmd.method === "browsingContext.navigate") {
          pushEvent("network.responseCompleted", {
            context: cmd.params.context,
            isBlocked: false,
            navigation: "nav-multi",
            redirectCount: 0,
            timestamp: 100,
            request: {
              ...makeNetworkReq("req-1", "https://headers.test"),
              destination: "document",
              initiatorType: null
            },
            response: {
              url: "https://headers.test",
              protocol: "http/1.1",
              status: 200,
              statusText: "OK",
              fromCache: false,
              headers: [
                { name: "Link", value: { type: "string", value: "<a>" } },
                { name: "Link", value: { type: "string", value: "<b>" } }
              ],
              mimeType: "text/html",
              bytesReceived: 10,
              headersSize: 10,
              bodySize: 10,
              content: { size: 10 }
            }
          })
          return { result: { navigation: "nav-multi", url: "https://headers.test" } }
        }
        if (cmd.method === "script.callFunction") {
          const args = cmd.params.arguments as
            | ReadonlyArray<{ readonly type?: string; readonly value?: unknown }>
            | undefined
          capturedCallArgs.push(args)
          const first = args?.[0]
          const len = first?.type === "array" && Array.isArray(first.value) ? first.value.length : -1
          return {
            result: { type: "success", realm: "r1", result: { type: "number", value: len } }
          }
        }
        if (cmd.method === "input.performActions") {
          const actions = (cmd.params.actions as Array<{
            readonly actions?: Array<{ readonly type?: string; readonly x?: number }>
          }>) ?? []
          if (actions.some((a) => a.actions?.some((step) => step.type === "pointerMove" && step.x === 999))) {
            return { error: "move target out of bounds", message: "Out of viewport" }
          }
        }
        return undefined
      })

      yield* Effect.gen(function*() {
        const page = yield* Page.Page

        // Duplicate BiDi headers preserved
        const nav = yield* Page.goto("https://headers.test")
        assert.isTrue(Option.isSome(nav))
        if (Option.isSome(nav)) {
          assert.strictEqual(nav.value.headers.link, "<a>, <b>")
        }

        // Lazy mouse.wheel coordinates when composed before execution
        const composedWheel = Mouse.move(60, 90).pipe(
          Effect.andThen(Mouse.wheel(0, 120)),
          Page.withPage(page)
        )
        yield* composedWheel

        // Failed Mouse.move leaves tracked coordinates unchanged for subsequent Mouse.wheel
        const moveErr = yield* Mouse.move(999, 888).pipe(expectBrowserReason("ProtocolError"))
        assert.strictEqual(moveErr.code, "move target out of bounds")
        yield* Mouse.wheel(0, 40)

        // Shared DAG object serializes both references cleanly; circular object fails with EvaluationError
        const shared = { ok: true }
        const dagRes = yield* Page.evaluate((pair: ReadonlyArray<{ readonly ok: boolean }>) => pair.length, [
          shared,
          shared
        ])
        assert.strictEqual(dagRes, 2)
        assert.deepStrictEqual(capturedCallArgs[0], [
          {
            type: "array",
            value: [
              { type: "object", value: [["ok", { type: "boolean", value: true }]] },
              { type: "object", value: [["ok", { type: "boolean", value: true }]] }
            ]
          }
        ])

        const circular: Record<string, unknown> = {}
        circular.self = circular
        const circErr = yield* Page.evaluate((x: unknown) => x, circular).pipe(expectBrowserReason("EvaluationError"))
        assert.include(circErr.message, "circular")
      }).pipe(
        Page.withNew,
        BrowserContext.withNew({
          proxy: { server: "socks4://socks.local:1080/", bypass: ["localhost"] }
        }),
        Effect.provide(mock.layer)
      )

      const createUc = mock.sent.find((c) => c.method === "browser.createUserContext")
      assert.deepStrictEqual(createUc?.params.proxy, {
        proxyType: "manual",
        socksProxy: "socks.local:1080",
        socksVersion: 4,
        noProxy: ["localhost"]
      })

      const wheelCmds = mock.sent.filter(
        (c) =>
          c.method === "input.performActions" &&
          Array.isArray(c.params.actions) &&
          (c.params.actions as Array<{ readonly type: string }>)[0]?.type === "wheel"
      )
      assert.strictEqual(wheelCmds.length, 2)
      for (const wheelCmd of wheelCmds) {
        const scrollStep = (
          wheelCmd.params.actions as Array<{ readonly actions: Array<{ readonly x: number; readonly y: number }> }>
        )?.[0]?.actions?.[0]
        assert.strictEqual(scrollStep?.x, 60)
        assert.strictEqual(scrollStep?.y, 90)
      }
    }))

  it.effect("Firefox.launch waits for stdout endpoint even if stderr closes first, and fails with LaunchError if both close", () =>
    Effect.gen(function*() {
      const encoder = new TextEncoder()
      const stdoutQueue = yield* Queue.unbounded<Uint8Array, Cause.Done>()

      let attempt = 0
      const spawner = ChildProcessSpawner.make(() => {
        attempt++
        const isFirst = attempt === 1
        return Effect.succeed(
          makeMockChildProcessHandle({
            pid: 9100 + attempt,
            exitCode: isFirst ? 0 : 42,
            isRunning: isFirst,
            stdout: isFirst ? Stream.fromQueue(stdoutQueue) : Stream.empty,
            stderr: isFirst ? Stream.empty : Stream.succeed(encoder.encode("Error: no DISPLAY environment variable\n")),
            all: Stream.empty
          })
        )
      })

      const fs = makeMockExecutableFs((path) => path === "/usr/bin/firefox", {
        makeTempDirectoryScoped: () => Effect.succeed("/tmp/kurogo-firefox-stdout"),
        writeFileString: () => Effect.void
      })

      const makeWsLayer = (onConnect?: (url: string) => void) =>
        makeBidiHandshakeWebSocketLayer({
          sessionId: "ff-stdout",
          userAgent: "Firefox/161.0",
          onConnect
        })

      const envLayer = Layer.mergeAll(
        Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Layer.succeed(FileSystem.FileSystem, fs),
        makeWsLayer()
      )

      // 1. stderr closes immediately (empty), then stdout advertises a chunk-split BiDi URL
      let connectedUrl = ""
      const trackedEnvLayer = Layer.mergeAll(
        Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Layer.succeed(FileSystem.FileSystem, fs),
        makeWsLayer((url) => {
          connectedUrl = url
        })
      )

      const launchFiber = yield* Effect.scoped(
        Firefox.launch({ executablePath: "/usr/bin/firefox" }).pipe(
          Effect.flatMap((b) => Browser.version.pipe(Browser.withBrowser(b)))
        )
      ).pipe(Effect.provide(trackedEnvLayer), Effect.forkChild)

      yield* Effect.yieldNow
      yield* Effect.yieldNow
      assert.isUndefined(launchFiber.pollUnsafe())

      // Split mid-port across two chunks so premature regex matching would truncate the port
      Queue.offerUnsafe(stdoutQueue, encoder.encode("WebDriver BiDi listening on ws://127.0.0.1:45"))
      yield* Effect.yieldNow
      assert.isUndefined(launchFiber.pollUnsafe())
      Queue.offerUnsafe(stdoutQueue, encoder.encode("555\n"))

      const ver = yield* Fiber.join(launchFiber)
      assert.strictEqual(ver.product, "firefox/161.0")
      assert.strictEqual(connectedUrl, "ws://127.0.0.1:45555/session")

      // 2. Both stderr and stdout close without advertising an endpoint -> LaunchError with exitCode & stderr
      const err = yield* Firefox.launch({ executablePath: "/usr/bin/firefox" }).pipe(
        Effect.provide(envLayer),
        expectBrowserReason("LaunchError")
      )
      assert.include(err.description, "exited before advertising")
      assert.strictEqual(err.exitCode, 42)
      assert.strictEqual(err.stderr, "Error: no DISPLAY environment variable")
      assert.include(err.message, "(exit code 42)")
    }))

  it.effect("BiDi waitForLoadState('networkidle') waits for overlapping requests and 500ms quiet window", () =>
    Effect.gen(function*() {
      const mock = yield* makeMockBidiBrowser()

      yield* Effect.gen(function*() {
        const pageId = yield* Page.id
        const idleFiber = yield* Page.waitForLoadState("networkidle").pipe(Effect.forkChild)
        yield* Effect.yieldNow

        // Start request 1 before 500ms elapses
        yield* TestClock.adjust("200 millis")
        // Back-to-back burst (req-1 starts, req-burst starts and finishes immediately without yielding)
        mock.pushEvent("network.beforeRequestSent", {
          context: pageId,
          isBlocked: false,
          navigation: null,
          redirectCount: 0,
          timestamp: 1,
          request: makeNetworkReq("req-1")
        })
        mock.pushEvent("network.beforeRequestSent", {
          context: pageId,
          isBlocked: false,
          navigation: null,
          redirectCount: 0,
          timestamp: 1,
          request: makeNetworkReq("req-burst")
        })
        mock.pushEvent("network.fetchError", {
          context: pageId,
          isBlocked: false,
          navigation: null,
          redirectCount: 0,
          timestamp: 1,
          request: makeNetworkReq("req-burst"),
          errorText: "cached"
        })
        yield* Effect.yieldNow

        // Even after 600ms, req-1 is still in flight -> must NOT resolve
        yield* TestClock.adjust("600 millis")
        assert.isUndefined(idleFiber.pollUnsafe())

        // req-1 completes, then req-2 starts at +300ms (cancels idle timer)
        mock.pushEvent("network.responseCompleted", {
          context: pageId,
          isBlocked: false,
          navigation: null,
          redirectCount: 0,
          timestamp: 2,
          request: makeNetworkReq("req-1"),
          response: {
            url: "https://example.com/req-1",
            protocol: "http/1.1",
            status: 200,
            statusText: "OK",
            fromCache: false,
            headers: [],
            mimeType: "text/plain",
            bytesReceived: 1,
            headersSize: 1,
            bodySize: 1,
            content: { size: 1 }
          }
        })
        yield* Effect.yieldNow
        yield* TestClock.adjust("300 millis")
        mock.pushEvent("network.beforeRequestSent", {
          context: pageId,
          isBlocked: false,
          navigation: null,
          redirectCount: 0,
          timestamp: 3,
          request: makeNetworkReq("req-2")
        })
        yield* Effect.yieldNow
        yield* TestClock.adjust("400 millis")
        assert.isUndefined(idleFiber.pollUnsafe())

        // req-2 finishes via fetchError, then 500ms quiet window completes waitForLoadState
        mock.pushEvent("network.fetchError", {
          context: pageId,
          isBlocked: false,
          navigation: null,
          redirectCount: 0,
          timestamp: 4,
          request: makeNetworkReq("req-2"),
          errorText: "aborted"
        })
        yield* Effect.yieldNow
        yield* TestClock.adjust("500 millis")
        yield* Fiber.join(idleFiber)
      }).pipe(Page.withIsolated(), Effect.provide(mock.layer))
    }))

  it.effect("enforces BiDi parity: detached frames, closed page name, UnsupportedError for omitBackground/referer/permissions, reducedMotion, and hasTouch", () =>
    Effect.gen(function*() {
      const mock = yield* makeMockBidiBrowser((cmd) => {
        if (cmd.method === "browsingContext.getTree") {
          return {
            result: {
              contexts: [{
                children: [{
                  children: [{
                    children: [],
                    clientWindow: "win-1",
                    context: "grandchild-frame-1",
                    originalOpener: null,
                    parent: "child-frame-1",
                    url: "https://example.com/nested",
                    userContext: "default"
                  }],
                  clientWindow: "win-1",
                  context: "child-frame-1",
                  originalOpener: null,
                  parent: String(cmd.params.root ?? "ctx-1"),
                  url: "https://example.com/embed",
                  userContext: "default"
                }],
                clientWindow: "win-1",
                context: String(cmd.params.root ?? "ctx-1"),
                originalOpener: null,
                url: "https://example.com",
                userContext: "default"
              }]
            }
          }
        }
        return undefined
      })

      yield* Effect.gen(function*() {
        // 1. contextOptions.permissions fails with UnsupportedError BEFORE creating a user context
        const permErr = yield* Effect.void.pipe(
          BrowserContext.withNew({ permissions: ["notifications"] }),
          expectBrowserReason("UnsupportedError")
        )
        assert.strictEqual(permErr.feature, "contextOptions.permissions")
        assert.strictEqual(mock.sent.filter((c) => c.method === "browser.createUserContext").length, 0)

        // 2. reducedMotion and viewport.hasTouch (both true and false) are wired through BiDi Emulation
        yield* Effect.gen(function*() {
          const ctxId = yield* BrowserContext.id
          const pageScope = yield* Scope.make()
          const pageContext = yield* Layer.buildWithScope(Page.layer, pageScope)

          yield* Effect.gen(function*() {
            const pageId = yield* Page.id
            yield* Page.setViewport({ width: 800, height: 600, hasTouch: false })

            // 3. UnsupportedError for omitBackground and goto referer
            const bgErr = yield* Page.screenshot({ omitBackground: true }).pipe(
              expectBrowserReason("UnsupportedError")
            )
            assert.strictEqual(bgErr.feature, "screenshot.omitBackground")

            const refErr = yield* Page.goto("https://example.com", { referer: "https://ref.test" }).pipe(
              expectBrowserReason("UnsupportedError")
            )
            assert.strictEqual(refErr.feature, "goto.referer")

            // 4. Detached child frame (and its nested grandchild) fail with ClosedError({ target: "frame" })
            const { child, grandchild } = yield* Frame.inChild(
              Effect.gen(function*() {
                const childFrame = yield* Frame.Frame
                assert.strictEqual(yield* Frame.id, "child-frame-1")
                const grandchildFrame = yield* Frame.inChild(
                  Effect.gen(function*() {
                    assert.strictEqual(yield* Frame.id, "grandchild-frame-1")
                    return yield* Frame.Frame
                  }),
                  0
                )
                return { child: childFrame, grandchild: grandchildFrame }
              }),
              0
            )

            mock.pushEvent("browsingContext.contextDestroyed", {
              children: [],
              clientWindow: "win-1",
              context: "child-frame-1",
              originalOpener: null,
              parent: pageId,
              url: "https://example.com/embed",
              userContext: ctxId ?? "default"
            })
            yield* Effect.yieldNow

            const frameClosed = yield* Frame.name.pipe(
              Frame.withFrame(child),
              expectBrowserReason("ClosedError")
            )
            assert.strictEqual(frameClosed.target, "frame")

            const grandchildClosed = yield* Frame.name.pipe(
              Frame.withFrame(grandchild),
              expectBrowserReason("ClosedError")
            )
            assert.strictEqual(grandchildClosed.target, "frame")
          }).pipe(Effect.provideContext(pageContext))

          // 5. Closed page's main frame name fails with ClosedError({ target: "page" }) instead of returning ""
          yield* Scope.close(pageScope, Exit.void)
          const pageClosed = yield* Frame.name.pipe(
            Effect.provideContext(pageContext),
            expectBrowserReason("ClosedError")
          )
          assert.strictEqual(pageClosed.target, "page")
        }).pipe(
          BrowserContext.withNew({
            reducedMotion: "reduce",
            viewport: { width: 800, height: 600, hasTouch: true }
          })
        )
      }).pipe(Effect.provide(mock.layer))

      const mediaCmd = mock.sent.find((c) => c.method === "emulation.setMediaFeaturesOverride")
      assert.deepStrictEqual(mediaCmd?.params.features, { "prefers-reduced-motion": "reduce" })
      const touchCmds = mock.sent.filter((c) => c.method === "emulation.setTouchOverride")
      assert.deepStrictEqual(
        touchCmds.map((c) => c.params.maxTouchPoints),
        [1, null]
      )
    }))

  it.effect("resolves relative URLs against ContextOptions.baseUrl in BiDi goto and waitForUrl", () =>
    Effect.gen(function*() {
      const navigated: Array<string> = []
      const mock = yield* makeMockBidiBrowser((cmd) => {
        if (cmd.method === "browsingContext.navigate") {
          const url = String(cmd.params.url)
          navigated.push(url)
          return { result: { navigation: `nav-${cmd.id}`, url } }
        }
        return undefined
      })

      yield* Effect.gen(function*() {
        yield* Page.goto("/alerts")
        assert.strictEqual(yield* Page.waitForUrl("/alerts"), "http://localhost:3000/alerts")
        yield* Page.goto("https://other.test/page")
      }).pipe(
        Page.withIsolated({ baseUrl: "http://localhost:3000" }),
        Effect.provide(mock.layer)
      )

      assert.deepStrictEqual(navigated, [
        "http://localhost:3000/alerts",
        "https://other.test/page"
      ])
    }))

  it.effect("hydrates and snapshots StorageState on BiDi (normalizing expires:-1 and cleaning up preload script on load)", () =>
    Effect.gen(function*() {
      const setCookies: Array<Record<string, unknown>> = []
      const addedPreloads: Array<string> = []
      const removedPreload = yield* Deferred.make<string>()
      let nextPreload = 1

      const mock = yield* makeMockBidiBrowser((cmd, pushEvent) => {
        if (cmd.method === "storage.setCookie") {
          setCookies.push((cmd.params.cookie ?? {}) as Record<string, unknown>)
          return { result: { partitionKey: {} } }
        }
        if (cmd.method === "storage.getCookies") {
          return {
            result: {
              cookies: setCookies.map((c) => ({
                name: c.name,
                value: c.value,
                domain: c.domain,
                path: c.path ?? "/",
                size: 8,
                httpOnly: c.httpOnly ?? false,
                secure: c.secure ?? false,
                sameSite: c.sameSite ?? "none",
                ...(c.expiry !== undefined ? { expiry: c.expiry } : {})
              })),
              partitionKey: {}
            }
          }
        }
        if (cmd.method === "script.addPreloadScript") {
          const id = `preload-${nextPreload++}`
          addedPreloads.push(id)
          return { result: { script: id } }
        }
        if (cmd.method === "script.removePreloadScript") {
          Deferred.doneUnsafe(removedPreload, Effect.succeed(String(cmd.params.script ?? "")))
          return { result: {} }
        }
        if (cmd.method === "browsingContext.navigate") {
          const url = String(cmd.params.url)
          const context = String(cmd.params.context)
          const navigation = `nav-${cmd.id}`
          queueMicrotask(() => {
            pushEvent("browsingContext.domContentLoaded", { context, navigation, timestamp: 1, url })
          })
          return { result: { navigation, url } }
        }
        return undefined
      })

      const state: BrowserContext.StorageState = {
        cookies: [
          {
            name: "sid",
            value: "bidi-secret",
            domain: "app.test",
            path: "/",
            expires: -1,
            httpOnly: true,
            secure: true,
            sameSite: "Lax"
          },
          {
            name: "persistent",
            value: "v1",
            domain: "app.test",
            path: "/",
            expires: 1900000000.875,
            httpOnly: false,
            secure: true,
            sameSite: "Strict"
          }
        ],
        origins: [
          {
            origin: "https://app.test",
            localStorage: [{ name: "role", value: "reviewer" }]
          }
        ]
      }

      yield* Effect.gen(function*() {
        assert.strictEqual(setCookies.length, 2)
        assert.isUndefined(setCookies[0]?.expiry)
        // Fractional Unix timestamps must be floored to integer js-uint for WebDriver BiDi
        assert.strictEqual(setCookies[1]?.expiry, 1900000000)
        // Context init scripts attach per page (so BrowserClock preamble ordering matches CDP)
        assert.strictEqual(addedPreloads.length, 0)

        const snapBefore = yield* BrowserContext.storageState
        assert.strictEqual(snapBefore.cookies.length, 2)
        assert.strictEqual(snapBefore.cookies[0]?.name, "sid")
        assert.isFalse("expires" in snapBefore.cookies[0]!)
        assert.deepStrictEqual(snapBefore.origins, state.origins)

        yield* Effect.gen(function*() {
          assert.strictEqual(addedPreloads.length, 1)
          yield* Page.goto("https://app.test/alerts")
          assert.strictEqual(yield* Deferred.await(removedPreload), "preload-1")
        }).pipe(Page.withNew)
      }).pipe(
        BrowserContext.withNew({ storageState: state }),
        Effect.provide(mock.layer)
      )
    }))

  it.effect("uses frame-viewport coordinates for BiDi pointer actions and top-level viewport coordinates for boundingBox & screenshot across iframes", () =>
    Effect.gen(function*() {
      const capturedToTopArgs: Array<unknown> = []
      const mock = yield* makeMockBidiBrowser((cmd) => {
        if (cmd.method === "browsingContext.getTree") {
          if (cmd.params.root === "iframe-cross") {
            return {
              result: {
                contexts: [{
                  children: [],
                  clientWindow: "win-1",
                  context: "iframe-cross",
                  originalOpener: null,
                  parent: "ctx-1",
                  url: "https://other.test/child",
                  userContext: "default"
                }]
              }
            }
          }
        }
        if (cmd.method === "script.callFunction") {
          const fnDecl = String(cmd.params.functionDeclaration ?? "")
          const target = cmd.params.target as { readonly context?: string } | undefined
          const args = cmd.params.arguments as ReadonlyArray<{ readonly value?: unknown }> | undefined

          if (fnDecl.includes("resolve(document, spec).length")) {
            return {
              result: {
                type: "success",
                realm: "r1",
                result: { type: "object", value: [["count", { type: "number", value: 1 }]] }
              }
            }
          }
          if (fnDecl.includes("els.length === 1 ? els[0] : null")) {
            return {
              result: {
                type: "success",
                realm: "r1",
                result: { type: "node", sharedId: "node-cross", handle: "h-cross" }
              }
            }
          }
          if (
            fnDecl.includes("extractIframeWindow") ||
            (fnDecl.includes("contentWindow") && !fnDecl.includes("querySelectorAll"))
          ) {
            return {
              result: {
                type: "success",
                realm: "r1",
                result: { type: "window", value: { context: "iframe-cross" } }
              }
            }
          }
          // Parent iframe offset lookup for cross-origin BiDi frame
          if (target?.context === "ctx-1" && fnDecl.includes("querySelectorAll(\"iframe, frame\")")) {
            return {
              result: {
                type: "success",
                realm: "r1",
                result: {
                  type: "array",
                  value: [{
                    type: "object",
                    value: [
                      ["win", { type: "window", value: { context: "iframe-cross" } }],
                      ["x", { type: "number", value: 72 }],
                      ["y", { type: "number", value: 102 }]
                    ]
                  }]
                }
              }
            }
          }
          if (target?.context === "iframe-cross" && fnDecl.includes("point: { x, y }")) {
            // BiDi must pass toTop = false (4th extra arg = args[4]) for pointer actions
            const toTopArg = args?.[4] as { readonly value?: unknown } | undefined
            capturedToTopArgs.push(toTopArg?.value)
            return {
              result: {
                type: "success",
                realm: "r2",
                result: {
                  type: "object",
                  value: [
                    ["status", { type: "string", value: "ok" }],
                    ["point", {
                      type: "object",
                      value: [["x", { type: "number", value: 85 }], ["y", { type: "number", value: 65 }]]
                    }],
                    ["atTop", { type: "boolean", value: true }],
                    ["hopsAboveWindow", { type: "number", value: 0 }]
                  ]
                }
              }
            }
          }
          if (target?.context === "iframe-cross" && fnDecl.includes("r.width === 0 && r.height === 0")) {
            return {
              result: {
                type: "success",
                realm: "r2",
                result: {
                  type: "object",
                  value: [
                    ["status", { type: "string", value: "ok" }],
                    ["value", {
                      type: "object",
                      value: [
                        ["x", { type: "number", value: 25 }],
                        ["y", { type: "number", value: 45 }],
                        ["width", { type: "number", value: 120 }],
                        ["height", { type: "number", value: 40 }],
                        ["atTop", { type: "boolean", value: false }],
                        ["hopsAboveWindow", { type: "number", value: 0 }]
                      ]
                    }]
                  ]
                }
              }
            }
          }
          if (target?.context === "iframe-cross" && fnDecl.includes("scrollIntoView")) {
            return {
              result: {
                type: "success",
                realm: "r2",
                result: {
                  type: "object",
                  value: [
                    ["status", { type: "string", value: "ok" }],
                    ["value", { type: "undefined" }]
                  ]
                }
              }
            }
          }
        }
        return undefined
      })

      yield* Frame.within(Locator.css("#cross"))(
        Effect.gen(function*() {
          // Pointer actions use child browsingContext with frame-local coordinates (no parent offset query)
          const parentQueriesBeforeClick = mock.sent.filter(
            (c) =>
              c.method === "script.callFunction" &&
              String(c.params.functionDeclaration ?? "").includes("querySelectorAll(\"iframe, frame\")")
          ).length
          yield* Locator.click(Locator.css("#btn"))
          yield* Locator.hover(Locator.css("#btn"))
          const parentQueriesAfterClick = mock.sent.filter(
            (c) =>
              c.method === "script.callFunction" &&
              String(c.params.functionDeclaration ?? "").includes("querySelectorAll(\"iframe, frame\")")
          ).length
          assert.strictEqual(parentQueriesAfterClick, parentQueriesBeforeClick)

          // boundingBox & screenshot translate to top-level viewport coordinates
          const box = yield* Locator.boundingBox(Locator.css("#btn"))
          assert.deepStrictEqual(Option.getOrUndefined(box), { x: 97, y: 147, width: 120, height: 40 })
          yield* Locator.screenshot(Locator.css("#btn"))
        })
      ).pipe(Page.withIsolated(), Effect.provide(mock.layer))

      assert.deepStrictEqual(capturedToTopArgs, [false, false])
      const inputCmds = mock.sent.filter((c) => c.method === "input.performActions")
      assert.strictEqual(inputCmds.length, 2)
      assert.strictEqual(inputCmds[0]?.params.context, "iframe-cross")
      const pointerSource = (
        inputCmds[0]?.params.actions as
          | ReadonlyArray<{ readonly actions: ReadonlyArray<{ readonly x?: number; readonly y?: number }> }>
          | undefined
      )?.[0]
      assert.strictEqual(pointerSource?.actions[0]?.x, 85)
      assert.strictEqual(pointerSource?.actions[0]?.y, 65)

      const shotCmd = mock.sent.find((c) => c.method === "browsingContext.captureScreenshot")
      assert.strictEqual(shotCmd?.params.context, "ctx-1")
      assert.deepStrictEqual(shotCmd?.params.clip, { type: "box", x: 97, y: 147, width: 120, height: 40 })
    }))

  it.effect("unsubscribes BiDi pageRawStream immediately on Page.close inside a shared Scope", () =>
    Effect.gen(function*() {
      const mock = yield* makeMockBidiBrowser()
      let activeRawSubs = 0
      let activeTypedSubs = 0

      const countingClientLayer = Layer.effect(
        BidiClient.BidiClient,
        Effect.map(BidiClient.BidiClient, (client) => ({
          ...client,
          subscribeRaw: () =>
            Effect.acquireRelease(
              Effect.sync(() => {
                activeRawSubs += 1
              }),
              () =>
                Effect.sync(() => {
                  activeRawSubs -= 1
                })
            ).pipe(Effect.andThen(client.subscribeRaw())),
          subscribe: ((event: any) =>
            Effect.acquireRelease(
              Effect.sync(() => {
                activeTypedSubs += 1
              }),
              () =>
                Effect.sync(() => {
                  activeTypedSubs -= 1
                })
            ).pipe(Effect.andThen(client.subscribe(event)))) as BidiClient.BidiClient["subscribe"]
        }))
      ).pipe(
        Layer.provide(
          BidiClient.layer().pipe(Layer.provide(Layer.succeed(BidiTransport.BidiTransport, mock.transport)))
        )
      )

      const browserLayer = Firefox.layerFromBidi().pipe(Layer.provide(countingClientLayer))

      yield* Effect.gen(function*() {
        const parentId = yield* Page.id
        const userContext = (yield* Page.context.pipe(
          Effect.flatMap((ctx) => BrowserContext.id.pipe(BrowserContext.withContext(ctx)))
        )) ?? "default"
        const rawBefore = activeRawSubs
        const typedBefore = activeTypedSubs

        // Opening a popup subscribes pageRawStream (which multiplexes frame, dialog, and file chooser events)
        // on BidiClient; exiting Page.withPopup calls PageDriver.close inside the still-open context scope,
        // which must immediately unsubscribe it without leaving typed subscriptions behind.
        yield* Effect.sync(() => {
          mock.pushEvent("browsingContext.contextCreated", {
            children: [],
            clientWindow: "win-1",
            context: "popup-bidi-1",
            originalOpener: parentId,
            parent: null,
            url: "https://popup.example",
            userContext
          })
        }).pipe(
          Page.withPopup(
            Effect.sync(() => {
              assert.strictEqual(activeRawSubs, rawBefore + 1)
              assert.strictEqual(activeTypedSubs, typedBefore)
            })
          )
        )

        assert.strictEqual(activeRawSubs, rawBefore)
        assert.strictEqual(activeTypedSubs, typedBefore)
      }).pipe(Page.withIsolated(), Effect.provide(browserLayer))
    }))

  it.effect("maps BiDi DOM key codes, terminates event streams on Page.close, handles iframe & concurrent dialogs, and registers/removes Network data collectors", () =>
    Effect.gen(function*() {
      const dialog1Entered = yield* Deferred.make<void>()
      const releaseDialog1 = yield* Deferred.make<void>()
      const dialog2Handled = yield* Deferred.make<void>()
      const dialog1Handled = yield* Deferred.make<void>()
      let failAddDataCollector = false

      const mock = yield* makeMockBidiBrowser((cmd) => {
        if (cmd.method === "network.addDataCollector") {
          if (failAddDataCollector) {
            return { error: "unknown command", message: "network.addDataCollector not supported" }
          }
          return { result: { collector: "collector-1" } }
        }
        if (cmd.method === "network.getData") {
          return { result: { bytes: { type: "string", value: `collector=${String(cmd.params.collector ?? "")}` } } }
        }
        if (cmd.method === "browsingContext.handleUserPrompt") {
          if (cmd.params.context === "iframe-dialog-1") {
            Deferred.doneUnsafe(dialog1Handled, Effect.void)
          } else {
            Deferred.doneUnsafe(dialog2Handled, Effect.void)
          }
          return { result: {} }
        }
        return undefined
      })

      yield* Effect.gen(function*() {
        const pageId = yield* Page.id

        // 1. BiDi DOM key code mapping: Control + Shift + KeyA and Digit1
        yield* Keyboard.shortcut("Control", "Shift", "KeyA")
        yield* Keyboard.press("Digit1")
        const keyActions = mock.sent.filter((c) => c.method === "input.performActions")
        const allKeyDowns = keyActions.flatMap((c) =>
          (c.params.actions as ReadonlyArray<
            { readonly actions: ReadonlyArray<{ readonly type: string; readonly value?: string }> }
          >)
            .flatMap((src) => src.actions.filter((a) => a.type === "keyDown").map((a) => a.value))
        )
        assert.deepStrictEqual(allKeyDowns, ["\uE009", "\uE008", "a", "1"])

        // 2. Network.addDataCollector passed to Network.getData
        const respEv = yield* Effect.sync(() => {
          mock.pushEvent("network.responseCompleted", {
            context: pageId,
            isBlocked: false,
            navigation: null,
            redirectCount: 0,
            request: {
              request: "req-col-1",
              url: "https://app.test/api",
              method: "GET",
              headers: [],
              cookies: [],
              headersSize: 0,
              bodySize: 0,
              timings: {
                timeOrigin: 0,
                requestTime: 0,
                redirectStart: 0,
                redirectEnd: 0,
                fetchStart: 0,
                dnsStart: 0,
                dnsEnd: 0,
                connectStart: 0,
                connectEnd: 0,
                tlsStart: 0,
                requestStart: 0,
                responseStart: 0,
                responseEnd: 0
              }
            },
            timestamp: 1,
            response: {
              url: "https://app.test/api",
              protocol: "http/1.1",
              status: 200,
              statusText: "OK",
              fromCache: false,
              headers: [],
              mimeType: "text/plain",
              bytesReceived: 10,
              headersSize: 0,
              bodySize: 10,
              content: { size: 10 }
            }
          })
        }).pipe(Page.expectEvent("response"))
        assert.strictEqual(new TextDecoder().decode(yield* respEv.body), "collector=collector-1")

        // 3. userPromptOpened racing iframe contextCreated on pageRawStream + concurrent async dialog handler
        yield* Dialog.withHandler(
          Effect.gen(function*() {
            mock.pushEvent("browsingContext.contextCreated", {
              children: [],
              clientWindow: "win-1",
              context: "iframe-dialog-1",
              originalOpener: null,
              parent: pageId,
              url: "https://app.test/frame",
              userContext: "default"
            })
            mock.pushEvent("browsingContext.userPromptOpened", {
              context: "iframe-dialog-1",
              handler: "ignore",
              message: "slow-first",
              type: "alert"
            })
            yield* Deferred.await(dialog1Entered)
            mock.pushEvent("browsingContext.userPromptOpened", {
              context: pageId,
              handler: "ignore",
              message: "fast-second",
              type: "alert"
            })
            // Second dialog resolves even while first dialog's async handler is still awaiting releaseDialog1
            yield* Deferred.await(dialog2Handled)
            yield* Deferred.succeed(releaseDialog1, undefined)
            yield* Deferred.await(dialog1Handled)
          }),
          (d) =>
            d.message === "slow-first"
              ? Deferred.succeed(dialog1Entered, undefined).pipe(
                Effect.andThen(Deferred.await(releaseDialog1)),
                Effect.as(Dialog.accept())
              )
              : Dialog.accept()
        )

        // 4. Console stream terminates cleanly when Page closes so Page.expectEvent fails with ClosedError
        const closePageScope = yield* Scope.make()
        const closePageCtx = yield* Layer.buildWithScope(Page.layer, closePageScope)
        const expectFiber = yield* Effect.void.pipe(
          Page.expectEvent("console"),
          Effect.provideContext(closePageCtx),
          expectBrowserReason("ClosedError"),
          Effect.forkChild
        )
        yield* Effect.yieldNow
        yield* Scope.close(closePageScope, Exit.void)
        const closedErr = yield* Fiber.join(expectFiber)
        assert.strictEqual(closedErr.target, "page")
      }).pipe(Page.withNew, BrowserContext.withNew(), Effect.provide(mock.layer))

      assert.isDefined(
        mock.sent.find((c) => c.method === "network.removeDataCollector" && c.params.collector === "collector-1")
      )

      // 5. Older BiDi endpoints without network.addDataCollector fall back cleanly without failing Page creation
      failAddDataCollector = true
      yield* Effect.gen(function*() {
        assert.isString(yield* Page.id)
      }).pipe(Page.withIsolated(), Effect.provide(mock.layer))
    }))

  it.effect("handles BiDi setContent waitUntil, goBack/reload commit correlation, waiter close cleanup, Frame.name TransportError, and pre-existing session version fallback", () =>
    Effect.gen(function*() {
      let holdNextAddIntercept = false
      const addInterceptHeld = yield* Deferred.make<HeldBidiReply>()
      let sessionStatusReady = true
      let failFrameNameTransport = false
      let readyStateValue = "complete"

      const mock = yield* makeControllableBidiBrowser((cmd, { fail, hold, pushEvent, reply }) => {
        if (cmd.method === "session.status") {
          reply({ ready: sessionStatusReady, message: "" })
          return true
        }
        if (cmd.method === "network.addDataCollector") {
          reply({ collector: `col-${cmd.id}` })
          return true
        }
        if (cmd.method === "browsingContext.getTree") {
          const root = String(cmd.params.root ?? "ctx-1")
          reply({
            contexts: [{
              children: [],
              clientWindow: "win-1",
              context: root,
              originalOpener: null,
              url: "https://app.test/",
              userContext: "default"
            }]
          })
          return true
        }
        if (cmd.method === "browsingContext.reload") {
          const ctx = String(cmd.params.context)
          queueMicrotask(() => {
            pushEvent("browsingContext.navigationCommitted", {
              context: ctx,
              navigation: "nav-reload-1",
              timestamp: 1,
              url: "https://app.test/reloaded"
            })
          })
          reply({ navigation: "nav-reload-1", url: "https://app.test/reloaded" })
          return true
        }
        if (cmd.method === "browsingContext.traverseHistory") {
          const ctx = String(cmd.params.context)
          queueMicrotask(() => {
            pushEvent("browsingContext.historyUpdated", {
              context: ctx,
              timestamp: 2,
              url: "https://app.test/#prev"
            })
          })
          reply({})
          return true
        }
        if (cmd.method === "network.addIntercept" && holdNextAddIntercept) {
          holdNextAddIntercept = false
          Deferred.doneUnsafe(addInterceptHeld, Effect.succeed(hold()))
          return true
        }
        if (cmd.method === "script.callFunction") {
          if (failFrameNameTransport && String(cmd.params.functionDeclaration).includes("window.name")) {
            fail(
              new BidiError.BidiError({
                reason: new BidiError.TransportError({ description: "transport lost on frame.name" })
              })
            )
            return true
          }
          reply({ type: "success", realm: "r1", result: { type: "string", value: readyStateValue } })
          return true
        }
      })

      const { layer, pushEvent, sent, transport } = mock

      yield* Effect.gen(function*() {
        const pageId = yield* Page.id

        // 1. reload({ waitUntil: "commit" }) correlates navigationCommitted by navigation ID
        yield* Page.reload({ waitUntil: "commit" })
        assert.strictEqual(yield* Page.url, "https://app.test/reloaded")

        // 2. goBack subscribes BEFORE traverseHistory (doesn't short-circuit on stale readyState: "complete")
        //    and settles on same-document historyUpdated
        yield* Page.goBack()
        assert.strictEqual(yield* Page.url, "https://app.test/#prev")

        // 3. setContent passes waitUntil ("domcontentloaded" / "load") into document write script
        yield* Page.setContent("<h1>Hi</h1>", { waitUntil: "domcontentloaded" })
        const setContentCall = sent.find(
          (c) => c.method === "script.callFunction" && String(c.params.functionDeclaration).includes("document.open")
        )
        assert.isDefined(setContentCall)
        assert.include(String(setContentCall?.params.functionDeclaration), "DOMContentLoaded")

        // 4. grantPermissions deduplicates repeated grants before clearPermissions
        yield* BrowserContext.grantPermissions(["notifications"], { origin: "https://app.test" })
        yield* BrowserContext.grantPermissions(["notifications"], { origin: "https://app.test" })
        yield* BrowserContext.clearPermissions
        const resetPerms = sent.filter((c) => c.method === "permissions.setPermission" && c.params.state === "prompt")
        assert.strictEqual(resetPerms.length, 1)

        // 5. setCookies follows RFC 6265 Section 5.1.4 default path (/a/b/c -> /a/b)
        yield* BrowserContext.setCookies([{ name: "rfc", value: "1", url: "https://app.test/a/b/c" }])
        const setCookieCmd = sent.find((c) => c.method === "storage.setCookie")
        assert.strictEqual((setCookieCmd?.params.cookie as { readonly path?: string } | undefined)?.path, "/a/b")

        // 6. Interruption during network.addIntercept removes the orphaned remote intercept when it replies
        holdNextAddIntercept = true
        const interceptFiber = yield* Effect.never.pipe(
          Intercept.withRoute(Intercept.block("**/slow")),
          Effect.forkChild
        )
        const heldAdd = yield* Deferred.await(addInterceptHeld)
        yield* Fiber.interrupt(interceptFiber)
        heldAdd.respond({ intercept: "leaked-intercept-1" })
        while (
          !sent.some((c) => c.method === "network.removeIntercept" && c.params.intercept === "leaked-intercept-1")
        ) {
          yield* Effect.yieldNow
        }

        // 7. waitForLoadState settles with NavigationError on navigationFailed, and ClosedError on contextDestroyed
        readyStateValue = "loading"
        const loadFiber = yield* Page.waitForLoadState("load").pipe(
          expectBrowserReason("NavigationError"),
          Effect.forkChild
        )
        yield* Effect.yieldNow
        pushEvent("browsingContext.navigationFailed", {
          context: pageId,
          navigation: "nav-fail-1",
          timestamp: 3,
          url: "https://app.test/fail"
        })
        const navFailErr = yield* Fiber.join(loadFiber)
        assert.strictEqual(navFailErr.url, "https://app.test/fail")
        readyStateValue = "complete"

        const idleFiber = yield* Page.waitForLoadState("networkidle").pipe(
          expectBrowserReason("ClosedError"),
          Effect.forkChild
        )
        yield* Effect.yieldNow
        pushEvent("browsingContext.contextDestroyed", {
          children: [],
          clientWindow: "win-1",
          context: pageId,
          originalOpener: null,
          parent: null,
          url: "https://app.test/",
          userContext: "default"
        })
        yield* Fiber.join(idleFiber)

        // External contextDestroyed must still clean up the page's Network data collector
        while (!sent.some((c) => c.method === "network.removeDataCollector")) {
          yield* Effect.yieldNow
        }

        // 8. Malformed raw BiDi event must not kill event loop
        pushEvent("browsingContext.contextCreated", null as any)
      }).pipe(Page.withNew, BrowserContext.withNew(), Effect.provide(layer))

      // 9. Frame.name propagates TransportError instead of swallowing it as ""
      failFrameNameTransport = true
      yield* Effect.gen(function*() {
        const nameErr = yield* Frame.name.pipe(expectBrowserReason("TransportError"))
        assert.include(nameErr.description, "transport lost")
      }).pipe(Page.withIsolated(), Effect.provide(layer))
      failFrameNameTransport = false

      // 10. Browser.version falls back to "unknown" (not "firefox") when session already existed (ready: false)
      sessionStatusReady = false
      const versionLayer = Firefox.layerFromBidi().pipe(
        Layer.provide(BidiClient.layer()),
        Layer.provide(Layer.succeed(BidiTransport.BidiTransport, transport))
      )
      yield* Effect.gen(function*() {
        const ver = yield* Browser.version
        assert.strictEqual(ver.product, "unknown")
      }).pipe(Effect.provide(versionLayer))
    }))

  it.effect("decodes BiDi shared and circular RemoteValues via internalId", () =>
    Effect.gen(function*() {
      const mock = yield* makeMockBidiBrowser((cmd) => {
        if (cmd.method === "script.callFunction") {
          return {
            result: {
              type: "success",
              realm: "realm-1",
              result: {
                type: "object",
                internalId: "root",
                value: [
                  [
                    "pair",
                    {
                      type: "array",
                      value: [
                        { type: "object", internalId: "shared", value: [["a", { type: "number", value: 1 }]] },
                        { type: "object", internalId: "shared" }
                      ]
                    }
                  ],
                  ["self", { type: "object", internalId: "root" }],
                  [
                    "list",
                    {
                      type: "array",
                      internalId: "arr",
                      value: [{ type: "array", internalId: "arr" }]
                    }
                  ],
                  [
                    "set",
                    {
                      type: "set",
                      internalId: "s",
                      value: [{ type: "set", internalId: "s" }]
                    }
                  ],
                  [
                    "map",
                    {
                      type: "map",
                      internalId: "m",
                      value: [["loop", { type: "map", internalId: "m" }]]
                    }
                  ],
                  [
                    "dates",
                    {
                      type: "array",
                      value: [
                        { type: "date", internalId: "d", value: "2030-01-01T00:00:00.000Z" },
                        { type: "date", internalId: "d", value: "2030-01-01T00:00:00.000Z" }
                      ]
                    }
                  ],
                  [
                    "regexps",
                    {
                      type: "array",
                      value: [
                        { type: "regexp", internalId: "re", value: { pattern: "abc", flags: "i" } },
                        { type: "regexp", internalId: "re", value: { pattern: "abc", flags: "i" } }
                      ]
                    }
                  ]
                ]
              }
            }
          }
        }
        return undefined
      })

      yield* Effect.gen(function*() {
        const value = yield* Page.evaluate(() => ({}) as any)
        assert.strictEqual(value.pair[0].a, 1)
        assert.strictEqual(value.pair[0], value.pair[1])
        assert.strictEqual(value.self, value)
        assert.strictEqual(value.list[0], value.list)
        assert.isTrue(value.set.has(value.set))
        assert.strictEqual(value.map.get("loop"), value.map)
        assert.strictEqual(value.dates[0], value.dates[1])
        assert.strictEqual(value.regexps[0], value.regexps[1])
      }).pipe(Page.withIsolated(), Effect.provide(mock.layer))
    }))

  it.effect("drains BiDi requests paused during removeIntercept, tracks same-id request/response separately, falls back on provideResponse error, and preserves Set-Cookie", () =>
    Effect.gen(function*() {
      let removeHold: HeldBidiReply | undefined = undefined
      let reqContinueHold: HeldBidiReply | undefined = undefined
      const reqContinueStarted = yield* Deferred.make<void>()
      const removeStarted = yield* Deferred.make<void>()
      const respHandlerRunning = yield* Deferred.make<void>()
      const providedHeaders: Array<
        ReadonlyArray<{ readonly name: string; readonly value: { readonly value: string } }>
      > = []
      const continuedRequests: Array<string> = []
      const continuedResponses: Array<string> = []

      const mock = yield* makeControllableBidiBrowser((cmd, { error, hold, reply }) => {
        if (cmd.method === "network.continueRequest") {
          const reqId = String(cmd.params.request)
          continuedRequests.push(reqId)
          if (reqId === "shared-id") {
            reqContinueHold = hold()
            Deferred.doneUnsafe(reqContinueStarted, Exit.void)
            return true
          }
          reply({})
          return true
        }
        if (cmd.method === "network.continueResponse") {
          continuedResponses.push(String(cmd.params.request))
          reply({})
          return true
        }
        if (cmd.method === "network.provideResponse") {
          if (cmd.params.request === "bad-fulfill") {
            error("invalid argument", "bad status")
            return true
          }
          providedHeaders.push(
            cmd.params.headers as ReadonlyArray<{ readonly name: string; readonly value: { readonly value: string } }>
          )
          reply({})
          return true
        }
        if (cmd.method === "network.removeIntercept") {
          removeHold = hold()
          Deferred.doneUnsafe(removeStarted, Exit.void)
          return true
        }
        return false
      })

      yield* Effect.gen(function*() {
        const pageId = yield* Page.id
        const routeScope = yield* Scope.make()
        yield* Intercept.layer(
          Intercept.all([
            Intercept.route("https://app.test/cookies", () =>
              Intercept.fulfill({
                status: 200,
                headers: [["set-cookie", "a=1"], ["set-cookie", "b=2"]],
                body: "ok"
              })),
            Intercept.route("https://app.test/bad", () => Intercept.text("fail")),
            Intercept.modifyResponse(
              "https://app.test/shared",
              () => Deferred.succeed(respHandlerRunning, undefined).pipe(Effect.andThen(Effect.never))
            )
          ])
        ).pipe(Layer.buildWithScope(routeScope))

        const pushBefore = (id: string, url: string, timestamp: number) => {
          mock.pushEvent("network.beforeRequestSent", {
            context: pageId,
            isBlocked: true,
            navigation: null,
            redirectCount: 0,
            request: makeNetworkReq(id, url),
            timestamp,
            initiator: { type: "script" }
          })
        }

        pushBefore("cookie-req", "https://app.test/cookies", 1)
        pushBefore("bad-fulfill", "https://app.test/bad", 2)

        // Overlapping request + response pauses sharing requestId "shared-id"
        pushBefore("shared-id", "https://app.test/shared", 3)
        yield* Deferred.await(reqContinueStarted)
        mock.pushEvent("network.responseStarted", {
          context: pageId,
          isBlocked: true,
          navigation: null,
          redirectCount: 0,
          request: makeNetworkReq("shared-id", "https://app.test/shared"),
          response: {
            url: "https://app.test/shared",
            protocol: "http/1.1",
            status: 200,
            statusText: "OK",
            fromCache: false,
            headers: [],
            mimeType: "text/plain",
            bytesReceived: 0,
            headersSize: 0,
            bodySize: 0,
            content: { size: 0 }
          },
          timestamp: 4
        })
        yield* Deferred.await(respHandlerRunning)
        // Finish request-stage continueRequest while response-stage is still parked; must NOT drop response-stage from inFlight
        reqContinueHold!.respond({})
        yield* Effect.yieldNow
        yield* Effect.yieldNow

        // Close route scope: response-stage "shared-id" must be released, AND "late-req" arriving during removeIntercept must be drained
        const closeFiber = yield* Scope.close(routeScope, Exit.void).pipe(Effect.forkChild)
        yield* Deferred.await(removeStarted)
        assert.include(continuedResponses, "shared-id")

        pushBefore("late-req", "https://app.test/late", 5)
        removeHold!.respond({})
        yield* Fiber.join(closeFiber)

        assert.include(continuedRequests, "bad-fulfill")
        assert.include(continuedRequests, "late-req")
        assert.deepStrictEqual(
          providedHeaders[0]?.filter((h) => h.name === "set-cookie").map((h) => h.value.value),
          ["a=1", "b=2"]
        )
      }).pipe(Page.withIsolated(), Effect.provide(mock.layer))
    }))

  it.effect("ends pending BiDi downloads and popup waiters when the transport drops", () =>
    Effect.gen(function*() {
      const mock = yield* makeControllableBidiBrowser(undefined, { downloadsPath: "/tmp/bidi-dl" })
      const downloadStarted = yield* Deferred.make<void>()
      const popupReady = yield* Deferred.make<void>()

      yield* Effect.gen(function*() {
        const pageId = yield* Page.id
        const dlFiber = yield* Download.withDownload(
          Effect.sync(() => {
            mock.pushEvent("browsingContext.downloadWillBegin", {
              context: pageId,
              navigation: "dl-1",
              suggestedFilename: "report.csv",
              timestamp: 1,
              url: "https://app.test/report.csv"
            })
          }),
          (dl) => Deferred.succeed(downloadStarted, undefined).pipe(Effect.andThen(Download.path(dl)))
        ).pipe(Effect.forkChild)
        const popupFiber = yield* Page.expectEvent(Deferred.succeed(popupReady, undefined), "popup").pipe(
          Effect.forkChild
        )
        yield* Deferred.await(downloadStarted)
        yield* Deferred.await(popupReady)

        mock.failTransport(
          new BidiError.BidiError({ reason: new BidiError.TransportError({ description: "socket dropped" }) })
        )

        const dlErr = yield* Fiber.join(dlFiber).pipe(expectBrowserReason("ClosedError"))
        assert.strictEqual(dlErr.target, "browser")
        yield* Fiber.join(popupFiber).pipe(expectBrowserReason("ClosedError"))
        const afterErr = yield* Page.url.pipe(expectBrowserReason("ClosedError"))
        assert.strictEqual(afterErr.target, "browser")
      }).pipe(Page.withIsolated(), Effect.provide(mock.layer))
    }))

  it.effect("resolveExecutable searches PATH and Firefox.connect upgrades HTTP URLs with HeadersInput", () =>
    Effect.gen(function*() {
      const fs = makeMockExecutableFs((path) => path === "/custom/bin/firefox")
      const found = yield* Firefox.resolveExecutable().pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(
          ConfigProvider.ConfigProvider,
          ConfigProvider.fromEnv({ env: { PATH: "/custom/bin" } })
        )
      )
      assert.strictEqual(found, "/custom/bin/firefox")

      let seenUrl = ""
      let seenHeaders: Readonly<Record<string, string>> | undefined = undefined
      const wsLayer = makeErrorWebSocketLayer((url, options) => {
        seenUrl = url
        seenHeaders = (options as { readonly headers?: Readonly<Record<string, string>> } | undefined)?.headers
      })
      const opts: Firefox.ConnectOptions = {
        headers: [["X-BiDi-Token", Redacted.make("bidi-secret")]]
      }
      yield* Firefox.connect(Effect.succeed("http://127.0.0.1:9222"), opts).pipe(
        Effect.provide(wsLayer),
        expectBrowserReason("TransportError")
      )
      assert.strictEqual(seenUrl, "ws://127.0.0.1:9222/session")
      assert.strictEqual(seenHeaders?.["x-bidi-token"], "bidi-secret")
    }))

  it.effect("handles BiDi #hash commit, unsupported setDownloadBehavior, exception handle disown, context initScript ordering after BrowserClock, uncached iframe dialog + interrupt dismiss, and grandchild-pipe early launch exit", () =>
    Effect.gen(function*() {
      const disowned: Array<string> = []
      const preloadOrder: Array<string> = []
      const addedPreloads: Array<string> = []
      const removedPreloads: Array<string> = []
      const promptReplies: Array<{ readonly context: string; readonly accept: boolean }> = []
      let preloadSeq = 1

      const mock = yield* makeMockBidiBrowser((cmd, pushEvent) => {
        if (cmd.method === "browser.setDownloadBehavior") {
          return { error: "unsupported operation", message: "not implemented" }
        }
        if (cmd.method === "browsingContext.navigate") {
          const context = String(cmd.params.context)
          const url = String(cmd.params.url)
          const navigation = `nav-${cmd.id}`
          if (url.includes("#section")) {
            queueMicrotask(() => {
              pushEvent("browsingContext.fragmentNavigated", { context, navigation, timestamp: 1, url })
            })
          }
          return { result: { navigation, url } }
        }
        if (cmd.method === "script.addPreloadScript") {
          const id = `pl-${preloadSeq++}`
          addedPreloads.push(id)
          const decl = String(cmd.params.functionDeclaration ?? "")
          preloadOrder.push(decl.includes("clock/controller") ? "clock" : "user")
          return { result: { script: id } }
        }
        if (cmd.method === "script.removePreloadScript") {
          removedPreloads.push(String(cmd.params.script ?? ""))
          return { result: {} }
        }
        if (cmd.method === "script.disown") {
          disowned.push(...((cmd.params.handles as Array<string>) ?? []))
          return { result: {} }
        }
        if (cmd.method === "script.callFunction") {
          const decl = String(cmd.params.functionDeclaration ?? "")
          if (decl.includes("disown-exc")) {
            return {
              result: {
                type: "exception",
                realm: "r1",
                exceptionDetails: {
                  columnNumber: 0,
                  lineNumber: 0,
                  text: "Error: exc",
                  stackTrace: { callFrames: [] },
                  exception: { type: "error", handle: "exc-handle-9" }
                }
              }
            }
          }
          if (decl.includes("clock/controller")) {
            return {
              result: {
                type: "success",
                realm: "r1",
                result: {
                  type: "object",
                  value: [
                    ["mode", { type: "string", value: "paused" }],
                    ["wallTime", { type: "number", value: 1000 }],
                    ["wallOffsetMs", { type: "number", value: 0 }],
                    ["monotonicTime", { type: "number", value: 0 }],
                    ["pendingTimerCount", { type: "number", value: 0 }]
                  ]
                }
              }
            }
          }
        }
        if (cmd.method === "browsingContext.getTree") {
          const root = String(cmd.params.root ?? "ctx-1")
          return {
            result: {
              contexts: [{
                context: root,
                url: "https://app.test/",
                userContext: "default",
                parent: null,
                children: [{
                  context: "uncached-iframe",
                  url: "https://app.test/frame",
                  userContext: "default",
                  parent: root,
                  children: []
                }]
              }]
            }
          }
        }
        if (cmd.method === "browsingContext.handleUserPrompt") {
          promptReplies.push({ context: String(cmd.params.context), accept: Boolean(cmd.params.accept) })
          return { result: {} }
        }
        return undefined
      })

      yield* Effect.gen(function*() {
        // 1. Same-document #hash navigation with waitUntil: "commit" resolves on fragmentNavigated
        yield* Page.goto("https://app.test/#section", { waitUntil: "commit" })

        // 1b. Unrelated historyUpdated URL does NOT prematurely resolve waitUntil: "commit"
        const mainCtxId = yield* Page.id
        const navFiber = yield* Page.goto("https://app.test/target", { waitUntil: "commit" }).pipe(Effect.forkChild)
        yield* Effect.yieldNow
        yield* Effect.yieldNow
        mock.pushEvent("browsingContext.historyUpdated", {
          context: mainCtxId,
          timestamp: 2,
          url: "https://app.test/unrelated-pushstate"
        })
        yield* Effect.yieldNow
        yield* Effect.yieldNow
        assert.isUndefined(navFiber.pollUnsafe())
        mock.pushEvent("browsingContext.historyUpdated", {
          context: mainCtxId,
          timestamp: 3,
          url: "https://app.test/target"
        })
        yield* Fiber.join(navFiber)

        // 2. Context init scripts re-register AFTER BrowserClock preamble rotation
        yield* BrowserClock.install({ time: 1000, mode: "paused" })
        const lastTwo = preloadOrder.slice(-2)
        assert.deepStrictEqual(lastTwo, ["clock", "user"])

        // 3. Exception handle returned by script.callFunction is disowned
        yield* Page.evaluate(() => "disown-exc").pipe(expectBrowserReason("EvaluationError"))
        assert.include(disowned, "exc-handle-9")

        // 4. userPromptOpened from an uncached iframe resolves via getTree & handles dialog
        mock.pushEvent("browsingContext.userPromptOpened", {
          context: "uncached-iframe",
          type: "alert",
          message: "from-iframe",
          handler: "ignore"
        })
        yield* Effect.yieldNow
        yield* Effect.yieldNow
        assert.isTrue(promptReplies.some((r) => r.context === "uncached-iframe"))

        // 5. Interrupting an in-flight BiDi dialog handler during teardown auto-dismisses it
        promptReplies.length = 0
        const started = yield* Deferred.make<void>()
        let subId = ""
        const preloadsBeforeSub = addedPreloads.length
        yield* Effect.gen(function*() {
          subId = yield* Page.id
          mock.pushEvent("browsingContext.userPromptOpened", {
            context: subId,
            type: "confirm",
            message: "hang-bidi",
            handler: "ignore"
          })
          yield* Deferred.await(started)
        }).pipe(
          Dialog.withHandler(() => Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never))),
          Page.withNew
        )
        assert.isTrue(promptReplies.some((r) => r.context === subId && r.accept === false))
        // Per-page BiDi context preload scripts are removed when the page closes (no leak).
        const subPreloads = addedPreloads.slice(preloadsBeforeSub)
        assert.isAbove(subPreloads.length, 0)
        for (const id of subPreloads) {
          assert.include(removedPreloads, id)
        }
      }).pipe(
        Page.withNew,
        BrowserContext.withInitScript(() => {}),
        BrowserContext.withNew(),
        Effect.provide(mock.layer)
      )
    }))

  it.effect("fails fast on early Firefox exit with open grandchild pipes and exercises fromBidi/layerWebSocket/layerLaunchBidi", () =>
    Effect.gen(function*() {
      const mock = yield* makeMockBidiBrowser()
      // Early process exit fails fast with exitCode even if grandchild keeps stdout/stderr open
      const fs = FileSystem.makeNoop({
        exists: () => Effect.succeed(true),
        stat: () => Effect.succeed({ type: "File", mode: 0o755 } as unknown as FileSystem.File.Info),
        access: () => Effect.void,
        makeTempDirectoryScoped: () => Effect.succeed("/tmp/ff-early-exit"),
        writeFileString: () => Effect.void
      })
      const spawner = Layer.succeed(
        ChildProcessSpawner.ChildProcessSpawner,
        ChildProcessSpawner.make(() =>
          Effect.succeed(
            makeMockChildProcessHandle({
              exitCode: 42,
              isRunning: false,
              stdout: Stream.never,
              stderr: Stream.never
            })
          )
        )
      )
      const exitFiber = yield* Firefox.launchBidi({
        executablePath: "/usr/bin/firefox",
        launchTimeout: "15 seconds"
      }).pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provide(spawner),
        Effect.provide(makeMockWebSocketLayer(() => {})),
        expectBrowserReason("LaunchError"),
        Effect.forkChild
      )
      // Must fail after the 250ms flush window, far before the 15s launchTimeout
      yield* Effect.yieldNow
      yield* TestClock.adjust("250 millis")
      const launchErr = yield* Fiber.join(exitFiber)
      assert.strictEqual(launchErr.exitCode, 42)

      // 7. Cover Firefox.fromBidi, layerWebSocket, and layerLaunchBidi
      const bidiClient = yield* BidiClient.make().pipe(
        Effect.provideService(BidiTransport.BidiTransport, mock.transport)
      )
      const browser = yield* Firefox.fromBidi().pipe(Effect.provideService(BidiClient.BidiClient, bidiClient))
      assert.isTrue(Browser.isBrowser(browser))
      yield* Effect.void.pipe(
        Effect.provide(Firefox.layerWebSocket("ws://127.0.0.1:9999/session")),
        Effect.provide(makeMockWebSocketLayer((_data, { close }) => close())),
        expectBrowserReason("TransportError")
      )
      const missingFs = FileSystem.makeNoop({ exists: () => Effect.succeed(false) })
      yield* Effect.void.pipe(
        Effect.provide(Firefox.layerLaunchBidi({ executablePath: "/no/firefox" })),
        Effect.provideService(FileSystem.FileSystem, missingFs),
        Effect.provide(spawner),
        Effect.provide(makeMockWebSocketLayer(() => {})),
        expectBrowserReason("LaunchError")
      )
    }))

  it.effect("routes BiDi userPromptOpened and fileDialogOpened without N-1 getTree RPCs and hydrates nested iframes", () =>
    Effect.gen(function*() {
      let getTreeCalls = 0
      let includeUnknownIframe = false
      const promptReplies: Array<string> = []
      const firstHandled = yield* Deferred.make<void>()
      const secondHandled = yield* Deferred.make<void>()
      const mock = yield* makeMockBidiBrowser((cmd) => {
        if (cmd.method === "browsingContext.getTree") {
          getTreeCalls += 1
          const allContexts = [
            {
              context: "ctx-1",
              url: "https://app.test/1",
              userContext: "default",
              parent: null,
              children: includeUnknownIframe
                ? [
                  {
                    context: "unknown-iframe",
                    url: "https://app.test/sub",
                    userContext: "default",
                    parent: "ctx-1",
                    children: [
                      {
                        context: "leaf-iframe",
                        url: "https://app.test/leaf",
                        userContext: "default",
                        parent: "unknown-iframe",
                        children: []
                      }
                    ]
                  }
                ]
                : []
            },
            { context: "ctx-2", url: "https://app.test/2", userContext: "default", parent: null, children: [] }
          ]
          const root = typeof cmd.params.root === "string" ? cmd.params.root : undefined
          return {
            result: {
              contexts: root === undefined ? allContexts : allContexts.filter((c) => c.context === root)
            }
          }
        }
        if (cmd.method === "browsingContext.handleUserPrompt") {
          const ctx = String(cmd.params.context)
          promptReplies.push(ctx)
          if (ctx === "unknown-iframe") {
            Deferred.doneUnsafe(secondHandled, Exit.void)
          } else {
            Deferred.doneUnsafe(firstHandled, Exit.void)
          }
          return { result: {} }
        }
        return undefined
      })

      yield* Effect.gen(function*() {
        const id1 = yield* Page.id
        const chooserSub = yield* Page.subscribe("fileChooser")
        yield* Effect.gen(function*() {
          getTreeCalls = 0

          // Known tab dialog triggers zero getTree calls even with another tab open
          mock.pushEvent("browsingContext.userPromptOpened", {
            context: id1,
            type: "alert",
            message: "tab-1",
            handler: "ignore"
          })
          yield* Deferred.await(firstHandled)
          yield* Effect.yieldNow
          assert.strictEqual(getTreeCalls, 0)
          assert.deepStrictEqual(promptReplies, [id1])

          // Unknown child frame coalesces concurrent tab hydration into a single getTree call
          includeUnknownIframe = true
          mock.pushEvent("browsingContext.userPromptOpened", {
            context: "unknown-iframe",
            type: "alert",
            message: "sub",
            handler: "ignore"
          })
          yield* Deferred.await(secondHandled)
          yield* Effect.yieldNow
          assert.strictEqual(getTreeCalls, 1)
          assert.deepStrictEqual(promptReplies, [id1, "unknown-iframe"])

          // Nested grandchild frame hydrated by page.recordTree serves fileDialogOpened with 0 extra getTree calls
          mock.pushEvent("input.fileDialogOpened", {
            context: "leaf-iframe",
            multiple: false
          })
          const chooser = (yield* Stream.runCollect(Stream.take(chooserSub, 1)))[0]!
          assert.strictEqual(getTreeCalls, 1)
          const chooserFrameId = yield* Frame.id.pipe(Effect.provideService(Frame.Frame, chooser.frame))
          const parentFrameId = yield* Frame.inParent(Frame.id).pipe(Effect.provideService(Frame.Frame, chooser.frame))
          assert.strictEqual(chooserFrameId, "leaf-iframe")
          assert.strictEqual(parentFrameId, "unknown-iframe")
        }).pipe(Page.withNew)
      }).pipe(Page.withNew, BrowserContext.withNew(), Effect.provide(mock.layer))
    }))

  it.effect("maps BiDi Enter/Return to \\uE006 (NumpadEnter to \\uE007), wraps preload scripts with a trailing newline, and ignores stale navigateHistory events", () =>
    Effect.gen(function*() {
      const keyValues: Array<string> = []
      const preloadDecls: Array<string> = []
      const traverseSent = yield* Deferred.make<void>()
      const mock = yield* makeMockBidiBrowser((cmd) => {
        if (cmd.method === "input.performActions") {
          const actions = (cmd.params.actions as Array<{ actions: Array<{ type: string; value?: string }> }>) ?? []
          for (const group of actions) {
            for (const step of group.actions) {
              if (step.type === "keyDown" && step.value !== undefined) keyValues.push(step.value)
            }
          }
          return { result: {} }
        }
        if (cmd.method === "script.addPreloadScript") {
          preloadDecls.push(String(cmd.params.functionDeclaration ?? ""))
          return { result: { script: `ps-${preloadDecls.length}` } }
        }
        if (cmd.method === "browsingContext.traverseHistory") {
          Deferred.doneUnsafe(traverseSent, Exit.void)
          return { result: {} }
        }
        if (cmd.method === "script.callFunction") {
          return {
            result: { type: "success", realm: "r1", result: { type: "string", value: "https://app.test/back" } }
          }
        }
        return undefined
      })

      yield* Effect.gen(function*() {
        const ctxId = yield* Page.id
        yield* Keyboard.press("Enter")
        yield* Keyboard.press("Return")
        yield* Keyboard.press("NumpadEnter")
        assert.deepStrictEqual(keyValues, ["\uE006", "\uE006", "\uE007"])

        yield* Page.withInitScript(Effect.void, () => {})
        assert.isAbove(preloadDecls.length, 0)
        assert.isTrue(preloadDecls[0]!.endsWith("\n}"))

        const backFiber = yield* Effect.forkChild(Page.goBack({ waitUntil: "load" }))
        yield* Deferred.await(traverseSent)
        mock.pushEvent("browsingContext.navigationStarted", {
          context: ctxId,
          navigation: "nav-new",
          timestamp: 1,
          url: "https://app.test/back"
        })
        mock.pushEvent("network.responseCompleted", {
          context: ctxId,
          navigation: "nav-new",
          response: { url: "https://app.test/back", status: 200, statusText: "OK", headers: [], fromCache: false }
        })
        // Missing/stale navigation IDs must not overwrite latestResponse or complete/fail goBack
        mock.pushEvent("network.responseCompleted", {
          context: ctxId,
          response: { url: "https://app.test/undef", status: 500, statusText: "ERR", headers: [], fromCache: false }
        })
        mock.pushEvent("browsingContext.navigationCommitted", {
          context: ctxId,
          navigation: "nav-old",
          timestamp: 2,
          url: "https://app.test/old"
        })
        mock.pushEvent("browsingContext.domContentLoaded", {
          context: ctxId,
          navigation: "nav-old",
          timestamp: 3,
          url: "https://app.test/old"
        })
        mock.pushEvent("browsingContext.navigationAborted", {
          context: ctxId,
          navigation: "nav-old",
          timestamp: 4,
          url: "https://app.test/old"
        })
        mock.pushEvent("browsingContext.navigationFailed", {
          context: ctxId,
          navigation: "nav-old",
          timestamp: 5,
          url: "https://app.test/old"
        })
        mock.pushEvent("browsingContext.load", {
          context: ctxId,
          navigation: "nav-old",
          timestamp: 6,
          url: "https://app.test/old"
        })
        // Flush reader fiber deterministically via a round-trip command before checking pollUnsafe
        yield* Firefox.send(Session.status)
        for (let i = 0; i < 8; i++) yield* Effect.yieldNow
        assert.isUndefined(backFiber.pollUnsafe())

        mock.pushEvent("browsingContext.load", {
          context: ctxId,
          navigation: "nav-new",
          timestamp: 7,
          url: "https://app.test/back"
        })
        const resp = yield* Fiber.join(backFiber)
        assert.strictEqual(Option.getOrUndefined(resp)?.url, "https://app.test/back")
        assert.strictEqual(Option.getOrUndefined(resp)?.status, 200)
        assert.strictEqual(yield* Page.url, "https://app.test/back")
      }).pipe(Page.withIsolated(), Effect.provide(mock.layer))
    }))
})
