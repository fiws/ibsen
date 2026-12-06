import { BrowserContext, BrowserPool, Chromium, Dialog, Frame, Intercept, Page } from "ibsen"
import { assert, describe, it } from "@effect/vitest"
import { type Cause, Context, Deferred, Effect, Fiber, FileSystem, Layer, Queue, Ref, Sink, Stream } from "effect"
import { CdpClient, CdpError, CdpTransport } from "@ibsen/cdp"
import * as HttpClient from "effect/http/HttpClient"
import * as HttpClientResponse from "effect/http/HttpClientResponse"
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner"
import * as Socket from "effect/socket/Socket"
import {
  expectBrowserReason,
  makeCdpFrameTree,
  makeControllableCdpBrowser,
  makeMockBrowser,
  makeMockChildProcessHandle,
  makeMockWebSocketLayer
} from "./fixtures.ts"

const makeNavigationHandler = (options?: {
  readonly onNavigate?: (url: string, cmd: { readonly params?: Record<string, unknown> | undefined }) => void
}) =>
(
  cmd: {
    readonly id: number
    readonly method: string
    readonly params?: Record<string, unknown> | undefined
    readonly sessionId?: string | undefined
  },
  pushEvent: (method: string, params?: Record<string, unknown>, sessionId?: string) => void
) => {
  if (cmd.method === "Page.navigate") {
    const url = String(cmd.params?.url)
    options?.onNavigate?.(url, cmd)
    const frameId = String(cmd.params?.frameId)
    if (url.includes("dns-fail")) {
      return { result: { frameId, errorText: "net::ERR_NAME_NOT_RESOLVED" } }
    }
    const loaderId = `loader-${cmd.id}`
    queueMicrotask(() => {
      pushEvent(
        "Network.responseReceived",
        {
          requestId: `req-${cmd.id}`,
          loaderId,
          timestamp: 1,
          type: "Document",
          frameId,
          response: {
            url,
            status: 200,
            statusText: "OK",
            headers: { "content-type": "text/html" },
            mimeType: "text/html",
            connectionReused: false,
            connectionId: 1,
            encodedDataLength: 64
          }
        },
        cmd.sessionId
      )
      pushEvent("Page.lifecycleEvent", { frameId, loaderId, name: "DOMContentLoaded", timestamp: 2 }, cmd.sessionId)
      pushEvent("Page.lifecycleEvent", { frameId, loaderId, name: "load", timestamp: 3 }, cmd.sessionId)
    })
    return { result: { frameId, loaderId } }
  }
  return undefined
}

