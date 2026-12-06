/**
 * Non-deadlocking JavaScript dialog expectations (`alert`, `confirm`, `prompt`,
 * and `beforeunload`) for standalone Effect tests and {@link Play.PlayDialogs}.
 *
 * Because modal browser dialogs block the triggering action until answered,
 * use {@link during} to wrap a triggering action in a one-shot scoped handler,
 * or use `play.dialogs.expect(...)` inside a {@link Play.Play} to enqueue an
 * expected dialog before the triggering step.
 *
 * @stability experimental
 * @since 4.1.6
 */
import * as Effect from "effect/Effect"
import * as Function from "effect/Function"
import type * as Types from "effect/Types"
import type * as BrowserError from "../BrowserError.ts"
import * as Dialog from "../Dialog.ts"
import type * as Page from "../Page.ts"
import * as Expect from "./Expect.ts"
import * as Runtime from "./internal/runtime.ts"
import type * as Play from "./Play.ts"

export {
  /**
   * Re-export of {@link Dialog.accept}.
   *
   * @stability experimental
   * @category re-exports
   * @since 4.1.6
   */
  accept,
  /**
   * Re-export of {@link Dialog.dismiss}.
   *
   * @stability experimental
   * @category re-exports
   * @since 4.1.6
   */
  dismiss
} from "../Dialog.ts"

/**
 * Pattern matching criteria for an expected JavaScript {@link Dialog.Dialog}.
 *
 * **Details**
 *
 * String matchers for `message` and `defaultValue` use trimmed exact equality;
 * `RegExp` matchers test against the full untrimmed string.
 *
 * @see {@link during} to wrap a single trigger with a scoped dialog expectation
 * @see {@link Play.PlayDialogs} for queued dialog expectations on a {@link Play.Play} cursor
 *
 * @stability experimental
 * @category models
 * @since 4.1.6
 */
export interface DialogMatcher {
  readonly type?: Dialog.Dialog["type"] | undefined
  readonly message?: string | RegExp | undefined
  readonly defaultValue?: string | RegExp | undefined
}

type PromiseDialogCheckError = "Dialog check callback must not return a Promise; return void or an Effect instead"

type ValidDialogCheckEffectValue<A> = 0 extends 1 & A ? unknown
  : unknown extends A ? "Dialog check Effect must succeed with void"
  : [Extract<A, PromiseLike<any>>] extends [never] ? [A] extends [void] ? unknown
    : "Dialog check Effect must succeed with void"
  : PromiseDialogCheckError

/**
 * Service requirements extracted from a dialog `check` callback return type
 * (`never` for synchronous callbacks or `any`).
 *
 * @see {@link CheckReturn}
 *
 * @stability experimental
 * @category utility types
 * @since 4.1.6
 */
export type CheckContext<Ret> = 0 extends 1 & Ret ? never
  : [Ret] extends [never] ? never
  : Ret extends Effect.Effect<any, any, infer R> ? R
  : never

/**
 * Type-level constraint validating the return type `Ret` of a dialog `check`
 * callback ({@link during}, `play.dialogs.expect`, `play.dialogs.during`):
 * accepts `void`, `Effect<void>`, or unions thereof, and rejects `PromiseLike`
 * values and other return types.
 *
 * @see {@link CheckContext}
 *
 * @stability experimental
 * @category utility types
 * @since 4.1.6
 */
export type CheckReturn<Ret> = 0 extends 1 & Ret ? unknown
  : unknown extends Ret ? "Dialog check must return void or Effect<void>"
  : [Extract<Ret, PromiseLike<any>>] extends [never] ? [Exclude<Ret, void>] extends [never] ? unknown
    : [Exclude<Ret, void>] extends [Effect.Effect<infer A, any, any>] ? ValidDialogCheckEffectValue<A>
    : "Dialog check must return void or Effect<void>"
  : PromiseDialogCheckError

interface DialogExpectationOptions<RAction = never, Ret = void> {
  readonly match?: DialogMatcher | undefined
  readonly action: Dialog.DialogAction | Dialog.Handler<RAction>
  readonly check?: ((dialog: Dialog.Dialog) => Ret & CheckReturn<Types.NoInfer<Ret>>) | undefined
}

const parseDialogExpectation = (
  actionOrOptions: DialogExpectationOptions<any, any> | Dialog.DialogAction | Dialog.Handler<any>
) =>
  Dialog.isDialogAction(actionOrOptions) || typeof actionOrOptions === "function"
    ? { matcher: undefined, action: actionOrOptions, check: undefined }
    : { matcher: actionOrOptions.match, action: actionOrOptions.action, check: actionOrOptions.check }

