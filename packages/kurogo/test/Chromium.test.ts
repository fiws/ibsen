import { assert, describe, it } from "@effect/vitest"
import {
  ByteSize,
  Cause,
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
  Scope,
  Sink,
  Stream
} from "effect"
import * as HttpClient from "effect/http/HttpClient"
import * as HttpClientResponse from "effect/http/HttpClientResponse"
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner"
import * as Socket from "effect/socket/Socket"
import * as TestClock from "effect/testing/TestClock"
import { Browser, BrowserContext, Chromium, Dialog, Frame, Intercept, Locator, Mouse, Page } from "kurogo"
import { CdpError } from "kurogo/cdp"
import * as CdpPage from "kurogo/cdp-protocol/Page"
import {
  expectBrowserReason,
  makeCdpFrameTree,
  makeControllableCdpBrowser,
  makeErrorWebSocketLayer,
  makeMockBidiBrowser,
  makeMockBrowser,
  makeMockChildProcessHandle,
  makeMockExecutableFs
} from "./fixtures.ts"

describe("Chromium launcher", () => {
  it.effect("resolves configured executablePath, ConfigProvider env vars, or fails with LaunchError", () =>
    Effect.gen(function*() {
      const existing = new Set(["/opt/chromium/chrome", "/env/chromium"])
      const fs = makeMockExecutableFs((path) => existing.has(path))

      const found = yield* Chromium.resolveExecutable({ executablePath: "/opt/chromium/chrome" }).pipe(
        Effect.provideService(FileSystem.FileSystem, fs)
      )
      assert.strictEqual(found, "/opt/chromium/chrome")

      const fromEnv = yield* Chromium.resolveExecutable().pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(
          ConfigProvider.ConfigProvider,
          ConfigProvider.fromEnv({ env: { CHROME_PATH: "", CHROMIUM_PATH: "/env/chromium" } })
        )
      )
      assert.strictEqual(fromEnv, "/env/chromium")

      const err = yield* Chromium.resolveExecutable({ executablePath: "/missing/chrome" }).pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        expectBrowserReason("LaunchError")
      )
      assert.strictEqual(err.executablePath, "/missing/chrome")
    }))

  it.effect("launches over --remote-debugging-pipe (fd3/fd4) and communicates with Browser.version", () =>
    Effect.gen(function*() {
      let spawnedCommand = ""
      let spawnedArgs: ReadonlyArray<string> = []

      const fd4Queue = yield* Queue.unbounded<Uint8Array, Cause.Done>()
      const encoder = new TextEncoder()
      const decoder = new TextDecoder()

      const fd3Sink = Sink.forEach<Uint8Array, void, never, never>((chunk) =>
        Effect.sync(() => {
          const text = decoder.decode(chunk).replace(/\0+$/, "")
          if (text.length === 0) return
          const cmd = JSON.parse(text) as { id: number; method: string }
          const result = cmd.method === "Browser.getVersion"
            ? {
              protocolVersion: "1.3",
              product: "HeadlessChrome/132.0.0.0",
              revision: "@pipe",
              userAgent: "HeadlessChrome",
              jsVersion: "13.2"
            }
            : {}
          const reply = encoder.encode(`${JSON.stringify({ id: cmd.id, result })}\0`)
          Queue.offerUnsafe(fd4Queue, reply)
        })
      )

      const mockHandle = makeMockChildProcessHandle({
        pid: 4242,
        getInputFd: (fd) => (fd === 3 ? fd3Sink : Sink.drain),
        getOutputFd: (fd) => (fd === 4 ? Stream.fromQueue(fd4Queue) : Stream.empty)
      })

      const spawner = ChildProcessSpawner.make((command) => {
        if (command._tag === "StandardCommand") {
          spawnedCommand = command.command
          spawnedArgs = command.args as ReadonlyArray<string>
        }
        return Effect.succeed(mockHandle)
      })

      const fs = makeMockExecutableFs((path) => path === "/usr/bin/chromium", {
        makeTempDirectoryScoped: () => Effect.succeed("/tmp/kurogo-test-profile")
      })

      const ver = yield* Browser.version.pipe(
        Effect.provide(
          Chromium.layerLaunch({
            executablePath: "/usr/bin/chromium",
            headless: "shell",
            args: ["--no-sandbox"]
          }).pipe(
            Layer.provide(Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner)),
            Layer.provide(Layer.succeed(FileSystem.FileSystem, fs))
          )
        )
      )

      assert.strictEqual(spawnedCommand, "/usr/bin/chromium")
      assert.include(spawnedArgs, "--remote-debugging-pipe")
      assert.include(spawnedArgs, "--headless")
      assert.include(spawnedArgs, "--no-startup-window")
      assert.include(spawnedArgs, "--enable-features=CDPScreenshotNewSurface")
      assert.include(spawnedArgs, "--user-data-dir=/tmp/kurogo-test-profile")
      assert.include(spawnedArgs, "--no-sandbox")
      assert.strictEqual(ver.product, "HeadlessChrome/132.0.0.0")
    }))

  it.effect("adds --no-startup-window only in headless mode unless ignored or duplicated", () =>
    Effect.gen(function*() {
      const captureArgs = Effect.fnUntraced(function*(options: Chromium.LaunchOptions) {
        let captured: ReadonlyArray<string> = []
        const fd4Queue = yield* Queue.unbounded<Uint8Array, Cause.Done>()
        const encoder = new TextEncoder()
        const decoder = new TextDecoder()

        const fd3Sink = Sink.forEach<Uint8Array, void, never, never>((chunk) =>
          Effect.sync(() => {
            const text = decoder.decode(chunk).replace(/\0+$/, "")
            if (text.length === 0) return
            const cmd = JSON.parse(text) as { id: number }
            Queue.offerUnsafe(fd4Queue, encoder.encode(`${JSON.stringify({ id: cmd.id, result: {} })}\0`))
          })
        )

        const mockHandle = makeMockChildProcessHandle({
          pid: 4243,
          getInputFd: (fd) => (fd === 3 ? fd3Sink : Sink.drain),
          getOutputFd: (fd) => (fd === 4 ? Stream.fromQueue(fd4Queue) : Stream.empty)
        })

        const spawner = ChildProcessSpawner.make((command) => {
          if (command._tag === "StandardCommand") {
            captured = command.args as ReadonlyArray<string>
          }
          return Effect.succeed(mockHandle)
        })

        const fs = makeMockExecutableFs((path) => path === "/usr/bin/chromium", {
          makeTempDirectoryScoped: () => Effect.succeed("/tmp/kurogo-test-profile")
        })

        yield* Effect.scoped(
          Chromium.launch({ executablePath: "/usr/bin/chromium", ...options })
        ).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Effect.provideService(FileSystem.FileSystem, fs)
        )

        return captured
      })

      const defaultHeadless = yield* captureArgs({})
      assert.include(defaultHeadless, "--headless=new")
      assert.include(defaultHeadless, "--no-startup-window")

      const headed = yield* captureArgs({ headless: false })
      assert.notInclude(headed, "--headless=new")
      assert.notInclude(headed, "--headless")
      assert.notInclude(headed, "--no-startup-window")

      const ignoredFlag = yield* captureArgs({ ignoreDefaultArgs: ["--no-startup-window"] })
      assert.notInclude(ignoredFlag, "--no-startup-window")

      const ignoredAll = yield* captureArgs({ ignoreDefaultArgs: true })
      assert.notInclude(ignoredAll, "--no-startup-window")

      const userPassed = yield* captureArgs({ args: ["--no-startup-window"] })
      assert.strictEqual(userPassed.filter((a) => a === "--no-startup-window").length, 1)
    }))

  it.effect("populates LaunchError.exitCode and stderr when Chromium exits before startup completes", () =>
    Effect.gen(function*() {
      const encoder = new TextEncoder()
      const mockHandle = makeMockChildProcessHandle({
        pid: 4299,
        exitCode: 137,
        isRunning: false,
        stderr: Stream.succeed(encoder.encode("FATAL:zygote_host_impl_linux.cc: No usable sandbox!\n")),
        all: Stream.empty
      })

      const spawner = ChildProcessSpawner.make(() => Effect.succeed(mockHandle))
      const fs = makeMockExecutableFs((path) => path === "/usr/bin/chromium", {
        makeTempDirectoryScoped: () => Effect.succeed("/tmp/kurogo-crash-test")
      })

      const err = yield* Effect.scoped(
        Chromium.launch({ executablePath: "/usr/bin/chromium" })
      ).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.provideService(FileSystem.FileSystem, fs),
        expectBrowserReason("LaunchError")
      )

      assert.strictEqual(err.executablePath, "/usr/bin/chromium")
      assert.strictEqual(err.exitCode, 137)
      assert.strictEqual(err.stderr, "FATAL:zygote_host_impl_linux.cc: No usable sandbox!")
      assert.include(err.message, "(exit code 137)")
    }))
})