describe("BrowserPool", () => {
  it.effect("co-provides Page | Frame with URL navigation, merged defaultContext, and LIFO cleanup", () =>
    Effect.gen(function*() {
      const navigated: Array<{ readonly url: string; readonly referer?: unknown }> = []
      const mock = yield* makeMockBrowser(
        makeNavigationHandler({
          onNavigate: (url, cmd) => {
            navigated.push({ url, referer: cmd.params?.referrer })
          }
        })
      )

      const poolLayer = BrowserPool.layerFromBrowser({
        defaultContext: {
          viewport: { width: 1280, height: 800 },
          userAgent: "PoolAgent/1.0"
        }
      }).pipe(Layer.provide(mock.layer))

      yield* Effect.gen(function*() {
        const pool = yield* BrowserPool.BrowserPool
        assert.isTrue(BrowserPool.isBrowserPool(pool))
        assert.deepStrictEqual(pool.toJSON(), { _id: "ibsen/BrowserPool" })

        const ctxId1 = yield* Effect.gen(function*() {
          const page = yield* Page.Page
          const frame = yield* Frame.Frame
          assert.isTrue(Page.isPage(page))
          assert.isTrue(Frame.isFrame(frame))
          assert.strictEqual(yield* Page.id, yield* Frame.id)
          const ctx = yield* Page.context
          return yield* BrowserContext.id.pipe(BrowserContext.withContext(ctx))
        }).pipe(
          BrowserPool.withPage("https://example.com", {
            userAgent: "OverrideAgent/2.0",
            referer: "https://referrer.test"
          })
        )

        const ctxId2 = yield* Effect.gen(function*() {
          assert.strictEqual(yield* Page.id, yield* Frame.id)
          const ctx = yield* Page.context
          return yield* BrowserContext.id.pipe(BrowserContext.withContext(ctx))
        }).pipe(BrowserPool.withPage())

        assert.notStrictEqual(ctxId1, ctxId2)
      }).pipe(Effect.provide(poolLayer))

      assert.deepStrictEqual(navigated, [
        { url: "https://example.com", referer: "https://referrer.test" }
      ])

      const cmds = yield* mock.sentCommands
      const uaCommands = cmds.filter((c) => c.method === "Emulation.setUserAgentOverride")
      assert.deepStrictEqual(
        uaCommands.map((c) => c.params?.userAgent),
        ["OverrideAgent/2.0", "PoolAgent/1.0"]
      )
      const viewportCommands = cmds.filter((c) => c.method === "Emulation.setDeviceMetricsOverride")
      assert.strictEqual(viewportCommands.length, 2)
      assert.strictEqual(viewportCommands[0]?.params?.width, 1280)

      // Both pages closed and both incognito contexts disposed
      assert.strictEqual(cmds.filter((c) => c.method === "Target.closeTarget").length, 2)
      assert.strictEqual(cmds.filter((c) => c.method === "Target.disposeBrowserContext").length, 2)
    }))

  it.effect("bounds concurrent checkouts, reports BrowserPool.stats, and preserves outer Scope", () =>
    Effect.gen(function*() {
      const mock = yield* makeMockBrowser(makeNavigationHandler())
      const poolLayer = BrowserPool.layerFromBrowser({ maxPages: 2 }).pipe(Layer.provide(mock.layer))

      const active = yield* Ref.make(0)
      const peak = yield* Ref.make(0)
      const firstTwoStarted = yield* Deferred.make<void>()
      const releaseFirstTwo = yield* Deferred.make<void>()

      const recordEnter = Effect.gen(function*() {
        const cur = yield* Ref.updateAndGet(active, (n) => n + 1)
        yield* Ref.update(peak, (p) => Math.max(p, cur))
        if (cur === 2) {
          yield* Deferred.succeed(firstTwoStarted, undefined)
        }
      })

      const recordExit = Ref.update(active, (n) => n - 1)

      yield* Effect.gen(function*() {
        const initialStats = yield* BrowserPool.stats
        assert.strictEqual(initialStats.min, 1)
        assert.strictEqual(initialStats.max, 1)

        const f1 = yield* Effect.gen(function*() {
          yield* recordEnter
          yield* Deferred.await(releaseFirstTwo)
          yield* recordExit
          return 1
        }).pipe(BrowserPool.withPage("https://example.com/1"), Effect.forkChild)

        const f2 = yield* BrowserPool.withPage(
          Effect.gen(function*() {
            yield* recordEnter
            yield* Deferred.await(releaseFirstTwo)
            yield* recordExit
            return 2
          }),
          "https://example.com/2"
        ).pipe(Effect.forkChild)

        yield* Deferred.await(firstTwoStarted)

        const busyStats = yield* BrowserPool.stats
        assert.isAtLeast(busyStats.used, 1)

        const thirdStarted = yield* Ref.make(false)
        const f3 = yield* Effect.gen(function*() {
          yield* Ref.set(thirdStarted, true)
          yield* recordEnter
          yield* recordExit
          return 3
        }).pipe(BrowserPool.withPage(), Effect.forkChild)

        // Yield control so f3 would run if concurrency were unbounded
        yield* Effect.yieldNow
        yield* Effect.yieldNow
        assert.isFalse(yield* Ref.get(thirdStarted))

        yield* Deferred.succeed(releaseFirstTwo, undefined)
        const results = yield* Effect.all([Fiber.join(f1), Fiber.join(f2), Fiber.join(f3)])
        assert.deepStrictEqual(results, [1, 2, 3])
        assert.strictEqual(yield* Ref.get(peak), 2)

        // Exercise BrowserPool.withContext and BrowserPool.layerPage / layerContext
        yield* Effect.gen(function*() {
          const ctx = yield* BrowserContext.BrowserContext
          assert.isTrue(BrowserContext.isBrowserContext(ctx))
          yield* Effect.gen(function*() {
            const p1Ctx = yield* Page.context
            assert.strictEqual(p1Ctx, ctx)
          }).pipe(Page.withNew)
        }).pipe(BrowserPool.withContext())

        const [layerPageId, layerFrameId] = yield* Effect.gen(function*() {
          return [yield* Page.id, yield* Frame.id] as const
        }).pipe(Effect.provide(BrowserPool.layerPage("https://example.com/layer")))
        assert.isString(layerPageId)
        assert.strictEqual(layerPageId, layerFrameId)

        const layerCtxId = yield* BrowserContext.id.pipe(Effect.provide(BrowserPool.layerContext()))
        assert.isString(layerCtxId)

        // BrowserPool.withPage and withContext preserve the caller's outer Scope
        const outerFinalizers: Array<string> = []
        yield* Effect.scoped(
          Effect.gen(function*() {
            yield* Effect.addFinalizer(() =>
              Effect.sync(() => {
                outerFinalizers.push("pool-page")
              })
            ).pipe(BrowserPool.withPage())
            yield* Effect.addFinalizer(() =>
              Effect.sync(() => {
                outerFinalizers.push("pool-ctx")
              })
            ).pipe(BrowserPool.withContext())
            assert.deepStrictEqual(outerFinalizers, [])
          })
        )
        assert.deepStrictEqual(outerFinalizers, ["pool-ctx", "pool-page"])
      }).pipe(Effect.provide(poolLayer))
    }))

  it.effect("enforces strict acquisition order with withDefaultContext, withContextSetup, and withPageSetup (setup before goto)", () =>
    Effect.gen(function*() {
      const trace: Array<string> = []
      const navHandler = makeNavigationHandler({
        onNavigate: (url) => {
          trace.push(`goto:${url}`)
        }
      })
      const mock = yield* makeMockBrowser((cmd, pushEvent) => {
        if (cmd.method === "Target.createBrowserContext") {
          trace.push("createContext")
        } else if (cmd.method === "Target.createTarget") {
          trace.push("createBlankPage")
        }
        return navHandler(cmd, pushEvent)
      })

      const Tag = Context.Service<string>("SetupMarker")

      const configuredPool = BrowserPool.layerFromBrowser().pipe(
        Layer.provide(mock.layer),
        BrowserPool.withDefaultContext({
          viewport: { width: 1366, height: 768 },
          userAgent: "PoolDefault/1.0"
        }),
        BrowserPool.withContextSetup(
          Intercept.layerContext(Intercept.block({ resourceType: "image" }))
        ),
        BrowserPool.withContextSetup(
          Effect.gen(function*() {
            const marker = yield* Tag
            const ctxId = yield* BrowserContext.id
            trace.push(`contextSetup:${ctxId}:${marker}`)
          })
        ),
        BrowserPool.withPageSetup(Dialog.layerAutoAccept()),
        BrowserPool.withPageSetup(
          Effect.gen(function*() {
            const pageId = yield* Page.id
            const frameId = yield* Frame.id
            assert.strictEqual(pageId, frameId)
            trace.push(`pageSetup:${pageId}`)
          })
        ),
        Layer.provide(Layer.succeed(Tag, "injected"))
      )

      yield* Effect.gen(function*() {
        yield* Effect.gen(function*() {
          trace.push(`body:${yield* Page.id}`)
        }).pipe(BrowserPool.withPage("https://ordered.test/home"))
      }).pipe(Effect.provide(configuredPool))

      assert.deepStrictEqual(trace, [
        "createContext",
        "contextSetup:ctx-1:injected",
        "createBlankPage",
        "pageSetup:target-1",
        "goto:https://ordered.test/home",
        "body:target-1"
      ])

      const cmds = yield* mock.sentCommands
      const uaCmd = cmds.find((c) => c.method === "Emulation.setUserAgentOverride")
      assert.strictEqual(uaCmd?.params?.userAgent, "PoolDefault/1.0")
      const viewportCmd = cmds.find((c) => c.method === "Emulation.setDeviceMetricsOverride")
      assert.strictEqual(viewportCmd?.params?.width, 1366)
      assert.isDefined(cmds.find((c) => c.method === "Fetch.enable"))
    }))

  it.effect("releases page, context, and pool slot immediately when goto fails inside an outer scope", () =>
    Effect.gen(function*() {
      const mock = yield* makeMockBrowser(makeNavigationHandler())
      const poolLayer = BrowserPool.layerFromBrowser({ maxPages: 1 }).pipe(Layer.provide(mock.layer))

      yield* Effect.gen(function*() {
        const reason = yield* Effect.void.pipe(
          BrowserPool.withPage("https://dns-fail.test"),
          expectBrowserReason("NavigationError")
        )
        assert.strictEqual(reason.url, "https://dns-fail.test")

        // Target & context must already be closed immediately on failure
        const cmdsAfterFail = yield* mock.sentCommands
        assert.strictEqual(cmdsAfterFail.filter((c) => c.method === "Target.closeTarget").length, 1)
        assert.strictEqual(cmdsAfterFail.filter((c) => c.method === "Target.disposeBrowserContext").length, 1)

        // Because maxPages is 1, acquiring a second page proves the permit was released
        const okPageId = yield* Page.id.pipe(BrowserPool.withPage("https://ok.test"))
        assert.isString(okPageId)
      }).pipe(Effect.provide(poolLayer))
    }))

  it.effect("invalidates unhealthy pooled browser and retries acquisition transparently", () =>
    Effect.gen(function*() {
      let launchCount = 0

      const acquireBrowser = Effect.gen(function*() {
        const instance = ++launchCount
        if (instance === 1) {
          // First browser simulates a dead CDP transport on Target.createBrowserContext
          const dead = yield* makeControllableCdpBrowser((cmd, { fail }) => {
            if (cmd.method === "Target.createBrowserContext") {
              fail(
                new CdpError.CdpError({
                  reason: new CdpError.TransportError({ description: "browser process crashed" })
                })
              )
            }
          })
          const cdp = yield* CdpClient.make().pipe(Effect.provideService(CdpTransport.CdpTransport, dead.transport))
          return yield* Chromium.fromCdp().pipe(Effect.provideService(CdpClient.CdpClient, cdp))
        }

        const healthy = yield* makeMockBrowser(makeNavigationHandler())
        const cdp = yield* CdpClient.make().pipe(
          Effect.provideService(CdpTransport.CdpTransport, healthy.transport)
        )
        return yield* Chromium.fromCdp().pipe(Effect.provideService(CdpClient.CdpClient, cdp))
      })

      const poolLayer = BrowserPool.layer({
        acquire: acquireBrowser,
        min: 1,
        max: 1,
        maxPagesPerBrowser: 2
      })

      const pageId = yield* Page.id.pipe(
        BrowserPool.withPage("https://example.com"),
        Effect.provide(poolLayer)
      )

      assert.strictEqual(launchCount, 2)
      assert.strictEqual(pageId, "target-1")
    }))

  it.effect("invalidates unhealthy pooled browser on goto TransportError without retrying navigation", () =>
    Effect.gen(function*() {
      let launchCount = 0
      let crashedNavigateCalls = 0
      let healthyNavigateCalls = 0

      const acquireBrowser = Effect.gen(function*() {
        const instance = ++launchCount
        if (instance === 1) {
          const baseNav = makeNavigationHandler()
          const crashing = yield* makeControllableCdpBrowser((cmd, { fail, pushEvent, reply }) => {
            if (cmd.method === "Page.navigate") {
              crashedNavigateCalls++
              fail(
                new CdpError.CdpError({
                  reason: new CdpError.TransportError({ description: "browser crashed during goto" })
                })
              )
              return
            }
            const custom = baseNav(cmd, pushEvent)
            if (custom !== undefined) {
              reply(custom.result)
            }
          })
          const cdp = yield* CdpClient.make().pipe(Effect.provideService(CdpTransport.CdpTransport, crashing.transport))
          return yield* Chromium.fromCdp().pipe(Effect.provideService(CdpClient.CdpClient, cdp))
        }

        const baseNav = makeNavigationHandler()
        const healthy = yield* makeMockBrowser((cmd, pushEvent) => {
          if (cmd.method === "Page.navigate") healthyNavigateCalls++
          return baseNav(cmd, pushEvent)
        })
        const cdp = yield* CdpClient.make().pipe(
          Effect.provideService(CdpTransport.CdpTransport, healthy.transport)
        )
        return yield* Chromium.fromCdp().pipe(Effect.provideService(CdpClient.CdpClient, cdp))
      })

      const poolLayer = BrowserPool.layer({
        acquire: acquireBrowser,
        min: 1,
        max: 1,
        maxPagesPerBrowser: 2
      })

      yield* Effect.gen(function*() {
        // goto TransportError must NOT retry navigation, and must invalidate the broken browser
        yield* Effect.void.pipe(
          BrowserPool.withPage("https://example.com"),
          expectBrowserReason("TransportError")
        )
        assert.strictEqual(crashedNavigateCalls, 1)
        assert.strictEqual(healthyNavigateCalls, 0)

        // Next checkout uses the replacement browser
        const pageId = yield* Page.id.pipe(BrowserPool.withPage("https://example.com"))
        assert.strictEqual(launchCount, 2)
        assert.strictEqual(healthyNavigateCalls, 1)
        assert.strictEqual(pageId, "target-1")
      }).pipe(Effect.provide(poolLayer))
    }))

  it.effect("does not retry when initial browser acquire fails with HTTP/transport error", () =>
    Effect.gen(function*() {
      let discoveryCalls = 0
      const http401Client = HttpClient.make((req) => {
        discoveryCalls++
        return Effect.succeed(HttpClientResponse.fromWeb(req, new Response("Unauthorized", { status: 401 })))
      })
      const noopWsLayer = Layer.succeed(Socket.WebSocketConstructor, () => {
        throw new Error("should not connect")
      })

      const poolLayer = BrowserPool.layer({
        acquire: Chromium.connect("http://127.0.0.1:9222"),
        min: 0,
        max: 1
      }).pipe(
        Layer.provide(Layer.succeed(HttpClient.HttpClient, http401Client)),
        Layer.provide(noopWsLayer)
      )

      yield* Effect.void.pipe(
        BrowserPool.withPage(),
        Effect.provide(poolLayer),
        expectBrowserReason("TransportError")
      )

      assert.strictEqual(discoveryCalls, 1)
    }))

  it.effect("supports Chromium.connect inside BrowserPool.layer and Chromium.layerPool", () =>
    Effect.gen(function*() {
      let discoveryCalls = 0
      const httpClient = HttpClient.make((req) => {
        discoveryCalls++
        return Effect.succeed(
          HttpClientResponse.fromWeb(
            req,
            new Response(
              JSON.stringify({
                Browser: "Chrome/132.0.0.0",
                "Protocol-Version": "1.3",
                webSocketDebuggerUrl: "ws://127.0.0.1:9222/devtools/browser/pool"
              }),
              { status: 200, headers: { "content-type": "application/json" } }
            )
          )
        )
      })

      const wsLayer = makeMockWebSocketLayer((data, { sendMessage }) => {
        const cmd = JSON.parse(data) as { id: number; method: string; sessionId?: string }
        const result = cmd.method === "Target.createBrowserContext"
          ? { browserContextId: "ctx-ws-1" }
          : cmd.method === "Target.createTarget"
          ? { targetId: "target-ws-1" }
          : cmd.method === "Target.attachToTarget"
          ? { sessionId: "session-ws-1" }
          : cmd.method === "Page.getFrameTree"
          ? makeCdpFrameTree({ id: "frame-ws-1", loaderId: "loader-1" })
          : {}
        sendMessage({ id: cmd.id, result, sessionId: cmd.sessionId })
      })

      const remotePoolLayer = BrowserPool.layer({
        acquire: Chromium.connect("http://127.0.0.1:9222"),
        min: 1,
        max: 1
      }).pipe(
        Layer.provide(Layer.succeed(HttpClient.HttpClient, httpClient)),
        Layer.provide(wsLayer)
      )

      const wsPageId = yield* Page.id.pipe(
        BrowserPool.withPage(),
        Effect.provide(remotePoolLayer)
      )
      assert.strictEqual(discoveryCalls, 1)
      assert.strictEqual(wsPageId, "frame-ws-1")

      // Verify Chromium.layerPool spawns via ChildProcessSpawner
      let spawns = 0
      const encoder = new TextEncoder()
      const decoder = new TextDecoder()

      const spawner = ChildProcessSpawner.make(() =>
        Effect.gen(function*() {
          spawns++
          const fd4Queue = yield* Queue.unbounded<Uint8Array, Cause.Done>()
          const fd3Sink = Sink.forEach<Uint8Array, void, never, never>((chunk) =>
            Effect.sync(() => {
              const text = decoder.decode(chunk).replace(/\0+$/, "")
              if (text.length === 0) return
              const cmd = JSON.parse(text) as { id: number; method: string; sessionId?: string }
              const result = cmd.method === "Target.createBrowserContext"
                ? { browserContextId: "ctx-pipe-1" }
                : cmd.method === "Target.createTarget"
                ? { targetId: "target-pipe-1" }
                : cmd.method === "Target.attachToTarget"
                ? { sessionId: "session-pipe-1" }
                : cmd.method === "Page.getFrameTree"
                ? makeCdpFrameTree({ id: "frame-pipe-1", loaderId: "loader-1" })
                : {}
              Queue.offerUnsafe(
                fd4Queue,
                encoder.encode(`${JSON.stringify({ id: cmd.id, result, sessionId: cmd.sessionId })}\0`)
              )
            })
          )

          return makeMockChildProcessHandle({
            pid: 5000 + spawns,
            getInputFd: (fd) => (fd === 3 ? fd3Sink : Sink.drain),
            getOutputFd: (fd) => (fd === 4 ? Stream.fromQueue(fd4Queue) : Stream.empty)
          })
        })
      )

      const fs = FileSystem.makeNoop({
        exists: (path) => Effect.succeed(path === "/usr/bin/chromium"),
        makeTempDirectoryScoped: () => Effect.succeed("/tmp/ibsen-pool-test")
      })

      const pipePageId = yield* Page.id.pipe(
        BrowserPool.withPage(),
        Effect.provide(
          Chromium.layerPool({
            executablePath: "/usr/bin/chromium",
            min: 1,
            max: 2,
            maxPagesPerBrowser: 2
          }).pipe(
            Layer.provide(Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner)),
            Layer.provide(Layer.succeed(FileSystem.FileSystem, fs))
          )
        )
      )

      assert.strictEqual(spawns, 1)
      assert.strictEqual(pipePageId, "frame-pipe-1")
    }))

  it.effect("resolves relative URLs in BrowserPool.withPage against defaultContext baseUrl", () =>
    Effect.gen(function*() {
      const navigated: Array<string> = []
      const mock = yield* makeMockBrowser(
        makeNavigationHandler({
          onNavigate: (url) => {
            navigated.push(url)
          }
        })
      )

      const poolLayer = BrowserPool.layerFromBrowser().pipe(
        BrowserPool.withDefaultContext({ baseUrl: "http://localhost:3000" }),
        Layer.provide(mock.layer)
      )

      yield* Effect.gen(function*() {
        yield* Effect.void.pipe(BrowserPool.withPage("/alerts/create"))
        yield* Effect.void.pipe(
          BrowserPool.withPage("/settings", { baseUrl: "https://staging.example.com" })
        )
      }).pipe(Effect.provide(poolLayer))

      assert.deepStrictEqual(navigated, [
        "http://localhost:3000/alerts/create",
        "https://staging.example.com/settings"
      ])
    }))

  it.effect("auto-invalidates post-checkout crashed browsers, drains multiple dead entries, clamps NaN sizing, and supports fromBrowser", () =>
    Effect.gen(function*() {
      let launchCount = 0
      let lastPageBrowserId = 0
      const deadBrowsers = new Set<number>()
      const acquire = Effect.gen(function*() {
        const id = ++launchCount
        const mock = yield* makeControllableCdpBrowser((cmd, { fail }) => {
          if (deadBrowsers.has(id)) {
            fail(
              new CdpError.CdpError({ reason: new CdpError.TransportError({ description: `browser-${id} crashed` }) })
            )
            return true
          }
          if (cmd.method === "Target.createTarget") {
            lastPageBrowserId = id
          }
          return false
        })
        const cdp = yield* CdpClient.make().pipe(Effect.provideService(CdpTransport.CdpTransport, mock.transport))
        return yield* Chromium.fromCdp().pipe(Effect.provideService(CdpClient.CdpClient, cdp))
      })

      // 1. Post-checkout browser crash auto-invalidates on exit; checkout retries past 2 dead pooled entries
      const pool = yield* BrowserPool.make({ acquire, min: 2, max: 2, maxPagesPerBrowser: Number.NaN })
      // Warm up both pooled browsers concurrently
      yield* Effect.all(
        [
          BrowserPool.withPage(Effect.void),
          BrowserPool.withPage(Effect.void)
        ],
        { concurrency: 2 }
      ).pipe(Effect.provideService(BrowserPool.BrowserPool, pool))
      assert.strictEqual(launchCount, 2)

      // Kill both warm browsers while idle -> checkout must drain both and acquire #3
      deadBrowsers.add(1)
      deadBrowsers.add(2)
      yield* BrowserPool.withPage(Effect.void).pipe(Effect.provideService(BrowserPool.BrowserPool, pool))
      assert.isAtLeast(launchCount, 3)

      // Crash the checked-out browser mid-body -> auto-invalidated so next checkout launches fresh browser
      let crashedId = 0
      const beforeCrashLaunchCount = launchCount
      const crashErr = yield* BrowserPool.withPage(
        Effect.gen(function*() {
          crashedId = lastPageBrowserId
          deadBrowsers.add(crashedId)
          return yield* Page.evaluate(() => 1)
        })
      ).pipe(Effect.provideService(BrowserPool.BrowserPool, pool), expectBrowserReason("TransportError"))
      assert.include(crashErr.description ?? "", `browser-${crashedId} crashed`)

      // Next checkout must never hand back the crashed browser (and triggers replacement launch)
      yield* BrowserPool.withPage(Effect.void).pipe(Effect.provideService(BrowserPool.BrowserPool, pool))
      assert.notStrictEqual(lastPageBrowserId, crashedId)
      assert.isAtLeast(launchCount, beforeCrashLaunchCount + 1)

      // 2. BrowserPool.fromBrowser wraps an existing Browser with NaN maxPages clamped safely
      const singleMock = yield* makeMockBrowser()
      const singleCdp = yield* CdpClient.make().pipe(
        Effect.provideService(CdpTransport.CdpTransport, singleMock.transport)
      )
      const singleBrowser = yield* Chromium.fromCdp().pipe(Effect.provideService(CdpClient.CdpClient, singleCdp))
      const wrapped = yield* BrowserPool.fromBrowser(singleBrowser, { maxPages: Number.NaN })
      const pageCount = yield* BrowserPool.withPage(Effect.succeed(42)).pipe(
        Effect.provideService(BrowserPool.BrowserPool, wrapped)
      )
      assert.strictEqual(pageCount, 42)
    }))
})
