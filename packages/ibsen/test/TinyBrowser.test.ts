import * as Session from "@ibsen/bidi-protocol/Session"
import {
  Browser,
  BrowserContext,
  BrowserPool,
  Chromium,
  Dialog,
  Intercept,
  Locator,
  Page,
  TinyBrowser
} from "ibsen"
import { Dialogs, Network, Play } from "ibsen/testing"
import { NodeServices } from "@effect/platform-node"
import { assert, describe, it } from "@effect/vitest"
import { ConfigProvider, Effect, Fiber, FileSystem, Layer, Option, Redacted, Schema, Stream } from "effect"
import { FetchHttpClient } from "effect/http"
import * as ChildProcess from "effect/process/ChildProcess"
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner"
import * as Socket from "effect/socket/Socket"
import * as TestClock from "effect/testing/TestClock"
import * as NodeFs from "node:fs"
import * as NodeHttp from "node:http"
import * as NodePath from "node:path"
import {
  expectBrowserReason,
  makeMockBidiBrowser,
  makeMockChildProcessHandle,
  makeMockWebSocketLayer,
  type SentBidiCommand
} from "./fixtures.ts"

const makeTinyBidiWsLayer = (onConnect?: ((url: string) => void) | undefined) =>
  makeMockWebSocketLayer(
    (data, { sendMessage }) => {
      const cmd = JSON.parse(data) as SentBidiCommand
      let result: Record<string, unknown> = {}
      if (cmd.method === "session.status") result = { ready: true, message: "" }
      if (cmd.method === "session.new") {
        result = {
          sessionId: "tb-1",
          capabilities: {
            acceptInsecureCerts: false,
            browserName: "tinybrowser",
            browserVersion: "0.0.17",
            platformName: "linux",
            setWindowRect: true,
            userAgent: "TinyBrowser/0.0.17"
          }
        }
      }
      if (cmd.method === "session.subscribe") result = { subscription: "sub-1" }
      sendMessage({ type: "success", id: cmd.id, result })
    },
    onConnect !== undefined ? { onConnect } : undefined
  )

