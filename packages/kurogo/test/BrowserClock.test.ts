import { assert, describe, it } from "@effect/vitest"
import { type Cause, DateTime, Deferred, Duration, Effect, Exit, Fiber, Layer, Queue, Scope, Stream } from "effect"
import { BrowserClock, BrowserContext, BrowserPool, Chromium, Page } from "kurogo"
import { CdpClient, type CdpError, CdpTransport } from "kurogo/cdp"
import { Play } from "kurogo/testing"
import * as vm from "node:vm"
import {
  expectBrowserReason,
  makeCdpFrameTree,
  makeControllableCdpBrowser,
  makeMockBidiBrowser,
  makeMockBrowser
} from "./fixtures.ts"

interface ClockTestGlobals {
  __log?: Array<string>
  __afterErr?: boolean
  __order?: Array<string>
  __ready?: boolean
  __realSetTimeout?: typeof setTimeout
  __preFired?: boolean
  __fakeFired?: boolean
  __ticks?: number
  __timeoutFired?: number
  __sysTimer?: boolean
  __fixedAdjFired?: boolean
  __pauseAtFired?: boolean
  __resumedFired?: boolean
  __resumedPromise?: Promise<boolean>
  __initSeenTime?: number
  __expired?: boolean
  __fixedSetTimeFired?: boolean
  __preExistingSeen?: number
  __ctxInitNow?: number
}

interface VmPageState {
  context: vm.Context
  nativeTimeouts: Map<number, ReturnType<typeof setTimeout>>
  readonly initScripts: Array<{ readonly id: string; readonly source: string }>
  readonly reportedErrors: Array<unknown>
  readonly events: Array<string>
  reloadOnNextInitScript: boolean
}

/**
 * Creates a mock CDP browser whose `Runtime.callFunctionOn`, `Page.navigate`,
 * `Page.reload`, `Page.setDocumentContent`, and init-script commands execute
 * serialized JavaScript in real isolated `node:vm` realms.
 */
