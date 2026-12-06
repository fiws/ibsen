import { Browser, Chromium, Frame, Locator, Page } from "ibsen"
import * as CdpPage from "@ibsen/cdp-protocol/Page"
import { assert, describe, it } from "@effect/vitest"
import {
  ByteSize,
  type Cause,
  ConfigProvider,
  Effect,
  Fiber,
  FileSystem,
  Layer,
  Option,
  Queue,
  Redacted,
  Sink,
  Stream
} from "effect"
import * as HttpClient from "effect/http/HttpClient"
import * as HttpClientResponse from "effect/http/HttpClientResponse"
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner"
import * as Socket from "effect/socket/Socket"
import * as TestClock from "effect/testing/TestClock"
import {
  expectBrowserReason,
  makeCdpFrameTree,
  makeMockBidiBrowser,
  makeMockBrowser,
  makeMockChildProcessHandle
} from "./fixtures.ts"

describe("Chromium launcher", () => {
  it.effect("resolves configured executablePath, ConfigProvider env vars, or fails with LaunchError", () =>
    Effect.gen(function*() {
      const existing = new Set(["/opt/chromium/chrome", "/env/chromium"])
      const fs = FileSystem.makeNoop({
        exists: (path) => Effect.succeed(existing.has(path))
      })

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

      const fs = FileSystem.makeNoop({
        exists: (path) => Effect.succeed(path === "/usr/bin/chromium"),
        makeTempDirectoryScoped: () => Effect.succeed("/tmp/ibsen-test-profile")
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
      assert.include(spawnedArgs, "--user-data-dir=/tmp/ibsen-test-profile")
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

        const fs = FileSystem.makeNoop({
          exists: (path) => Effect.succeed(path === "/usr/bin/chromium"),
          makeTempDirectoryScoped: () => Effect.succeed("/tmp/ibsen-test-profile")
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
      const fs = FileSystem.makeNoop({
        exists: (path) => Effect.succeed(path === "/usr/bin/chromium"),
        makeTempDirectoryScoped: () => Effect.succeed("/tmp/ibsen-crash-test")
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
      const captureWs = Layer.succeed(Socket.WebSocketConstructor, (url) => {
        wsUrl = url
        const fake = Object.assign(new EventTarget(), { close: () => {} }) as unknown as WebSocket
        queueMicrotask(() => fake.dispatchEvent(new Event("error")))
        return fake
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
})
