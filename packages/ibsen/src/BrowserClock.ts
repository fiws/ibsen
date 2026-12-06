/**
 * Deterministic, protocol-agnostic browser clock control for `Date`,
 * `performance.now`, `setTimeout`, `setInterval`, and `requestAnimationFrame`.
 *
 * Install a scoped fake clock on the ambient {@link Page.Page} with
 * {@link layer}, {@link withClock}, or {@link install}, then drive browser time
 * deterministically with {@link adjust}, {@link fastForward}, {@link setTime},
 * {@link pause}, {@link pauseAt}, {@link resume}, {@link setSystemTime}, and
 * {@link setFixedTime}. Native browser timers and `Date` are automatically
 * restored when the owning `Scope` closes, and internal `ibsen`
 * waiting helpers (`Locator.waitFor`, `Page.waitForFunction`) keep using
 * unpatched native timers so paused clocks never deadlock automation.
 *
 * @stability experimental
 * @since 4.1.6
 */
import type * as DateTime from "effect/DateTime"
import type * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Function from "effect/Function"
import * as Layer from "effect/Layer"
import type * as Scope from "effect/Scope"
import type * as BrowserError from "./BrowserError.ts"
import * as InternalClock from "./internal/clock.ts"
import * as InternalDrivers from "./internal/drivers.ts"
import * as InternalServices from "./internal/services.ts"
import * as InternalStoryRecorder from "./internal/storyRecorder.ts"
import type * as Page from "./Page.ts"

/**
 * Operating mode of an installed browser clock.
 *
 * **Details**
 *
 * - `"paused"` — freezes `Date`, `performance.now`, and all timers until driven
 *   manually or resumed.
 * - `"running"` — ticks `Date`, `performance.now`, and timers in real time
 *   starting from the configured timestamp while still supporting manual jumps.
 * - `"fixed"` — freezes `Date` at a fixed timestamp while leaving
 *   `performance.now` and timers ticking in real time.
 *
 * @see {@link ClockOptions} for configuring initial clock mode
 * @see {@link ClockState} for inspecting the active clock mode
 *
 * @stability experimental
 * @category models
 * @since 4.1.6
 */
export type ClockMode = "paused" | "running" | "fixed"

/**
 * Timestamp input accepted by browser clock APIs — any `DateTime.DateTime.Input`
 * (including `DateTime.DateTime`, `Date`, epoch milliseconds, date strings,
 * `DateTime.Instant`, and `Partial<DateTime.Parts>`).
 *
 * @stability experimental
 * @category models
 * @since 4.1.6
 */
export type TimeInput = DateTime.DateTime.Input

/**
 * Initial configuration accepted by {@link install}, {@link layer}, and
 * {@link withClock}.
 *
 * @see {@link ClockMode} for available clock modes
 * @see {@link TimeInput} for supported timestamp formats
 *
 * @stability experimental
 * @category models
 * @since 4.1.6
 */
export interface ClockOptions {
  /** Initial wall-clock timestamp. Defaults to the current host time when installed. */
  readonly time?: TimeInput | undefined
  /** Initial operating mode (`"paused"`, `"running"`, or `"fixed"`). Defaults to `"paused"`. */
  readonly mode?: ClockMode | undefined
}

/**
 * Snapshot of an installed browser clock's current state returned by
 * {@link state}.
 *
 * @see {@link state} to inspect the active page clock
 *
 * @stability experimental
 * @category models
 * @since 4.1.6
 */
export interface ClockState {
  readonly mode: ClockMode
  readonly currentTimeMillis: number
  readonly pendingTimerCount: number
}

