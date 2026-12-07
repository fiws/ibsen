import * as Cause from "effect/Cause"
import * as DateTime from "effect/DateTime"
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import type * as Scope from "effect/Scope"
import * as Semaphore from "effect/Semaphore"
import * as BrowserError from "../BrowserError.ts"
import type * as Page from "../Page.ts"
import * as InternalDrivers from "./drivers.ts"
import * as InternalErrors from "./errors.ts"
import * as InternalJs from "./js.ts"

/** @internal */
export type ClockMode = "paused" | "running" | "fixed"

/** @internal */
export type TimeInput = DateTime.DateTime.Input

/** @internal */
export interface ClockOptions {
  readonly time?: TimeInput | undefined
  readonly mode?: ClockMode | undefined
}

/** @internal */
export interface ClockState {
  readonly mode: ClockMode
  readonly currentTimeMillis: number
  readonly pendingTimerCount: number
}

interface BrowserClockConfig {
  readonly generation: number
  readonly mode: ClockMode
  readonly wallTime: number
  readonly wallOffsetMs: number
  readonly monotonicTime: number
  readonly fromInitScript: boolean
}

interface BrowserClockSnapshot {
  readonly mode: ClockMode
  readonly wallTime: number
  readonly wallOffsetMs: number
  readonly monotonicTime: number
  readonly pendingTimerCount: number
}

type BrowserClockCommand =
  | { readonly _tag: "GetState" }
  | { readonly _tag: "Pause"; readonly generation: number }
  | { readonly _tag: "PauseAt"; readonly targetWallTime: number; readonly generation: number }
  | { readonly _tag: "Resume"; readonly generation: number }
  | { readonly _tag: "Adjust"; readonly deltaMs: number; readonly generation: number }
  | { readonly _tag: "FastForward"; readonly deltaMs: number; readonly generation: number }
  | { readonly _tag: "SetTime"; readonly targetWallTime: number; readonly generation: number }
  | { readonly _tag: "SetSystemTime"; readonly targetWallTime: number; readonly generation: number }
  | { readonly _tag: "SetFixedTime"; readonly targetWallTime: number; readonly generation: number }
  | { readonly _tag: "CancelAdvance" }
  | { readonly _tag: "Uninstall" }

const MAX_DATE_EPOCH_MS = 8_640_000_000_000_000

const parseTimeInput = (input: TimeInput): Effect.Effect<number, BrowserError.BrowserError> => {
  const parsed = DateTime.make(input)
  if (Option.isNone(parsed)) {
    return Effect.fail(
      InternalErrors.fromReason(
        new BrowserError.EvaluationError({
          text: `Invalid browser clock time input: ${String(input)}`
        })
      )
    )
  }
  const ms = DateTime.toEpochMillis(parsed.value)
  if (!Number.isFinite(ms) || Math.abs(ms) > MAX_DATE_EPOCH_MS) {
    return Effect.fail(
      InternalErrors.fromReason(
        new BrowserError.EvaluationError({
          text: `Invalid browser clock time input: ${String(input)}`
        })
      )
    )
  }
  return Effect.succeed(ms)
}

const parseDurationMillis = (
  input: Duration.Input,
  operation: string
): Effect.Effect<number, BrowserError.BrowserError> => {
  const parsed = Duration.fromInput(input)
  if (Option.isNone(parsed)) {
    return Effect.fail(
      InternalErrors.fromReason(
        new BrowserError.EvaluationError({
          text: `Invalid duration passed to ${operation}: ${String(input)}`
        })
      )
    )
  }
  const ms = Duration.toMillis(parsed.value)
  if (!Number.isFinite(ms) || ms < 0) {
    return Effect.fail(
      InternalErrors.fromReason(
        new BrowserError.EvaluationError({
          text: `${operation} requires a finite non-negative duration, received ${Duration.format(parsed.value)}`
        })
      )
    )
  }
  return Effect.succeed(ms)
}

/** @internal */
export const formatTimeInput = (input: TimeInput): string => {
  if (typeof input === "string") return input
  const parsed = DateTime.make(input)
  if (Option.isSome(parsed)) return DateTime.formatIso(parsed.value)
  return input instanceof Date ? "Invalid Date" : String(input)
}

/** @internal */
export const formatDurationLabel = (input: Duration.Input): string => {
  const parsed = Duration.fromInput(input)
  return Option.isSome(parsed) ? Duration.format(parsed.value) : String(input)
}

const DATE_TIME_OBJECT_KEYS: ReadonlyArray<string> = [
  "epochMilliseconds",
  "year",
  "month",
  "day",
  "hour",
  "minute",
  "second",
  "millisecond"
]

const isTimeInput = (value: unknown): value is TimeInput => {
  if (
    typeof value === "number" ||
    typeof value === "string" ||
    value instanceof Date ||
    DateTime.isDateTime(value)
  ) {
    return true
  }
  if (typeof value === "object" && value !== null && !("time" in value) && !("mode" in value)) {
    return DATE_TIME_OBJECT_KEYS.some((key) => key in value)
  }
  return false
}

/** @internal */
export const normalizeClockOption = (
  input: true | TimeInput | ClockOptions
): ClockOptions => {
  if (input === true) return {}
  if (isTimeInput(input)) return { time: input }
  return input
}

const isBrowserClockSnapshot = (value: unknown): value is BrowserClockSnapshot =>
  typeof value === "object" &&
  value !== null &&
  typeof (value as { readonly wallTime?: unknown }).wallTime === "number" &&
  typeof (value as { readonly wallOffsetMs?: unknown }).wallOffsetMs === "number" &&
  typeof (value as { readonly monotonicTime?: unknown }).monotonicTime === "number" &&
  typeof (value as { readonly pendingTimerCount?: unknown }).pendingTimerCount === "number" &&
  ((value as { readonly mode?: unknown }).mode === "paused" ||
    (value as { readonly mode?: unknown }).mode === "running" ||
    (value as { readonly mode?: unknown }).mode === "fixed")

// ---------------------------------------------------------------------------
// Self-contained browser-side fake clock runtime (serialized via fn.toString())
// ---------------------------------------------------------------------------

/**
 * Installs or updates the controllable fake clock inside a browser frame realm.
 * Must remain completely self-contained (zero references to outer module scope).
 */
