import * as Cause from "effect/Cause"
import type * as Deferred from "effect/Deferred"
import type * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import type * as Fiber from "effect/Fiber"
import * as Inspectable from "effect/Inspectable"
import type * as Option from "effect/Option"
import type * as Scope from "effect/Scope"
import type * as BrowserError from "../../BrowserError.ts"
import * as Dialog from "../../Dialog.ts"
import type * as Intercept from "../../Intercept.ts"
import * as InternalJs from "../../internal/js.ts"
import type * as Page from "../../Page.ts"

/** @internal */
export const MatcherResolverSymbol = Symbol.for("kurogo/testing/Network/matcherResolver")

const StepLabelRegistry = new WeakMap<object, string>()

/** @internal */
export const setStepLabel = <T extends object>(value: T, label: string): T => {
  StepLabelRegistry.set(value, label)
  return value
}

/** @internal */
export const getStepLabel = (value: unknown): string | undefined =>
  typeof value === "object" && value !== null ? StepLabelRegistry.get(value) : undefined

const RawAssertionRegistry = new WeakMap<object, Effect.Effect<void, any, any>>()

/** @internal */
export const setRawAssertion = <T extends object>(value: T, assertion: Effect.Effect<void, any, any>): T => {
  RawAssertionRegistry.set(value, assertion)
  return value
}

/** @internal */
export const getRawAssertion = (value: unknown): Effect.Effect<void, any, any> | undefined =>
  typeof value === "object" && value !== null ? RawAssertionRegistry.get(value) : undefined

/** @internal */
export const callSite = (fn: Function): Error => {
  const site = new Error()
  ;(Error as { captureStackTrace?: (target: object, fn: Function) => void })
    .captureStackTrace?.(site, fn)
  return site
}

/** @internal */
export const pinStack = <E>(error: E, site: Error): E => {
  if (error instanceof Error && site.stack !== undefined) {
    const frames = site.stack.split("\n").slice(1).join("\n")
    if (frames.length > 0) {
      error.stack = `${error.name}: ${error.message}\n${frames}`
    }
  }
  return error
}

/** @internal */
export interface StepRecord {
  readonly index: number
  readonly label: string
  readonly durationMs: number
  readonly status: "passed" | "failed"
}

/** @internal */
export type Restore = <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>

/** @internal */
export interface HeldRequestEntry {
  readonly defName: string
  readonly defKey: object
  readonly page: Page.Page
  readonly request: Intercept.InterceptedRequest
  readonly decision: Deferred.Deferred<Intercept.Action>
  readonly released: Deferred.Deferred<void>
  readonly handlerFiber: Fiber.Fiber<any, any> | undefined
  inspected: boolean
  inspecting: boolean
  resolving: boolean
  kept: boolean
}

/** @internal */
export interface DialogMatcherLike {
  readonly type?: Dialog.Dialog["type"] | undefined
  readonly message?: string | RegExp | undefined
  readonly defaultValue?: string | RegExp | undefined
}

/** @internal */
export interface DialogActionResult {
  readonly action: Dialog.DialogAction
  readonly mismatch?: DialogMismatch | undefined
}

/** @internal */
export interface QueuedDialogExpectation {
  readonly label: string
  readonly matcher?: DialogMatcherLike | undefined
  readonly action: (dialog: Dialog.Dialog) => Effect.Effect<DialogActionResult>
  readonly check?: ((dialog: Dialog.Dialog) => Effect.Effect<DialogMismatch | undefined>) | undefined
}

/** @internal */
export interface DialogMismatch {
  readonly message: string
  readonly cause?: unknown
}

/** @internal */
export interface PendingWaitResult {
  readonly pending: ReadonlyArray<HeldRequestEntry>
  readonly timedOut: Option.Option<Duration.Duration>
}

/** @internal */
export interface RecordedRequestEntry {
  readonly defKey: object
  readonly defName: string
  readonly page: Page.Page
  readonly request: Intercept.InterceptedRequest
  inspected: boolean
  inspecting: boolean
}

/** @internal */
export type RecordedWaitResult =
  | { readonly _tag: "Found"; readonly entry: RecordedRequestEntry }
  | { readonly _tag: "NotRecorded" }
  | {
    readonly _tag: "TimedOut"
    readonly duration: Duration.Duration
    readonly recorded: ReadonlyArray<RecordedRequestEntry>
  }

/** @internal */
export type KeepPendingTarget =
  | { readonly _tag: "Def"; readonly defKey: object; readonly defName: string }
  | { readonly _tag: "Entry"; readonly entry: HeldRequestEntry }