describe("Chromium ambient escape hatches", () => {
  it.effect("reads CdpClient, CdpSession, and sends typed commands ambiently and via withBrowser/withFrame", () =>
    Effect.gen(function*() {
      const mock = yield* makeMockBrowser((cmd) => {
        if (cmd.method === "Page.navigate") {
          if (cmd.params?.url === "https://fail.test") {
            return { error: { code: -32000, message: "Cannot navigate to invalid URL" } }
          }
          return { result: { frameId: "target-1", loaderId: "loader-ambient" } }
        }
        return undefined
      })

      yield* Effect.gen(function*() {
        const capturedBrowser = yield* Browser.Browser
        const rootClient = yield* Chromium.cdp
        assert.isUndefined(rootClient.sessionId)

        yield* Page.withIsolated(
          Effect.gen(function*() {
            const capturedFrame = yield* Frame.Frame
            const session = yield* Chromium.cdpSession
            assert.strictEqual(session.sessionId, mock.sessionForTarget("target-1"))

            // No-param command via ambient Chromium.send
            yield* Chromium.send(CdpPage.bringToFront)

            // Required-param command via ambient Chromium.send
            const nav = yield* Chromium.send(CdpPage.navigate, { url: "https://ambient.test" })
            assert.strictEqual(nav.loaderId, "loader-ambient")

            // Maps CdpError to BrowserError.ProtocolError
            const protoErr = yield* Chromium.send(CdpPage.navigate, { url: "https://fail.test" }).pipe(
              expectBrowserReason("ProtocolError")
            )
            assert.include(protoErr.description ?? "", "Cannot navigate to invalid URL")

            // Explicit handle re-provision via Browser.withBrowser / Frame.withFrame
            const reprovidedClient = yield* Chromium.cdp.pipe(Browser.withBrowser(capturedBrowser))
            assert.strictEqual(reprovidedClient, rootClient)
            const reprovidedSession = yield* Chromium.cdpSession.pipe(Frame.withFrame(capturedFrame))
            assert.strictEqual(reprovidedSession.sessionId, session.sessionId)
          })
        )
      }).pipe(Effect.provide(mock.layer))

      const cmds = yield* mock.sentCommands
      assert.isDefined(cmds.find((c) => c.method === "Page.bringToFront" && c.sessionId === "session-1"))
      assert.isDefined(
        cmds.find((c) =>
          c.method === "Page.navigate" && c.sessionId === "session-1" && c.params?.url === "https://ambient.test"
        )
      )
    }))

  it.effect("fails with UnsupportedError when CDP escape hatches are called against a non-CDP backend", () =>
    Effect.gen(function*() {
      const bidiMock = yield* makeMockBidiBrowser()

      yield* Effect.gen(function*() {
        const cdpErr = yield* Chromium.cdp.pipe(expectBrowserReason("UnsupportedError"))
        assert.strictEqual(cdpErr.feature, "cdp")

        yield* Page.withIsolated(
          Effect.gen(function*() {
            const sessionErr = yield* Chromium.cdpSession.pipe(expectBrowserReason("UnsupportedError"))
            assert.strictEqual(sessionErr.feature, "cdpSession")

            const sendErr = yield* Chromium.send(CdpPage.bringToFront).pipe(expectBrowserReason("UnsupportedError"))
            assert.strictEqual(sendErr.feature, "cdpSession")
          })
        )
      }).pipe(Effect.provide(bidiMock.layer))
    }))
})