function browserClockInstall(config: BrowserClockConfig): BrowserClockSnapshot {
  const g = globalThis as any
  const NATIVE_KEY = Symbol.for("kurogo/clock/native")
  const CONTROLLER_KEY = Symbol.for("kurogo/clock/controller")

  const existing = g[CONTROLLER_KEY]
  if (existing !== undefined) {
    if (existing.generation < config.generation) {
      return existing.sync(config)
    }
    return existing.getState()
  }

  const OriginalDate = g.Date
  const nativeDateNow: () => number = OriginalDate.now.bind(OriginalDate)
  const nativePerf = typeof g.performance !== "undefined" ? g.performance : undefined
  const nativePerfNow: () => number = nativePerf && typeof nativePerf.now === "function"
    ? nativePerf.now.bind(nativePerf)
    : () => nativeDateNow()
  const nativeSetTimeout: (...args: Array<any>) => any = g.setTimeout.bind(g)
  const nativeClearTimeout: (id: any) => void = g.clearTimeout.bind(g)
  const nativeSetInterval: (...args: Array<any>) => any = g.setInterval.bind(g)
  const nativeClearInterval: (id: any) => void = g.clearInterval.bind(g)
  const hasRaf = typeof g.requestAnimationFrame === "function"
  const hasCancelRaf = typeof g.cancelAnimationFrame === "function"
  const nativeRaf: ((cb: (ts: number) => void) => any) | undefined = hasRaf
    ? g.requestAnimationFrame.bind(g)
    : undefined
  const nativeCancelRaf: ((id: any) => void) | undefined = hasCancelRaf
    ? g.cancelAnimationFrame.bind(g)
    : undefined

  // Save original property descriptors so uninstall restores globals faithfully
  const savedGlobalDescs: Record<string, PropertyDescriptor | undefined> = {
    Date: Object.getOwnPropertyDescriptor(g, "Date"),
    setTimeout: Object.getOwnPropertyDescriptor(g, "setTimeout"),
    clearTimeout: Object.getOwnPropertyDescriptor(g, "clearTimeout"),
    setInterval: Object.getOwnPropertyDescriptor(g, "setInterval"),
    clearInterval: Object.getOwnPropertyDescriptor(g, "clearInterval"),
    requestAnimationFrame: hasRaf ? Object.getOwnPropertyDescriptor(g, "requestAnimationFrame") : undefined,
    cancelAnimationFrame: hasCancelRaf ? Object.getOwnPropertyDescriptor(g, "cancelAnimationFrame") : undefined
  }
  const dateProtoCtorDesc = Object.getOwnPropertyDescriptor(OriginalDate.prototype, "constructor")
  const perfNowOwnDesc = nativePerf ? Object.getOwnPropertyDescriptor(nativePerf, "now") : undefined
  const perfOriginOwnDesc = nativePerf ? Object.getOwnPropertyDescriptor(nativePerf, "timeOrigin") : undefined

  const nativeHandle = {
    Date: OriginalDate,
    dateNow: nativeDateNow,
    performanceNow: nativePerfNow,
    setTimeout: nativeSetTimeout,
    clearTimeout: nativeClearTimeout,
    setInterval: nativeSetInterval,
    clearInterval: nativeClearInterval,
    requestAnimationFrame: nativeRaf,
    cancelAnimationFrame: nativeCancelRaf
  }
  Object.defineProperty(g, NATIVE_KEY, {
    value: nativeHandle,
    configurable: true,
    enumerable: false,
    writable: true
  })

  // Macrotask microtask-drainer without 4ms HTML timer clamping
  let uninstalled = false
  let advanceToken = 0
  let cancelCount = 0
  let flushChannel: MessageChannel | undefined = undefined
  const flushQueue: Array<() => void> = []
  let flushMicrotasks: () => Promise<void>
  if (typeof MessageChannel === "function") {
    flushChannel = new MessageChannel()
    flushChannel.port1.onmessage = () => {
      const resolve = flushQueue.shift()
      if (resolve !== undefined) resolve()
    }
    flushMicrotasks = () => {
      if (uninstalled || flushChannel === undefined) return Promise.resolve()
      return new Promise<void>((resolve) => {
        flushQueue.push(resolve)
        flushChannel!.port2.postMessage(undefined)
      })
    }
  } else {
    flushMicrotasks = () => Promise.resolve().then(() => Promise.resolve())
  }

  const RAF_STEP_MS = 16
  const MAX_ZERO_DELTA_STEPS = 10_000
  // Disjoint high ID range so pre-install native timer IDs never collide with fake IDs
  const FAKE_ID_BASE = 1_000_000_000

  let generation = config.generation
  let mode: "paused" | "running" | "fixed" = config.mode
  let baseRealPerf = nativePerfNow()
  let baseMonotonic = config.monotonicTime
  let baseWallTime = config.fromInitScript && config.mode === "running"
    ? nativeDateNow() + config.wallOffsetMs
    : config.wallTime
  let fixedWallTime = config.wallTime
  let perfOrigin = baseWallTime - baseMonotonic
  let advancing = false
  let nextTimerId = FAKE_ID_BASE
  let nextRafId = FAKE_ID_BASE
  let nextSeq = 1

  interface TimerEntry {
    readonly id: number
    readonly seq: number
    readonly kind: "timeout" | "interval" | "raf"
    readonly callback: any
    readonly args: ReadonlyArray<any>
    dueAt: number
    readonly interval: number
    nativeHandle: any
    nativeIsRaf: boolean
  }

  const timers = new Map<number, TimerEntry>()
  const rafTimers = new Map<number, TimerEntry>()

  const getMonotonicNow = (): number => {
    if (mode === "paused" || advancing) return baseMonotonic
    return baseMonotonic + Math.max(0, nativePerfNow() - baseRealPerf)
  }

  const getWallTime = (): number => {
    if (mode === "fixed") return fixedWallTime
    if (mode === "paused" || advancing) return baseWallTime
    return baseWallTime + Math.max(0, nativePerfNow() - baseRealPerf)
  }

  const snapshotClock = (): void => {
    const nowMono = getMonotonicNow()
    const nowWall = getWallTime()
    baseMonotonic = nowMono
    baseWallTime = nowWall
    baseRealPerf = nativePerfNow()
  }

  const clearEntryNative = (entry: TimerEntry): void => {
    if (entry.nativeHandle === undefined) return
    const h = entry.nativeHandle
    entry.nativeHandle = undefined
    if (entry.nativeIsRaf && nativeCancelRaf !== undefined) {
      nativeCancelRaf(h)
    } else {
      nativeClearTimeout(h)
    }
  }

  const disarmAllNative = (): void => {
    for (const entry of timers.values()) clearEntryNative(entry)
    for (const entry of rafTimers.values()) clearEntryNative(entry)
  }

  const reportCallbackError = (err: unknown): void => {
    if (typeof g.reportError === "function") {
      g.reportError(err)
    } else {
      nativeSetTimeout(() => {
        throw err
      }, 0)
    }
  }

  const invokeTimerCallback = (entry: TimerEntry): void => {
    try {
      if (entry.kind === "raf") {
        if (typeof entry.callback === "function") {
          const cb = entry.callback
          cb(getMonotonicNow())
        }
      } else if (typeof entry.callback === "function") {
        entry.callback.apply(g, entry.args)
      } else if (typeof entry.callback === "string" && typeof g.eval === "function") {
        g.eval(entry.callback)
      }
    } catch (err) {
      reportCallbackError(err)
    }
  }

  const armEntryNative = (entry: TimerEntry): void => {
    if (uninstalled || mode === "paused" || advancing) return
    clearEntryNative(entry)
    const remaining = Math.max(0, entry.dueAt - getMonotonicNow())
    if (entry.kind === "raf" && nativeRaf !== undefined && remaining <= RAF_STEP_MS) {
      entry.nativeIsRaf = true
      entry.nativeHandle = nativeRaf(() => {
        entry.nativeHandle = undefined
        if (uninstalled || mode === "paused" || advancing) return
        if (rafTimers.get(entry.id) !== entry) return
        rafTimers.delete(entry.id)
        invokeTimerCallback(entry)
      })
    } else {
      entry.nativeIsRaf = false
      // Clamp native setTimeout delay to signed 32-bit int max so long timers do not fire immediately in browsers
      const clampedDelay = Math.min(remaining, 2_147_483_647)
      entry.nativeHandle = nativeSetTimeout(() => {
        entry.nativeHandle = undefined
        if (uninstalled || mode === "paused" || advancing) return
        const map = entry.kind === "raf" ? rafTimers : timers
        if (map.get(entry.id) !== entry) return
        if (entry.dueAt > getMonotonicNow() + 1) {
          armEntryNative(entry)
          return
        }
        if (entry.kind === "interval") {
          entry.dueAt = getMonotonicNow() + entry.interval
          armEntryNative(entry)
        } else {
          map.delete(entry.id)
        }
        invokeTimerCallback(entry)
      }, clampedDelay)
    }
  }

  const armAllNative = (): void => {
    if (uninstalled || mode === "paused" || advancing) return
    for (const entry of timers.values()) armEntryNative(entry)
    for (const entry of rafTimers.values()) armEntryNative(entry)
  }

  const normalizeDelay = (delay: unknown): number => {
    const n = Number(delay)
    return !Number.isFinite(n) || n < 0 ? 0 : n
  }

  const pickEarliestDue = (targetMonotonic: number): TimerEntry | undefined => {
    let best: TimerEntry | undefined = undefined
    const consider = (entry: TimerEntry) => {
      if (entry.dueAt > targetMonotonic) return
      if (
        best === undefined ||
        entry.dueAt < best.dueAt ||
        (entry.dueAt === best.dueAt && entry.seq < best.seq)
      ) {
        best = entry
      }
    }
    for (const entry of timers.values()) consider(entry)
    for (const entry of rafTimers.values()) consider(entry)
    return best
  }

  const getState = (): BrowserClockSnapshot => {
    const nowWall = getWallTime()
    const nowMono = getMonotonicNow()
    return {
      mode,
      wallTime: nowWall,
      wallOffsetMs: nowWall - nativeDateNow(),
      monotonicTime: nowMono,
      pendingTimerCount: timers.size + rafTimers.size
    }
  }

  const advanceOrdered = async (deltaMs: number, updateWall: boolean): Promise<void> => {
    const token = ++advanceToken
    snapshotClock()
    const startMono = baseMonotonic
    const targetMono = startMono + deltaMs
    const startWall = baseWallTime
    let zeroDeltaCount = 0
    let lastFiredAt = -1

    advancing = true
    disarmAllNative()
    try {
      while (true) {
        if (uninstalled || advanceToken !== token) return
        const next = pickEarliestDue(targetMono)
        if (next === undefined) break

        const fireAt = Math.max(baseMonotonic, next.dueAt)
        if (fireAt === lastFiredAt) {
          zeroDeltaCount += 1
          if (zeroDeltaCount > MAX_ZERO_DELTA_STEPS) {
            throw new Error(
              "Browser clock exceeded maximum consecutive zero-delay timer executions (possible infinite timer loop)"
            )
          }
        } else {
          lastFiredAt = fireAt
          zeroDeltaCount = 1
        }

        const stepDelta = fireAt - startMono
        baseMonotonic = fireAt
        if (updateWall) {
          baseWallTime = startWall + stepDelta
        }

        const map = next.kind === "raf" ? rafTimers : timers
        if (next.kind === "interval") {
          next.dueAt = fireAt + next.interval
        } else {
          map.delete(next.id)
        }

        invokeTimerCallback(next)
        await flushMicrotasks()
      }

      if (uninstalled || advanceToken !== token) return

      baseMonotonic = targetMono
      if (updateWall) {
        baseWallTime = startWall + deltaMs
      }
      if (mode !== "fixed") {
        perfOrigin = baseWallTime - baseMonotonic
      }
    } finally {
      if (!uninstalled && advanceToken === token) {
        advancing = false
        baseRealPerf = nativePerfNow()
        if (mode !== "paused") {
          armAllNative()
        }
      }
    }
  }

  const advanceFastForward = async (deltaMs: number, updateWall: boolean): Promise<void> => {
    const token = ++advanceToken
    snapshotClock()
    const targetMono = baseMonotonic + deltaMs
    const targetWall = updateWall ? baseWallTime + deltaMs : baseWallTime

    advancing = true
    disarmAllNative()
    try {
      baseMonotonic = targetMono
      if (updateWall) {
        baseWallTime = targetWall
      }
      if (mode !== "fixed") {
        perfOrigin = baseWallTime - baseMonotonic
      }

      const due: Array<TimerEntry> = []
      for (const entry of timers.values()) {
        if (entry.dueAt <= targetMono) due.push(entry)
      }
      for (const entry of rafTimers.values()) {
        if (entry.dueAt <= targetMono) due.push(entry)
      }
      due.sort((a, b) => a.dueAt !== b.dueAt ? a.dueAt - b.dueAt : a.seq - b.seq)

      for (const entry of due) {
        if (uninstalled || advanceToken !== token) return
        const map = entry.kind === "raf" ? rafTimers : timers
        if (map.get(entry.id) !== entry) continue
        if (entry.kind === "interval") {
          entry.dueAt = targetMono + entry.interval
        } else {
          map.delete(entry.id)
        }
        invokeTimerCallback(entry)
        await flushMicrotasks()
      }
    } finally {
      if (!uninstalled && advanceToken === token) {
        advancing = false
        baseRealPerf = nativePerfNow()
        if (mode !== "paused") {
          armAllNative()
        }
      }
    }
  }

  // Patch Date
  function FakeDate(
    this: unknown,
    year?: any,
    month?: any,
    date?: any,
    hours?: any,
    minutes?: any,
    seconds?: any,
    ms?: any
  ) {
    if (!new.target) {
      return new OriginalDate(Math.floor(getWallTime())).toString()
    }
    let inst: Date
    switch (arguments.length) {
      case 0:
        inst = new OriginalDate(Math.floor(getWallTime()))
        break
      case 1:
        inst = new OriginalDate(year)
        break
      case 2:
        inst = new OriginalDate(year, month)
        break
      case 3:
        inst = new OriginalDate(year, month, date)
        break
      case 4:
        inst = new OriginalDate(year, month, date, hours)
        break
      case 5:
        inst = new OriginalDate(year, month, date, hours, minutes)
        break
      case 6:
        inst = new OriginalDate(year, month, date, hours, minutes, seconds)
        break
      default:
        inst = new OriginalDate(year, month, date, hours, minutes, seconds, ms)
        break
    }
    if (new.target !== FakeDate) {
      Object.setPrototypeOf(inst, new.target.prototype)
    }
    return inst
  }
  Object.defineProperty(FakeDate, "name", { value: "Date", configurable: true })
  FakeDate.prototype = OriginalDate.prototype
  Object.setPrototypeOf(FakeDate, OriginalDate)
  Object.defineProperty(FakeDate, "now", {
    value: () => Math.floor(getWallTime()),
    writable: true,
    enumerable: false,
    configurable: true
  })
  Object.defineProperty(FakeDate, "parse", {
    value: OriginalDate.parse,
    writable: true,
    enumerable: false,
    configurable: true
  })
  Object.defineProperty(FakeDate, "UTC", {
    value: OriginalDate.UTC,
    writable: true,
    enumerable: false,
    configurable: true
  })
  try {
    Object.defineProperty(OriginalDate.prototype, "constructor", {
      value: FakeDate,
      writable: true,
      enumerable: false,
      configurable: true
    })
  } catch {
    // ignore non-configurable constructor
  }

  const fakeSetTimeout = (callback: any, delay?: any, ...args: Array<any>): number => {
    const id = nextTimerId++
    const d = normalizeDelay(delay)
    const entry: TimerEntry = {
      id,
      seq: nextSeq++,
      kind: "timeout",
      callback,
      args,
      dueAt: getMonotonicNow() + d,
      interval: 0,
      nativeHandle: undefined,
      nativeIsRaf: false
    }
    timers.set(id, entry)
    armEntryNative(entry)
    return id
  }

  const fakeClearTimeout = (id?: any): void => {
    const numId = Number(id)
    const entry = timers.get(numId)
    if (entry !== undefined) {
      clearEntryNative(entry)
      timers.delete(numId)
    } else if (Number.isFinite(numId) && numId > 0 && numId < FAKE_ID_BASE) {
      nativeClearTimeout(numId)
    }
  }

  const fakeSetInterval = (callback: any, delay?: any, ...args: Array<any>): number => {
    const id = nextTimerId++
    const d = Math.max(normalizeDelay(delay), 1)
    const entry: TimerEntry = {
      id,
      seq: nextSeq++,
      kind: "interval",
      callback,
      args,
      dueAt: getMonotonicNow() + d,
      interval: d,
      nativeHandle: undefined,
      nativeIsRaf: false
    }
    timers.set(id, entry)
    armEntryNative(entry)
    return id
  }

  const fakeClearInterval = (id?: any): void => {
    fakeClearTimeout(id)
  }

  const fakeRequestAnimationFrame = (callback: any): number => {
    const id = nextRafId++
    const entry: TimerEntry = {
      id,
      seq: nextSeq++,
      kind: "raf",
      callback,
      args: [],
      dueAt: getMonotonicNow() + RAF_STEP_MS,
      interval: 0,
      nativeHandle: undefined,
      nativeIsRaf: false
    }
    rafTimers.set(id, entry)
    armEntryNative(entry)
    return id
  }

  const fakeCancelAnimationFrame = (id?: any): void => {
    const numId = Number(id)
    const entry = rafTimers.get(numId)
    if (entry !== undefined) {
      clearEntryNative(entry)
      rafTimers.delete(numId)
    } else if (nativeCancelRaf !== undefined && Number.isFinite(numId) && numId > 0 && numId < FAKE_ID_BASE) {
      nativeCancelRaf(numId)
    }
  }

  const assignGlobal = (key: string, value: unknown): void => {
    Object.defineProperty(g, key, {
      value,
      configurable: true,
      writable: true,
      enumerable: savedGlobalDescs[key]?.enumerable ?? (key !== "Date")
    })
  }

  assignGlobal("Date", FakeDate)
  assignGlobal("setTimeout", fakeSetTimeout)
  assignGlobal("clearTimeout", fakeClearTimeout)
  assignGlobal("setInterval", fakeSetInterval)
  assignGlobal("clearInterval", fakeClearInterval)
  if (hasRaf) assignGlobal("requestAnimationFrame", fakeRequestAnimationFrame)
  if (hasCancelRaf) assignGlobal("cancelAnimationFrame", fakeCancelAnimationFrame)

  if (nativePerf !== undefined) {
    try {
      Object.defineProperty(nativePerf, "now", {
        value: () => getMonotonicNow(),
        configurable: true,
        writable: true
      })
    } catch {
      // ignore non-configurable performance.now
    }
    try {
      Object.defineProperty(nativePerf, "timeOrigin", {
        get: () => perfOrigin,
        configurable: true
      })
    } catch {
      // ignore non-configurable performance.timeOrigin
    }
  }

  const controller = {
    get generation() {
      return generation
    },
    getState,
    sync(next: BrowserClockConfig): BrowserClockSnapshot {
      if (generation >= next.generation) return getState()
      const currentMono = getMonotonicNow()
      advanceToken += 1
      advancing = false
      generation = next.generation
      mode = next.mode
      baseRealPerf = nativePerfNow()
      baseMonotonic = Math.max(currentMono, next.monotonicTime)
      baseWallTime = next.fromInitScript && next.mode === "running"
        ? nativeDateNow() + next.wallOffsetMs
        : next.wallTime
      fixedWallTime = next.wallTime
      perfOrigin = baseWallTime - baseMonotonic
      if (mode === "paused") {
        disarmAllNative()
      } else {
        armAllNative()
      }
      return getState()
    },
    pause(nextGen: number): BrowserClockSnapshot {
      if (generation >= nextGen) return getState()
      snapshotClock()
      advanceToken += 1
      advancing = false
      generation = nextGen
      mode = "paused"
      disarmAllNative()
      return getState()
    },
    async pauseAt(targetWallTime: number, nextGen: number): Promise<BrowserClockSnapshot> {
      if (generation >= nextGen) return getState()
      snapshotClock()
      const prevGen = generation
      const prevMode = mode
      const prevBaseMonotonic = baseMonotonic
      const prevBaseWallTime = baseWallTime
      const prevFixedWallTime = fixedWallTime
      const prevPerfOrigin = perfOrigin
      advanceToken += 1
      advancing = false
      generation = nextGen
      const currentWall = baseWallTime
      mode = "paused"
      if (targetWallTime > currentWall) {
        try {
          await advanceOrdered(targetWallTime - currentWall, true)
        } catch (err) {
          generation = prevGen
          mode = prevMode
          baseMonotonic = prevBaseMonotonic
          baseWallTime = prevBaseWallTime
          fixedWallTime = prevFixedWallTime
          perfOrigin = prevPerfOrigin
          baseRealPerf = nativePerfNow()
          if (prevMode !== "paused") {
            armAllNative()
          }
          throw err
        }
      } else {
        baseWallTime = targetWallTime
        fixedWallTime = targetWallTime
        perfOrigin = baseWallTime - baseMonotonic
        disarmAllNative()
      }
      return getState()
    },
    resume(nextGen: number): BrowserClockSnapshot {
      if (generation >= nextGen) return getState()
      snapshotClock()
      advanceToken += 1
      advancing = false
      generation = nextGen
      mode = "running"
      perfOrigin = baseWallTime - baseMonotonic
      armAllNative()
      return getState()
    },
    async adjust(deltaMs: number, nextGen: number): Promise<BrowserClockSnapshot> {
      if (generation >= nextGen) return getState()
      generation = nextGen
      await advanceOrdered(deltaMs, mode !== "fixed")
      return getState()
    },
    async fastForward(deltaMs: number, nextGen: number): Promise<BrowserClockSnapshot> {
      if (generation >= nextGen) return getState()
      generation = nextGen
      await advanceFastForward(deltaMs, mode !== "fixed")
      return getState()
    },
    async setTime(targetWallTime: number, nextGen: number): Promise<BrowserClockSnapshot> {
      if (generation >= nextGen) return getState()
      generation = nextGen
      const currentWall = getWallTime()
      if (targetWallTime >= currentWall) {
        if (mode === "fixed") {
          const startCancel = cancelCount
          await advanceOrdered(targetWallTime - currentWall, false)
          if (!uninstalled && generation === nextGen && cancelCount === startCancel) {
            baseWallTime = targetWallTime
            fixedWallTime = targetWallTime
            perfOrigin = baseWallTime - baseMonotonic
          }
        } else {
          await advanceOrdered(targetWallTime - currentWall, true)
        }
      } else {
        const wasAdvancing = advancing
        snapshotClock()
        advanceToken += 1
        advancing = false
        baseWallTime = targetWallTime
        fixedWallTime = targetWallTime
        perfOrigin = baseWallTime - baseMonotonic
        if (mode !== "paused" && wasAdvancing) {
          armAllNative()
        }
      }
      return getState()
    },
    setSystemTime(targetWallTime: number, nextGen: number): BrowserClockSnapshot {
      if (generation >= nextGen) return getState()
      const wasAdvancing = advancing
      snapshotClock()
      advanceToken += 1
      advancing = false
      generation = nextGen
      baseWallTime = targetWallTime
      fixedWallTime = targetWallTime
      if (mode === "fixed") {
        mode = "running"
      }
      perfOrigin = baseWallTime - baseMonotonic
      if (mode !== "paused" && wasAdvancing) {
        armAllNative()
      }
      return getState()
    },
    setFixedTime(targetWallTime: number, nextGen: number): BrowserClockSnapshot {
      if (generation >= nextGen) return getState()
      const wasPaused = mode === "paused"
      const wasAdvancing = advancing
      snapshotClock()
      advanceToken += 1
      advancing = false
      generation = nextGen
      mode = "fixed"
      baseWallTime = targetWallTime
      fixedWallTime = targetWallTime
      perfOrigin = baseWallTime - baseMonotonic
      if (wasPaused || wasAdvancing) {
        armAllNative()
      }
      return getState()
    },
    cancelAdvance(): BrowserClockSnapshot {
      advanceToken += 1
      cancelCount += 1
      if (advancing) {
        advancing = false
        baseRealPerf = nativePerfNow()
        if (mode !== "paused") {
          armAllNative()
        }
      }
      return getState()
    },
    uninstall(): void {
      uninstalled = true
      advanceToken += 1
      advancing = false
      disarmAllNative()
      timers.clear()
      rafTimers.clear()
      if (flushChannel !== undefined) {
        try {
          flushChannel.port1.close()
          flushChannel.port2.close()
        } catch {
          // ignore
        }
        flushChannel = undefined
      }
      while (flushQueue.length > 0) {
        flushQueue.shift()!()
      }

      const restoreGlobal = (key: string, desc: PropertyDescriptor | undefined): void => {
        if (desc !== undefined) {
          Object.defineProperty(g, key, desc)
        } else {
          delete g[key]
        }
      }
      restoreGlobal("Date", savedGlobalDescs.Date)
      restoreGlobal("setTimeout", savedGlobalDescs.setTimeout)
      restoreGlobal("clearTimeout", savedGlobalDescs.clearTimeout)
      restoreGlobal("setInterval", savedGlobalDescs.setInterval)
      restoreGlobal("clearInterval", savedGlobalDescs.clearInterval)
      if (hasRaf) restoreGlobal("requestAnimationFrame", savedGlobalDescs.requestAnimationFrame)
      if (hasCancelRaf) restoreGlobal("cancelAnimationFrame", savedGlobalDescs.cancelAnimationFrame)

      try {
        if (dateProtoCtorDesc !== undefined) {
          Object.defineProperty(OriginalDate.prototype, "constructor", dateProtoCtorDesc)
        } else {
          delete (OriginalDate.prototype as any).constructor
        }
      } catch {
        // ignore
      }

      if (nativePerf !== undefined) {
        try {
          if (perfNowOwnDesc !== undefined) {
            Object.defineProperty(nativePerf, "now", perfNowOwnDesc)
          } else {
            delete nativePerf.now
          }
        } catch {
          // ignore
        }
        try {
          if (perfOriginOwnDesc !== undefined) {
            Object.defineProperty(nativePerf, "timeOrigin", perfOriginOwnDesc)
          } else {
            delete nativePerf.timeOrigin
          }
        } catch {
          // ignore
        }
      }

      delete g[CONTROLLER_KEY]
      delete g[NATIVE_KEY]
    }
  }

  Object.defineProperty(g, CONTROLLER_KEY, {
    value: controller,
    configurable: true,
    enumerable: false,
    writable: true
  })

  return getState()
}

