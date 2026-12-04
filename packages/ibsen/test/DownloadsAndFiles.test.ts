import {
  Browser,
  BrowserContext,
  BrowserError,
  Chromium,
  Download,
  FileChooser,
  Firefox,
  Frame,
  Locator,
  Page
} from "ibsen"
import { Expect, Play } from "ibsen/testing"
import { NodeServices } from "@effect/platform-node"
import { assert, describe, it } from "@effect/vitest"
import { Deferred, Effect, Exit, Fiber, FileSystem, Layer, Option, PlatformError, Scope, Stream } from "effect"
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner"
import * as Socket from "effect/socket/Socket"
import * as TestClock from "effect/testing/TestClock"
import * as NodeFs from "node:fs"
import * as NodeHttp from "node:http"
import * as NodePath from "node:path"
import {
  expectBrowserReason,
  makeMockBidiBrowser,
  makeMockBrowser,
  makeMockChildProcessHandle,
  makeMockWebSocketLayer,
  type SentBidiCommand
} from "./fixtures.ts"

const makeMemoryFs = (initialFiles: Readonly<Record<string, Uint8Array | string>> = {}) => {
  const encoder = new TextEncoder()
  const files = new Map<string, Uint8Array>()
  for (const [k, v] of Object.entries(initialFiles)) {
    files.set(k, typeof v === "string" ? encoder.encode(v) : v)
  }
  const createdDirs: Array<string> = []
  const copied: Array<{ readonly from: string; readonly to: string }> = []
  const removed: Array<string> = []

  const fs = FileSystem.makeNoop({
    exists: (path) => Effect.succeed(files.has(path)),
    readFile: (path) => {
      const data = files.get(path)
      return data !== undefined
        ? Effect.succeed(data)
        : Effect.fail(
          PlatformError.systemError({
            _tag: "NotFound",
            module: "FileSystem",
            method: "readFile",
            pathOrDescriptor: path
          })
        )
    },
    stream: (path) => {
      const data = files.get(path)
      if (data === undefined) {
        return Stream.fail(
          PlatformError.systemError({
            _tag: "NotFound",
            module: "FileSystem",
            method: "stream",
            pathOrDescriptor: path
          })
        )
      }
      const mid = Math.max(1, Math.floor(data.length / 2))
      return data.length <= 1
        ? Stream.make(data)
        : Stream.make(data.subarray(0, mid), data.subarray(mid))
    },
    makeDirectory: (path) =>
      Effect.sync(() => {
        createdDirs.push(path)
      }),
    copyFile: (from, to) =>
      Effect.suspend(() => {
        const data = files.get(from)
        if (data === undefined) {
          return Effect.fail(
            PlatformError.systemError({
              _tag: "NotFound",
              module: "FileSystem",
              method: "copyFile",
              pathOrDescriptor: from
            })
          )
        }
        files.set(to, data.slice())
        copied.push({ from, to })
        return Effect.void
      }),
    remove: (path) =>
      Effect.sync(() => {
        removed.push(path)
        files.delete(path)
      })
  })

  return { fs, files, createdDirs, copied, removed }
}

const makeHttpServer = Effect.fnUntraced(function*(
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
        for (const res of openSockets) {
          if (!res.writableEnded) res.destroy()
        }
        openSockets.clear()
        srv.close(() => resume(Effect.void))
      })
  )
  const addr = server.address()
  const port = typeof addr === "object" && addr !== null ? addr.port : 0
  return { server, port, url: `http://127.0.0.1:${port}` }
})

const hasLocalExecutable = (envKeys: ReadonlyArray<string>, candidates: ReadonlyArray<string>): boolean => {
  for (const key of envKeys) {
    const val = process.env[key]
    if (val !== undefined && val.length > 0 && NodeFs.existsSync(val)) return true
  }
  for (const candidate of candidates) {
    if (NodeFs.existsSync(candidate)) return true
  }
  return false
}

const HAS_CHROMIUM = hasLocalExecutable(
  ["CHROME_PATH", "CHROMIUM_PATH", "GOOGLE_CHROME_BIN"],
  [
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/snap/bin/chromium",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Chromium.app/Contents/MacOS/Chromium"
  ]
)

const HAS_FIREFOX = hasLocalExecutable(
  ["FIREFOX_PATH", "FIREFOX_BIN"],
  [
    "/usr/bin/firefox",
    "/usr/bin/firefox-esr",
    "/snap/bin/firefox",
    "/Applications/Firefox.app/Contents/MacOS/firefox"
  ]
)

describe("BrowserError.DownloadError", () => {
  it("supports isReason, isTransient === false, and message formatting", () => {
    const canceledWithName = new BrowserError.BrowserError({
      reason: new BrowserError.DownloadError({
        url: "https://example.com/report.csv",
        suggestedFilename: "report.csv",
        status: "canceled"
      })
    })
    assert.isTrue(BrowserError.isBrowserError(canceledWithName))
    assert.isTrue(BrowserError.isReason(canceledWithName, "DownloadError"))
    assert.isTrue(BrowserError.isReason("DownloadError")(canceledWithName))
    assert.isFalse(BrowserError.isTransient(canceledWithName))
    assert.strictEqual(
      canceledWithName.message,
      "Download of \"report.csv\" (https://example.com/report.csv) was canceled"
    )

    const failedNoName = new BrowserError.BrowserError({
      reason: new BrowserError.DownloadError({
        url: "https://example.com/data.bin",
        status: "failed"
      })
    })
    assert.strictEqual(failedNoName.message, "Download of https://example.com/data.bin failed")

    const customDesc = new BrowserError.BrowserError({
      reason: new BrowserError.DownloadError({
        url: "https://example.com/data.bin",
        suggestedFilename: "data.bin",
        status: "failed",
        description: "Disk full"
      })
    })
    assert.strictEqual(customDesc.message, "Disk full")
  })
})