describe("CDP Frame.within", () => {
  it.effect("resolves same-origin child iframe via DOM.describeNode and never falls back to main-frame globalThis", () =>
    Effect.gen(function*() {
      let staleContextTriggered = false

      const mock = yield* makeMockBrowser((cmd) => {
        if (cmd.method === "Page.getFrameTree") {
          return {
            result: makeCdpFrameTree(
              { id: "frame-main", loaderId: "l-main", url: "https://example.com/parent" },
              [{
                frame: {
                  id: "frame-child",
                  parentId: "frame-main",
                  loaderId: "l-child",
                  name: "embed-frame",
                  url: "https://example.com/child"
                }
              }]
            )
          }
        }
        if (cmd.method === "Runtime.callFunctionOn") {
          const decl = String(cmd.params?.functionDeclaration ?? "")
          const args = (cmd.params?.arguments as Array<{ value?: { selector?: string } }>) ?? []
          const selector = args[0]?.value?.selector
          if (selector === "iframe#child" && decl.includes("return { count:")) {
            return { result: { result: { type: "object", value: { count: 1 } } } }
          }
          if (selector === "iframe#child" && decl.includes("els.length === 1 ? els[0] : null")) {
            return { result: { result: { type: "object", objectId: "iframe-obj-1" } } }
          }
          if (selector === "div.not-frame" && decl.includes("return { count:")) {
            return { result: { result: { type: "object", value: { count: 1 } } } }
          }
          if (selector === "div.not-frame" && decl.includes("els.length === 1 ? els[0] : null")) {
            return { result: { result: { type: "object", objectId: "div-obj-1" } } }
          }
          if (cmd.params?.executionContextId === 99) {
            if (staleContextTriggered) {
              return { error: { code: -32000, message: "Cannot find context with specified id" } }
            }
            if (decl.includes("document.title")) {
              return { result: { result: { type: "string", value: "Child Document Title" } } }
            }
            if (selector === "button.inside") {
              return { result: { result: { type: "object", value: { status: "ok", value: "Inside Button" } } } }
            }
          }
        }
        if (cmd.method === "DOM.describeNode") {
          if (cmd.params?.objectId === "iframe-obj-1") {
            return {
              result: {
                node: {
                  nodeId: 10,
                  backendNodeId: 10,
                  nodeType: 1,
                  nodeName: "IFRAME",
                  localName: "iframe",
                  nodeValue: "",
                  frameId: "frame-child"
                }
              }
            }
          }
          if (cmd.params?.objectId === "div-obj-1") {
            return {
              result: {
                node: {
                  nodeId: 11,
                  backendNodeId: 11,
                  nodeType: 1,
                  nodeName: "DIV",
                  localName: "div",
                  nodeValue: ""
                }
              }
            }
          }
        }
        return undefined
      })

      yield* Page.withIsolated(
        Effect.gen(function*() {
          const sessionId = (yield* Chromium.cdpSession).sessionId
          mock.pushEvent(
            "Runtime.executionContextCreated",
            {
              context: {
                id: 99,
                origin: "https://example.com",
                name: "",
                auxData: { frameId: "frame-child", isDefault: true }
              }
            },
            sessionId
          )
          yield* Effect.yieldNow

          // Non-iframe element fails fast with ActionabilityError
          const notIframeErr = yield* Frame.within(Locator.css("div.not-frame"))(Frame.id).pipe(
            expectBrowserReason("ActionabilityError")
          )
          assert.strictEqual(notIframeErr.action, "resolveChildFrame")
          assert.include(notIframeErr.description ?? "", "not an <iframe> or <frame>")

          // Descend into same-origin iframe via Frame.within
          yield* Frame.within(Locator.css("iframe#child"))(
            Effect.gen(function*() {
              assert.strictEqual(yield* Frame.id, "frame-child")
              assert.strictEqual(yield* Frame.name, "embed-frame")
              assert.strictEqual(yield* Frame.url, "https://example.com/child")
              // Page.url still reads the main tab URL even while ambient Frame is the child iframe
              assert.strictEqual(yield* Page.url, "https://example.com/parent")
              assert.strictEqual(yield* Frame.title, "Child Document Title")
              assert.strictEqual(yield* Locator.css("button.inside").pipe(Locator.innerText), "Inside Button")

              // Record how many globalThis evaluations happened before triggering stale context
              const globalBefore = (yield* mock.sentCommands).filter(
                (c) => c.method === "Runtime.evaluate" && c.params?.expression === "globalThis"
              ).length

              // Stale child execution context must NOT fall back to main frame's globalThis
              staleContextTriggered = true
              const staleErr = yield* Frame.evaluate(() => document.title).pipe(
                expectBrowserReason("ProtocolError")
              )
              assert.include(staleErr.description ?? "", "Cannot find context with specified id")

              // After eviction (executionContextId === undefined), child eval still must NOT fall back to globalThis
              const missingErr = yield* Frame.evaluate(() => document.title).pipe(
                expectBrowserReason("ProtocolError")
              )
              assert.include(missingErr.description ?? "", "Cannot find execution context")

              const globalAfter = (yield* mock.sentCommands).filter(
                (c) => c.method === "Runtime.evaluate" && c.params?.expression === "globalThis"
              ).length
              assert.strictEqual(globalAfter, globalBefore)
            })
          )
        })
      ).pipe(Effect.provide(mock.layer))
    }))

  it.effect("resolves cross-origin OOPIF target and routes Chromium.cdpSession/send/evaluate to the OOPIF session", () =>
    Effect.gen(function*() {
      const mock = yield* makeMockBrowser((cmd) => {
        if (cmd.method === "Page.getFrameTree") {
          if (cmd.sessionId === "session-2") {
            return {
              result: makeCdpFrameTree({
                id: "oopif-target-1",
                parentId: "frame-main",
                loaderId: "l-oopif",
                name: "cross-origin-embed",
                url: "https://other-origin.test/embed"
              })
            }
          }
          return { result: makeCdpFrameTree({ id: "frame-main", loaderId: "l-main", url: "https://example.com/" }) }
        }
        if (cmd.method === "Target.getTargets") {
          return {
            result: {
              targetInfos: [{
                targetId: "oopif-target-1",
                type: "iframe",
                title: "Cross-Origin Frame",
                url: "https://other-origin.test/embed",
                attached: false,
                canAccessOpener: false
              }]
            }
          }
        }
        if (cmd.method === "Runtime.callFunctionOn") {
          const decl = String(cmd.params?.functionDeclaration ?? "")
          const args = (cmd.params?.arguments as Array<{ value?: { selector?: string } }>) ?? []
          const selector = args[0]?.value?.selector
          if (cmd.sessionId === "session-1") {
            if (selector === "iframe#cross-origin" && decl.includes("return { count:")) {
              return { result: { result: { type: "object", value: { count: 1 } } } }
            }
            if (selector === "iframe#cross-origin" && decl.includes("els.length === 1 ? els[0] : null")) {
              return { result: { result: { type: "object", objectId: "oopif-el-1" } } }
            }
          }
          if (cmd.sessionId === "session-2" && decl.includes("window.location.origin")) {
            return { result: { result: { type: "string", value: "https://other-origin.test" } } }
          }
        }
        if (cmd.method === "DOM.describeNode" && cmd.params?.objectId === "oopif-el-1") {
          return {
            result: {
              node: {
                nodeId: 20,
                backendNodeId: 20,
                nodeType: 1,
                nodeName: "IFRAME",
                localName: "iframe",
                nodeValue: "",
                frameId: "oopif-target-1"
              }
            }
          }
        }
        return undefined
      })

      yield* Page.withIsolated(
        Effect.gen(function*() {
          const mainSession = yield* Chromium.cdpSession
          assert.strictEqual(mainSession.sessionId, "session-1")

          yield* Frame.within(Locator.css("iframe#cross-origin"))(
            Effect.gen(function*() {
              assert.strictEqual(yield* Frame.id, "oopif-target-1")
              assert.strictEqual(yield* Frame.url, "https://other-origin.test/embed")

              // OOPIF gets its own dedicated attached CdpSession
              const oopifSession = yield* Chromium.cdpSession
              assert.strictEqual(oopifSession.sessionId, "session-2")
              assert.notStrictEqual(oopifSession.sessionId, mainSession.sessionId)

              // Ambient Chromium.send and Frame.evaluate route to the OOPIF session
              yield* Chromium.send(CdpPage.bringToFront)
              const origin = yield* Frame.evaluate(() => window.location.origin)
              assert.strictEqual(origin, "https://other-origin.test")
            })
          )
        })
      ).pipe(Effect.provide(mock.layer))

      const cmds = yield* mock.sentCommands
      assert.isDefined(
        cmds.find((c) => c.method === "Target.attachToTarget" && c.params?.targetId === "oopif-target-1")
      )
      assert.isDefined(cmds.find((c) => c.method === "Page.bringToFront" && c.sessionId === "session-2"))
    }))

  it.effect("translates cross-origin OOPIF coordinates via DOM.getFrameOwner + DOM.getBoxModel and dispatches pointer events on main session with graceful fallback", () =>
    Effect.gen(function*() {
      let failBoxModel = false

      const mock = yield* makeMockBrowser((cmd) => {
        if (cmd.method === "Page.getFrameTree") {
          if (cmd.sessionId === "session-2") {
            return {
              result: makeCdpFrameTree({
                id: "oopif-target-1",
                parentId: "frame-main",
                loaderId: "l-oopif",
                name: "cross-origin-embed",
                url: "https://other-origin.test/embed"
              })
            }
          }
          return { result: makeCdpFrameTree({ id: "frame-main", loaderId: "l-main", url: "https://example.com/" }) }
        }
        if (cmd.method === "Target.getTargets") {
          return {
            result: {
              targetInfos: [{
                targetId: "oopif-target-1",
                type: "iframe",
                title: "Cross-Origin Frame",
                url: "https://other-origin.test/embed",
                attached: false,
                canAccessOpener: false
              }]
            }
          }
        }
        if (cmd.method === "DOM.describeNode" && cmd.params?.objectId === "oopif-el-1") {
          return {
            result: {
              node: {
                nodeId: 20,
                backendNodeId: 20,
                nodeType: 1,
                nodeName: "IFRAME",
                localName: "iframe",
                nodeValue: "",
                frameId: "oopif-target-1"
              }
            }
          }
        }
        if (cmd.method === "DOM.getFrameOwner" && cmd.params?.frameId === "oopif-target-1") {
          return { result: { backendNodeId: 77 } }
        }
        if (cmd.method === "DOM.getBoxModel" && cmd.params?.backendNodeId === 77) {
          if (failBoxModel) {
            return { error: { code: -32000, message: "Could not compute box model." } }
          }
          return {
            result: {
              model: {
                content: [72, 102, 372, 102, 372, 302, 72, 302],
                padding: [60, 90, 384, 90, 384, 314, 60, 314],
                border: [50, 80, 394, 80, 394, 324, 50, 324],
                margin: [50, 80, 394, 80, 394, 324, 50, 324],
                width: 344,
                height: 244
              }
            }
          }
        }
        if (cmd.method === "Page.getLayoutMetrics") {
          return {
            result: {
              cssVisualViewport: { pageX: 10, pageY: 200, clientWidth: 800, clientHeight: 600, scale: 1, zoom: 1 }
            }
          }
        }
        if (cmd.method === "Runtime.callFunctionOn") {
          const decl = String(cmd.params?.functionDeclaration ?? "")
          const args = (cmd.params?.arguments as Array<{ value?: { selector?: string } }>) ?? []
          const selector = args[0]?.value?.selector
          if (cmd.sessionId === "session-1") {
            if (selector === "iframe#cross-origin" && decl.includes("return { count:")) {
              return { result: { result: { type: "object", value: { count: 1 } } } }
            }
            if (selector === "iframe#cross-origin" && decl.includes("els.length === 1 ? els[0] : null")) {
              return { result: { result: { type: "object", objectId: "oopif-el-1" } } }
            }
          }
          if (cmd.sessionId === "session-2") {
            if (decl.includes("point: { x, y }")) {
              return {
                result: {
                  result: {
                    type: "object",
                    value: { status: "ok", point: { x: 85, y: 65 }, atTop: false, hopsAboveWindow: 0 }
                  }
                }
              }
            }
            if (decl.includes("r.width === 0 && r.height === 0")) {
              return {
                result: {
                  result: {
                    type: "object",
                    value: {
                      status: "ok",
                      value: { x: 25, y: 45, width: 120, height: 40, atTop: false, hopsAboveWindow: 0 }
                    }
                  }
                }
              }
            }
            if (decl.includes("scrollIntoView")) {
              return { result: { result: { type: "object", value: { status: "ok", value: undefined } } } }
            }
          }
        }
        return undefined
      })

      yield* Page.withIsolated(
        Frame.within(Locator.css("iframe#cross-origin"))(
          Effect.gen(function*() {
            const box = yield* Locator.boundingBox(Locator.css("#btn"))
            assert.deepStrictEqual(Option.getOrUndefined(box), { x: 97, y: 147, width: 120, height: 40 })

            yield* Locator.click(Locator.css("#btn"))
            yield* Locator.hover(Locator.css("#btn"))
            yield* Locator.screenshot(Locator.css("#btn"))

            // Graceful fallback if DOM.getBoxModel fails
            failBoxModel = true
            const fallbackBox = yield* Locator.boundingBox(Locator.css("#btn"))
            assert.deepStrictEqual(Option.getOrUndefined(fallbackBox), { x: 25, y: 45, width: 120, height: 40 })
          })
        )
      ).pipe(Effect.provide(mock.layer))

      const cmds = yield* mock.sentCommands
      const ownerCmd = cmds.find((c) => c.method === "DOM.getFrameOwner")
      assert.strictEqual(ownerCmd?.sessionId, "session-1")
      assert.strictEqual(ownerCmd?.params?.frameId, "oopif-target-1")

      const mouseCmds = cmds.filter((c) => c.method === "Input.dispatchMouseEvent")
      assert.isTrue(mouseCmds.length >= 4)
      // All mouse events dispatch on the main page session (session-1) with top-level viewport coordinates
      for (const mc of mouseCmds) {
        assert.strictEqual(mc.sessionId, "session-1")
        assert.strictEqual(mc.params?.x, 157)
        assert.strictEqual(mc.params?.y, 167)
      }

      const shotCmd = cmds.find((c) => c.method === "Page.captureScreenshot")
      assert.strictEqual(shotCmd?.sessionId, "session-1")
      // Viewport clip (97, 147) + Page.getLayoutMetrics scroll (10, 200) = (107, 347)
      assert.deepStrictEqual(shotCmd?.params?.clip, { x: 107, y: 347, width: 120, height: 40, scale: 1 })
    }))
})