/**
 * Installs a controllable fake clock on the ambient {@link Page.Page} for the
 * lifetime of the current `Scope`.
 *
 * **When to use**
 *
 * Use when you already have a `Scope` (such as inside `@effect/vitest`'s
 * `it.effect` or `Effect.scoped`) and want full deterministic control over
 * browser `Date`, `performance.now`, `setTimeout`, `setInterval`, and
 * `requestAnimationFrame` before navigating (`Page.goto` / `Page.setContent`).
 *
 * **Details**
 *
 * Registers an init script so subsequent navigations, reloads, and same-process
 * iframes inherit the latest virtual clock state before document scripts run,
 * and immediately patches any already-loaded frames on the page. Nested
 * installations shadow outer ones and restore the outer clock when the inner
 * `Scope` closes; closing the outermost `Scope` restores native browser timers
 * and `Date`.
 *
 * **Gotchas**
 *
 * - Defaults to `mode: "paused"` at the current host wall-clock timestamp so
 *   `Date.now()` and timers do not drift during page load. Pass
 *   `{ mode: "running" }` if page initialization requires real-time timers.
 * - Page-scoped clocks always execute ahead of page-level init scripts
 *   (`Page.layerInitScript`, `Page.withInitScript`),
 *   but context-level `BrowserContext.layerInitScript` / `BrowserContext.withInitScript`
 *   scripts may run before updated clock preambles on subsequent reloads.
 * - Fails with {@link BrowserError.EvaluationError} if `options.time` is not a
 *   valid finite timestamp within the ECMAScript `Date` range.
 *
 * @see {@link layer} for the `Layer` variant (compatible with `BrowserPool.withPageSetup`)
 * @see {@link withClock} for scoping a clock around a single `Effect`
 * @see {@link adjust} to advance virtual time and fire due timers in order
 *
 * @stability experimental
 * @category accessors
 * @since 4.1.6
 */
export const install = (
  options?: ClockOptions | undefined
): Effect.Effect<void, BrowserError.BrowserError, Page.Page | Scope.Scope> =>
  InternalStoryRecorder.withRecord(
    Effect.flatMap(InternalServices.Page, (page) => InternalClock.getPageClock(page).install(options)),
    () =>
      options?.time !== undefined
        ? `BrowserClock.install(${InternalClock.formatTimeInput(options.time)})`
        : "BrowserClock.install()"
  )

/**
 * Layer that installs a controllable fake clock on the ambient
 * {@link Page.Page} and restores native browser timers when the layer scope
 * closes.
 *
 * **When to use**
 *
 * Use with `BrowserPool.withPageSetup(BrowserClock.layer(...))` or
 * `Browser.withPageSetup(BrowserClock.layer(...))` to install a deterministic clock on
 * every checked-out page before navigation.
 *
 * @see {@link install} for the scoped `Effect` variant
 * @see {@link withClock} for scoping a clock around a single `Effect`
 *
 * @stability experimental
 * @category layers
 * @since 4.1.6
 */
export const layer = (
  options?: ClockOptions | undefined
): Layer.Layer<never, BrowserError.BrowserError, Page.Page> => Layer.effectDiscard(install(options))

/**
 * Installs a controllable fake clock on the ambient {@link Page.Page} for the
 * duration of `effect`, restoring native browser timers (or any outer clock
 * installation) when `effect` exits.
 *
 * **Example** (Testing a delayed toast deterministically)
 *
 * ```ts
 * import { BrowserClock, Locator, Page } from "ibsen"
 * import { Effect } from "effect"
 *
 * const program = Effect.gen(function*() {
 *   yield* Page.goto("http://localhost:3000/dashboard")
 *   yield* BrowserClock.adjust("5 minutes")
 *   yield* Locator.waitFor(Locator.text("Session expired"))
 * }).pipe(BrowserClock.withClock({ time: "2026-01-01T00:00:00Z" }))
 * ```
 *
 * @see {@link install} for the scoped `Effect` variant
 * @see {@link layer} for the `Layer` variant
 *
 * @stability experimental
 * @category combinators
 * @since 4.1.6
 */
export const withClock: {
  (
    options?: ClockOptions | undefined
  ): <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E | BrowserError.BrowserError, Page.Page | R>
  <A, E, R>(
    effect: Effect.Effect<A, E, R>,
    options?: ClockOptions | undefined
  ): Effect.Effect<A, E | BrowserError.BrowserError, Page.Page | R>
} = Function.dual(
  (args) => Effect.isEffect(args[0]),
  <A, E, R>(
    effect: Effect.Effect<A, E, R>,
    options?: ClockOptions | undefined
  ): Effect.Effect<A, E | BrowserError.BrowserError, Page.Page | R> =>
    InternalDrivers.withScopedRegistration(install(options), effect)
)