/** @internal */
export interface NetworkController {
  readonly hold: (
    defKey: object,
    defName: string,
    matcher: Intercept.Matcher
  ) => Effect.Effect<void, BrowserError.BrowserError, Page.Page>
  readonly record: (
    defKey: object,
    defName: string,
    matcher: Intercept.Matcher
  ) => Effect.Effect<void, BrowserError.BrowserError, Page.Page>
  readonly mock: <R>(route: Intercept.Route<R>) => Effect.Effect<void, BrowserError.BrowserError, Page.Page | R>
  readonly keepPending: (
    targets: ReadonlyArray<KeepPendingTarget>,
    page: Page.Page
  ) => { readonly expected: string; readonly actual: string } | undefined
  readonly claimEntry: (entry: HeldRequestEntry) => "claimed" | "resolving" | "settled"
  readonly getUnkeptPending: (
    predicate?: ((entry: HeldRequestEntry) => boolean) | undefined
  ) => ReadonlyArray<HeldRequestEntry>
  readonly waitForNext: (
    defKey: object,
    defName: string,
    options?: {
      readonly page?: Page.Page | undefined
      readonly timeout?: Duration.Input | undefined
      readonly includeInspected?: boolean | undefined
      readonly claim?: "inspect" | "resolve" | undefined
      readonly restore?: Restore | undefined
    }
  ) => Effect.Effect<HeldRequestEntry, BrowserError.BrowserError>
  readonly waitForNextRecorded: (
    defKey: object,
    timeout?: Duration.Input | undefined,
    restore?: Restore | undefined
  ) => Effect.Effect<RecordedWaitResult>
  readonly getRecorded: (
    defKey?: object | undefined,
    page?: Page.Page | undefined
  ) => ReadonlyArray<RecordedRequestEntry>
  readonly waitForPending: (
    predicate: (pending: ReadonlyArray<HeldRequestEntry>) => boolean,
    timeout?: Duration.Input | undefined,
    restore?: Restore | undefined,
    page?: Page.Page | undefined
  ) => Effect.Effect<PendingWaitResult>
  readonly getPending: (page?: Page.Page | undefined) => ReadonlyArray<HeldRequestEntry>
  readonly notifyWaiters: () => Effect.Effect<void>
  readonly removeAndResolve: (
    entry: HeldRequestEntry,
    action: Intercept.Action
  ) => Effect.Effect<boolean>
  readonly releaseAll: Effect.Effect<void>
}

/** @internal */
export interface DialogController {
  readonly isActive: () => boolean
  readonly ensureInstalledOn: (
    page: Page.Page,
    scope: Scope.Scope
  ) => Effect.Effect<void, BrowserError.BrowserError>
  readonly setFallback: <R>(
    handler: Dialog.Handler<R>
  ) => Effect.Effect<void, BrowserError.BrowserError, Page.Page | R>
  readonly enqueue: <RAction = never, RCheck = never>(expectation: {
    readonly label: string
    readonly matcher?: DialogMatcherLike | undefined
    readonly action: Dialog.DialogAction | Dialog.Handler<RAction>
    readonly check?: ((dialog: Dialog.Dialog) => void | Effect.Effect<void, unknown, RCheck>) | undefined
  }) => Effect.Effect<void, BrowserError.BrowserError, Page.Page | RAction | RCheck>
  readonly getRemaining: (page?: Page.Page | undefined) => ReadonlyArray<QueuedDialogExpectation>
  readonly getMismatches: (page?: Page.Page | undefined) => ReadonlyArray<DialogMismatch>
  readonly clearMismatches: (page?: Page.Page | undefined) => void
}

/** @internal */
export interface FailureHookContext {
  readonly stepIndex: number
  readonly stepLabel: string
  readonly transcript: ReadonlyArray<StepRecord>
  readonly pendingRequests: ReadonlyArray<string>
  readonly pageErrors: ReadonlyArray<string>
  readonly consoleErrors: ReadonlyArray<string>
  readonly error: unknown
}

/** @internal */
export interface LastFailure {
  readonly playError: unknown
  readonly hookContext: FailureHookContext
  readonly activeTimeout: Duration.Duration | undefined
}

/** @internal */
export interface TimeoutCell {
  value: Duration.Duration | undefined
}

