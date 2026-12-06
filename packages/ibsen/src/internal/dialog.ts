import * as Cause from "effect/Cause"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import type * as Scope from "effect/Scope"
import type * as BrowserError from "../BrowserError.ts"
import * as Dialog from "../Dialog.ts"
import * as InternalEncoding from "./encoding.ts"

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

/** @internal */
export const forkDialogHandler = (options: {
  readonly manager: DialogManager
  readonly dialog: Dialog.Dialog
  readonly scope: Scope.Scope
  readonly send: (accept: boolean, promptText?: string | undefined) => Effect.Effect<void, unknown>
  readonly logLabel: string
  readonly logMeta?: Readonly<Record<string, unknown>> | undefined
}): Effect.Effect<void> =>
  Effect.suspend(() => {
    let handled = false
    const respond = (accept: boolean, promptText?: string | undefined) =>
      Effect.suspend(() => {
        if (handled) return Effect.void
        return options.send(accept, promptText).pipe(
          Effect.onExit((exit) => {
            if (Exit.isSuccess(exit)) {
              handled = true
              return Effect.void
            }
            if (Cause.hasInterruptsOnly(exit.cause)) {
              return Effect.void
            }
            handled = true
            return Effect.logDebug(options.logLabel, { ...options.logMeta, cause: exit.cause })
          }),
          Effect.catchCause((cause) => (Cause.hasInterruptsOnly(cause) ? Effect.failCause(cause) : Effect.void))
        )
      })
    return Effect.gen(function*() {
      const action = yield* options.manager.resolve(options.dialog)
      yield* respond(
        action._tag === "Accept",
        action._tag === "Accept" && action.promptText !== undefined
          ? InternalEncoding.revealSecret(action.promptText)
          : undefined
      )
    }).pipe(
      Effect.onInterrupt(() => respond(false).pipe(Effect.timeoutOption("2 seconds"), Effect.asVoid))
    )
  }).pipe(Effect.forkIn(options.scope, { startImmediately: true }), Effect.asVoid)