/**
 * Dispatches a clock command inside a browser frame realm.
 * Must remain completely self-contained.
 */
function browserClockInvoke(
  command: BrowserClockCommand
): BrowserClockSnapshot | null | Promise<BrowserClockSnapshot | null> {
  const g = globalThis as any
  const controller = g[Symbol.for("kurogo/clock/controller")]
  if (controller === undefined) return null
  switch (command._tag) {
    case "GetState":
      return controller.getState()
    case "Pause":
      return controller.pause(command.generation)
    case "PauseAt":
      return controller.pauseAt(command.targetWallTime, command.generation)
    case "Resume":
      return controller.resume(command.generation)
    case "Adjust":
      return controller.adjust(command.deltaMs, command.generation)
    case "FastForward":
      return controller.fastForward(command.deltaMs, command.generation)
    case "SetTime":
      return controller.setTime(command.targetWallTime, command.generation)
    case "SetSystemTime":
      return controller.setSystemTime(command.targetWallTime, command.generation)
    case "SetFixedTime":
      return controller.setFixedTime(command.targetWallTime, command.generation)
    case "CancelAdvance":
      return controller.cancelAdvance()
    case "Uninstall":
      controller.uninstall()
      return null
  }
}

// ---------------------------------------------------------------------------
// Host-side per-Page clock controller
// ---------------------------------------------------------------------------

