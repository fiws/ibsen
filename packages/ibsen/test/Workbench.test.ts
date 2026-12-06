import { BrowserPool, Page } from "ibsen"
import { Dialogs, Expect, Play, Workbench } from "ibsen/testing"
import { assert, describe, it, layer } from "@effect/vitest"
import { Cause, Effect, Exit, Layer, Schema } from "effect"
import { Command, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { Case } from "effect/ui/testing"
import { makeMockBrowser } from "./fixtures.ts"

const TodoMessage = UiSchema.TaggedEnum({
  ClickedSave: {},
  CompletedSave: {}
})

class SaveTodo extends Command.Service<SaveTodo>()(
  "test/SaveTodo",
  { args: { id: Schema.String }, success: TodoMessage }
) {}

const TodoItem = Html.component({
  name: "TodoItem",
  props: Schema.Struct({ id: Schema.String }),
  model: Schema.Struct({ saved: Schema.Boolean }),
  message: TodoMessage
}).make({
  init: () => ({ saved: false }),
  update: ($, message) =>
    TodoMessage.match(message, {
      ClickedSave: () => $.run(SaveTodo.make({ id: $.props.id })),
      CompletedSave: () => ({ saved: true })
    }),
  view: (h, model) =>
    h.button.on("click", TodoMessage.ClickedSave()).children(
      model.saved ? "saved" : "save"
    )
})

const SavePending = SaveTodo.toLayer(() => Effect.never)

const TodoCases = Case.make(TodoItem, {
  saved: { props: { id: "t1" }, model: { saved: true }, layer: SavePending },
  "a?b#1": { props: { id: "t2" }, model: { saved: true }, layer: SavePending },
  "with space/slash%": { props: { id: "t3" }, model: { saved: false }, layer: SavePending }
})

const okNum = (value: number) => ({ result: { result: { type: "number", value } } })

const makeWorkbenchMock = (options?: {
  readonly readyAfter?: number | undefined
  readonly neverReady?: boolean | undefined
}) => {
  const readyAfter = options?.readyAfter ?? 1
  const navigated: Array<{ readonly url: string; readonly referrer?: string | undefined }> = []
  let readyProbes = 0

  return makeMockBrowser((cmd, pushEvent) => {
    if (cmd.method === "Page.navigate") {
      const frameId = String(cmd.params?.frameId ?? "target-1")
      const url = String(cmd.params?.url ?? "about:blank")
      const referrer = typeof cmd.params?.referrer === "string" ? cmd.params.referrer : undefined
      navigated.push(referrer !== undefined ? { url, referrer } : { url })
      const loaderId = `loader-${cmd.id}`
      queueMicrotask(() => {
        pushEvent("Page.frameNavigated", { frame: { id: frameId, url, name: "" } }, cmd.sessionId)
        pushEvent("Page.lifecycleEvent", { frameId, loaderId, name: "DOMContentLoaded", timestamp: 1 }, cmd.sessionId)
        pushEvent("Page.lifecycleEvent", { frameId, loaderId, name: "load", timestamp: 2 }, cmd.sessionId)
      })
      return { result: { frameId, loaderId } }
    }
    if (cmd.method === "Runtime.callFunctionOn") {
      const decl = String(cmd.params?.functionDeclaration ?? "")
      const args = (cmd.params?.arguments as Array<{ value?: { selector?: string } }>) ?? []
      const selector = args[0]?.value?.selector
      if (decl.includes("return resolve(document, spec).length;") && selector === "#root[data-workbench-ready]") {
        readyProbes += 1
        if (options?.neverReady === true) return okNum(0)
        return okNum(readyProbes >= readyAfter ? 1 : 0)
      }
    }
    return undefined
  }).pipe(
    Effect.map((mock) => ({
      ...mock,
      navigated,
      getReadyProbes: () => readyProbes
    }))
  )
}

describe("ibsen/testing Workbench", () => {
  describe("url", () => {
    it("formats Case values and string names with per-segment encoding", () => {
      assert.strictEqual(
        Workbench.url(TodoCases.saved, "http://127.0.0.1:5173"),
        "http://127.0.0.1:5173/__workbench/TodoItem/saved?bare"
      )
      assert.strictEqual(
        Workbench.url(TodoCases["a?b#1"], "http://127.0.0.1:5173/"),
        "http://127.0.0.1:5173/__workbench/TodoItem/a%3Fb%231?bare"
      )
      assert.strictEqual(
        Workbench.url(TodoCases["with space/slash%"], "http://127.0.0.1:5173"),
        "http://127.0.0.1:5173/__workbench/TodoItem/with%20space/slash%25?bare"
      )
      assert.strictEqual(
        Workbench.url("TodoItem/saved", "http://127.0.0.1:5173"),
        "http://127.0.0.1:5173/__workbench/TodoItem/saved?bare"
      )
      assert.strictEqual(
        Workbench.url("", "http://127.0.0.1:5173"),
        "http://127.0.0.1:5173/__workbench/?bare"
      )
    })

    it("normalizes Vite base subpaths, existing /__workbench suffixes, and query params", () => {
      assert.strictEqual(
        Workbench.url(TodoCases.saved, "http://127.0.0.1:5173/app"),
        "http://127.0.0.1:5173/app/__workbench/TodoItem/saved?bare"
      )
      assert.strictEqual(
        Workbench.url(TodoCases.saved, "http://127.0.0.1:5173/app/"),
        "http://127.0.0.1:5173/app/__workbench/TodoItem/saved?bare"
      )
      assert.strictEqual(
        Workbench.url(TodoCases.saved, "http://127.0.0.1:5173/__workbench"),
        "http://127.0.0.1:5173/__workbench/TodoItem/saved?bare"
      )
      assert.strictEqual(
        Workbench.url(TodoCases.saved, "http://127.0.0.1:5173/app/__workbench/"),
        "http://127.0.0.1:5173/app/__workbench/TodoItem/saved?bare"
      )
      assert.strictEqual(
        Workbench.url(TodoCases.saved, "http://127.0.0.1:5173/my__workbench"),
        "http://127.0.0.1:5173/my__workbench/__workbench/TodoItem/saved?bare"
      )
      assert.strictEqual(
        Workbench.url(TodoCases.saved, "http://127.0.0.1:5173/app/?theme=dark#section"),
        "http://127.0.0.1:5173/app/__workbench/TodoItem/saved?theme=dark&bare#section"
      )
      assert.strictEqual(
        Workbench.url(TodoCases.saved, "http://127.0.0.1:5173/?bare"),
        "http://127.0.0.1:5173/__workbench/TodoItem/saved?bare"
      )
    })

    it("omits or strips bare when bare is false and rejects invalid URLs", () => {
      assert.strictEqual(
        Workbench.url(TodoCases.saved, "http://127.0.0.1:5173", { bare: false }),
        "http://127.0.0.1:5173/__workbench/TodoItem/saved"
      )
      assert.strictEqual(
        Workbench.url(TodoCases.saved, "http://127.0.0.1:5173/?theme=dark&bare", { bare: false }),
        "http://127.0.0.1:5173/__workbench/TodoItem/saved?theme=dark"
      )
      assert.throws(() => Workbench.url(TodoCases.saved, "not-a-url"), TypeError)
    })
  })

  describe("layer & guard", () => {
    it.effect("provides Workbench config with string shorthand and option overrides", () =>
      Effect.gen(function*() {
        const fromString = yield* Workbench.Workbench.pipe(
          Effect.provide(Workbench.layer("http://127.0.0.1:5173"))
        )
        assert.isTrue(Workbench.isWorkbench(fromString))
        assert.isFalse(Workbench.isWorkbench({ url: "http://127.0.0.1:5173" }))
        assert.strictEqual(fromString.url, "http://127.0.0.1:5173")
        assert.isTrue(fromString.bare)
        assert.isTrue(fromString.waitForReady)

        const fromOptions = yield* Workbench.Workbench.pipe(
          Effect.provide(Workbench.layer({ url: "http://127.0.0.1:4000/app", bare: false, waitForReady: false }))
        )
        assert.strictEqual(fromOptions.url, "http://127.0.0.1:4000/app")
        assert.isFalse(fromOptions.bare)
        assert.isFalse(fromOptions.waitForReady)
      }))
  })

  describe("make", () => {
    it.live("navigates to the case URL, polls readyLocator, and supports explicit options.url without Workbench layer", () =>
      Effect.gen(function*() {
        const mock = yield* makeWorkbenchMock({ readyAfter: 2 })
        yield* Effect.gen(function*() {
          const play = yield* Workbench.make(TodoCases["a?b#1"], {
            url: "http://127.0.0.1:5173/app/",
            referer: "http://127.0.0.1:5173/",
            viewport: { width: 1024, height: 768 }
          })
          assert.isTrue(Play.isPlay(play))
          assert.deepStrictEqual(mock.navigated, [{
            url: "http://127.0.0.1:5173/app/__workbench/TodoItem/a%3Fb%231?bare",
            referrer: "http://127.0.0.1:5173/"
          }])
          assert.strictEqual(mock.getReadyProbes(), 2)
          assert.isTrue(play.transcript.some((entry) => entry.label.includes("#root[data-workbench-ready]")))
        }).pipe(Page.withIsolated(), Effect.provide(mock.layer))

        const cmds = yield* mock.sentCommands
        assert.isTrue(
          cmds.some(
            (c) =>
              c.method === "Emulation.setDeviceMetricsOverride" &&
              c.params?.width === 1024 &&
              c.params?.height === 768
          )
        )
      }))

    it.effect("reads defaults from ambient Workbench.layer and lets per-call options override them", () =>
      Effect.gen(function*() {
        const mock = yield* makeWorkbenchMock({ neverReady: true })
        const env = Layer.merge(
          mock.layer,
          Workbench.layer({ url: "http://127.0.0.1:5173", bare: false, waitForReady: false })
        )

        yield* Effect.gen(function*() {
          yield* Workbench.make(TodoCases.saved)
          assert.strictEqual(mock.navigated[0]?.url, "http://127.0.0.1:5173/__workbench/TodoItem/saved")
          assert.strictEqual(mock.getReadyProbes(), 0)

          yield* Workbench.make("TodoItem/saved", { bare: true })
          assert.strictEqual(mock.navigated[1]?.url, "http://127.0.0.1:5173/__workbench/TodoItem/saved?bare")
          assert.strictEqual(mock.getReadyProbes(), 0)
        }).pipe(Page.withIsolated(), Effect.provide(env))
      }))

    it.effect("fails with a call-site-pinned PlayError when url is invalid instead of throwing synchronously", () =>
      Effect.gen(function*() {
        const mock = yield* makeWorkbenchMock()
        const invalidWorkbenchCall = () => Workbench.make(TodoCases.saved, { url: "://bad-url" })

        const err = yield* invalidWorkbenchCall().pipe(
          Effect.flip,
          Page.withIsolated(),
          Effect.provide(mock.layer)
        )
        assert.isTrue(Play.isPlayError(err))
        assert.strictEqual(err.stepLabel, "workbench initialization")
        assert.include(err.stack ?? "", "invalidWorkbenchCall")
      }))

    it.live("pins ready timeout stack traces to caller, runs onFailure, and avoids phantom end-check defects", () =>
      Effect.gen(function*() {
        const mock = yield* makeWorkbenchMock({ neverReady: true })
        let onFailureCalls = 0
        const callTimedOutMake = () =>
          Workbench.make(TodoCases.saved, {
            url: "http://127.0.0.1:5173",
            timeout: "60 millis",
            onFailure: () =>
              Effect.sync(() => {
                onFailureCalls += 1
              })
          })

        yield* Effect.scoped(
          Effect.gen(function*() {
            const err = yield* callTimedOutMake().pipe(Effect.flip)
            assert.isTrue(Play.isPlayError(err))
            assert.include(err.stack ?? "", "callTimedOutMake")
          })
        ).pipe(Page.withIsolated(), Effect.provide(mock.layer))

        assert.strictEqual(onFailureCalls, 1)
      }))

    it.effect("pins end-of-scope check defects to the Workbench.make call site", () =>
      Effect.gen(function*() {
        const mock = yield* makeWorkbenchMock()
        const openWithUnconsumedDialog = () =>
          Workbench.make(TodoCases.saved, {
            url: "http://127.0.0.1:5173",
            waitForReady: false
          })

        const exit = yield* Effect.exit(
          Effect.scoped(
            Effect.gen(function*() {
              const play = yield* openWithUnconsumedDialog()
              yield* play.dialogs.expect(Dialogs.accept())
            })
          )
        ).pipe(Page.withIsolated(), Effect.provide(mock.layer))

        if (!Exit.isFailure(exit)) {
          return assert.fail("expected Workbench.make scope close to fail with unconsumed dialog")
        }
        const defect = Cause.squash(exit.cause)
        if (!Play.isPlayError(defect)) {
          return assert.fail(`expected PlayError, received: ${String(defect)}`)
        }
        assert.include(defect.stack ?? "", "openWithUnconsumedDialog")
      }))
  })

  describe("open", () => {
    it.live("acquires an isolated pooled page with context options and releases slots immediately when ready times out", () =>
      Effect.gen(function*() {
        let shouldBeReady = false
        const navigated: Array<string> = []
        let onFailureCalls = 0

        const mock = yield* makeMockBrowser((cmd, pushEvent) => {
          if (cmd.method === "Page.navigate") {
            const frameId = String(cmd.params?.frameId ?? "target-1")
            const url = String(cmd.params?.url ?? "about:blank")
            navigated.push(url)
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
          if (cmd.method === "Runtime.callFunctionOn") {
            const decl = String(cmd.params?.functionDeclaration ?? "")
            const args = (cmd.params?.arguments as Array<{ value?: { selector?: string } }>) ?? []
            if (
              decl.includes("return resolve(document, spec).length;") &&
              args[0]?.value?.selector === "#root[data-workbench-ready]"
            ) {
              return okNum(shouldBeReady ? 1 : 0)
            }
          }
          return undefined
        })

        const poolLayer = BrowserPool.layerFromBrowser({ maxPages: 2 }).pipe(Layer.provide(mock.layer))
        const env = Layer.mergeAll(mock.layer, poolLayer, Workbench.layer("http://127.0.0.1:5173"))

        const openTimedOutCase = () =>
          Workbench.open(TodoCases.saved, {
            timeout: "50 millis",
            onFailure: () =>
              Effect.sync(() => {
                onFailureCalls += 1
              })
          })

        yield* Effect.scoped(
          Effect.gen(function*() {
            // Exceed maxPages (2) to prove failed readiness closes the pooled page immediately.
            for (let i = 0; i < 4; i++) {
              const err = yield* openTimedOutCase().pipe(Effect.flip)
              assert.isTrue(Play.isPlayError(err))
              assert.include(err.stack ?? "", "openTimedOutCase")
            }

            shouldBeReady = true
            const play = yield* Workbench.open(TodoCases.saved, {
              context: { viewport: { width: 800, height: 600 } }
            })
            assert.isTrue(Play.isPlay(play))
          })
        ).pipe(Effect.provide(env))

        assert.strictEqual(onFailureCalls, 4)
        assert.strictEqual(navigated.length, 5)
        assert.strictEqual(navigated[4], "http://127.0.0.1:5173/__workbench/TodoItem/saved?bare")

        const cmds = yield* mock.sentCommands
        assert.isTrue(
          cmds.some(
            (c) =>
              c.method === "Emulation.setDeviceMetricsOverride" &&
              c.params?.width === 800 &&
              c.params?.height === 600
          )
        )
      }))
  })
})

const sharedSuiteLayer = Layer.unwrap(
  Effect.map(makeWorkbenchMock(), (mock) =>
    Layer.merge(
      BrowserPool.layerFromBrowser().pipe(Layer.provide(mock.layer)),
      Workbench.layer("http://127.0.0.1:5173")
    ))
)

layer(sharedSuiteLayer, { excludeTestServices: true })(
  "Workbench.open with @effect/vitest shared layer",
  (it) => {
    it.effect("opens a Case using ambient BrowserPool and Workbench layers", () =>
      Effect.gen(function*() {
        const play = yield* Workbench.open(TodoCases.saved)
        assert.isTrue(Play.isPlay(play))
        yield* play.expect(Workbench.readyLocator).toBeAttached()
      }))
  }
)

describe("Workbench readiness diagnostics", () => {
  it.live("surfaces #root diagnostics on readiness timeout without mutating transcript", () =>
    Effect.gen(function*() {
      const rendered = "Case \"TodoItem/missing\" not found."
      const mock = yield* makeMockBrowser((cmd, pushEvent) => {
        if (cmd.method === "Page.navigate") {
          const frameId = String(cmd.params?.frameId ?? "target-1")
          const url = String(cmd.params?.url ?? "about:blank")
          queueMicrotask(() => {
            pushEvent("Page.frameNavigated", { frame: { id: frameId, url, name: "" } }, cmd.sessionId)
            pushEvent("Page.lifecycleEvent", { frameId, loaderId: "l1", name: "load", timestamp: 1 }, cmd.sessionId)
          })
          return { result: { frameId, loaderId: "l1" } }
        }
        if (cmd.method === "Runtime.callFunctionOn") {
          const decl = String(cmd.params?.functionDeclaration ?? "")
          if (decl.includes("#root") && decl.includes("main > p")) {
            return { result: { result: { type: "string", value: rendered } } }
          }
          return { result: { result: { type: "number", value: 0 } } }
        }
        return undefined
      })

      const err = yield* Workbench.make("TodoItem/missing", {
        url: "http://127.0.0.1:5173",
        timeout: "30 millis"
      }).pipe(Page.withIsolated(), Effect.provide(mock.layer), Effect.flip)
      assert.isTrue(Play.isPlayError(err))
      if (Play.isPlayError(err)) {
        assert.include(err.message, rendered)
        // Diagnostic probe evaluates directly via FrameDriver and must not append an extra step to transcript.
        assert.strictEqual(err.transcript.length, 2)
        assert.isTrue(Expect.isAssertionError(err.cause))
        if (Expect.isAssertionError(err.cause)) {
          assert.strictEqual(err.cause.assertion, "Workbench.ready")
          assert.strictEqual(err.cause.actual, rendered)
        }
      }
    }))
})