/**
 * Advances browser virtual time by `duration`, firing every due `setTimeout`,
 * `setInterval`, and `requestAnimationFrame` callback in strict chronological
 * order.
 *
 * **Details**
 *
 * Drains the microtask queue after each fired callback so `Promise.then` and
 * `async`/`await` continuations run at that callback's exact timestamp and any
 * newly scheduled timers falling within the remaining window also fire in order.
 * Updates the page's init script so subsequent navigations or reloads inherit
 * the new virtual time.
 *
 * **Gotchas**
 *
 * - Requires a clock to be installed on the ambient {@link Page.Page} (fails
 *   with {@link BrowserError.EvaluationError} otherwise).
 * - For long jumps over high-frequency intervals (such as jumping 1 hour over a
 *   1-second heartbeat), prefer {@link fastForward} so each interval fires at
 *   most once.
 *
 * @see {@link fastForward} to jump forward firing each pending timer at most once
 * @see {@link setTime} to advance to an absolute timestamp
 *
 * @stability experimental
 * @category accessors
 * @since 4.1.6
 */
export const adjust = (
  duration: Duration.Input
): Effect.Effect<void, BrowserError.BrowserError, Page.Page> =>
  InternalStoryRecorder.withRecord(
    Effect.flatMap(InternalServices.Page, (page) => InternalClock.getPageClock(page).adjust(duration)),
    () => `BrowserClock.adjust(${InternalClock.formatDurationLabel(duration)})`
  )

/**
 * Jumps browser virtual time forward by `duration`, firing each pending due
 * timer at most once.
 *
 * **When to use**
 *
 * Use when jumping across large intervals (minutes, hours, or days) on pages
 * that run frequent `setInterval` or `requestAnimationFrame` loops where firing
 * every intermediate tick would be unnecessary.
 *
 * **Details**
 *
 * Overdue intervals fire once at the target time and reschedule relative to the
 * new timestamp rather than firing for every missed period.
 *
 * @see {@link adjust} to fire every intermediate timer and interval tick in order
 *
 * @stability experimental
 * @category accessors
 * @since 4.1.6
 */
export const fastForward = (
  duration: Duration.Input
): Effect.Effect<void, BrowserError.BrowserError, Page.Page> =>
  InternalStoryRecorder.withRecord(
    Effect.flatMap(InternalServices.Page, (page) => InternalClock.getPageClock(page).fastForward(duration)),
    () => `BrowserClock.fastForward(${InternalClock.formatDurationLabel(duration)})`
  )

/**
 * Sets browser virtual time to `time`, firing any timers scheduled on or before
 * `time` in chronological order when moving forward.
 *
 * **Details**
 *
 * When `time` is earlier than the current clock time, wall-clock `Date` moves
 * backward to `time` without firing timers or moving monotonic
 * `performance.now()` backward.
 *
 * @see {@link adjust} to advance by a relative duration
 * @see {@link setSystemTime} to change `Date` without firing timers
 * @see {@link pauseAt} to advance to `time` and pause the clock
 *
 * @stability experimental
 * @category accessors
 * @since 4.1.6
 */
export const setTime = (
  time: TimeInput
): Effect.Effect<void, BrowserError.BrowserError, Page.Page> =>
  InternalStoryRecorder.withRecord(
    Effect.flatMap(InternalServices.Page, (page) => InternalClock.getPageClock(page).setTime(time)),
    () => `BrowserClock.setTime(${InternalClock.formatTimeInput(time)})`
  )

/**
 * Pauses the installed browser clock at its current time so `Date`,
 * `performance.now`, and pending timers stop advancing until driven manually or
 * resumed.
 *
 * @see {@link pauseAt} to advance to a specific timestamp and pause
 * @see {@link resume} to resume real-time ticking
 *
 * @stability experimental
 * @category accessors
 * @since 4.1.6
 */
export const pause: Effect.Effect<void, BrowserError.BrowserError, Page.Page> = InternalStoryRecorder.withRecord(
  Effect.flatMap(InternalServices.Page, (page) => InternalClock.getPageClock(page).pause),
  () => "BrowserClock.pause"
)

/**
 * Advances browser virtual time to `time` (firing due timers in chronological
 * order if `time` is in the future) and switches the clock to `"paused"` mode.
 *
 * @see {@link pause} to pause at the current virtual time
 * @see {@link resume} to resume real-time ticking
 *
 * @stability experimental
 * @category accessors
 * @since 4.1.6
 */
export const pauseAt = (
  time: TimeInput
): Effect.Effect<void, BrowserError.BrowserError, Page.Page> =>
  InternalStoryRecorder.withRecord(
    Effect.flatMap(InternalServices.Page, (page) => InternalClock.getPageClock(page).pauseAt(time)),
    () => `BrowserClock.pauseAt(${InternalClock.formatTimeInput(time)})`
  )