describe("TinyBrowser", () => {
  it.effect("resolves executablePath, ConfigProvider env vars, install dirs, PATH, and fails with LaunchError", () =>
    Effect.gen(function*() {
      const existing = new Set([
        "/opt/tinybrowser/tinybrowser",
        "/env/tinybrowser-path",
        "/env/tinybrowser-binary",
        "/home/dev/.local/bin/tinybrowser",
        "C:\\Users\\dev\\AppData\\Local\\tinybrowser\\bin\\tinybrowser.exe",
        "/path/bin/tinybrowser",
        "C:\\Tools\\tinybrowser.exe"
      ])
      const fs = FileSystem.makeNoop({ exists: (path) => Effect.succeed(existing.has(path)) })

      assert.strictEqual(
        yield* TinyBrowser.resolveExecutable({ executablePath: "/opt/tinybrowser/tinybrowser" }).pipe(
          Effect.provideService(FileSystem.FileSystem, fs)
        ),
        "/opt/tinybrowser/tinybrowser"
      )
      assert.strictEqual(
        yield* TinyBrowser.resolveExecutable().pipe(
          Effect.provideService(FileSystem.FileSystem, fs),
          Effect.provideService(
            ConfigProvider.ConfigProvider,
            ConfigProvider.fromEnv({
              env: { TINYBROWSER_PATH: "/env/tinybrowser-path", TINYBROWSER_BINARY: "/env/tinybrowser-binary" }
            })
          )
        ),
        "/env/tinybrowser-path"
      )
      assert.strictEqual(
        yield* TinyBrowser.resolveExecutable().pipe(
          Effect.provideService(FileSystem.FileSystem, fs),
          Effect.provideService(
            ConfigProvider.ConfigProvider,
            ConfigProvider.fromEnv({ env: { HOME: "/home/dev" } })
          )
        ),
        "/home/dev/.local/bin/tinybrowser"
      )
      assert.strictEqual(
        yield* TinyBrowser.resolveExecutable().pipe(
          Effect.provideService(FileSystem.FileSystem, fs),
          Effect.provideService(
            ConfigProvider.ConfigProvider,
            ConfigProvider.fromEnv({ env: { LOCALAPPDATA: "C:\\Users\\dev\\AppData\\Local" } })
          )
        ),
        "C:\\Users\\dev\\AppData\\Local\\tinybrowser\\bin\\tinybrowser.exe"
      )
      assert.strictEqual(
        yield* TinyBrowser.resolveExecutable().pipe(
          Effect.provideService(FileSystem.FileSystem, fs),
          Effect.provideService(
            ConfigProvider.ConfigProvider,
            ConfigProvider.fromEnv({ env: { PATH: "C:\\Missing;\"C:\\Tools\"" } })
          )
        ),
        "C:\\Tools\\tinybrowser.exe"
      )

      const missing = yield* TinyBrowser.resolveExecutable({ executablePath: "/missing/tinybrowser" }).pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        expectBrowserReason("LaunchError")
      )
      assert.strictEqual(missing.executablePath, "/missing/tinybrowser")
    }))

  it.effect("isolates daemon env, forwards CLI args, parses split JSON ready line, and normalizes connect URLs", () =>
    Effect.gen(function*() {
      const captured: { args: ReadonlyArray<string>; env: Record<string, unknown> | undefined } = {
        args: [],
        env: undefined
      }
      const urls: Array<string> = []
      const encoder = new TextEncoder()

      const mockHandle = makeMockChildProcessHandle({
        pid: 777,
        stdout: Stream.make(
          encoder.encode("{\"profile\":\"work\",\"pid\":777,"),
          encoder.encode("\"host\":\"127.0.0.1\",\"port\":41234,\"url\":\"http://127.0.0.1:41234\"}\n")
        ),
        stderr: Stream.make(encoder.encode("INFO starting\n"))
      })
      const spawner = ChildProcessSpawner.make((command) => {
        if (command._tag === "StandardCommand") {
          captured.args = command.args as ReadonlyArray<string>
          captured.env = command.options.env as Record<string, unknown> | undefined
        }
        return Effect.succeed(mockHandle)
      })
      const fs = FileSystem.makeNoop({
        exists: (path) => Effect.succeed(path === "/usr/local/bin/tinybrowser"),
        makeTempDirectoryScoped: (opts) => Effect.succeed(`/tmp/${opts?.prefix ?? "tmp"}test`)
      })

      const ver = yield* Browser.version.pipe(
        Effect.provide(
          TinyBrowser.layerLaunch({
            executablePath: "/usr/local/bin/tinybrowser",
            profile: "work",
            port: 0,
            sandbox: false,
            args: ["--log-level", "debug"]
          }).pipe(
            Layer.provide(Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner)),
            Layer.provide(Layer.succeed(FileSystem.FileSystem, fs)),
            Layer.provide(makeTinyBidiWsLayer((u) => urls.push(u)))
          )
        )
      )

      assert.deepStrictEqual(captured.args, [
        "daemon",
        "serve",
        "--profile",
        "work",
        "--port",
        "0",
        "--no-sandbox",
        "--log-level",
        "debug"
      ])
      assert.strictEqual(captured.env?.XDG_DATA_HOME, "/tmp/effect-tinybrowser-test")
      assert.isTrue("XDG_RUNTIME_DIR" in (captured.env ?? {}))
      assert.isUndefined(captured.env?.XDG_RUNTIME_DIR)
      assert.isTrue("TINYBROWSER_START_HANDSHAKE" in (captured.env ?? {}))
      assert.isUndefined(captured.env?.TINYBROWSER_START_HANDSHAKE)
      assert.strictEqual(urls[0], "ws://127.0.0.1:41234/session")
      assert.strictEqual(ver.product, "tinybrowser/0.0.17")

      yield* Browser.version.pipe(
        Effect.provide(
          TinyBrowser.layerConnect(Effect.succeed("https://127.0.0.1:41234/session/abc")).pipe(
            Layer.provide(makeTinyBidiWsLayer((u) => urls.push(u)))
          )
        )
      )
      assert.strictEqual(urls[1], "wss://127.0.0.1:41234/session/abc")
    }))

  it.effect("reports LaunchError diagnostics on early exit and launchTimeout, and maps unsupported BiDi commands", () =>
    Effect.gen(function*() {
      const encoder = new TextEncoder()
      const fs = FileSystem.makeNoop({
        exists: (path) => Effect.succeed(path === "/usr/local/bin/tinybrowser"),
        makeTempDirectoryScoped: () => Effect.succeed("/tmp/effect-tinybrowser-err")
      })

      const crashErr = yield* Effect.scoped(
        TinyBrowser.launch({ executablePath: "/usr/local/bin/tinybrowser" })
      ).pipe(
        Effect.provideService(
          ChildProcessSpawner.ChildProcessSpawner,
          ChildProcessSpawner.make(() =>
            Effect.succeed(
              makeMockChildProcessHandle({
                pid: 991,
                exitCode: 2,
                isRunning: false,
                stdout: Stream.empty,
                stderr: Stream.succeed(encoder.encode("error: bind failed\n"))
              })
            )
          )
        ),
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provide(makeTinyBidiWsLayer()),
        expectBrowserReason("LaunchError")
      )
      assert.strictEqual(crashErr.exitCode, 2)
      assert.include(crashErr.stderr ?? "", "bind failed")

      const fiber = yield* Effect.scoped(
        TinyBrowser.launch({ executablePath: "/usr/local/bin/tinybrowser", launchTimeout: "500 millis" })
      ).pipe(
        Effect.provideService(
          ChildProcessSpawner.ChildProcessSpawner,
          ChildProcessSpawner.make(() => Effect.succeed(makeMockChildProcessHandle({ pid: 992, stdout: Stream.never })))
        ),
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provide(makeTinyBidiWsLayer()),
        expectBrowserReason("LaunchError"),
        Effect.forkChild
      )
      yield* TestClock.adjust("500 millis")
      assert.include((yield* Fiber.join(fiber)).description ?? "", "Timed out waiting for TinyBrowser daemon endpoint")

      const bidiMock = yield* makeMockBidiBrowser((cmd) => {
        if (cmd.method === "browsingContext.print" || cmd.method === "emulation.setNetworkConditions") {
          return { error: "unknown command", message: "not implemented" }
        }
        return undefined
      })
      yield* Effect.gen(function*() {
        const client = yield* TinyBrowser.bidi
        assert.isDefined(client)
        const status = yield* Page.withIsolated(
          Effect.gen(function*() {
            const ctxId = yield* TinyBrowser.bidiContext
            assert.isString(ctxId)
            return yield* TinyBrowser.send(Session.status)
          })
        )
        assert.isBoolean(status.ready)
        const pdfErr = yield* Page.withIsolated(Page.pdf()).pipe(expectBrowserReason("UnsupportedError"))
        assert.strictEqual(pdfErr.feature, "pdf")
        const offlineErr = yield* BrowserContext.withNew({ offline: true })(Effect.void).pipe(
          expectBrowserReason("UnsupportedError")
        )
        assert.strictEqual(offlineErr.feature, "offline")
      }).pipe(Effect.provide(bidiMock.layer))

      // makeWebSocket does not upgrade HTTP schemes (unlike connect) and forwards headers/protocols
      let seenWsUrl = ""
      let seenWsOptions:
        | { readonly headers?: Readonly<Record<string, string>>; readonly protocols?: unknown }
        | undefined
      const captureWs = Layer.succeed(Socket.WebSocketConstructor, (url, options) => {
        seenWsUrl = url
        seenWsOptions = options as typeof seenWsOptions
        const fake = Object.assign(new EventTarget(), { close: () => {} }) as unknown as WebSocket
        queueMicrotask(() => fake.dispatchEvent(new Event("error")))
        return fake
      })
      yield* TinyBrowser.makeWebSocket("http://127.0.0.1:41234", {
        headers: [["X-Tiny-Token", Redacted.make("tiny-secret")]],
        protocols: ["bidi"]
      }).pipe(Effect.provide(captureWs), expectBrowserReason("TransportError"))
      assert.strictEqual(seenWsUrl, "http://127.0.0.1:41234/session")
      assert.strictEqual(seenWsOptions?.headers?.["x-tiny-token"], "tiny-secret")
      assert.deepStrictEqual(seenWsOptions?.protocols, ["bidi"])

      // launch retains Redacted XDG_DATA_HOME in childEnv instead of overwriting with plaintext
      let capturedXdgDataHome: unknown = undefined
      const redactedDir = Redacted.make("/secret/tinybrowser-data")
      yield* TinyBrowser.launch({
        executablePath: "/usr/local/bin/tinybrowser",
        downloadsPath: "/tmp/downloads",
        env: { XDG_DATA_HOME: redactedDir }
      }).pipe(
        Effect.provideService(
          ChildProcessSpawner.ChildProcessSpawner,
          ChildProcessSpawner.make((command) => {
            if (ChildProcess.isStandardCommand(command)) {
              capturedXdgDataHome = command.options.env?.XDG_DATA_HOME
            }
            return Effect.succeed(
              makeMockChildProcessHandle({ pid: 993, stdout: Stream.empty, exitCode: 1 })
            )
          })
        ),
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provide(makeTinyBidiWsLayer()),
        expectBrowserReason("LaunchError")
      )
      assert.isTrue(Redacted.isRedacted(capturedXdgDataHome))
      assert.strictEqual(Redacted.value(capturedXdgDataHome as Redacted.Redacted<string>), "/secret/tinybrowser-data")
    }))
})

