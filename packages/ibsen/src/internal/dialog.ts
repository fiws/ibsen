import * as Cause from "effect/Cause"
import * as Effect from "effect/Effect"
import type * as Scope from "effect/Scope"
import type * as BrowserError from "../BrowserError.ts"
import * as Dialog from "../Dialog.ts"

/** @internal */
export interface DialogManager {
  readonly onDialog: <R = never>(
    handler: (
      dialog: Dialog.Dialog
    ) => Dialog.DialogAction | Effect.Effect<Dialog.DialogAction, never, R>
  ) => Effect.Effect<void, BrowserError.BrowserError, Scope.Scope | R>
  readonly resolve: (dialog: Dialog.Dialog) => Effect.Effect<Dialog.DialogAction>
}

/** @internal */
export const makeDialogManager = (
  ensureOpen: Effect.Effect<void, BrowserError.BrowserError>
): DialogManager => {
  const handlers: Array<(dialog: Dialog.Dialog) => Effect.Effect<Dialog.DialogAction>> = []

  const onDialog = <R = never>(
    handler: (
      dialog: Dialog.Dialog
    ) => Dialog.DialogAction | Effect.Effect<Dialog.DialogAction, never, R>
  ): Effect.Effect<void, BrowserError.BrowserError, Scope.Scope | R> =>
    Effect.acquireRelease(
      Effect.gen(function*() {
        yield* ensureOpen
        const services = yield* Effect.context<R>()
        const wrapped = (dialog: Dialog.Dialog): Effect.Effect<Dialog.DialogAction> =>
          Effect.suspend(() => {
            const result = handler(dialog)
            if (Effect.isEffect(result)) {
              return Effect.provideContext(result, services)
            }
            return Effect.succeed(result)
          })
        handlers.push(wrapped)
        return wrapped
      }),
      (wrapped) =>
        Effect.sync(() => {
          const idx = handlers.indexOf(wrapped)
          if (idx !== -1) handlers.splice(idx, 1)
        })
    ).pipe(Effect.asVoid)

  const resolve = (dialog: Dialog.Dialog): Effect.Effect<Dialog.DialogAction> =>
    Effect.suspend(() => {
      const handler = handlers[handlers.length - 1]
      if (handler === undefined) return Effect.succeed(Dialog.dismiss)
      return handler(dialog).pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.failCause(cause)
            : Effect.logDebug("Dialog handler failed; auto-dismissing dialog", cause).pipe(
              Effect.as(Dialog.dismiss)
            )
        )
      )
    })

  return { onDialog, resolve }
}