interface ClockInstallation {
  readonly id: number
  snapshot: BrowserClockSnapshot
  capturedAtHostMs: number
}

const extrapolateSnapshot = (entry: ClockInstallation): BrowserClockSnapshot => {
  const s = entry.snapshot
  if (s.mode === "paused") return s
  const nowHost = Date.now()
  const elapsed = Math.max(0, nowHost - entry.capturedAtHostMs)
  if (s.mode === "running") {
    return {
      ...s,
      wallTime: nowHost + s.wallOffsetMs,
      monotonicTime: s.monotonicTime + elapsed
    }
  }
  return {
    ...s,
    monotonicTime: s.monotonicTime + elapsed
  }
}

interface PageClockController {
  readonly isInstalled: () => boolean
  readonly install: (
    options?: ClockOptions | undefined
  ) => Effect.Effect<void, BrowserError.BrowserError, Scope.Scope>
  readonly pause: Effect.Effect<void, BrowserError.BrowserError>
  readonly pauseAt: (time: TimeInput) => Effect.Effect<void, BrowserError.BrowserError>
  readonly resume: Effect.Effect<void, BrowserError.BrowserError>
  readonly adjust: (duration: Duration.Input) => Effect.Effect<void, BrowserError.BrowserError>
  readonly fastForward: (duration: Duration.Input) => Effect.Effect<void, BrowserError.BrowserError>
  readonly setTime: (time: TimeInput) => Effect.Effect<void, BrowserError.BrowserError>
  readonly setSystemTime: (time: TimeInput) => Effect.Effect<void, BrowserError.BrowserError>
  readonly setFixedTime: (time: TimeInput) => Effect.Effect<void, BrowserError.BrowserError>
  readonly state: Effect.Effect<ClockState, BrowserError.BrowserError>
  readonly currentTimeMillis: Effect.Effect<number, BrowserError.BrowserError>
}