describe("CDP Downloads (mock)", () => {
  it.effect("covers withDownload (data-first & pipeable), path, bytes, text, stream, saveAs, remove, failure, cancel, expectEvent, and events", () =>
    Effect.gen(function*() {
      const mem = makeMemoryFs({
        "/downloads/guid-1": "id,name\n1,Ada\n",
        "/downloads/guid-2": "hello-pipe",
        "/downloads/guid-4": "from-expect",
        "/downloads/guid-5": "from-stream"
      })

      const mock = yield* makeMockBrowser(undefined, { downloadsPath: "/downloads" })

      yield* Effect.gen(function*() {
        const page = yield* Page.Page
        const pageId = yield* Page.id

        // 1. Data-first Download.withDownload + path / bytes / text / stream / saveAs (nested & bare) / remove / failure / cancel idempotency
        const res1 = yield* Download.withDownload(
          Effect.sync(() => {
            mock.pushEvent("Browser.downloadWillBegin", {
              frameId: pageId,
              guid: "guid-1",
              url: "https://app.test/export.csv",
              suggestedFilename: "report.csv"
            })
            mock.pushEvent("Browser.downloadProgress", {
              guid: "guid-1",
              totalBytes: 14,
              receivedBytes: 14,
              state: "completed",
              filePath: "/downloads/guid-1"
            })
          }),
          (dl) =>
            Effect.gen(function*() {
              assert.isTrue(Download.isDownload(dl))
              assert.isFalse(Download.isDownload({}))
              assert.strictEqual(dl.id, "guid-1")
              assert.strictEqual(dl.url, "https://app.test/export.csv")
              assert.strictEqual(dl.suggestedFilename, "report.csv")
              assert.strictEqual(dl.page, page)
              assert.deepStrictEqual(dl.toJSON(), {
                _id: "ibsen/Download",
                id: "guid-1",
                url: "https://app.test/export.csv",
                suggestedFilename: "report.csv"
              })

              const p = yield* Download.path(dl)
              assert.strictEqual(p, "/downloads/guid-1")
              assert.isTrue(Option.isNone(yield* Download.failure(dl)))

              const raw = yield* Download.bytes(dl)
              assert.strictEqual(new TextDecoder().decode(raw), "id,name\n1,Ada\n")
              const txt = yield* Download.text(dl)
              assert.strictEqual(txt, "id,name\n1,Ada\n")

              const chunks = yield* Stream.runCollect(Download.stream(dl))
              const joined = new TextDecoder().decode(
                Uint8Array.from(Array.from(chunks).flatMap((c) => Array.from(c)))
              )
              assert.strictEqual(joined, "id,name\n1,Ada\n")

              // Nested directory saveAs (data-first) creates parent dir
              yield* Download.saveAs(dl, "/out/nested/dir/report.csv")
              assert.include(mem.createdDirs, "/out/nested/dir")
              assert.strictEqual(
                new TextDecoder().decode(mem.files.get("/out/nested/dir/report.csv")!),
                "id,name\n1,Ada\n"
              )

              // Bare, relative dot, POSIX root, Windows drive root, and UNC share root destinations do NOT call makeDirectory
              const dirsBeforeSpecial = mem.createdDirs.length
              yield* dl.pipe(Download.saveAs("bare-report.csv"))
              yield* Download.saveAs(dl, "./dot-report.csv")
              yield* Download.saveAs(dl, "../parent-report.csv")
              yield* Download.saveAs(dl, "/root-report.csv")
              yield* Download.saveAs(dl, "C:\\drive-report.csv")
              yield* Download.saveAs(dl, "\\\\server\\share\\unc-report.csv")
              assert.strictEqual(mem.createdDirs.length, dirsBeforeSpecial)
              assert.strictEqual(new TextDecoder().decode(mem.files.get("bare-report.csv")!), "id,name\n1,Ada\n")
              assert.strictEqual(new TextDecoder().decode(mem.files.get("./dot-report.csv")!), "id,name\n1,Ada\n")
              assert.strictEqual(
                new TextDecoder().decode(mem.files.get("\\\\server\\share\\unc-report.csv")!),
                "id,name\n1,Ada\n"
              )

              // Nested path inside a UNC share DOES create the subdirectory
              yield* Download.saveAs(dl, "\\\\server\\share\\nested\\unc-nested.csv")
              assert.include(mem.createdDirs, "\\\\server\\share\\nested")

              // Cancel on already-completed download is an idempotent no-op
              yield* Download.cancel(dl)

              // Remove deletes downloaded file
              yield* Download.remove(dl)
              assert.include(mem.removed, "/downloads/guid-1")
              assert.isFalse(mem.files.has("/downloads/guid-1"))
              return txt
            })
        )
        assert.strictEqual(res1, "id,name\n1,Ada\n")
        assert.isUndefined((yield* mock.sentCommands).find((c) => c.method === "Browser.cancelDownload"))

        // 2. Pipeable Download.withDownload + predicate filtering + fallback path join (when ev.filePath omitted)
        const res2 = yield* Effect.sync(() => {
          mock.pushEvent("Browser.downloadWillBegin", {
            frameId: pageId,
            guid: "guid-skip",
            url: "https://app.test/skip.txt",
            suggestedFilename: "skip.txt"
          })
          mock.pushEvent("Browser.downloadProgress", {
            guid: "guid-skip",
            totalBytes: 4,
            receivedBytes: 4,
            state: "completed"
          })
          mock.pushEvent("Browser.downloadWillBegin", {
            frameId: pageId,
            guid: "guid-2",
            url: "https://app.test/pipe.txt",
            suggestedFilename: "wanted.txt"
          })
          mock.pushEvent("Browser.downloadProgress", {
            guid: "guid-2",
            totalBytes: 10,
            receivedBytes: 10,
            state: "completed"
          })
        }).pipe(
          Download.withDownload(
            (dl) => Download.text(dl),
            { predicate: (d) => d.suggestedFilename === "wanted.txt" }
          )
        )
        assert.strictEqual(res2, "hello-pipe")

        // 3. Cancellation via Download.cancel + Download.failure = Option.some(DownloadError) + Download.remove no-op
        yield* Effect.sync(() => {
          mock.pushEvent("Browser.downloadWillBegin", {
            frameId: pageId,
            guid: "guid-3",
            url: "https://app.test/slow.bin",
            suggestedFilename: "slow.bin"
          })
        }).pipe(
          Download.withDownload((dl) =>
            Effect.gen(function*() {
              yield* Download.cancel(dl)
              mock.pushEvent("Browser.downloadProgress", {
                guid: "guid-3",
                totalBytes: 100,
                receivedBytes: 10,
                state: "canceled"
              })
              const failOpt = yield* Download.failure(dl)
              assert.isTrue(Option.isSome(failOpt))
              if (Option.isSome(failOpt)) {
                assert.strictEqual(failOpt.value._tag, "DownloadError")
                assert.strictEqual(failOpt.value.status, "canceled")
                assert.strictEqual(failOpt.value.suggestedFilename, "slow.bin")
              }
              const pathErr = yield* Download.path(dl).pipe(expectBrowserReason("DownloadError"))
              assert.strictEqual(pathErr.status, "canceled")
              const removedBefore = mem.removed.length
              yield* Download.remove(dl)
              assert.strictEqual(mem.removed.length, removedBefore)
            })
          )
        )
        const cancelCmd = (yield* mock.sentCommands).find(
          (c) => c.method === "Browser.cancelDownload" && c.params?.guid === "guid-3"
        )
        assert.isDefined(cancelCmd)

        // 4. Page.expectEvent("download")
        const expectDl = yield* Effect.sync(() => {
          mock.pushEvent("Browser.downloadWillBegin", {
            frameId: pageId,
            guid: "guid-4",
            url: "https://app.test/expect.txt",
            suggestedFilename: "expect.txt"
          })
          mock.pushEvent("Browser.downloadProgress", {
            guid: "guid-4",
            totalBytes: 11,
            receivedBytes: 11,
            state: "completed",
            filePath: "/downloads/guid-4"
          })
        }).pipe(Page.expectEvent("download", (d) => d.suggestedFilename === "expect.txt"))
        assert.strictEqual(yield* Download.text(expectDl), "from-expect")

        // 5. Page.events("download") lazy stream
        const streamFiber = yield* Page.events("download").pipe(Stream.take(1), Stream.runCollect, Effect.forkChild)
        yield* Effect.yieldNow
        mock.pushEvent("Browser.downloadWillBegin", {
          frameId: pageId,
          guid: "guid-5",
          url: "https://app.test/stream.txt",
          suggestedFilename: "stream.txt"
        })
        mock.pushEvent("Browser.downloadProgress", {
          guid: "guid-5",
          totalBytes: 11,
          receivedBytes: 11,
          state: "completed",
          filePath: "/downloads/guid-5"
        })
        const streamed = yield* Fiber.join(streamFiber)
        assert.strictEqual(streamed.length, 1)
        assert.strictEqual(yield* Download.text(streamed[0]), "from-stream")
      }).pipe(
        Page.withIsolated(),
        Effect.provide(mock.layer),
        Effect.provideService(FileSystem.FileSystem, mem.fs)
      )
    }))

  it.effect("handles <a target='_blank'> transient popup attribution, acceptDownloads/remote options, cancellation on trigger/handler failure, context/page close semantics, and timeout precedence", () =>
    Effect.gen(function*() {
      const mock = yield* makeMockBrowser(undefined, { defaultTimeout: "200 millis" })

      yield* Effect.gen(function*() {
        // Remote default context (no downloadsPath, no acceptDownloads) skips Browser.setDownloadBehavior
        const cmdsAfterBoot = yield* mock.sentCommands
        assert.isUndefined(cmdsAfterBoot.find((c) => c.method === "Browser.setDownloadBehavior"))

        // Remote acceptDownloads: true without downloadsPath -> UnsupportedError
        const unsupportedErr = yield* BrowserContext.withNew(Effect.void, { acceptDownloads: true }).pipe(
          expectBrowserReason("UnsupportedError")
        )
        assert.strictEqual(unsupportedErr.feature, "acceptDownloads")

        // acceptDownloads: false sends behavior: "deny", eventsEnabled: false
        yield* BrowserContext.withNew(Effect.void, { acceptDownloads: false })
        const denyCmd = (yield* mock.sentCommands).find(
          (c) => c.method === "Browser.setDownloadBehavior" && c.params?.behavior === "deny"
        )
        assert.isDefined(denyCmd)
        assert.strictEqual(denyCmd?.params?.eventsEnabled, false)

        // <a target="_blank"> transient popup attribution via popupOpeners (popup destroyed before downloadWillBegin)
        yield* Page.withIsolated(
          Effect.gen(function*() {
            const openerId = yield* Page.id
            const dl = yield* Effect.sync(() => {
              mock.pushEvent("Target.targetCreated", {
                targetInfo: {
                  targetId: "popup-transient-1",
                  type: "page",
                  title: "",
                  url: "about:blank",
                  attached: false,
                  openerId,
                  browserContextId: "ctx-2",
                  canAccessOpener: false
                }
              })
              mock.pushEvent("Target.targetDestroyed", { targetId: "popup-transient-1" })
              mock.pushEvent("Browser.downloadWillBegin", {
                frameId: "popup-transient-1",
                guid: "guid-blank",
                url: "https://app.test/blank.pdf",
                suggestedFilename: "blank.pdf"
              })
              mock.pushEvent("Browser.downloadProgress", {
                guid: "guid-blank",
                totalBytes: 5,
                receivedBytes: 5,
                state: "completed",
                filePath: "/ctx-dl/guid-blank"
              })
            }).pipe(Page.expectEvent("download"))
            assert.strictEqual(dl.suggestedFilename, "blank.pdf")
            assert.strictEqual(yield* Download.path(dl), "/ctx-dl/guid-blank")

            // Trigger failure cancels already-acquired AND queued-but-unpolled in-progress downloads deterministically
            const triggerFailErr = yield* Effect.gen(function*() {
              const probe = yield* Page.subscribe("download")
              mock.pushEvent("Browser.downloadWillBegin", {
                frameId: openerId,
                guid: "guid-trig-fail-1",
                url: "https://app.test/trig-fail-1.bin",
                suggestedFilename: "trig-fail-1.bin"
              })
              mock.pushEvent("Browser.downloadWillBegin", {
                frameId: openerId,
                guid: "guid-trig-fail-2",
                url: "https://app.test/trig-fail-2.bin",
                suggestedFilename: "trig-fail-2.bin"
              })
              yield* Stream.runCollect(Stream.take(probe, 2))
              return yield* Effect.fail("trigger-boom" as const)
            }).pipe(
              Effect.scoped,
              Download.withDownload((d) => Download.path(d)),
              Effect.flip
            )
            assert.strictEqual(triggerFailErr, "trigger-boom")
            assert.isDefined(
              (yield* mock.sentCommands).find(
                (c) => c.method === "Browser.cancelDownload" && c.params?.guid === "guid-trig-fail-1"
              )
            )
            assert.isDefined(
              (yield* mock.sentCommands).find(
                (c) => c.method === "Browser.cancelDownload" && c.params?.guid === "guid-trig-fail-2"
              )
            )

            // Trigger interruption cancels already-acquired/queued in-progress download deterministically
            const interruptGate = yield* Deferred.make<void>()
            const interruptFiber = yield* Effect.gen(function*() {
              const probe = yield* Page.subscribe("download")
              mock.pushEvent("Browser.downloadWillBegin", {
                frameId: openerId,
                guid: "guid-trig-int",
                url: "https://app.test/trig-int.bin",
                suggestedFilename: "trig-int.bin"
              })
              yield* Stream.runHead(probe)
              yield* Deferred.succeed(interruptGate, undefined)
              return yield* Effect.never
            }).pipe(
              Effect.scoped,
              Download.withDownload((d) => Download.path(d)),
              Effect.forkChild
            )
            yield* Deferred.await(interruptGate)
            yield* Fiber.interrupt(interruptFiber)
            assert.isDefined(
              (yield* mock.sentCommands).find(
                (c) => c.method === "Browser.cancelDownload" && c.params?.guid === "guid-trig-int"
              )
            )

            // Handler early return without awaiting path cancels in-progress download
            const earlyResult = yield* Effect.sync(() => {
              mock.pushEvent("Browser.downloadWillBegin", {
                frameId: openerId,
                guid: "guid-handler-exit",
                url: "https://app.test/handler-exit.bin",
                suggestedFilename: "handler-exit.bin"
              })
            }).pipe(Download.withDownload(() => Effect.succeed("returned-early")))
            assert.strictEqual(earlyResult, "returned-early")
            assert.isDefined(
              (yield* mock.sentCommands).find(
                (c) => c.method === "Browser.cancelDownload" && c.params?.guid === "guid-handler-exit"
              )
            )

            // Handler failure while download is in progress cancels it
            const handlerFailErr = yield* Effect.sync(() => {
              mock.pushEvent("Browser.downloadWillBegin", {
                frameId: openerId,
                guid: "guid-handler-fail",
                url: "https://app.test/handler-fail.bin",
                suggestedFilename: "handler-fail.bin"
              })
            }).pipe(
              Download.withDownload(() => Effect.fail("handler-boom" as const)),
              Effect.flip
            )
            assert.strictEqual(handlerFailErr, "handler-boom")
            assert.isDefined(
              (yield* mock.sentCommands).find(
                (c) => c.method === "Browser.cancelDownload" && c.params?.guid === "guid-handler-fail"
              )
            )

            // Timeout precedence: options.timeout > Browser.DefaultTimeout > browser defaultTimeout (200ms)
            const optTimeoutFiber = yield* Effect.void.pipe(
              Download.withDownload((d) => Download.path(d), { timeout: "40 millis" }),
              Browser.withDefaultTimeout("500 millis"),
              expectBrowserReason("TimeoutError"),
              Effect.forkChild
            )
            yield* TestClock.adjust("50 millis")
            const optTimeoutErr = yield* Fiber.join(optTimeoutFiber)
            assert.strictEqual(optTimeoutErr.duration, "40ms")

            const ambientTimeoutFiber = yield* Effect.void.pipe(
              Download.withDownload((d) => Download.path(d)),
              Browser.withDefaultTimeout("80 millis"),
              expectBrowserReason("TimeoutError"),
              Effect.forkChild
            )
            yield* TestClock.adjust("90 millis")
            const ambientTimeoutErr = yield* Fiber.join(ambientTimeoutFiber)
            assert.strictEqual(ambientTimeoutErr.duration, "80ms")

            const defaultTimeoutFiber = yield* Effect.void.pipe(
              Download.withDownload((d) => Download.path(d)),
              expectBrowserReason("TimeoutError"),
              Effect.forkChild
            )
            yield* TestClock.adjust("210 millis")
            const defaultTimeoutErr = yield* Fiber.join(defaultTimeoutFiber)
            assert.strictEqual(defaultTimeoutErr.duration, "200ms")

            // Page.expectEvent("download") honors browser-level defaultTimeout (200ms)
            const expectTimeoutFiber = yield* Effect.void.pipe(
              Page.expectEvent("download"),
              expectBrowserReason("TimeoutError"),
              Effect.forkChild
            )
            yield* TestClock.adjust("210 millis")
            const expectTimeoutErr = yield* Fiber.join(expectTimeoutFiber)
            assert.strictEqual(expectTimeoutErr.duration, "200ms")

            // Download.bytes / Download.saveAs timeouts report exact operation names
            const mem = makeMemoryFs()
            const slowDl = yield* Effect.sync(() => {
              mock.pushEvent("Browser.downloadWillBegin", {
                frameId: openerId,
                guid: "guid-op-timeout",
                url: "https://app.test/op-timeout.bin",
                suggestedFilename: "op-timeout.bin"
              })
            }).pipe(Page.expectEvent("download"))

            const bytesTimeoutFiber = yield* Download.bytes(slowDl).pipe(
              Browser.withDefaultTimeout("50 millis"),
              Effect.provideService(FileSystem.FileSystem, mem.fs),
              expectBrowserReason("TimeoutError"),
              Effect.forkChild
            )
            yield* TestClock.adjust("60 millis")
            const bytesTimeoutErr = yield* Fiber.join(bytesTimeoutFiber)
            assert.strictEqual(bytesTimeoutErr.operation, "Download.bytes")

            const saveAsTimeoutFiber = yield* Download.saveAs(slowDl, "/out/op-timeout.bin").pipe(
              Browser.withDefaultTimeout("50 millis"),
              Effect.provideService(FileSystem.FileSystem, mem.fs),
              expectBrowserReason("TimeoutError"),
              Effect.forkChild
            )
            yield* TestClock.adjust("60 millis")
            const saveAsTimeoutErr = yield* Fiber.join(saveAsTimeoutFiber)
            assert.strictEqual(saveAsTimeoutErr.operation, "Download.saveAs")
          }),
          { downloadsPath: "/ctx-dl" }
        )

        // BrowserContext close fails in-progress download Deferred with ClosedError({ target: "context" })
        const ctxCloseScope = yield* Scope.make()
        let inProgressCtxDl!: Download.Download
        const ctxLayer = BrowserContext.layer({ downloadsPath: "/ctx-close" })
        const ctxService = yield* Layer.buildWithScope(ctxLayer, ctxCloseScope)
        yield* Effect.gen(function*() {
          const pageId = yield* Page.id
          inProgressCtxDl = yield* Effect.sync(() => {
            mock.pushEvent("Browser.downloadWillBegin", {
              frameId: pageId,
              guid: "guid-ctx-close",
              url: "https://app.test/ctx-close.bin",
              suggestedFilename: "ctx-close.bin"
            })
          }).pipe(Page.expectEvent("download"))
        }).pipe(Page.withNew, Effect.provide(ctxService))

        const ctxAwaitFiber = yield* Download.path(inProgressCtxDl).pipe(
          expectBrowserReason("ClosedError"),
          Effect.forkChild
        )
        yield* Effect.yieldNow
        yield* Scope.close(ctxCloseScope, Exit.void)
        const ctxClosedErr = yield* Fiber.join(ctxAwaitFiber)
        assert.strictEqual(ctxClosedErr.target, "context")

        // Page close ends "download" stream without failing already-started Download Deferred
        yield* BrowserContext.withNew(
          Effect.gen(function*() {
            const pageScope = yield* Scope.make()
            const pageEnv = yield* Layer.buildWithScope(Page.layer, pageScope)
            const startedDl = yield* Effect.gen(function*() {
              const pid = yield* Page.id
              return yield* Effect.sync(() => {
                mock.pushEvent("Browser.downloadWillBegin", {
                  frameId: pid,
                  guid: "guid-after-page-close",
                  url: "https://app.test/survives-page-close.bin",
                  suggestedFilename: "survives.bin"
                })
              }).pipe(Page.expectEvent("download"))
            }).pipe(Effect.provide(pageEnv))

            // Start a waiter on the page's download stream before closing the page
            const streamCloseWaiter = yield* Effect.void.pipe(
              Download.withDownload((d) => Download.path(d)),
              expectBrowserReason("ClosedError"),
              Effect.provide(pageEnv),
              Effect.forkChild
            )
            yield* Effect.yieldNow
            yield* Scope.close(pageScope, Exit.void)

            const pageClosedErr = yield* Fiber.join(streamCloseWaiter)
            assert.strictEqual(pageClosedErr.target, "page")

            // Already-started download still completes cleanly after page closes!
            const pathFiber = yield* Download.path(startedDl).pipe(Effect.forkChild)
            yield* Effect.yieldNow
            mock.pushEvent("Browser.downloadProgress", {
              guid: "guid-after-page-close",
              totalBytes: 8,
              receivedBytes: 8,
              state: "completed",
              filePath: "/ctx-page-close/guid-after-page-close"
            })
            assert.strictEqual(yield* Fiber.join(pathFiber), "/ctx-page-close/guid-after-page-close")
          }),
          { downloadsPath: "/ctx-page-close" }
        )
      }).pipe(Effect.provide(mock.layer))
    }))

  it.effect("handles transient popup without leaking dead pages, ephemeral hidden iframe downloads, browser close settlement, and FileSystem PlatformError wrapping", () =>
    Effect.gen(function*() {
      const mock = yield* makeMockBrowser(undefined, { downloadsPath: "/dl" })

      // 1. Transient <a target="_blank"> popup does NOT leak a dead page in BrowserContext.pages + hidden <iframe src="/download">
      yield* BrowserContext.withNew(
        Page.withNew(
          Effect.gen(function*() {
            const openerId = yield* Page.id
            const ctxId = (yield* BrowserContext.id) ?? "ctx-1"

            // Transient popup created and immediately destroyed (with downloadWillBegin on popup targetId)
            const popupDl = yield* Effect.sync(() => {
              mock.pushEvent("Target.targetCreated", {
                targetInfo: {
                  targetId: "popup-dead-1",
                  type: "page",
                  title: "",
                  url: "about:blank",
                  attached: false,
                  openerId,
                  browserContextId: ctxId,
                  canAccessOpener: false
                }
              })
              mock.pushEvent("Target.targetDestroyed", { targetId: "popup-dead-1" })
              mock.pushEvent("Browser.downloadWillBegin", {
                frameId: "popup-dead-1",
                guid: "guid-popup-noleak",
                url: "https://app.test/noleak.csv",
                suggestedFilename: "noleak.csv"
              })
              mock.pushEvent("Browser.downloadProgress", {
                guid: "guid-popup-noleak",
                totalBytes: 4,
                receivedBytes: 4,
                state: "completed",
                filePath: "/dl/guid-popup-noleak"
              })
            }).pipe(Page.expectEvent("download"))
            assert.strictEqual(popupDl.suggestedFilename, "noleak.csv")
            assert.strictEqual(yield* Download.path(popupDl), "/dl/guid-popup-noleak")
            // Let any background popup attach fiber settle and confirm BrowserContext.pages has NO leaked dead popup
            yield* Effect.yieldNow
            const pagesAfterPopup = yield* BrowserContext.pages
            assert.strictEqual(pagesAfterPopup.length, 1)
            assert.strictEqual(pagesAfterPopup[0].id, openerId)

            // Hidden <iframe src="/download"> with ephemeral unknown frameId and immediate downloadProgress
            const iframeDl = yield* Effect.sync(() => {
              mock.pushEvent("Browser.downloadWillBegin", {
                frameId: "ephemeral-hidden-iframe-1",
                guid: "guid-hidden-iframe",
                url: "https://app.test/iframe-dl.csv",
                suggestedFilename: "iframe-dl.csv"
              })
              mock.pushEvent("Browser.downloadProgress", {
                guid: "guid-hidden-iframe",
                totalBytes: 7,
                receivedBytes: 7,
                state: "completed",
                filePath: "/dl/guid-hidden-iframe"
              })
            }).pipe(Page.expectEvent("download"))
            assert.strictEqual(iframeDl.suggestedFilename, "iframe-dl.csv")
            assert.strictEqual(yield* Download.path(iframeDl), "/dl/guid-hidden-iframe")

            // FileSystem PlatformError -> DownloadError wrapping (preserving cause) for bytes, stream, saveAs, remove
            const readErr = PlatformError.systemError({
              _tag: "PermissionDenied",
              module: "FileSystem",
              method: "readFile",
              pathOrDescriptor: "/dl/guid-fs-err"
            })
            const streamErr = PlatformError.systemError({
              _tag: "PermissionDenied",
              module: "FileSystem",
              method: "stream",
              pathOrDescriptor: "/dl/guid-fs-err"
            })
            const mkdirErr = PlatformError.systemError({
              _tag: "PermissionDenied",
              module: "FileSystem",
              method: "makeDirectory",
              pathOrDescriptor: "/readonly/nested"
            })
            const copyErr = PlatformError.systemError({
              _tag: "PermissionDenied",
              module: "FileSystem",
              method: "copyFile",
              pathOrDescriptor: "/dl/guid-fs-err"
            })
            const removeErr = PlatformError.systemError({
              _tag: "PermissionDenied",
              module: "FileSystem",
              method: "remove",
              pathOrDescriptor: "/dl/guid-fs-err"
            })

            const failingFs = FileSystem.makeNoop({
              readFile: () => Effect.fail(readErr),
              stream: () => Stream.fail(streamErr),
              makeDirectory: () => Effect.fail(mkdirErr),
              copyFile: () => Effect.fail(copyErr),
              remove: () => Effect.fail(removeErr)
            })

            const fsDl = yield* Effect.sync(() => {
              mock.pushEvent("Browser.downloadWillBegin", {
                frameId: openerId,
                guid: "guid-fs-err",
                url: "https://app.test/fs-err.bin",
                suggestedFilename: "fs-err.bin"
              })
              mock.pushEvent("Browser.downloadProgress", {
                guid: "guid-fs-err",
                totalBytes: 3,
                receivedBytes: 3,
                state: "completed",
                filePath: "/dl/guid-fs-err"
              })
            }).pipe(Page.expectEvent("download"))

            const bytesReason = yield* Download.bytes(fsDl).pipe(
              Effect.provideService(FileSystem.FileSystem, failingFs),
              expectBrowserReason("DownloadError")
            )
            assert.strictEqual(bytesReason.status, "failed")
            assert.strictEqual(bytesReason.cause, readErr)

            const streamReason = yield* Stream.runCollect(Download.stream(fsDl)).pipe(
              Effect.provideService(FileSystem.FileSystem, failingFs),
              expectBrowserReason("DownloadError")
            )
            assert.strictEqual(streamReason.status, "failed")
            assert.strictEqual(streamReason.cause, streamErr)

            const saveAsMkdirReason = yield* Download.saveAs(fsDl, "/readonly/nested/file.bin").pipe(
              Effect.provideService(FileSystem.FileSystem, failingFs),
              expectBrowserReason("DownloadError")
            )
            assert.strictEqual(saveAsMkdirReason.status, "failed")
            assert.strictEqual(saveAsMkdirReason.cause, mkdirErr)

            const saveAsCopyReason = yield* Download.saveAs(fsDl, "bare-dest.bin").pipe(
              Effect.provideService(FileSystem.FileSystem, failingFs),
              expectBrowserReason("DownloadError")
            )
            assert.strictEqual(saveAsCopyReason.status, "failed")
            assert.strictEqual(saveAsCopyReason.cause, copyErr)

            const removeReason = yield* Download.remove(fsDl).pipe(
              Effect.provideService(FileSystem.FileSystem, failingFs),
              expectBrowserReason("DownloadError")
            )
            assert.strictEqual(removeReason.status, "failed")
            assert.strictEqual(removeReason.cause, removeErr)
          })
        ),
        { downloadsPath: "/dl" }
      ).pipe(Effect.provide(mock.layer))

      // 2. Browser close settles in-progress downloads with ClosedError({ target: "browser" })
      const browserCloseMock = yield* makeMockBrowser(undefined, { downloadsPath: "/dl-browser-close" })
      const browserScope = yield* Scope.make()
      const browserEnv = yield* Layer.buildWithScope(browserCloseMock.layer, browserScope)
      const ctxScope = yield* Scope.make()
      const ctxEnv = yield* Layer.buildWithScope(
        BrowserContext.layer({ downloadsPath: "/dl-browser-close" }),
        ctxScope
      ).pipe(Effect.provide(browserEnv))
      const inProgressBrowserDl = yield* Effect.gen(function*() {
        const pid = yield* Page.id
        return yield* Effect.sync(() => {
          browserCloseMock.pushEvent("Browser.downloadWillBegin", {
            frameId: pid,
            guid: "guid-browser-close",
            url: "https://app.test/browser-close.bin",
            suggestedFilename: "browser-close.bin"
          })
        }).pipe(Page.expectEvent("download"))
      }).pipe(Page.withNew, Effect.provide(ctxEnv))

      const browserAwaitFiber = yield* Download.path(inProgressBrowserDl).pipe(
        expectBrowserReason("ClosedError"),
        Effect.forkChild
      )
      yield* Effect.yieldNow
      yield* Scope.close(browserScope, Exit.void)
      const browserClosedErr = yield* Fiber.join(browserAwaitFiber)
      assert.strictEqual(browserClosedErr.target, "browser")
      yield* Scope.close(ctxScope, Exit.void)
    }))
})