/**
 * Resumes real-time ticking on the installed browser clock from its current
 * virtual time, re-arming all pending timers on native browser timers.
 *
 * @see {@link pause} to freeze the clock again
 * @see {@link pauseAt} to pause at a specific timestamp
 *
 * @stability experimental
 * @category accessors
 * @since 4.1.6
 */
export const resume: Effect.Effect<void, BrowserError.BrowserError, Page.Page> = InternalStoryRecorder.withRecord(
  Effect.flatMap(InternalServices.Page, (page) => InternalClock.getPageClock(page).resume),
  () => "BrowserClock.resume"
)

/**
 * Sets browser `Date` wall-clock time to `time` without firing any timers or
 * changing `performance.now()`.
 *
 * **When to use**
 *
 * Use to simulate a system wall-clock jump (such as an NTP adjustment or
 * daylight-saving boundary) without triggering relative `setTimeout` or
 * `setInterval` timers.
 *
 * **Details**
 *
 * Preserves `"paused"` and `"running"` modes. If the clock is currently in
 * `"fixed"` mode, transitions it to `"running"` mode so `Date` resumes ticking
 * from `time`.
 *
 * @see {@link setTime} to move time forward while firing due timers
 * @see {@link setFixedTime} to freeze `Date` while leaving timers live
 *
 * @stability experimental
 * @category accessors
 * @since 4.1.6
 */
export const setSystemTime = (
  time: TimeInput
): Effect.Effect<void, BrowserError.BrowserError, Page.Page> =>
  InternalStoryRecorder.withRecord(
    Effect.flatMap(InternalServices.Page, (page) => InternalClock.getPageClock(page).setSystemTime(time)),
    () => `BrowserClock.setSystemTime(${InternalClock.formatTimeInput(time)})`
  )

/**
 * Freezes browser `Date` at `time` (`mode: "fixed"`) while allowing
 * `performance.now()` and timers (`setTimeout`, `setInterval`,
 * `requestAnimationFrame`) to run in real time.
 *
 * **When to use**
 *
 * Use when you need deterministic timestamps in rendered UI or screenshots
 * without freezing animations, debouncers, or background timers.
 *
 * @see {@link setSystemTime} to set wall-clock time without fixing it
 * @see {@link pauseAt} to freeze both `Date` and timers
 *
 * @stability experimental
 * @category accessors
 * @since 4.1.6
 */
export const setFixedTime = (
  time: TimeInput
): Effect.Effect<void, BrowserError.BrowserError, Page.Page> =>
  InternalStoryRecorder.withRecord(
    Effect.flatMap(InternalServices.Page, (page) => InternalClock.getPageClock(page).setFixedTime(time)),
    () => `BrowserClock.setFixedTime(${InternalClock.formatTimeInput(time)})`
  )

/**
 * Retrieves the current epoch timestamp in milliseconds from the installed
 * browser clock on the ambient {@link Page.Page}.
 *
 * @see {@link state} to inspect mode and pending timer count as well
 *
 * @stability experimental
 * @category accessors
 * @since 4.1.6
 */
export const currentTimeMillis: Effect.Effect<number, BrowserError.BrowserError, Page.Page> = Effect.flatMap(
  InternalServices.Page,
  (page) => InternalClock.getPageClock(page).currentTimeMillis
)

/**
 * Retrieves the current {@link ClockState} (operating mode, epoch timestamp,
 * and pending timer count) of the installed browser clock on the ambient
 * {@link Page.Page}.
 *
 * @see {@link currentTimeMillis} to read only the current epoch timestamp
 * @see {@link isInstalled} to check whether a clock is currently installed
 *
 * @stability experimental
 * @category accessors
 * @since 4.1.6
 */
export const state: Effect.Effect<ClockState, BrowserError.BrowserError, Page.Page> = Effect.flatMap(
  InternalServices.Page,
  (page) => InternalClock.getPageClock(page).state
)

/**
 * Returns whether a controllable fake clock is currently installed on the
 * ambient {@link Page.Page}.
 *
 * @see {@link install} to install a scoped fake clock on the ambient page
 *
 * @stability experimental
 * @category accessors
 * @since 4.1.6
 */
export const isInstalled: Effect.Effect<boolean, never, Page.Page> = Effect.map(
  InternalServices.Page,
  (page) => InternalClock.getPageClock(page).isInstalled()
)
