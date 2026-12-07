/**
 * Low-level mouse and wheel input operations targeting the ambient
 * {@link Page.Page} service in context.
 *
 * @stability experimental
 * @since 0.1.0
 */
import type * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Function from "effect/Function"
import * as Option from "effect/Option"
import * as BrowserError from "./BrowserError.ts"
import * as Frame from "./Frame.ts"
import * as InternalDrivers from "./internal/drivers.ts"
import * as InternalErrors from "./internal/errors.ts"
import * as InternalStepRecorder from "./internal/stepRecorder.ts"
import * as Locator from "./Locator.ts"
import * as Page from "./Page.ts"

/**
 * Moves the pointer to `(x, y)` in CSS pixels on the {@link Page.Page} service
 * in context.
 *
 * @stability experimental
 * @category accessors
 * @since 0.1.0
 */
export const move = (
  x: number,
  y: number,
  options?: { readonly steps?: number | undefined }
): Effect.Effect<void, BrowserError.BrowserError, Page.Page> =>
  InternalStepRecorder.withRecord(
    Effect.flatMap(Page.Page, (page) => InternalDrivers.getPageDriver(page).mouse.move(x, y, options)),
    () => `Mouse.move(${x}, ${y})`
  )

/**
 * Moves the pointer to `(x, y)` and clicks on the {@link Page.Page} service in
 * context.
 *
 * @stability experimental
 * @category accessors
 * @since 0.1.0
 */
export const click = (
  x: number,
  y: number,
  options?: {
    readonly button?: Locator.MouseButton | undefined
    readonly clickCount?: number | undefined
    readonly delay?: Duration.Input | undefined
  }
): Effect.Effect<void, BrowserError.BrowserError, Page.Page> =>
  InternalStepRecorder.withRecord(
    Effect.flatMap(Page.Page, (page) => InternalDrivers.getPageDriver(page).mouse.click(x, y, options)),
    () => `Mouse.click(${x}, ${y})`
  )

/**
 * Presses a mouse button at the current pointer coordinates on the
 * {@link Page.Page} service in context.
 *
 * @see {@link withButtonDown} for interrupt-safe paired press and release
 *
 * @stability experimental
 * @category accessors
 * @since 0.1.0
 */
export const down = (options?: {
  readonly button?: Locator.MouseButton | undefined
  readonly clickCount?: number | undefined
}): Effect.Effect<void, BrowserError.BrowserError, Page.Page> =>
  InternalStepRecorder.withRecord(
    Effect.flatMap(Page.Page, (page) => InternalDrivers.getPageDriver(page).mouse.down(options)),
    () => "Mouse.down"
  )

/**
 * Releases a mouse button at the current pointer coordinates on the
 * {@link Page.Page} service in context.
 *
 * @stability experimental
 * @category accessors
 * @since 0.1.0
 */
export const up = (options?: {
  readonly button?: Locator.MouseButton | undefined
  readonly clickCount?: number | undefined
}): Effect.Effect<void, BrowserError.BrowserError, Page.Page> =>
  InternalStepRecorder.withRecord(
    Effect.flatMap(Page.Page, (page) => InternalDrivers.getPageDriver(page).mouse.up(options)),
    () => "Mouse.up"
  )

/**
 * Dispatches a mouse wheel scroll event at the current pointer coordinates on
 * the {@link Page.Page} service in context.
 *
 * @stability experimental
 * @category accessors
 * @since 0.1.0
 */
export const wheel = (
  deltaX: number,
  deltaY: number
): Effect.Effect<void, BrowserError.BrowserError, Page.Page> =>
  InternalStepRecorder.withRecord(
    Effect.flatMap(Page.Page, (page) => InternalDrivers.getPageDriver(page).mouse.wheel(deltaX, deltaY)),
    () => `Mouse.wheel(${deltaX}, ${deltaY})`
  )

/**
 * Holds a mouse button down on the ambient {@link Page.Page} for the duration
 * of `effect`, guaranteeing the button is released even if `effect` fails or
 * is interrupted.
 *
 * **Example** (Drawing a stroke on a canvas with the mouse button held)
 *
 * ```ts
 * import { Effect } from "effect"
 * import { Mouse } from "kurogo"
 *
 * const drawLine = Effect.gen(function*() {
 *   yield* Mouse.move(100, 100)
 *   yield* Effect.gen(function*() {
 *     yield* Mouse.move(250, 100, { steps: 10 })
 *     yield* Mouse.move(250, 220, { steps: 10 })
 *   }).pipe(Mouse.withButtonDown())
 * })
 * ```
 *
 * @see {@link drag} for dragging between two coordinates or locators
 *
 * @stability experimental
 * @category combinators
 * @since 0.1.0
 */
