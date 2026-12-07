/**
 * Declarative handlers, layers, and scoped combinators for blocking JavaScript
 * dialogs (`alert`, `confirm`, `prompt`, and `beforeunload`).
 *
 * Unhandled dialogs are automatically dismissed so a page can never deadlock
 * waiting on a modal prompt. Handlers return a {@link DialogAction} value
 * (synchronously or inside an `Effect` with `E = never`) and unregister
 * automatically when their `Scope` or `Layer` closes.
 *
 * @stability experimental
 * @since 0.1.0
 */
import * as Effect from "effect/Effect"
import * as Function from "effect/Function"
import * as Layer from "effect/Layer"
import * as Predicate from "effect/Predicate"
import type * as Redacted from "effect/Redacted"
import type * as Scope from "effect/Scope"
import type * as BrowserError from "./BrowserError.ts"
import * as InternalDrivers from "./internal/drivers.ts"
import * as InternalServices from "./internal/services.ts"
import type * as Page from "./Page.ts"

/**
 * Runtime type identifier for {@link DialogAction} values.
 *
 * @stability experimental
 * @category type IDs
 * @since 0.1.0
 */
export const DialogActionTypeId = "~kurogo/Dialog/DialogAction" as const

/**
 * Blocking JavaScript dialog opened by a page (`alert`, `confirm`, `prompt`,
 * or `beforeunload`).
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export interface Dialog {
  readonly type: "alert" | "confirm" | "prompt" | "beforeunload"
  readonly message: string
  readonly defaultValue: string
}

/**
 * Decision returned by a {@link Handler} for an open {@link Dialog}.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export type DialogAction =
  | {
    readonly [DialogActionTypeId]: typeof DialogActionTypeId
    readonly _tag: "Accept"
    readonly promptText?: string | Redacted.Redacted<string> | undefined
  }
  | {
    readonly [DialogActionTypeId]: typeof DialogActionTypeId
    readonly _tag: "Dismiss"
  }

/**
 * Callback invoked when a JavaScript {@link Dialog} opens on a page.
 *
 * **Details**
 *
 * Returning a {@link DialogAction} directly avoids wrapping pure decisions in
 * `Effect.succeed`. The error channel is constrained to `never` so callers
 * handle failures explicitly instead of leaving a modal dialog open.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export type Handler<R = never> = (
  dialog: Dialog
) => DialogAction | Effect.Effect<DialogAction, never, R>

/**
 * Returns whether a value is a {@link DialogAction}.
 *
 * @stability experimental
 * @category guards
 * @since 0.1.0
 */
export const isDialogAction = (u: unknown): u is DialogAction => Predicate.hasProperty(u, DialogActionTypeId)

/**
 * Creates a {@link DialogAction} that accepts a JavaScript dialog, optionally
 * supplying prompt text.
 *
 * @see {@link dismiss} to dismiss a dialog instead
 *
 * @stability experimental
 * @category constructors
 * @since 0.1.0
 */
export const accept = (promptText?: string | Redacted.Redacted<string> | undefined): DialogAction => ({
  [DialogActionTypeId]: DialogActionTypeId,
  _tag: "Accept",
  promptText
})

/**
 * {@link DialogAction} that dismisses a JavaScript dialog.
 *
 * @see {@link accept} to accept a dialog instead
 *
 * @stability experimental
 * @category constants
 * @since 0.1.0
 */
export const dismiss: DialogAction = {
  [DialogActionTypeId]: DialogActionTypeId,
  _tag: "Dismiss"
}

const registerDialog = <R = never>(
  handler: Handler<R>
): Effect.Effect<void, BrowserError.BrowserError, Page.Page | Scope.Scope | R> =>
  Effect.flatMap(InternalServices.Page, (page) => InternalDrivers.getPageDriver(page).onDialog(handler))

/**
 * Layer that registers a scoped JavaScript dialog handler on the ambient
 * {@link Page.Page} service.
 *
 * **Details**
 *
 * Later-registered handlers take precedence over earlier ones (LIFO). The
 * handler is unregistered automatically when the layer scope closes.
 *
 * @see {@link withHandler} for scoping a handler to a single effect
 * @see {@link layerAutoAccept} to accept all dialogs automatically
 * @see {@link layerAutoDismiss} to dismiss all dialogs automatically
 *
 * @stability experimental
 * @category layers
 * @since 0.1.0
 */
export const layer = <R = never>(
  handler: Handler<R>
): Layer.Layer<never, BrowserError.BrowserError, Page.Page | R> => Layer.effectDiscard(registerDialog(handler))

/**
 * Layer that automatically accepts JavaScript dialogs on the ambient
 * {@link Page.Page} service, optionally supplying prompt text.
 *
 * @see {@link withAutoAccept} for scoping auto-accept to a single effect
 * @see {@link layerAutoDismiss} to dismiss dialogs automatically instead
 *
 * @stability experimental
 * @category layers
 * @since 0.1.0
 */