/** @internal */
export interface PlayRuntime {
  readonly scope: Scope.Scope
  readonly network: NetworkController
  readonly dialogs: DialogController
  readonly getFailOnPageError: (page?: Page.Page | undefined) => boolean
  readonly setFailOnPageError: (enabled: boolean, page?: Page.Page | undefined) => Effect.Effect<void>
  readonly getFailOnConsoleError: (page?: Page.Page | undefined) => boolean
  readonly setFailOnConsoleError: (enabled: boolean, page?: Page.Page | undefined) => Effect.Effect<void>
  readonly getFatalPageError: (page?: Page.Page | undefined) => Page.PageErrorEvent | undefined
  readonly consumeFatalPageError: (page?: Page.Page | undefined) => Page.PageErrorEvent | undefined
  readonly getFatalConsoleError: (page?: Page.Page | undefined) => Page.ConsoleMessage | undefined
  readonly consumeFatalConsoleError: (page?: Page.Page | undefined) => Page.ConsoleMessage | undefined
  readonly getPageErrors: () => ReadonlyArray<Page.PageErrorEvent>
  readonly getConsoleErrors: () => ReadonlyArray<Page.ConsoleMessage>
  readonly enterPage: (
    page: Page.Page,
    scope?: Scope.Scope | undefined
  ) => Effect.Effect<PlayRuntime, BrowserError.BrowserError>
  readonly isPageClosed: (page: Page.Page) => boolean
  readonly awaitFatalErrorFor: (page?: Page.Page | undefined) => Effect.Effect<BrowserError.BrowserError>
  readonly raceFatalError: <A, E, R>(
    effect: Effect.Effect<A, E, R>,
    page?: Page.Page | undefined
  ) => Effect.Effect<A, E | BrowserError.BrowserError, R>
  readonly addFailureHook: (
    hook: (
      ctx: FailureHookContext,
      activeTimeout: Duration.Duration | undefined
    ) => Effect.Effect<void, unknown, Page.Page>,
    scope?: Scope.Scope | undefined
  ) => Effect.Effect<void>
  readonly runFailureHooks: (
    ctx: FailureHookContext,
    activeTimeout: Duration.Duration | undefined,
    matchError?: unknown
  ) => Effect.Effect<void, never, Page.Page>
  readonly recordStep: (record: StepRecord) => void
  readonly getTranscript: () => ReadonlyArray<StepRecord>
  readonly nextStepIndex: () => number
  readonly setLastFailure: (failure: LastFailure | undefined) => void
  readonly getLastFailure: () => LastFailure | undefined
}

/** @internal */
export const formatHeldRequest = (entry: {
  readonly defName: string
  readonly request: Intercept.InterceptedRequest
}): string => `${entry.defName} (${entry.request.method} ${entry.request.url})`

/** @internal */
export const formatMatcher = (matcher: string | RegExp): string =>
  typeof matcher === "string" ? JSON.stringify(matcher) : String(matcher)

/** @internal */
export const matchesText = (actual: string, expected: string | RegExp, mode: "exact" | "contains"): boolean => {
  if (expected instanceof RegExp) {
    return InternalJs.testRegExp(expected, actual)
  }
  return mode === "exact" ? actual.trim() === expected.trim() : actual.includes(expected)
}

/** @internal */
export const formatUnknown = (value: unknown): string => {
  if (value instanceof Error) return value.message
  if (typeof value === "string") return value
  if (value === undefined) return "undefined"
  if (
    typeof value === "object" &&
    value !== null &&
    "message" in value &&
    typeof (value as { readonly message?: unknown }).message === "string"
  ) {
    return (value as { readonly message: string }).message
  }
  try {
    return JSON.stringify(value) ?? String(value)
  } catch {
    return Inspectable.toStringUnknown(value, undefined)
  }
}

/** @internal */
export const formatDialogMatcher = (matcher?: DialogMatcherLike | undefined): string => {
  if (matcher === undefined) return "any dialog"
  const parts: Array<string> = []
  if (matcher.type !== undefined) parts.push(`type=${matcher.type}`)
  if (matcher.message !== undefined) parts.push(`message=${formatMatcher(matcher.message)}`)
  if (matcher.defaultValue !== undefined) parts.push(`defaultValue=${formatMatcher(matcher.defaultValue)}`)
  return parts.length === 0 ? "any dialog" : parts.join(", ")
}

/** @internal */
export const validateDialog = (
  dialog: Dialog.Dialog,
  matcher?: DialogMatcherLike | undefined
): DialogMismatch | undefined => {
  if (matcher === undefined) return undefined
  if (matcher.type !== undefined && dialog.type !== matcher.type) {
    return { message: `expected dialog type "${matcher.type}", received "${dialog.type}"` }
  }
  if (matcher.message !== undefined && !matchesText(dialog.message, matcher.message, "exact")) {
    return {
      message: `expected dialog message ${formatMatcher(matcher.message)}, received ${JSON.stringify(dialog.message)}`
    }
  }
  if (
    matcher.defaultValue !== undefined &&
    !matchesText(dialog.defaultValue, matcher.defaultValue, "exact")
  ) {
    return {
      message: `expected dialog defaultValue ${formatMatcher(matcher.defaultValue)}, received ${
        JSON.stringify(dialog.defaultValue)
      }`
    }
  }
  return undefined
}

