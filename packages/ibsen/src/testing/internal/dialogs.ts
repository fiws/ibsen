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

interface PageDialogState {
  readonly queue: Array<Runtime.QueuedDialogExpectation>
  readonly mismatches: Array<Runtime.DialogMismatch>
  fallbackHandler:
    | ((dialog: Dialog.Dialog) => Effect.Effect<Runtime.DialogActionResult>)
    | undefined
}

/** @internal */
export const makeDialogController = (
  initialPage: Page.Page,
  getPageScope: (page: Page.Page) => Scope.Scope
): Runtime.DialogController => {
  const installedPages = new WeakSet<Page.Page>()
  const stateByPage = new Map<Page.Page, PageDialogState>()
  let rootFallbackHandler:
    | ((dialog: Dialog.Dialog) => Effect.Effect<Runtime.DialogActionResult>)
    | undefined = undefined
  let active = false
  let nextId = 1

  const getOrCreateState = (page: Page.Page): PageDialogState => {
    let state = stateByPage.get(page)
    if (state === undefined) {
      state = { queue: [], mismatches: [], fallbackHandler: undefined }
      stateByPage.set(page, state)
    }
    return state
  }

  const ensureInstalledOn = (
    page: Page.Page,
    scope: Scope.Scope
  ): Effect.Effect<void, BrowserError.BrowserError> =>
    Effect.suspend(() => {
      if (installedPages.has(page)) return Effect.void
      const state = getOrCreateState(page)
      return InternalDrivers.getPageDriver(page).onDialog((dialog) =>
        Effect.gen(function*() {
          const next = state.queue.shift()
          if (next !== undefined) {
            const matcherMismatch = Runtime.validateDialog(dialog, next.matcher)
            if (matcherMismatch !== undefined) {
              state.mismatches.push(matcherMismatch)
            } else if (next.check !== undefined) {
              const checkMismatch = yield* next.check(dialog)
              if (checkMismatch !== undefined) {
                state.mismatches.push(checkMismatch)
              }
            }

            const result = yield* next.action(dialog)
            if (result.mismatch !== undefined) {
              state.mismatches.push(result.mismatch)
            }
            return result.action
          }

          const effectiveFallback = state.fallbackHandler ?? rootFallbackHandler
          if (effectiveFallback !== undefined) {
            const result = yield* effectiveFallback(dialog)
            if (result.mismatch !== undefined) {
              state.mismatches.push(result.mismatch)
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
                stateByPage.delete(page)
              })
            )
          })
        )
      )
    })

  const ensureInstalled: Effect.Effect<void, BrowserError.BrowserError, Page.Page> = Effect.flatMap(
    Page.Page,
    (page) => ensureInstalledOn(page, getPageScope(page))
  )

  return {
    isActive: () => active,
    ensureInstalled,
    ensureInstalledOn,
    setFallback: Effect.fnUntraced(function*<R>(handler: Dialog.Handler<R>) {
      const page = yield* Page.Page
      const services = yield* Effect.context<R>()
      const nextFallback = (dialog: Dialog.Dialog) =>
        Effect.provideContext(Runtime.runDialogAction(dialog, handler), services)
      yield* ensureInstalledOn(page, getPageScope(page))
      if (page === initialPage) {
        rootFallbackHandler = nextFallback
      }
      getOrCreateState(page).fallbackHandler = nextFallback
      active = true
    }),
    enqueue: Effect.fnUntraced(function*<RAction = never, RCheck = never>(expectation: {
      readonly label: string
      readonly matcher?: Runtime.DialogMatcherLike | undefined
      readonly action: Dialog.DialogAction | Dialog.Handler<RAction>
      readonly check?: ((dialog: Dialog.Dialog) => void | Effect.Effect<void, unknown, RCheck>) | undefined
    }) {
      const page = yield* Page.Page
      const services = yield* Effect.context<RAction | RCheck>()
      yield* ensureInstalledOn(page, getPageScope(page))
      active = true
      getOrCreateState(page).queue.push({
        id: nextId++,
        label: expectation.label,
        matcher: expectation.matcher,
        action: (dialog) => Effect.provideContext(Runtime.runDialogAction(dialog, expectation.action), services),
        check: expectation.check === undefined
          ? undefined
          : (dialog) => Effect.provideContext(Runtime.runDialogCheck(dialog, expectation.check!), services)
      })
    }),
    getRemaining: (page) => {
      if (page !== undefined) return stateByPage.get(page)?.queue.slice() ?? []
      const out: Array<Runtime.QueuedDialogExpectation> = []
      for (const state of stateByPage.values()) out.push(...state.queue)
      return out
    },
    getMismatches: (page) => {
      if (page !== undefined) return stateByPage.get(page)?.mismatches.slice() ?? []
      const out: Array<Runtime.DialogMismatch> = []
      for (const state of stateByPage.values()) out.push(...state.mismatches)
      return out
    },
    clearMismatches: (page) => {
      if (page !== undefined) {
        const state = stateByPage.get(page)
        if (state !== undefined) state.mismatches.length = 0
        return
      }
      for (const state of stateByPage.values()) state.mismatches.length = 0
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
  rt: Runtime.PlayRuntime,
  page: Page.Page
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
          const mismatches = rt.dialogs.getMismatches(page)
          if (mismatches.length > 0) {
            rt.dialogs.clearMismatches(page)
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
          const remaining = rt.dialogs.getRemaining(page)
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
