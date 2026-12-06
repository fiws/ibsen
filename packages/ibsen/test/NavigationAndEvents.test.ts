import {
  Browser,
  BrowserContext,
  Chromium,
  Dialog,
  Download,
  Frame,
  Intercept,
  Keyboard,
  Locator,
  Mouse,
  Page
} from "ibsen"
import { assert, describe, it } from "@effect/vitest"
import {
  Context,
  Deferred,
  Duration,
  Effect,
  Exit,
  Fiber,
  Layer,
  Logger,
  Option,
  Redacted,
  References,
  Scope,
  Stream
} from "effect"
import { CdpError } from "@ibsen/cdp"
import * as TestClock from "effect/testing/TestClock"
import {
  expectBrowserReason,
  type HeldCdpReply,
  makeCdpFrameTree,
  makeControllableCdpBrowser,
  makeMockBrowser
} from "./fixtures.ts"

class PromptAnswer extends Context.Service<PromptAnswer, string>()("test/PromptAnswer") {}

describe("Navigation, Capture, Dialogs, Events & Input", () => {
  it.effect("goto returns Option<NavigationResponse> (including 404 and None for non-HTTP) and fails with NavigationError", () =>
    Effect.gen(function*() {
      const mock = yield* makeMockBrowser((cmd, pushEvent) => {
        if (cmd.method === "Page.navigate") {
          const url = String(cmd.params?.url)
          if (url.includes("dns-fail")) {
            return { result: { frameId: String(cmd.params?.frameId), errorText: "net::ERR_NAME_NOT_RESOLVED" } }
          }
          if (url === "about:blank") {
            return { result: { frameId: String(cmd.params?.frameId) } }
          }
          const status = url.includes("missing") ? 404 : 200
          const loaderId = `loader-${status}`
          const frameId = String(cmd.params?.frameId)
          queueMicrotask(() => {
            pushEvent(
              "Network.responseReceived",
              {
                requestId: "req-doc",
                loaderId,
                timestamp: 1,
                type: "Document",
                frameId,
                response: {
                  url,
                  status,
                  statusText: status === 404 ? "Not Found" : "OK",
                  headers: { "content-type": "text/html" },
                  mimeType: "text/html",
                  connectionReused: false,
                  connectionId: 1,
                  encodedDataLength: 100
                }
              },
              cmd.sessionId
            )
            pushEvent(
              "Page.lifecycleEvent",
              { frameId, loaderId, name: "DOMContentLoaded", timestamp: 2 },
              cmd.sessionId
            )
            pushEvent("Page.lifecycleEvent", { frameId, loaderId, name: "load", timestamp: 3 }, cmd.sessionId)
          })
          return { result: { frameId, loaderId } }
        }
        return undefined
      })

      yield* Effect.gen(function*() {
        const ok = yield* Page.goto("https://example.com/article", { waitUntil: "domcontentloaded" })
        if (Option.isNone(ok)) return assert.fail("expected HTTP response")
        assert.strictEqual(ok.value.status, 200)
        assert.isTrue(ok.value.ok)
        assert.strictEqual(ok.value.headers["content-type"], "text/html")

        const notFound = yield* Page.goto("https://example.com/missing", { waitUntil: "load" })
        if (Option.isNone(notFound)) return assert.fail("expected 404 HTTP response")
        assert.strictEqual(notFound.value.status, 404)
        assert.isFalse(notFound.value.ok)

        const blank = yield* Page.goto("about:blank")
        assert.isTrue(Option.isNone(blank))

        const navErr = yield* Page.goto("https://dns-fail.invalid").pipe(expectBrowserReason("NavigationError"))
        assert.strictEqual(navErr.errorText, "net::ERR_NAME_NOT_RESOLVED")
      }).pipe(Page.withIsolated(), Effect.provide(mock.layer))
    }))

  it.effect("Dialog.layer, layerAutoAccept, layerAutoDismiss, withHandler, withAutoAccept, and withAutoDismiss manage dialogs cleanly", () =>
    Effect.gen(function*() {
      const decisions: Array<Record<string, unknown>> = []
      let waitTarget = 0
      let waitDeferred = yield* Deferred.make<void>()

      const mock = yield* makeMockBrowser((cmd) => {
        if (cmd.method === "Page.handleJavaScriptDialog") {
          decisions.push(cmd.params ?? {})
          if (decisions.length >= waitTarget) {
            Deferred.doneUnsafe(waitDeferred, Effect.void)
          }
          return { result: {} }
        }
        return undefined
      })

      const triggerDialog = Effect.fnUntraced(function*(
        sessionId: string | undefined,
        type: "alert" | "confirm" | "prompt",
        message: string
      ) {
        waitTarget = decisions.length + 1
        waitDeferred = yield* Deferred.make<void>()
        mock.pushEvent(
          "Page.javascriptDialogOpening",
          { url: "https://example.com", message, type, defaultPrompt: "" },
          sessionId
        )
        yield* Deferred.await(waitDeferred)
      })

      assert.isTrue(Dialog.isDialogAction(Dialog.dismiss))
      assert.isTrue(Dialog.isDialogAction(Dialog.accept()))
      assert.isTrue(Dialog.isDialogAction(Dialog.accept(Redacted.make("secret"))))

      yield* Effect.gen(function*() {
        const pageId = yield* Page.id
        const sessionId = mock.sessionForTarget(pageId)

        // 1. Dialog.layer with ambient R service
        yield* triggerDialog(sessionId, "prompt", "Who?").pipe(
          Effect.provide(
            Dialog.layer((dialog) =>
              dialog.type === "prompt"
                ? Effect.map(PromptAnswer, (ans) => Dialog.accept(Redacted.make(ans)))
                : Dialog.dismiss
            )
          )
        )

        // 2. Dialog.layerAutoAccept(promptText?)
        yield* triggerDialog(sessionId, "prompt", "Auto?").pipe(
          Effect.provide(Dialog.layerAutoAccept("layer-accepted"))
        )

        // 3. Dialog.layerAutoDismiss (even overriding outer auto-accept)
        yield* triggerDialog(sessionId, "confirm", "Cancel?").pipe(
          Effect.provide(Dialog.layerAutoDismiss),
          Dialog.withAutoAccept("outer")
        )

        // 4. Dialog.withHandler survives handler defects by dismissing and handling subsequent dialogs
        yield* Effect.gen(function*() {
          yield* triggerDialog(sessionId, "alert", "boom")
          yield* triggerDialog(sessionId, "prompt", "after-boom")
        }).pipe(
          Dialog.withHandler((dialog) => {
            if (dialog.message === "boom") {
              throw new Error("buggy handler")
            }
            return Dialog.accept("recovered")
          })
        )

        // 5. Dialog.withAutoAccept (both data-last & data-first) and Dialog.withAutoDismiss
        yield* triggerDialog(sessionId, "prompt", "Accept1").pipe(Dialog.withAutoAccept("with-answer"))
        yield* Dialog.withAutoAccept(triggerDialog(sessionId, "confirm", "Accept2"))
        yield* triggerDialog(sessionId, "confirm", "Dismiss1").pipe(
          Dialog.withAutoDismiss,
          Dialog.withAutoAccept("outer-ignored")
        )

        // 6. Outside all handlers, dialogs auto-dismiss
        yield* triggerDialog(sessionId, "alert", "Unhandled")

        assert.deepStrictEqual(decisions, [
          { accept: true, promptText: "effect" },
          { accept: true, promptText: "layer-accepted" },
          { accept: false },
          { accept: false },
          { accept: true, promptText: "recovered" },
          { accept: true, promptText: "with-answer" },
          { accept: true },
          { accept: false },
          { accept: false }
        ])
      }).pipe(
        Page.withIsolated(),
        Effect.provideService(PromptAnswer, "effect"),
        Effect.provide(mock.layer)
      )
    }))

  it.effect("streams console, pageError, request, response with lazy body, and popup via Page.subscribe(kind)", () =>
    Effect.gen(function*() {
      const mock = yield* makeMockBrowser((cmd) => {
        if (cmd.method === "Network.getResponseBody") {
          return { result: { body: "{\"hello\":\"world\"}", base64Encoded: false } }
        }
        return undefined
      })

      yield* Effect.gen(function*() {
        const ctxId = yield* BrowserContext.id
        const pageId = yield* Page.id
        const sessionId = mock.sessionForTarget(pageId)

        const consoleStream = yield* Page.subscribe("console")
        const errorStream = yield* Page.subscribe("pageError")
        const requestStream = yield* Page.subscribe("request")
        const responseStream = yield* Page.subscribe("response")
        const popupStream = yield* Page.subscribe("popup")

        mock.pushEvent(
          "Network.requestWillBeSent",
          {
            requestId: "r-1",
            loaderId: "l-1",
            documentURL: "https://example.com",
            request: { url: "https://api.example.com/data", method: "GET", headers: {} },
            timestamp: 9,
            wallTime: 9,
            initiator: { type: "script" },
            type: "XHR",
            frameId: pageId
          },
          sessionId
        )

        mock.pushEvent(
          "Runtime.consoleAPICalled",
          {
            type: "log",
            args: [{ type: "string", value: "hi" }, { type: "number", value: 42 }],
            executionContextId: 1,
            timestamp: 10
          },
          sessionId
        )
        mock.pushEvent(
          "Runtime.exceptionThrown",
          {
            timestamp: 11,
            exceptionDetails: {
              exceptionId: 1,
              text: "Uncaught",
              lineNumber: 1,
              columnNumber: 2,
              exception: { type: "object", description: "TypeError: boom" }
            }
          },
          sessionId
        )
        mock.pushEvent(
          "Network.responseReceived",
          {
            requestId: "r-1",
            loaderId: "l-1",
            timestamp: 12,
            type: "Fetch",
            response: {
              url: "https://api.example.com/data",
              status: 200,
              statusText: "OK",
              headers: { "content-type": "application/json" },
              mimeType: "application/json",
              connectionReused: false,
              connectionId: 1,
              encodedDataLength: 17
            }
          },
          sessionId
        )
        mock.pushEvent("Target.targetCreated", {
          targetInfo: {
            targetId: "popup-target-1",
            type: "page",
            title: "Popup",
            url: "https://example.com/popup",
            attached: false,
            openerId: pageId,
            browserContextId: ctxId
          }
        })

        const logMsg = yield* Stream.runHead(consoleStream)
        if (Option.isNone(logMsg)) return assert.fail("expected console message")
        assert.strictEqual(logMsg.value.text, "hi 42")

        const errMsg = yield* Stream.runHead(errorStream)
        if (Option.isNone(errMsg)) return assert.fail("expected page error")
        assert.strictEqual(errMsg.value.message, "TypeError: boom")

        const req = yield* Stream.runHead(requestStream)
        if (Option.isNone(req)) return assert.fail("expected request")
        assert.strictEqual(req.value.resourceType, "xhr")

        const resp = yield* Stream.runHead(responseStream)
        if (Option.isNone(resp)) return assert.fail("expected response")
        const bodyBytes = yield* resp.value.body
        assert.strictEqual(new TextDecoder().decode(bodyBytes), "{\"hello\":\"world\"}")

        const popup = yield* Stream.runHead(popupStream)
        if (Option.isNone(popup)) return assert.fail("expected popup")
        const popupId = yield* Page.id.pipe(Page.withPage(popup.value))
        assert.strictEqual(popupId, "popup-target-1")
      }).pipe(Page.withNew, BrowserContext.withNew(), Effect.provide(mock.layer))
    }))

  it.effect("Page.expectEvent subscribes eagerly, filters via predicate/refinement, respects DefaultTimeout, and propagates trigger failure", () =>
    Effect.gen(function*() {
      const mock = yield* makeMockBrowser()

      yield* Effect.gen(function*() {
        const pageId = yield* Page.id
        const sessionId = mock.sessionForTarget(pageId)

        // 1. Eager subscription + Predicate.Refinement narrowing
        const isWarn = (
          msg: Page.ConsoleMessage
        ): msg is Page.ConsoleMessage & { readonly type: "warning" } => msg.type === "warning"

        const matched = yield* Effect.sync(() => {
          // Emitted synchronously inside trigger to prove subscription happened before trigger ran
          mock.pushEvent(
            "Runtime.consoleAPICalled",
            { type: "log", args: [{ type: "string", value: "ignored" }], executionContextId: 1, timestamp: 1 },
            sessionId
          )
          mock.pushEvent(
            "Runtime.consoleAPICalled",
            { type: "warning", args: [{ type: "string", value: "matched-warn" }], executionContextId: 1, timestamp: 2 },
            sessionId
          )
        }).pipe(Page.expectEvent("console", isWarn))

        assert.strictEqual(matched.type, "warning")
        assert.strictEqual(matched.text, "matched-warn")

        // 2. Trigger failure cancels subscription and propagates typed trigger error
        const triggerErr = yield* Effect.fail("trigger-failed" as const).pipe(
          Page.expectEvent("console"),
          Effect.flip
        )
        assert.strictEqual(triggerErr, "trigger-failed")

        // 3. Respects Browser.DefaultTimeout
        const timeoutFiber = yield* Effect.void.pipe(
          Page.expectEvent("console"),
          Browser.withDefaultTimeout("50 millis"),
          Effect.forkChild
        )
        yield* TestClock.adjust("60 millis")
        const timeoutReason = yield* Fiber.join(timeoutFiber).pipe(expectBrowserReason("TimeoutError"))
        assert.include(timeoutReason.operation, "expectEvent")
      }).pipe(Page.withIsolated(), Effect.provide(mock.layer))
    }))

  it.effect("Page.failOnPageError races uncaught exceptions with default EvaluationError or custom onError", () =>
    Effect.gen(function*() {
      const mock = yield* makeMockBrowser()

      yield* Effect.gen(function*() {
        const pageId = yield* Page.id
        const sessionId = mock.sessionForTarget(pageId)

        // Clean execution succeeds normally
        const ok = yield* Effect.succeed("clean").pipe(Page.failOnPageError())
        assert.strictEqual(ok, "clean")

        // Uncaught pageError interrupts in-flight effect and fails with EvaluationError
        const evalReason = yield* Effect.gen(function*() {
          mock.pushEvent(
            "Runtime.exceptionThrown",
            {
              timestamp: 1,
              exceptionDetails: {
                exceptionId: 1,
                text: "Uncaught",
                lineNumber: 0,
                columnNumber: 0,
                exception: { type: "object", description: "ReferenceError: nope" }
              }
            },
            sessionId
          )
          return yield* Effect.never
        }).pipe(Page.failOnPageError(), expectBrowserReason("EvaluationError"))
        assert.strictEqual(evalReason.text, "ReferenceError: nope")

        // Custom onError maps PageErrorEvent to custom error type
        const customErr = yield* Effect.gen(function*() {
          mock.pushEvent(
            "Runtime.exceptionThrown",
            {
              timestamp: 2,
              exceptionDetails: {
                exceptionId: 2,
                text: "Uncaught",
                lineNumber: 0,
                columnNumber: 0,
                exception: { type: "object", description: "SyntaxError: bad" }
              }
            },
            sessionId
          )
          return yield* Effect.never
        }).pipe(
          Page.failOnPageError((ev) => ({ _tag: "CustomPageCrash" as const, msg: ev.message })),
          Effect.flip
        )
        assert.deepStrictEqual(customErr, { _tag: "CustomPageCrash", msg: "SyntaxError: bad" })
      }).pipe(Page.withIsolated(), Effect.provide(mock.layer))
    }))

  it.effect("Page.layerOnEvent and Page.layerConsoleLogger handle console events and stop on scope close", () =>
    Effect.gen(function*() {
      const mock = yield* makeMockBrowser()
      const capturedEvents: Array<string> = []
      const loggedEntries: Array<{ readonly level: string; readonly message: unknown }> = []
      const twoEvents = yield* Deferred.make<void>()
      const fourLogs = yield* Deferred.make<void>()

      const testLogger = Logger.make<unknown, void>((opts) => {
        const text = Array.isArray(opts.message) ? opts.message.join(" ") : String(opts.message)
        if (text.startsWith("console-")) {
          loggedEntries.push({ level: opts.logLevel, message: text })
          if (loggedEntries.length >= 4) Deferred.doneUnsafe(fourLogs, Effect.void)
        }
      })

      yield* Effect.gen(function*() {
        const pageId = yield* Page.id
        const sessionId = mock.sessionForTarget(pageId)

        // Page.layerOnEvent
        yield* Effect.gen(function*() {
          mock.pushEvent(
            "Runtime.consoleAPICalled",
            { type: "log", args: [{ type: "string", value: "ev-1" }], executionContextId: 1, timestamp: 1 },
            sessionId
          )
          mock.pushEvent(
            "Runtime.consoleAPICalled",
            { type: "log", args: [{ type: "string", value: "ev-2" }], executionContextId: 1, timestamp: 2 },
            sessionId
          )
          yield* Deferred.await(twoEvents)
        }).pipe(
          Effect.provide(
            Page.layerOnEvent("console", (msg) =>
              Effect.sync(() => {
                capturedEvents.push(msg.text)
                if (capturedEvents.length >= 2) Deferred.doneUnsafe(twoEvents, Effect.void)
              }))
          )
        )

        // Event after layerOnEvent scope closed is not collected
        mock.pushEvent(
          "Runtime.consoleAPICalled",
          { type: "log", args: [{ type: "string", value: "ev-after" }], executionContextId: 1, timestamp: 3 },
          sessionId
        )
        yield* Effect.yieldNow
        assert.deepStrictEqual(capturedEvents, ["ev-1", "ev-2"])

        // Page.layerConsoleLogger forwards error, warning, debug, and info levels
        yield* Effect.gen(function*() {
          for (
            const [type, msg] of [["error", "console-err"], ["warning", "console-warn"], ["debug", "console-dbg"], [
              "log",
              "console-info"
            ]] as const
          ) {
            mock.pushEvent(
              "Runtime.consoleAPICalled",
              { type, args: [{ type: "string", value: msg }], executionContextId: 1, timestamp: 4 },
              sessionId
            )
          }
          yield* Deferred.await(fourLogs)
        }).pipe(
          Effect.provide(Page.layerConsoleLogger),
          Effect.provide(Logger.layer([testLogger])),
          Effect.provideService(References.MinimumLogLevel, "Debug")
        )

        assert.deepStrictEqual(loggedEntries, [
          { level: "Error", message: "console-err" },
          { level: "Warn", message: "console-warn" },
          { level: "Debug", message: "console-dbg" },
          { level: "Info", message: "console-info" }
        ])
      }).pipe(Page.withIsolated(), Effect.provide(mock.layer))
    }))

  it.effect("Page.withPopup and Page.layerOnPopup co-provide popup Page | Frame and close popups cleanly", () =>
    Effect.gen(function*() {
      const mock = yield* makeMockBrowser()

      yield* Effect.gen(function*() {
        const ctxId = yield* BrowserContext.id
        const pageId = yield* Page.id

        // 1. Page.withPopup eagerly subscribes, binds popup Page | Frame, and closes popup on exit
        const popupInfo = yield* Effect.sync(() => {
          mock.pushEvent("Target.targetCreated", {
            targetInfo: {
              targetId: "popup-with-1",
              type: "page",
              title: "Popup 1",
              url: "https://example.com/popup-1",
              attached: false,
              openerId: pageId,
              browserContextId: ctxId
            }
          })
        }).pipe(
          Page.withPopup(
            Effect.gen(function*() {
              const pId = yield* Page.id
              const fId = yield* Frame.id
              return { pId, fId }
            })
          )
        )

        assert.deepStrictEqual(popupInfo, { pId: "popup-with-1", fId: "popup-with-1" })
        const closeCmd = (yield* mock.sentCommands).find(
          (c) => c.method === "Target.closeTarget" && c.params?.targetId === "popup-with-1"
        )
        assert.isDefined(closeCmd)

        // 2. Page.layerOnPopup handles background popups with Page | Frame bound
        const seenPopup = yield* Deferred.make<{ readonly pId: string; readonly fId: string }>()
        yield* Effect.gen(function*() {
          mock.pushEvent("Target.targetCreated", {
            targetInfo: {
              targetId: "popup-layer-2",
              type: "page",
              title: "Popup 2",
              url: "https://example.com/popup-2",
              attached: false,
              openerId: pageId,
              browserContextId: ctxId
            }
          })
          const result = yield* Deferred.await(seenPopup)
          assert.deepStrictEqual(result, { pId: "popup-layer-2", fId: "popup-layer-2" })
        }).pipe(
          Effect.provide(
            Page.layerOnPopup(
              Effect.gen(function*() {
                const pId = yield* Page.id
                const fId = yield* Frame.id
                yield* Deferred.succeed(seenPopup, { pId, fId })
              })
            )
          )
        )
      }).pipe(Page.withNew, BrowserContext.withNew(), Effect.provide(mock.layer))
    }))

  it.effect("captures screenshot/pdf and removes scoped init scripts via Page.layerInitScript and Page.withInitScript", () =>
    Effect.gen(function*() {
      const mock = yield* makeMockBrowser()

      yield* Effect.gen(function*() {
        yield* Effect.gen(function*() {
          const png = yield* Page.screenshot({ omitBackground: true })
          assert.isAbove(png.byteLength, 0)

          const pdf = yield* Page.pdf({ printBackground: true })
          assert.isAbove(pdf.byteLength, 0)
        }).pipe(
          Effect.provide(
            Page.layerInitScript((flag: boolean) => {
              void flag
            }, true)
          )
        )

        // Verify layerInitScript removed its script on exit
        assert.strictEqual(
          (yield* mock.sentCommands).filter((c) => c.method === "Page.removeScriptToEvaluateOnNewDocument").length,
          1
        )

        // Page.withInitScript scopes init script to single effect
        yield* Effect.void.pipe(
          Page.withInitScript((n: number) => {
            void n
          }, 7)
        )
        assert.strictEqual(
          (yield* mock.sentCommands).filter((c) => c.method === "Page.removeScriptToEvaluateOnNewDocument").length,
          2
        )
      }).pipe(Page.withIsolated(), Effect.provide(mock.layer))

      const cmds = yield* mock.sentCommands
      assert.strictEqual(cmds.filter((c) => c.method === "Page.addScriptToEvaluateOnNewDocument").length, 2)
      const bgOverrides = cmds.filter((c) => c.method === "Emulation.setDefaultBackgroundColorOverride")
      assert.strictEqual(bgOverrides.length, 2)
    }))

  it.effect("serializes concurrent omitBackground screenshots so background overrides never interleave", () =>
    Effect.gen(function*() {
      const mock = yield* makeMockBrowser()

      yield* Effect.all(
        [
          Page.screenshot({ omitBackground: true }),
          Page.screenshot({ omitBackground: true })
        ],
        { concurrency: "unbounded" }
      ).pipe(Page.withIsolated(), Effect.provide(mock.layer))

      const cmds = yield* mock.sentCommands
      const relevant = cmds
        .filter((c) =>
          c.method === "Emulation.setDefaultBackgroundColorOverride" || c.method === "Page.captureScreenshot"
        )
        .map((c) =>
          c.method === "Page.captureScreenshot"
            ? "capture"
            : c.params?.color !== undefined
            ? "override"
            : "reset"
        )
      assert.deepStrictEqual(relevant, ["override", "capture", "reset", "override", "capture", "reset"])
    }))

  it.effect("reload and history navigation subscribe eagerly before sending CDP commands", () =>
    Effect.gen(function*() {
      let activeFrameId = ""
      const mock = yield* makeMockBrowser((cmd, pushEvent) => {
        if (cmd.method === "Page.getNavigationHistory") {
          return {
            result: {
              currentIndex: 1,
              entries: [
                {
                  id: 10,
                  url: "https://example.com/prev",
                  userTypedURL: "https://example.com/prev",
                  title: "Prev",
                  transitionType: "link"
                },
                {
                  id: 11,
                  url: "https://example.com/cur",
                  userTypedURL: "https://example.com/cur",
                  title: "Cur",
                  transitionType: "link"
                },
                {
                  id: 12,
                  url: "https://example.com/next",
                  userTypedURL: "https://example.com/next",
                  title: "Next",
                  transitionType: "link"
                }
              ]
            }
          }
        }
        if (cmd.method === "Page.reload" || cmd.method === "Page.navigateToHistoryEntry") {
          const url = cmd.method === "Page.reload"
            ? "https://example.com/cur"
            : cmd.params?.entryId === 10
            ? "https://example.com/prev"
            : "https://example.com/next"
          pushEvent(
            "Network.responseReceived",
            {
              requestId: "req-nav",
              loaderId: "loader-nav",
              timestamp: 1,
              type: "Document",
              frameId: activeFrameId,
              response: {
                url,
                status: 200,
                statusText: "OK",
                headers: { "content-type": "text/html" },
                mimeType: "text/html",
                connectionReused: false,
                connectionId: 1,
                encodedDataLength: 50
              }
            },
            cmd.sessionId
          )
          pushEvent(
            "Page.lifecycleEvent",
            { frameId: activeFrameId, loaderId: "loader-nav", name: "load", timestamp: 2 },
            cmd.sessionId
          )
          return { result: {} }
        }
        return undefined
      })

      yield* Effect.gen(function*() {
        activeFrameId = yield* Page.id

        const reloaded = yield* Page.reload()
        if (Option.isNone(reloaded)) return assert.fail("expected reload response")
        assert.strictEqual(reloaded.value.url, "https://example.com/cur")

        const back = yield* Page.goBack()
        if (Option.isNone(back)) return assert.fail("expected goBack response")
        assert.strictEqual(back.value.url, "https://example.com/prev")

        const forward = yield* Page.goForward()
        if (Option.isNone(forward)) return assert.fail("expected goForward response")
        assert.strictEqual(forward.value.url, "https://example.com/next")
      }).pipe(Page.withIsolated(), Effect.provide(mock.layer))
    }))

  it.effect("addInitScript safely serializes special JS values, includes __name guard, and rejects circular args", () =>
    Effect.gen(function*() {
      const addedSources: Array<string> = []
      const mock = yield* makeMockBrowser((cmd) => {
        if (cmd.method === "Page.addScriptToEvaluateOnNewDocument") {
          addedSources.push(String(cmd.params?.source ?? ""))
        }
        return undefined
      })

      yield* Effect.gen(function*() {
        yield* Effect.void.pipe(
          Page.withInitScript(
            (a: undefined, b: number, c: number, d: number, e: bigint) => {
              void a
              void b
              void c
              void d
              void e
            },
            undefined,
            Number.NaN,
            Infinity,
            -0,
            42n
          )
        )

        assert.strictEqual(addedSources.length, 1)
        assert.include(addedSources[0], "const __name = (target) => target;")
        assert.include(addedSources[0], "(undefined,NaN,Infinity,-0,42n)")

        const circular: Record<string, unknown> = {}
        circular.self = circular
        const err = yield* Effect.void.pipe(
          Page.withInitScript((val: unknown) => {
            void val
          }, circular),
          expectBrowserReason("EvaluationError")
        )
        assert.include(err.message, "circular")
      }).pipe(Page.withIsolated(), Effect.provide(mock.layer))
    }))

  it.effect("surfaces malformed base64 payloads from screenshot and pdf as typed BrowserError", () =>
    Effect.gen(function*() {
      const mock = yield* makeMockBrowser((cmd) => {
        if (cmd.method === "Page.captureScreenshot" || cmd.method === "Page.printToPDF") {
          return { result: { data: "not!valid!base64" } }
        }
        return undefined
      })

      yield* Effect.gen(function*() {
        const ssErr = yield* Page.screenshot().pipe(expectBrowserReason("ProtocolError"))
        assert.strictEqual(ssErr.method, "Page.captureScreenshot")
        assert.include(ssErr.message, "Page.captureScreenshot")

        const pdfErr = yield* Page.pdf().pipe(expectBrowserReason("ProtocolError"))
        assert.strictEqual(pdfErr.method, "Page.printToPDF")
        assert.include(pdfErr.message, "Page.printToPDF")
      }).pipe(Page.withIsolated(), Effect.provide(mock.layer))
    }))

  it.effect("populates pre-existing childFrames from getFrameTree, supports Frame.inChild, and ignores unfiltered loadEventFired on child frames", () =>
    Effect.gen(function*() {
      const mock = yield* makeMockBrowser((cmd) => {
        if (cmd.method === "Page.getFrameTree") {
          return {
            result: {
              frameTree: {
                frame: {
                  id: "frame-main",
                  loaderId: "loader-1",
                  url: "https://example.com",
                  name: "",
                  domainAndRegistry: "example.com",
                  securityOrigin: "https://example.com",
                  mimeType: "text/html",
                  secureContextType: "Secure",
                  crossOriginIsolatedContextType: "NotIsolated",
                  gatedAPIFeatures: []
                },
                childFrames: [
                  {
                    frame: {
                      id: "frame-child",
                      parentId: "frame-main",
                      loaderId: "loader-2",
                      url: "https://example.com/embed",
                      name: "embed",
                      domainAndRegistry: "example.com",
                      securityOrigin: "https://example.com",
                      mimeType: "text/html",
                      secureContextType: "Secure",
                      crossOriginIsolatedContextType: "NotIsolated",
                      gatedAPIFeatures: []
                    }
                  }
                ]
              }
            }
          }
        }
        return undefined
      })

      yield* Effect.gen(function*() {
        const allFrames = yield* Page.frames
        assert.deepStrictEqual(allFrames.map((f) => f.id), ["frame-main", "frame-child"])

        const children = yield* Frame.children
        assert.strictEqual(children.length, 1)
        assert.strictEqual(children[0].url, "https://example.com/embed")
        assert.strictEqual(children[0].name, "embed")

        const sessionId = (yield* Chromium.cdpSession).sessionId

        // Frame.inChild("embed") ignores main-frame loadEventFired and waits for child's lifecycleEvent
        const loadFiber = yield* Frame.waitForLoadState("load").pipe(
          Frame.inChild("embed"),
          Effect.forkChild
        )
        yield* Effect.yieldNow
        mock.pushEvent("Page.loadEventFired", { timestamp: 1 }, sessionId)
        mock.pushEvent(
          "Page.lifecycleEvent",
          { frameId: "frame-main", loaderId: "loader-1", name: "load", timestamp: 2 },
          sessionId
        )
        yield* Effect.yieldNow
        assert.isUndefined(loadFiber.pollUnsafe())

        mock.pushEvent(
          "Page.lifecycleEvent",
          { frameId: "frame-child", loaderId: "loader-2", name: "load", timestamp: 3 },
          sessionId
        )
        yield* Fiber.join(loadFiber)
      }).pipe(Page.withIsolated(), Effect.provide(mock.layer))
    }))

  it.effect("CDP Page.subscribe('popup') preserves multiple buffered popups across sequential Stream.runHead reads", () =>
    Effect.gen(function*() {
      const mock = yield* makeMockBrowser()

      yield* Effect.gen(function*() {
        const ctxId = yield* BrowserContext.id
        const pageId = yield* Page.id
        const popupStream = yield* Page.subscribe("popup")

        mock.pushEvent("Target.targetCreated", {
          targetInfo: {
            targetId: "popup-a",
            type: "page",
            title: "A",
            url: "https://example.com/a",
            attached: false,
            openerId: pageId,
            browserContextId: ctxId
          }
        })
        mock.pushEvent("Target.targetCreated", {
          targetInfo: {
            targetId: "popup-b",
            type: "page",
            title: "B",
            url: "https://example.com/b",
            attached: false,
            openerId: pageId,
            browserContextId: ctxId
          }
        })

        yield* Effect.yieldNow
        yield* Effect.yieldNow

        const first = yield* Stream.runHead(popupStream)
        const second = yield* Stream.runHead(popupStream)
        assert.isTrue(Option.isSome(first))
        assert.isTrue(Option.isSome(second))
        if (Option.isSome(first) && Option.isSome(second)) {
          assert.strictEqual(yield* Page.id.pipe(Page.withPage(first.value)), "popup-a")
          assert.strictEqual(yield* Page.id.pipe(Page.withPage(second.value)), "popup-b")
        }
      }).pipe(Page.withNew, BrowserContext.withNew(), Effect.provide(mock.layer))
    }))

  it.effect("CDP waitForLoadState checks readyState accurately and does not fall back to main frame for child frames", () =>
    Effect.gen(function*() {
      let mainReadyState = "complete"
      const mock = yield* makeMockBrowser((cmd) => {
        if (cmd.method === "Page.getFrameTree") {
          return {
            result: {
              frameTree: {
                frame: {
                  id: "target-1",
                  loaderId: "loader-init",
                  url: "https://example.com",
                  domainAndRegistry: "",
                  securityOrigin: "https://example.com",
                  mimeType: "text/html",
                  secureContextType: "Secure",
                  crossOriginIsolatedContextType: "NotIsolated",
                  gatedAPIFeatures: []
                },
                childFrames: [{
                  frame: {
                    id: "child-frame-1",
                    parentId: "target-1",
                    loaderId: "loader-child",
                    url: "https://example.com/embed",
                    domainAndRegistry: "",
                    securityOrigin: "https://example.com",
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
        if (cmd.method === "Runtime.callFunctionOn") {
          const decl = String(cmd.params?.functionDeclaration ?? "")
          if (decl.includes("document.readyState")) {
            if (cmd.params?.executionContextId === 42) {
              return { error: { code: -32000, message: "Cannot find context with specified id" } }
            }
            return { result: { result: { type: "string", value: mainReadyState } } }
          }
        }
        return undefined
      })

      yield* Effect.gen(function*() {
        const pageId = yield* Page.id
        const sessionId = mock.sessionForTarget(pageId)

        yield* Page.waitForLoadState("load")
        yield* Page.waitForLoadState("domcontentloaded")

        mock.pushEvent(
          "Runtime.executionContextCreated",
          {
            context: {
              id: 42,
              origin: "https://example.com",
              name: "",
              auxData: { frameId: "child-frame-1", isDefault: true }
            }
          },
          sessionId
        )
        yield* Effect.yieldNow

        const childLoadFiber = yield* Frame.waitForLoadState("load").pipe(
          Frame.inChild(0),
          Effect.forkChild
        )
        yield* Effect.yieldNow
        yield* Effect.yieldNow
        assert.isUndefined(childLoadFiber.pollUnsafe())
        mock.pushEvent(
          "Page.lifecycleEvent",
          { frameId: "child-frame-1", loaderId: "loader-child", name: "load", timestamp: 1 },
          sessionId
        )
        yield* Fiber.join(childLoadFiber)

        // Second waitForLoadState on child must not reuse the evicted stale executionContextId 42
        const childSecondFiber = yield* Frame.waitForLoadState("load").pipe(
          Frame.inChild(0),
          Effect.forkChild
        )
        yield* Effect.yieldNow
        assert.isUndefined(childSecondFiber.pollUnsafe())
        mock.pushEvent(
          "Page.lifecycleEvent",
          { frameId: "child-frame-1", loaderId: "loader-child", name: "load", timestamp: 2 },
          sessionId
        )
        yield* Fiber.join(childSecondFiber)

        const cmds = yield* mock.sentCommands
        const staleCtxCalls = cmds.filter(
          (c) => c.method === "Runtime.callFunctionOn" && c.params?.executionContextId === 42
        )
        assert.strictEqual(staleCtxCalls.length, 1)

        // "interactive" satisfies domcontentloaded immediately, but waits for "load"
        mainReadyState = "interactive"
        yield* Page.waitForLoadState("domcontentloaded")
        const loadFiber = yield* Page.waitForLoadState("load").pipe(Effect.forkChild)
        yield* Effect.yieldNow
        yield* Effect.yieldNow
        assert.isUndefined(loadFiber.pollUnsafe())
        mock.pushEvent(
          "Page.lifecycleEvent",
          { frameId: pageId, loaderId: "loader-init", name: "load", timestamp: 3 },
          sessionId
        )
        yield* Fiber.join(loadFiber)
      }).pipe(Page.withIsolated(), Effect.provide(mock.layer))
    }))

  it.effect("Keyboard.withHeld and Keyboard.shortcut guarantee modifier release in reverse order even on failure", () =>
    Effect.gen(function*() {
      const mock = yield* makeMockBrowser()

      yield* Effect.gen(function*() {
        // Keyboard.withHeld releases Shift even when body fails
        const failExit = yield* Effect.exit(
          Effect.fail("body-err" as const).pipe(Keyboard.withHeld("Shift"))
        )
        assert.isTrue(Exit.isFailure(failExit))

        // Keyboard.shortcut presses Control down, Shift down, a down+up, Shift up, Control up
        yield* Keyboard.shortcut("Control", "Shift", "a")
      }).pipe(Page.withIsolated(), Effect.provide(mock.layer))

      const keyEvents = (yield* mock.sentCommands)
        .filter((c) => c.method === "Input.dispatchKeyEvent")
        .map((c) => `${c.params?.type}:${c.params?.key}`)

      assert.deepStrictEqual(keyEvents, [
        "rawKeyDown:Shift",
        "keyUp:Shift",
        "rawKeyDown:Control",
        "rawKeyDown:Shift",
        "keyDown:A",
        "keyUp:A",
        "keyUp:Shift",
        "keyUp:Control"
      ])
    }))

  it.effect("Mouse.down/up/wheel read coordinates lazily, Mouse.withButtonDown releases on failure, and Mouse.drag supports Point and Locator endpoints", () =>
    Effect.gen(function*() {
      const mock = yield* makeMockBrowser((cmd) => {
        if (cmd.method === "Runtime.callFunctionOn") {
          const decl = String(cmd.params?.functionDeclaration ?? "")
          const spec = (cmd.params?.arguments as Array<{ readonly value?: { readonly selector?: string } }> | undefined)
            ?.[0]?.value
          if (decl.includes("getBoundingClientRect")) {
            const box = spec?.selector === "#source"
              ? { x: 10, y: 20, width: 40, height: 20 } // center: (30, 30)
              : { x: 200, y: 100, width: 60, height: 40 } // center: (230, 120)
            return { result: { result: { type: "object", value: { status: "ok", value: box } } } }
          }
          if (decl.includes("scrollIntoView")) {
            return { result: { result: { type: "object", value: { status: "ok", value: undefined } } } }
          }
        }
        return undefined
      })

      const lazyMouseSeq = Mouse.move(120, 240).pipe(
        Effect.andThen(Mouse.down()),
        Effect.andThen(Mouse.up()),
        Effect.andThen(Mouse.wheel(0, 80))
      )

      yield* Effect.gen(function*() {
        yield* lazyMouseSeq

        // Mouse.withButtonDown releases button even when body fails
        const failExit = yield* Effect.exit(
          Mouse.move(150, 260).pipe(
            Effect.andThen(Effect.fail("drag-abort" as const)),
            Mouse.withButtonDown({ button: "right" })
          )
        )
        assert.isTrue(Exit.isFailure(failExit))

        // Mouse.drag with Point -> Point
        yield* Mouse.drag({ x: 10, y: 15 }, { x: 50, y: 55 }, { steps: 2 })

        // Mouse.drag with Locator -> Locator (resolves element centers via Frame)
        yield* Mouse.drag(Locator.css("#source"), Locator.css("#target"))
      }).pipe(Page.withIsolated(), Effect.provide(mock.layer))

      const mouseEvents = (yield* mock.sentCommands)
        .filter((c) => c.method === "Input.dispatchMouseEvent")
        .map((c) => ({
          type: c.params?.type,
          x: c.params?.x,
          y: c.params?.y,
          button: c.params?.button
        }))

      // 1. Lazy coordinates
      assert.deepStrictEqual(mouseEvents.slice(0, 4), [
        { type: "mouseMoved", x: 120, y: 240, button: undefined },
        { type: "mousePressed", x: 120, y: 240, button: "left" },
        { type: "mouseReleased", x: 120, y: 240, button: "left" },
        { type: "mouseWheel", x: 120, y: 240, button: undefined }
      ])

      // 2. withButtonDown({ button: "right" }) pressed at (120,240), moved to (150,260), released at (150,260)
      assert.deepStrictEqual(mouseEvents.slice(4, 7), [
        { type: "mousePressed", x: 120, y: 240, button: "right" },
        { type: "mouseMoved", x: 150, y: 260, button: undefined },
        { type: "mouseReleased", x: 150, y: 260, button: "right" }
      ])

      // 3. Point -> Point drag with 2 steps
      assert.deepStrictEqual(mouseEvents.slice(7, 12), [
        { type: "mouseMoved", x: 10, y: 15, button: undefined },
        { type: "mousePressed", x: 10, y: 15, button: "left" },
        { type: "mouseMoved", x: 30, y: 35, button: undefined },
        { type: "mouseMoved", x: 50, y: 55, button: undefined },
        { type: "mouseReleased", x: 50, y: 55, button: "left" }
      ])

      // 4. Locator -> Locator drag from #source center (30, 30) to #target center (230, 120)
      assert.deepStrictEqual(mouseEvents.slice(12), [
        { type: "mouseMoved", x: 30, y: 30, button: undefined },
        { type: "mousePressed", x: 30, y: 30, button: "left" },
        { type: "mouseMoved", x: 230, y: 120, button: undefined },
        { type: "mouseReleased", x: 230, y: 120, button: "left" }
      ])
    }))

  it.effect("resolves relative URLs against ContextOptions.baseUrl in goto and waitForUrl", () =>
    Effect.gen(function*() {
      const navigatedUrls: Array<string> = []
      const mock = yield* makeMockBrowser((cmd, pushEvent) => {
        if (cmd.method === "Page.navigate") {
          const url = String(cmd.params?.url)
          const frameId = String(cmd.params?.frameId)
          navigatedUrls.push(url)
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
            pushEvent("Page.lifecycleEvent", { frameId, loaderId, name: "load", timestamp: 1 }, cmd.sessionId)
          })
          return { result: { frameId, loaderId } }
        }
        return undefined
      })

      yield* Effect.gen(function*() {
        yield* Page.goto("/alerts?tab=1")
        assert.strictEqual(yield* Page.waitForUrl("/alerts"), "http://localhost:3000/alerts?tab=1")
        assert.strictEqual(yield* Page.waitForUrl("alerts"), "http://localhost:3000/alerts?tab=1")
        // Root-relative "/" must NOT falsely match "/alerts?tab=1" via substring "/"
        const rootWait = yield* Page.waitForUrl("/").pipe(
          Browser.withDefaultTimeout("50 millis"),
          expectBrowserReason("TimeoutError"),
          Effect.forkChild
        )
        yield* TestClock.adjust("100 millis")
        yield* Fiber.join(rootWait)

        yield* Page.goto("rules/new")
        assert.strictEqual(yield* Page.waitForUrl("./rules/new"), "http://localhost:3000/app/rules/new")

        yield* Page.goto("https://other.example.com/status")
        yield* Page.goto("about:blank")
      }).pipe(
        Page.withIsolated({ baseUrl: "http://localhost:3000/app/" }),
        Effect.provide(mock.layer)
      )

      assert.deepStrictEqual(navigatedUrls, [
        "http://localhost:3000/alerts?tab=1",
        "http://localhost:3000/app/rules/new",
        "https://other.example.com/status",
        "about:blank"
      ])
    }))

  it.effect("Page.expectEvent, failOnPageError, and withPopup preserve outer Scope and withPopup respects defaultTimeout and trigger failure", () =>
    Effect.gen(function*() {
      const mock = yield* makeMockBrowser(undefined, { defaultTimeout: "50 millis" })
      const finalized: Array<string> = []

      yield* Effect.gen(function*() {
        const pageId = yield* Page.id
        const ctxId = yield* Page.context.pipe(
          Effect.flatMap((ctx) => BrowserContext.id.pipe(BrowserContext.withContext(ctx)))
        )
        const sessionId = mock.sessionForTarget(pageId)
        const outerScope = yield* Scope.make()

        // 1. expectEvent preserves caller's Scope
        const consoleEv = yield* Effect.gen(function*() {
          yield* Effect.addFinalizer(() => Effect.sync(() => finalized.push("expectEvent")))
          mock.pushEvent(
            "Runtime.consoleAPICalled",
            { type: "log", args: [{ type: "string", value: "scoped-log" }], executionContextId: 1, timestamp: 1 },
            sessionId
          )
        }).pipe(Page.expectEvent("console"), Scope.provide(outerScope))
        assert.strictEqual(consoleEv.text, "scoped-log")
        assert.deepStrictEqual(finalized, [])

        // 2. failOnPageError preserves caller's Scope
        const res = yield* Effect.gen(function*() {
          yield* Effect.addFinalizer(() => Effect.sync(() => finalized.push("failOnPageError")))
          return "ok"
        }).pipe(Page.failOnPageError(), Scope.provide(outerScope))
        assert.strictEqual(res, "ok")
        assert.deepStrictEqual(finalized, [])

        // 3. withPopup preserves caller's Scope on trigger
        const popupId = yield* Effect.gen(function*() {
          yield* Effect.addFinalizer(() => Effect.sync(() => finalized.push("withPopup")))
          mock.pushEvent("Target.targetCreated", {
            targetInfo: {
              targetId: "popup-scoped-1",
              type: "page",
              title: "Popup",
              url: "https://popup.test",
              attached: false,
              openerId: pageId,
              canAccessOpener: true,
              browserContextId: ctxId
            }
          })
        }).pipe(Page.withPopup(Page.id), Scope.provide(outerScope))
        assert.strictEqual(popupId, "popup-scoped-1")
        assert.deepStrictEqual(finalized, [])

        yield* Scope.close(outerScope, Exit.void)
        assert.deepStrictEqual(finalized, ["withPopup", "failOnPageError", "expectEvent"])

        // 4. withPopup respects pageDriver.defaultTimeout
        const timeoutFiber = yield* Effect.void.pipe(
          Page.withPopup(Page.id),
          expectBrowserReason("TimeoutError"),
          Effect.forkChild
        )
        yield* TestClock.adjust("60 millis")
        const timeoutErr = yield* Fiber.join(timeoutFiber)
        assert.strictEqual(timeoutErr.operation, "withPopup")

        // 5. withPopup eagerly interrupts listener, closes any popup opened before trigger fails, and fails immediately
        const triggerFail = yield* Effect.gen(function*() {
          mock.pushEvent("Target.targetCreated", {
            targetInfo: {
              targetId: "popup-trigger-fail",
              type: "page",
              title: "Popup Fail",
              url: "https://popup.test/fail",
              attached: false,
              openerId: pageId,
              canAccessOpener: true,
              browserContextId: ctxId
            }
          })
          // Allow the popup target to attach and enqueue on the popup channel before trigger fails
          const pageCtx = yield* Page.context
          let openIds = (yield* BrowserContext.pages.pipe(BrowserContext.withContext(pageCtx))).map((p) => p.id)
          while (!openIds.includes("popup-trigger-fail")) {
            yield* Effect.yieldNow
            openIds = (yield* BrowserContext.pages.pipe(BrowserContext.withContext(pageCtx))).map((p) => p.id)
          }
          return yield* Effect.fail("trigger-boom" as const)
        }).pipe(
          Page.withPopup(Page.id),
          Effect.flip
        )
        assert.strictEqual(triggerFail, "trigger-boom")
        const closedPopupCmd = (yield* mock.sentCommands).find(
          (c) => c.method === "Target.closeTarget" && c.params?.targetId === "popup-trigger-fail"
        )
        assert.isDefined(closedPopupCmd)

        // 6. Predicate defect in Page.expectEvent propagates immediately as a defect instead of hanging until timeout
        const defectExit = yield* Effect.sync(() => {
          mock.pushEvent(
            "Runtime.consoleAPICalled",
            { type: "log", args: [{ type: "string", value: "boom" }], executionContextId: 1, timestamp: 2 },
            sessionId
          )
        }).pipe(
          Page.expectEvent("console", () => {
            throw new Error("predicate-defect")
          }),
          Effect.exit
        )
        assert.isTrue(Exit.isFailure(defectExit))
        assert.include(String(defectExit), "predicate-defect")
      }).pipe(Page.withIsolated(), Effect.provide(mock.layer))
    }))

  it.effect("updates Page.url and Frame.url on CDP Page.navigatedWithinDocument (main frame and OOPIF) and closes OOPIFs on Page.close", () =>
    Effect.gen(function*() {
      const mock = yield* makeMockBrowser((cmd) => {
        if (cmd.method === "Page.getFrameTree") {
          if (cmd.sessionId !== undefined && cmd.sessionId === mock.sessionForTarget("oopif-1")) {
            return {
              result: {
                frameTree: {
                  frame: {
                    id: "oopif-1",
                    loaderId: "loader-oopif",
                    url: "https://embed.test/start",
                    name: "embed",
                    domainAndRegistry: "embed.test",
                    securityOrigin: "https://embed.test",
                    mimeType: "text/html",
                    secureContextType: "Secure",
                    crossOriginIsolatedContextType: "NotIsolated",
                    gatedAPIFeatures: []
                  }
                }
              }
            }
          }
          if (cmd.sessionId !== undefined && cmd.sessionId === mock.sessionForTarget("popup-oopif-host")) {
            return {
              result: {
                frameTree: {
                  frame: {
                    id: "popup-oopif-host",
                    loaderId: "loader-popup",
                    url: "https://spa.test/popup",
                    name: "",
                    domainAndRegistry: "spa.test",
                    securityOrigin: "https://spa.test",
                    mimeType: "text/html",
                    secureContextType: "Secure",
                    crossOriginIsolatedContextType: "NotIsolated",
                    gatedAPIFeatures: []
                  },
                  childFrames: [{
                    frame: {
                      id: "oopif-1",
                      parentId: "popup-oopif-host",
                      loaderId: "loader-oopif",
                      url: "https://embed.test/start",
                      name: "embed",
                      domainAndRegistry: "embed.test",
                      securityOrigin: "https://embed.test",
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
          return {
            result: {
              frameTree: {
                frame: {
                  id: "target-1",
                  loaderId: "loader-main",
                  url: "https://spa.test/home",
                  name: "",
                  domainAndRegistry: "spa.test",
                  securityOrigin: "https://spa.test",
                  mimeType: "text/html",
                  secureContextType: "Secure",
                  crossOriginIsolatedContextType: "NotIsolated",
                  gatedAPIFeatures: []
                }
              }
            }
          }
        }
        if (cmd.method === "Target.getTargets") {
          return {
            result: {
              targetInfos: [{
                targetId: "oopif-1",
                type: "iframe",
                title: "Embed",
                url: "https://embed.test/start",
                attached: false,
                canAccessOpener: false
              }]
            }
          }
        }
        if (cmd.method === "DOM.describeNode") {
          return { result: { node: { frameId: "oopif-1", localName: "iframe", nodeName: "IFRAME" } } }
        }
        if (cmd.method === "Runtime.callFunctionOn") {
          const decl = String(cmd.params?.functionDeclaration ?? "")
          if (decl.includes("return { count:")) {
            return { result: { result: { type: "object", value: { count: 1 } } } }
          }
          if (decl.includes("els.length === 1 ? els[0] : null")) {
            return { result: { result: { type: "object", objectId: "iframe-obj-1" } } }
          }
        }
        return undefined
      })

      yield* Effect.gen(function*() {
        const pageId = yield* Page.id
        const ctxId = yield* Page.context.pipe(
          Effect.flatMap((ctx) => BrowserContext.id.pipe(BrowserContext.withContext(ctx)))
        )
        const sessionId = mock.sessionForTarget(pageId)
        assert.strictEqual(yield* Page.url, "https://spa.test/home")

        // 1. Main frame same-document navigation updates Page.url & waitForUrl
        const mainWait = yield* Page.waitForUrl("#profile").pipe(Effect.forkChild)
        mock.pushEvent(
          "Page.navigatedWithinDocument",
          { frameId: pageId, url: "https://spa.test/settings#profile", navigationType: "historyApi" },
          sessionId
        )
        yield* TestClock.adjust("10 millis")
        assert.strictEqual(yield* Fiber.join(mainWait), "https://spa.test/settings#profile")
        assert.strictEqual(yield* Page.url, "https://spa.test/settings#profile")

        // 2. Open a popup containing an OOPIF, verify navigatedWithinDocument on OOPIF,
        //    and verify Page.withPopup's PageDriver.close detaches the OOPIF session immediately
        //    even while the outer context scope stays open
        let oopifSessionId: string | undefined = undefined
        yield* Effect.sync(() => {
          mock.pushEvent("Target.targetCreated", {
            targetInfo: {
              targetId: "popup-oopif-host",
              type: "page",
              title: "Popup",
              url: "https://spa.test/popup",
              attached: false,
              openerId: pageId,
              canAccessOpener: true,
              browserContextId: ctxId
            }
          })
        }).pipe(
          Page.withPopup(
            Frame.within(Locator.css("iframe#embed"))(
              Effect.gen(function*() {
                assert.strictEqual(yield* Frame.url, "https://embed.test/start")
                oopifSessionId = mock.sessionForTarget("oopif-1")
                const oopifWait = yield* Frame.waitForUrl("#step2").pipe(Effect.forkChild)
                mock.pushEvent(
                  "Page.navigatedWithinDocument",
                  { frameId: "oopif-1", url: "https://embed.test/start#step2", navigationType: "fragment" },
                  oopifSessionId
                )
                yield* TestClock.adjust("10 millis")
                assert.strictEqual(yield* Fiber.join(oopifWait), "https://embed.test/start#step2")
                assert.strictEqual(yield* Frame.url, "https://embed.test/start#step2")
              })
            )
          )
        )

        assert.isDefined(oopifSessionId)
        const detachCmd = (yield* mock.sentCommands).find(
          (c) => c.method === "Target.detachFromTarget" && c.params?.sessionId === oopifSessionId
        )
        assert.isDefined(detachCmd)
      }).pipe(Page.withIsolated(), Effect.provide(mock.layer))
    }))

  it.effect("tracks CDP held keyboard modifiers, DOM codes, punctuation VK codes, standard keys, and mouse drag buttons bitmask", () =>
    Effect.gen(function*() {
      const mock = yield* makeMockBrowser()

      yield* Effect.gen(function*() {
        // 1. DOM key code & character shortcuts track held modifiers bitmask and shiftKey consistently
        yield* Keyboard.shortcut("Control", "Shift", "KeyA")
        yield* Keyboard.shortcut("Shift", "a")
        yield* Keyboard.shortcut("Shift", ".")
        // 2. Punctuation VK codes & standard keys (F1, F12, Insert, Pause, Return, ShiftLeft, Digit1)
        yield* Keyboard.press(".")
        yield* Keyboard.press("-")
        yield* Keyboard.press("F12")
        yield* Keyboard.press("Insert")
        yield* Keyboard.press("Pause")
        yield* Keyboard.press("Return")
        yield* Keyboard.press("Digit1").pipe(Keyboard.withHeld("Alt"))
        yield* Keyboard.press("F1").pipe(Keyboard.withHeld("ShiftLeft"))

        // 3. Mouse.drag passes held buttons bitmask (1) on mouseMoved and restores 0 after release
        yield* Mouse.drag({ x: 10, y: 20 }, { x: 110, y: 120 }, { steps: 2 })
        yield* Mouse.move(200, 200)
      }).pipe(Page.withIsolated(), Effect.provide(mock.layer))

      const cmds = yield* mock.sentCommands
      const keyEvents = cmds.filter((c) => c.method === "Input.dispatchKeyEvent").map((c) => c.params ?? {})

      // Shortcut: Control down (mod 2), Shift down (mod 10), KeyA down (mod 10, vk 65, no text, unmodifiedText 'A'),
      // KeyA up (mod 10), Shift up (mod 2), Control up (mod 0)
      const shortcutDownA = keyEvents.find((e) => e.code === "KeyA" && e.type === "keyDown" && e.modifiers === 10)
      assert.isDefined(shortcutDownA)
      assert.strictEqual(shortcutDownA?.key, "A")
      assert.strictEqual(shortcutDownA?.windowsVirtualKeyCode, 65)
      assert.strictEqual(shortcutDownA?.modifiers, 10)
      assert.strictEqual(shortcutDownA?.text, undefined)
      assert.strictEqual(shortcutDownA?.unmodifiedText, "A")

      // Shift + "a" shifts to "A" with text "A" (matching Shift + "KeyA"), and Shift + "." shifts to ">"
      const shiftCharA = keyEvents.find((e) => e.code === "KeyA" && e.type === "keyDown" && e.modifiers === 8)
      assert.strictEqual(shiftCharA?.key, "A")
      assert.strictEqual(shiftCharA?.text, "A")
      assert.strictEqual(shiftCharA?.windowsVirtualKeyCode, 65)
      const shiftPeriod = keyEvents.find((e) => e.code === "Period" && e.type === "keyDown" && e.modifiers === 8)
      assert.strictEqual(shiftPeriod?.key, ">")
      assert.strictEqual(shiftPeriod?.text, ">")
      assert.strictEqual(shiftPeriod?.windowsVirtualKeyCode, 190)

      const periodDown = keyEvents.find((e) => e.key === "." && e.type === "keyDown")
      assert.strictEqual(periodDown?.code, "Period")
      assert.strictEqual(periodDown?.windowsVirtualKeyCode, 190)

      const minusDown = keyEvents.find((e) => e.key === "-" && e.type === "keyDown")
      assert.strictEqual(minusDown?.code, "Minus")
      assert.strictEqual(minusDown?.windowsVirtualKeyCode, 189)

      assert.strictEqual(keyEvents.find((e) => e.key === "F12" && e.type === "rawKeyDown")?.windowsVirtualKeyCode, 123)
      assert.strictEqual(
        keyEvents.find((e) => e.key === "Insert" && e.type === "rawKeyDown")?.windowsVirtualKeyCode,
        45
      )
      assert.strictEqual(keyEvents.find((e) => e.key === "Pause" && e.type === "rawKeyDown")?.windowsVirtualKeyCode, 19)
      const returnDown = keyEvents.find((e) => e.code === "Enter" && e.type === "keyDown")
      assert.strictEqual(returnDown?.key, "Enter")
      assert.strictEqual(returnDown?.windowsVirtualKeyCode, 13)

      const altDigit1 = keyEvents.find((e) => e.code === "Digit1" && e.type === "keyDown")
      assert.strictEqual(altDigit1?.key, "1")
      assert.strictEqual(altDigit1?.modifiers, 1)
      assert.strictEqual(altDigit1?.windowsVirtualKeyCode, 49)
      assert.strictEqual(altDigit1?.text, undefined)

      const shiftF1 = keyEvents.find((e) => e.key === "F1" && e.type === "rawKeyDown")
      assert.strictEqual(shiftF1?.modifiers, 8)
      assert.strictEqual(shiftF1?.windowsVirtualKeyCode, 112)

      const mouseMoves = cmds
        .filter((c) => c.method === "Input.dispatchMouseEvent" && c.params?.type === "mouseMoved")
        .map((c) => c.params ?? {})
      // Move to start (buttons 0), 2 drag steps (buttons 1), final move after release (buttons 0)
      assert.deepStrictEqual(mouseMoves.map((m) => m.buttons), [0, 1, 1, 0])
    }))

  it.effect("handles CDP commit response capture, pre-reply legacy load events, same-doc history navigation, and stream-end waiter settlement", () =>
    Effect.gen(function*() {
      let legacyMode = false
      const mock = yield* makeMockBrowser((cmd, pushEvent) => {
        if (cmd.method === "Page.setLifecycleEventsEnabled" && legacyMode) {
          return { error: { code: -32601, message: "not supported" } }
        }
        if (cmd.method === "Page.navigate") {
          const url = String(cmd.params?.url)
          const loaderId = `loader-${cmd.id}`
          if (url.includes("commit-resp")) {
            // Push response immediately BEFORE Page.navigate reply
            pushEvent(
              "Network.responseReceived",
              {
                requestId: "req-commit",
                loaderId,
                timestamp: 1,
                type: "Document",
                frameId: String(cmd.params?.frameId),
                response: {
                  url,
                  status: 201,
                  statusText: "Created",
                  headers: { "content-type": "text/html" },
                  mimeType: "text/html",
                  fromDiskCache: false,
                  fromServiceWorker: false
                }
              },
              cmd.sessionId
            )
            return { result: { frameId: String(cmd.params?.frameId), loaderId } }
          }
          if (url.includes("legacy-early")) {
            // Fire legacy loadEventFired BEFORE Page.navigate reply
            pushEvent("Page.loadEventFired", { timestamp: 2 }, cmd.sessionId)
            return { result: { frameId: String(cmd.params?.frameId), loaderId } }
          }
          return { result: { frameId: String(cmd.params?.frameId), loaderId } }
        }
        if (cmd.method === "Page.getNavigationHistory") {
          return {
            result: {
              currentIndex: 1,
              entries: [
                {
                  id: 10,
                  url: "https://spa.test/#one",
                  userTypedURL: "https://spa.test/#one",
                  title: "",
                  transitionType: "typed"
                },
                {
                  id: 11,
                  url: "https://spa.test/#two",
                  userTypedURL: "https://spa.test/#two",
                  title: "",
                  transitionType: "typed"
                }
              ]
            }
          }
        }
        if (cmd.method === "Page.navigateToHistoryEntry") {
          queueMicrotask(() => {
            pushEvent(
              "Page.navigatedWithinDocument",
              { frameId: "target-1", url: "https://spa.test/#one", navigationType: "historyApi" },
              cmd.sessionId
            )
          })
          return { result: {} }
        }
        return undefined
      })

      // 1. commit response capture & same-document goBack
      yield* Effect.gen(function*() {
        const res = yield* Page.goto("https://app.test/commit-resp", { waitUntil: "commit" })
        assert.isTrue(Option.isSome(res))
        assert.strictEqual(Option.getOrThrow(res).status, 201)

        const backRes = yield* Page.goBack()
        assert.isTrue(Option.isNone(backRes))
      }).pipe(Page.withIsolated(), Effect.provide(mock.layer))

      // 2. Legacy loadEventFired arriving before Page.navigate reply settles instead of hanging
      legacyMode = true
      yield* Effect.gen(function*() {
        yield* Page.goto("https://app.test/legacy-early", { waitUntil: "load" })

        // 3. waitForLoadState settles with ClosedError when CDP session detaches
        const pageId = yield* Page.id
        const sessionId = mock.sessionForTarget(pageId)
        const waitFiber = yield* Page.waitForLoadState("load").pipe(
          expectBrowserReason("ClosedError"),
          Effect.forkChild
        )
        yield* Effect.yieldNow
        mock.pushEvent("Target.detachedFromTarget", { sessionId, targetId: pageId })
        const closedErr = yield* Fiber.join(waitFiber)
        assert.strictEqual(closedErr.target, "page")
      }).pipe(Page.withIsolated(), Effect.provide(mock.layer))
    }))

  it.effect("supports CDP OOPIF discovery, dialogs, popups, events, init scripts, interception, keyboard routing, swap/recursive detach, and malformed raw events", () =>
    Effect.gen(function*() {
      let oopifAttached = false
      let oopifTargetAlive = true
      const dialogHandled = yield* Deferred.make<
        { readonly sessionId?: string | undefined; readonly accept: boolean }
      >()
      const interceptedOopif = yield* Deferred.make<
        { readonly sessionId?: string | undefined; readonly requestId: string }
      >()

      let getSessionForTarget: (targetId: string) => string | undefined = () => undefined
      const mock = yield* makeMockBrowser((cmd) => {
        if (cmd.method === "Target.getTargets") {
          return {
            result: {
              targetInfos: oopifTargetAlive
                ? [
                  {
                    targetId: "oopif-child",
                    type: "iframe",
                    title: "",
                    url: "https://oopif.test/",
                    attached: oopifAttached
                  }
                ]
                : []
            }
          }
        }
        if (cmd.method === "Target.attachToTarget" && cmd.params?.targetId === "oopif-child") {
          oopifAttached = true
        }
        if (cmd.method === "Page.getFrameTree") {
          const oopifSess = getSessionForTarget("oopif-child")
          if (cmd.sessionId !== undefined && cmd.sessionId === oopifSess) {
            return {
              result: {
                frameTree: {
                  frame: {
                    id: "oopif-child",
                    parentId: "target-1",
                    loaderId: "loader-oopif",
                    url: "https://oopif.test/",
                    name: "oopif",
                    domainAndRegistry: "oopif.test",
                    securityOrigin: "https://oopif.test",
                    mimeType: "text/html",
                    secureContextType: "Secure",
                    crossOriginIsolatedContextType: "NotIsolated",
                    gatedAPIFeatures: []
                  },
                  childFrames: [{
                    frame: {
                      id: "oopif-grandchild",
                      parentId: "oopif-child",
                      loaderId: "loader-gc",
                      url: "https://oopif.test/inner",
                      name: "gc",
                      domainAndRegistry: "oopif.test",
                      securityOrigin: "https://oopif.test",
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
          if (cmd.sessionId === getSessionForTarget("target-1")) {
            return {
              result: {
                frameTree: {
                  frame: {
                    id: "target-1",
                    loaderId: "loader-main",
                    url: "https://main.test/",
                    name: "",
                    domainAndRegistry: "main.test",
                    securityOrigin: "https://main.test",
                    mimeType: "text/html",
                    secureContextType: "Secure",
                    crossOriginIsolatedContextType: "NotIsolated",
                    gatedAPIFeatures: []
                  },
                  childFrames: [{
                    frame: {
                      id: "oopif-child",
                      parentId: "target-1",
                      loaderId: "loader-oopif",
                      url: "https://oopif.test/",
                      name: "oopif",
                      domainAndRegistry: "oopif.test",
                      securityOrigin: "https://oopif.test",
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
        }
        if (cmd.method === "Page.handleJavaScriptDialog") {
          Deferred.doneUnsafe(
            dialogHandled,
            Effect.succeed({ sessionId: cmd.sessionId, accept: Boolean(cmd.params?.accept) })
          )
          return { result: {} }
        }
        if (cmd.method === "Fetch.fulfillRequest") {
          Deferred.doneUnsafe(
            interceptedOopif,
            Effect.succeed({ sessionId: cmd.sessionId, requestId: String(cmd.params?.requestId) })
          )
          return { result: {} }
        }
        if (cmd.method === "Network.getResponseBody") {
          return { result: { body: `from-${cmd.sessionId}`, base64Encoded: false } }
        }
        if (cmd.method === "Runtime.callFunctionOn") {
          return { result: { result: { type: "object", value: { status: "ok" } } } }
        }
        return undefined
      })
      getSessionForTarget = mock.sessionForTarget

      yield* Effect.gen(function*() {
        const pageId = yield* Page.id
        const ctxId = yield* Page.context.pipe(
          Effect.flatMap((ctx) => BrowserContext.id.pipe(BrowserContext.withContext(ctx)))
        )
        const mainSession = mock.sessionForTarget(pageId)

        // Malformed raw events on root & page sessions must not kill the event loops
        mock.pushEvent("Target.targetCreated", { targetInfo: null as any })
        mock.pushEvent("Page.frameNavigated", { frame: null as any }, mainSession)

        // Register init script before OOPIF attaches -> replicated onto OOPIF when Page.frames attaches it
        yield* Effect.gen(function*() {
          // 1. Page.frames attaches pending OOPIF and discovers its grandchild
          const allFrames = yield* Page.frames
          const oopifSession = mock.sessionForTarget("oopif-child")
          assert.isDefined(oopifSession)
          assert.notStrictEqual(oopifSession, mainSession)
          assert.deepStrictEqual(allFrames.map((f) => f.id), ["target-1", "oopif-child", "oopif-grandchild"])

          const cmdsAfterFrames = yield* mock.sentCommands
          assert.isDefined(
            cmdsAfterFrames.find(
              (c) => c.method === "Page.addScriptToEvaluateOnNewDocument" && c.sessionId === oopifSession
            )
          )

          // 2. OOPIF grandchild keyboard routes through OOPIF session (not main session)
          mock.pushEvent(
            "Runtime.executionContextCreated",
            {
              context: {
                id: 501,
                origin: "https://oopif.test",
                name: "",
                auxData: { frameId: "oopif-grandchild", isDefault: true }
              }
            },
            oopifSession
          )
          yield* Effect.yieldNow
          const grandchild = yield* Frame.inChild(
            Frame.inChild(
              Effect.gen(function*() {
                yield* Locator.press(Locator.css("input"), "Enter")
                return yield* Frame.Frame
              }),
              0
            ),
            0
          )
          const oopifKeyCmd = (yield* mock.sentCommands).find(
            (c) => c.method === "Input.dispatchKeyEvent" && c.sessionId === oopifSession
          )
          assert.isDefined(oopifKeyCmd)

          // 3. OOPIF dialog handled on OOPIF session
          yield* Dialog.withHandler(
            Effect.gen(function*() {
              mock.pushEvent(
                "Page.javascriptDialogOpening",
                { url: "https://oopif.test/", message: "from oopif", type: "alert" },
                oopifSession
              )
              const handled = yield* Deferred.await(dialogHandled)
              assert.strictEqual(handled.sessionId, oopifSession)
              assert.isTrue(handled.accept)
            }),
            () => Dialog.accept()
          )

          // 4. OOPIF popup resolves opener page via openerId = oopif-child; orphan context is ignored
          const popupId = yield* Effect.sync(() => {
            mock.pushEvent("Target.targetCreated", {
              targetInfo: {
                targetId: "orphan-popup",
                type: "page",
                title: "Orphan",
                url: "https://orphan.test",
                attached: false,
                openerId: "oopif-child",
                canAccessOpener: true,
                browserContextId: "unknown-external-ctx"
              }
            })
            mock.pushEvent("Target.targetCreated", {
              targetInfo: {
                targetId: "oopif-popup-1",
                type: "page",
                title: "Popup",
                url: "https://popup.test",
                attached: false,
                openerId: "oopif-child",
                canAccessOpener: true,
                browserContextId: ctxId
              }
            })
          }).pipe(Page.withPopup(Page.id))
          assert.strictEqual(popupId, "oopif-popup-1")

          // 5. OOPIF response event delivered via Page.expectEvent and response.body routes to OOPIF session
          const oopifResp = yield* Effect.sync(() => {
            mock.pushEvent(
              "Network.responseReceived",
              {
                requestId: "req-oopif-1",
                loaderId: "loader-oopif",
                timestamp: 1,
                type: "Fetch",
                frameId: "oopif-child",
                response: {
                  url: "https://oopif.test/api",
                  status: 200,
                  statusText: "OK",
                  headers: {},
                  mimeType: "text/plain",
                  fromDiskCache: false,
                  fromServiceWorker: false
                }
              },
              oopifSession
            )
          }).pipe(Page.expectEvent("response"))
          assert.strictEqual(oopifResp.url, "https://oopif.test/api")
          assert.strictEqual(new TextDecoder().decode(yield* oopifResp.body), `from-${oopifSession}`)

          // 6. OOPIF interception routes Fetch.enable & Fetch.fulfillRequest through OOPIF session
          yield* Effect.gen(function*() {
            mock.pushEvent(
              "Fetch.requestPaused",
              {
                requestId: "paused-oopif-1",
                request: { url: "https://oopif.test/data", method: "GET", headers: {} },
                frameId: "oopif-child",
                resourceType: "Fetch"
              },
              oopifSession
            )
            const settled = yield* Deferred.await(interceptedOopif)
            assert.strictEqual(settled.sessionId, oopifSession)
            assert.strictEqual(settled.requestId, "paused-oopif-1")
          }).pipe(Intercept.withRoute(Intercept.route("**/data", () => Intercept.text("ok"))))

          // 7. OOPIF target detaching and navigating back into main session (A -> B -> A) clears stale OOPIF routing
          oopifTargetAlive = false
          mock.pushEvent("Target.detachedFromTarget", { sessionId: oopifSession, targetId: "oopif-child" })
          mock.pushEvent(
            "Page.frameNavigated",
            {
              frame: {
                id: "oopif-child",
                parentId: "target-1",
                loaderId: "loader-back-main",
                url: "https://main.test/same-origin-again",
                name: "oopif",
                domainAndRegistry: "main.test",
                securityOrigin: "https://main.test",
                mimeType: "text/html",
                secureContextType: "Secure",
                crossOriginIsolatedContextType: "NotIsolated",
                gatedAPIFeatures: []
              }
            },
            mainSession
          )
          yield* Effect.yieldNow
          yield* Effect.yieldNow
          const swappedSessionId = yield* Frame.inChild(
            Chromium.cdpSession.pipe(Effect.map((s) => s.sessionId)),
            0
          )
          assert.strictEqual(swappedSessionId, mainSession)

          // 8. Recursive frameDetached marks both oopif-child and oopif-grandchild closed
          mock.pushEvent("Page.frameDetached", { frameId: "oopif-child", reason: "remove" }, mainSession)
          while ((yield* Frame.children).length > 0) {
            yield* Effect.yieldNow
          }
          const gcClosed = yield* Frame.url.pipe(Frame.withFrame(grandchild), expectBrowserReason("ClosedError"))
          assert.strictEqual(gcClosed.target, "frame")
        }).pipe(
          Page.withInitScript(() => {
            ;(globalThis as Record<string, unknown>).__boot = 1
          })
        )
      }).pipe(Page.withIsolated(), Effect.provide(mock.layer))
    }))

  it.effect("CDP defaultContext routes popups with non-empty browserContextId and ignores external contexts", () =>
    Effect.gen(function*() {
      const mock = yield* makeMockBrowser()
      yield* Effect.gen(function*() {
        const openerId = yield* Page.id
        const popupId = yield* Page.withPopup(
          Effect.sync(() => {
            // External incognito context (not created by this browser) must be ignored
            mock.pushEvent("Target.targetCreated", {
              targetInfo: {
                targetId: "external-popup",
                type: "page",
                title: "",
                url: "https://external.test/",
                attached: false,
                openerId: "external-opener",
                browserContextId: "EXTERNAL_CTX_ID",
                canAccessOpener: true
              }
            })
            // Default context popup carrying Chromium's real hex browserContextId
            mock.pushEvent("Target.targetCreated", {
              targetInfo: {
                targetId: "default-popup-1",
                type: "page",
                title: "",
                url: "https://app.test/popup",
                attached: false,
                openerId,
                browserContextId: "DEFAULT_HEX_CTX_ID",
                canAccessOpener: true
              }
            })
          }),
          Page.id
        )
        assert.strictEqual(popupId, "default-popup-1")
      }).pipe(Page.withNew, Effect.provide(BrowserContext.layerDefault), Effect.provide(mock.layer))
    }))

  it.effect("CDP cross-process frame swap clears stale execContexts and preserves new owner on late swap detach", () =>
    Effect.gen(function*() {
      let oopifTargetAlive = true
      const mock = yield* makeMockBrowser((cmd) => {
        if (cmd.method === "Page.getFrameTree") {
          if (cmd.sessionId === "session-2") {
            return { result: makeCdpFrameTree({ id: "child-1", parentId: "target-1", url: "https://b.test/" }) }
          }
          return {
            result: makeCdpFrameTree({ id: "target-1", url: "https://a.test/" }, [
              { frame: { id: "child-1", parentId: "target-1", url: "https://b.test/" } }
            ])
          }
        }
        if (cmd.method === "Target.getTargets") {
          return {
            result: {
              targetInfos: oopifTargetAlive
                ? [
                  {
                    targetId: "child-1",
                    type: "iframe",
                    title: "",
                    url: "https://b.test/",
                    attached: false,
                    canAccessOpener: false
                  }
                ]
                : []
            }
          }
        }
        return undefined
      })

      yield* Effect.gen(function*() {
        const mainSession = (yield* Chromium.cdpSession).sessionId
        // Attach child-1 as OOPIF (session-2) with executionContextId = 1 (same numeric ID as main frame)
        const frames = yield* Page.frames
        assert.strictEqual(frames.length, 2)
        const oopifSession = mock.sessionForTarget("child-1")!
        mock.pushEvent("Runtime.executionContextCreated", {
          context: { id: 1, origin: "https://b.test", name: "", auxData: { frameId: "child-1", isDefault: true } }
        }, oopifSession)
        // Late swap detach from mainSession while oopifSession owns child-1 must NOT wipe context 1
        mock.pushEvent("Page.frameDetached", { frameId: "child-1", reason: "swap" }, mainSession)
        yield* Effect.yieldNow
        yield* Effect.yieldNow

        yield* Frame.inChild(Frame.evaluate(() => 42), 0)
        const oopifEval = (yield* mock.sentCommands).find(
          (c) => c.method === "Runtime.callFunctionOn" && c.sessionId === oopifSession
        )
        assert.strictEqual(oopifEval?.params?.executionContextId, 1)

        // Swap child-1 back to mainSession: stale executionContextId=1 from oopifSession must be cleared
        oopifTargetAlive = false
        mock.pushEvent("Page.frameNavigated", {
          frame: {
            id: "child-1",
            parentId: "target-1",
            loaderId: "l-main-2",
            url: "https://a.test/back",
            domainAndRegistry: "a.test",
            securityOrigin: "https://a.test",
            mimeType: "text/html",
            secureContextType: "Secure",
            crossOriginIsolatedContextType: "NotIsolated",
            gatedAPIFeatures: []
          }
        }, mainSession)
        while ((yield* Frame.inChild(Frame.url, 0)) !== "https://a.test/back") {
          yield* Effect.yieldNow
        }

        // Before mainSession emits child-1's new executionContextCreated, evaluating must fail (NOT run in context 1)
        yield* Frame.inChild(Frame.evaluate(() => 42), 0).pipe(expectBrowserReason("ProtocolError"))
        assert.isUndefined(
          (yield* mock.sentCommands).find(
            (c) =>
              c.method === "Runtime.callFunctionOn" &&
              c.sessionId === mainSession &&
              c.params?.executionContextId === 1
          )
        )

        // Once mainSession creates context 7 for child-1, late evaluation routes to context 7 on mainSession
        mock.pushEvent("Runtime.executionContextCreated", {
          context: { id: 7, origin: "https://a.test", name: "", auxData: { frameId: "child-1", isDefault: true } }
        }, mainSession)
        yield* Effect.yieldNow
        yield* Effect.yieldNow

        yield* Frame.inChild(Frame.evaluate(() => 42), 0)
        const evalCmds = (yield* mock.sentCommands).filter(
          (c) => c.method === "Runtime.callFunctionOn" && c.sessionId === mainSession
        )
        assert.strictEqual(evalCmds[evalCmds.length - 1]?.params?.executionContextId, 7)
      }).pipe(Page.withIsolated(), Effect.provide(mock.layer))
    }))

  it.effect("CDP OOPIF Fetch.enable race disables Fetch when routes close mid-attach and continues orphan paused requests", () =>
    Effect.gen(function*() {
      let oopifFetchHold: HeldCdpReply | undefined = undefined
      const oopifFetchStarted = yield* Deferred.make<void>()
      const orphanContinued = yield* Deferred.make<void>()
      const mock = yield* makeControllableCdpBrowser((cmd, { hold, reply }) => {
        if (cmd.method === "Page.getFrameTree") {
          if (cmd.sessionId === "session-2") {
            reply(makeCdpFrameTree({ id: "oopif-1", parentId: "target-1", url: "https://b.test/" }))
            return true
          }
          reply(makeCdpFrameTree({ id: "target-1", url: "https://a.test/" }, [
            { frame: { id: "oopif-1", parentId: "target-1", url: "https://b.test/" } }
          ]))
          return true
        }
        if (cmd.method === "Target.getTargets") {
          reply({
            targetInfos: [
              {
                targetId: "oopif-1",
                type: "iframe",
                title: "",
                url: "https://b.test/",
                attached: false,
                canAccessOpener: false
              }
            ]
          })
          return true
        }
        if (cmd.method === "Fetch.enable" && cmd.sessionId === "session-2") {
          oopifFetchHold = hold()
          Deferred.doneUnsafe(oopifFetchStarted, Exit.void)
          return true
        }
        if (
          cmd.method === "Fetch.continueRequest" &&
          cmd.sessionId === "session-2" &&
          cmd.params?.requestId === "orphan-1"
        ) {
          reply({})
          Deferred.doneUnsafe(orphanContinued, Exit.void)
          return true
        }
        return false
      })

      yield* Effect.gen(function*() {
        const routeScope = yield* Scope.make()
        yield* Intercept.layer(Intercept.route("https://b.test/*", () => Intercept.text("ok"))).pipe(
          Layer.buildWithScope(routeScope)
        )
        const framesFiber = yield* Page.frames.pipe(Effect.forkChild)
        yield* Deferred.await(oopifFetchStarted)

        // Close last route while OOPIF Fetch.enable is still in flight
        yield* Scope.close(routeScope, Exit.void)
        const disablesBefore = (yield* mock.sentCommands).filter(
          (c) => c.method === "Fetch.disable" && c.sessionId === "session-2"
        ).length
        oopifFetchHold!.respond({})
        yield* Fiber.join(framesFiber)

        const disablesAfter = (yield* mock.sentCommands).filter(
          (c) => c.method === "Fetch.disable" && c.sessionId === "session-2"
        ).length
        assert.strictEqual(disablesAfter, disablesBefore + 1)

        // Orphan Fetch.requestPaused with no subscriber must still be continued cleanly
        mock.pushEvent("Fetch.requestPaused", {
          requestId: "orphan-1",
          request: { url: "https://b.test/img.png", method: "GET", headers: {} },
          frameId: "oopif-1",
          resourceType: "Image"
        }, "session-2")
        yield* Deferred.await(orphanContinued)
      }).pipe(Page.withIsolated(), Effect.provide(mock.layer))
    }))

  it.effect("ends pending CDP downloads and popup waiters when the transport drops", () =>
    Effect.gen(function*() {
      const mock = yield* makeControllableCdpBrowser(undefined, { downloadsPath: "/tmp/cdp-dl" })
      const downloadStarted = yield* Deferred.make<void>()
      const popupReady = yield* Deferred.make<void>()
      yield* Effect.gen(function*() {
        const pageId = yield* Page.id
        const dlFiber = yield* Download.withDownload(
          Effect.sync(() => {
            mock.pushEvent("Browser.downloadWillBegin", {
              frameId: pageId,
              guid: "guid-1",
              url: "https://app.test/file.bin",
              suggestedFilename: "file.bin"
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
          new CdpError.CdpError({ reason: new CdpError.TransportError({ description: "pipe closed" }) })
        )

        const dlErr = yield* Fiber.join(dlFiber).pipe(expectBrowserReason("ClosedError"))
        assert.strictEqual(dlErr.target, "browser")
        yield* Fiber.join(popupFiber).pipe(expectBrowserReason("ClosedError"))
        const afterErr = yield* Page.url.pipe(expectBrowserReason("ClosedError"))
        assert.strictEqual(afterErr.target, "browser")
      }).pipe(Page.withIsolated(), Effect.provide(mock.layer))
    }))

  it.effect("Mouse.drag presses on source before scrolling target into view and releases if target fails", () =>
    Effect.gen(function*() {
      const trace: Array<string> = []
      let targetZero = false
      const mock = yield* makeMockBrowser((cmd) => {
        if (cmd.method === "Runtime.callFunctionOn") {
          const decl = String(cmd.params?.functionDeclaration ?? "")
          const sel = (cmd.params?.arguments as Array<{ readonly value?: { readonly selector?: string } }> | undefined)
            ?.[0]?.value?.selector
          if (decl.includes("scrollIntoView")) {
            trace.push(`scroll:${sel}`)
            return { result: { result: { type: "object", value: { status: "ok", value: undefined } } } }
          }
          if (decl.includes("getBoundingClientRect")) {
            trace.push(`box:${sel}`)
            if (sel === "#target" && targetZero) {
              return { result: { result: { type: "object", value: { status: "ok", value: null } } } }
            }
            const box = sel === "#source"
              ? { x: 10, y: 20, width: 20, height: 20 }
              : { x: 100, y: 200, width: 20, height: 20 }
            return { result: { result: { type: "object", value: { status: "ok", value: box } } } }
          }
        }
        if (cmd.method === "Input.dispatchMouseEvent") {
          trace.push(`${String(cmd.params?.type)}:${String(cmd.params?.x)},${String(cmd.params?.y)}`)
        }
        return undefined
      })

      yield* Effect.gen(function*() {
        yield* Mouse.drag(Locator.css("#source"), Locator.css("#target"))
        assert.deepStrictEqual(trace, [
          "scroll:#source",
          "box:#source",
          "mouseMoved:20,30",
          "mousePressed:20,30",
          "scroll:#target",
          "box:#target",
          "mouseMoved:110,210",
          "mouseReleased:110,210"
        ])

        trace.length = 0
        targetZero = true
        yield* Mouse.drag(Locator.css("#source"), Locator.css("#target")).pipe(
          expectBrowserReason("ActionabilityError")
        )
        assert.deepStrictEqual(trace.slice(-1), ["mouseReleased:20,30"])
      }).pipe(Page.withIsolated(), Effect.provide(mock.layer))
    }))

  it.effect("Page.expectEvent supports { timeout } and unified trigger+wait timeout matches Page.withPopup", () =>
    Effect.gen(function*() {
      const mock = yield* makeMockBrowser()
      yield* Effect.gen(function*() {
        const eventFiber = yield* Effect.never.pipe(
          Page.expectEvent("console", { timeout: "40 millis" }),
          expectBrowserReason("TimeoutError"),
          Effect.forkChild
        )
        yield* TestClock.adjust("40 millis")
        const eventErr = yield* Fiber.join(eventFiber)
        assert.strictEqual(eventErr.operation, "expectEvent(\"console\")")

        const predFiber = yield* Page.expectEvent(
          Effect.void,
          "console",
          (m) => m.type === "error",
          { timeout: "25 millis" }
        ).pipe(expectBrowserReason("TimeoutError"), Effect.forkChild)
        yield* TestClock.adjust("25 millis")
        assert.strictEqual((yield* Fiber.join(predFiber)).operation, "expectEvent(\"console\")")

        // Explicit undefined predicate still honors options.timeout
        const undefPredFiber = yield* Page.expectEvent(
          Effect.void,
          "console",
          undefined,
          { timeout: "30 millis" }
        ).pipe(expectBrowserReason("TimeoutError"), Effect.forkChild)
        yield* TestClock.adjust("30 millis")
        assert.strictEqual((yield* Fiber.join(undefPredFiber)).operation, "expectEvent(\"console\")")

        // Explicit { timeout: Duration.infinity } disables ambient Browser.DefaultTimeout
        const infFiber = yield* Effect.void.pipe(
          Page.expectEvent("console", { timeout: Duration.infinity }),
          Browser.withDefaultTimeout("10 millis"),
          Effect.forkChild
        )
        yield* TestClock.adjust("50 millis")
        assert.isUndefined(infFiber.pollUnsafe())
        yield* Fiber.interrupt(infFiber)

        // Explicit options.timeout does not override ambient Browser.DefaultTimeout seen by trigger
        let seenTriggerTimeout: Duration.Duration | undefined = undefined
        const triggerFiber = yield* Effect.flatMap(Browser.DefaultTimeout, (ambient) => {
          seenTriggerTimeout = ambient
          return Effect.never
        }).pipe(
          Page.expectEvent("console", { timeout: "20 millis" }),
          Browser.withDefaultTimeout("5 seconds"),
          expectBrowserReason("TimeoutError"),
          Effect.forkChild
        )
        yield* TestClock.adjust("20 millis")
        yield* Fiber.join(triggerFiber)
        assert.isDefined(seenTriggerTimeout)
        assert.strictEqual(Duration.toMillis(seenTriggerTimeout!), 5_000)

        // Hanging trigger is also bounded by Page.withPopup's { timeout }
        const popupFiber = yield* Effect.never.pipe(
          Page.withPopup(Page.id, { timeout: "35 millis" }),
          expectBrowserReason("TimeoutError"),
          Effect.forkChild
        )
        yield* TestClock.adjust("35 millis")
        assert.strictEqual((yield* Fiber.join(popupFiber)).operation, "withPopup")
      }).pipe(Page.withIsolated(), Effect.provide(mock.layer))
    }))
})