const pageClocks = new WeakMap<InternalDrivers.PageDriver, PageClockController>()

const notInstalledError = (): BrowserError.BrowserError =>
  InternalErrors.fromReason(
    new BrowserError.EvaluationError({
      text:
        "Browser clock is not installed on this page. Install it first with BrowserClock.install, BrowserClock.layer, or BrowserClock.withClock."
    })
  )

const toInitConfig = (
  generation: number,
  snapshot: BrowserClockSnapshot,
  fromInitScript: boolean
): BrowserClockConfig => ({
  generation,
  mode: snapshot.mode,
  wallTime: snapshot.wallTime,
  wallOffsetMs: snapshot.wallOffsetMs,
  monotonicTime: snapshot.monotonicTime,
  fromInitScript
})

const BROWSER_CLOCK_INSTALL_SOURCE = browserClockInstall.toString()

const formatClockInitScript = (config: BrowserClockConfig): string =>
  `;(() => { ${InternalJs.BUNDLER_NAME_GUARD} (${BROWSER_CLOCK_INSTALL_SOURCE})(${JSON.stringify(config)}); })();`

const makePageClockController = (pageDriver: InternalDrivers.PageDriver): PageClockController => {
  const semaphore = Semaphore.makeUnsafe(1)
  const stack: Array<ClockInstallation> = []
  let generation = 0
  let nextInstallId = 1

  const activeTop = (): ClockInstallation | undefined => stack.length > 0 ? stack[stack.length - 1] : undefined

  const replaceInitScript = (
    config: BrowserClockConfig
  ): Effect.Effect<void, BrowserError.BrowserError> => pageDriver.setClockInitScript(formatClockInitScript(config))

  const closeActiveInitScript: Effect.Effect<void> = Effect.uninterruptible(
    Effect.suspend(() => pageDriver.setClockInitScript(undefined).pipe(Effect.ignore))
  )

  const readLiveMainSnapshot: Effect.Effect<BrowserClockSnapshot | undefined> = InternalDrivers.getFrameDriver(
    pageDriver.mainFrame
  ).evaluate(browserClockInvoke, { _tag: "GetState" }).pipe(
    Effect.map((res) => isBrowserClockSnapshot(res) ? res : undefined),
    Effect.orElseSucceed(() => undefined)
  )

  const evaluateInstallOnAllFrames = Effect.fnUntraced(function*(
    config: BrowserClockConfig
  ): Effect.fn.Return<BrowserClockSnapshot | undefined, BrowserError.BrowserError> {
    const mainFrameDriver = InternalDrivers.getFrameDriver(pageDriver.mainFrame)
    const frames = yield* pageDriver.frames.pipe(Effect.orElseSucceed(() => [pageDriver.mainFrame]))
    const childFrameDrivers = frames
      .map(InternalDrivers.getFrameDriver)
      .filter((f) => f.id !== mainFrameDriver.id)

    const mainResult = yield* mainFrameDriver.evaluate(browserClockInstall, config)
    if (childFrameDrivers.length > 0) {
      yield* Effect.forEach(
        childFrameDrivers,
        (frame) => frame.evaluate(browserClockInstall, config).pipe(Effect.ignore),
        { concurrency: "unbounded", discard: true }
      )
    }
    return isBrowserClockSnapshot(mainResult) ? mainResult : undefined
  })

  const evaluateCommandOnAllFrames = Effect.fnUntraced(function*(
    command: BrowserClockCommand,
    fallbackInstallConfig?: BrowserClockConfig | undefined
  ): Effect.fn.Return<BrowserClockSnapshot | undefined, BrowserError.BrowserError> {
    const mainFrameDriver = InternalDrivers.getFrameDriver(pageDriver.mainFrame)
    const frames = yield* pageDriver.frames.pipe(Effect.orElseSucceed(() => [pageDriver.mainFrame]))
    const childFrameDrivers = frames
      .map(InternalDrivers.getFrameDriver)
      .filter((f) => f.id !== mainFrameDriver.id)

    const runOnFrame = (
      frameDriver: InternalDrivers.FrameDriver,
      isMain: boolean
    ): Effect.Effect<unknown, BrowserError.BrowserError> =>
      frameDriver.evaluate(browserClockInvoke, command).pipe(
        Effect.flatMap((res) => {
          if (res === null && fallbackInstallConfig !== undefined && command._tag !== "Uninstall") {
            return frameDriver.evaluate(browserClockInstall, fallbackInstallConfig).pipe(
              Effect.andThen(frameDriver.evaluate(browserClockInvoke, command))
            )
          }
          return Effect.succeed(res)
        }),
        (eff) => isMain ? eff : eff.pipe(Effect.orElseSucceed(() => null))
      )

    const [mainResult] = yield* Effect.all(
      [
        runOnFrame(mainFrameDriver, true),
        ...childFrameDrivers.map((f) => runOnFrame(f, false))
      ],
      { concurrency: "unbounded" }
    )
    return isBrowserClockSnapshot(mainResult) ? mainResult : undefined
  })

  const uninstallOnAllFrames: Effect.Effect<void> = Effect.gen(function*() {
    const frames = yield* pageDriver.frames.pipe(Effect.orElseSucceed(() => [pageDriver.mainFrame]))
    yield* Effect.forEach(
      frames,
      (frame) =>
        InternalDrivers.getFrameDriver(frame).evaluate(browserClockInvoke, { _tag: "Uninstall" }).pipe(Effect.ignore),
      { concurrency: "unbounded", discard: true }
    )
  })

  const releaseInstallation = (entry: ClockInstallation): Effect.Effect<void> =>
    semaphore.withPermits(1)(
      Effect.gen(function*() {
        const idx = stack.findIndex((item) => item.id === entry.id)
        if (idx === -1) return
        const wasTop = idx === stack.length - 1
        stack.splice(idx, 1)
        if (!wasTop) return

        const restored = activeTop()
        if (restored === undefined) {
          yield* closeActiveInitScript
          yield* uninstallOnAllFrames
        } else {
          const liveBeforeRestore = yield* readLiveMainSnapshot
          const continuousMonotonic = liveBeforeRestore !== undefined
            ? Math.max(liveBeforeRestore.monotonicTime, restored.snapshot.monotonicTime)
            : restored.snapshot.monotonicTime
          const restoredSnapshot: BrowserClockSnapshot = {
            ...restored.snapshot,
            monotonicTime: continuousMonotonic
          }
          const restoreGen = ++generation
          yield* replaceInitScript(toInitConfig(restoreGen, restoredSnapshot, true)).pipe(Effect.ignore)
          const observed = yield* evaluateInstallOnAllFrames(
            toInitConfig(restoreGen, restoredSnapshot, restoredSnapshot.mode === "running")
          ).pipe(Effect.orElseSucceed(() => undefined))
          restored.snapshot = observed ?? restoredSnapshot
          restored.capturedAtHostMs = Date.now()
        }
      })
    )

  /** Caller MUST hold `semaphore` permit! Returns newly pushed installation entry for `acquireRelease`. */
  const installLocked = Effect.fnUntraced(function*(
    options?: ClockOptions | undefined
  ): Effect.fn.Return<ClockInstallation, BrowserError.BrowserError> {
    const nowHost = Date.now()
    const initialWallTime = options?.time !== undefined
      ? yield* parseTimeInput(options.time)
      : nowHost
    const mode: ClockMode = options?.mode ?? "paused"

    const previousTop = activeTop()
    if (previousTop !== undefined) {
      const liveOuter = yield* readLiveMainSnapshot
      if (liveOuter !== undefined) {
        previousTop.snapshot = liveOuter
        previousTop.capturedAtHostMs = Date.now()
      }
    }

    const initialMonotonic = previousTop !== undefined ? extrapolateSnapshot(previousTop).monotonicTime : 0
    const snapshot: BrowserClockSnapshot = {
      mode,
      wallTime: initialWallTime,
      wallOffsetMs: initialWallTime - nowHost,
      monotonicTime: initialMonotonic,
      pendingTimerCount: 0
    }
    const nextGen = ++generation
    const initConfig = toInitConfig(nextGen, snapshot, true)
    const liveConfig = toInitConfig(nextGen, snapshot, false)

    yield* replaceInitScript(initConfig)
    const observed = yield* evaluateInstallOnAllFrames(liveConfig).pipe(
      Effect.onError(() => {
        if (previousTop !== undefined) {
          const rollbackGen = ++generation
          return replaceInitScript(toInitConfig(rollbackGen, extrapolateSnapshot(previousTop), true)).pipe(
            Effect.ignore
          )
        }
        return closeActiveInitScript
      })
    )

    const finalSnapshot = observed ?? snapshot
    if (
      mode === "running" &&
      observed !== undefined &&
      Math.abs(observed.wallOffsetMs - snapshot.wallOffsetMs) > 1
    ) {
      const skewGen = ++generation
      yield* replaceInitScript(toInitConfig(skewGen, finalSnapshot, true)).pipe(Effect.ignore)
    }

    const entry: ClockInstallation = {
      id: nextInstallId++,
      snapshot: finalSnapshot,
      capturedAtHostMs: Date.now()
    }
    stack.push(entry)
    return entry
  })

  const install = (
    options?: ClockOptions | undefined
  ): Effect.Effect<void, BrowserError.BrowserError, Scope.Scope> =>
    Effect.acquireRelease(
      semaphore.withPermits(1)(installLocked(options)),
      releaseInstallation
    ).pipe(Effect.asVoid)

  type MutationBuilder = (
    current: BrowserClockSnapshot,
    nextGen: number
  ) => {
    readonly command: BrowserClockCommand
    readonly projected: BrowserClockSnapshot
  }

  /** Caller MUST hold `semaphore` permit! */
  const runMutationLocked = Effect.fnUntraced(function*(
    build: MutationBuilder
  ): Effect.fn.Return<void, BrowserError.BrowserError> {
    const top = activeTop()
    if (top === undefined) {
      return yield* Effect.fail(notInstalledError())
    }
    const estimatedPrev = extrapolateSnapshot(top)
    const nextGen = ++generation
    const { command, projected } = build(estimatedPrev, nextGen)

    yield* replaceInitScript(toInitConfig(nextGen, projected, true))

    const isAdvancingCommand = command._tag === "Adjust" ||
      command._tag === "FastForward" ||
      command._tag === "SetTime" ||
      command._tag === "PauseAt"

    const observed = yield* evaluateCommandOnAllFrames(
      command,
      toInitConfig(nextGen - 1, estimatedPrev, estimatedPrev.mode === "running")
    ).pipe(
      Effect.onError((cause) =>
        Effect.gen(function*() {
          const error = Cause.findErrorOption(cause)
          const isTimeout = Option.isSome(error) && error.value.reason._tag === "TimeoutError"
          const isInterrupted = Cause.hasInterruptsOnly(cause)
          if (isAdvancingCommand && (isInterrupted || isTimeout)) {
            yield* evaluateCommandOnAllFrames({ _tag: "CancelAdvance" }).pipe(
              Effect.timeoutOption("2 seconds"),
              Effect.ignore
            )
          }
          const isTransient = Option.isSome(error) && InternalErrors.isTransientEvaluationError(error.value)
          if (isTransient) {
            const rollbackGen = ++generation
            yield* replaceInitScript(toInitConfig(rollbackGen, estimatedPrev, true)).pipe(Effect.ignore)
            return
          }
          const live = yield* readLiveMainSnapshot
          if (live !== undefined) {
            top.snapshot = live
            top.capturedAtHostMs = Date.now()
          }
          const recovered = live ?? estimatedPrev
          const rollbackGen = ++generation
          yield* replaceInitScript(toInitConfig(rollbackGen, recovered, true)).pipe(Effect.ignore)
        })
      )
    )

    const finalSnapshot = observed ?? projected
    top.snapshot = finalSnapshot
    top.capturedAtHostMs = Date.now()

    if (
      observed !== undefined &&
      (observed.mode !== projected.mode ||
        Math.abs(observed.wallTime - projected.wallTime) > (observed.mode === "running" ? 10 : 1) ||
        Math.abs(observed.monotonicTime - projected.monotonicTime) > (observed.mode === "paused" ? 1 : 10) ||
        (observed.mode === "running" && Math.abs(observed.wallOffsetMs - projected.wallOffsetMs) > 10))
    ) {
      const syncGen = ++generation
      yield* replaceInitScript(toInitConfig(syncGen, finalSnapshot, true)).pipe(
        Effect.catch((error) => error.reason._tag === "ClosedError" ? Effect.void : Effect.fail(error))
      )
    }
  })

  const runMutation = (build: MutationBuilder): Effect.Effect<void, BrowserError.BrowserError> =>
    semaphore.withPermits(1)(runMutationLocked(build))

  const buildPause: MutationBuilder = (current, nextGen) => ({
    command: { _tag: "Pause", generation: nextGen },
    projected: { ...current, mode: "paused" }
  })

  const buildPauseAt = (targetWallTime: number): MutationBuilder => (current, nextGen) => {
    const delta = Math.max(0, targetWallTime - current.wallTime)
    const nowHost = Date.now()
    return {
      command: { _tag: "PauseAt", targetWallTime, generation: nextGen },
      projected: {
        mode: "paused",
        wallTime: targetWallTime,
        wallOffsetMs: targetWallTime - nowHost,
        monotonicTime: current.monotonicTime + delta,
        pendingTimerCount: current.pendingTimerCount
      }
    }
  }

  const buildSetSystemTime = (targetWallTime: number): MutationBuilder => (current, nextGen) => ({
    command: { _tag: "SetSystemTime", targetWallTime, generation: nextGen },
    projected: {
      mode: current.mode === "fixed" ? "running" : current.mode,
      wallTime: targetWallTime,
      wallOffsetMs: targetWallTime - Date.now(),
      monotonicTime: current.monotonicTime,
      pendingTimerCount: current.pendingTimerCount
    }
  })

  const buildSetFixedTime = (targetWallTime: number): MutationBuilder => (current, nextGen) => ({
    command: { _tag: "SetFixedTime", targetWallTime, generation: nextGen },
    projected: {
      mode: "fixed",
      wallTime: targetWallTime,
      wallOffsetMs: targetWallTime - Date.now(),
      monotonicTime: current.monotonicTime,
      pendingTimerCount: current.pendingTimerCount
    }
  })

  const pause: Effect.Effect<void, BrowserError.BrowserError> = runMutation(buildPause)

  const pauseAt = (time: TimeInput): Effect.Effect<void, BrowserError.BrowserError> =>
    Effect.flatMap(parseTimeInput(time), (targetWallTime) => runMutation(buildPauseAt(targetWallTime)))

  const resume: Effect.Effect<void, BrowserError.BrowserError> = runMutation((current, nextGen) => ({
    command: { _tag: "Resume", generation: nextGen },
    projected: { ...current, mode: "running", wallOffsetMs: current.wallTime - Date.now() }
  }))

  const adjust = (duration: Duration.Input): Effect.Effect<void, BrowserError.BrowserError> =>
    Effect.flatMap(
      parseDurationMillis(duration, "BrowserClock.adjust"),
      (deltaMs) =>
        runMutation((current, nextGen) => {
          const nextWall = current.mode === "fixed" ? current.wallTime : current.wallTime + deltaMs
          return {
            command: { _tag: "Adjust", deltaMs, generation: nextGen },
            projected: {
              mode: current.mode,
              wallTime: nextWall,
              wallOffsetMs: current.mode === "fixed" ? current.wallOffsetMs : current.wallOffsetMs + deltaMs,
              monotonicTime: current.monotonicTime + deltaMs,
              pendingTimerCount: current.pendingTimerCount
            }
          }
        })
    )

  const fastForward = (duration: Duration.Input): Effect.Effect<void, BrowserError.BrowserError> =>
    Effect.flatMap(
      parseDurationMillis(duration, "BrowserClock.fastForward"),
      (deltaMs) =>
        runMutation((current, nextGen) => {
          const nextWall = current.mode === "fixed" ? current.wallTime : current.wallTime + deltaMs
          return {
            command: { _tag: "FastForward", deltaMs, generation: nextGen },
            projected: {
              mode: current.mode,
              wallTime: nextWall,
              wallOffsetMs: current.mode === "fixed" ? current.wallOffsetMs : current.wallOffsetMs + deltaMs,
              monotonicTime: current.monotonicTime + deltaMs,
              pendingTimerCount: current.pendingTimerCount
            }
          }
        })
    )

  const setTime = (time: TimeInput): Effect.Effect<void, BrowserError.BrowserError> =>
    Effect.flatMap(parseTimeInput(time), (targetWallTime) =>
      runMutation((current, nextGen) => {
        const delta = Math.max(0, targetWallTime - current.wallTime)
        const nowHost = Date.now()
        return {
          command: { _tag: "SetTime", targetWallTime, generation: nextGen },
          projected: {
            mode: current.mode,
            wallTime: targetWallTime,
            wallOffsetMs: targetWallTime - nowHost,
            monotonicTime: current.monotonicTime + delta,
            pendingTimerCount: current.pendingTimerCount
          }
        }
      }))

  const setSystemTime = (time: TimeInput): Effect.Effect<void, BrowserError.BrowserError> =>
    Effect.flatMap(parseTimeInput(time), (targetWallTime) => runMutation(buildSetSystemTime(targetWallTime)))

  const setFixedTime = (time: TimeInput): Effect.Effect<void, BrowserError.BrowserError> =>
    Effect.flatMap(parseTimeInput(time), (targetWallTime) => runMutation(buildSetFixedTime(targetWallTime)))

  const state: Effect.Effect<ClockState, BrowserError.BrowserError> = semaphore.withPermits(1)(
    Effect.gen(function*() {
      const top = activeTop()
      if (top === undefined) {
        return yield* Effect.fail(notInstalledError())
      }
      const mainFrameDriver = InternalDrivers.getFrameDriver(pageDriver.mainFrame)
      const res = yield* mainFrameDriver.evaluate(browserClockInvoke, { _tag: "GetState" })
      const snapshot = isBrowserClockSnapshot(res) ? res : extrapolateSnapshot(top)
      top.snapshot = snapshot
      top.capturedAtHostMs = Date.now()
      return {
        mode: snapshot.mode,
        currentTimeMillis: Math.floor(snapshot.wallTime),
        pendingTimerCount: snapshot.pendingTimerCount
      }
    })
  )

  const currentTimeMillis: Effect.Effect<number, BrowserError.BrowserError> = Effect.map(
    state,
    (s) => s.currentTimeMillis
  )

  return {
    isInstalled: () => stack.length > 0,
    install,
    pause,
    pauseAt,
    resume,
    adjust,
    fastForward,
    setTime,
    setSystemTime,
    setFixedTime,
    state,
    currentTimeMillis
  }
}

/** @internal */
export const getPageClock = (page: Page.Page): PageClockController => {
  const driver = InternalDrivers.getPageDriver(page)
  let controller = pageClocks.get(driver)
  if (controller === undefined) {
    controller = makePageClockController(driver)
    pageClocks.set(driver, controller)
  }
  return controller
}