describe("CDP File Choosers & In-Memory FilePayload (mock)", () => {
  it.effect("covers FileChooser.withFileChooser (shorthand & handler, dual), setFiles (paths, FilePayload, []), ref-counted setInterceptFileChooserDialog, guards, and child iframe parentFrame", () =>
    Effect.gen(function*() {
      const injectedPayloads: Array<unknown> = []
      const releasedObjects: Array<string> = []

      const mock = yield* makeMockBrowser((cmd) => {
        if (cmd.method === "Page.getFrameTree") {
          return {
            result: {
              frameTree: {
                frame: {
                  id: "frame-main",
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
                    id: "frame-child",
                    parentId: "frame-main",
                    loaderId: "l-child",
                    name: "upload-iframe",
                    url: "https://app.test/upload",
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
        if (cmd.method === "DOM.resolveNode") {
          return { result: { object: { type: "object", objectId: `node-obj-${cmd.params?.backendNodeId}` } } }
        }
        if (cmd.method === "Runtime.releaseObject") {
          releasedObjects.push(String(cmd.params?.objectId ?? ""))
          return { result: {} }
        }
        if (cmd.method === "Runtime.callFunctionOn") {
          const decl = String(cmd.params?.functionDeclaration ?? "")
          if (decl.includes("DataTransferCtor")) {
            const args = cmd.params?.arguments as ReadonlyArray<{ readonly value?: unknown }> | undefined
            injectedPayloads.push(args?.[0]?.value)
            return { result: { result: { type: "object", value: { status: "ok" } } } }
          }
        }
        return undefined
      })

      yield* Effect.gen(function*() {
        const page = yield* Page.Page
        const sessionId = (yield* Chromium.cdpSession).sessionId

        // 1. Shorthand FileChooser.withFileChooser (pipeable) with path + verify ref-counted intercept stays enabled across setFiles and disables after scope closes
        const cmdsBefore = (yield* mock.sentCommands).length
        yield* Effect.sync(() => {
          mock.pushEvent(
            "Page.fileChooserOpened",
            { frameId: "frame-main", mode: "selectSingle", backendNodeId: 101 },
            sessionId
          )
        }).pipe(FileChooser.withFileChooser("/tmp/a.txt"))

        const cmds1 = (yield* mock.sentCommands).slice(cmdsBefore)
        const interceptIdxs = cmds1
          .map((c, idx) => ({ c, idx }))
          .filter(({ c }) => c.method === "Page.setInterceptFileChooserDialog")
        const setFilesIdx = cmds1.findIndex((c) => c.method === "DOM.setFileInputFiles")
        assert.strictEqual(interceptIdxs.length, 2)
        assert.strictEqual(interceptIdxs[0].c.params?.enabled, true)
        assert.strictEqual(interceptIdxs[1].c.params?.enabled, false)
        // Interception stays enabled across setFiles and disables only after scope closes
        assert.isTrue(interceptIdxs[0].idx < setFilesIdx && setFilesIdx < interceptIdxs[1].idx)
        assert.deepStrictEqual(cmds1[setFilesIdx].params, { files: ["/tmp/a.txt"], backendNodeId: 101 })

        // 2. Custom handler FileChooser.withFileChooser (data-first) with FilePayload, clearing [], child iframe parentFrame, and guards
        const payload: Locator.FilePayload = {
          name: "hello.txt",
          mimeType: "text/plain",
          buffer: new TextEncoder().encode("hello world")
        }
        const handlerResult = yield* FileChooser.withFileChooser(
          Effect.sync(() => {
            mock.pushEvent(
              "Page.fileChooserOpened",
              { frameId: "frame-child", mode: "selectMultiple", backendNodeId: 202 },
              sessionId
            )
          }),
          (chooser) =>
            Effect.gen(function*() {
              assert.isTrue(FileChooser.isFileChooser(chooser))
              assert.isFalse(FileChooser.isFileChooser({}))
              assert.isTrue(chooser.isMultiple)
              assert.strictEqual(chooser.page, page)
              assert.strictEqual(yield* Frame.id.pipe(Frame.withFrame(chooser.frame)), "frame-child")
              assert.strictEqual(yield* Frame.inParent(Frame.id).pipe(Frame.withFrame(chooser.frame)), "frame-main")
              assert.deepStrictEqual(chooser.toJSON(), {
                _id: "ibsen/FileChooser",
                isMultiple: true
              })

              // Pipeable setFiles with FilePayload
              yield* chooser.pipe(FileChooser.setFiles(payload))
              // Data-first setFiles with [] clears via empty DataTransfer injection on CDP
              yield* FileChooser.setFiles(chooser, [])
              return "uploaded"
            })
        )
        assert.strictEqual(handlerResult, "uploaded")
        assert.strictEqual(injectedPayloads.length, 2)
        assert.deepStrictEqual(injectedPayloads[0], [{
          name: "hello.txt",
          mimeType: "text/plain",
          base64: btoa("hello world")
        }])
        assert.deepStrictEqual(injectedPayloads[1], [])
        assert.include(releasedObjects, "node-obj-202")

        // 3. Ref-counted overlapping subscriptions: 2 subscribers only send enabled:true once and enabled:false only when last closes
        const refStart = (yield* mock.sentCommands).length
        const s1 = yield* Scope.make()
        const s2 = yield* Scope.make()
        const sub1 = yield* Page.subscribe("fileChooser").pipe(Scope.provide(s1))
        const sub2 = yield* Page.subscribe("fileChooser").pipe(Scope.provide(s2))
        void sub1
        void sub2
        yield* Scope.close(s1, Exit.void)
        const midIntercepts = (yield* mock.sentCommands)
          .slice(refStart)
          .filter((c) => c.method === "Page.setInterceptFileChooserDialog")
        assert.strictEqual(midIntercepts.length, 1)
        assert.strictEqual(midIntercepts[0].params?.enabled, true)
        yield* Scope.close(s2, Exit.void)
        const endIntercepts = (yield* mock.sentCommands)
          .slice(refStart)
          .filter((c) => c.method === "Page.setInterceptFileChooserDialog")
        assert.strictEqual(endIntercepts.length, 2)
        assert.strictEqual(endIntercepts[1].params?.enabled, false)

        // 4. !isMultiple with >1 file -> ActionabilityError
        const nonMultiErr = yield* Effect.sync(() => {
          mock.pushEvent(
            "Page.fileChooserOpened",
            { frameId: "frame-main", mode: "selectSingle", backendNodeId: 303 },
            sessionId
          )
        }).pipe(
          FileChooser.withFileChooser(["/tmp/1.txt", "/tmp/2.txt"]),
          expectBrowserReason("ActionabilityError")
        )
        assert.strictEqual(nonMultiErr.action, "setFiles")

        // 5. backendNodeId === undefined -> UnsupportedError
        const noNodeErr = yield* Effect.sync(() => {
          mock.pushEvent(
            "Page.fileChooserOpened",
            { frameId: "frame-main", mode: "selectSingle" },
            sessionId
          )
        }).pipe(
          FileChooser.withFileChooser("/tmp/1.txt"),
          expectBrowserReason("UnsupportedError")
        )
        assert.strictEqual(noNodeErr.feature, "fileChooser.setFiles")

        // 6. FileChooser.setFiles on a detached frame -> ClosedError({ target: "frame" })
        yield* Effect.sync(() => {
          mock.pushEvent(
            "Page.fileChooserOpened",
            { frameId: "frame-child", mode: "selectSingle", backendNodeId: 404 },
            sessionId
          )
        }).pipe(
          FileChooser.withFileChooser((chooser) =>
            Effect.gen(function*() {
              mock.pushEvent("Page.frameDetached", { frameId: "frame-child", reason: "remove" }, sessionId)
              while ((yield* Page.frames).some((f) => f.id === "frame-child")) {
                yield* Effect.yieldNow
              }
              const pathClosedErr = yield* FileChooser.setFiles(chooser, "/tmp/a.txt").pipe(
                expectBrowserReason("ClosedError")
              )
              assert.strictEqual(pathClosedErr.target, "frame")

              const payloadClosedErr = yield* FileChooser.setFiles(chooser, payload).pipe(
                expectBrowserReason("ClosedError")
              )
              assert.strictEqual(payloadClosedErr.target, "frame")
            })
          )
        )
      }).pipe(Page.withIsolated(), Effect.provide(mock.layer))
    }))

  it.effect("covers Locator.setInputFiles with single FilePayload, array of FilePayload, [], and runtime mixed-array guard", () =>
    Effect.gen(function*() {
      const injectedCalls: Array<unknown> = []
      const pathCalls: Array<unknown> = []

      const mock = yield* makeMockBrowser((cmd) => {
        if (cmd.method === "Runtime.callFunctionOn") {
          const decl = String(cmd.params?.functionDeclaration ?? "")
          const args = (cmd.params?.arguments as ReadonlyArray<{ readonly value?: unknown }>) ?? []
          if (decl.includes("return { count:")) {
            return { result: { result: { type: "object", value: { count: 1 } } } }
          }
          if (decl.includes("els.length === 1 ? els[0] : null")) {
            return { result: { result: { type: "object", objectId: "file-input-obj-1" } } }
          }
          if (decl.includes("DataTransferCtor")) {
            injectedCalls.push(args[0]?.value)
            return { result: { result: { type: "object", value: { status: "ok" } } } }
          }
          if (decl.includes("not-multiple")) {
            return { result: { result: { type: "object", value: { status: "ok" } } } }
          }
        }
        if (cmd.method === "DOM.setFileInputFiles") {
          pathCalls.push(cmd.params?.files)
          return { result: {} }
        }
        return undefined
      })

      yield* Effect.gen(function*() {
        const input = Locator.css("input[type='file']").pipe(Locator.describe("avatar input"))
        const p1: Locator.FilePayload = {
          name: "a.txt",
          mimeType: "text/plain",
          buffer: new TextEncoder().encode("alpha")
        }
        const p2: Locator.FilePayload = {
          name: "b.bin",
          buffer: new Uint8Array([1, 2, 3])
        }
        const binaryPayload: Locator.FilePayload = {
          name: "résumé-日本語.bin",
          mimeType: "application/octet-stream",
          buffer: new Uint8Array([0x00, 0xff, 0x80, 0x7f, 0x01])
        }
        const emptyPayload: Locator.FilePayload = {
          name: "empty.bin",
          buffer: new Uint8Array(0)
        }

        // Single FilePayload
        yield* input.pipe(Locator.setInputFiles(p1))
        // Array of FilePayload (data-first)
        yield* Locator.setInputFiles(input, [p1, p2])
        // Binary non-UTF-8, empty buffer, and non-ASCII filename payloads
        yield* Locator.setInputFiles(input, [binaryPayload, emptyPayload])
        // Clear with [] (uses empty DataTransfer injection on CDP)
        yield* input.pipe(Locator.setInputFiles([]))
        // Non-empty path continues using DOM.setFileInputFiles
        yield* input.pipe(Locator.setInputFiles("/tmp/disk.txt"))

        assert.strictEqual(injectedCalls.length, 4)
        assert.deepStrictEqual(injectedCalls[0], [{ name: "a.txt", mimeType: "text/plain", base64: btoa("alpha") }])
        assert.deepStrictEqual(injectedCalls[1], [
          { name: "a.txt", mimeType: "text/plain", base64: btoa("alpha") },
          { name: "b.bin", mimeType: "", base64: "AQID" }
        ])
        assert.deepStrictEqual(injectedCalls[2], [
          { name: "résumé-日本語.bin", mimeType: "application/octet-stream", base64: "AP+AfwE=" },
          { name: "empty.bin", mimeType: "", base64: "" }
        ])
        assert.deepStrictEqual(injectedCalls[3], [])
        assert.deepStrictEqual(pathCalls, [["/tmp/disk.txt"]])

        // Runtime mixed-array guard -> ActionabilityError
        const mixedErr = yield* Locator.setInputFiles(
          input,
          ["/tmp/a.txt", p1] as unknown as Locator.FileInput
        ).pipe(expectBrowserReason("ActionabilityError"))
        assert.strictEqual(mixedErr.action, "setInputFiles")
        assert.include(mixedErr.description, "Cannot mix file paths and in-memory FilePayload")
        assert.include(mixedErr.description, "avatar input")
      }).pipe(Page.withIsolated(), Effect.provide(mock.layer))
    }))

  it.effect("validates Locator.setInputFiles pre-check and interpretInjectResult error branches (not-file-input, not-multiple, unsupported, malformed)", () =>
    Effect.gen(function*() {
      let nextRemoteResult: Record<string, unknown> = { type: "object", value: { status: "ok" } }
      let setFileInputFilesCalled = 0
      let dataTransferInjectCalled = 0

      const mock = yield* makeMockBrowser((cmd) => {
        if (cmd.method === "Runtime.callFunctionOn") {
          const decl = String(cmd.params?.functionDeclaration ?? "")
          if (decl.includes("return { count:")) {
            return { result: { result: { type: "object", value: { count: 1 } } } }
          }
          if (decl.includes("els.length === 1 ? els[0] : null")) {
            return { result: { result: { type: "object", objectId: "target-obj-1" } } }
          }
          if (decl.includes("DataTransferCtor")) {
            dataTransferInjectCalled++
            return { result: { result: nextRemoteResult } }
          }
          if (decl.includes("not-multiple")) {
            return { result: { result: nextRemoteResult } }
          }
        }
        if (cmd.method === "DOM.setFileInputFiles") {
          setFileInputFilesCalled++
          return { result: {} }
        }
        return undefined
      })

      yield* Effect.gen(function*() {
        const singleInput = Locator.css("#single").pipe(Locator.describe("single input"))
        const nonFileDiv = Locator.css("#div").pipe(Locator.describe("non-file"))
        const samplePayload: Locator.FilePayload = {
          name: "sample.txt",
          mimeType: "text/plain",
          buffer: new TextEncoder().encode("x")
        }

        // 1. Multi-file Paths on non-multiple input -> ActionabilityError (NOT ProtocolError)
        nextRemoteResult = { type: "object", value: { status: "not-multiple" } }
        const multiPathErr = yield* Locator.setInputFiles(singleInput, ["/a.txt", "/b.txt"]).pipe(
          expectBrowserReason("ActionabilityError")
        )
        assert.strictEqual(multiPathErr.action, "setInputFiles")
        assert.strictEqual(multiPathErr.selector, "#single")
        assert.include(multiPathErr.description, "[single input]")
        assert.strictEqual(setFileInputFilesCalled, 0)

        // 2. Empty [] clear on non-file element preserves both selector and [label] without calling DataTransfer injection
        nextRemoteResult = { type: "object", value: { status: "not-file-input" } }
        const nonFileClearErr = yield* Locator.setInputFiles(nonFileDiv, []).pipe(
          expectBrowserReason("ActionabilityError")
        )
        assert.strictEqual(nonFileClearErr.action, "setInputFiles")
        assert.strictEqual(nonFileClearErr.selector, "#div")
        assert.include(nonFileClearErr.description, "[non-file]")
        assert.strictEqual(dataTransferInjectCalled, 0)
        assert.strictEqual(setFileInputFilesCalled, 0)

        // 3. interpretInjectResult branches via FilePayload injection:
        //    not-file-input -> ActionabilityError
        nextRemoteResult = { type: "object", value: { status: "not-file-input" } }
        const notFilePayloadErr = yield* Locator.setInputFiles(nonFileDiv, samplePayload).pipe(
          expectBrowserReason("ActionabilityError")
        )
        assert.strictEqual(notFilePayloadErr.selector, "#div")
        assert.include(notFilePayloadErr.description, "[non-file]")

        //    not-multiple -> ActionabilityError
        nextRemoteResult = { type: "object", value: { status: "not-multiple" } }
        const notMultiPayloadErr = yield* Locator.setInputFiles(singleInput, [samplePayload, samplePayload]).pipe(
          expectBrowserReason("ActionabilityError")
        )
        assert.strictEqual(notMultiPayloadErr.selector, "#single")
        assert.include(notMultiPayloadErr.description, "[single input]")

        //    unsupported -> UnsupportedError
        nextRemoteResult = {
          type: "object",
          value: { status: "unsupported", description: "No DataTransfer available" }
        }
        const unsupportedErr = yield* Locator.setInputFiles(singleInput, samplePayload).pipe(
          expectBrowserReason("UnsupportedError")
        )
        assert.strictEqual(unsupportedErr.feature, "setInputFiles")
        assert.include(unsupportedErr.description, "No DataTransfer available")

        //    malformed / unexpected remote results -> EvaluationError (never silent success or defect)
        for (
          const badResult of [
            { type: "object", subtype: "null", value: null },
            { type: "string", value: "unexpected-string" },
            { type: "object", value: { missingStatus: true } },
            { type: "object", value: { status: "bogus-status" } }
          ]
        ) {
          nextRemoteResult = badResult
          const evalErr = yield* Locator.setInputFiles(singleInput, samplePayload).pipe(
            expectBrowserReason("EvaluationError")
          )
          assert.include(evalErr.text, "[single input]")
        }
      }).pipe(Page.withIsolated(), Effect.provide(mock.layer))
    }))
})

describe("Play & StepRecorder integration for Downloads and File Choosers", () => {
  it.effect("records Download.withDownload, Download.saveAs, Download.remove, FileChooser.withFileChooser, and Page.expectEvent('download' | 'fileChooser') in PlayError.transcript", () =>
    Effect.gen(function*() {
      const mem = makeMemoryFs({ "/dl/guid-s1": "csv-data" })
      const mock = yield* makeMockBrowser(undefined, { downloadsPath: "/dl" })

      const err = yield* Effect.scoped(
        Effect.gen(function*() {
          const pageId = yield* Page.id
          const sessionId = (yield* Chromium.cdpSession).sessionId
          const play = yield* Play.make()

          yield* play.run(
            Effect.sync(() => {
              mock.pushEvent("Browser.downloadWillBegin", {
                frameId: pageId,
                guid: "guid-s1",
                url: "https://app.test/s1.csv",
                suggestedFilename: "s1.csv"
              })
              mock.pushEvent("Browser.downloadProgress", {
                guid: "guid-s1",
                totalBytes: 8,
                receivedBytes: 8,
                state: "completed",
                filePath: "/dl/guid-s1"
              })
            }).pipe(
              Download.withDownload((dl) =>
                Effect.gen(function*() {
                  yield* Download.saveAs(dl, "/saved/s1.csv")
                  yield* Download.remove(dl)
                })
              )
            )
          )
          yield* play.run(
            Effect.sync(() => {
              mock.pushEvent(
                "Page.fileChooserOpened",
                { frameId: pageId, mode: "selectSingle", backendNodeId: 10 },
                sessionId
              )
            }).pipe(FileChooser.withFileChooser("/tmp/upload.txt"))
          )
          yield* play.run(
            Page.expectEvent(
              Effect.sync(() => {
                mock.pushEvent("Browser.downloadWillBegin", {
                  frameId: pageId,
                  guid: "guid-s2",
                  url: "https://app.test/s2.csv",
                  suggestedFilename: "s2.csv"
                })
              }),
              "download",
              (dl) => dl.suggestedFilename === "s2.csv"
            )
          )
          yield* play.run(
            Effect.sync(() => {
              mock.pushEvent(
                "Page.fileChooserOpened",
                { frameId: pageId, mode: "selectMultiple", backendNodeId: 11 },
                sessionId
              )
            }).pipe(Page.expectEvent("fileChooser", (fc) => fc.isMultiple))
          )
          return yield* play.run(Effect.fail("force-transcript" as const))
        })
      ).pipe(
        Effect.flip,
        Page.withIsolated(),
        Effect.provide(mock.layer),
        Effect.provideService(FileSystem.FileSystem, mem.fs)
      )

      if (!Play.isPlayError(err)) {
        return assert.fail(`expected PlayError, got ${String(err)}`)
      }
      const labels = err.transcript.map((r) => r.label)
      assert.isTrue(labels.some((l) => l.includes("Download.withDownload")))
      assert.isTrue(labels.some((l) => l.includes("Download.saveAs(\"/saved/s1.csv\")")))
      assert.isTrue(labels.some((l) => l.includes("Download.remove(\"s1.csv\")")))
      assert.isTrue(labels.some((l) => l.includes("FileChooser.withFileChooser")))
      assert.isTrue(labels.some((l) => l.includes("expectEvent(\"download\")")))
      assert.isTrue(labels.some((l) => l.includes("expectEvent(\"fileChooser\")")))
    }))

  it.effect("joins fallback download paths cleanly for '.' and Windows drive-letter directories", () =>
    Effect.gen(function*() {
      for (
        const [downloadsPath, guid, expectedPath] of [
          [".", "guid-dot", "./guid-dot"],
          ["C:", "guid-drive", "C:\\guid-drive"],
          ["\\\\server\\share", "guid-unc", "\\\\server\\share\\guid-unc"]
        ] as const
      ) {
        const mock = yield* makeMockBrowser(undefined, { downloadsPath })
        yield* Effect.gen(function*() {
          const pageId = yield* Page.id
          const resolved = yield* Effect.sync(() => {
            mock.pushEvent("Browser.downloadWillBegin", {
              frameId: pageId,
              guid,
              url: `https://app.test/${guid}.txt`,
              suggestedFilename: `${guid}.txt`
            })
            mock.pushEvent("Browser.downloadProgress", {
              guid,
              totalBytes: 4,
              receivedBytes: 4,
              state: "completed"
            })
          }).pipe(Download.withDownload((dl) => Download.path(dl)))
          assert.strictEqual(resolved, expectedPath)
        }).pipe(Page.withIsolated(), Effect.provide(mock.layer))
      }
    }))
})

describe("BiDi Downloads & File Choosers (mock)", () => {
  it.effect("covers BiDi downloadWillBegin/downloadEnd (complete & canceled), setDownloadBehavior, acceptDownloads: false suppression, Download.cancel UnsupportedError, remote guard, unknown command handling, and context close", () =>
    Effect.gen(function*() {
      let unknownBehaviorCmd = false
      const mock = yield* makeMockBidiBrowser((cmd) => {
        if (cmd.method === "browser.setDownloadBehavior" && unknownBehaviorCmd) {
          return { error: "unknown command", message: "browser.setDownloadBehavior not supported" }
        }
        return undefined
      })

      yield* Effect.gen(function*() {
        // Remote acceptDownloads: true without downloadsPath -> UnsupportedError
        const remoteErr = yield* BrowserContext.withNew(Effect.void, { acceptDownloads: true }).pipe(
          expectBrowserReason("UnsupportedError")
        )
        assert.strictEqual(remoteErr.feature, "acceptDownloads")

        // Explicit downloadsPath sends browser.setDownloadBehavior({ type: "allowed", destinationFolder })
        yield* Page.withIsolated(
          Effect.gen(function*() {
            const pageId = yield* Page.id
            // Complete download
            const dl1 = yield* Effect.sync(() => {
              mock.pushEvent("browsingContext.downloadWillBegin", {
                context: pageId,
                navigation: "dl-bidi-1",
                timestamp: 100,
                url: "https://ff.test/report.csv",
                suggestedFilename: "report.csv"
              })
              mock.pushEvent("browsingContext.downloadEnd", {
                status: "complete",
                context: pageId,
                navigation: "dl-bidi-1",
                timestamp: 110,
                url: "https://ff.test/report.csv",
                filepath: "/bidi-dl/report.csv"
              })
            }).pipe(Page.expectEvent("download"))
            assert.strictEqual(dl1.suggestedFilename, "report.csv")
            assert.strictEqual(yield* Download.path(dl1), "/bidi-dl/report.csv")
            assert.isTrue(Option.isNone(yield* Download.failure(dl1)))
            // Cancel on completed BiDi download is idempotent no-op
            yield* Download.cancel(dl1)

            // In-progress download: Download.cancel -> UnsupportedError, then downloadEnd(canceled) -> failure = Option.some(DownloadError)
            const dl2 = yield* Effect.sync(() => {
              mock.pushEvent("browsingContext.downloadWillBegin", {
                context: pageId,
                navigation: "dl-bidi-2",
                timestamp: 120,
                url: "https://ff.test/slow.zip",
                suggestedFilename: "slow.zip"
              })
            }).pipe(Page.expectEvent("download"))
            const cancelUnsupported = yield* Download.cancel(dl2).pipe(expectBrowserReason("UnsupportedError"))
            assert.strictEqual(cancelUnsupported.feature, "download.cancel")

            mock.pushEvent("browsingContext.downloadEnd", {
              status: "canceled",
              context: pageId,
              navigation: "dl-bidi-2",
              timestamp: 130,
              url: "https://ff.test/slow.zip"
            })
            const failOpt = yield* Download.failure(dl2)
            assert.isTrue(Option.isSome(failOpt))
            if (Option.isSome(failOpt)) {
              assert.strictEqual(failOpt.value.status, "canceled")
            }
          }),
          { downloadsPath: "/bidi-dl" }
        )

        const allowCmd = mock.sent.find(
          (c) =>
            c.method === "browser.setDownloadBehavior" &&
            (c.params.downloadBehavior as { type?: string } | undefined)?.type === "allowed"
        )
        assert.isDefined(allowCmd)
        assert.deepStrictEqual(allowCmd?.params.downloadBehavior, {
          type: "allowed",
          destinationFolder: "/bidi-dl"
        })

        // acceptDownloads: false sends { type: "denied" } and suppresses "download" event emission
        yield* Page.withIsolated(
          Effect.gen(function*() {
            const pageId = yield* Page.id
            const suppressedFiber = yield* Effect.sync(() => {
              mock.pushEvent("browsingContext.downloadWillBegin", {
                context: pageId,
                navigation: "dl-denied",
                timestamp: 200,
                url: "https://ff.test/denied.txt",
                suggestedFilename: "denied.txt"
              })
            }).pipe(
              Download.withDownload((d) => Download.path(d), { timeout: "50 millis" }),
              expectBrowserReason("TimeoutError"),
              Effect.forkChild
            )
            yield* TestClock.adjust("60 millis")
            yield* Fiber.join(suppressedFiber)
          }),
          { acceptDownloads: false }
        )
        const denyCmd = mock.sent.find(
          (c) =>
            c.method === "browser.setDownloadBehavior" &&
            (c.params.downloadBehavior as { type?: string } | undefined)?.type === "denied"
        )
        assert.isDefined(denyCmd)

        // Context close fails in-progress BiDi download with ClosedError({ target: "context" })
        const ctxScope = yield* Scope.make()
        const ctxEnv = yield* Layer.buildWithScope(BrowserContext.layer({ downloadsPath: "/bidi-ctx-close" }), ctxScope)
        const pendingDl = yield* Effect.gen(function*() {
          const pid = yield* Page.id
          return yield* Effect.sync(() => {
            mock.pushEvent("browsingContext.downloadWillBegin", {
              context: pid,
              navigation: "dl-bidi-pending",
              timestamp: 300,
              url: "https://ff.test/pending.bin",
              suggestedFilename: "pending.bin"
            })
          }).pipe(Page.expectEvent("download"))
        }).pipe(Page.withNew, Effect.provide(ctxEnv))

        const pendingFiber = yield* Download.path(pendingDl).pipe(
          expectBrowserReason("ClosedError"),
          Effect.forkChild
        )
        yield* Effect.yieldNow
        yield* Scope.close(ctxScope, Exit.void)
        const closedErr = yield* Fiber.join(pendingFiber)
        assert.strictEqual(closedErr.target, "context")

        // Explicit options map "unknown command" from browser.setDownloadBehavior -> UnsupportedError
        unknownBehaviorCmd = true
        const explicitUnsupported = yield* BrowserContext.withNew(Effect.void, { acceptDownloads: false }).pipe(
          expectBrowserReason("UnsupportedError")
        )
        assert.strictEqual(explicitUnsupported.feature, "browser.setDownloadBehavior")
      }).pipe(Effect.provide(mock.layer))

      // Auto-launch ignores "unknown command" on default browser.setDownloadBehavior
      const encoder = new TextEncoder()
      const stderrStream = Stream.make(encoder.encode("WebDriver BiDi listening on ws://127.0.0.1:41299\n"))
      const spawner = ChildProcessSpawner.make(() =>
        Effect.succeed(makeMockChildProcessHandle({ pid: 9099, stderr: stderrStream }))
      )
      const fs = FileSystem.makeNoop({
        exists: (path) => Effect.succeed(path === "/usr/bin/firefox"),
        makeTempDirectoryScoped: (opts) => Effect.succeed(`/tmp/${opts?.prefix ?? "tmp"}dir`),
        writeFileString: () => Effect.void
      })
      const wsLayer = makeMockWebSocketLayer((data, { sendMessage }) => {
        const cmd = JSON.parse(data) as SentBidiCommand
        if (cmd.method === "browser.setDownloadBehavior") {
          sendMessage({
            type: "error",
            id: cmd.id,
            error: "unknown command",
            message: "not implemented"
          })
          return
        }
        let result: Record<string, unknown> = {}
        if (cmd.method === "session.status") result = { ready: true, message: "" }
        if (cmd.method === "session.new") {
          result = {
            sessionId: "ff-auto",
            capabilities: {
              acceptInsecureCerts: false,
              browserName: "firefox",
              browserVersion: "161.0",
              platformName: "linux",
              setWindowRect: true,
              userAgent: "Firefox/161.0"
            }
          }
        }
        if (cmd.method === "session.subscribe") result = { subscription: "s1" }
        if (cmd.method === "browser.createUserContext") result = { userContext: "uc-auto" }
        sendMessage({ type: "success", id: cmd.id, result })
      })

      yield* BrowserContext.withNew(Effect.void).pipe(
        Effect.provide(
          Firefox.layerLaunch({ executablePath: "/usr/bin/firefox" }).pipe(
            Layer.provide(Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner)),
            Layer.provide(Layer.succeed(FileSystem.FileSystem, fs)),
            Layer.provide(wsLayer)
          )
        )
      )
    }))

  it.effect("covers BiDi input.fileDialogOpened -> input.setFiles (paths), script.callFunction (DataTransfer payloads), element === undefined -> UnsupportedError, and !isMultiple -> ActionabilityError", () =>
    Effect.gen(function*() {
      const mock = yield* makeMockBidiBrowser((cmd) => {
        if (cmd.method === "browsingContext.getTree") {
          return {
            result: {
              contexts: [{
                children: [{
                  children: [],
                  clientWindow: "win-1",
                  context: "child-ctx-1",
                  originalOpener: null,
                  parent: "ctx-1",
                  url: "https://ff.test/iframe",
                  userContext: "uc-1"
                }],
                clientWindow: "win-1",
                context: "ctx-1",
                originalOpener: null,
                url: "https://ff.test/",
                userContext: "uc-1"
              }]
            }
          }
        }
        if (cmd.method === "script.callFunction") {
          const decl = String(cmd.params.functionDeclaration ?? "")
          if (decl.includes("DataTransferCtor")) {
            return {
              result: {
                type: "success",
                realm: "r1",
                result: {
                  type: "object",
                  value: [["status", { type: "string", value: "ok" }]]
                }
              }
            }
          }
        }
        return undefined
      })

      yield* Effect.gen(function*() {
        const pageId = yield* Page.id
        const elementRef = { sharedId: "input-shared-1" }

        // 1. Paths via input.setFiles
        yield* Effect.sync(() => {
          mock.pushEvent("input.fileDialogOpened", {
            context: pageId,
            multiple: false,
            element: elementRef
          })
        }).pipe(FileChooser.withFileChooser("/tmp/bidi.txt"))

        const setFilesCmd = mock.sent.find((c) => c.method === "input.setFiles")
        assert.deepStrictEqual(setFilesCmd?.params, {
          context: pageId,
          element: elementRef,
          files: ["/tmp/bidi.txt"]
        })

        // 2. Payloads via script.callFunction + child iframe parentFrame
        const payload: Locator.FilePayload = {
          name: "bidi-mem.txt",
          mimeType: "text/plain",
          buffer: new TextEncoder().encode("bidi payload")
        }
        yield* Effect.sync(() => {
          mock.pushEvent("input.fileDialogOpened", {
            context: "child-ctx-1",
            multiple: true,
            element: { sharedId: "child-input-1" }
          })
        }).pipe(
          FileChooser.withFileChooser((chooser) =>
            Effect.gen(function*() {
              assert.isTrue(chooser.isMultiple)
              assert.strictEqual(yield* Frame.id.pipe(Frame.withFrame(chooser.frame)), "child-ctx-1")
              assert.strictEqual(yield* Frame.inParent(Frame.id).pipe(Frame.withFrame(chooser.frame)), pageId)
              yield* FileChooser.setFiles(chooser, payload)
            })
          )
        )
        const injectCmd = mock.sent.find(
          (c) =>
            c.method === "script.callFunction" &&
            String(c.params.functionDeclaration ?? "").includes("DataTransferCtor")
        )
        assert.isDefined(injectCmd)
        assert.deepStrictEqual(injectCmd?.params.target, { context: "child-ctx-1" })
        assert.deepStrictEqual(injectCmd?.params.this, { sharedId: "child-input-1" })

        // 3. element === undefined -> UnsupportedError
        const noElErr = yield* Effect.sync(() => {
          mock.pushEvent("input.fileDialogOpened", {
            context: pageId,
            multiple: false
          })
        }).pipe(
          FileChooser.withFileChooser("/tmp/bidi.txt"),
          expectBrowserReason("UnsupportedError")
        )
        assert.strictEqual(noElErr.feature, "fileChooser.setFiles")

        // 4. !isMultiple + >1 file -> ActionabilityError
        const nonMultiErr = yield* Effect.sync(() => {
          mock.pushEvent("input.fileDialogOpened", {
            context: pageId,
            multiple: false,
            element: elementRef
          })
        }).pipe(
          FileChooser.withFileChooser(["/tmp/1.txt", "/tmp/2.txt"]),
          expectBrowserReason("ActionabilityError")
        )
        assert.strictEqual(nonMultiErr.action, "setFiles")

        // 5. FileChooser.setFiles on a detached frame -> ClosedError({ target: "frame" })
        yield* Effect.sync(() => {
          mock.pushEvent("input.fileDialogOpened", {
            context: "child-ctx-1",
            multiple: true,
            element: { sharedId: "child-input-2" }
          })
        }).pipe(
          FileChooser.withFileChooser((chooser) =>
            Effect.gen(function*() {
              mock.pushEvent("browsingContext.contextDestroyed", {
                children: [],
                clientWindow: "win-1",
                context: "child-ctx-1",
                originalOpener: null,
                parent: pageId,
                url: "https://ff.test/iframe",
                userContext: "uc-1"
              })
              while ((yield* Page.frames).some((f) => f.id === "child-ctx-1")) {
                yield* Effect.yieldNow
              }
              const pathClosedErr = yield* FileChooser.setFiles(chooser, "/tmp/bidi.txt").pipe(
                expectBrowserReason("ClosedError")
              )
              assert.strictEqual(pathClosedErr.target, "frame")

              const payloadClosedErr = yield* FileChooser.setFiles(chooser, payload).pipe(
                expectBrowserReason("ClosedError")
              )
              assert.strictEqual(payloadClosedErr.target, "frame")
            })
          )
        )
      }).pipe(Page.withIsolated(), Effect.provide(mock.layer))
    }))

  it.effect("handles BiDi transient target='_blank' popup without leaking dead pages, hidden iframe downloads, and browser close settlement", () =>
    Effect.gen(function*() {
      const mock = yield* makeMockBidiBrowser(undefined, { downloadsPath: "/bidi-dl" })

      // 1. Transient <a target="_blank"> popup attribution + no dead page leak in BrowserContext.pages + hidden iframe download
      yield* BrowserContext.withNew(
        Page.withNew(
          Effect.gen(function*() {
            const openerId = yield* Page.id
            const userContext = (yield* BrowserContext.id) ?? "uc-1"

            // Case A: popup created, download begins while popup is at about:blank without subscribers, then popup destroyed
            const dlA = yield* Effect.sync(() => {
              mock.pushEvent("browsingContext.contextCreated", {
                children: [],
                clientWindow: "win-1",
                context: "bidi-popup-1",
                originalOpener: openerId,
                parent: null,
                url: "about:blank",
                userContext
              })
              mock.pushEvent("browsingContext.downloadWillBegin", {
                context: "bidi-popup-1",
                navigation: "dl-popup-a",
                timestamp: 100,
                url: "https://ff.test/popup-a.csv",
                suggestedFilename: "popup-a.csv",
                userContext
              })
              mock.pushEvent("browsingContext.contextDestroyed", {
                children: [],
                clientWindow: "win-1",
                context: "bidi-popup-1",
                originalOpener: openerId,
                parent: null,
                url: "about:blank",
                userContext
              })
              mock.pushEvent("browsingContext.downloadEnd", {
                status: "complete",
                context: "bidi-popup-1",
                navigation: "dl-popup-a",
                timestamp: 110,
                url: "https://ff.test/popup-a.csv",
                filepath: "/bidi-dl/popup-a.csv"
              })
            }).pipe(Page.expectEvent("download"))
            assert.strictEqual(dlA.suggestedFilename, "popup-a.csv")
            assert.strictEqual(yield* Download.path(dlA), "/bidi-dl/popup-a.csv")

            // Case B: popup destroyed BEFORE downloadWillBegin arrives
            const dlB = yield* Effect.sync(() => {
              mock.pushEvent("browsingContext.contextCreated", {
                children: [],
                clientWindow: "win-1",
                context: "bidi-popup-2",
                originalOpener: openerId,
                parent: null,
                url: "about:blank",
                userContext
              })
              mock.pushEvent("browsingContext.contextDestroyed", {
                children: [],
                clientWindow: "win-1",
                context: "bidi-popup-2",
                originalOpener: openerId,
                parent: null,
                url: "about:blank",
                userContext
              })
              mock.pushEvent("browsingContext.downloadWillBegin", {
                context: "bidi-popup-2",
                navigation: "dl-popup-b",
                timestamp: 120,
                url: "https://ff.test/popup-b.csv",
                suggestedFilename: "popup-b.csv",
                userContext
              })
              mock.pushEvent("browsingContext.downloadEnd", {
                status: "complete",
                context: "bidi-popup-2",
                navigation: "dl-popup-b",
                timestamp: 130,
                url: "https://ff.test/popup-b.csv",
                filepath: "/bidi-dl/popup-b.csv"
              })
            }).pipe(Page.expectEvent("download"))
            assert.strictEqual(dlB.suggestedFilename, "popup-b.csv")
            assert.strictEqual(yield* Download.path(dlB), "/bidi-dl/popup-b.csv")

            // Confirm BrowserContext.pages has ONLY the opener page (no leaked dead popup pages)
            yield* Effect.yieldNow
            const pages = yield* BrowserContext.pages
            assert.strictEqual(pages.length, 1)
            assert.strictEqual(pages[0].id, openerId)

            // Hidden <iframe src="/download"> child context download (even when iframe destroys immediately)
            const iframeDl = yield* Effect.sync(() => {
              mock.pushEvent("browsingContext.contextCreated", {
                children: [],
                clientWindow: "win-1",
                context: "bidi-hidden-iframe-1",
                originalOpener: null,
                parent: openerId,
                url: "https://ff.test/download",
                userContext
              })
              mock.pushEvent("browsingContext.downloadWillBegin", {
                context: "bidi-hidden-iframe-1",
                navigation: "dl-hidden-iframe",
                timestamp: 140,
                url: "https://ff.test/hidden-iframe.csv",
                suggestedFilename: "hidden-iframe.csv",
                userContext
              })
              mock.pushEvent("browsingContext.contextDestroyed", {
                children: [],
                clientWindow: "win-1",
                context: "bidi-hidden-iframe-1",
                originalOpener: null,
                parent: openerId,
                url: "https://ff.test/download",
                userContext
              })
              mock.pushEvent("browsingContext.downloadEnd", {
                status: "complete",
                context: "bidi-hidden-iframe-1",
                navigation: "dl-hidden-iframe",
                timestamp: 150,
                url: "https://ff.test/hidden-iframe.csv",
                filepath: "/bidi-dl/hidden-iframe.csv"
              })
            }).pipe(Page.expectEvent("download"))
            assert.strictEqual(iframeDl.suggestedFilename, "hidden-iframe.csv")
            assert.strictEqual(yield* Download.path(iframeDl), "/bidi-dl/hidden-iframe.csv")
          })
        ),
        { downloadsPath: "/bidi-dl" }
      ).pipe(Effect.provide(mock.layer))

      // 2. Browser close settles in-progress BiDi downloads with ClosedError({ target: "browser" })
      const browserCloseMock = yield* makeMockBidiBrowser(undefined, { downloadsPath: "/bidi-browser-close" })
      const browserScope = yield* Scope.make()
      const browserEnv = yield* Layer.buildWithScope(browserCloseMock.layer, browserScope)
      const ctxScope = yield* Scope.make()
      const ctxEnv = yield* Layer.buildWithScope(
        BrowserContext.layer({ downloadsPath: "/bidi-browser-close" }),
        ctxScope
      ).pipe(Effect.provide(browserEnv))
      const inProgressDl = yield* Effect.gen(function*() {
        const pid = yield* Page.id
        return yield* Effect.sync(() => {
          browserCloseMock.pushEvent("browsingContext.downloadWillBegin", {
            context: pid,
            navigation: "dl-bidi-browser-close",
            timestamp: 400,
            url: "https://ff.test/browser-close.bin",
            suggestedFilename: "browser-close.bin"
          })
        }).pipe(Page.expectEvent("download"))
      }).pipe(Page.withNew, Effect.provide(ctxEnv))

      const awaitFiber = yield* Download.path(inProgressDl).pipe(
        expectBrowserReason("ClosedError"),
        Effect.forkChild
      )
      yield* Effect.yieldNow
      yield* Scope.close(browserScope, Exit.void)
      const closedErr = yield* Fiber.join(awaitFiber)
      assert.strictEqual(closedErr.target, "browser")
      yield* Scope.close(ctxScope, Exit.void)
    }))
})

const FILE_SUMMARIZE_SCRIPT = `
  async function summarize(files) {
    const out = [];
    for (const f of Array.from(files || [])) {
      out.push(f.name + "|" + f.type + "|" + (await f.text()));
    }
    return out.length === 0 ? "empty" : out.join(";");
  }
`

const renderFileInputPage = (inputId: string, outId: string, multiple = false): string =>
  `<!doctype html><html><body>
    <input id="${inputId}" type="file"${multiple ? " multiple" : ""} />
    <div id="${outId}">none</div>
    <script>
      ${FILE_SUMMARIZE_SCRIPT}
      const inp = document.getElementById(${JSON.stringify(inputId)});
      inp.addEventListener("change", async () => {
        document.getElementById(${JSON.stringify(outId)}).textContent = await summarize(inp.files);
      });
    </script>
  </body></html>`

const makeLiveDownloadFixtureServer = (options: {
  readonly downloadFilename: string
  readonly downloadBody: string
  readonly blankHref: string
  readonly blankFilename?: string | undefined
  readonly blankBody?: string | undefined
  readonly iframeDownloadHref: string
  readonly iframeDownloadFilename?: string | undefined
  readonly iframeDownloadBody?: string | undefined
  readonly slowFilename: string
  readonly iframeId: string
  readonly frameInputId: string
  readonly frameOutId: string
  readonly frameMultiple?: boolean | undefined
  readonly oopifUrl?: string | undefined
}) =>
  makeHttpServer((req, res) => {
    if (req.url === "/download") {
      res.writeHead(200, {
        "content-type": "text/csv",
        "content-disposition": `attachment; filename="${options.downloadFilename}"`
      })
      res.end(options.downloadBody)
      return
    }
    if (req.url === "/download-blank" && options.blankFilename !== undefined) {
      res.writeHead(200, {
        "content-type": "text/csv",
        "content-disposition": `attachment; filename="${options.blankFilename}"`
      })
      res.end(options.blankBody ?? "")
      return
    }
    if (req.url === "/download-iframe" && options.iframeDownloadFilename !== undefined) {
      res.writeHead(200, {
        "content-type": "text/csv",
        "content-disposition": `attachment; filename="${options.iframeDownloadFilename}"`
      })
      res.end(options.iframeDownloadBody ?? "")
      return
    }
    if (req.url === "/slow") {
      res.writeHead(200, {
        "content-type": "application/octet-stream",
        "content-disposition": `attachment; filename="${options.slowFilename}"`,
        "content-length": "10000000"
      })
      res.write(Buffer.alloc(1024, 65))
      const timer = setInterval(() => {
        if (!res.writableEnded) res.write(Buffer.alloc(64, 66))
      }, 250)
      res.on("close", () => clearInterval(timer))
      return
    }
    if (req.url === "/same-origin-frame") {
      res.writeHead(200, { "content-type": "text/html" })
      res.end(renderFileInputPage(options.frameInputId, options.frameOutId, options.frameMultiple === true))
      return
    }
    const oopifMarkup = options.oopifUrl !== undefined
      ? `<iframe id="oopif-iframe" src="${options.oopifUrl}" width="300" height="120"></iframe>`
      : ""
    res.writeHead(200, { "content-type": "text/html" })
    res.end(`<!doctype html><html><body>
      <a id="dl-link" href="/download">Download CSV</a>
      <a id="dl-blank" href="${options.blankHref}" target="_blank">Download Blank</a>
      <button id="dl-iframe-btn" type="button">Download Hidden Iframe</button>
      <a id="dl-slow" href="/slow">Download Slow</a>
      <input id="single-input" type="file" />
      <input id="multi-input" type="file" multiple />
      <button id="offdom-btn" type="button">Pick Off-DOM</button>
      <div id="single-out">none</div>
      <div id="multi-out">none</div>
      <div id="offdom-out">none</div>
      <iframe id="${options.iframeId}" src="/same-origin-frame"></iframe>
      ${oopifMarkup}
      <script>
        ${FILE_SUMMARIZE_SCRIPT}
        const sInp = document.getElementById("single-input");
        sInp.addEventListener("change", async () => {
          document.getElementById("single-out").textContent = await summarize(sInp.files);
        });
        const mInp = document.getElementById("multi-input");
        mInp.addEventListener("change", async () => {
          document.getElementById("multi-out").textContent = await summarize(mInp.files);
        });
        document.getElementById("offdom-btn").addEventListener("click", () => {
          const dyn = document.createElement("input");
          dyn.type = "file";
          dyn.multiple = true;
          dyn.addEventListener("change", async () => {
            document.getElementById("offdom-out").textContent = await summarize(dyn.files);
          });
          dyn.click();
        });
        document.getElementById("dl-iframe-btn").addEventListener("click", () => {
          const f = document.createElement("iframe");
          f.style.display = "none";
          f.src = ${JSON.stringify(options.iframeDownloadHref)};
          document.body.appendChild(f);
        });
      </script>
    </body></html>`)
  })

const verifyBinaryFilePayloadRoundTrip = Effect.fnUntraced(function*(inputId: string) {
  yield* Locator.css(`#${inputId}`).pipe(
    Locator.setInputFiles([
      {
        name: "résumé-日本語.bin",
        mimeType: "application/octet-stream",
        buffer: new Uint8Array([0x00, 0xff, 0x80, 0x7f, 0x01])
      },
      {
        name: "empty.bin",
        mimeType: "application/octet-stream",
        buffer: new Uint8Array(0)
      }
    ])
  )
  const roundTrip = yield* Page.evaluate(async (id: string) => {
    const inp = document.getElementById(id) as HTMLInputElement
    const files = Array.from(inp.files ?? [])
    const results = []
    for (const f of files) {
      const buf = Array.from(new Uint8Array(await f.arrayBuffer()))
      results.push({ name: f.name, type: f.type, bytes: buf })
    }
    return results
  }, inputId)
  assert.deepStrictEqual(roundTrip, [
    { name: "résumé-日本語.bin", type: "application/octet-stream", bytes: [0, 255, 128, 127, 1] },
    { name: "empty.bin", type: "application/octet-stream", bytes: [] }
  ])
})

describe.skipIf(!HAS_CHROMIUM)("Live Chromium: Downloads, File Choosers & FilePayload", () => {
  it.live(
    "verifies real HTTP downloads, target='_blank' attribution, cancel, temp-dir cleanup, acceptDownloads: false, DOM/off-DOM/iframe/OOPIF file choosers, and Locator.setInputFiles with FilePayload",
    () =>
      Effect.gen(function*() {
        const exec = yield* Chromium.resolveExecutable().pipe(Effect.option)
        if (Option.isNone(exec)) return

        const fs = yield* FileSystem.FileSystem
        const workDir = yield* fs.makeTempDirectoryScoped({ prefix: "ibsen-live-chromium-" })
        const sampleDiskFile = NodePath.join(workDir, "disk-sample.txt")
        yield* fs.writeFileString(sampleDiskFile, "from-local-disk")

        // Origin B for real cross-origin OOPIF file chooser test
        const originB = yield* makeHttpServer((req, res) => {
          if (req.url === "/oopif-chooser") {
            res.writeHead(200, { "content-type": "text/html" })
            res.end(renderFileInputPage("oopif-file", "oopif-out"))
            return
          }
          res.writeHead(404)
          res.end("not found")
        })

        // Origin A for downloads, same-origin iframe, off-DOM chooser, etc.
        const originA = yield* makeLiveDownloadFixtureServer({
          downloadFilename: "report.csv",
          downloadBody: "col1,col2\n10,20\n",
          blankHref: "/download",
          iframeDownloadHref: "/download",
          slowFilename: "slow.bin",
          iframeId: "same-iframe",
          frameInputId: "frame-input",
          frameOutId: "frame-out",
          frameMultiple: true,
          oopifUrl: `${originB.url}/oopif-chooser`
        })

        const browserLayer = Chromium.layerLaunch({ headless: true })

        yield* Effect.gen(function*() {
          // 1. Real HTTP download + bytes/text/stream/saveAs/remove/failure + target="_blank" + hidden iframe + slow cancel + temp-dir cleanup
          let tempDownloadedFile = ""
          yield* BrowserContext.withNew(
            Page.withNew(
              Effect.gen(function*() {
                yield* Page.goto(originA.url)

                // Direct download
                const savedPath = NodePath.join(workDir, "saved", "report.csv")
                yield* Locator.css("#dl-link").pipe(
                  Locator.click,
                  Download.withDownload((dl) =>
                    Effect.gen(function*() {
                      assert.strictEqual(dl.suggestedFilename, "report.csv")
                      assert.strictEqual(dl.url, `${originA.url}/download`)
                      assert.isTrue(Option.isNone(yield* Download.failure(dl)))
                      const raw = yield* Download.bytes(dl)
                      assert.strictEqual(new TextDecoder().decode(raw), "col1,col2\n10,20\n")
                      assert.strictEqual(yield* Download.text(dl), "col1,col2\n10,20\n")
                      const streamed = yield* Stream.runCollect(Download.stream(dl))
                      const streamedText = new TextDecoder().decode(
                        Uint8Array.from(Array.from(streamed).flatMap((c) => Array.from(c)))
                      )
                      assert.strictEqual(streamedText, "col1,col2\n10,20\n")
                      yield* Download.saveAs(dl, savedPath)
                      assert.strictEqual(yield* fs.readFileString(savedPath), "col1,col2\n10,20\n")
                      const p = yield* Download.path(dl)
                      assert.isTrue(yield* fs.exists(p))
                      yield* Download.remove(dl)
                      assert.isFalse(yield* fs.exists(p))
                    })
                  )
                )

                // <a target="_blank"> download attributed to opener page + verify no dead popup leaked + temp-dir cleanup
                tempDownloadedFile = yield* Locator.css("#dl-blank").pipe(
                  Locator.click,
                  Download.withDownload((dl) =>
                    Effect.gen(function*() {
                      assert.strictEqual(dl.suggestedFilename, "report.csv")
                      assert.strictEqual(yield* Download.text(dl), "col1,col2\n10,20\n")
                      const p = yield* Download.path(dl)
                      assert.isTrue(yield* fs.exists(p))
                      return p
                    })
                  )
                )
                assert.strictEqual((yield* BrowserContext.pages).length, 1)

                // Hidden <iframe src="/download"> download attributed to owning page
                yield* Locator.css("#dl-iframe-btn").pipe(
                  Locator.click,
                  Download.withDownload((dl) =>
                    Effect.gen(function*() {
                      assert.strictEqual(dl.suggestedFilename, "report.csv")
                      assert.strictEqual(yield* Download.text(dl), "col1,col2\n10,20\n")
                    })
                  )
                )

                // Slow streaming download canceled via Download.cancel -> failure = Option.some(DownloadError)
                yield* Locator.css("#dl-slow").pipe(
                  Locator.click,
                  Download.withDownload((dl) =>
                    Effect.gen(function*() {
                      assert.strictEqual(dl.suggestedFilename, "slow.bin")
                      yield* Download.cancel(dl)
                      const failOpt = yield* Download.failure(dl)
                      assert.isTrue(Option.isSome(failOpt))
                      if (Option.isSome(failOpt)) {
                        assert.strictEqual(failOpt.value._tag, "DownloadError")
                        assert.strictEqual(failOpt.value.status, "canceled")
                      }
                    })
                  )
                )
              })
            )
          )
          // Context temp-dir cleanup verified!
          assert.isTrue(tempDownloadedFile.length > 0)
          assert.isFalse(yield* fs.exists(tempDownloadedFile))

          // 2. acceptDownloads: false denies downloads cleanly (no download event emitted)
          yield* Page.withIsolated(
            Effect.gen(function*() {
              yield* Page.goto(originA.url)
              yield* Locator.css("#dl-link").pipe(
                Locator.click,
                Download.withDownload((d) => Download.path(d), { timeout: "600 millis" }),
                expectBrowserReason("TimeoutError")
              )
            }),
            { acceptDownloads: false }
          )

          // 3. Real File Chooser (DOM single/multi, off-DOM dynamic input, cross-origin OOPIF) & Locator.setInputFiles (FilePayload, [], same-origin iframe, binary/empty/non-ASCII edge cases, validation)
          yield* Page.withIsolated(
            Effect.gen(function*() {
              yield* Page.goto(originA.url)

              // DOM single input via FileChooser with disk path
              yield* Locator.css("#single-input").pipe(
                Locator.click,
                FileChooser.withFileChooser((fc) =>
                  Effect.gen(function*() {
                    assert.isFalse(fc.isMultiple)
                    yield* FileChooser.setFiles(fc, sampleDiskFile)
                  })
                )
              )
              yield* Expect.text(Locator.css("#single-out"), "disk-sample.txt|text/plain|from-local-disk")

              // DOM multiple input via FileChooser with in-memory FilePayload[]
              yield* Locator.css("#multi-input").pipe(
                Locator.click,
                FileChooser.withFileChooser((fc) =>
                  Effect.gen(function*() {
                    assert.isTrue(fc.isMultiple)
                    yield* FileChooser.setFiles(fc, [
                      { name: "m1.txt", mimeType: "text/plain", buffer: new TextEncoder().encode("one") },
                      {
                        name: "m2.json",
                        mimeType: "application/json",
                        buffer: new TextEncoder().encode("{\"ok\":true}")
                      }
                    ])
                  })
                )
              )
              yield* Expect.text(
                Locator.css("#multi-out"),
                "m1.txt|text/plain|one;m2.json|application/json|{\"ok\":true}"
              )

              // Off-DOM dynamically created <input type="file"> via FileChooser with FilePayload
              yield* Locator.css("#offdom-btn").pipe(
                Locator.click,
                FileChooser.withFileChooser({
                  name: "offdom.csv",
                  mimeType: "text/csv",
                  buffer: new TextEncoder().encode("a,b\n1,2")
                })
              )
              yield* Page.waitForFunction(
                () => document.getElementById("offdom-out")?.textContent === "offdom.csv|text/csv|a,b\n1,2"
              )
              assert.strictEqual(
                Option.getOrUndefined(yield* Locator.css("#offdom-out").pipe(Locator.textContent)),
                "offdom.csv|text/csv|a,b\n1,2"
              )

              // Locator.setInputFiles with single FilePayload, multiple FilePayload, binary/empty/non-ASCII FilePayload, and clearing []
              yield* Locator.css("#single-input").pipe(
                Locator.setInputFiles({
                  name: "mem-single.txt",
                  mimeType: "text/plain",
                  buffer: new TextEncoder().encode("single-mem")
                })
              )
              yield* Expect.text(Locator.css("#single-out"), "mem-single.txt|text/plain|single-mem")

              yield* Locator.css("#multi-input").pipe(
                Locator.setInputFiles([
                  { name: "x.txt", mimeType: "text/plain", buffer: new TextEncoder().encode("X") },
                  { name: "y.txt", mimeType: "text/plain", buffer: new TextEncoder().encode("Y") }
                ])
              )
              yield* Expect.text(Locator.css("#multi-out"), "x.txt|text/plain|X;y.txt|text/plain|Y")

              // Binary non-UTF-8 bytes, empty buffer, and non-ASCII filename round-trip
              yield* verifyBinaryFilePayloadRoundTrip("multi-input")

              // Validation on real DOM: multi-file Paths on non-multiple input & [] clear on non-file div -> ActionabilityError
              const liveNonMultiErr = yield* Locator.css("#single-input").pipe(
                Locator.setInputFiles([sampleDiskFile, sampleDiskFile]),
                expectBrowserReason("ActionabilityError")
              )
              assert.strictEqual(liveNonMultiErr.action, "setInputFiles")

              const liveNonFileErr = yield* Locator.css("#single-out").pipe(
                Locator.describe("non-file"),
                Locator.setInputFiles([]),
                expectBrowserReason("ActionabilityError")
              )
              assert.strictEqual(liveNonFileErr.selector, "#single-out")
              assert.include(liveNonFileErr.description, "[non-file]")

              yield* Locator.css("#multi-input").pipe(Locator.setInputFiles([]))
              const clearedCount = yield* Page.evaluate(() =>
                (document.getElementById("multi-input") as HTMLInputElement).files?.length ?? -1
              )
              assert.strictEqual(clearedCount, 0)
              yield* Expect.text(Locator.css("#multi-out"), "empty", { timeout: "2 seconds" })

              // Locator.setInputFiles inside same-origin iframe via Locator.inFrame (verifies cross-realm ownerDocument.defaultView from parent frame)
              const sameIframe = Locator.css("#same-iframe")
              yield* Locator.css("#frame-input").pipe(
                Locator.inFrame(sameIframe),
                Locator.setInputFiles({
                  name: "inframe-mem.txt",
                  mimeType: "text/plain",
                  buffer: new TextEncoder().encode("via-inFrame")
                })
              )
              yield* Expect.text(
                Locator.css("#frame-out").pipe(Locator.inFrame(sameIframe)),
                "inframe-mem.txt|text/plain|via-inFrame"
              )

              // Locator.setInputFiles inside same-origin iframe via Frame.within
              yield* Frame.within(sameIframe)(
                Effect.gen(function*() {
                  yield* Locator.css("#frame-input").pipe(
                    Locator.setInputFiles({
                      name: "iframe-mem.txt",
                      mimeType: "text/plain",
                      buffer: new TextEncoder().encode("inside-iframe")
                    })
                  )
                  yield* Expect.text(Locator.css("#frame-out"), "iframe-mem.txt|text/plain|inside-iframe")
                })
              )

              // Real cross-origin OOPIF file chooser!
              yield* Frame.within(Locator.css("#oopif-iframe"))(
                Effect.gen(function*() {
                  yield* Locator.css("#oopif-file").pipe(
                    Locator.click,
                    FileChooser.withFileChooser({
                      name: "oopif.txt",
                      mimeType: "text/plain",
                      buffer: new TextEncoder().encode("cross-origin-ok")
                    })
                  )
                  yield* Expect.text(Locator.css("#oopif-out"), "oopif.txt|text/plain|cross-origin-ok")
                })
              )
            })
          )
        }).pipe(Effect.provide(browserLayer))
      }).pipe(Effect.provide(NodeServices.layer)),
    60_000
  )
})

describe.skipIf(!HAS_FIREFOX)("Live Firefox: Downloads, File Choosers & FilePayload", () => {
  it.live(
    "verifies real HTTP downloads, target='_blank' attribution, hidden iframe downloads, acceptDownloads: false, temp-dir cleanup, Download.cancel UnsupportedError, Locator.setInputFiles (FilePayload, binary/empty/non-ASCII, [], iframe, disk paths), and DOM/off-DOM FileChooser",
    () =>
      Effect.gen(function*() {
        const exec = yield* Firefox.resolveExecutable().pipe(Effect.option)
        if (Option.isNone(exec)) return

        const fs = yield* FileSystem.FileSystem
        const workDir = yield* fs.makeTempDirectoryScoped({ prefix: "ibsen-live-firefox-" })
        const sampleDiskFile = NodePath.join(workDir, "ff-disk.txt")
        yield* fs.writeFileString(sampleDiskFile, "firefox-disk-file")

        const server = yield* makeLiveDownloadFixtureServer({
          downloadFilename: "ff-report.csv",
          downloadBody: "k,v\n1,ff\n",
          blankHref: "/download-blank",
          blankFilename: "ff-blank.csv",
          blankBody: "k,v\n2,blank\n",
          iframeDownloadHref: "/download-iframe",
          iframeDownloadFilename: "ff-iframe.csv",
          iframeDownloadBody: "k,v\n3,iframe\n",
          slowFilename: "ff-slow.bin",
          iframeId: "ff-iframe",
          frameInputId: "ff-frame-input",
          frameOutId: "ff-frame-out"
        })

        const browserLayer = Firefox.layerLaunch({ headless: true }).pipe(
          Layer.provide(Socket.layerWebSocketConstructorGlobal)
        )

        yield* Effect.gen(function*() {
          let tempDownloadedPath = ""
          yield* BrowserContext.withNew(
            Page.withNew(
              Effect.gen(function*() {
                yield* Page.goto(server.url)

                // 1. Real HTTP download: suggestedFilename, bytes, text, saveAs
                const savedPath = NodePath.join(workDir, "saved-ff", "ff-report.csv")
                tempDownloadedPath = yield* Locator.css("#dl-link").pipe(
                  Locator.click,
                  Download.withDownload((dl) =>
                    Effect.gen(function*() {
                      assert.strictEqual(dl.suggestedFilename, "ff-report.csv")
                      const raw = yield* Download.bytes(dl)
                      assert.strictEqual(new TextDecoder().decode(raw), "k,v\n1,ff\n")
                      assert.strictEqual(yield* Download.text(dl), "k,v\n1,ff\n")
                      yield* Download.saveAs(dl, savedPath)
                      assert.strictEqual(yield* fs.readFileString(savedPath), "k,v\n1,ff\n")
                      const p = yield* Download.path(dl)
                      assert.isTrue(yield* fs.exists(p))
                      return p
                    })
                  )
                )

                // 1b. <a target="_blank"> download attributed cleanly to opener page without leaking dead popup
                yield* Locator.css("#dl-blank").pipe(
                  Locator.click,
                  Download.withDownload((dl) =>
                    Effect.gen(function*() {
                      assert.strictEqual(dl.suggestedFilename, "ff-blank.csv")
                      assert.strictEqual(yield* Download.text(dl), "k,v\n2,blank\n")
                    })
                  )
                )
                assert.strictEqual((yield* BrowserContext.pages).length, 1)

                // 1c. Hidden <iframe src="/download-iframe"> download attributed cleanly to owning page
                yield* Locator.css("#dl-iframe-btn").pipe(
                  Locator.click,
                  Download.withDownload((dl) =>
                    Effect.gen(function*() {
                      assert.strictEqual(dl.suggestedFilename, "ff-iframe.csv")
                      assert.strictEqual(yield* Download.text(dl), "k,v\n3,iframe\n")
                    })
                  )
                )

                // 2. Download.cancel on in-progress Firefox download -> UnsupportedError
                const slowDl = yield* Locator.css("#dl-slow").pipe(
                  Locator.click,
                  Page.expectEvent("download", (d) => d.suggestedFilename === "ff-slow.bin")
                )
                const cancelErr = yield* Download.cancel(slowDl).pipe(expectBrowserReason("UnsupportedError"))
                assert.strictEqual(cancelErr.feature, "download.cancel")

                // 3. Locator.setInputFiles with disk path, single FilePayload, multiple FilePayload, binary/empty/non-ASCII, [], same-origin iframe
                yield* Locator.css("#single-input").pipe(Locator.setInputFiles(sampleDiskFile))
                yield* Expect.text(Locator.css("#single-out"), "ff-disk.txt|text/plain|firefox-disk-file")

                yield* Locator.css("#single-input").pipe(
                  Locator.setInputFiles({
                    name: "ff-mem.txt",
                    mimeType: "text/plain",
                    buffer: new TextEncoder().encode("ff-mem-body")
                  })
                )
                yield* Expect.text(Locator.css("#single-out"), "ff-mem.txt|text/plain|ff-mem-body")

                yield* Locator.css("#multi-input").pipe(
                  Locator.setInputFiles([
                    { name: "f1.txt", mimeType: "text/plain", buffer: new TextEncoder().encode("F1") },
                    { name: "f2.txt", mimeType: "text/plain", buffer: new TextEncoder().encode("F2") }
                  ])
                )
                yield* Expect.text(Locator.css("#multi-out"), "f1.txt|text/plain|F1;f2.txt|text/plain|F2")

                // Binary non-UTF-8 bytes, empty buffer, and non-ASCII filename round-trip on Firefox
                yield* verifyBinaryFilePayloadRoundTrip("multi-input")

                // Validation on real DOM: multi-file Paths on non-multiple input -> ActionabilityError
                const ffNonMultiErr = yield* Locator.css("#single-input").pipe(
                  Locator.setInputFiles([sampleDiskFile, sampleDiskFile]),
                  expectBrowserReason("ActionabilityError")
                )
                assert.strictEqual(ffNonMultiErr.action, "setInputFiles")

                yield* Locator.css("#multi-input").pipe(Locator.setInputFiles([]))
                yield* Expect.text(Locator.css("#multi-out"), "empty")

                const ffIframe = Locator.css("#ff-iframe")
                yield* Locator.css("#ff-frame-input").pipe(
                  Locator.inFrame(ffIframe),
                  Locator.setInputFiles({
                    name: "ff-inframe.txt",
                    mimeType: "text/plain",
                    buffer: new TextEncoder().encode("ff-via-inFrame")
                  })
                )
                yield* Expect.text(
                  Locator.css("#ff-frame-out").pipe(Locator.inFrame(ffIframe)),
                  "ff-inframe.txt|text/plain|ff-via-inFrame"
                )

                yield* Frame.within(ffIframe)(
                  Effect.gen(function*() {
                    yield* Locator.css("#ff-frame-input").pipe(
                      Locator.setInputFiles({
                        name: "ff-iframe.txt",
                        mimeType: "text/plain",
                        buffer: new TextEncoder().encode("ff-inside-iframe")
                      })
                    )
                    yield* Expect.text(Locator.css("#ff-frame-out"), "ff-iframe.txt|text/plain|ff-inside-iframe")
                  })
                )

                // 4. Real FileChooser via FileChooser.withFileChooser (paths, FilePayload, and off-DOM dynamic input)
                yield* Locator.css("#single-input").pipe(
                  Locator.click,
                  FileChooser.withFileChooser(sampleDiskFile)
                )
                yield* Expect.text(Locator.css("#single-out"), "ff-disk.txt|text/plain|firefox-disk-file")

                yield* Locator.css("#multi-input").pipe(
                  Locator.click,
                  FileChooser.withFileChooser([
                    { name: "fc1.txt", mimeType: "text/plain", buffer: new TextEncoder().encode("FC1") },
                    { name: "fc2.txt", mimeType: "text/plain", buffer: new TextEncoder().encode("FC2") }
                  ])
                )
                yield* Expect.text(Locator.css("#multi-out"), "fc1.txt|text/plain|FC1;fc2.txt|text/plain|FC2")

                // Off-DOM dynamically created <input type="file"> chooser on Firefox
                yield* Locator.css("#offdom-btn").pipe(
                  Locator.click,
                  FileChooser.withFileChooser({
                    name: "ff-offdom.csv",
                    mimeType: "text/csv",
                    buffer: new TextEncoder().encode("x,y\n3,4")
                  })
                )
                yield* Page.waitForFunction(
                  () => document.getElementById("offdom-out")?.textContent === "ff-offdom.csv|text/csv|x,y\n3,4"
                )
                assert.strictEqual(
                  Option.getOrUndefined(yield* Locator.css("#offdom-out").pipe(Locator.textContent)),
                  "ff-offdom.csv|text/csv|x,y\n3,4"
                )
              })
            )
          )

          // Context temp-dir cleanup verified!
          assert.isTrue(tempDownloadedPath.length > 0)
          assert.isFalse(yield* fs.exists(tempDownloadedPath))

          // 5. acceptDownloads: false suppresses/denies downloads cleanly on Firefox
          yield* Page.withIsolated(
            Effect.gen(function*() {
              yield* Page.goto(server.url)
              yield* Locator.css("#dl-link").pipe(
                Locator.click,
                Download.withDownload((d) => Download.path(d), { timeout: "600 millis" }),
                expectBrowserReason("TimeoutError")
              )
            }),
            { acceptDownloads: false }
          )
        }).pipe(Effect.provide(browserLayer))
      }).pipe(Effect.provide(NodeServices.layer)),
    60_000
  )
})