export const withButtonDown: {
  (options?: {
    readonly button?: Locator.MouseButton | undefined
    readonly clickCount?: number | undefined
  }): <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E | BrowserError.BrowserError, Page.Page | R>
  <A, E, R>(
    effect: Effect.Effect<A, E, R>,
    options?: {
      readonly button?: Locator.MouseButton | undefined
      readonly clickCount?: number | undefined
    }
  ): Effect.Effect<A, E | BrowserError.BrowserError, Page.Page | R>
} = Function.dual(
  (args) => Effect.isEffect(args[0]),
  <A, E, R>(
    effect: Effect.Effect<A, E, R>,
    options?: {
      readonly button?: Locator.MouseButton | undefined
      readonly clickCount?: number | undefined
    }
  ): Effect.Effect<A, E | BrowserError.BrowserError, Page.Page | R> =>
    Effect.flatMap(Page.Page, (page) => {
      const m = InternalDrivers.getPageDriver(page).mouse
      return Effect.acquireUseRelease(
        m.down(options),
        () => effect,
        () => m.up(options).pipe(Effect.ignore)
      )
    })
)

const resolveDragPoint = (
  target: Locator.Locator
): Effect.Effect<Locator.Point, BrowserError.BrowserError, Frame.Frame> =>
  Effect.gen(function*() {
    const frame = yield* Frame.Frame
    const driver = InternalDrivers.getFrameDriver(frame)
    yield* driver.scrollIntoViewIfNeeded(target)
    const box = yield* driver.boundingBox(target)
    if (Option.isNone(box)) {
      const prefix = target.description !== undefined ? `[${target.description}] ` : ""
      return yield* InternalErrors.fromReason(
        new BrowserError.ActionabilityError({
          selector: target.selector,
          action: "drag",
          description: `${prefix}element has zero bounding box`
        })
      )
    }
    return {
      x: box.value.x + box.value.width / 2,
      y: box.value.y + box.value.height / 2
    }
  })

/**
 * Performs an interrupt-safe mouse drag from `from` to `to`, accepting either
 * CSS-pixel coordinates ({@link Locator.Point}) or {@link Locator.Locator}
 * targets.
 *
 * **Details**
 *
 * When both endpoints are {@link Locator.Point} values, only {@link Page.Page}
 * is required. When either endpoint is a {@link Locator.Locator}, the ambient
 * {@link Frame.Frame} is also required to scroll the element into view and
 * resolve its center point. The mouse button is always released in a finalizer
 * if the drag fails or is interrupted.
 *
 * **Example** (Dragging a card between Kanban columns)
 *
 * ```ts
 * import { Locator, Mouse } from "kurogo"
 *
 * const card = Locator.text("Write docs")
 * const doneColumn = Locator.role("region", { name: "Done" })
 *
 * const moveCard = Mouse.drag(card, doneColumn, { steps: 12 })
 * ```
 *
 * @see {@link withButtonDown} for custom pointer sequences while holding a button
 *
 * @stability experimental
 * @category accessors
 * @since 0.1.0
 */
export const drag: {
  (
    from: Locator.Point,
    to: Locator.Point,
    options?: {
      readonly button?: Locator.MouseButton | undefined
      readonly steps?: number | undefined
    }
  ): Effect.Effect<void, BrowserError.BrowserError, Page.Page>
  (
    from: Locator.Point | Locator.Locator,
    to: Locator.Point | Locator.Locator,
    options?: {
      readonly button?: Locator.MouseButton | undefined
      readonly steps?: number | undefined
    }
  ): Effect.Effect<void, BrowserError.BrowserError, Page.Page | Frame.Frame>
} = ((
  from: Locator.Point | Locator.Locator,
  to: Locator.Point | Locator.Locator,
  options?: {
    readonly button?: Locator.MouseButton | undefined
    readonly steps?: number | undefined
  }
): Effect.Effect<void, BrowserError.BrowserError, Page.Page | Frame.Frame> =>
  InternalStepRecorder.withRecord(
    Effect.gen(function*() {
      const fromPoint = Locator.isLocator(from) ? yield* resolveDragPoint(from) : from
      const page = yield* Page.Page
      const m = InternalDrivers.getPageDriver(page).mouse
      yield* m.move(fromPoint.x, fromPoint.y)
      yield* Effect.acquireUseRelease(
        m.down({ button: options?.button }),
        () =>
          Effect.gen(function*() {
            const toPoint = Locator.isLocator(to) ? yield* resolveDragPoint(to) : to
            yield* m.move(toPoint.x, toPoint.y, { steps: options?.steps })
          }),
        () => m.up({ button: options?.button }).pipe(Effect.ignore)
      )
    }),
    () =>
      `Mouse.drag(${Locator.isLocator(from) ? InternalStepRecorder.formatLocator(from) : `(${from.x}, ${from.y})`} -> ${
        Locator.isLocator(to) ? InternalStepRecorder.formatLocator(to) : `(${to.x}, ${to.y})`
      })`
  )) as any