const LOCAL_TINYBROWSER_BIN = NodePath.resolve(import.meta.dirname, "../node_modules/.bin/tinybrowser")
const LIVE_TINYBROWSER_PATH = process.env.TINYBROWSER_PATH ??
  process.env.TINYBROWSER_BINARY ??
  (NodeFs.existsSync(LOCAL_TINYBROWSER_BIN) ? LOCAL_TINYBROWSER_BIN : undefined)

const liveBaseLayer = Layer.merge(NodeServices.layer, Socket.layerWebSocketConstructorGlobal)

const makeLiveHttpServer = Effect.fnUntraced(function*(
  handler: (req: NodeHttp.IncomingMessage, res: NodeHttp.ServerResponse) => void
) {
  const openSockets = new Set<NodeHttp.ServerResponse>()
  const server = yield* Effect.acquireRelease(
    Effect.callback<NodeHttp.Server>((resume) => {
      const srv = NodeHttp.createServer((req, res) => {
        openSockets.add(res)
        res.on("close", () => openSockets.delete(res))
        handler(req, res)
      })
      srv.listen(0, "127.0.0.1", () => resume(Effect.succeed(srv)))
    }),
    (srv) =>
      Effect.callback<void>((resume) => {
        for (const res of openSockets) res.destroy()
        srv.close(() => resume(Effect.void))
      })
  )
  const address = server.address()
  if (address === null || typeof address === "string") {
    return yield* Effect.die(new Error("Expected TCP server address"))
  }
  return `http://127.0.0.1:${address.port}`
})