/** @internal */
export const formatDialogMismatches = (
  mismatches: ReadonlyArray<DialogMismatch>
): { readonly actual: string; readonly cause?: unknown } => {
  const actual = mismatches.length === 1
    ? mismatches[0].message
    : mismatches.map((m, i) => `${i + 1}. ${m.message}`).join("; ")
  const cause = mismatches.find((m) => m.cause !== undefined)?.cause
  return cause !== undefined ? { actual, cause } : { actual }
}

const toDialogMismatch = (cause: Cause.Cause<unknown>): DialogMismatch => {
  const error = Cause.squash(cause)
  return { message: formatUnknown(error), cause: error }
}

/** @internal */
export const rejectThenable = (value: unknown, message: string): Effect.Effect<never> | undefined => {
  if ((typeof value !== "object" || value === null) && typeof value !== "function") {
    return undefined
  }
  let then: unknown
  try {
    then = (value as { readonly then?: unknown }).then
  } catch {
    return undefined
  }
  if (typeof then !== "function") return undefined
  try {
    Reflect.apply(then, value, [() => {}, () => {}])
  } catch {
    // Ignore errors from custom `.then` implementations while suppressing unhandled rejections.
  }
  return Effect.die(new TypeError(message))
}

const PROMISE_DIALOG_CHECK_ERROR = "Dialog check callback must not return a Promise; return void or an Effect instead"

/** @internal */
export const runDialogCheck = <R>(
  dialog: Dialog.Dialog,
  check: (dialog: Dialog.Dialog) => unknown
): Effect.Effect<DialogMismatch | undefined, never, R> =>
  Effect.flatMap(
    Effect.exit(
      Effect.suspend(() => {
        const result = check(dialog)
        const directRejected = rejectThenable(result, PROMISE_DIALOG_CHECK_ERROR)
        if (directRejected !== undefined) return directRejected
        if (Effect.isEffect(result)) {
          return Effect.flatMap(result as Effect.Effect<unknown, unknown, R>, (value) => {
            const yieldedRejected = rejectThenable(value, PROMISE_DIALOG_CHECK_ERROR)
            return yieldedRejected !== undefined ? yieldedRejected : Effect.void
          })
        }
        return Effect.void
      })
    ),
    (exit) => {
      if (Exit.isSuccess(exit)) return Effect.succeed(undefined)
      if (Cause.hasInterruptsOnly(exit.cause)) {
        return Effect.failCause(exit.cause as Cause.Cause<never>)
      }
      return Effect.succeed(toDialogMismatch(exit.cause))
    }
  )

/** @internal */
export const runDialogAction = <R>(
  dialog: Dialog.Dialog,
  action: Dialog.DialogAction | Dialog.Handler<R>
): Effect.Effect<DialogActionResult, never, R> => {
  if (Dialog.isDialogAction(action)) {
    return Effect.succeed({ action })
  }
  return Effect.flatMap(
    Effect.exit(
      Effect.suspend(() => {
        const result = action(dialog)
        return Dialog.isDialogAction(result) ? Effect.succeed(result) : result
      })
    ),
    (exit) => {
      if (Exit.isSuccess(exit)) return Effect.succeed({ action: exit.value })
      if (Cause.hasInterruptsOnly(exit.cause)) {
        return Effect.failCause(exit.cause as Cause.Cause<never>)
      }
      return Effect.succeed({ action: Dialog.dismiss, mismatch: toDialogMismatch(exit.cause) })
    }
  )
}

/** @internal */
export const parseDialogExpectation = (
  actionOrOptions:
    | {
      readonly match?: DialogMatcherLike | undefined
      readonly action: Dialog.DialogAction | Dialog.Handler<any>
      readonly check?: ((dialog: Dialog.Dialog) => any) | undefined
    }
    | Dialog.DialogAction
    | Dialog.Handler<any>
): {
  readonly matcher: DialogMatcherLike | undefined
  readonly action: Dialog.DialogAction | Dialog.Handler<any>
  readonly check: ((dialog: Dialog.Dialog) => any) | undefined
} =>
  Dialog.isDialogAction(actionOrOptions) || typeof actionOrOptions === "function"
    ? { matcher: undefined, action: actionOrOptions, check: undefined }
    : { matcher: actionOrOptions.match, action: actionOrOptions.action, check: actionOrOptions.check }