export const layerAutoAccept = (
  promptText?: string | Redacted.Redacted<string> | undefined
): Layer.Layer<never, BrowserError.BrowserError, Page.Page> => {
  const action = accept(promptText)
  return layer(() => action)
}

/**
 * Layer that automatically dismisses JavaScript dialogs on the ambient
 * {@link Page.Page} service.
 *
 * @see {@link withAutoDismiss} for scoping auto-dismiss to a single effect
 * @see {@link layerAutoAccept} to accept dialogs automatically instead
 *
 * @stability experimental
 * @category layers
 * @since 0.1.0
 */
export const layerAutoDismiss: Layer.Layer<never, BrowserError.BrowserError, Page.Page> = layer(() => dismiss)

/**
 * Registers a JavaScript dialog handler on the ambient {@link Page.Page}
 * service for the duration of `effect`, unregistering it when `effect` exits.
 *
 * **Example** (Responding differently to confirm and prompt dialogs)
 *
 * ```ts
 * import { Dialog, Locator } from "kurogo"
 *
 * const program = Locator.click(Locator.role("button", { name: "Delete item" })).pipe(
 *   Dialog.withHandler((dialog) =>
 *     dialog.type === "prompt"
 *       ? Dialog.accept("DELETE")
 *       : dialog.type === "confirm"
 *       ? Dialog.accept()
 *       : Dialog.dismiss
 *   )
 * )
 * ```
 *
 * @see {@link layer} for the `Layer` variant
 * @see {@link withAutoAccept} to accept all dialogs during an effect
 * @see {@link withAutoDismiss} to dismiss all dialogs during an effect
 *
 * @stability experimental
 * @category combinators
 * @since 0.1.0
 */
export const withHandler: {
  <R2 = never>(
    handler: Handler<R2>
  ): <A, E, R>(
    effect: Effect.Effect<A, E, R>
  ) => Effect.Effect<A, E | BrowserError.BrowserError, Page.Page | R | R2>
  <A, E, R, R2 = never>(
    effect: Effect.Effect<A, E, R>,
    handler: Handler<R2>
  ): Effect.Effect<A, E | BrowserError.BrowserError, Page.Page | R | R2>
} = Function.dual(
  2,
  <A, E, R, R2 = never>(
    effect: Effect.Effect<A, E, R>,
    handler: Handler<R2>
  ): Effect.Effect<A, E | BrowserError.BrowserError, Page.Page | R | R2> =>
    InternalDrivers.withScopedRegistration(registerDialog(handler), effect)
)

/**
 * Automatically accepts JavaScript dialogs on the ambient {@link Page.Page}
 * service for the duration of `effect`, optionally supplying prompt text.
 *
 * **Example** (Accepting a prompt dialog with custom input)
 *
 * ```ts
 * import { Dialog, Locator } from "kurogo"
 *
 * const rename = Locator.click(Locator.role("button", { name: "Rename" })).pipe(
 *   Dialog.withAutoAccept("Q4 Report")
 * )
 * ```
 *
 * @see {@link layerAutoAccept} for the `Layer` variant
 * @see {@link withAutoDismiss} to dismiss dialogs automatically instead
 *
 * @stability experimental
 * @category combinators
 * @since 0.1.0
 */
export const withAutoAccept: {
  (
    promptText?: string | Redacted.Redacted<string> | undefined
  ): <A, E, R>(
    effect: Effect.Effect<A, E, R>
  ) => Effect.Effect<A, E | BrowserError.BrowserError, Page.Page | R>
  <A, E, R>(
    effect: Effect.Effect<A, E, R>,
    promptText?: string | Redacted.Redacted<string> | undefined
  ): Effect.Effect<A, E | BrowserError.BrowserError, Page.Page | R>
} = Function.dual(
  (args) => Effect.isEffect(args[0]),
  <A, E, R>(
    effect: Effect.Effect<A, E, R>,
    promptText?: string | Redacted.Redacted<string> | undefined
  ): Effect.Effect<A, E | BrowserError.BrowserError, Page.Page | R> => {
    const action = accept(promptText)
    return withHandler(effect, () => action)
  }
)

/**
 * Automatically dismisses JavaScript dialogs on the ambient {@link Page.Page}
 * service for the duration of `effect`.
 *
 * @see {@link layerAutoDismiss} for the `Layer` variant
 * @see {@link withAutoAccept} to accept dialogs automatically instead
 *
 * @stability experimental
 * @category combinators
 * @since 0.1.0
 */
export const withAutoDismiss = <A, E, R>(
  effect: Effect.Effect<A, E, R>
): Effect.Effect<A, E | BrowserError.BrowserError, Page.Page | R> => withHandler(effect, () => dismiss)
