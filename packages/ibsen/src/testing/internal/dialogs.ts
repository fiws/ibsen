import * as Effect from "effect/Effect"
import * as Scope from "effect/Scope"
import type * as BrowserError from "../../BrowserError.ts"
import * as Dialog from "../../Dialog.ts"
import * as InternalDrivers from "../../internal/drivers.ts"
import * as Page from "../../Page.ts"
import * as Dialogs from "../Dialogs.ts"
import * as Expect from "../Expect.ts"
import type * as Play from "../Play.ts"
import type { RunStep } from "./network.ts"
import * as Runtime from "./runtime.ts"

/** @internal */
export const makeDialogController = (
  playScope: Scope.Scope,
  initialPage: Page.Page,
  getPageScope: (page: Page.Page) => Scope.Scope
): Runtime.DialogController => {
  const installedPages = new WeakSet<Page.Page>()
  let active = false
  let nextId = 1
  const queue: Array<Runtime.QueuedDialogExpectation> = []
  const mismatches: Array<Runtime.DialogMismatch> = []
  let fallbackHandler:
    | ((dialog: Dialog.Dialog) => Effect.Effect<Runtime.DialogActionResult>)
    | undefined = undefined

  const ensureInstalledOn = (
    page: Page.Page,
    scope: Scope.Scope
  ): Effect.Effect<void, BrowserError.BrowserError> =>
    Effect.suspend(() => {
      if (installedPages.has(page)) return Effect.void
      return InternalDrivers.getPageDriver(page).onDialog((dialog) =>
        Effect.gen(function*() {
          const next = queue.shift()
          if (next !== undefined) {
            const matcherMismatch = Runtime.validateDialog(dialog, next.matcher)
            if (matcherMismatch !== undefined) {
              mismatches.push(matcherMismatch)
            } else if (next.check !== undefined) {
              const checkMismatch = yield* next.check(dialog)
              if (checkMismatch !== undefined) {
                mismatches.push(checkMismatch)
              }
            }

            const result = yield* next.action(dialog)
            if (result.mismatch !== undefined) {
              mismatches.push(result.mismatch)
            }
            return result.action
          }

          if (fallbackHandler !== undefined) {
            const result = yield* fallbackHandler(dialog)
            if (result.mismatch !== undefined) {
              mismatches.push(result.mismatch)
            }
            return result.action
          }
          return Dialog.dismiss
        })
      ).pipe(
        Scope.provide(scope),
        Effect.tap(() =>
          Effect.suspend(() => {
            installedPages.add(page)
            return Scope.addFinalizer(
              scope,
              Effect.sync(() => {
                installedPages.delete(page)
              })
            )
          })
        )
      )
    })

  const ensureInstalled: Effect.Effect<void, BrowserError.BrowserError, Page.Page> = Effect.flatMap(
    Page.Page,
    (page) =>
      ensureInstalledOn(page, getPageScope(page)).pipe(
        Effect.andThen(
          page !== initialPage && !installedPages.has(initialPage)
            ? ensureInstalledOn(initialPage, playScope).pipe(Effect.ignore)
            : Effect.void
        )
      )
  )

  return {
    isActive: () => active,
    ensureInstalled,
    ensureInstalledOn,
    setFallback: Effect.fnUntraced(function*<R>(handler: Dialog.Handler<R>) {
      const services = yield* Effect.context<R>()
      const nextFallback = (dialog: Dialog.Dialog) =>
        Effect.provideContext(Runtime.runDialogAction(dialog, handler), services)
      yield* ensureInstalled
      fallbackHandler = nextFallback
      active = true
    }),
    enqueue: Effect.fnUntraced(function*<RAction = never, RCheck = never>(expectation: {
      readonly label: string
      readonly matcher?: Runtime.DialogMatcherLike | undefined
      readonly action: Dialog.DialogAction | Dialog.Handler<RAction>
      readonly check?: ((dialog: Dialog.Dialog) => void | Effect.Effect<void, unknown, RCheck>) | undefined
    }) {
      const services = yield* Effect.context<RAction | RCheck>()
      yield* ensureInstalled
      active = true
      queue.push({
        id: nextId++,
        label: expectation.label,
        matcher: expectation.matcher,
        action: (dialog) => Effect.provideContext(Runtime.runDialogAction(dialog, expectation.action), services),
        check: expectation.check === undefined
          ? undefined
          : (dialog) => Effect.provideContext(Runtime.runDialogCheck(dialog, expectation.check!), services)
      })
    }),
    getRemaining: () => queue.slice(),
    getMismatches: () => mismatches.slice(),
    clearMismatches: () => {
      mismatches.length = 0
    }
  }
}

const parseDialogExpectation = (
  actionOrOptions:
    | {
      readonly match?: Dialogs.DialogMatcher | undefined
      readonly action: Dialog.DialogAction | Dialog.Handler<any>
      readonly check?: ((dialog: Dialog.Dialog) => void | Effect.Effect<void, unknown, any>) | undefined
    }
    | Dialog.DialogAction
    | Dialog.Handler<any>
) =>
  Dialog.isDialogAction(actionOrOptions) || typeof actionOrOptions === "function"
    ? { matcher: undefined, action: actionOrOptions, check: undefined }
    : { matcher: actionOrOptions.match, action: actionOrOptions.action, check: actionOrOptions.check }

/** @internal */
export const makePlayDialogs = (
  runStep: RunStep,
  rt: Runtime.PlayRuntime
): Play.PlayDialogs => {
  const dialogs: Play.PlayDialogs = {
    expect(actionOrOptions: any): any {
      const site = Runtime.callSite(dialogs.expect)
      const { action, check, matcher } = parseDialogExpectation(actionOrOptions)
      const label = `Dialogs.expect(${Runtime.formatDialogMatcher(matcher)})`
      return runStep(
        rt.dialogs.enqueue({ label, matcher, action, check }),
        label,
        site
      )
    },

    during(trigger: Effect.Effect<any, any, any>, actionOrOptions: any): any {
      const site = Runtime.callSite(dialogs.during)
      const { matcher } = parseDialogExpectation(actionOrOptions)
      const label = `Dialogs.during(${Runtime.formatDialogMatcher(matcher)})`
      return runStep(
        Dialogs.during(trigger, actionOrOptions),
        label,
        site
      )
    },

    expectAllConsumed() {
      const site = Runtime.callSite(dialogs.expectAllConsumed)
      return runStep(
        Effect.suspend(() => {
          const mismatches = rt.dialogs.getMismatches()
          if (mismatches.length > 0) {
            rt.dialogs.clearMismatches()
            const formatted = Runtime.formatDialogMismatches(mismatches)
            return Effect.fail(
              new Expect.AssertionError({
                assertion: "Dialogs.expectAllConsumed",
                expected: "all expected dialogs to match",
                actual: formatted.actual,
                ...(formatted.cause !== undefined ? { cause: formatted.cause } : {})
              })
            )
          }
          const remaining = rt.dialogs.getRemaining()
          if (remaining.length > 0) {
            return Effect.fail(
              new Expect.AssertionError({
                assertion: "Dialogs.expectAllConsumed",
                expected: "no unconsumed dialog expectations",
                actual: `${remaining.length} unconsumed: ${remaining.map((r) => r.label).join(", ")}`
              })
            )
          }
          return Effect.void
        }),
        "Dialogs.expectAllConsumed()",
        site
      )
    }
  }

  return dialogs
}