const LIVE_PAGE_HTML = `<!doctype html>
<html>
  <head><title>TinyBrowser Live Test</title></head>
  <body>
    <h1 data-testid="heading">Hello TinyBrowser</h1>
    <input id="name-input" type="text" />
    <button id="greet-btn" type="button">Greet</button>
    <button id="fetch-btn" type="button">Fetch API</button>
    <button id="prompt-btn" type="button">Ask Prompt</button>
    <div id="output"></div>
    <script>
      document.getElementById("greet-btn").addEventListener("click", () => {
        const val = document.getElementById("name-input").value
        document.getElementById("output").textContent = "Hi, " + val + "!"
        console.log("greeted:" + val)
      })
      document.getElementById("fetch-btn").addEventListener("click", async () => {
        const res = await fetch("/api/greeting")
        const data = await res.json()
        document.getElementById("output").textContent = data.message
      })
      document.getElementById("prompt-btn").addEventListener("click", () => {
        const answer = prompt("Who are you?", "guest")
        document.getElementById("output").textContent = "prompt:" + String(answer)
      })
    </script>
  </body>
</html>`

describe.skipIf(LIVE_TINYBROWSER_PATH === undefined)("Live TinyBrowser", () => {
  it.live(
    "drives navigation, locators, Schema evaluation, screenshots, cookies, init scripts, interception, dialogs, events, and UnsupportedError pdf",
    () =>
      Effect.gen(function*() {
        const baseUrl = yield* makeLiveHttpServer((req, res) => {
          if (req.url === "/api/greeting") {
            res.writeHead(200, { "content-type": "application/json" })
            res.end(JSON.stringify({ message: "from-server" }))
            return
          }
          res.writeHead(200, { "content-type": "text/html; charset=utf-8" })
          res.end(LIVE_PAGE_HTML)
        })

        yield* Effect.gen(function*() {
          const ver = yield* Browser.version
          assert.include(ver.product.toLowerCase(), "tinybrowser")

          yield* Effect.gen(function*() {
            const nav = yield* Page.goto(`${baseUrl}/`, { waitUntil: "load" })
            assert.isTrue(Option.isSome(nav))
            if (Option.isSome(nav)) assert.strictEqual(nav.value.status, 200)
            assert.strictEqual(yield* Page.title, "TinyBrowser Live Test")

            const initTag = yield* Page.evaluate(
              Schema.Struct({ tag: Schema.String }),
              () => ({ tag: (globalThis as unknown as { __initTag?: string }).__initTag ?? "" })
            )
            assert.strictEqual(initTag.tag, "injected")

            yield* Locator.fill(Locator.css("#name-input"), "Effect")
            const msg = yield* Locator.click(Locator.css("#greet-btn")).pipe(
              Page.expectEvent("console", (entry) => entry.text.includes("greeted:Effect"))
            )
            assert.include(msg.text, "greeted:Effect")
            assert.strictEqual(yield* Locator.innerText(Locator.css("#output")), "Hi, Effect!")

            const png = yield* Page.screenshot()
            assert.strictEqual(png[0], 0x89)
            assert.strictEqual(png[1], 0x50)

            yield* BrowserContext.setCookies([{ name: "tb_sid", value: "xyz123", url: `${baseUrl}/` }])
            assert.isTrue((yield* BrowserContext.cookies([`${baseUrl}/`])).some((c) => c.name === "tb_sid"))

            yield* Effect.gen(function*() {
              yield* Locator.click(Locator.css("#fetch-btn"))
              const text = yield* Page.waitForFunction(() => {
                const t = document.getElementById("output")?.textContent ?? ""
                return t === "mocked-by-effect" ? t : null
              })
              assert.strictEqual(text, "mocked-by-effect")
            }).pipe(Intercept.withRoute(Intercept.mockJson("**/api/greeting", { message: "mocked-by-effect" })))

            yield* Effect.gen(function*() {
              yield* Locator.click(Locator.css("#prompt-btn"))
              assert.strictEqual(yield* Locator.innerText(Locator.css("#output")), "prompt:Ada")
            }).pipe(Dialog.withHandler(() => Dialog.accept("Ada")))

            assert.isBoolean((yield* TinyBrowser.send(Session.status)).ready)
            assert.strictEqual((yield* Page.pdf().pipe(expectBrowserReason("UnsupportedError"))).feature, "pdf")
          }).pipe(
            Page.withInitScript(() => {
              ;(globalThis as unknown as { __initTag?: string }).__initTag = "injected"
            }),
            Page.withNew,
            BrowserContext.withNew({ viewport: { width: 800, height: 600 } })
          )
        }).pipe(
          Browser.withDefaultTimeout("10 seconds"),
          Effect.provide(TinyBrowser.layerLaunch().pipe(Layer.provide(liveBaseLayer)))
        )
      }),
    { timeout: 30_000 }
  )

  it.live("drives ibsen/testing Play cursor via TinyBrowser.layerPool", () =>
    Effect.gen(function*() {
      const baseUrl = yield* makeLiveHttpServer((req, res) => {
        if (req.url === "/api/greeting") {
          res.writeHead(200, { "content-type": "application/json" })
          res.end(JSON.stringify({ message: "from-server" }))
          return
        }
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" })
        res.end(LIVE_PAGE_HTML)
      })

      const GetGreeting = Network.define("GetGreeting", {
        method: "GET",
        url: "/api/greeting",
        response: Schema.Struct({ message: Schema.String })
      })

      const poolLayer = TinyBrowser.layerPool({ min: 1, max: 1 }).pipe(
        BrowserPool.withDefaultContext({ baseUrl, viewport: { width: 800, height: 600 } }),
        Layer.provide(liveBaseLayer)
      )

      yield* Effect.gen(function*() {
        const play = yield* Play.open({ url: "/", timeout: "10 seconds", hold: [GetGreeting], failOnPageError: true })
        yield* play.expect(Locator.testId("heading")).toHaveText("Hello TinyBrowser")
        yield* play.click(Locator.css("#fetch-btn"))
        const held = yield* play.network.expectExact(GetGreeting)
        yield* play.network.fulfillJson(held, { message: "play-fulfilled" })
        yield* play.expect(Locator.css("#output")).toHaveText("play-fulfilled")

        yield* play.dialogs.expect({
          match: { type: "prompt", message: /who are you/i },
          action: Dialogs.accept("Grace")
        })
        yield* play.click(Locator.css("#prompt-btn"))
        yield* play.expect(Locator.css("#output")).toHaveText("prompt:Grace")
      }).pipe(Effect.scoped, Effect.provide(poolLayer))
    }), { timeout: 30_000 })

  it.live(
    "connects to a running TinyBrowser daemon over BiDi (TinyBrowser.connect) and CDP (Chromium.connect)",
    () =>
      Effect.gen(function*() {
        const fs = yield* FileSystem.FileSystem.pipe(Effect.provide(NodeServices.layer))
        const dataDir = yield* fs.makeTempDirectoryScoped({ prefix: "effect-tinybrowser-connect-" })
        const proc = yield* Effect.provide(
          ChildProcessSpawner.ChildProcessSpawner.pipe(
            Effect.flatMap((spawner) =>
              spawner.spawn(
                ChildProcess.make(LIVE_TINYBROWSER_PATH!, ["daemon", "serve"], {
                  env: { XDG_DATA_HOME: dataDir, XDG_RUNTIME_DIR: undefined, TINYBROWSER_START_HANDSHAKE: undefined },
                  extendEnv: true,
                  stdin: "ignore",
                  stdout: "pipe",
                  stderr: "pipe"
                })
              )
            )
          ),
          NodeServices.layer
        )

        const readyLine = yield* proc.stdout.pipe(
          Stream.decodeText(),
          Stream.splitLines,
          Stream.filter((line) => line.trim().startsWith("{")),
          Stream.runHead
        )
        const daemonUrl = (JSON.parse(Option.getOrThrow(readyLine)) as { readonly url: string }).url

        const bidiTitle = yield* Page.withIsolated(
          Effect.gen(function*() {
            yield* Page.setContent("<title>Connected BiDi</title><h1>Hi</h1>")
            return yield* Page.title
          })
        ).pipe(
          Effect.provide(
            TinyBrowser.layerConnect(daemonUrl).pipe(Layer.provide(Socket.layerWebSocketConstructorGlobal))
          )
        )
        assert.strictEqual(bidiTitle, "Connected BiDi")

        const cdpTitle = yield* Page.withIsolated(
          Effect.gen(function*() {
            yield* Page.setContent("<title>Connected CDP</title><h1>Hi</h1>")
            return yield* Page.title
          })
        ).pipe(
          Effect.provide(
            Chromium.layerConnect(daemonUrl).pipe(
              Layer.provide(Layer.merge(FetchHttpClient.layer, Socket.layerWebSocketConstructorGlobal))
            )
          )
        )
        assert.strictEqual(cdpTitle, "Connected CDP")
      }),
    { timeout: 30_000 }
  )
})
