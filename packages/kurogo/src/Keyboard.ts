/**
 * Low-level keyboard input operations targeting the ambient {@link Page.Page}
 * service in context.
 *
 * @stability experimental
 * @since 0.1.0
 */
import type * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Function from "effect/Function"
import type * as Redacted from "effect/Redacted"
import type * as BrowserError from "./BrowserError.ts"
import * as InternalDrivers from "./internal/drivers.ts"
import * as InternalStepRecorder from "./internal/stepRecorder.ts"
import * as Page from "./Page.ts"

/**
 * Presses and releases `key` on the {@link Page.Page} service in context,
 * optionally holding it for `delay`.
 *
 * @stability experimental
 * @category accessors
 * @since 0.1.0
 */
export const press = (
  key: string,
  options?: { readonly delay?: Duration.Input | undefined }
): Effect.Effect<void, BrowserError.BrowserError, Page.Page> =>
  InternalStepRecorder.withRecord(
    Effect.flatMap(Page.Page, (page) => InternalDrivers.getPageDriver(page).keyboard.press(key, options)),
    () => `Keyboard.press ${JSON.stringify(key)}`
  )

/**
 * Dispatches individual key events for each character of `text` on the
 * {@link Page.Page} service in context.
 *
 * @stability experimental
 * @category accessors
 * @since 0.1.0
 */
export const type = (
  text: string | Redacted.Redacted<string>,
  options?: { readonly delay?: Duration.Input | undefined }
): Effect.Effect<void, BrowserError.BrowserError, Page.Page> =>
  InternalStepRecorder.withRecord(
    Effect.flatMap(Page.Page, (page) => InternalDrivers.getPageDriver(page).keyboard.type(text, options)),
    () => `Keyboard.type ${InternalStepRecorder.formatTextValue(text)}`
  )

/**
 * Inserts `text` directly into the focused element on the {@link Page.Page}
 * service in context without dispatching per-character key events when
 * supported by the backend.
 *
 * **Gotchas**
 *
 * On CDP (`Chromium`), this uses `Input.insertText` and does not dispatch
 * `keydown` / `keyup` events. WebDriver BiDi (`Firefox`) has no direct text
 * insertion protocol command, so it falls back to a batched
 * `input.performActions` key sequence that dispatches key events.
 *
 * @stability experimental
 * @category accessors
 * @since 0.1.0
 */
export const insertText = (
  text: string | Redacted.Redacted<string>
): Effect.Effect<void, BrowserError.BrowserError, Page.Page> =>
  InternalStepRecorder.withRecord(
    Effect.flatMap(Page.Page, (page) => InternalDrivers.getPageDriver(page).keyboard.insertText(text)),
    () => `Keyboard.insertText ${InternalStepRecorder.formatTextValue(text)}`
  )

/**
 * Dispatches a `keyDown` event for `key` on the {@link Page.Page} service in
 * context.
 *
 * @see {@link withHeld} for interrupt-safe paired press and release
 *
 * @stability experimental
 * @category accessors
 * @since 0.1.0
 */
export const down = (key: string): Effect.Effect<void, BrowserError.BrowserError, Page.Page> =>
  InternalStepRecorder.withRecord(
    Effect.flatMap(Page.Page, (page) => InternalDrivers.getPageDriver(page).keyboard.down(key)),
    () => `Keyboard.down ${JSON.stringify(key)}`
  )

/**
 * Dispatches a `keyUp` event for `key` on the {@link Page.Page} service in
 * context.
 *
 * @stability experimental
 * @category accessors
 * @since 0.1.0
 */
export const up = (key: string): Effect.Effect<void, BrowserError.BrowserError, Page.Page> =>
  InternalStepRecorder.withRecord(
    Effect.flatMap(Page.Page, (page) => InternalDrivers.getPageDriver(page).keyboard.up(key)),
    () => `Keyboard.up ${JSON.stringify(key)}`
  )

/**
 * Holds `key` down on the ambient {@link Page.Page} for the duration of
 * `effect`, guaranteeing `keyUp` is dispatched even if `effect` fails or is
 * interrupted.
 *
 * **Example** (Range-selecting rows while holding Shift)
 *
 * ```ts
 * import { Effect } from "effect"
 * import { Keyboard, Locator } from "kurogo"
 *
 * const rows = Locator.role("row")
 *
 * const selectRange = Effect.gen(function*() {
 *   yield* Locator.click(Locator.nth(rows, 0))
 *   yield* Locator.click(Locator.nth(rows, 3)).pipe(Keyboard.withHeld("Shift"))
 * })
 * ```
 *
 * @see {@link shortcut} for pressing a chord of keys atomically
 *
 * @stability experimental
 * @category combinators
 * @since 0.1.0
 */
export const withHeld: {
  (
    key: string
  ): <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E | BrowserError.BrowserError, Page.Page | R>
  <A, E, R>(
    effect: Effect.Effect<A, E, R>,
    key: string
  ): Effect.Effect<A, E | BrowserError.BrowserError, Page.Page | R>
} = Function.dual(
  2,
  <A, E, R>(
    effect: Effect.Effect<A, E, R>,
    key: string
  ): Effect.Effect<A, E | BrowserError.BrowserError, Page.Page | R> =>
    Effect.flatMap(Page.Page, (page) => {
      const kb = InternalDrivers.getPageDriver(page).keyboard
      return Effect.acquireUseRelease(
        kb.down(key),
        () => effect,
        () => kb.up(key).pipe(Effect.ignore)
      )
    })
)

/**
 * Presses a keyboard chord (such as `Keyboard.shortcut("Control", "Shift", "KeyA")`)
 * on the ambient {@link Page.Page}, holding all leading modifier keys, pressing
 * the final key, and releasing every held key in reverse order even on failure
 * or interruption.
 *
 * **Example** (Opening a command palette with a keyboard chord)
 *
 * ```ts
 * import { Effect } from "effect"
 * import { Keyboard, Locator } from "kurogo"
 *
 * const openPalette = Effect.gen(function*() {
 *   yield* Keyboard.shortcut("Control", "KeyK")
 *   yield* Locator.waitFor(Locator.role("dialog", { name: "Command Palette" }))
 * })
 * ```
 *
 * @see {@link withHeld} for holding a key across an arbitrary effect
 *
 * @stability experimental
 * @category accessors
 * @since 0.1.0
 */
export const shortcut = (
  ...keys: readonly [string, ...ReadonlyArray<string>]
): Effect.Effect<void, BrowserError.BrowserError, Page.Page> =>
  InternalStepRecorder.withRecord(
    Effect.flatMap(Page.Page, (page) => {
      const kb = InternalDrivers.getPageDriver(page).keyboard
      if (keys.length === 1) {
        return kb.press(keys[0])
      }
      const modifiers = keys.slice(0, -1)
      const finalKey = keys[keys.length - 1]
      return Effect.scoped(
        Effect.gen(function*() {
          for (const mod of modifiers) {
            yield* Effect.acquireRelease(kb.down(mod), () => kb.up(mod).pipe(Effect.ignore))
          }
          yield* kb.press(finalKey)
        })
      )
    }),
    () => `Keyboard.shortcut(${keys.join("+")})`
  )
