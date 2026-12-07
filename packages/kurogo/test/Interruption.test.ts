import { assert, describe, it } from "@effect/vitest"
import { Deferred, Effect, Exit, Fiber, Option, Stream } from "effect"
import * as TestClock from "effect/testing/TestClock"
import { Browser, BrowserContext, Frame, Keyboard, Locator, Mouse, Page } from "kurogo"
import {
  expectBrowserReason,
  type HeldBidiReply,
  type HeldCdpReply,
  makeCdpFrameTree,
  makeControllableBidiBrowser,
  makeControllableCdpBrowser
} from "./fixtures.ts"

const interruptAndAssert = Effect.fnUntraced(function*<A, E>(fiber: Fiber.Fiber<A, E>) {
  yield* Fiber.interrupt(fiber)
  const exit = yield* Fiber.await(fiber)
  assert.isTrue(Exit.hasInterrupts(exit))
})

describe("Mid-flight fiber interruption", () => {
  it.effect("CDP: cleans up context and target when interrupted mid-flight during creation RPCs", () =>
    Effect.gen(function*() {
      const createCtxSent = yield* Deferred.make<HeldCdpReply>()
      const createTargetSent = yield* Deferred.make<HeldCdpReply>()
      const disposeCtxSent = yield* Deferred.make<string>()
      const closeTargetSent = yield* Deferred.make<string>()
      let holdCreateCtx = true
      let holdCreateTarget = true

      const mock = yield* makeControllableCdpBrowser((cmd, { hold }) => {
        if (cmd.method === "Target.createBrowserContext" && holdCreateCtx) {
          holdCreateCtx = false
          Deferred.doneUnsafe(createCtxSent, Effect.succeed(hold()))
          return true
        }
        if (cmd.method === "Target.createTarget" && holdCreateTarget) {
          holdCreateTarget = false
          Deferred.doneUnsafe(createTargetSent, Effect.succeed(hold()))
          return true
        }
        if (cmd.method === "Target.disposeBrowserContext") {
          Deferred.doneUnsafe(disposeCtxSent, Effect.succeed(String(cmd.params?.browserContextId)))
        }
        if (cmd.method === "Target.closeTarget") {
          Deferred.doneUnsafe(closeTargetSent, Effect.succeed(String(cmd.params?.targetId)))
        }
      })

      yield* Effect.gen(function*() {
        // 1. Interrupt BrowserContext.withNew while Target.createBrowserContext is in-flight
        const ctxFiber = yield* BrowserContext.withNew(Effect.void).pipe(Effect.forkChild)
        const heldCtx = yield* Deferred.await(createCtxSent)
        yield* interruptAndAssert(ctxFiber)

        // Browser replies after interruption -> context must still be disposed
        heldCtx.respond({ browserContextId: "ctx-leaked" })
        assert.strictEqual(yield* Deferred.await(disposeCtxSent), "ctx-leaked")

        // 2. Interrupt Page.withNew while Target.createTarget is in-flight
        yield* BrowserContext.withNew(
          Effect.gen(function*() {
            const pageFiber = yield* Page.withNew(Effect.void).pipe(Effect.forkChild)
            const heldTarget = yield* Deferred.await(createTargetSent)
            yield* interruptAndAssert(pageFiber)

            // Browser replies after interruption -> target must still be closed
            heldTarget.respond({ targetId: "target-leaked" })
            assert.strictEqual(yield* Deferred.await(closeTargetSent), "target-leaked")
          })
        )
      }).pipe(Effect.provide(mock.layer))
    }))

  it.effect("CDP: cleans up target and context immediately when Page.withIsolated is interrupted during page setup", () =>
    Effect.gen(function*() {
      const uaSent = yield* Deferred.make<HeldCdpReply>()

      const mock = yield* makeControllableCdpBrowser((cmd, { hold }) => {
        if (cmd.method === "Emulation.setUserAgentOverride") {
          Deferred.doneUnsafe(uaSent, Effect.succeed(hold()))
          return true
        }
      })

      yield* Effect.gen(function*() {
        const fiber = yield* Page.withIsolated(Effect.void, { userAgent: "SlowAgent/1.0" }).pipe(Effect.forkChild)
        yield* Deferred.await(uaSent)
        yield* interruptAndAssert(fiber)

        // Both target and context must be cleaned up immediately before the outer scope closes
        const cmdsBeforeScopeExit = yield* mock.sentCommands
        const closes = cmdsBeforeScopeExit.filter((c) => c.method === "Target.closeTarget")
        const disposes = cmdsBeforeScopeExit.filter((c) => c.method === "Target.disposeBrowserContext")
        assert.strictEqual(closes.length, 1)
        assert.strictEqual(disposes.length, 1)
      }).pipe(Effect.provide(mock.layer))

      // Outer scope close must not double-close target-1
      const allCmds = yield* mock.sentCommands
      assert.strictEqual(
        allCmds.filter((c) => c.method === "Target.closeTarget" && c.params?.targetId === "target-1").length,
        1
      )
    }))

  it.effect("BiDi: cleans up userContext and browsingContext when interrupted mid-flight during creation and setup", () =>
    Effect.gen(function*() {
      const createUcSent = yield* Deferred.make<HeldBidiReply>()
      const createTabSent = yield* Deferred.make<HeldBidiReply>()
      const setViewportSent = yield* Deferred.make<HeldBidiReply>()
      const removeUcSent = yield* Deferred.make<string>()
      const closeTabSent = yield* Deferred.make<string>()
      let holdCreateUc = true
      let holdCreateTab = true

      const mock = yield* makeControllableBidiBrowser((cmd, { hold }) => {
        if (cmd.method === "browser.createUserContext" && holdCreateUc) {
          holdCreateUc = false
          Deferred.doneUnsafe(createUcSent, Effect.succeed(hold()))
          return true
        }
        if (cmd.method === "browsingContext.create" && holdCreateTab) {
          holdCreateTab = false
          Deferred.doneUnsafe(createTabSent, Effect.succeed(hold()))
          return true
        }
        if (cmd.method === "browsingContext.setViewport") {
          Deferred.doneUnsafe(setViewportSent, Effect.succeed(hold()))
          return true
        }
        if (cmd.method === "browser.removeUserContext") {
          Deferred.doneUnsafe(removeUcSent, Effect.succeed(String(cmd.params.userContext)))
        }
        if (cmd.method === "browsingContext.close") {
          Deferred.doneUnsafe(closeTabSent, Effect.succeed(String(cmd.params.context)))
        }
      })

      yield* Effect.gen(function*() {
        // 1. Interrupt BrowserContext.withNew while browser.createUserContext is in-flight
        const ucFiber = yield* BrowserContext.withNew(Effect.void).pipe(Effect.forkChild)
        const heldUc = yield* Deferred.await(createUcSent)
        yield* interruptAndAssert(ucFiber)

        heldUc.respond({ userContext: "uc-leaked" })
        assert.strictEqual(yield* Deferred.await(removeUcSent), "uc-leaked")

        // 2. Interrupt Page.withNew while browsingContext.create is in-flight
        yield* BrowserContext.withNew(
          Effect.gen(function*() {
            const ctxId = yield* BrowserContext.id
            const tabFiber = yield* Page.withNew(Effect.void).pipe(Effect.forkChild)
            const heldTab = yield* Deferred.await(createTabSent)
            yield* interruptAndAssert(tabFiber)

            heldTab.respond({ context: "ctx-leaked", userContext: ctxId })
            assert.strictEqual(yield* Deferred.await(closeTabSent), "ctx-leaked")
          })
        )

        // 3. Interrupt Page.withIsolated during page setup (setViewport)
        const pageFiber = yield* Page.withIsolated(Effect.void, { viewport: { width: 800, height: 600 } }).pipe(
          Effect.forkChild
        )
        yield* Deferred.await(setViewportSent)
        yield* interruptAndAssert(pageFiber)

        const cmdsBeforeExit = yield* mock.sentCommands
        assert.isAtLeast(cmdsBeforeExit.filter((c) => c.method === "browsingContext.close").length, 2)
        assert.isAtLeast(cmdsBeforeExit.filter((c) => c.method === "browser.removeUserContext").length, 2)
      }).pipe(Effect.provide(mock.layer))
    }))

  it.effect("CDP: sends Page.stopLoading when main-frame goto, reload, goBack, or timed-out goto is interrupted, but not for child frames", () =>
    Effect.gen(function*() {
      const navSent = yield* Deferred.make<HeldCdpReply>()
      const reloadSent = yield* Deferred.make<HeldCdpReply>()
      const historySent = yield* Deferred.make<HeldCdpReply>()
      const childNavSent = yield* Deferred.make<HeldCdpReply>()

      const mock = yield* makeControllableCdpBrowser((cmd, { hold, reply }) => {
        if (cmd.method === "Page.getFrameTree") {
          reply(
            makeCdpFrameTree(
              { id: "frame-main", loaderId: "l-0" },
              [{ frame: { id: "frame-child", parentId: "frame-main", loaderId: "l-c0" } }]
            )
          )
          return true
        }
        if (cmd.method === "Page.navigate") {
          if (cmd.params?.frameId === "frame-child") {
            Deferred.doneUnsafe(childNavSent, Effect.succeed(hold()))
            return true
          }
          if (cmd.params?.url === "https://slow.test") {
            Deferred.doneUnsafe(navSent, Effect.succeed(hold()))
            return true
          }
          if (cmd.params?.url === "https://timeout.test") {
            // Return loaderId without firing lifecycle events so goto waits on lifecycleDone
            reply({ frameId: "frame-main", loaderId: "loader-timeout" })
            return true
          }
        }
        if (cmd.method === "Page.reload") {
          Deferred.doneUnsafe(reloadSent, Effect.succeed(hold()))
          return true
        }
        if (cmd.method === "Page.getNavigationHistory") {
          reply({
            currentIndex: 1,
            entries: [
              {
                id: 1,
                url: "https://prev.test",
                userTypedURL: "https://prev.test",
                title: "Prev",
                transitionType: "link"
              },
              {
                id: 2,
                url: "https://cur.test",
                userTypedURL: "https://cur.test",
                title: "Cur",
                transitionType: "link"
              }
            ]
          })
          return true
        }
        if (cmd.method === "Page.navigateToHistoryEntry") {
          Deferred.doneUnsafe(historySent, Effect.succeed(hold()))
          return true
        }
      })

      yield* Page.withIsolated(
        Effect.gen(function*() {
          const stopLoadingCount = () =>
            Effect.map(mock.sentCommands, (cmds) => cmds.filter((c) => c.method === "Page.stopLoading").length)

          // 1. Main-frame goto interrupted while Page.navigate is in-flight
          const gotoFiber = yield* Page.goto("https://slow.test").pipe(Effect.forkChild)
          yield* Deferred.await(navSent)
          yield* interruptAndAssert(gotoFiber)
          assert.strictEqual(yield* stopLoadingCount(), 1)

          // 2. Main-frame goto timed out while waiting for load lifecycle event
          const timeoutFiber = yield* Page.goto("https://timeout.test").pipe(
            Browser.withDefaultTimeout("50 millis"),
            expectBrowserReason("TimeoutError"),
            Effect.forkChild
          )
          yield* TestClock.adjust("100 millis")
          yield* Fiber.join(timeoutFiber)
          assert.strictEqual(yield* stopLoadingCount(), 2)

          // 3. reload interrupted mid-flight
          const reloadFiber = yield* Page.reload().pipe(Effect.forkChild)
          yield* Deferred.await(reloadSent)
          yield* interruptAndAssert(reloadFiber)
          assert.strictEqual(yield* stopLoadingCount(), 3)

          // 4. goBack interrupted mid-flight
          const backFiber = yield* Page.goBack().pipe(Effect.forkChild)
          yield* Deferred.await(historySent)
          yield* interruptAndAssert(backFiber)
          assert.strictEqual(yield* stopLoadingCount(), 4)

          // 5. Child-frame goto interrupted must NOT call page-wide Page.stopLoading
          const childFiber = yield* Frame.inChild(0)(Frame.goto("https://child.test")).pipe(Effect.forkChild)
          yield* Deferred.await(childNavSent)
          yield* interruptAndAssert(childFiber)
          assert.strictEqual(yield* stopLoadingCount(), 4)
        })
      ).pipe(Effect.provide(mock.layer))
    }))

  it.effect("CDP: interrupts locator polling and releases remote handles on mid-flight evaluate interruption", () =>
    Effect.gen(function*() {
      const pollEvalStarted = yield* Deferred.make<void>()
      const pollFilesStarted = yield* Deferred.make<void>()
      const pageEvalSent = yield* Deferred.make<HeldCdpReply>()
      const elEvalSent = yield* Deferred.make<HeldCdpReply>()

      const mock = yield* makeControllableCdpBrowser((cmd, { hold, reply }) => {
        if (cmd.method === "Runtime.callFunctionOn") {
          const decl = String(cmd.params?.functionDeclaration ?? "")
          const args = (cmd.params?.arguments as Array<{ value?: { selector?: string } }>) ?? []
          const selector = args[0]?.value?.selector
          if (selector === ".never-appears") {
            Deferred.doneUnsafe(pollEvalStarted, Effect.void)
            reply({ result: { type: "object", value: { count: 0 } } })
            return true
          }
          if (selector === ".never-appears-files") {
            Deferred.doneUnsafe(pollFilesStarted, Effect.void)
            reply({ result: { type: "object", value: { count: 0 } } })
            return true
          }
          if (selector === ".ready-el" && decl.includes("return { count:")) {
            reply({ result: { type: "object", value: { count: 1 } } })
            return true
          }
          if (selector === ".ready-el" && decl.includes("els.length === 1 ? els[0] : null")) {
            reply({ result: { type: "object", objectId: "el-handle-1" } })
            return true
          }
          if (cmd.params?.objectId === "el-handle-1") {
            Deferred.doneUnsafe(elEvalSent, Effect.succeed(hold()))
            return true
          }
          if (cmd.params?.objectId === "global-1" && decl.includes("hang-page-eval")) {
            Deferred.doneUnsafe(pageEvalSent, Effect.succeed(hold()))
            return true
          }
        }
      })

      yield* Page.withIsolated(
        Effect.gen(function*() {
          // 1. Locator.evaluate polling loop must be interruptible (not stuck in uninterruptible acquire)
          const pollEvalFiber = yield* Locator.css(".never-appears").pipe(
            Locator.evaluate((el) => el.tagName),
            Effect.forkChild
          )
          yield* Deferred.await(pollEvalStarted)
          yield* interruptAndAssert(pollEvalFiber)

          // 2. Locator.setInputFiles polling loop must also be interruptible
          const pollFilesFiber = yield* Locator.css(".never-appears-files").pipe(
            Locator.setInputFiles("/tmp/file.txt"),
            Effect.forkChild
          )
          yield* Deferred.await(pollFilesStarted)
          yield* interruptAndAssert(pollFilesFiber)

          // 3. Locator.evaluate interrupted while awaiting promise releases el-handle-1
          const elEvalFiber = yield* Locator.css(".ready-el").pipe(
            Locator.evaluate(() => new Promise<string>(() => {})),
            Effect.forkChild
          )
          yield* Deferred.await(elEvalSent)
          yield* interruptAndAssert(elEvalFiber)

          // 4. Page.evaluate interrupted while awaiting promise releases global-1
          const pageEvalFiber = yield* Page.evaluate(() => {
            void "hang-page-eval"
            return new Promise<string>(() => {})
          }).pipe(Effect.forkChild)
          yield* Deferred.await(pageEvalSent)
          yield* interruptAndAssert(pageEvalFiber)

          const cmds = yield* mock.sentCommands
          const releasedIds = cmds
            .filter((c) => c.method === "Runtime.releaseObject")
            .map((c) => c.params?.objectId)
          assert.include(releasedIds, "el-handle-1")
          assert.include(releasedIds, "global-1")
        })
      ).pipe(Effect.provide(mock.layer))
    }))

  it.effect("BiDi: interrupts locator polling and disowns remote element handles on mid-flight evaluate interruption", () =>
    Effect.gen(function*() {
      const pollStarted = yield* Deferred.make<void>()
      const elEvalSent = yield* Deferred.make<HeldBidiReply>()

      const mock = yield* makeControllableBidiBrowser((cmd, { hold, reply }) => {
        if (cmd.method === "script.callFunction") {
          const decl = String(cmd.params.functionDeclaration ?? "")
          const thisArg = cmd.params.this as { readonly handle?: string } | undefined
          if (thisArg?.handle === "bidi-el-1") {
            Deferred.doneUnsafe(elEvalSent, Effect.succeed(hold()))
            return true
          }
          if (decl.includes("return { count:")) {
            const args = (cmd.params.arguments as Array<{ value?: Array<[string, { value?: string }]> }>) ?? []
            const selectorEntry = args[0]?.value?.find(([k]) => k === "selector")
            const count = selectorEntry?.[1]?.value === ".ready-el" ? 1 : 0
            if (selectorEntry?.[1]?.value === ".missing") {
              Deferred.doneUnsafe(pollStarted, Effect.void)
            }
            reply({
              type: "success",
              realm: "r1",
              result: { type: "object", value: [["count", { type: "number", value: count }]] }
            })
            return true
          }
          if (decl.includes("els.length === 1 ? els[0] : null")) {
            reply({
              type: "success",
              realm: "r1",
              result: { type: "node", handle: "bidi-el-1", sharedId: "shared-1" }
            })
            return true
          }
        }
      })

      yield* Page.withIsolated(
        Effect.gen(function*() {
          const pollFiber = yield* Locator.css(".missing").pipe(
            Locator.evaluate((el) => el.tagName),
            Effect.forkChild
          )
          yield* Deferred.await(pollStarted)
          yield* interruptAndAssert(pollFiber)

          const evalFiber = yield* Locator.css(".ready-el").pipe(
            Locator.evaluate(() => new Promise<string>(() => {})),
            Effect.forkChild
          )
          yield* Deferred.await(elEvalSent)
          yield* interruptAndAssert(evalFiber)

          const cmds = yield* mock.sentCommands
          const disown = cmds.find((c) => c.method === "script.disown")
          assert.isDefined(disown)
          assert.deepStrictEqual(disown?.params.handles, ["bidi-el-1"])
        })
      ).pipe(Effect.provide(mock.layer))
    }))

  it.effect("CDP: releases pressed keys, mouse buttons, and screenshot background override when interrupted mid-flight", () =>
    Effect.gen(function*() {
      const keyDownSent = yield* Deferred.make<void>()
      const mouseDownSent = yield* Deferred.make<void>()
      const clickDownSent = yield* Deferred.make<void>()
      const screenshotSent = yield* Deferred.make<HeldCdpReply>()
      let mouseDownCount = 0

      const mock = yield* makeControllableCdpBrowser((cmd, { hold, reply }) => {
        if (cmd.method === "Input.dispatchKeyEvent" && cmd.params?.type === "keyDown") {
          Deferred.doneUnsafe(keyDownSent, Effect.void)
        }
        if (cmd.method === "Input.dispatchMouseEvent" && cmd.params?.type === "mousePressed") {
          mouseDownCount++
          if (mouseDownCount === 1) Deferred.doneUnsafe(mouseDownSent, Effect.void)
          if (mouseDownCount === 2) Deferred.doneUnsafe(clickDownSent, Effect.void)
        }
        if (cmd.method === "Runtime.callFunctionOn") {
          reply({ result: { type: "object", value: { status: "ok", point: { x: 25, y: 35 } } } })
          return true
        }
        if (cmd.method === "Page.captureScreenshot" && !Deferred.isDoneUnsafe(screenshotSent)) {
          Deferred.doneUnsafe(screenshotSent, Effect.succeed(hold()))
          return true
        }
      })

      yield* Page.withIsolated(
        Effect.gen(function*() {
          // 1. Keyboard.press interrupted during delay must release keyUp
          const keyFiber = yield* Keyboard.press("a", { delay: "500 millis" }).pipe(Effect.forkChild)
          yield* Deferred.await(keyDownSent)
          yield* interruptAndAssert(keyFiber)

          // 2. Mouse.click interrupted during delay must release mouseReleased
          const mouseFiber = yield* Mouse.click(10, 20, { delay: "500 millis" }).pipe(Effect.forkChild)
          yield* Deferred.await(mouseDownSent)
          yield* interruptAndAssert(mouseFiber)

          // 3. Locator.click interrupted during delay must release mouseReleased
          const clickFiber = yield* Locator.css("button").pipe(
            Locator.click({ delay: "500 millis" }),
            Effect.forkChild
          )
          yield* Deferred.await(clickDownSent)
          yield* interruptAndAssert(clickFiber)

          // 4. Page.screenshot({ omitBackground: true }) interrupted mid-capture resets override and releases permit
          const shotFiber = yield* Page.screenshot({ omitBackground: true }).pipe(Effect.forkChild)
          yield* Deferred.await(screenshotSent)
          yield* interruptAndAssert(shotFiber)

          // Subsequent screenshot succeeds immediately (proves semaphore permit was released)
          const png = yield* Page.screenshot()
          assert.isAbove(png.byteLength, 0)

          const cmds = yield* mock.sentCommands
          assert.strictEqual(
            cmds.filter((c) => c.method === "Input.dispatchKeyEvent" && c.params?.type === "keyUp").length,
            1
          )
          assert.strictEqual(
            cmds.filter((c) => c.method === "Input.dispatchMouseEvent" && c.params?.type === "mouseReleased").length,
            2
          )
          const bgOverrides = cmds.filter((c) => c.method === "Emulation.setDefaultBackgroundColorOverride")
          assert.strictEqual(bgOverrides.length, 2)
          assert.deepStrictEqual(bgOverrides[1].params, {})
        })
      ).pipe(Effect.provide(mock.layer))
    }))

  it.effect("CDP: releases Keyboard.withHeld, Keyboard.shortcut modifiers, and Mouse.withButtonDown on interrupt", () =>
    Effect.gen(function*() {
      const shiftDownSent = yield* Deferred.make<void>()
      const rightMouseDownSent = yield* Deferred.make<void>()
      const shortcutPressHeld = yield* Deferred.make<HeldCdpReply>()

      const mock = yield* makeControllableCdpBrowser((cmd, { hold }) => {
        if (
          cmd.method === "Input.dispatchKeyEvent" &&
          (cmd.params?.type === "rawKeyDown" || cmd.params?.type === "keyDown") &&
          cmd.params?.key === "Shift"
        ) {
          Deferred.doneUnsafe(shiftDownSent, Effect.void)
        }
        if (
          cmd.method === "Input.dispatchKeyEvent" &&
          cmd.params?.type === "keyDown" &&
          cmd.params?.key === "A" &&
          !Deferred.isDoneUnsafe(shortcutPressHeld)
        ) {
          Deferred.doneUnsafe(shortcutPressHeld, Effect.succeed(hold()))
          return true
        }
        if (
          cmd.method === "Input.dispatchMouseEvent" &&
          cmd.params?.type === "mousePressed" &&
          cmd.params?.button === "right"
        ) {
          Deferred.doneUnsafe(rightMouseDownSent, Effect.void)
        }
      })

      yield* Page.withIsolated(
        Effect.gen(function*() {
          // 1. Keyboard.withHeld interrupted while inner effect is running releases Shift
          const heldKeyFiber = yield* Effect.never.pipe(
            Keyboard.withHeld("Shift"),
            Effect.forkChild
          )
          yield* Deferred.await(shiftDownSent)
          yield* interruptAndAssert(heldKeyFiber)

          // 2. Mouse.withButtonDown interrupted while inner effect is running releases right button
          const heldMouseFiber = yield* Effect.never.pipe(
            Mouse.withButtonDown({ button: "right" }),
            Effect.forkChild
          )
          yield* Deferred.await(rightMouseDownSent)
          yield* interruptAndAssert(heldMouseFiber)

          // 3. Keyboard.shortcut interrupted during final key releases modifiers in LIFO order
          const shortcutFiber = yield* Keyboard.shortcut("Control", "Shift", "a").pipe(Effect.forkChild)
          const heldPress = yield* Deferred.await(shortcutPressHeld)
          const interruptFiber = yield* Fiber.interrupt(shortcutFiber).pipe(Effect.forkChild)
          heldPress.respond({})
          yield* Fiber.join(interruptFiber)

          const cmds = yield* mock.sentCommands
          const keyUps = cmds
            .filter((c) => c.method === "Input.dispatchKeyEvent" && c.params?.type === "keyUp")
            .map((c) => c.params?.key)
          assert.deepStrictEqual(keyUps, ["Shift", "A", "Shift", "Control"])
          assert.strictEqual(
            cmds.filter(
              (c) =>
                c.method === "Input.dispatchMouseEvent" && c.params?.type === "mouseReleased" &&
                c.params?.button === "right"
            ).length,
            1
          )
        })
      ).pipe(Effect.provide(mock.layer))
    }))

  it.effect("CDP: Page.withPopup cleans up late-arriving popup on trigger interrupt and closes popup on handler interrupt", () =>
    Effect.gen(function*() {
      const popupClosed = yield* Deferred.make<string>()
      const handlerStarted = yield* Deferred.make<void>()
      const secondPopupClosed = yield* Deferred.make<string>()

      const mock = yield* makeControllableCdpBrowser((cmd) => {
        if (cmd.method === "Target.closeTarget" && cmd.params?.targetId === "popup-late") {
          Deferred.doneUnsafe(popupClosed, Effect.succeed("popup-late"))
        }
        if (cmd.method === "Target.closeTarget" && cmd.params?.targetId === "popup-handler") {
          Deferred.doneUnsafe(secondPopupClosed, Effect.succeed("popup-handler"))
        }
      })

      yield* Page.withIsolated(
        Effect.gen(function*() {
          const triggerReady = yield* Deferred.make<void>()

          // 1. Interrupt Page.withPopup while trigger is suspended after a popup target has arrived
          const lateFiber = yield* Page.withPopup(
            Deferred.succeed(triggerReady, undefined).pipe(Effect.andThen(Effect.never)),
            Page.url
          ).pipe(Effect.forkChild)

          yield* Deferred.await(triggerReady)
          // Subscribe a peer observer so we know deterministically when popups.publish has enqueued popup-late
          yield* Effect.scoped(
            Effect.gen(function*() {
              const observer = yield* Page.subscribe("popup")
              mock.pushEvent("Target.targetCreated", {
                targetInfo: {
                  targetId: "popup-late",
                  type: "page",
                  title: "Late Popup",
                  url: "https://popup.test/late",
                  attached: false,
                  openerId: "target-1",
                  browserContextId: "ctx-1",
                  canAccessOpener: true
                }
              })
              const observed = yield* Stream.runHead(observer)
              assert.isTrue(Option.isSome(observed))
            })
          )
          yield* interruptAndAssert(lateFiber)

          // The popup acquired during the interrupted trigger must be closed without leaking an open target
          assert.strictEqual(yield* Deferred.await(popupClosed), "popup-late")

          // 2. Interrupt Page.withPopup while handler is running -> popup must close immediately
          const handlerFiber = yield* Page.withPopup(
            Effect.sync(() => {
              mock.pushEvent("Target.targetCreated", {
                targetInfo: {
                  targetId: "popup-handler",
                  type: "page",
                  title: "Handler Popup",
                  url: "https://popup.test/handler",
                  attached: false,
                  openerId: "target-1",
                  browserContextId: "ctx-1",
                  canAccessOpener: true
                }
              })
            }),
            Deferred.succeed(handlerStarted, undefined).pipe(Effect.andThen(Effect.never))
          ).pipe(Effect.forkChild)

          yield* Deferred.await(handlerStarted)
          yield* interruptAndAssert(handlerFiber)
          assert.strictEqual(yield* Deferred.await(secondPopupClosed), "popup-handler")
        })
      ).pipe(Effect.provide(mock.layer))
    }))

  it.effect("CDP: Page.expectEvent cancels cleanly on trigger failure and on fiber interruption", () =>
    Effect.gen(function*() {
      const mock = yield* makeControllableCdpBrowser()

      yield* Page.withIsolated(
        Effect.gen(function*() {
          const pageId = yield* Page.id
          const sessionId = mock.sessionForTarget(pageId)

          // 1. Trigger failure cancels the eager event subscription immediately and propagates the trigger error
          const err = yield* Effect.fail("trigger-failed").pipe(
            Page.expectEvent("console"),
            Effect.flip
          )
          assert.strictEqual(err, "trigger-failed")

          // 2. Interrupting Page.expectEvent while awaiting a matching event exits cleanly without hanging
          const triggerRan = yield* Deferred.make<void>()
          const predicateObserved = yield* Deferred.make<void>()
          const waitFiber = yield* Deferred.succeed(triggerRan, undefined).pipe(
            Page.expectEvent("console", (msg) => {
              Deferred.doneUnsafe(predicateObserved, Effect.void)
              return msg.text.includes("never")
            }),
            Effect.forkChild
          )
          yield* Deferred.await(triggerRan)
          mock.pushEvent(
            "Runtime.consoleAPICalled",
            { type: "log", args: [{ type: "string", value: "non-matching" }], executionContextId: 1, timestamp: 1 },
            sessionId
          )
          yield* Deferred.await(predicateObserved)
          yield* interruptAndAssert(waitFiber)
        })
      ).pipe(Effect.provide(mock.layer))
    }))

  it.effect("BiDi: stops delayed typing and releases keys, pointer buttons, and modifiers when interrupted mid-flight", () =>
    Effect.gen(function*() {
      const typeKeyDownSent = yield* Deferred.make<void>()
      const clickDownSent = yield* Deferred.make<void>()

      const mock = yield* makeControllableBidiBrowser((cmd, { reply }) => {
        if (cmd.method === "script.callFunction") {
          reply({
            type: "success",
            realm: "r1",
            result: {
              type: "object",
              value: [
                ["status", { type: "string", value: "ok" }],
                [
                  "point",
                  {
                    type: "object",
                    value: [["x", { type: "number", value: 15 }], ["y", { type: "number", value: 25 }]]
                  }
                ]
              ]
            }
          })
          return true
        }
        if (cmd.method === "input.performActions") {
          const actions = (cmd.params.actions as Array<{
            readonly type: string
            readonly actions: Array<{ readonly type: string; readonly value?: string }>
          }>) ?? []
          for (const source of actions) {
            for (const step of source.actions) {
              if (step.type === "keyDown" && step.value === "a") {
                Deferred.doneUnsafe(typeKeyDownSent, Effect.void)
              }
              if (step.type === "pointerDown") {
                Deferred.doneUnsafe(clickDownSent, Effect.void)
              }
            }
          }
        }
      })

      yield* Page.withIsolated(
        Effect.gen(function*() {
          // 1. Keyboard.type with delay interrupted on first char releases "a" and never types "b".."z"
          const typeFiber = yield* Keyboard.type("abcdef", { delay: "500 millis" }).pipe(Effect.forkChild)
          yield* Deferred.await(typeKeyDownSent)
          yield* interruptAndAssert(typeFiber)

          // 2. Locator.click with delay & modifier interrupted mid-delay releases both pointerUp and Shift keyUp
          const clickFiber = yield* Locator.css("button").pipe(
            Locator.click({
              delay: "500 millis",
              modifiers: ["Shift"]
            }),
            Effect.forkChild
          )
          yield* Deferred.await(clickDownSent)
          yield* interruptAndAssert(clickFiber)

          const cmds = yield* mock.sentCommands
          const inputSteps = cmds
            .filter((c) => c.method === "input.performActions")
            .flatMap((c) =>
              ((c.params.actions as Array<{
                readonly actions: Array<{ readonly type: string; readonly value?: string }>
              }>) ?? [])
                .flatMap((s) => s.actions)
            )

          // "a" was pressed and released; "b" was never typed
          assert.isDefined(inputSteps.find((s) => s.type === "keyUp" && s.value === "a"))
          assert.isUndefined(inputSteps.find((s) => s.type === "keyDown" && s.value === "b"))

          // Pointer button and Shift modifier (\uE008) were both released
          assert.isDefined(inputSteps.find((s) => s.type === "pointerUp"))
          assert.isDefined(inputSteps.find((s) => s.type === "keyUp" && s.value === "\uE008"))
        })
      ).pipe(Effect.provide(mock.layer))
    }))
})