const makeVmMockBrowser = Effect.fnUntraced(function*() {
  const pages = new Map<string, VmPageState>()
  const sessionToTarget = new Map<string, string>()
  let nextScriptId = 1

  const createRealm = (
    reportedErrors: Array<unknown>
  ): {
    readonly context: vm.Context
    readonly nativeTimeouts: Map<number, ReturnType<typeof setTimeout>>
  } => {
    const startPerf = performance.now()
    const perfObj = {
      now: () => performance.now() - startPerf,
      timeOrigin: Date.now()
    }
    const nativeTimeouts = new Map<number, ReturnType<typeof setTimeout>>()
    let nextNativeTimer = 1
    const rafTimers = new Map<number, ReturnType<typeof setTimeout>>()
    let nextRaf = 1
    const sandbox: Record<string, unknown> = {
      console,
      performance: perfObj,
      setTimeout: (cb: (...a: Array<unknown>) => void, delay?: number, ...args: Array<unknown>) => {
        const id = nextNativeTimer++
        const h = globalThis.setTimeout(() => {
          nativeTimeouts.delete(id)
          cb(...args)
        }, delay)
        nativeTimeouts.set(id, h)
        return id
      },
      clearTimeout: (id?: number) => {
        if (id === undefined) return
        const h = nativeTimeouts.get(id)
        if (h !== undefined) {
          globalThis.clearTimeout(h)
          nativeTimeouts.delete(id)
        }
      },
      setInterval: (cb: (...a: Array<unknown>) => void, delay?: number, ...args: Array<unknown>) => {
        const id = nextNativeTimer++
        const h = globalThis.setInterval(() => cb(...args), delay)
        nativeTimeouts.set(id, h)
        return id
      },
      clearInterval: (id?: number) => {
        if (id === undefined) return
        const h = nativeTimeouts.get(id)
        if (h !== undefined) {
          globalThis.clearInterval(h)
          nativeTimeouts.delete(id)
        }
      },
      queueMicrotask: globalThis.queueMicrotask.bind(globalThis),
      MessageChannel: globalThis.MessageChannel,
      requestAnimationFrame: (cb: (ts: number) => void) => {
        const id = nextRaf++
        const h = setTimeout(() => {
          rafTimers.delete(id)
          cb(perfObj.now())
        }, 16)
        rafTimers.set(id, h)
        return id
      },
      cancelAnimationFrame: (id: number) => {
        const h = rafTimers.get(id)
        if (h !== undefined) {
          clearTimeout(h)
          rafTimers.delete(id)
        }
      },
      reportError: (err: unknown) => {
        reportedErrors.push(err)
      }
    }
    const ctx = vm.createContext(sandbox)
    sandbox.window = ctx
    sandbox.self = ctx
    return { context: ctx, nativeTimeouts }
  }

  const getPageState = (sessionId?: string): VmPageState => {
    const key = (sessionId !== undefined ? sessionToTarget.get(sessionId) : undefined) ?? sessionId ?? "default"
    let state = pages.get(key)
    if (state === undefined) {
      const reportedErrors: Array<unknown> = []
      const realm = createRealm(reportedErrors)
      state = {
        context: realm.context,
        nativeTimeouts: realm.nativeTimeouts,
        initScripts: [],
        reportedErrors,
        events: [],
        reloadOnNextInitScript: false
      }
      pages.set(key, state)
    }
    return state
  }

  const reloadRealm = (state: VmPageState): void => {
    const realm = createRealm(state.reportedErrors)
    state.context = realm.context
    state.nativeTimeouts = realm.nativeTimeouts
    for (const script of state.initScripts) {
      vm.runInContext(script.source, state.context)
    }
  }

  const incoming = yield* Queue.unbounded<string, Cause.Done | CdpError.CdpError>()
  const sent: Array<
    {
      readonly id: number
      readonly method: string
      readonly params?: Record<string, unknown> | undefined
      readonly sessionId?: string | undefined
    }
  > = []
  let nextContext = 1
  let nextTarget = 1
  let nextSession = 1

  const pushRaw = (msg: unknown) => {
    Queue.offerUnsafe(incoming, JSON.stringify(msg))
  }

  const pushEvent = (method: string, params: Record<string, unknown>, sessionId?: string) => {
    pushRaw(sessionId === undefined ? { method, params } : { method, params, sessionId })
  }

  const transport = CdpTransport.make({
    send: (frame: string) =>
      Effect.promise(async () => {
        const cmd = JSON.parse(frame) as {
          readonly id: number
          readonly method: string
          readonly params?: Record<string, unknown> | undefined
          readonly sessionId?: string | undefined
        }
        sent.push(cmd)

        try {
          let result: Record<string, unknown> = {}
          switch (cmd.method) {
            case "Browser.getVersion":
              result = {
                protocolVersion: "1.3",
                product: "Chrome/132.0.0.0",
                revision: "@123456",
                userAgent: "Mozilla/5.0 VmMockChrome",
                jsVersion: "13.2.0"
              }
              break
            case "Target.createBrowserContext":
              result = { browserContextId: `ctx-${nextContext++}` }
              break
            case "Target.createTarget":
              result = { targetId: `target-${nextTarget++}` }
              break
            case "Target.attachToTarget": {
              const targetId = String(cmd.params?.targetId ?? "target-0")
              const sessionId = `session-${nextSession++}`
              sessionToTarget.set(sessionId, targetId)
              getPageState(sessionId)
              result = { sessionId }
              break
            }
            case "Target.closeTarget":
              result = { success: true }
              break
            case "Page.getFrameTree": {
              const frameId = (cmd.sessionId !== undefined ? sessionToTarget.get(cmd.sessionId) : undefined) ??
                "target-1"
              result = makeCdpFrameTree({ id: frameId, loaderId: "loader-init" })
              break
            }
            case "Page.addScriptToEvaluateOnNewDocument": {
              const state = getPageState(cmd.sessionId)
              const id = `script-${nextScriptId++}`
              const source = String(cmd.params?.source ?? "")
              state.initScripts.push({ id, source })
              state.events.push(`addInitScript:${id}`)
              if (state.reloadOnNextInitScript) {
                state.reloadOnNextInitScript = false
                reloadRealm(state)
              }
              result = { identifier: id }
              break
            }
            case "Page.removeScriptToEvaluateOnNewDocument": {
              const state = getPageState(cmd.sessionId)
              const id = String(cmd.params?.identifier ?? "")
              const idx = state.initScripts.findIndex((s) => s.id === id)
              if (idx !== -1) state.initScripts.splice(idx, 1)
              state.events.push(`removeInitScript:${id}`)
              result = {}
              break
            }
            case "Page.navigate": {
              const state = getPageState(cmd.sessionId)
              const frameId = String(cmd.params?.frameId ?? sessionToTarget.get(cmd.sessionId ?? "") ?? "target-1")
              const url = String(cmd.params?.url ?? "about:blank")
              const loaderId = `loader-${cmd.id}`
              state.events.push(`navigate:${url}`)
              reloadRealm(state)
              queueMicrotask(() => {
                pushEvent("Page.frameNavigated", { frame: { id: frameId, url, name: "", loaderId } }, cmd.sessionId)
                pushEvent(
                  "Page.lifecycleEvent",
                  { frameId, loaderId, name: "DOMContentLoaded", timestamp: 1 },
                  cmd.sessionId
                )
                pushEvent("Page.lifecycleEvent", { frameId, loaderId, name: "load", timestamp: 2 }, cmd.sessionId)
              })
              result = { frameId, loaderId }
              break
            }
            case "Page.reload": {
              const state = getPageState(cmd.sessionId)
              const frameId = sessionToTarget.get(cmd.sessionId ?? "") ?? "target-1"
              const loaderId = `loader-reload-${cmd.id}`
              state.events.push("reload")
              reloadRealm(state)
              queueMicrotask(() => {
                pushEvent(
                  "Page.lifecycleEvent",
                  { frameId, loaderId, name: "DOMContentLoaded", timestamp: 1 },
                  cmd.sessionId
                )
                pushEvent("Page.lifecycleEvent", { frameId, loaderId, name: "load", timestamp: 2 }, cmd.sessionId)
              })
              result = {}
              break
            }
            case "Page.setDocumentContent": {
              const state = getPageState(cmd.sessionId)
              const frameId = String(cmd.params?.frameId ?? sessionToTarget.get(cmd.sessionId ?? "") ?? "target-1")
              state.events.push("setContent")
              reloadRealm(state)
              queueMicrotask(() => {
                pushEvent(
                  "Page.lifecycleEvent",
                  { frameId, loaderId: "content", name: "DOMContentLoaded", timestamp: 1 },
                  cmd.sessionId
                )
                pushEvent(
                  "Page.lifecycleEvent",
                  { frameId, loaderId: "content", name: "load", timestamp: 2 },
                  cmd.sessionId
                )
              })
              result = {}
              break
            }
            case "Runtime.evaluate": {
              if (cmd.params?.expression === "globalThis") {
                result = { result: { type: "object", objectId: "global-1" } }
              } else {
                const state = getPageState(cmd.sessionId)
                const val = await vm.runInContext(String(cmd.params?.expression ?? "undefined"), state.context)
                result = { result: { type: typeof val, value: val } }
              }
              break
            }
            case "Runtime.callFunctionOn": {
              const state = getPageState(cmd.sessionId)
              const decl = String(cmd.params?.functionDeclaration ?? "function() {}")
              const rawArgs = (cmd.params?.arguments as ReadonlyArray<{ readonly value?: unknown }> | undefined) ?? []
              const args = rawArgs.map((a) => a.value)
              const fn = vm.runInContext(`(${decl})`, state.context) as (...a: Array<unknown>) => unknown
              const out = await fn(...args)
              if (out === undefined) {
                result = { result: { type: "undefined" } }
              } else if (out === null) {
                result = { result: { type: "object", subtype: "null", value: null } }
              } else {
                result = { result: { type: typeof out, value: out } }
              }
              break
            }
            case "Storage.getCookies":
              result = { cookies: [] }
              break
            default:
              result = {}
              break
          }
          pushRaw({ id: cmd.id, result, sessionId: cmd.sessionId })
        } catch (err) {
          pushRaw({
            id: cmd.id,
            result: {
              result: { type: "object", subtype: "error" },
              exceptionDetails: {
                text: err instanceof Error ? err.message : String(err),
                exception: { description: err instanceof Error ? err.message : String(err) }
              }
            },
            sessionId: cmd.sessionId
          })
        }
      }),
    messages: Stream.fromQueue(incoming)
  })

  const cdpLayer = CdpClient.layer().pipe(Layer.provide(Layer.succeed(CdpTransport.CdpTransport, transport)))
  const layer = Chromium.layerFromCdp().pipe(Layer.provide(cdpLayer))

  return {
    layer,
    sent,
    getPageState: (pageId: string) => pages.get(pageId),
    hasPendingNativeTimer: (pageId: string, id: number) => pages.get(pageId)?.nativeTimeouts.has(id) ?? false,
    reloadOnNextInitScript: (pageId: string) => {
      const state = pages.get(pageId)
      if (state !== undefined) state.reloadOnNextInitScript = true
    }
  }
})