/**
 * Runs `trigger` while expecting a single JavaScript {@link Dialog.Dialog},
 * validating it against `match` and `check`, and responding with `action`.
 *
 * **Details**
 *
 * Supports both data-first (`Dialogs.during(trigger, ...)`) and pipeable
 * data-last (`trigger.pipe(Dialogs.during(...))`) forms, accepting either a
 * shorthand `action` (`Dialog.DialogAction` or `Dialog.Handler`) or an options
 * object `{ match?, action, check? }`.
 *
 * Registers a scoped {@link Dialog.withHandler} around `trigger` so the modal
 * dialog never deadlocks the triggering action. Fails with
 * {@link Expect.AssertionError} if `trigger` completes without opening a dialog
 * or if validation or `action` fails. Works standalone or via
 * `play.dialogs.during(...)`.
 *
 * **Gotchas**
 *
 * - Only the first dialog opened during `trigger` is validated against
 *   `match` and `check`; subsequent dialogs opened during `trigger` still
 *   receive `action` so the page cannot deadlock.
 * - If `action(dialog)` throws or defects, the dialog is dismissed to avoid
 *   deadlock and the step fails with {@link Expect.AssertionError} carrying the
 *   underlying `cause`.
 * - String matchers in {@link DialogMatcher} use trimmed exact equality.
 *
 * **Example** (Answering a prompt inline around a click)
 *
 * ```ts
 * import { Locator } from "ibsen"
 * import { Dialogs } from "ibsen/testing"
 *
 * const renameButton = Locator.role("button", { name: "Rename" })
 *
 * const renameStep = Locator.click(renameButton).pipe(
 *   Dialogs.during({
 *     match: { type: "prompt", message: "New name" },
 *     action: Dialogs.accept("Ada")
 *   })
 * )
 * ```
 *
 * @see {@link Play.PlayDialogs} to enqueue expected dialogs ahead of later steps on a {@link Play.Play} cursor
 *
 * @stability experimental
 * @category combinators
 * @since 4.1.6
 */
export const during: {
  <RAction = never>(
    action: Dialog.DialogAction | Dialog.Handler<RAction>
  ): <A, E, R>(
    trigger: Effect.Effect<A, E, R>
  ) => Effect.Effect<A, E | BrowserError.BrowserError | Expect.AssertionError, Page.Page | R | RAction>
  <RAction = never, Ret = void>(
    options: {
      readonly match?: DialogMatcher | undefined
      readonly action: Dialog.DialogAction | Dialog.Handler<RAction>
      readonly check?: ((dialog: Dialog.Dialog) => Ret & CheckReturn<Types.NoInfer<Ret>>) | undefined
    }
  ): <A, E, R>(
    trigger: Effect.Effect<A, E, R>
  ) => Effect.Effect<
    A,
    E | BrowserError.BrowserError | Expect.AssertionError,
    Page.Page | R | RAction | CheckContext<Ret>
  >
  <A, E, R, RAction = never>(
    trigger: Effect.Effect<A, E, R>,
    action: Dialog.DialogAction | Dialog.Handler<RAction>
  ): Effect.Effect<A, E | BrowserError.BrowserError | Expect.AssertionError, Page.Page | R | RAction>
  <A, E, R, RAction = never, Ret = void>(
    trigger: Effect.Effect<A, E, R>,
    options: {
      readonly match?: DialogMatcher | undefined
      readonly action: Dialog.DialogAction | Dialog.Handler<RAction>
      readonly check?: ((dialog: Dialog.Dialog) => Ret & CheckReturn<Types.NoInfer<Ret>>) | undefined
    }
  ): Effect.Effect<
    A,
    E | BrowserError.BrowserError | Expect.AssertionError,
    Page.Page | R | RAction | CheckContext<Ret>
  >
} = Function.dual(
  2,
  (
    trigger: Effect.Effect<any, any, any>,
    actionOrOptions: DialogExpectationOptions<any, any> | Dialog.DialogAction | Dialog.Handler<any>
  ): Effect.Effect<any, any, any> => {
    const { action, check, matcher } = parseDialogExpectation(actionOrOptions)
    const label = `Dialogs.during(${Runtime.formatDialogMatcher(matcher)})`

    return Runtime.setStepLabel(
      Effect.suspend(() => {
        let seen: Dialog.Dialog | undefined = undefined
        let mismatch: Runtime.DialogMismatch | undefined = undefined

        return trigger.pipe(
          Dialog.withHandler((dialog) =>
            Effect.gen(function*() {
              if (seen === undefined) {
                seen = dialog
                const matcherMismatch = Runtime.validateDialog(dialog, matcher)
                if (matcherMismatch !== undefined) {
                  mismatch = matcherMismatch
                } else if (check !== undefined) {
                  mismatch = yield* Runtime.runDialogCheck(dialog, check)
                }
              }

              const result = yield* Runtime.runDialogAction(dialog, action)
              if (result.mismatch !== undefined && mismatch === undefined) {
                mismatch = result.mismatch
              }
              return result.action
            })
          ),
          Effect.flatMap((result) => {
            if (seen === undefined) {
              return Effect.fail(
                new Expect.AssertionError({
                  assertion: "Dialogs.during",
                  expected: Runtime.formatDialogMatcher(matcher),
                  actual: "no dialog was opened"
                })
              )
            }
            if (mismatch !== undefined) {
              return Effect.fail(
                new Expect.AssertionError({
                  assertion: "Dialogs.during",
                  expected: Runtime.formatDialogMatcher(matcher),
                  actual: mismatch.message,
                  ...(mismatch.cause !== undefined ? { cause: mismatch.cause } : {})
                })
              )
            }
            return Effect.succeed(result)
          })
        )
      }),
      label
    )
  }
)