describe("Chromium.connect", () => {
  it.effect("forwards headers and enforces openTimeout during HTTP discovery", () =>
    Effect.gen(function*() {
      const seenHeaders: Array<Readonly<Record<string, string>>> = []
      const noopWs = Layer.succeed(Socket.WebSocketConstructor, () => {
        throw new Error("should not open websocket")
      })

      const authClient = HttpClient.make((req) => {
        seenHeaders.push(req.headers)
        return Effect.succeed(HttpClientResponse.fromWeb(req, new Response("{}", { status: 200 })))
      })
      yield* Chromium.connect("http://127.0.0.1:9222", {
        headers: {
          authorization: Redacted.make("Bearer secret-token"),
          "x-client": "effect-test"
        }
      }).pipe(
        Effect.provideService(HttpClient.HttpClient, authClient),
        Effect.provide(noopWs),
        expectBrowserReason("ProtocolError")
      )
      assert.strictEqual(seenHeaders[0]?.authorization, "Bearer secret-token")
      assert.strictEqual(seenHeaders[0]?.["x-client"], "effect-test")

      const hangingClient = HttpClient.make(() => Effect.never)
      const fiber = yield* Chromium.connect("http://127.0.0.1:9222", {
        openTimeout: "500 millis"
      }).pipe(
        Effect.provideService(HttpClient.HttpClient, hangingClient),
        Effect.provide(noopWs),
        expectBrowserReason("TimeoutError"),
        Effect.forkChild
      )
      yield* TestClock.adjust("500 millis")
      const timeoutErr = yield* Fiber.join(fiber)
      assert.strictEqual(timeoutErr.operation, "Chromium.connect")

      // Accepts Effect<string> endpoint and iterable Page.HeadersInput
      seenHeaders.length = 0
      yield* Chromium.connect(Effect.succeed("http://127.0.0.1:9222"), {
        headers: [["X-Auth", Redacted.make("tok-2")]],
        protocols: ["cdp"]
      }).pipe(
        Effect.provideService(HttpClient.HttpClient, authClient),
        Effect.provide(noopWs),
        expectBrowserReason("ProtocolError")
      )
      assert.strictEqual(seenHeaders[0]?.["x-auth"], "tok-2")

      // Uppercase WS:// routes directly to makeWebSocket without invoking HttpClient
      let httpCalled = false
      let wsUrl = ""
      const guardHttp = HttpClient.make(() => {
        httpCalled = true
        return Effect.never
      })
      const captureWs = makeErrorWebSocketLayer((url) => {
        wsUrl = url
      })
      yield* Chromium.connect("WS://127.0.0.1:9222/devtools/browser/abc").pipe(
        Effect.provideService(HttpClient.HttpClient, guardHttp),
        Effect.provide(captureWs),
        expectBrowserReason("TransportError")
      )
      assert.isFalse(httpCalled)
      assert.strictEqual(wsUrl, "WS://127.0.0.1:9222/devtools/browser/abc")
    }))

  it.effect("resolveExecutable searches PATH and rejects directories or non-executable files", () =>
    Effect.gen(function*() {
      const files = new Map<string, { readonly type: "File" | "Directory"; readonly mode: number }>([
        ["/dir-bin/google-chrome", { type: "Directory", mode: 0o755 }],
        ["/nonexec-bin/google-chrome", { type: "File", mode: 0o644 }],
        ["/good-bin/google-chrome", { type: "File", mode: 0o755 }]
      ])
      const fs = FileSystem.makeNoop({
        exists: (path) => Effect.succeed(files.has(path)),
        stat: (path) => {
          const entry = files.get(path)
          return entry !== undefined
            ? Effect.succeed({
              type: entry.type,
              mode: entry.mode,
              mtime: Option.none(),
              atime: Option.none(),
              birthtime: Option.none(),
              dev: 0n,
              ino: Option.none(),
              nlink: Option.none(),
              uid: Option.none(),
              gid: Option.none(),
              rdev: Option.none(),
              size: ByteSize.zero,
              blksize: Option.none(),
              blocks: Option.none()
            })
            : FileSystem.makeNoop({}).stat(path)
        }
      })

      const found = yield* Chromium.resolveExecutable().pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(
          ConfigProvider.ConfigProvider,
          ConfigProvider.fromEnv({ env: { PATH: "/dir-bin:/nonexec-bin:/good-bin" } })
        )
      )
      assert.strictEqual(found, "/good-bin/google-chrome")

      const nonExecErr = yield* Chromium.resolveExecutable({ executablePath: "/nonexec-bin/google-chrome" }).pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        expectBrowserReason("LaunchError")
      )
      assert.include(nonExecErr.description, "not an executable file")
    }))

  it.effect("handles CDP networkidle cache, locale acceptLanguage, non-idempotent eval, exception objectId release, response-stage empty fulfill, response.body loadingFinished wait, auto-attached OOPIF emulation, and interrupt dialog dismiss", () =>
    Effect.gen(function*() {
      const releasedObjectIds: Array<string> = []
      const fulfillBodies: Array<string | undefined> = []
      const dialogResponses: Array<{ readonly accept: boolean }> = []
      const oopifEmulationMethods: Array<string> = []
      const detachedSessions: Array<string> = []
      const oopifUaSeen = yield* Deferred.make<void>()
      const oopifTreeSeen = yield* Deferred.make<void>()
      const dupDetached = yield* Deferred.make<void>()
      let evalCalls = 0
      let bodyCalls = 0

      const mock = yield* makeMockBrowser((cmd) => {
        if (cmd.sessionId === "oopif-auto-sess") {
          oopifEmulationMethods.push(cmd.method)
          if (cmd.method === "Emulation.setUserAgentOverride") {
            Deferred.doneUnsafe(oopifUaSeen, Effect.void)
          }
          if (cmd.method === "Page.getFrameTree") {
            Deferred.doneUnsafe(oopifTreeSeen, Effect.void)
          }
        }
        if (cmd.method === "Target.detachFromTarget") {
          const sid = String(cmd.params?.sessionId ?? "")
          detachedSessions.push(sid)
          if (sid === "oopif-dup-sess") {
            Deferred.doneUnsafe(dupDetached, Effect.void)
          }
          return { result: {} }
        }
        if (cmd.method === "Runtime.releaseObject") {
          releasedObjectIds.push(String(cmd.params?.objectId ?? ""))
          return { result: {} }
        }
        if (cmd.method === "Fetch.fulfillRequest") {
          fulfillBodies.push(cmd.params?.body as string | undefined)
          return { result: {} }
        }
        if (cmd.method === "Page.handleJavaScriptDialog") {
          dialogResponses.push({ accept: Boolean(cmd.params?.accept) })
          return { result: {} }
        }
        if (cmd.method === "Network.getResponseBody") {
          bodyCalls += 1
          if (bodyCalls === 1) {
            return { error: { code: -32000, message: "No data found for resource with given identifier" } }
          }
          return { result: { body: "chunked-ok", base64Encoded: false } }
        }
        if (cmd.method === "Runtime.callFunctionOn") {
          const decl = String(cmd.params?.functionDeclaration ?? "")
          if (decl.includes("mid-nav-side-effect")) {
            evalCalls += 1
            return { error: { code: -32000, message: "Execution context was destroyed." } }
          }
          if (decl.includes("throw-obj-id")) {
            return {
              result: {
                result: { type: "object", subtype: "error" },
                exceptionDetails: {
                  exceptionId: 1,
                  text: "Uncaught",
                  lineNumber: 0,
                  columnNumber: 0,
                  exception: { type: "object", objectId: "err-obj-42", description: "Error: boom" }
                }
              }
            }
          }
          return { result: { result: { type: "string", value: "ok" } } }
        }
        if (cmd.method === "Page.getFrameTree" && cmd.sessionId === "oopif-auto-sess") {
          return {
            result: makeCdpFrameTree({
              id: "oopif-frame-1",
              parentId: "target-1",
              loaderId: "loader-oopif",
              url: "https://sub.test/",
              domainAndRegistry: "sub.test"
            })
          }
        }
        if (cmd.method === "Page.getFrameTree") {
          return {
            result: makeCdpFrameTree({
              id: cmd.sessionId === "session-1" ? "target-1" : "target-2",
              loaderId: "loader-idle",
              url: "https://app.test/",
              domainAndRegistry: "app.test"
            })
          }
        }
        return undefined
      })

      yield* Effect.gen(function*() {
        const pageId = yield* Page.id
        const mainSession = mock.sessionForTarget(pageId)

        // 1. locale without userAgent sets Emulation.setUserAgentOverride({ userAgent: "", acceptLanguage: "fr-FR" })
        const cmds = yield* mock.sentCommands
        const uaCmd = cmds.find((c) => c.method === "Emulation.setUserAgentOverride" && c.sessionId === mainSession)
        assert.strictEqual(uaCmd?.params?.userAgent, "")
        assert.strictEqual(uaCmd?.params?.acceptLanguage, "fr-FR")
        assert.isTrue(cmds.some((c) => c.method === "Target.setAutoAttach" && c.sessionId === mainSession))

        // 2. Auto-attached OOPIF received context emulation overrides & forwarded setExtraHeaders
        mock.pushEvent(
          "Target.attachedToTarget",
          {
            sessionId: "oopif-auto-sess",
            targetInfo: { targetId: "oopif-frame-1", type: "iframe", title: "", url: "https://sub.test/" },
            waitingForDebugger: false
          },
          mainSession
        )
        yield* Deferred.await(oopifUaSeen)
        yield* Deferred.await(oopifTreeSeen)
        // Sending a duplicate attach for the same targetId synchronizes behind oopifSemaphore,
        // proving the first attach completed registration AND verifying the duplicate session is detached.
        mock.pushEvent(
          "Target.attachedToTarget",
          {
            sessionId: "oopif-dup-sess",
            targetInfo: { targetId: "oopif-frame-1", type: "iframe", title: "", url: "https://sub.test/" },
            waitingForDebugger: false
          },
          mainSession
        )
        yield* Deferred.await(dupDetached)
        assert.include(detachedSessions, "oopif-dup-sess")
        yield* Page.setExtraHeaders({ "x-custom": "v2" })
        assert.include(oopifEmulationMethods, "Emulation.setUserAgentOverride")
        assert.include(oopifEmulationMethods, "Network.setExtraHTTPHeaders")

        // 3. waitForLoadState("networkidle") returns immediately when networkIdle already fired for loaderId
        mock.pushEvent("Page.lifecycleEvent", {
          frameId: pageId,
          loaderId: "loader-idle",
          name: "networkIdle",
          timestamp: 1
        }, mainSession)
        yield* Effect.yieldNow
        yield* Effect.yieldNow
        yield* Page.waitForLoadState("networkidle")

        // 4. callFunction does NOT retry mid-execution "Execution context was destroyed." (avoids double side-effect)
        mock.pushEvent("Runtime.executionContextCreated", {
          context: { id: 77, origin: "https://app.test", name: "", auxData: { frameId: pageId, isDefault: true } }
        }, mainSession)
        yield* Effect.yieldNow
        yield* Effect.yieldNow
        yield* Page.evaluate(() => "mid-nav-side-effect").pipe(expectBrowserReason("ProtocolError"))
        assert.strictEqual(evalCalls, 1)

        // 5. Thrown exception objectId is released via Runtime.releaseObject
        yield* Page.evaluate(() => "throw-obj-id").pipe(expectBrowserReason("EvaluationError"))
        assert.include(releasedObjectIds, "err-obj-42")

        // 6. Intercept.empty() at response stage sends body: "" (not undefined, which would keep server body)
        yield* Effect.gen(function*() {
          mock.pushEvent(
            "Fetch.requestPaused",
            {
              requestId: "resp-empty-1",
              request: { url: "https://app.test/empty", method: "GET", headers: {} },
              frameId: pageId,
              resourceType: "Fetch",
              responseStatusCode: 200,
              responseHeaders: []
            },
            mainSession
          )
          yield* Effect.yieldNow
          yield* Effect.yieldNow
        }).pipe(
          Intercept.withRoute(
            Intercept.route({ urlPattern: "https://app.test/empty", stage: "response" }, () => Intercept.empty())
          )
        )
        assert.strictEqual(fulfillBodies[0], "")

        // 7. response.body waits for Network.loadingFinished when getResponseBody initially reports no data found
        const resp = yield* Page.expectEvent(
          Effect.sync(() => {
            mock.pushEvent(
              "Network.responseReceived",
              {
                requestId: "slow-body-1",
                response: { url: "https://app.test/slow", status: 200, statusText: "OK", headers: {} }
              },
              mainSession
            )
          }),
          "response"
        )
        const bodyFiber = yield* resp.body.pipe(Effect.forkChild)
        yield* Effect.yieldNow
        yield* Effect.yieldNow
        mock.pushEvent(
          "Network.loadingFinished",
          { requestId: "slow-body-1", timestamp: 2, encodedDataLength: 10 },
          mainSession
        )
        const bytes = yield* Fiber.join(bodyFiber)
        assert.strictEqual(new TextDecoder().decode(bytes), "chunked-ok")

        // 8. Interrupting an in-flight JS dialog handler during page teardown auto-dismisses the prompt
        const dlgStarted = yield* Deferred.make<void>()
        yield* Effect.gen(function*() {
          const subSession = mock.sessionForTarget(yield* Page.id)
          mock.pushEvent(
            "Page.javascriptDialogOpening",
            { url: "https://app.test", message: "hang", type: "confirm", defaultPrompt: "" },
            subSession
          )
          yield* Deferred.await(dlgStarted)
        }).pipe(
          Dialog.withHandler(() => Deferred.succeed(dlgStarted, undefined).pipe(Effect.andThen(Effect.never))),
          Page.withNew
        )
        assert.isTrue(dialogResponses.some((r) => r.accept === false))
      }).pipe(Page.withNew, BrowserContext.withNew({ locale: "fr-FR" }), Effect.provide(mock.layer))
    }))

  it.effect("surfaces TransportError/LaunchError on layerWebSocket, launchCdp, and layerLaunchCdp", () =>
    Effect.gen(function*() {
      const wsLayer = makeErrorWebSocketLayer()
      yield* Effect.void.pipe(
        Effect.provide(Chromium.layerWebSocket("ws://127.0.0.1:9999/devtools/browser/1")),
        Effect.provide(wsLayer),
        expectBrowserReason("TransportError")
      )
      const missingFs = FileSystem.makeNoop({ exists: () => Effect.succeed(false) })
      const noopSpawner = Layer.succeed(
        ChildProcessSpawner.ChildProcessSpawner,
        ChildProcessSpawner.make(() => Effect.die("unused"))
      )
      yield* Chromium.launchCdp({ executablePath: "/no/chrome" }).pipe(
        Effect.provideService(FileSystem.FileSystem, missingFs),
        Effect.provide(noopSpawner),
        expectBrowserReason("LaunchError")
      )
      yield* Effect.void.pipe(
        Effect.provide(Chromium.layerLaunchCdp({ executablePath: "/no/chrome" })),
        Effect.provideService(FileSystem.FileSystem, missingFs),
        Effect.provide(noopSpawner),
        expectBrowserReason("LaunchError")
      )
    }))

  it.effect("does not leak CDP downloads across BrowserContexts when source tab closes", () =>
    Effect.gen(function*() {
      const mock = yield* makeMockBrowser(undefined, { downloadsPath: "/tmp/cdp-dl" })
      let receivedInB = false

      yield* Effect.gen(function*() {
        // Context A creates a target announced via targetCreated, then closes
        mock.pushEvent("Target.targetCreated", {
          targetInfo: {
            targetId: "ctxA-tab",
            type: "page",
            title: "",
            url: "https://a.test",
            browserContextId: "ctx-a-closed"
          }
        })
        yield* Effect.yieldNow

        // Only Context B has an active page
        yield* Effect.gen(function*() {
          const dlFiber = yield* Page.expectEvent(
            Effect.sync(() => {
              mock.pushEvent("Browser.downloadWillBegin", {
                frameId: "ctxA-tab",
                guid: "dl-leak-1",
                url: "https://a.test/secret.pdf",
                suggestedFilename: "secret.pdf"
              })
            }),
            "download"
          ).pipe(
            Effect.tap(() =>
              Effect.sync(() => {
                receivedInB = true
              })
            ),
            Browser.withDefaultTimeout("50 millis"),
            expectBrowserReason("TimeoutError"),
            Effect.forkChild
          )
          yield* TestClock.adjust("50 millis")
          yield* Fiber.join(dlFiber)
        }).pipe(Page.withNew, BrowserContext.withNew({ acceptDownloads: true }))
      }).pipe(Effect.provide(mock.layer))

      assert.isFalse(receivedInB)
    }))

  it.effect("fails immediately on response.body for an old settled response after >512 subsequent responses and propagates transport errors", () =>
    Effect.gen(function*() {
      let bodyCalls = 0
      const mock = yield* makeMockBrowser((cmd) => {
        if (cmd.method === "Network.getResponseBody") {
          bodyCalls += 1
          return {
            error: {
              code: -32000,
              message: "No data found for resource with given identifier"
            }
          }
        }
        return undefined
      })

      yield* Effect.gen(function*() {
        const pageId = yield* Page.id
        const sessionId = mock.sessionForTarget(pageId)!
        const sub = yield* Page.subscribe("response")
        mock.pushEvent(
          "Network.responseReceived",
          {
            requestId: "old-req",
            frameId: pageId,
            response: { url: "https://app.test/old", status: 200, statusText: "OK", headers: {} }
          },
          sessionId
        )
        mock.pushEvent(
          "Network.loadingFinished",
          { requestId: "old-req", timestamp: 1, encodedDataLength: 5 },
          sessionId
        )
        for (let i = 0; i < 520; i++) {
          const reqId = `later-${i}`
          mock.pushEvent(
            "Network.responseReceived",
            {
              requestId: reqId,
              frameId: pageId,
              response: { url: `https://app.test/${i}`, status: 200, statusText: "OK", headers: {} }
            },
            sessionId
          )
          mock.pushEvent(
            "Network.loadingFinished",
            { requestId: reqId, timestamp: i + 2, encodedDataLength: 1 },
            sessionId
          )
        }
        // Drain all 521 responses so old-req's loadingFinished and the 520 subsequent events have been processed
        const collected = yield* Stream.runCollect(Stream.take(sub, 521))
        const first = collected[0]!
        assert.strictEqual(first.requestId, "old-req")
        const reason = yield* first.body.pipe(expectBrowserReason("ProtocolError"))
        assert.include(reason.description ?? "", "No data found for resource with given identifier")
        assert.strictEqual(bodyCalls, 1)

        // RequestId reuse after settle does not cross-talk with an earlier response handle
        mock.pushEvent(
          "Network.responseReceived",
          {
            requestId: "old-req",
            frameId: pageId,
            response: { url: "https://app.test/reused", status: 200, statusText: "OK", headers: {} }
          },
          sessionId
        )
        yield* Stream.runCollect(Stream.take(sub, 1))
        yield* first.body.pipe(expectBrowserReason("ProtocolError"))
        assert.strictEqual(bodyCalls, 2)
      }).pipe(Page.withIsolated(), Effect.provide(mock.layer))

      // Transport errors propagate through Page.subscribe("response") instead of completing as Done
      const ctrl = yield* makeControllableCdpBrowser(() => false)
      yield* Effect.gen(function*() {
        const sub = yield* Page.subscribe("response")
        const collectFiber = yield* Effect.forkChild(
          Stream.runCollect(sub).pipe(expectBrowserReason("TransportError"))
        )
        yield* Effect.yieldNow
        ctrl.failTransport(
          new CdpError.CdpError({ reason: new CdpError.TransportError({ description: "socket dropped" }) })
        )
        const err = yield* Fiber.join(collectFiber)
        assert.include(err.description ?? "", "socket dropped")
      }).pipe(Page.withIsolated(), Effect.provide(ctrl.layer))
    }))

  it.effect("falls back to globalThis on missing execution context CDP protocol errors but not -32602 invalid params", () =>
    Effect.gen(function*() {
      const messages = [
        "No execution context",
        "uniqueContextId not found",
        "Cannot find execution context"
      ]
      let msgIndex = 0
      let invalidParamsMode = false
      const mock = yield* makeMockBrowser((cmd) => {
        if (cmd.method === "Runtime.evaluate" && cmd.params?.expression === "globalThis") {
          return { result: { result: { type: "object", objectId: "global-obj" } } }
        }
        if (cmd.method === "Runtime.callFunctionOn") {
          if (invalidParamsMode) {
            return {
              error: {
                code: -32602,
                message: "executionContextId and uniqueContextId cannot both be specified"
              }
            }
          }
          if (cmd.params?.executionContextId !== undefined) {
            return { error: { code: -32000, message: messages[msgIndex++]! } }
          }
          return { result: { result: { type: "number", value: msgIndex } } }
        }
        return undefined
      })

      yield* Effect.gen(function*() {
        const pageId = yield* Page.id
        const sessionId = mock.sessionForTarget(pageId)!
        for (let i = 0; i < messages.length; i++) {
          mock.pushEvent(
            "Runtime.executionContextCreated",
            {
              context: {
                id: 100 + i,
                origin: "https://app.test",
                name: "",
                auxData: { frameId: pageId, isDefault: true }
              }
            },
            sessionId
          )
          yield* Effect.yieldNow
          yield* Effect.yieldNow
          assert.strictEqual(yield* Page.evaluate(() => 1), i + 1)
        }

        // Permanent -32602 referencing uniqueContextId must fail without globalThis fallback
        invalidParamsMode = true
        mock.pushEvent(
          "Runtime.executionContextCreated",
          {
            context: {
              id: 200,
              origin: "https://app.test",
              name: "",
              auxData: { frameId: pageId, isDefault: true }
            }
          },
          sessionId
        )
        yield* Effect.yieldNow
        yield* Effect.yieldNow
        const err = yield* Page.evaluate(() => 1).pipe(expectBrowserReason("ProtocolError"))
        assert.strictEqual(err.code, -32602)
      }).pipe(Page.withIsolated(), Effect.provide(mock.layer))
    }))

  it.effect("clears held mouse button on no-delay Mouse.click, preserves other held buttons, handles clickCount 0, and interrupts pipelined clicks", () =>
    Effect.gen(function*() {
      const mouseEvents: Array<Record<string, unknown>> = []
      const threeHeld = Deferred.makeUnsafe<void>()
      let holdClick = false
      let heldCount = 0
      const ctrl = yield* makeControllableCdpBrowser((cmd, { hold, reply }) => {
        if (cmd.method === "Input.dispatchMouseEvent") {
          mouseEvents.push(cmd.params ?? {})
          if (holdClick) {
            hold()
            if (++heldCount === 3) Deferred.doneUnsafe(threeHeld, Exit.void)
          } else {
            reply({})
          }
          return true
        }
        return false
      })

      yield* Effect.gen(function*() {
        yield* Mouse.down({ button: "left" })
        // clickCount: 0 moves without releasing held left button
        mouseEvents.length = 0
        yield* Mouse.click(5, 6, { button: "left", clickCount: 0 })
        assert.strictEqual(mouseEvents.length, 1)
        assert.strictEqual(mouseEvents[0]?.buttons, 1)

        // Re-clicking already-held left button sends released buttons: 0 and clears pressed state
        mouseEvents.length = 0
        yield* Mouse.click(10, 20, { button: "left" })
        assert.deepStrictEqual(
          mouseEvents.map((e) => [e.type, e.buttons]),
          [["mouseMoved", 1], ["mousePressed", 1], ["mouseReleased", 0]]
        )
        mouseEvents.length = 0
        yield* Mouse.move(30, 40)
        assert.strictEqual(mouseEvents[0]?.buttons, 0)

        // Left-clicking while right button (bit 2) is held preserves right bit across release
        yield* Mouse.down({ button: "right" })
        mouseEvents.length = 0
        yield* Mouse.click(15, 25, { button: "left" })
        assert.deepStrictEqual(
          mouseEvents.map((e) => [e.type, e.buttons]),
          [["mouseMoved", 2], ["mousePressed", 3], ["mouseReleased", 2]]
        )
        yield* Mouse.up({ button: "right" })

        // Pipelined click waiting on a stalled reply (e.g. blocking dialog) is interruptible
        holdClick = true
        const clickFiber = yield* Effect.forkChild(Mouse.click(50, 60))
        yield* Deferred.await(threeHeld)
        yield* Fiber.interrupt(clickFiber)
        const exit = yield* Fiber.await(clickFiber)
        assert.isTrue(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause))
      }).pipe(Page.withIsolated(), Effect.provide(ctrl.layer))
    }))

  it.effect("dismisses CDP dialog when interrupted while handleJavaScriptDialog accept RPC is in flight", () =>
    Effect.gen(function*() {
      const dialogReplies: Array<boolean> = []
      const acceptInFlight = Deferred.makeUnsafe<void>()
      const ctrl = yield* makeControllableCdpBrowser((cmd, { hold, reply }) => {
        if (cmd.method === "Page.handleJavaScriptDialog") {
          const accept = Boolean(cmd.params?.accept)
          dialogReplies.push(accept)
          if (accept) {
            hold()
            Deferred.doneUnsafe(acceptInFlight, Exit.void)
          } else {
            reply({})
          }
          return true
        }
        return false
      })

      yield* Effect.gen(function*() {
        const pageId = yield* Page.id
        const sessionId = ctrl.sessionForTarget(pageId)!
        ctrl.pushEvent(
          "Page.javascriptDialogOpening",
          { type: "confirm", message: "mid-rpc", url: "https://app.test/" },
          sessionId
        )
        yield* Deferred.await(acceptInFlight)
      }).pipe(
        Dialog.withHandler(() => Dialog.accept()),
        Page.withNew,
        BrowserContext.withNew(),
        Effect.provide(ctrl.layer)
      )

      assert.deepStrictEqual(dialogReplies, [true, false])
    }))

  it.effect("treats FileSystem.makeNoop stat NotFound as missing rather than executable", () =>
    Effect.gen(function*() {
      const fs = FileSystem.makeNoop({ exists: () => Effect.succeed(true) })
      const reason = yield* Chromium.resolveExecutable({ executablePath: "/usr/bin/chromium" }).pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        expectBrowserReason("LaunchError")
      )
      assert.include(reason.description, "does not exist")
    }))

  it.effect("removes OOPIF init scripts removed in flight or before oopifSessions registration", () =>
    Effect.gen(function*() {
      const removedOnOopif: Array<string> = []
      const secondOopifAddHeld = Deferred.makeUnsafe<{ readonly respond: (r?: Record<string, unknown>) => void }>()
      const oopifAttached = Deferred.makeUnsafe<void>()
      let mainSeq = 0
      let oopifSeq = 0
      const ctrl = yield* makeControllableCdpBrowser((cmd, { hold, reply }) => {
        if (cmd.method === "Page.addScriptToEvaluateOnNewDocument") {
          if (cmd.sessionId === "oopif-sess-1") {
            const idx = ++oopifSeq
            if (idx === 1) {
              reply({ identifier: "oopif-script-1" })
              return true
            }
            const held = hold()
            Deferred.doneUnsafe(secondOopifAddHeld, Exit.succeed(held))
            return true
          }
          reply({ identifier: `main-script-${++mainSeq}` })
          return true
        }
        if (cmd.method === "Page.removeScriptToEvaluateOnNewDocument") {
          if (cmd.sessionId === "oopif-sess-1") {
            removedOnOopif.push(String(cmd.params?.identifier))
          }
          reply({})
          return true
        }
        if (cmd.method === "Page.getFrameTree" && cmd.sessionId === "oopif-sess-1") {
          reply(makeCdpFrameTree({ id: "oopif-frame-1", url: "https://sub.test/" }))
          return true
        }
        if (cmd.method === "Runtime.runIfWaitingForDebugger" && cmd.sessionId === "oopif-sess-1") {
          reply({})
          Deferred.doneUnsafe(oopifAttached, Exit.void)
          return true
        }
        return false
      })

      yield* Effect.gen(function*() {
        const pageId = yield* Page.id
        const mainSession = ctrl.sessionForTarget(pageId)!
        const scope1 = yield* Scope.make()
        const scope2 = yield* Scope.make()
        yield* Layer.buildWithScope(Page.layerInitScript(() => {}), scope1)
        yield* Layer.buildWithScope(Page.layerInitScript(() => {}), scope2)

        ctrl.pushEvent(
          "Target.attachedToTarget",
          {
            sessionId: "oopif-sess-1",
            targetInfo: {
              targetId: "oopif-frame-1",
              type: "iframe",
              title: "",
              url: "https://sub.test/",
              attached: true
            },
            waitingForDebugger: true
          },
          mainSession
        )
        const held2 = yield* Deferred.await(secondOopifAddHeld)
        // Script 1 finished before oopifSessions.set; script 2 is still in flight
        yield* Scope.close(scope1, Exit.void)
        yield* Scope.close(scope2, Exit.void)
        held2.respond({ identifier: "oopif-script-2" })
        yield* Deferred.await(oopifAttached)
      }).pipe(Page.withIsolated(), Effect.provide(ctrl.layer))

      assert.deepStrictEqual(removedOnOopif, ["oopif-script-1", "oopif-script-2"])
    }))

  it.effect("does not misroute detached OOPIF paused-request settlement onto the main CDP session", () =>
    Effect.gen(function*() {
      const mainFetchCommands: Array<string> = []
      const oopifFetchEnabled = Deferred.makeUnsafe<void>()
      const handlerEntered = Deferred.makeUnsafe<void>()
      const releaseHandler = Deferred.makeUnsafe<void>()
      const oopifDetached = Deferred.makeUnsafe<void>()
      let mainSession = ""
      const ctrl = yield* makeControllableCdpBrowser((cmd, { reply }) => {
        if (cmd.method === "Fetch.enable" && cmd.sessionId === "oopif-int-1") {
          reply({})
          Deferred.doneUnsafe(oopifFetchEnabled, Exit.void)
          return true
        }
        if (cmd.method === "Page.getFrameTree" && cmd.sessionId === "oopif-int-1") {
          reply(makeCdpFrameTree({ id: "oopif-int-frame", url: "https://sub.test/" }))
          return true
        }
        if (cmd.method.startsWith("Fetch.") && cmd.method !== "Fetch.enable" && cmd.method !== "Fetch.disable") {
          if (cmd.sessionId === mainSession) mainFetchCommands.push(`${cmd.method}:${String(cmd.params?.requestId)}`)
          reply({})
          return true
        }
        if (cmd.method === "Target.detachFromTarget" && cmd.params?.sessionId === "oopif-int-1") {
          reply({})
          Deferred.doneUnsafe(oopifDetached, Exit.void)
          return true
        }
        return false
      })

      yield* Effect.gen(function*() {
        const pageId = yield* Page.id
        mainSession = ctrl.sessionForTarget(pageId)!
        yield* Effect.gen(function*() {
          ctrl.pushEvent(
            "Target.attachedToTarget",
            {
              sessionId: "oopif-int-1",
              targetInfo: { targetId: "oopif-int-frame", type: "iframe", title: "", url: "https://sub.test/" },
              waitingForDebugger: false
            },
            mainSession
          )
          yield* Deferred.await(oopifFetchEnabled)
          ctrl.pushEvent(
            "Fetch.requestPaused",
            {
              requestId: "interception-job-1.0",
              request: { url: "https://sub.test/api", method: "GET", headers: {} },
              frameId: "oopif-int-frame",
              resourceType: "Fetch"
            },
            "oopif-int-1"
          )
          yield* Deferred.await(handlerEntered)
          // Detach OOPIF while route handler is suspended and wait for oopifScope finalizer
          ctrl.pushEvent("Target.detachedFromTarget", { sessionId: "oopif-int-1", targetId: "oopif-int-frame" })
          yield* Deferred.await(oopifDetached)
          Deferred.doneUnsafe(releaseHandler, Exit.void)
          yield* Effect.yieldNow
          yield* Effect.yieldNow
        }).pipe(
          Intercept.withRoute(
            Intercept.route("https://sub.test/**", () =>
              Effect.gen(function*() {
                Deferred.doneUnsafe(handlerEntered, Exit.void)
                yield* Deferred.await(releaseHandler)
                return Intercept.abort()
              }))
          )
        )
      }).pipe(Page.withIsolated(), Effect.provide(ctrl.layer))

      assert.deepStrictEqual(mainFetchCommands, [])
    }))
})