describe("kurogo BrowserClock & Play clock integration", () => {
  it.effect("controls Date, performance.now, setTimeout, setInterval, requestAnimationFrame, and microtasks in isolated JS realm", () =>
    Effect.gen(function*() {
      const vmMock = yield* makeVmMockBrowser()
      const t0 = Date.parse("2026-01-15T12:00:00.000Z")

      yield* Effect.gen(function*() {
        const pageId = yield* Page.id
        assert.isFalse(yield* BrowserClock.isInstalled)

        // Capture real native setTimeout before installing Clock so we can test waitForFunction under paused Clock
        yield* Page.evaluate(() => {
          ;(globalThis as ClockTestGlobals).__realSetTimeout = setTimeout
        })

        yield* BrowserClock.withClock(
          Effect.gen(function*() {
            assert.isTrue(yield* BrowserClock.isInstalled)

            // Date, Date(), new Date(...), instanceof Date, subclassing, performance.now & timeOrigin
            const initial = yield* Page.evaluate(() => {
              class CustomDate extends Date {}
              const d0 = new Date()
              const d1 = new Date(1_700_000_000_000)
              const dSub = new CustomDate()
              const dUndef = new Date(undefined as unknown as number)
              const dFromCtor = new (d0.constructor as DateConstructor)()
              return {
                now: Date.now(),
                iso: d0.toISOString(),
                instanceOk: d0 instanceof Date,
                ctorMatches: d0.constructor === Date,
                ctorNow: dFromCtor.getTime(),
                undefIsNaN: Number.isNaN(dUndef.getTime()),
                dateKeys: Object.keys(Date),
                subInstanceOk: dSub instanceof CustomDate && dSub instanceof Date,
                callString: typeof Date(),
                fixedCtor: d1.getTime(),
                utc: Date.UTC(2026, 0, 15, 12, 0, 0),
                parse: Date.parse("2026-01-15T12:00:00.000Z"),
                perfNow: performance.now(),
                timeOrigin: performance.timeOrigin
              }
            })

            assert.strictEqual(initial.now, t0)
            assert.strictEqual(initial.iso, "2026-01-15T12:00:00.000Z")
            assert.isTrue(initial.instanceOk)
            assert.isTrue(initial.ctorMatches)
            assert.strictEqual(initial.ctorNow, t0)
            assert.isTrue(initial.undefIsNaN)
            assert.deepStrictEqual(initial.dateKeys, [])
            assert.isTrue(initial.subInstanceOk)
            assert.strictEqual(initial.callString, "string")
            assert.strictEqual(initial.fixedCtor, 1_700_000_000_000)
            assert.strictEqual(initial.utc, t0)
            assert.strictEqual(initial.parse, t0)
            assert.strictEqual(initial.perfNow, 0)
            assert.strictEqual(initial.timeOrigin, t0)

            // Schedule timeouts, intervals, rAF, cancelled timers, and async microtask chains
            yield* Page.evaluate(() => {
              const log: Array<string> = []
              ;(globalThis as ClockTestGlobals).__log = log

              // Two timers at exact same timestamp preserve registration order
              setTimeout((tag: string) => log.push(`${tag}@${performance.now()}`), 100, "first-100")
              setTimeout((tag: string) => log.push(`${tag}@${performance.now()}`), 100, "second-100")

              // Cancelled timer never runs
              const cancelled = setTimeout(() => log.push("cancelled"), 50)
              clearTimeout(cancelled)

              // Chained async microtask inside a timer schedules a follow-up timer
              setTimeout(() => {
                log.push(`t50@${performance.now()}`)
                Promise.resolve()
                  .then(() => Promise.resolve())
                  .then(() => {
                    log.push(`microtask@${performance.now()}`)
                    setTimeout(() => log.push(`nested-75@${performance.now()}`), 25)
                  })
              }, 50)

              // Interval that cancels itself after 3 ticks
              let ticks = 0
              const iv = setInterval(() => {
                ticks += 1
                log.push(`iv${ticks}@${performance.now()}`)
                if (ticks >= 3) clearInterval(iv)
              }, 40)

              // requestAnimationFrame + cancelled rAF
              requestAnimationFrame((ts) => log.push(`raf@${ts}`))
              const rafCancelled = requestAnimationFrame(() => log.push("raf-cancelled"))
              cancelAnimationFrame(rafCancelled)
            })

            const stBefore = yield* BrowserClock.state
            assert.strictEqual(stBefore.mode, "paused")
            assert.strictEqual(stBefore.currentTimeMillis, t0)
            assert.strictEqual(stBefore.pendingTimerCount, 5)

            // Advance 125ms: all timers fire in strict chronological order!
            yield* BrowserClock.adjust("125 millis")

            const logAfter = yield* Page.evaluate(() => (globalThis as ClockTestGlobals).__log)
            assert.deepStrictEqual(logAfter, [
              "raf@16",
              "iv1@40",
              "t50@50",
              "microtask@50",
              "nested-75@75",
              "iv2@80",
              "first-100@100",
              "second-100@100",
              "iv3@120"
            ])

            const nowAfter = yield* BrowserClock.currentTimeMillis
            assert.strictEqual(nowAfter, t0 + 125)
            const perfAfter = yield* Page.evaluate(() => performance.now())
            assert.strictEqual(perfAfter, 125)

            // Callback errors are reported via reportError without aborting subsequent timers
            yield* Page.evaluate(() => {
              ;(globalThis as ClockTestGlobals).__afterErr = false
              setTimeout(() => {
                throw new Error("timer-boom")
              }, 10)
              setTimeout(() => {
                ;(globalThis as ClockTestGlobals).__afterErr = true
              }, 20)
            })
            yield* BrowserClock.adjust("25 millis")
            assert.isTrue(yield* Page.evaluate(() => (globalThis as ClockTestGlobals).__afterErr === true))
            const pageState = vmMock.getPageState(pageId)
            assert.strictEqual(pageState?.reportedErrors.length, 1)
            assert.include(String(pageState?.reportedErrors[0]), "timer-boom")

            // FIFO tie-breaking between setTimeout and requestAnimationFrame at identical dueAt (16ms)
            // plus adjust(0) flushing 0ms timeouts
            yield* Page.evaluate(() => {
              const order: Array<string> = []
              ;(globalThis as ClockTestGlobals).__order = order
              setTimeout(() => order.push("zero"), 0)
              setTimeout(() => order.push("t16-a"), 16)
              setTimeout(() => order.push("t16-b"), 16)
              requestAnimationFrame(() => order.push("raf16"))
              setTimeout(() => order.push("t16-c"), 16)
            })
            yield* BrowserClock.adjust("0 millis")
            assert.deepStrictEqual(yield* Page.evaluate(() => (globalThis as ClockTestGlobals).__order), ["zero"])
            yield* BrowserClock.adjust("16 millis")
            assert.deepStrictEqual(yield* Page.evaluate(() => (globalThis as ClockTestGlobals).__order), [
              "zero",
              "t16-a",
              "t16-b",
              "raf16",
              "t16-c"
            ])

            // Page.waitForFunction resolves promptly using native timers even while browser clock is paused
            yield* Page.evaluate(() => {
              const g = globalThis as ClockTestGlobals
              g.__ready = false
              g.__realSetTimeout!(() => {
                g.__ready = true
              }, 5)
            })
            const waitRes = yield* Page.waitForFunction(() => (globalThis as ClockTestGlobals).__ready === true)
            assert.isTrue(waitRes)
          }),
          { time: DateTime.makeUnsafe(t0) }
        )

        // After BrowserClock.withClock exits, clock is uninstalled and native Date/timers/constructor are restored
        assert.isFalse(yield* BrowserClock.isInstalled)
        const restoredNow = yield* Page.evaluate(() => ({
          now: Date.now(),
          ctorRestored: (new Date()).constructor === Date
        }))
        assert.isTrue(restoredNow.ctorRestored)
        assert.isTrue(Math.abs(restoredNow.now - Date.now()) < 10_000)

        // Pre-install native timer IDs do not collide with fake IDs and can still be cleared after install
        const preId = yield* Page.evaluate(() => {
          const g = globalThis as ClockTestGlobals
          g.__preFired = false
          return Number(
            setTimeout(() => {
              g.__preFired = true
            }, 60_000)
          )
        })
        assert.isTrue(vmMock.hasPendingNativeTimer(pageId, preId))
        yield* BrowserClock.withClock(
          Effect.gen(function*() {
            yield* Page.evaluate((id: number) => {
              const g = globalThis as ClockTestGlobals
              g.__fakeFired = false
              setTimeout(() => {
                g.__fakeFired = true
              }, 10)
              clearTimeout(id)
            }, preId)
            assert.isFalse(vmMock.hasPendingNativeTimer(pageId, preId))
            yield* BrowserClock.adjust("10 millis")
            assert.isTrue(yield* Page.evaluate(() => (globalThis as ClockTestGlobals).__fakeFired === true))
            assert.isFalse(yield* Page.evaluate(() => (globalThis as ClockTestGlobals).__preFired === true))
          }),
          { time: t0 }
        )
      }).pipe(Page.withIsolated(), Effect.provide(vmMock.layer))
    }))

  it.effect("supports fastForward, setTime, setSystemTime, setFixedTime, pause, pauseAt, resume, navigation persistence, and nested clocks", () =>
    Effect.gen(function*() {
      const vmMock = yield* makeVmMockBrowser()
      const t0 = Date.parse("2026-06-01T00:00:00.000Z")

      yield* Effect.gen(function*() {
        yield* BrowserClock.install({ time: t0, mode: "paused" })

        // fastForward fires overdue interval AT MOST ONCE and reschedules relative to new time
        yield* Page.evaluate(() => {
          const g = globalThis as ClockTestGlobals
          g.__ticks = 0
          g.__timeoutFired = 0
          setInterval(() => {
            g.__ticks = (g.__ticks ?? 0) + 1
          }, 1_000)
          setTimeout(() => {
            g.__timeoutFired = (g.__timeoutFired ?? 0) + 1
          }, 30_000)
        })

        yield* BrowserClock.fastForward("1 hour")
        const ffRes = yield* Page.evaluate(() => ({
          ticks: (globalThis as ClockTestGlobals).__ticks,
          timeoutFired: (globalThis as ClockTestGlobals).__timeoutFired,
          now: Date.now()
        }))
        assert.strictEqual(ffRes.ticks, 1)
        assert.strictEqual(ffRes.timeoutFired, 1)
        assert.strictEqual(ffRes.now, t0 + 3_600_000)

        // One more second fires the rescheduled interval once more
        yield* BrowserClock.adjust("1 second")
        assert.strictEqual(yield* Page.evaluate(() => (globalThis as ClockTestGlobals).__ticks), 2)

        // setSystemTime changes Date without firing timers or moving performance.now
        const perfBeforeSys = yield* Page.evaluate(() => performance.now())
        yield* Page.evaluate(() => {
          const g = globalThis as ClockTestGlobals
          g.__sysTimer = false
          setTimeout(() => {
            g.__sysTimer = true
          }, 500)
        })
        const tFuture = t0 + 10_000_000
        yield* BrowserClock.setSystemTime(tFuture)
        const afterSys = yield* Page.evaluate(() => ({
          now: Date.now(),
          perf: performance.now(),
          fired: (globalThis as ClockTestGlobals).__sysTimer === true
        }))
        assert.strictEqual(afterSys.now, tFuture)
        assert.strictEqual(afterSys.perf, perfBeforeSys)
        assert.isFalse(afterSys.fired)

        // setTime moving forward fires due timers; moving backward does NOT fire timers or move performance.now backward
        yield* BrowserClock.setTime(tFuture + 1_000)
        assert.isTrue(yield* Page.evaluate(() => (globalThis as ClockTestGlobals).__sysTimer === true))
        assert.strictEqual(yield* BrowserClock.currentTimeMillis, tFuture + 1_000)

        const perfBeforeBack = yield* Page.evaluate(() => performance.now())
        yield* BrowserClock.setTime(t0)
        assert.strictEqual(yield* BrowserClock.currentTimeMillis, t0)
        assert.strictEqual(yield* Page.evaluate(() => performance.now()), perfBeforeBack)

        // Navigation & reload inherit the latest virtual time BEFORE document scripts run
        yield* BrowserClock.adjust("5 minutes")
        yield* Page.goto("https://example.test/next")
        assert.strictEqual(yield* Page.evaluate(() => Date.now()), t0 + 300_000)
        yield* Page.reload()
        assert.strictEqual(yield* Page.evaluate(() => Date.now()), t0 + 300_000)

        // setFixedTime freezes Date while timers run live AND adjust/fastForward/setTime keep Date fixed/consistent
        const tFixed = Date.parse("2027-01-01T00:00:00.000Z")
        yield* BrowserClock.setFixedTime(tFixed)
        assert.strictEqual((yield* BrowserClock.state).mode, "fixed")
        const perfFixedBefore = yield* Page.evaluate(() => performance.now())
        yield* Page.evaluate(() => {
          const g = globalThis as ClockTestGlobals
          g.__fixedAdjFired = false
          setTimeout(() => {
            g.__fixedAdjFired = true
          }, 200)
        })
        yield* BrowserClock.adjust("200 millis")
        const afterFixedAdj = yield* Page.evaluate(() => ({
          now: Date.now(),
          perf: performance.now(),
          fired: (globalThis as ClockTestGlobals).__fixedAdjFired === true
        }))
        assert.strictEqual(afterFixedAdj.now, tFixed)
        assert.isTrue(afterFixedAdj.perf >= perfFixedBefore + 200)
        assert.isTrue(afterFixedAdj.fired)

        const fixedCheck = yield* Page.evaluate(
          () =>
            new Promise<{ readonly now: number; readonly liveRan: boolean }>((resolve) => {
              setTimeout(() => resolve({ now: Date.now(), liveRan: true }), 5)
            })
        )
        assert.strictEqual(fixedCheck.now, tFixed)
        assert.isTrue(fixedCheck.liveRan)

        // pauseAt from fixed mode advances timers and transitions to paused; pauseAt backward moves Date back without firing
        yield* Page.evaluate(() => {
          const g = globalThis as ClockTestGlobals
          g.__pauseAtFired = false
          setTimeout(() => {
            g.__pauseAtFired = true
          }, 500)
        })
        yield* BrowserClock.pauseAt(tFixed + 1_000)
        assert.strictEqual((yield* BrowserClock.state).mode, "paused")
        assert.strictEqual(yield* BrowserClock.currentTimeMillis, tFixed + 1_000)
        assert.isTrue(yield* Page.evaluate(() => (globalThis as ClockTestGlobals).__pauseAtFired === true))

        yield* BrowserClock.pauseAt(tFixed - 500)
        assert.strictEqual(yield* BrowserClock.currentTimeMillis, tFixed - 500)

        // resume switches to running mode and fires pending timers in real time; pause freezes again
        yield* Page.evaluate(() => {
          const g = globalThis as ClockTestGlobals
          g.__resumedFired = false
          g.__resumedPromise = new Promise<boolean>((resolve) => {
            setTimeout(() => {
              g.__resumedFired = true
              resolve(true)
            }, 5)
          })
        })
        yield* BrowserClock.resume
        assert.strictEqual((yield* BrowserClock.state).mode, "running")
        assert.isTrue(yield* Page.evaluate(() => (globalThis as ClockTestGlobals).__resumedPromise!))
        assert.isTrue(yield* Page.evaluate(() => (globalThis as ClockTestGlobals).__resumedFired === true))

        // Nested BrowserClock.withClock over an outer RUNNING clock preserves performance.now() monotonicity and
        // does not rewind the outer running clock on exit
        const outerRunningBefore = yield* BrowserClock.currentTimeMillis
        const outerPerfBefore = yield* Page.evaluate(() => performance.now())
        const innerTime = Date.parse("2030-05-05T05:05:05.000Z")
        yield* Effect.gen(function*() {
          assert.strictEqual(yield* BrowserClock.currentTimeMillis, innerTime)
          const innerPerf = yield* Page.evaluate(() => performance.now())
          assert.isTrue(innerPerf >= outerPerfBefore)
          yield* BrowserClock.adjust("10 seconds")
          assert.strictEqual(yield* BrowserClock.currentTimeMillis, innerTime + 10_000)
        }).pipe(BrowserClock.withClock({ time: innerTime }))

        assert.isTrue(yield* BrowserClock.isInstalled)
        assert.strictEqual((yield* BrowserClock.state).mode, "running")
        assert.isTrue((yield* BrowserClock.currentTimeMillis) >= outerRunningBefore)
        assert.isTrue((yield* Page.evaluate(() => performance.now())) >= outerPerfBefore + 10_000)

        yield* BrowserClock.pause
        assert.strictEqual((yield* BrowserClock.state).mode, "paused")
      }).pipe(Page.withIsolated(), Effect.provide(vmMock.layer))
    }))

  it.effect("prevents infinite zero-delay timer loops from hanging adjust", () =>
    Effect.gen(function*() {
      const vmMock = yield* makeVmMockBrowser()
      yield* Effect.gen(function*() {
        yield* BrowserClock.install({ time: 0 })
        yield* Page.evaluate(() => {
          const spin = () => setTimeout(spin, 0)
          spin()
        })
        const err = yield* BrowserClock.adjust("10 millis").pipe(expectBrowserReason("EvaluationError"))
        assert.include(err.message, "maximum consecutive zero-delay timer executions")
      }).pipe(Page.withIsolated(), Effect.provide(vmMock.layer))
    }))

  it.effect("validates errors on uninstalled clock, invalid time/duration inputs, BiDi preload scripts, and BrowserPool.withPageSetup", () =>
    Effect.gen(function*() {
      // CDP mock checks: uninstalled errors, invalid input errors, pool setup
      const cdpMock = yield* makeMockBrowser()
      const poolLayer = BrowserPool.layerFromBrowser().pipe(
        BrowserPool.withPageSetup(BrowserClock.layer({ time: "2026-01-01T00:00:00Z" })),
        Layer.provide(cdpMock.layer)
      )

      // Uninstalled page fails cleanly with EvaluationError
      yield* Effect.gen(function*() {
        const err1 = yield* BrowserClock.adjust("1 second").pipe(expectBrowserReason("EvaluationError"))
        assert.include(err1.message, "not installed")

        const err2 = yield* BrowserClock.state.pipe(expectBrowserReason("EvaluationError"))
        assert.include(err2.message, "not installed")

        const err3 = yield* BrowserClock.install({ time: "not-a-valid-date" }).pipe(
          expectBrowserReason("EvaluationError")
        )
        assert.include(err3.message, "Invalid browser clock time input")

        yield* BrowserClock.install({ time: 1_000 })
        const err4 = yield* BrowserClock.adjust("Infinity").pipe(expectBrowserReason("EvaluationError"))
        assert.include(err4.message, "finite non-negative duration")

        const err5 = yield* BrowserClock.fastForward(Duration.millis(-10)).pipe(expectBrowserReason("EvaluationError"))
        assert.include(err5.message, "finite non-negative duration")
      }).pipe(Page.withIsolated(), Effect.provide(cdpMock.layer))

      // BrowserPool.withPageSetup(BrowserClock.layer(...)) auto-installs on every checked-out page
      yield* Effect.gen(function*() {
        assert.isTrue(yield* BrowserClock.isInstalled)
        assert.strictEqual(yield* BrowserClock.currentTimeMillis, Date.parse("2026-01-01T00:00:00Z"))
        yield* BrowserClock.adjust("30 seconds")
        assert.strictEqual(yield* BrowserClock.currentTimeMillis, Date.parse("2026-01-01T00:00:30Z"))
      }).pipe(BrowserPool.withPage(), Effect.provide(poolLayer))

      // BiDi (Firefox) protocol checks: script.addPreloadScript & script.removePreloadScript lifecycle
      const bidiMock = yield* makeMockBidiBrowser()
      yield* Effect.gen(function*() {
        yield* Effect.gen(function*() {
          assert.isTrue(yield* BrowserClock.isInstalled)
          yield* BrowserClock.adjust("5 seconds")
        }).pipe(BrowserClock.withClock({ time: "2026-02-01T00:00:00Z" }))
        assert.isFalse(yield* BrowserClock.isInstalled)
      }).pipe(Page.withIsolated(), Effect.provide(bidiMock.layer))

      const bidiAdds = bidiMock.sent.filter((c) => c.method === "script.addPreloadScript")
      const bidiRemoves = bidiMock.sent.filter((c) => c.method === "script.removePreloadScript")
      // 1 on install + 1 on adjust (atomic replacement before removing previous) -> 2 added, 2 removed
      assert.strictEqual(bidiAdds.length, 2)
      assert.strictEqual(bidiRemoves.length, 2)
    }))

  it.effect("integrates Clock, Play.make({ clock }), play.withClock, play.clock.*, strict pre-navigation ordering, transcripts, and cleanup", () =>
    Effect.gen(function*() {
      const vmMock = yield* makeVmMockBrowser()
      const t0 = Date.parse("2026-03-10T09:00:00.000Z")

      yield* Effect.gen(function*() {
        const pageId = yield* Page.id

        // 1. Play.make({ url, clock }) installs BEFORE initScript and BEFORE navigation, and cleans up on scope exit
        yield* Effect.scoped(
          Effect.gen(function*() {
            const play = yield* Play.make({
              url: "https://app.test/dashboard",
              clock: "2026-03-10T09:00:00.000Z",
              initScript: () => {
                ;(globalThis as ClockTestGlobals).__initSeenTime = Date.now()
              }
            })

            const seen = yield* Page.evaluate(() => (globalThis as ClockTestGlobals).__initSeenTime)
            assert.strictEqual(seen, t0)

            yield* play.run(
              Page.evaluate(() => {
                const g = globalThis as ClockTestGlobals
                g.__expired = false
                setTimeout(() => {
                  g.__expired = true
                }, 300_000)
              }),
              "schedule timer"
            )
            yield* play.clock.adjust("5 minutes")

            assert.isTrue(yield* Page.evaluate(() => (globalThis as ClockTestGlobals).__expired === true))
            assert.strictEqual(yield* play.clock.currentTimeMillis(), t0 + 300_000)
            yield* play.reload()
            const reloadedInitTime = yield* Page.evaluate(() => (globalThis as ClockTestGlobals).__initSeenTime)
            assert.strictEqual(reloadedInitTime, t0 + 300_000)

            yield* play.clock.fastForward("1 hour")
            assert.strictEqual(yield* play.clock.currentTimeMillis(), t0 + 300_000 + 3_600_000)

            yield* play.clock.setTime(t0 + 10_000_000)
            yield* play.clock.resume()
            assert.strictEqual((yield* play.clock.state()).mode, "running")
          })
        )

        // Clock is cleaned up automatically after play scope exits
        assert.isFalse(yield* BrowserClock.isInstalled)
        const state = vmMock.getPageState(pageId)!
        assert.strictEqual(state.initScripts.length, 0)
        // Verify clock initScript was registered before user initScript and before navigate
        const add1Idx = state.events.indexOf("addInitScript:script-1")
        const add2Idx = state.events.indexOf("addInitScript:script-2")
        const navIdx = state.events.indexOf("navigate:https://app.test/dashboard")
        assert.isTrue(add1Idx !== -1 && add2Idx !== -1 && navIdx !== -1)
        assert.isTrue(add1Idx < add2Idx && add2Idx < navIdx)

        // 2. html with clock: false leaves clock uninstalled; clock: { time, mode: "fixed" } scopes modes cleanly
        yield* Effect.scoped(
          Effect.gen(function*() {
            const play = yield* Play.make({ html: "<p>hello</p>", clock: false })
            assert.isFalse(yield* play.clock.isInstalled())
          })
        )
        assert.isFalse(yield* BrowserClock.isInstalled)

        yield* Effect.scoped(
          Effect.gen(function*() {
            const play = yield* Play.make({ clock: { time: t0 + 5_000, mode: "fixed" } })
            assert.strictEqual((yield* play.clock.state()).mode, "fixed")
            assert.strictEqual(yield* play.clock.currentTimeMillis(), t0 + 5_000)

            yield* play.clock.setSystemTime(t0 + 9_000)
            assert.strictEqual((yield* play.clock.state()).mode, "running")

            yield* play.clock.pauseAt(t0 + 12_000)
            assert.strictEqual((yield* play.clock.state()).mode, "paused")
            assert.strictEqual(yield* play.clock.currentTimeMillis(), t0 + 12_000)

            // Supports DateTime.DateTime.Input object variants (Partial<Parts>, Instant)
            yield* play.clock.setTime({ year: 2026, month: 3, day: 10, hour: 9 })
            assert.strictEqual(yield* play.clock.currentTimeMillis(), t0)

            yield* play.clock.setTime({ epochMilliseconds: t0 + 60_000 })
            assert.strictEqual(yield* play.clock.currentTimeMillis(), t0 + 60_000)
          })
        )
        assert.isFalse(yield* BrowserClock.isInstalled)

        // Play.make({ clock }) accepts DateTime.Parts / Instant shorthands and keeps {} as default ClockOptions
        yield* Effect.scoped(
          Effect.gen(function*() {
            const play = yield* Play.make({ clock: { year: 2026, month: 3, day: 10, hour: 9 } })
            assert.strictEqual(yield* play.clock.currentTimeMillis(), t0)
          })
        )
        yield* Effect.scoped(
          Effect.gen(function*() {
            const play = yield* Play.make({ clock: { epochMilliseconds: t0 + 2_000 } })
            assert.strictEqual(yield* play.clock.currentTimeMillis(), t0 + 2_000)
          })
        )
        yield* Effect.scoped(
          Effect.gen(function*() {
            const before = Date.now()
            const play = yield* Play.make({ clock: {} })
            const installedNow = yield* play.clock.currentTimeMillis()
            assert.isTrue(installedNow >= before - 5_000 && installedNow <= Date.now() + 5_000)
          })
        )

        // 3. play.withClock combinator scopes clock to nested steps and prefixes transcript labels
        const innerT = Date.parse("2028-01-01T00:00:00.000Z")
        const failedPlay = yield* Effect.scoped(
          Effect.gen(function*() {
            const play = yield* Play.make()
            yield* play.withClock(innerT, (clocked) =>
              Effect.gen(function*() {
                yield* clocked.clock.adjust("1 minute")
                yield* clocked.clock.resume()
                yield* clocked.clock.pause()
                yield* clocked.clock.resume()
                assert.isTrue((yield* clocked.clock.currentTimeMillis()) >= innerT + 60_000)
              }))
            assert.isFalse(yield* play.clock.isInstalled())
            yield* play.given({ clock: "2029-01-01T00:00:00.000Z" })
            yield* play.clock.adjust("30 seconds")
            return yield* play.run(Effect.fail("boom"), "trigger-transcript")
          })
        ).pipe(Effect.flip)

        assert.isTrue(Play.isPlayError(failedPlay))
        assert.strictEqual(
          failedPlay.transcript[0].label,
          "withClock(2028-01-01T00:00:00.000Z) > BrowserClock.adjust(1m)"
        )
        assert.strictEqual(
          failedPlay.transcript[1].label,
          "withClock(2028-01-01T00:00:00.000Z) > BrowserClock.resume"
        )
        assert.strictEqual(
          failedPlay.transcript[2].label,
          "withClock(2028-01-01T00:00:00.000Z) > BrowserClock.pause"
        )
        assert.strictEqual(
          failedPlay.transcript[3].label,
          "withClock(2028-01-01T00:00:00.000Z) > BrowserClock.resume"
        )
        assert.strictEqual(failedPlay.transcript[6].label, "given.page")
        assert.strictEqual(failedPlay.transcript[7].label, "BrowserClock.adjust(30s)")
        // Clock cleaned up even when play fails!
        assert.isFalse(yield* BrowserClock.isInstalled)

        // Invalid time option in withClock fails with PlayError and leaves clock uninstalled
        const badWithClockErr = yield* Effect.scoped(
          Effect.gen(function*() {
            const play = yield* Play.make()
            return yield* play.withClock("not-a-valid-time", (clocked) => clocked.clock.adjust("1 second"))
          })
        ).pipe(Effect.flip)
        assert.isTrue(Play.isPlayError(badWithClockErr))
        assert.isFalse(yield* BrowserClock.isInstalled)

        // 4. Clock cleaned up on fiber interruption
        const started = yield* Deferred.make<void>()
        const fiber = yield* Effect.scoped(
          Effect.gen(function*() {
            const play = yield* Play.make({ clock: t0 })
            return yield* play.run(Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never)), "block")
          })
        ).pipe(Effect.forkChild)
        yield* Deferred.await(started)
        assert.isTrue(yield* BrowserClock.isInstalled)
        yield* Fiber.interrupt(fiber)
        const exit = yield* Fiber.await(fiber)
        assert.isTrue(Exit.isFailure(exit))
        assert.isFalse(yield* BrowserClock.isInstalled)
      }).pipe(Page.withIsolated(), Effect.provide(vmMock.layer))
    }))

  it.effect("isolates clocks per tab in Page.withTabs / Page.inTab", () =>
    Effect.gen(function*() {
      const mock = yield* makeMockBrowser()
      const tA = Date.parse("2026-01-01T00:00:00.000Z")
      const tB = Date.parse("2026-02-01T00:00:00.000Z")

      yield* Effect.gen(function*() {
        const tabScopeA = yield* Scope.make()
        const tabScopeB = yield* Scope.make()
        yield* Effect.addFinalizer(() => Scope.close(tabScopeA, Exit.void))
        yield* Effect.addFinalizer(() => Scope.close(tabScopeB, Exit.void))

        yield* Page.inTab(BrowserClock.install({ time: tA }).pipe(Scope.provide(tabScopeA)), "tabA")
        yield* Page.inTab(BrowserClock.install({ time: tB }).pipe(Scope.provide(tabScopeB)), "tabB")

        yield* Page.inTab(BrowserClock.adjust("10 seconds"), "tabA")

        const timeA = yield* Page.inTab(BrowserClock.currentTimeMillis, "tabA")
        const timeB = yield* Page.inTab(BrowserClock.currentTimeMillis, "tabB")
        assert.strictEqual(timeA, tA + 10_000)
        assert.strictEqual(timeB, tB)
      }).pipe(Page.withTabs, BrowserContext.withNew(), Effect.provide(mock.layer))
    }))

  it.effect("handles generation deduplication, out-of-range dates, fixed setTime, pauseAt rollback, pre-existing initScript rotation, out-of-order scopes, and unlabeled step recording", () =>
    Effect.gen(function*() {
      const vmMock = yield* makeVmMockBrowser()
      const t0 = Date.parse("2026-04-01T00:00:00.000Z")

      yield* Effect.gen(function*() {
        const pageId = yield* Page.id

        // 1. Out-of-range finite numbers do not throw synchronously and fail cleanly with EvaluationError / PlayError
        const huge = 1e20
        const outOfRangeErr = yield* BrowserClock.install({ time: huge }).pipe(expectBrowserReason("EvaluationError"))
        assert.include(outOfRangeErr.message, "Invalid browser clock time input")

        const negOutOfRangeErr = yield* BrowserClock.install({ time: -huge }).pipe(
          expectBrowserReason("EvaluationError")
        )
        assert.include(negOutOfRangeErr.message, "Invalid browser clock time input")

        const playRangeErr = yield* Effect.scoped(
          Effect.gen(function*() {
            const play = yield* Play.make()
            return yield* play.withClock(huge, (clocked) => clocked.clock.adjust("1 second"))
          })
        ).pipe(Effect.flip)
        assert.isTrue(Play.isPlayError(playRangeErr))

        const playPauseAtRangeErr = yield* Effect.scoped(
          Effect.gen(function*() {
            const play = yield* Play.make({ clock: t0 })
            return yield* play.clock.pauseAt(huge)
          })
        ).pipe(Effect.flip)
        assert.isTrue(Play.isPlayError(playPauseAtRangeErr))

        // 2. Generation deduplication: if a document commits with the updated preamble init script
        //    right before the live adjust RPC runs, it must NOT double-advance time.
        yield* BrowserClock.withClock(
          Effect.gen(function*() {
            vmMock.reloadOnNextInitScript(pageId)
            yield* BrowserClock.adjust("5 seconds")
            assert.strictEqual(yield* Page.evaluate(() => Date.now()), t0 + 5_000)
          }),
          { time: t0 }
        )

        // 3. Fixed mode setTime forward & backward (including timeOrigin) + rollback on infinite timer loop
        yield* BrowserClock.withClock(
          Effect.gen(function*() {
            yield* Page.evaluate(() => {
              const g = globalThis as ClockTestGlobals
              g.__fixedSetTimeFired = false
              setTimeout(() => {
                g.__fixedSetTimeFired = true
              }, 500)
            })
            yield* BrowserClock.setTime(t0 + 1_000)
            const afterFwd = yield* Page.evaluate(() => ({
              now: Date.now(),
              origin: performance.timeOrigin,
              perf: performance.now(),
              fired: (globalThis as ClockTestGlobals).__fixedSetTimeFired === true
            }))
            assert.strictEqual(afterFwd.now, t0 + 1_000)
            assert.isTrue(afterFwd.fired)
            assert.isTrue(Math.abs(afterFwd.origin + afterFwd.perf - (t0 + 1_000)) < 50)

            // Infinite zero-delay loop during fixed setTime leaves fixedWallTime untouched
            yield* Page.evaluate(() => {
              const spin = () => setTimeout(spin, 0)
              spin()
            })
            yield* BrowserClock.setTime(t0 + 2_000).pipe(expectBrowserReason("EvaluationError"))
            assert.strictEqual(yield* Page.evaluate(() => Date.now()), t0 + 1_000)
          }),
          { time: t0, mode: "fixed" }
        )

        // 4. pauseAt error recovery on MAX_ZERO_DELTA_STEPS from "running" mode restores "running" mode
        yield* BrowserClock.withClock(
          Effect.gen(function*() {
            yield* Page.evaluate(() => {
              const spin = () => setTimeout(spin, 0)
              spin()
            })
            yield* BrowserClock.pauseAt(t0 + 5_000).pipe(expectBrowserReason("EvaluationError"))
            assert.strictEqual((yield* BrowserClock.state).mode, "running")
          }),
          { time: t0, mode: "running" }
        )

        // 5. Pre-existing Page.withInitScript registered BEFORE BrowserClock.install still runs AFTER clock
        //    preamble on reload after BrowserClock.adjust, and removes its rotated remote script on scope close
        yield* Effect.gen(function*() {
          yield* BrowserClock.withClock(
            Effect.gen(function*() {
              yield* BrowserClock.adjust("2 minutes")
              yield* Page.reload()
              assert.strictEqual(
                yield* Page.evaluate(() => (globalThis as ClockTestGlobals).__preExistingSeen),
                t0 + 120_000
              )
            }),
            { time: t0 }
          )
        }).pipe(
          Page.withInitScript(() => {
            ;(globalThis as ClockTestGlobals).__preExistingSeen = Date.now()
          })
        )
        assert.strictEqual(vmMock.getPageState(pageId)!.initScripts.length, 0)

        // 6. Out-of-order nested scope closure keeps inner clock active, then cleanly uninstalls on inner exit
        const outerScope = yield* Scope.make()
        const innerScope = yield* Scope.make()
        const tOuter = Date.parse("2026-01-01T00:00:00.000Z")
        const tInner = Date.parse("2027-01-01T00:00:00.000Z")
        yield* BrowserClock.install({ time: tOuter }).pipe(Scope.provide(outerScope))
        yield* BrowserClock.install({ time: tInner }).pipe(Scope.provide(innerScope))
        yield* Scope.close(outerScope, Exit.void)
        assert.isTrue(yield* BrowserClock.isInstalled)
        assert.strictEqual(yield* BrowserClock.currentTimeMillis, tInner)
        yield* Scope.close(innerScope, Exit.void)
        assert.isFalse(yield* BrowserClock.isInstalled)

        // 7. All Clock helpers record consistent "BrowserClock.*" labels inside unlabeled Effect.gen play.run steps
        const recErr = yield* Effect.scoped(
          Effect.gen(function*() {
            const play = yield* Play.make({ clock: t0 })
            yield* play.run(
              Effect.gen(function*() {
                yield* BrowserClock.adjust("1 second")
                yield* BrowserClock.fastForward("2 seconds")
                yield* BrowserClock.setTime(t0 + 5_000)
                yield* BrowserClock.pause
                yield* BrowserClock.setFixedTime(t0)
                yield* BrowserClock.setSystemTime(t0 + 1_000)
                yield* BrowserClock.pauseAt(t0 + 2_000)
                yield* BrowserClock.resume
                yield* BrowserClock.adjust("3 seconds")
              })
            )
            return yield* play.run(Effect.fail("check-transcript"), "fail-after-unlabeled")
          })
        ).pipe(Effect.flip)
        assert.isTrue(Play.isPlayError(recErr))
        assert.strictEqual(
          recErr.transcript[1].label,
          [
            "BrowserClock.adjust(1s)",
            "BrowserClock.fastForward(2s)",
            "BrowserClock.setTime(2026-04-01T00:00:05.000Z)",
            "BrowserClock.pause",
            "BrowserClock.setFixedTime(2026-04-01T00:00:00.000Z)",
            "BrowserClock.setSystemTime(2026-04-01T00:00:01.000Z)",
            "BrowserClock.pauseAt(2026-04-01T00:00:02.000Z)",
            "BrowserClock.resume",
            "BrowserClock.adjust(3s)"
          ].join(" -> ")
        )
      }).pipe(Page.withIsolated(), Effect.provide(vmMock.layer))
    }))

  it.effect("does not mutate host clock snapshot on failed commands, rolls back pauseAt fully, and rotates CDP context init scripts after clock preamble", () =>
    Effect.gen(function*() {
      const vmMock = yield* makeVmMockBrowser()
      const t0 = Date.parse("2026-07-01T00:00:00.000Z")

      yield* Effect.gen(function*() {
        const pageId = yield* Page.id
        // 1. Register a context-level init script BEFORE installing Clock;
        //    installing Clock must re-order context init scripts AFTER the clock preamble
        //    so Date.now() inside the context script observes virtual time on next navigation.
        yield* Effect.gen(function*() {
          yield* BrowserClock.install({ time: t0, mode: "paused" })
          const scripts = vmMock.getPageState(pageId)!.initScripts
          assert.strictEqual(scripts.length, 2)
          assert.notInclude(scripts[0]!.source, "__ctxInitNow")
          assert.include(scripts[1]!.source, "__ctxInitNow")

          yield* Page.goto("https://example.test/reordered")
          assert.strictEqual(yield* Page.evaluate(() => (globalThis as ClockTestGlobals).__ctxInitNow), t0)

          // 2. Real advanceOrdered failure during pauseAt (MAX_ZERO_DELTA_STEPS) must trigger
          //    browserClockInstall's catch rollback AND leave host snapshot & mode untouched
          yield* BrowserClock.setFixedTime(t0)
          assert.strictEqual((yield* BrowserClock.state).mode, "fixed")
          assert.strictEqual(yield* BrowserClock.currentTimeMillis, t0)

          yield* Page.evaluate(() => {
            const spin = () => {
              setTimeout(spin, 0)
            }
            spin()
          })

          const pauseErr = yield* BrowserClock.pauseAt(t0 + 50_000).pipe(expectBrowserReason("EvaluationError"))
          assert.include(pauseErr.exceptionDescription ?? "", "zero-delay")
          // Host snapshot & mode remain untouched at fixed / t0
          assert.strictEqual((yield* BrowserClock.state).mode, "fixed")
          assert.strictEqual(yield* BrowserClock.currentTimeMillis, t0)
          // In-page clock also rolled back to fixed at t0
          assert.strictEqual(yield* Page.evaluate(() => Date.now()), t0)
        }).pipe(
          BrowserContext.withInitScript(() => {
            ;(globalThis as Record<string, unknown>).__ctxInitNow = Date.now()
          })
        )
      }).pipe(Page.withNew, BrowserContext.withNew(), Effect.provide(vmMock.layer))
    }))

  it.effect("pre-updates init scripts for pause/resume/setSystemTime/setFixedTime and cancels in-flight advance on interrupt", () =>
    Effect.gen(function*() {
      const order: Array<string> = []
      const advanceStarted = yield* Deferred.make<void>()
      const sawCancel = yield* Deferred.make<void>()

      const mock = yield* makeMockBrowser((cmd) => {
        if (cmd.method === "Page.addScriptToEvaluateOnNewDocument") {
          order.push("initScript")
          return { result: { identifier: `script-${cmd.id}` } }
        }
        if (cmd.method === "Runtime.callFunctionOn") {
          const arg0 = (cmd.params?.arguments as Array<{ value?: { readonly _tag?: string } }>)?.[0]?.value
          if (arg0?._tag !== undefined) {
            order.push(`cmd:${arg0._tag}`)
            if (arg0._tag === "CancelAdvance") {
              Deferred.doneUnsafe(sawCancel, Effect.void)
              return {
                result: {
                  result: {
                    type: "object",
                    value: { mode: "paused", wallTime: 1000, wallOffsetMs: 0, monotonicTime: 0, pendingTimerCount: 0 }
                  }
                }
              }
            }
            if (
              arg0._tag === "Pause" || arg0._tag === "Resume" || arg0._tag === "SetSystemTime" ||
              arg0._tag === "SetFixedTime"
            ) {
              return {
                result: {
                  result: {
                    type: "object",
                    value: {
                      mode: arg0._tag === "Pause" ? "paused" : arg0._tag === "SetFixedTime" ? "fixed" : "running",
                      wallTime: 1000,
                      wallOffsetMs: 0,
                      monotonicTime: 0,
                      pendingTimerCount: 0
                    }
                  }
                }
              }
            }
          }
          return {
            result: {
              result: {
                type: "object",
                value: { mode: "running", wallTime: 1000, wallOffsetMs: 0, monotonicTime: 0, pendingTimerCount: 0 }
              }
            }
          }
        }
        return undefined
      })

      yield* Effect.gen(function*() {
        yield* BrowserClock.install({ time: 1000, mode: "running" })
        for (
          const [op, tag] of [
            [BrowserClock.pause, "Pause"],
            [BrowserClock.resume, "Resume"],
            [BrowserClock.setSystemTime(2000), "SetSystemTime"],
            [BrowserClock.setFixedTime(3000), "SetFixedTime"]
          ] as const
        ) {
          order.length = 0
          yield* op
          const initIdx = order.indexOf("initScript")
          const cmdIdx = order.indexOf(`cmd:${tag}`)
          assert.isAtLeast(initIdx, 0)
          assert.isAtLeast(cmdIdx, 0)
          assert.isBelow(initIdx, cmdIdx)
        }
      }).pipe(Page.withIsolated(), Effect.provide(mock.layer))

      // Verify interrupting an in-flight Adjust sends CancelAdvance to browser frames
      const cancelMock = yield* makeControllableCdpBrowser((cmd, { hold, reply }) => {
        if (cmd.method === "Runtime.callFunctionOn") {
          const tag = (cmd.params?.arguments as Array<{ value?: { readonly _tag?: string } }> | undefined)?.[0]?.value
            ?._tag
          if (tag === "Adjust") {
            hold()
            Deferred.doneUnsafe(advanceStarted, Effect.void)
            return true
          }
          if (tag === "CancelAdvance") {
            Deferred.doneUnsafe(sawCancel, Effect.void)
          }
          reply({
            result: {
              type: "object",
              value: { mode: "paused", wallTime: 1000, wallOffsetMs: 0, monotonicTime: 0, pendingTimerCount: 0 }
            }
          })
          return true
        }
        return false
      })
      yield* Effect.gen(function*() {
        yield* BrowserClock.install({ time: 1000, mode: "paused" })
        const fiber = yield* BrowserClock.adjust("5 seconds").pipe(Effect.forkChild)
        yield* Deferred.await(advanceStarted)
        yield* Fiber.interrupt(fiber)
        yield* Deferred.await(sawCancel)
      }).pipe(Page.withIsolated(), Effect.provide(cancelMock.layer))
    }))
})
