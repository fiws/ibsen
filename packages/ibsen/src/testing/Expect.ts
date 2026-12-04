/**
 * Web-first, auto-retrying browser assertions for {@link Locator.Locator},
 * {@link Frame.Frame}, and {@link Page.Page} state.
 *
 * Every assertion in `Expect` is a standard `Effect` that polls until the
 * target condition holds or the timeout expires (honoring
 * `Browser.DefaultTimeout`, falling back to the browser's configured
 * `defaultTimeout` and then `"5 seconds"` when unset), failing
 * with a structured {@link AssertionError} containing both expected and
 * last-observed state. Assertions compose standalone inside `Effect.gen` tests,
 * via `play.expect(...)` / `play.run(...)`, and can be negated with {@link not}.
 *
 * @stability experimental
 * @since 4.1.6
 */
import * as Cause from "effect/Cause"
import * as Context from "effect/Context"
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Function from "effect/Function"
import * as Option from "effect/Option"
import * as Predicate from "effect/Predicate"
import * as Schedule from "effect/Schedule"
import * as Schema from "effect/Schema"
import type * as Types from "effect/Types"
import * as BrowserError from "../BrowserError.ts"
import type * as Frame from "../Frame.ts"
import * as InternalDrivers from "../internal/drivers.ts"
import * as InternalEncoding from "../internal/encoding.ts"
import * as InternalErrors from "../internal/errors.ts"
import * as InternalJs from "../internal/js.ts"
import * as InternalStoryRecorder from "../internal/storyRecorder.ts"
import * as Locator from "../Locator.ts"
import * as Page from "../Page.ts"
import * as Runtime from "./internal/runtime.ts"

/**
 * Runtime type identifier for {@link AssertionError} instances.
 *
 * @stability experimental
 * @category type IDs
 * @since 4.1.6
 */
export const AssertionErrorTypeId = "~ibsen/testing/Expect/AssertionError" as const

/**
 * Runtime type identifier for {@link Assertion} effects.
 *
 * @stability experimental
 * @category type IDs
 * @since 4.1.6
 */
export const AssertionTypeId = "~ibsen/testing/Expect/Assertion" as const

const DEFAULT_ASSERTION_TIMEOUT = Duration.seconds(5)
const DEFAULT_POLL_INTERVAL = Duration.millis(50)

/**
 * Error produced when an auto-retrying browser assertion fails or times out.
 *
 * @see {@link isAssertionError} for refining unknown values to `AssertionError`
 * @see {@link Assertion} for the assertion effect type that fails with this error
 *
 * @stability experimental
 * @category errors
 * @since 4.1.6
 */
export class AssertionError extends Schema.Error<AssertionError>(
  "ibsen/testing/Expect/AssertionError"
)({
  _tag: Schema.tag("AssertionError"),
  assertion: Schema.String,
  expected: Schema.String,
  actual: Schema.optional(Schema.String),
  selector: Schema.optional(Schema.String),
  description: Schema.optional(Schema.String),
  duration: Schema.optional(Schema.String),
  cause: Schema.optional(Schema.Defect())
}) {
  readonly [AssertionErrorTypeId] = AssertionErrorTypeId

  override get message(): string {
    const target = this.description !== undefined && this.selector !== undefined
      ? ` [${this.description}] ("${this.selector}")`
      : this.description !== undefined
      ? ` [${this.description}]`
      : this.selector !== undefined
      ? ` ("${this.selector}")`
      : ""
    const lines = [
      `${this.assertion}${target} failed${this.duration !== undefined ? ` after ${this.duration}` : ""}`,
      `  Expected: ${this.expected}`
    ]
    if (this.actual !== undefined) {
      lines.push(`  Received: ${this.actual}`)
    }
    return lines.join("\n")
  }
}

/**
 * Returns whether a value is an {@link AssertionError}.
 *
 * @see {@link AssertionError}
 *
 * @stability experimental
 * @category guards
 * @since 4.1.6
 */
export const isAssertionError = (u: unknown): u is AssertionError => Predicate.hasProperty(u, AssertionErrorTypeId)

/**
 * Polling options shared by `Expect` assertions.
 *
 * @see {@link Assertion}
 *
 * @stability experimental
 * @category models
 * @since 4.1.6
 */
export interface ExpectOptions {
  /** Maximum time to keep retrying before failing with {@link AssertionError}. Overrides `Browser.DefaultTimeout` and browser-level `defaultTimeout`. */
  readonly timeout?: Duration.Input | undefined
  /** Delay between polling attempts. Defaults to `"50 millis"`. */
  readonly interval?: Duration.Input | undefined
}

/**
 * Auto-retrying assertion `Effect` that can be run directly, via
 * `play.run(...)`, or negated via {@link not}.
 *
 * @see {@link isAssertion} for checking whether a value is an `Assertion`
 * @see {@link AssertionError} for the failure type produced on timeout or mismatch
 * @see {@link not} for negating an assertion
 *
 * @stability experimental
 * @category models
 * @since 4.1.6
 */
export interface Assertion<out E = BrowserError.BrowserError, out R = never>
  extends Effect.Effect<void, AssertionError | E, R>
{
  readonly [AssertionTypeId]: typeof AssertionTypeId
}

/**
 * Returns whether a value is an `Expect` {@link Assertion}.
 *
 * @see {@link Assertion}
 * @see {@link AssertionTypeId}
 *
 * @stability experimental
 * @category guards
 * @since 4.1.6
 */
export const isAssertion = (u: unknown): u is Assertion<unknown, unknown> => Predicate.hasProperty(u, AssertionTypeId)

type ProbeOutcome =
  | { readonly _tag: "Match"; readonly actual: string; readonly cause?: unknown }
  | { readonly _tag: "Mismatch"; readonly actual: string; readonly cause?: unknown }
  | { readonly _tag: "Unavailable"; readonly actual: string; readonly cause?: unknown }

interface ProbeDescriptor<E, R> {
  readonly assertion: string
  readonly expected: string
  readonly negatedExpected: string
  readonly selector?: string | undefined
  readonly description?: string | undefined
  readonly label: string
  readonly probe: Effect.Effect<ProbeOutcome, E, R>
}

interface NegationContext {
  readonly negated: boolean
  readonly timeout: Duration.Input | undefined
  readonly interval: Duration.Input | undefined
  readonly claim: () => boolean
}

const NegationRef: Context.Reference<NegationContext | undefined> = Context.Reference<NegationContext | undefined>(
  "ibsen/testing/Expect/Negation",
  {
    defaultValue: () => undefined
  }
)

const makeAssertion = <E, R>(
  effect: Effect.Effect<void, AssertionError | E, R>
): Assertion<E, R> =>
  Object.defineProperty(effect, AssertionTypeId, {
    value: AssertionTypeId,
    enumerable: false
  }) as Assertion<E, R>

const isRetryableProbeError = (error: unknown): boolean => {
  if (Schema.isSchemaError(error)) return true
  if (!BrowserError.isBrowserError(error)) return false
  const tag = error.reason._tag
  if (tag === "TimeoutError" || tag === "StrictModeError") return true
  return InternalErrors.isTransientEvaluationError(error)
}

const resolveTimeout = (
  explicitInput: Duration.Input | undefined
): Effect.Effect<Duration.Duration> => {
  if (explicitInput !== undefined) {
    return Effect.succeed(Duration.fromInputUnsafe(explicitInput))
  }
  return Effect.flatMap(InternalErrors.DefaultTimeout, (ambient) => {
    if (ambient !== undefined) {
      return Effect.succeed(ambient)
    }
    return Effect.map(Effect.serviceOption(Page.Page), (maybePage) => {
      const browserDefault = Option.isSome(maybePage) &&
          typeof maybePage.value === "object" &&
          maybePage.value !== null &&
          InternalDrivers.PageDriverSymbol in maybePage.value
        ? InternalDrivers.getPageDriver(maybePage.value).defaultTimeout
        : undefined
      return browserDefault ?? DEFAULT_ASSERTION_TIMEOUT
    })
  })
}

const pollProbe = <E, R>(
  descriptor: ProbeDescriptor<E, R>,
  options?: ExpectOptions | undefined
): Assertion<E, R> => {
  const effect = Effect.suspend(() =>
    Effect.flatMap(NegationRef, (negation) => {
      const claimed = negation !== undefined && negation.claim()
      const isNegated = claimed && negation.negated
      const effectiveTimeoutInput = claimed
        ? negation.timeout ?? options?.timeout
        : options?.timeout
      const effectiveIntervalInput = claimed
        ? negation.interval ?? options?.interval
        : options?.interval

      return Effect.flatMap(resolveTimeout(effectiveTimeoutInput), (timeout) => {
        const interval = effectiveIntervalInput !== undefined
          ? Duration.fromInputUnsafe(effectiveIntervalInput)
          : DEFAULT_POLL_INTERVAL

        let lastActual: string | undefined = undefined
        let lastCause: unknown = undefined

        const makeFailure = (durationLabel?: string): AssertionError =>
          new AssertionError({
            assertion: isNegated ? `Expect.not(${descriptor.assertion})` : descriptor.assertion,
            expected: isNegated ? descriptor.negatedExpected : descriptor.expected,
            ...(lastActual !== undefined ? { actual: lastActual } : {}),
            ...(descriptor.selector !== undefined ? { selector: descriptor.selector } : {}),
            ...(descriptor.description !== undefined ? { description: descriptor.description } : {}),
            ...(durationLabel !== undefined ? { duration: durationLabel } : {}),
            ...(lastCause !== undefined ? { cause: lastCause } : {})
          })

        const isolatedProbe = Effect.provideService(descriptor.probe, NegationRef, undefined)

        const attempt: Effect.Effect<boolean, E, R> = Effect.catch(
          Effect.map(isolatedProbe, (outcome) => {
            lastActual = outcome.actual
            lastCause = outcome.cause
            return isNegated ? outcome._tag === "Mismatch" : outcome._tag === "Match"
          }),
          (error) => {
            if (isRetryableProbeError(error)) {
              lastActual = Runtime.formatUnknown(error)
              lastCause = error
              return Effect.succeed(false)
            }
            return Effect.fail(error)
          }
        )

        if (Duration.isZero(timeout)) {
          return Effect.flatMap(attempt, (matched) =>
            matched ? Effect.void : Effect.fail(makeFailure(Duration.format(timeout))))
        }

        const loop: Effect.Effect<void, E, R> = attempt.pipe(
          Effect.repeat({
            schedule: Schedule.spaced(interval),
            until: (matched) =>
              matched
          }),
          Effect.asVoid
        )

        if (Duration.equals(timeout, Duration.infinity)) {
          return loop
        }

        return Effect.timeoutOrElse(loop, {
          duration: timeout,
          orElse: () => Effect.fail(makeFailure(Duration.format(timeout)))
        })
      })
    })
  )

  return Runtime.setStepLabel(makeAssertion(effect), descriptor.label)
}

type StrictProbeResult<A> =
  | { readonly status: "none" }
  | { readonly status: "multiple"; readonly count: number }
  | { readonly status: "ok"; readonly value: A }

type VisibilitySnapshot = {
  readonly count: number
  readonly anyVisible: boolean
}

const toStrictOutcome = <A>(
  result: StrictProbeResult<A>,
  evaluate: (value: A) => ProbeOutcome
): ProbeOutcome => {
  if (result.status === "none") {
    return { _tag: "Unavailable", actual: "0 matching elements" }
  }
  if (result.status === "multiple") {
    return { _tag: "Unavailable", actual: `${result.count} matching elements (strict mode violation)` }
  }
  return evaluate(result.value)
}

const probeVisibility = (
  locator: Locator.Locator
): Effect.Effect<VisibilitySnapshot, BrowserError.BrowserError, Frame.Frame> =>
  Locator.evaluateAll(locator, (els): VisibilitySnapshot => {
    const checkVisible = (el: Element): boolean => {
      if (!el.isConnected) return false
      const win = el.ownerDocument?.defaultView
      if (!win) return false
      const style = win.getComputedStyle(el)
      if (!style || style.visibility === "hidden" || style.visibility === "collapse" || style.display === "none") {
        return false
      }
      const rect = el.getBoundingClientRect()
      return rect.width > 0 && rect.height > 0
    }
    return {
      count: els.length,
      anyVisible: els.some(checkVisible)
    }
  })

const probeDisabled = (
  locator: Locator.Locator
): Effect.Effect<StrictProbeResult<boolean>, BrowserError.BrowserError, Frame.Frame> =>
  Locator.evaluateAll(locator, (els): StrictProbeResult<boolean> => {
    if (els.length === 0) return { status: "none" }
    if (els.length > 1) return { status: "multiple", count: els.length }
    const el = els[0] as Element & { readonly disabled?: boolean }
    const isDis = el.disabled === true ||
      el.getAttribute("aria-disabled") === "true" ||
      (typeof el.matches === "function" && el.matches(":disabled"))
    return { status: "ok", value: isDis }
  })

const probeChecked = (
  locator: Locator.Locator
): Effect.Effect<StrictProbeResult<boolean>, BrowserError.BrowserError, Frame.Frame> =>
  Locator.evaluateAll(locator, (els): StrictProbeResult<boolean> => {
    if (els.length === 0) return { status: "none" }
    if (els.length > 1) return { status: "multiple", count: els.length }
    const el = els[0] as Element & { readonly checked?: boolean }
    return {
      status: "ok",
      value: Boolean(el.checked || el.getAttribute("aria-checked") === "true")
    }
  })

const probeFocused = (
  locator: Locator.Locator
): Effect.Effect<StrictProbeResult<boolean>, BrowserError.BrowserError, Frame.Frame> =>
  Locator.evaluateAll(locator, (els): StrictProbeResult<boolean> => {
    if (els.length === 0) return { status: "none" }
    if (els.length > 1) return { status: "multiple", count: els.length }
    const el = els[0]
    return { status: "ok", value: el === el.ownerDocument?.activeElement }
  })

const probeInnerText = (
  locator: Locator.Locator
): Effect.Effect<StrictProbeResult<string>, BrowserError.BrowserError, Frame.Frame> =>
  Locator.evaluateAll(locator, (els): StrictProbeResult<string> => {
    if (els.length === 0) return { status: "none" }
    if (els.length > 1) return { status: "multiple", count: els.length }
    const el = els[0] as Element & { readonly innerText?: string }
    return { status: "ok", value: el.innerText ?? "" }
  })

const probeInputValue = (
  locator: Locator.Locator
): Effect.Effect<StrictProbeResult<string>, BrowserError.BrowserError, Frame.Frame> =>
  Locator.evaluateAll(locator, (els): StrictProbeResult<string> => {
    if (els.length === 0) return { status: "none" }
    if (els.length > 1) return { status: "multiple", count: els.length }
    const el = els[0] as Element & { readonly value?: unknown }
    return { status: "ok", value: String(el.value ?? "") }
  })

const probeAttribute = (
  locator: Locator.Locator,
  name: string
): Effect.Effect<StrictProbeResult<string | null>, BrowserError.BrowserError, Frame.Frame> =>
  Locator.evaluateAll(
    locator,
    (els, attrName: string): StrictProbeResult<string | null> => {
      if (els.length === 0) return { status: "none" }
      if (els.length > 1) return { status: "multiple", count: els.length }
      return { status: "ok", value: els[0].getAttribute(attrName) }
    },
    name
  )

const probeAttributes = (
  locator: Locator.Locator,
  names: ReadonlyArray<string>
): Effect.Effect<StrictProbeResult<ReadonlyArray<string | null>>, BrowserError.BrowserError, Frame.Frame> =>
  Locator.evaluateAll(
    locator,
    (els, attrNames: ReadonlyArray<string>): StrictProbeResult<Array<string | null>> => {
      if (els.length === 0) return { status: "none" }
      if (els.length > 1) return { status: "multiple", count: els.length }
      const out: Array<string | null> = []
      for (const name of attrNames) {
        out.push(els[0].getAttribute(name))
      }
      return { status: "ok", value: out }
    },
    names
  )

const probeInViewport = (
  locator: Locator.Locator,
  ratio?: number | undefined
): Effect.Effect<StrictProbeResult<boolean>, BrowserError.BrowserError, Frame.Frame> =>
  Locator.evaluateAll(
    locator,
    (els, minRatio: number | null): StrictProbeResult<boolean> => {
      if (els.length === 0) return { status: "none" }
      if (els.length > 1) return { status: "multiple", count: els.length }
      const el = els[0]
      if (!el.isConnected) return { status: "ok", value: false }
      let curDoc: Document | null | undefined = el.ownerDocument
      let curWin: Window | null | undefined = curDoc?.defaultView
      if (!curWin) return { status: "ok", value: false }
      const style = curWin.getComputedStyle(el)
      if (!style || style.visibility === "hidden" || style.visibility === "collapse" || style.display === "none") {
        return { status: "ok", value: false }
      }
      const rect = el.getBoundingClientRect()
      if (rect.width <= 0 || rect.height <= 0) {
        return { status: "ok", value: false }
      }
      const area = rect.width * rect.height
      let left = rect.left
      let top = rect.top
      let right = rect.right
      let bottom = rect.bottom
      while (curWin) {
        const viewportWidth = curWin.innerWidth || curDoc?.documentElement?.clientWidth || 0
        const viewportHeight = curWin.innerHeight || curDoc?.documentElement?.clientHeight || 0
        if (viewportWidth <= 0 || viewportHeight <= 0) {
          return { status: "ok", value: false }
        }
        left = Math.max(left, 0)
        top = Math.max(top, 0)
        right = Math.min(right, viewportWidth)
        bottom = Math.min(bottom, viewportHeight)
        if (right <= left || bottom <= top) {
          return { status: "ok", value: false }
        }
        let frameEl: Element | null = null
        let parentDoc: Document | null | undefined = null
        let parentWin: Window | null | undefined = null
        try {
          frameEl = curWin.frameElement ?? null
          if (frameEl) {
            if (!frameEl.isConnected) return { status: "ok", value: false }
            parentDoc = frameEl.ownerDocument
            parentWin = parentDoc?.defaultView
          }
        } catch {
          break
        }
        if (!frameEl || !parentWin || parentWin === curWin) break
        const frameStyle = typeof parentWin.getComputedStyle === "function"
          ? parentWin.getComputedStyle(frameEl)
          : null
        if (
          frameStyle &&
          (frameStyle.visibility === "hidden" ||
            frameStyle.visibility === "collapse" ||
            frameStyle.display === "none")
        ) {
          return { status: "ok", value: false }
        }
        const frameRect = frameEl.getBoundingClientRect()
        if (frameRect.width <= 0 || frameRect.height <= 0) {
          return { status: "ok", value: false }
        }
        const bl = frameStyle ? parseFloat(frameStyle.borderLeftWidth) || 0 : 0
        const bt = frameStyle ? parseFloat(frameStyle.borderTopWidth) || 0 : 0
        const br = frameStyle ? parseFloat(frameStyle.borderRightWidth) || 0 : 0
        const bb = frameStyle ? parseFloat(frameStyle.borderBottomWidth) || 0 : 0
        const pl = frameStyle ? parseFloat(frameStyle.paddingLeft) || 0 : 0
        const pt = frameStyle ? parseFloat(frameStyle.paddingTop) || 0 : 0
        const pr = frameStyle ? parseFloat(frameStyle.paddingRight) || 0 : 0
        const pb = frameStyle ? parseFloat(frameStyle.paddingBottom) || 0 : 0
        const contentLeft = frameRect.left + bl + pl
        const contentTop = frameRect.top + bt + pt
        const contentRight = frameRect.right - br - pr
        const contentBottom = frameRect.bottom - bb - pb
        if (contentRight <= contentLeft || contentBottom <= contentTop) {
          return { status: "ok", value: false }
        }
        left = Math.max(left + contentLeft, contentLeft)
        top = Math.max(top + contentTop, contentTop)
        right = Math.min(right + contentLeft, contentRight)
        bottom = Math.min(bottom + contentTop, contentBottom)
        if (right <= left || bottom <= top) {
          return { status: "ok", value: false }
        }
        curDoc = parentDoc
        curWin = parentWin
      }
      if (minRatio !== null && minRatio > 0) {
        const visibleArea = (right - left) * (bottom - top)
        return { status: "ok", value: visibleArea / area >= minRatio }
      }
      return { status: "ok", value: true }
    },
    ratio ?? null
  )

const probeEditable = (
  locator: Locator.Locator
): Effect.Effect<
  StrictProbeResult<{ readonly editable: boolean; readonly reason: string }>,
  BrowserError.BrowserError,
  Frame.Frame
> =>
  Locator.evaluateAll(locator, (els): StrictProbeResult<{ readonly editable: boolean; readonly reason: string }> => {
    if (els.length === 0) return { status: "none" }
    if (els.length > 1) return { status: "multiple", count: els.length }
    const el = els[0] as Element & {
      readonly type?: string
      readonly disabled?: boolean
      readonly readOnly?: boolean
      readonly isContentEditable?: boolean
    }
    const tag = (el.tagName || "").toLowerCase()
    const inputType = tag === "input"
      ? (typeof el.type === "string" && el.type.length > 0 ? el.type : el.getAttribute("type") || "text")
        .trim()
        .toLowerCase()
      : ""
    const isEditableInput = tag === "input" &&
      inputType !== "hidden" &&
      inputType !== "button" &&
      inputType !== "submit" &&
      inputType !== "reset" &&
      inputType !== "image" &&
      inputType !== "checkbox" &&
      inputType !== "radio" &&
      inputType !== "file"
    const isFormEditable = isEditableInput || tag === "textarea" || tag === "select"
    const isContentEditable = el.isContentEditable === true
    const role = (el.getAttribute("role") || "").toLowerCase()
    const isEditableRole = role === "textbox" || role === "searchbox" || role === "spinbutton" || role === "combobox"
    if (!isFormEditable && !isContentEditable && !isEditableRole) {
      return { status: "ok", value: { editable: false, reason: "not editable" } }
    }
    const isDis = el.disabled === true ||
      el.getAttribute("aria-disabled") === "true" ||
      (typeof el.matches === "function" && el.matches(":disabled"))
    if (isDis) {
      return { status: "ok", value: { editable: false, reason: "disabled" } }
    }
    const isReadOnly = el.readOnly === true ||
      el.getAttribute("readonly") !== null ||
      el.getAttribute("aria-readonly") === "true"
    if (isReadOnly) {
      return { status: "ok", value: { editable: false, reason: "readonly" } }
    }
    return { status: "ok", value: { editable: true, reason: "editable" } }
  })

const probeTextContent = (
  locator: Locator.Locator
): Effect.Effect<StrictProbeResult<string>, BrowserError.BrowserError, Frame.Frame> =>
  Locator.evaluateAll(locator, (els): StrictProbeResult<string> => {
    if (els.length === 0) return { status: "none" }
    if (els.length > 1) return { status: "multiple", count: els.length }
    return { status: "ok", value: els[0].textContent ?? "" }
  })

const probeCssProperty = (
  locator: Locator.Locator,
  property: string
): Effect.Effect<StrictProbeResult<string>, BrowserError.BrowserError, Frame.Frame> =>
  Locator.evaluateAll(
    locator,
    (els, propName: string): StrictProbeResult<string> => {
      if (els.length === 0) return { status: "none" }
      if (els.length > 1) return { status: "multiple", count: els.length }
      const el = els[0]
      const win = el.ownerDocument?.defaultView
      if (!win) return { status: "ok", value: "" }
      return { status: "ok", value: win.getComputedStyle(el).getPropertyValue(propName).trim() }
    },
    property
  )

// -----------------------------------------------------------------------------
// Element visibility & presence
// -----------------------------------------------------------------------------

/**
 * Asserts that `locator` resolves to a single visible element in the ambient
 * {@link Frame.Frame}.
 *
 * **Gotchas**
 *
 * - Enforces strict matching when more than one element matches `locator`,
 *   failing with a strict-mode violation consistent with
 *   {@link Locator.waitFor} (`"visible"`).
 * - Matching zero elements is treated as a mismatch rather than unavailable so
 *   negating with {@link not} (`Expect.not(Expect.visible(loc))`) passes once
 *   the element is hidden or detached.
 *
 * @see {@link hidden} for asserting an element is hidden or detached
 * @see {@link not} to negate any assertion
 *
 * @stability experimental
 * @category assertions
 * @since 4.1.6
 */
export const visible: {
  (options?: ExpectOptions | undefined): (locator: Locator.Locator) => Assertion<BrowserError.BrowserError, Frame.Frame>
  (locator: Locator.Locator, options?: ExpectOptions | undefined): Assertion<BrowserError.BrowserError, Frame.Frame>
} = Function.dual(
  (args) => Locator.isLocator(args[0]),
  (locator: Locator.Locator, options?: ExpectOptions | undefined): Assertion<BrowserError.BrowserError, Frame.Frame> =>
    pollProbe(
      {
        assertion: "Expect.visible",
        expected: "element to be visible",
        negatedExpected: "element not to be visible",
        selector: locator.selector,
        description: locator.description,
        label: `Expect.visible ${InternalStoryRecorder.formatLocator(locator)}`,
        probe: Effect.map(probeVisibility(locator), ({ anyVisible, count }): ProbeOutcome => {
          if (count === 0) {
            return { _tag: "Mismatch", actual: "hidden or not found" }
          }
          if (count > 1) {
            return { _tag: "Unavailable", actual: `${count} matching elements (strict mode violation)` }
          }
          return anyVisible
            ? { _tag: "Match", actual: "visible" }
            : { _tag: "Mismatch", actual: "hidden" }
        })
      },
      options
    )
)

/**
 * Asserts that `locator` matches no elements or that none of its matched
 * elements are visible in the ambient {@link Frame.Frame}.
 *
 * **Gotchas**
 *
 * Unlike strict single-element assertions ({@link enabled}, {@link text},
 * {@link value}, etc.), `hidden` allows 0 or multiple matching elements and
 * passes whenever none of them are visible, matching {@link Locator.waitFor}
 * (`"hidden"`).
 *
 * @see {@link visible} for asserting visibility
 * @see {@link detached} for asserting no matching elements exist in the DOM
 *
 * @stability experimental
 * @category assertions
 * @since 4.1.6
 */
export const hidden: {
  (options?: ExpectOptions | undefined): (locator: Locator.Locator) => Assertion<BrowserError.BrowserError, Frame.Frame>
  (locator: Locator.Locator, options?: ExpectOptions | undefined): Assertion<BrowserError.BrowserError, Frame.Frame>
} = Function.dual(
  (args) => Locator.isLocator(args[0]),
  (locator: Locator.Locator, options?: ExpectOptions | undefined): Assertion<BrowserError.BrowserError, Frame.Frame> =>
    pollProbe(
      {
        assertion: "Expect.hidden",
        expected: "element to be hidden",
        negatedExpected: "element not to be hidden",
        selector: locator.selector,
        description: locator.description,
        label: `Expect.hidden ${InternalStoryRecorder.formatLocator(locator)}`,
        probe: Effect.map(probeVisibility(locator), ({ anyVisible, count }): ProbeOutcome =>
          count === 0 || !anyVisible
            ? { _tag: "Match", actual: "hidden" }
            : { _tag: "Mismatch", actual: "visible" })
      },
      options
    )
)

/**
 * Asserts that at least one element matching `locator` is attached to the DOM
 * in the ambient {@link Frame.Frame}.
 *
 * @see {@link detached} for asserting no matching elements are in the DOM
 * @see {@link count} for asserting an exact or predicate-matched element count
 *
 * @stability experimental
 * @category assertions
 * @since 4.1.6
 */
export const attached: {
  (options?: ExpectOptions | undefined): (locator: Locator.Locator) => Assertion<BrowserError.BrowserError, Frame.Frame>
  (locator: Locator.Locator, options?: ExpectOptions | undefined): Assertion<BrowserError.BrowserError, Frame.Frame>
} = Function.dual(
  (args) => Locator.isLocator(args[0]),
  (locator: Locator.Locator, options?: ExpectOptions | undefined): Assertion<BrowserError.BrowserError, Frame.Frame> =>
    pollProbe(
      {
        assertion: "Expect.attached",
        expected: "element to be attached to DOM",
        negatedExpected: "element to be detached from DOM",
        selector: locator.selector,
        description: locator.description,
        label: `Expect.attached ${InternalStoryRecorder.formatLocator(locator)}`,
        probe: Effect.map(Locator.count(locator), (n): ProbeOutcome =>
          n > 0
            ? { _tag: "Match", actual: `${n} matching element${n === 1 ? "" : "s"}` }
            : { _tag: "Mismatch", actual: "0 matching elements" })
      },
      options
    )
)

/**
 * Asserts that no element matching `locator` is attached to the DOM in the
 * ambient {@link Frame.Frame}.
 *
 * @see {@link attached} for asserting DOM presence
 * @see {@link hidden} for allowing hidden elements to remain in the DOM
 *
 * @stability experimental
 * @category assertions
 * @since 4.1.6
 */
export const detached: {
  (options?: ExpectOptions | undefined): (locator: Locator.Locator) => Assertion<BrowserError.BrowserError, Frame.Frame>
  (locator: Locator.Locator, options?: ExpectOptions | undefined): Assertion<BrowserError.BrowserError, Frame.Frame>
} = Function.dual(
  (args) => Locator.isLocator(args[0]),
  (locator: Locator.Locator, options?: ExpectOptions | undefined): Assertion<BrowserError.BrowserError, Frame.Frame> =>
    pollProbe(
      {
        assertion: "Expect.detached",
        expected: "element to be detached from DOM",
        negatedExpected: "element to be attached to DOM",
        selector: locator.selector,
        description: locator.description,
        label: `Expect.detached ${InternalStoryRecorder.formatLocator(locator)}`,
        probe: Effect.map(Locator.count(locator), (n): ProbeOutcome =>
          n === 0
            ? { _tag: "Match", actual: "0 matching elements" }
            : { _tag: "Mismatch", actual: `${n} matching element${n === 1 ? "" : "s"}` })
      },
      options
    )
)

/**
 * Asserts that the number of elements matched by `locator` equals `expected`
 * or satisfies the predicate `expected`.
 *
 * @see {@link attached} for asserting at least one matching element
 * @see {@link detached} for asserting zero matching elements
 *
 * @stability experimental
 * @category assertions
 * @since 4.1.6
 */
export const count: {
  (
    expected: number | ((count: number) => boolean),
    options?: ExpectOptions | undefined
  ): (locator: Locator.Locator) => Assertion<BrowserError.BrowserError, Frame.Frame>
  (
    locator: Locator.Locator,
    expected: number | ((count: number) => boolean),
    options?: ExpectOptions | undefined
  ): Assertion<BrowserError.BrowserError, Frame.Frame>
} = Function.dual(
  (args) => Locator.isLocator(args[0]),
  (
    locator: Locator.Locator,
    expected: number | ((count: number) => boolean),
    options?: ExpectOptions | undefined
  ): Assertion<BrowserError.BrowserError, Frame.Frame> => {
    const desc = typeof expected === "number" ? String(expected) : "<predicate>"
    return pollProbe(
      {
        assertion: "Expect.count",
        expected: `count ${typeof expected === "number" ? `to be ${expected}` : "to satisfy predicate"}`,
        negatedExpected: `count not ${typeof expected === "number" ? `to be ${expected}` : "to satisfy predicate"}`,
        selector: locator.selector,
        description: locator.description,
        label: `Expect.count ${InternalStoryRecorder.formatLocator(locator)} (${desc})`,
        probe: Effect.flatMap(Locator.count(locator), (n): Effect.Effect<ProbeOutcome> => {
          if (typeof expected === "number") {
            return Effect.succeed<ProbeOutcome>({ _tag: n === expected ? "Match" : "Mismatch", actual: String(n) })
          }
          return Effect.try(() => expected(n)).pipe(
            Effect.match({
              onFailure: (err): ProbeOutcome => ({
                _tag: "Mismatch",
                actual: Runtime.formatUnknown(err.cause),
                cause: err.cause
              }),
              onSuccess: (ok): ProbeOutcome => ({
                _tag: ok ? "Match" : "Mismatch",
                actual: String(n)
              })
            })
          )
        })
      },
      options
    )
  }
)

/**
 * Asserts that the strict element matched by `locator` intersects the current
 * viewport with non-zero visible area in the ambient {@link Frame.Frame}.
 *
 * **Details**
 *
 * Checks that the element is connected, not hidden via `display: none` or
 * `visibility: hidden`/`collapse`, has non-zero layout dimensions, and overlaps
 * the frame's viewport rectangle (clipped through any same-origin ancestor
 * `<iframe>` viewports). Pass `ratio` (between `0` and `1`) to require at least
 * that fraction of the element's area to be visible in the viewport.
 *
 * **Gotchas**
 *
 * - Enforces strict single-element matching: matching 0 or more than 1 element
 *   fails even when negated with {@link not}.
 * - Fails immediately with {@link BrowserError.EvaluationError} if `ratio` is
 *   not a finite number between `0` and `1`.
 *
 * @see {@link visible} for asserting visibility regardless of scroll position
 * @see {@link not} to negate any assertion
 *
 * @stability experimental
 * @category assertions
 * @since 4.1.6
 */
export const inViewport: {
  (
    options?: (ExpectOptions & { readonly ratio?: number | undefined }) | undefined
  ): (locator: Locator.Locator) => Assertion<BrowserError.BrowserError, Frame.Frame>
  (
    locator: Locator.Locator,
    options?: (ExpectOptions & { readonly ratio?: number | undefined }) | undefined
  ): Assertion<BrowserError.BrowserError, Frame.Frame>
} = Function.dual(
  (args) => Locator.isLocator(args[0]),
  (
    locator: Locator.Locator,
    options?: (ExpectOptions & { readonly ratio?: number | undefined }) | undefined
  ): Assertion<BrowserError.BrowserError, Frame.Frame> => {
    const label = `Expect.inViewport ${InternalStoryRecorder.formatLocator(locator)}`
    const ratio = options?.ratio
    if (ratio !== undefined && (!Number.isFinite(ratio) || ratio < 0 || ratio > 1)) {
      return Runtime.setStepLabel(
        makeAssertion(
          Effect.fail(
            InternalErrors.fromReason(
              new BrowserError.EvaluationError({
                text: `Expect.inViewport requires ratio to be a finite number between 0 and 1, received ${
                  String(ratio)
                }`
              })
            )
          )
        ),
        label
      )
    }
    const ratioSuffix = ratio !== undefined && ratio > 0 ? ` (ratio >= ${ratio})` : ""
    return pollProbe(
      {
        assertion: "Expect.inViewport",
        expected: `element to be in viewport${ratioSuffix}`,
        negatedExpected: `element not to be in viewport${ratioSuffix}`,
        selector: locator.selector,
        description: locator.description,
        label,
        probe: Effect.map(
          probeInViewport(locator, ratio),
          (result) =>
            toStrictOutcome(result, (inVp): ProbeOutcome => ({
              _tag: inVp ? "Match" : "Mismatch",
              actual: inVp ? "in viewport" : "outside viewport"
            }))
        )
      },
      options
    )
  }
)

// -----------------------------------------------------------------------------
// Element state
// -----------------------------------------------------------------------------

/**
 * Asserts that the strict element matched by `locator` is enabled.
 *
 * **Gotchas**
 *
 * Enforces strict single-element matching: matching 0 or more than 1 element
 * fails even when negated with {@link not}.
 *
 * @see {@link disabled} for asserting an element is disabled
 *
 * @stability experimental
 * @category assertions
 * @since 4.1.6
 */
export const enabled: {
  (options?: ExpectOptions | undefined): (locator: Locator.Locator) => Assertion<BrowserError.BrowserError, Frame.Frame>
  (locator: Locator.Locator, options?: ExpectOptions | undefined): Assertion<BrowserError.BrowserError, Frame.Frame>
} = Function.dual(
  (args) => Locator.isLocator(args[0]),
  (locator: Locator.Locator, options?: ExpectOptions | undefined): Assertion<BrowserError.BrowserError, Frame.Frame> =>
    pollProbe(
      {
        assertion: "Expect.enabled",
        expected: "element to be enabled",
        negatedExpected: "element not to be enabled",
        selector: locator.selector,
        description: locator.description,
        label: `Expect.enabled ${InternalStoryRecorder.formatLocator(locator)}`,
        probe: Effect.map(probeDisabled(locator), (result) =>
          toStrictOutcome(result, (isDis): ProbeOutcome => ({
            _tag: !isDis ? "Match" : "Mismatch",
            actual: !isDis ? "enabled" : "disabled"
          })))
      },
      options
    )
)

/**
 * Asserts that the strict element matched by `locator` is disabled.
 *
 * **Gotchas**
 *
 * Enforces strict single-element matching: matching 0 or more than 1 element
 * fails even when negated with {@link not}.
 *
 * @see {@link enabled} for asserting an element is enabled
 *
 * @stability experimental
 * @category assertions
 * @since 4.1.6
 */
export const disabled: {
  (options?: ExpectOptions | undefined): (locator: Locator.Locator) => Assertion<BrowserError.BrowserError, Frame.Frame>
  (locator: Locator.Locator, options?: ExpectOptions | undefined): Assertion<BrowserError.BrowserError, Frame.Frame>
} = Function.dual(
  (args) => Locator.isLocator(args[0]),
  (locator: Locator.Locator, options?: ExpectOptions | undefined): Assertion<BrowserError.BrowserError, Frame.Frame> =>
    pollProbe(
      {
        assertion: "Expect.disabled",
        expected: "element to be disabled",
        negatedExpected: "element not to be disabled",
        selector: locator.selector,
        description: locator.description,
        label: `Expect.disabled ${InternalStoryRecorder.formatLocator(locator)}`,
        probe: Effect.map(probeDisabled(locator), (result) =>
          toStrictOutcome(result, (isDis): ProbeOutcome => ({
            _tag: isDis ? "Match" : "Mismatch",
            actual: isDis ? "disabled" : "enabled"
          })))
      },
      options
    )
)

/**
 * Asserts that the strict checkbox or radio element matched by `locator` is
 * checked.
 *
 * **Gotchas**
 *
 * Enforces strict single-element matching: matching 0 or more than 1 element
 * fails even when negated with {@link not}.
 *
 * @see {@link unchecked} for asserting an element is unchecked
 *
 * @stability experimental
 * @category assertions
 * @since 4.1.6
 */
export const checked: {
  (options?: ExpectOptions | undefined): (locator: Locator.Locator) => Assertion<BrowserError.BrowserError, Frame.Frame>
  (locator: Locator.Locator, options?: ExpectOptions | undefined): Assertion<BrowserError.BrowserError, Frame.Frame>
} = Function.dual(
  (args) => Locator.isLocator(args[0]),
  (locator: Locator.Locator, options?: ExpectOptions | undefined): Assertion<BrowserError.BrowserError, Frame.Frame> =>
    pollProbe(
      {
        assertion: "Expect.checked",
        expected: "element to be checked",
        negatedExpected: "element not to be checked",
        selector: locator.selector,
        description: locator.description,
        label: `Expect.checked ${InternalStoryRecorder.formatLocator(locator)}`,
        probe: Effect.map(probeChecked(locator), (result) =>
          toStrictOutcome(result, (isChk): ProbeOutcome => ({
            _tag: isChk ? "Match" : "Mismatch",
            actual: isChk ? "checked" : "unchecked"
          })))
      },
      options
    )
)

/**
 * Asserts that the strict checkbox or radio element matched by `locator` is
 * unchecked.
 *
 * **Gotchas**
 *
 * Enforces strict single-element matching: matching 0 or more than 1 element
 * fails even when negated with {@link not}.
 *
 * @see {@link checked} for asserting an element is checked
 *
 * @stability experimental
 * @category assertions
 * @since 4.1.6
 */
export const unchecked: {
  (options?: ExpectOptions | undefined): (locator: Locator.Locator) => Assertion<BrowserError.BrowserError, Frame.Frame>
  (locator: Locator.Locator, options?: ExpectOptions | undefined): Assertion<BrowserError.BrowserError, Frame.Frame>
} = Function.dual(
  (args) => Locator.isLocator(args[0]),
  (locator: Locator.Locator, options?: ExpectOptions | undefined): Assertion<BrowserError.BrowserError, Frame.Frame> =>
    pollProbe(
      {
        assertion: "Expect.unchecked",
        expected: "element to be unchecked",
        negatedExpected: "element not to be unchecked",
        selector: locator.selector,
        description: locator.description,
        label: `Expect.unchecked ${InternalStoryRecorder.formatLocator(locator)}`,
        probe: Effect.map(probeChecked(locator), (result) =>
          toStrictOutcome(result, (isChk): ProbeOutcome => ({
            _tag: !isChk ? "Match" : "Mismatch",
            actual: isChk ? "checked" : "unchecked"
          })))
      },
      options
    )
)

/**
 * Asserts that the strict element matched by `locator` currently holds DOM
 * focus (`document.activeElement`).
 *
 * **Gotchas**
 *
 * Enforces strict single-element matching: matching 0 or more than 1 element
 * fails even when negated with {@link not}.
 *
 * @stability experimental
 * @category assertions
 * @since 4.1.6
 */
export const focused: {
  (options?: ExpectOptions | undefined): (locator: Locator.Locator) => Assertion<BrowserError.BrowserError, Frame.Frame>
  (locator: Locator.Locator, options?: ExpectOptions | undefined): Assertion<BrowserError.BrowserError, Frame.Frame>
} = Function.dual(
  (args) => Locator.isLocator(args[0]),
  (locator: Locator.Locator, options?: ExpectOptions | undefined): Assertion<BrowserError.BrowserError, Frame.Frame> =>
    pollProbe(
      {
        assertion: "Expect.focused",
        expected: "element to be focused",
        negatedExpected: "element not to be focused",
        selector: locator.selector,
        description: locator.description,
        label: `Expect.focused ${InternalStoryRecorder.formatLocator(locator)}`,
        probe: Effect.map(probeFocused(locator), (result) =>
          toStrictOutcome(result, (isFoc): ProbeOutcome => ({
            _tag: isFoc ? "Match" : "Mismatch",
            actual: isFoc ? "focused" : "not focused"
          })))
      },
      options
    )
)

/**
 * Asserts that the strict element matched by `locator` is enabled and editable
 * in the ambient {@link Frame.Frame}.
 *
 * **Details**
 *
 * Passes for editable `<input>` elements (excluding non-editable types such as
 * `hidden`, `button`, `submit`, `reset`, `image`, `checkbox`, `radio`, and
 * `file`), `<textarea>`, `<select>`, `contenteditable` elements, and ARIA
 * editable roles (`textbox`, `searchbox`, `spinbutton`, `combobox`) that are
 * neither disabled (`disabled`, `:disabled`, `aria-disabled="true"`) nor
 * read-only (`readOnly`, `readonly`, `aria-readonly="true"`).
 *
 * **Gotchas**
 *
 * Enforces strict single-element matching: matching 0 or more than 1 element
 * fails even when negated with {@link not}.
 *
 * @see {@link enabled} for asserting any element is not disabled
 * @see {@link disabled} for asserting an element is disabled
 *
 * @stability experimental
 * @category assertions
 * @since 4.1.6
 */
export const editable: {
  (options?: ExpectOptions | undefined): (locator: Locator.Locator) => Assertion<BrowserError.BrowserError, Frame.Frame>
  (locator: Locator.Locator, options?: ExpectOptions | undefined): Assertion<BrowserError.BrowserError, Frame.Frame>
} = Function.dual(
  (args) => Locator.isLocator(args[0]),
  (locator: Locator.Locator, options?: ExpectOptions | undefined): Assertion<BrowserError.BrowserError, Frame.Frame> =>
    pollProbe(
      {
        assertion: "Expect.editable",
        expected: "element to be editable",
        negatedExpected: "element not to be editable",
        selector: locator.selector,
        description: locator.description,
        label: `Expect.editable ${InternalStoryRecorder.formatLocator(locator)}`,
        probe: Effect.map(
          probeEditable(locator),
          (result) =>
            toStrictOutcome(result, ({ editable: isEd, reason }): ProbeOutcome => ({
              _tag: isEd ? "Match" : "Mismatch",
              actual: reason
            }))
        )
      },
      options
    )
)

// -----------------------------------------------------------------------------
// Element text, values & attributes
// -----------------------------------------------------------------------------

/**
 * Asserts that the strict element matched by `locator` has `innerText`
 * matching `expected` (trimmed exact equality for strings, or regex match).
 *
 * **Gotchas**
 *
 * - String matchers compare trimmed equality (`actual.trim() === expected.trim()`);
 *   unlike {@link value} and {@link attribute}, leading and trailing whitespace
 *   is ignored.
 * - Enforces strict single-element matching: matching 0 or more than 1 element
 *   fails even when negated with {@link not}.
 *
 * @see {@link containsText} for substring matching
 * @see {@link texts} for matching all elements matched by a locator
 * @see {@link value} for exact untrimmed form input value matching
 *
 * @stability experimental
 * @category assertions
 * @since 4.1.6
 */
export const text: {
  (
    expected: string | RegExp,
    options?: ExpectOptions | undefined
  ): (locator: Locator.Locator) => Assertion<BrowserError.BrowserError, Frame.Frame>
  (
    locator: Locator.Locator,
    expected: string | RegExp,
    options?: ExpectOptions | undefined
  ): Assertion<BrowserError.BrowserError, Frame.Frame>
} = Function.dual(
  (args) => Locator.isLocator(args[0]),
  (
    locator: Locator.Locator,
    expected: string | RegExp,
    options?: ExpectOptions | undefined
  ): Assertion<BrowserError.BrowserError, Frame.Frame> =>
    pollProbe(
      {
        assertion: "Expect.text",
        expected: `text ${Runtime.formatMatcher(expected)}`,
        negatedExpected: `text not matching ${Runtime.formatMatcher(expected)}`,
        selector: locator.selector,
        description: locator.description,
        label: `Expect.text ${InternalStoryRecorder.formatLocator(locator)} ${Runtime.formatMatcher(expected)}`,
        probe: Effect.map(probeInnerText(locator), (result) =>
          toStrictOutcome(result, (actual): ProbeOutcome => ({
            _tag: Runtime.matchesText(actual, expected, "exact") ? "Match" : "Mismatch",
            actual: JSON.stringify(actual)
          })))
      },
      options
    )
)

/**
 * Asserts that the strict element matched by `locator` has `innerText`
 * containing `expected` (substring match for strings, or regex match).
 *
 * **Gotchas**
 *
 * Enforces strict single-element matching: matching 0 or more than 1 element
 * fails even when negated with {@link not}.
 *
 * @see {@link text} for exact trimmed text matching
 *
 * @stability experimental
 * @category assertions
 * @since 4.1.6
 */
export const containsText: {
  (
    expected: string | RegExp,
    options?: ExpectOptions | undefined
  ): (locator: Locator.Locator) => Assertion<BrowserError.BrowserError, Frame.Frame>
  (
    locator: Locator.Locator,
    expected: string | RegExp,
    options?: ExpectOptions | undefined
  ): Assertion<BrowserError.BrowserError, Frame.Frame>
} = Function.dual(
  (args) => Locator.isLocator(args[0]),
  (
    locator: Locator.Locator,
    expected: string | RegExp,
    options?: ExpectOptions | undefined
  ): Assertion<BrowserError.BrowserError, Frame.Frame> =>
    pollProbe(
      {
        assertion: "Expect.containsText",
        expected: `text containing ${Runtime.formatMatcher(expected)}`,
        negatedExpected: `text not containing ${Runtime.formatMatcher(expected)}`,
        selector: locator.selector,
        description: locator.description,
        label: `Expect.containsText ${InternalStoryRecorder.formatLocator(locator)} ${Runtime.formatMatcher(expected)}`,
        probe: Effect.map(probeInnerText(locator), (result) =>
          toStrictOutcome(result, (actual): ProbeOutcome => ({
            _tag: Runtime.matchesText(actual, expected, "contains") ? "Match" : "Mismatch",
            actual: JSON.stringify(actual)
          })))
      },
      options
    )
)

/**
 * Asserts that all elements matched by `locator` have `innerText` values
 * matching `expected` in order.
 *
 * **Gotchas**
 *
 * String entries use trimmed exact equality (`actual.trim() === expected.trim()`)
 * and both the element count and DOM order must match `expected` exactly.
 *
 * @see {@link text} for asserting a single strict element's text
 *
 * @stability experimental
 * @category assertions
 * @since 4.1.6
 */
export const texts: {
  (
    expected: ReadonlyArray<string | RegExp>,
    options?: ExpectOptions | undefined
  ): (locator: Locator.Locator) => Assertion<BrowserError.BrowserError, Frame.Frame>
  (
    locator: Locator.Locator,
    expected: ReadonlyArray<string | RegExp>,
    options?: ExpectOptions | undefined
  ): Assertion<BrowserError.BrowserError, Frame.Frame>
} = Function.dual(
  (args) => Locator.isLocator(args[0]),
  (
    locator: Locator.Locator,
    expected: ReadonlyArray<string | RegExp>,
    options?: ExpectOptions | undefined
  ): Assertion<BrowserError.BrowserError, Frame.Frame> => {
    const formatted = `[${expected.map(Runtime.formatMatcher).join(", ")}]`
    return pollProbe(
      {
        assertion: "Expect.texts",
        expected: `texts ${formatted}`,
        negatedExpected: `texts not matching ${formatted}`,
        selector: locator.selector,
        description: locator.description,
        label: `Expect.texts ${InternalStoryRecorder.formatLocator(locator)} ${formatted}`,
        probe: Effect.map(Locator.allInnerTexts(locator), (actual): ProbeOutcome => {
          const ok = actual.length === expected.length &&
            expected.every((exp, i) => Runtime.matchesText(actual[i], exp, "exact"))
          return { _tag: ok ? "Match" : "Mismatch", actual: JSON.stringify(actual) }
        })
      },
      options
    )
  }
)

/**
 * Asserts that the strict element matched by `locator` has DOM `textContent`
 * matching `expected` (trimmed exact equality for strings, or regex match).
 *
 * **When to use**
 *
 * Use to assert raw DOM text on hidden or non-layout elements (such as
 * `display: none` nodes or `<script>`/`<template>`-adjacent text) where
 * layout-aware `innerText` via {@link text} would be empty.
 *
 * **Gotchas**
 *
 * - String matchers compare trimmed equality (`actual.trim() === expected.trim()`),
 *   matching {@link text}.
 * - Enforces strict single-element matching: matching 0 or more than 1 element
 *   fails even when negated with {@link not}.
 *
 * @see {@link text} for layout-aware rendered `innerText` matching
 * @see {@link containsText} for substring matching on `innerText`
 *
 * @stability experimental
 * @category assertions
 * @since 4.1.6
 */
export const textContent: {
  (
    expected: string | RegExp,
    options?: ExpectOptions | undefined
  ): (locator: Locator.Locator) => Assertion<BrowserError.BrowserError, Frame.Frame>
  (
    locator: Locator.Locator,
    expected: string | RegExp,
    options?: ExpectOptions | undefined
  ): Assertion<BrowserError.BrowserError, Frame.Frame>
} = Function.dual(
  (args) => Locator.isLocator(args[0]),
  (
    locator: Locator.Locator,
    expected: string | RegExp,
    options?: ExpectOptions | undefined
  ): Assertion<BrowserError.BrowserError, Frame.Frame> =>
    pollProbe(
      {
        assertion: "Expect.textContent",
        expected: `textContent ${Runtime.formatMatcher(expected)}`,
        negatedExpected: `textContent not matching ${Runtime.formatMatcher(expected)}`,
        selector: locator.selector,
        description: locator.description,
        label: `Expect.textContent ${InternalStoryRecorder.formatLocator(locator)} ${Runtime.formatMatcher(expected)}`,
        probe: Effect.map(probeTextContent(locator), (result) =>
          toStrictOutcome(result, (actual): ProbeOutcome => ({
            _tag: Runtime.matchesText(actual, expected, "exact") ? "Match" : "Mismatch",
            actual: JSON.stringify(actual)
          })))
      },
      options
    )
)

/**
 * Asserts that the strict form control matched by `locator` has an input value
 * matching `expected`.
 *
 * **Gotchas**
 *
 * - String matchers compare exact untrimmed equality (`actual === expected`),
 *   unlike {@link text}.
 * - Enforces strict single-element matching: matching 0 or more than 1 element
 *   fails even when negated with {@link not}.
 *
 * @see {@link text} for trimmed element text matching
 * @see {@link attribute} for HTML attribute matching
 *
 * @stability experimental
 * @category assertions
 * @since 4.1.6
 */
export const value: {
  (
    expected: string | RegExp,
    options?: ExpectOptions | undefined
  ): (locator: Locator.Locator) => Assertion<BrowserError.BrowserError, Frame.Frame>
  (
    locator: Locator.Locator,
    expected: string | RegExp,
    options?: ExpectOptions | undefined
  ): Assertion<BrowserError.BrowserError, Frame.Frame>
} = Function.dual(
  (args) => Locator.isLocator(args[0]),
  (
    locator: Locator.Locator,
    expected: string | RegExp,
    options?: ExpectOptions | undefined
  ): Assertion<BrowserError.BrowserError, Frame.Frame> =>
    pollProbe(
      {
        assertion: "Expect.value",
        expected: `value ${Runtime.formatMatcher(expected)}`,
        negatedExpected: `value not matching ${Runtime.formatMatcher(expected)}`,
        selector: locator.selector,
        description: locator.description,
        label: `Expect.value ${InternalStoryRecorder.formatLocator(locator)} ${Runtime.formatMatcher(expected)}`,
        probe: Effect.map(probeInputValue(locator), (result) =>
          toStrictOutcome(result, (actual): ProbeOutcome => ({
            _tag: InternalJs.matchesStringOrRegExp(expected, actual) ? "Match" : "Mismatch",
            actual: JSON.stringify(actual)
          })))
      },
      options
    )
)

/**
 * Asserts that the strict element matched by `locator` has HTML attribute
 * `name` matching `expected`: a `string` checks exact untrimmed equality, a
 * `RegExp` tests the attribute value, `true` checks attribute presence, and
 * `false` or `null` checks attribute absence.
 *
 * **Gotchas**
 *
 * - String matchers compare exact untrimmed attribute values (`actual === expected`),
 *   unlike {@link text}.
 * - Enforces strict single-element matching: matching 0 or more than 1 element
 *   fails even when negated with {@link not}.
 *
 * @see {@link className} for whitespace-token CSS class matching
 *
 * @stability experimental
 * @category assertions
 * @since 4.1.6
 */
export const attribute: {
  (
    name: string,
    expected: string | RegExp | boolean | null,
    options?: ExpectOptions | undefined
  ): (locator: Locator.Locator) => Assertion<BrowserError.BrowserError, Frame.Frame>
  (
    locator: Locator.Locator,
    name: string,
    expected: string | RegExp | boolean | null,
    options?: ExpectOptions | undefined
  ): Assertion<BrowserError.BrowserError, Frame.Frame>
} = Function.dual(
  (args) => Locator.isLocator(args[0]),
  (
    locator: Locator.Locator,
    name: string,
    expected: string | RegExp | boolean | null,
    options?: ExpectOptions | undefined
  ): Assertion<BrowserError.BrowserError, Frame.Frame> => {
    const expStr = expected === true
      ? "present"
      : expected === false || expected === null
      ? "absent (null)"
      : Runtime.formatMatcher(expected)
    return pollProbe(
      {
        assertion: "Expect.attribute",
        expected: `attribute ${JSON.stringify(name)} to be ${expStr}`,
        negatedExpected: `attribute ${JSON.stringify(name)} not to be ${expStr}`,
        selector: locator.selector,
        description: locator.description,
        label: `Expect.attribute ${InternalStoryRecorder.formatLocator(locator)} ${name}=${expStr}`,
        probe: Effect.map(probeAttribute(locator, name), (result) =>
          toStrictOutcome(result, (attr): ProbeOutcome => {
            if (expected === true) {
              return attr !== null
                ? { _tag: "Match", actual: JSON.stringify(attr) }
                : { _tag: "Mismatch", actual: "null" }
            }
            if (expected === false || expected === null) {
              return attr === null
                ? { _tag: "Match", actual: "null" }
                : { _tag: "Mismatch", actual: JSON.stringify(attr) }
            }
            if (attr === null) {
              return { _tag: "Mismatch", actual: "null" }
            }
            return {
              _tag: InternalJs.matchesStringOrRegExp(expected, attr) ? "Match" : "Mismatch",
              actual: JSON.stringify(attr)
            }
          }))
      },
      options
    )
  }
)

/**
 * Asserts that the strict element matched by `locator` satisfies every
 * attribute expectation in `expected` in a single polling check.
 *
 * **Details**
 *
 * Each entry in `expected` checks an HTML attribute on the matched element:
 * a `string` checks exact untrimmed equality, a `RegExp` tests the attribute
 * value, `true` checks attribute presence, and `false` or `null` checks
 * attribute absence. On failure, every mismatched attribute is listed in
 * {@link AssertionError.actual}.
 *
 * **Gotchas**
 *
 * - Enforces strict single-element matching: matching 0 or more than 1 element
 *   fails even when negated with {@link not}.
 *
 * @see {@link attribute} for asserting a single HTML attribute
 *
 * @stability experimental
 * @category assertions
 * @since 4.1.6
 */
export const attributes: {
  (
    expected: { readonly [name: string]: string | RegExp | boolean | null },
    options?: ExpectOptions | undefined
  ): (locator: Locator.Locator) => Assertion<BrowserError.BrowserError, Frame.Frame>
  (
    locator: Locator.Locator,
    expected: { readonly [name: string]: string | RegExp | boolean | null },
    options?: ExpectOptions | undefined
  ): Assertion<BrowserError.BrowserError, Frame.Frame>
} = Function.dual(
  (args) => Locator.isLocator(args[0]),
  (
    locator: Locator.Locator,
    expected: { readonly [name: string]: string | RegExp | boolean | null },
    options?: ExpectOptions | undefined
  ): Assertion<BrowserError.BrowserError, Frame.Frame> => {
    const entries = Object.entries(expected)
    const names = entries.map(([name]) => name)
    const formatExpectedValue = (val: string | RegExp | boolean | null): string =>
      val === true
        ? "present"
        : val === false || val === null
        ? "absent"
        : Runtime.formatMatcher(val)
    const summary = entries.map(([name, val]) => `${name}=${formatExpectedValue(val)}`).join(", ")
    const formattedAttrs = entries.length === 0 ? "{}" : `{ ${summary} }`
    return pollProbe(
      {
        assertion: "Expect.attributes",
        expected: `attributes ${formattedAttrs}`,
        negatedExpected: `attributes not matching ${formattedAttrs}`,
        selector: locator.selector,
        description: locator.description,
        label: `Expect.attributes ${InternalStoryRecorder.formatLocator(locator)} ${formattedAttrs}`,
        probe: Effect.map(
          probeAttributes(locator, names),
          (result) =>
            toStrictOutcome(result, (actualValues): ProbeOutcome => {
              const mismatches: Array<string> = []
              for (let i = 0; i < entries.length; i++) {
                const [name, exp] = entries[i]
                const attr = actualValues[i] ?? null
                if (exp === true) {
                  if (attr === null) mismatches.push(`${name}: expected present, received null`)
                } else if (exp === false || exp === null) {
                  if (attr !== null) mismatches.push(`${name}: expected absent, received ${JSON.stringify(attr)}`)
                } else if (attr === null || !InternalJs.matchesStringOrRegExp(exp, attr)) {
                  mismatches.push(
                    `${name}: expected ${Runtime.formatMatcher(exp)}, received ${
                      attr === null ? "null" : JSON.stringify(attr)
                    }`
                  )
                }
              }
              if (mismatches.length === 0) {
                return {
                  _tag: "Match",
                  actual: entries.map(([name], i) => `${name}=${JSON.stringify(actualValues[i] ?? null)}`).join(", ")
                }
              }
              return {
                _tag: "Mismatch",
                actual: mismatches.join("; ")
              }
            })
        )
      },
      options
    )
  }
)

/**
 * Asserts that the strict element matched by `locator` contains the CSS class
 * token `expected` (when a string) or that its `class` attribute matches
 * `expected` (when a `RegExp`).
 *
 * **Gotchas**
 *
 * - String matchers check for an exact whitespace-separated token in `class`
 *   (so `"act"` does not match `"active"`), whereas `RegExp` matchers test
 *   against the full raw `class` attribute string.
 * - Enforces strict single-element matching: matching 0 or more than 1 element
 *   fails even when negated with {@link not}.
 *
 * @see {@link attribute} for general HTML attribute assertions
 *
 * @stability experimental
 * @category assertions
 * @since 4.1.6
 */
export const className: {
  (
    expected: string | RegExp,
    options?: ExpectOptions | undefined
  ): (locator: Locator.Locator) => Assertion<BrowserError.BrowserError, Frame.Frame>
  (
    locator: Locator.Locator,
    expected: string | RegExp,
    options?: ExpectOptions | undefined
  ): Assertion<BrowserError.BrowserError, Frame.Frame>
} = Function.dual(
  (args) => Locator.isLocator(args[0]),
  (
    locator: Locator.Locator,
    expected: string | RegExp,
    options?: ExpectOptions | undefined
  ): Assertion<BrowserError.BrowserError, Frame.Frame> =>
    pollProbe(
      {
        assertion: "Expect.className",
        expected: `class ${Runtime.formatMatcher(expected)}`,
        negatedExpected: `class not matching ${Runtime.formatMatcher(expected)}`,
        selector: locator.selector,
        description: locator.description,
        label: `Expect.className ${InternalStoryRecorder.formatLocator(locator)} ${Runtime.formatMatcher(expected)}`,
        probe: Effect.map(probeAttribute(locator, "class"), (result) =>
          toStrictOutcome(result, (attr): ProbeOutcome => {
            const raw = attr ?? ""
            const ok = expected instanceof RegExp
              ? InternalJs.matchesStringOrRegExp(expected, raw)
              : raw.split(/\s+/).filter(Boolean).includes(expected)
            return { _tag: ok ? "Match" : "Mismatch", actual: JSON.stringify(raw) }
          }))
      },
      options
    )
)

/**
 * Asserts that the strict element matched by `locator` has computed CSS
 * property `property` matching `expected` via
 * `getComputedStyle(el).getPropertyValue(property)`.
 *
 * **Gotchas**
 *
 * - Pass standard kebab-case CSS property names (for example
 *   `"background-color"`, `"font-size"`, or `"--theme-accent"`), not camelCase.
 * - Browsers serialize computed colors in `rgb(...)`/`rgba(...)` form and
 *   lengths in pixels (`"16px"`).
 * - Enforces strict single-element matching: matching 0 or more than 1 element
 *   fails even when negated with {@link not}.
 *
 * @see {@link className} for CSS class token matching
 * @see {@link attribute} for HTML attribute matching
 *
 * @stability experimental
 * @category assertions
 * @since 4.1.6
 */
export const css: {
  (
    property: string,
    expected: string | RegExp,
    options?: ExpectOptions | undefined
  ): (locator: Locator.Locator) => Assertion<BrowserError.BrowserError, Frame.Frame>
  (
    locator: Locator.Locator,
    property: string,
    expected: string | RegExp,
    options?: ExpectOptions | undefined
  ): Assertion<BrowserError.BrowserError, Frame.Frame>
} = Function.dual(
  (args) => Locator.isLocator(args[0]),
  (
    locator: Locator.Locator,
    property: string,
    expected: string | RegExp,
    options?: ExpectOptions | undefined
  ): Assertion<BrowserError.BrowserError, Frame.Frame> =>
    pollProbe(
      {
        assertion: "Expect.css",
        expected: `CSS property ${JSON.stringify(property)} to be ${Runtime.formatMatcher(expected)}`,
        negatedExpected: `CSS property ${JSON.stringify(property)} not to be ${Runtime.formatMatcher(expected)}`,
        selector: locator.selector,
        description: locator.description,
        label: `Expect.css ${InternalStoryRecorder.formatLocator(locator)} ${property}=${
          Runtime.formatMatcher(expected)
        }`,
        probe: Effect.map(probeCssProperty(locator, property), (result) =>
          toStrictOutcome(result, (actual): ProbeOutcome => ({
            _tag: InternalJs.matchesStringOrRegExp(expected, actual) ? "Match" : "Mismatch",
            actual: JSON.stringify(actual)
          })))
      },
      options
    )
)

// -----------------------------------------------------------------------------
// Page assertions
// -----------------------------------------------------------------------------

const isAbsoluteUrl = (value: string): boolean => /^[a-zA-Z][a-zA-Z\d+\-.]*:/.test(value)

const formatUrlMatcher = (matcher: string | RegExp | ((url: URL) => boolean)): string =>
  typeof matcher === "function" ? "<predicate>" : Runtime.formatMatcher(matcher)

const pollUrlMatcher = (
  matcher: string | RegExp | ((url: URL) => boolean),
  label: string,
  options?: ExpectOptions | undefined
): Assertion<BrowserError.BrowserError, Page.Page> => {
  const display = formatUrlMatcher(matcher)
  return pollProbe(
    {
      assertion: "Expect.url",
      expected: `URL matching ${display}`,
      negatedExpected: `URL not matching ${display}`,
      label,
      probe: Effect.flatMap(Page.url, (actual): Effect.Effect<ProbeOutcome> => {
        if (typeof matcher !== "function") {
          const ok = InternalJs.matchesStringOrRegExp(matcher, actual)
          return Effect.succeed<ProbeOutcome>({ _tag: ok ? "Match" : "Mismatch", actual: JSON.stringify(actual) })
        }
        return Effect.try(() => new URL(actual)).pipe(
          Effect.matchEffect({
            onFailure: () => Effect.succeed<ProbeOutcome>({ _tag: "Mismatch", actual: JSON.stringify(actual) }),
            onSuccess: (parsedUrl) =>
              Effect.try(() => matcher(parsedUrl)).pipe(
                Effect.match({
                  onFailure: (err): ProbeOutcome => ({
                    _tag: "Mismatch",
                    actual: Runtime.formatUnknown(err.cause),
                    cause: err.cause
                  }),
                  onSuccess: (ok): ProbeOutcome => ({
                    _tag: ok ? "Match" : "Mismatch",
                    actual: JSON.stringify(actual)
                  })
                })
              )
          })
        )
      })
    },
    options
  )
}

/**
 * Asserts that the ambient {@link Page.Page} URL matches `expected` (exact
 * string, `RegExp`, or predicate on `URL`).
 *
 * **Details**
 *
 * Relative string URLs (such as `"/orders"`, `"./settings"`, or `"items/1"`)
 * are resolved against the owning `BrowserContext`'s `baseUrl` when configured,
 * matching `Page.goto`, `Page.waitForUrl`, and `Play.make({ url })`. Absolute
 * URLs, `RegExp` matchers, predicate functions, and contexts without a
 * `baseUrl` are matched directly without rewriting.
 *
 * **Gotchas**
 *
 * - String matchers require exact URL equality (after optional `baseUrl`
 *   resolution) rather than substring matching.
 * - When `expected` is a predicate, unparseable URL strings are treated as a
 *   mismatch; exceptions thrown by the predicate are captured in
 *   {@link AssertionError} (`actual` and `cause`) and retried until timeout.
 *
 * @see {@link title} for asserting the page document title
 *
 * @stability experimental
 * @category assertions
 * @since 4.1.6
 */
export const url = (
  expected: string | RegExp | ((url: URL) => boolean),
  options?: ExpectOptions | undefined
): Assertion<BrowserError.BrowserError, Page.Page> => {
  const label = `Expect.url ${formatUrlMatcher(expected)}`
  if (typeof expected !== "string" || isAbsoluteUrl(expected)) {
    return pollUrlMatcher(expected, label, options)
  }
  const effect = Effect.flatMap(Page.Page, (page) => {
    const baseUrl = InternalDrivers.getContextDriver(InternalDrivers.getPageDriver(page).context).baseUrl
    const resolved = baseUrl !== undefined ? InternalEncoding.resolveUrl(expected, baseUrl) : expected
    return pollUrlMatcher(resolved, label, options)
  })
  return Runtime.setStepLabel(makeAssertion(effect), label)
}

/**
 * Asserts that the ambient {@link Page.Page} document title matches `expected`.
 *
 * **Gotchas**
 *
 * String matchers compare trimmed equality (`actual.trim() === expected.trim()`).
 *
 * @see {@link url} for asserting the page URL
 *
 * @stability experimental
 * @category assertions
 * @since 4.1.6
 */
export const title = (
  expected: string | RegExp,
  options?: ExpectOptions | undefined
): Assertion<BrowserError.BrowserError, Page.Page> =>
  pollProbe(
    {
      assertion: "Expect.title",
      expected: `title ${Runtime.formatMatcher(expected)}`,
      negatedExpected: `title not matching ${Runtime.formatMatcher(expected)}`,
      label: `Expect.title ${Runtime.formatMatcher(expected)}`,
      probe: Effect.map(Page.title, (actual): ProbeOutcome => ({
        _tag: Runtime.matchesText(actual, expected, "exact") ? "Match" : "Mismatch",
        actual: JSON.stringify(actual)
      }))
    },
    options
  )

// -----------------------------------------------------------------------------
// Combinators
// -----------------------------------------------------------------------------

type NegatableAssertion<A, E, R> =
  & Effect.Effect<A, E, R>
  & ([Types.NoInfer<A>] extends [void] ? [AssertionError] extends [Types.NoInfer<E>] ? unknown
    : "Expect.not requires an Effect whose error channel includes AssertionError"
    : "Expect.not requires an assertion Effect returning void")

const extractAssertionError = (cause: Cause.Cause<unknown>): AssertionError | undefined => {
  if (Cause.hasDies(cause) || Cause.hasInterrupts(cause)) return undefined
  const error = Cause.findErrorOption(cause)
  return Option.isSome(error) && isAssertionError(error.value) ? error.value : undefined
}

const makeFallbackAssertionError = (
  negated: boolean,
  lastError: AssertionError | undefined,
  lastActual: string | undefined,
  duration?: string
): AssertionError => {
  if (!negated && lastError !== undefined) {
    return new AssertionError({
      assertion: lastError.assertion,
      expected: lastError.expected,
      ...(lastError.actual !== undefined ? { actual: lastError.actual } : {}),
      ...(lastError.selector !== undefined ? { selector: lastError.selector } : {}),
      ...(lastError.description !== undefined ? { description: lastError.description } : {}),
      ...(duration !== undefined ? { duration } : {}),
      ...(lastError.cause !== undefined ? { cause: lastError.cause } : {})
    })
  }
  return new AssertionError({
    assertion: "Expect.not",
    expected: negated ? "assertion not to succeed" : "assertion to succeed",
    ...(lastActual !== undefined ? { actual: lastActual } : {}),
    ...(duration !== undefined ? { duration } : {})
  })
}

/**
 * Negates any single `Expect` {@link Assertion} (including assertions wrapped
 * with combinators such as `Effect.withSpan`, `Effect.tap`, or `Browser.withDefaultTimeout`),
 * polling until the negated condition holds.
 *
 * **Details**
 *
 * Propagates negation through a fiber-local `Context.Reference` so built-in
 * `Expect` probes invert their single-attempt outcome (`Match` <-> `Mismatch`)
 * and pass immediately once the negated condition holds—even across arbitrary
 * `Effect` wrappers. Double negation (`Expect.not(Expect.not(assertion))`)
 * cleanly restores positive semantics, and any `{ timeout, interval }` options
 * on inner assertions are preserved unless overridden by outer `options`.
 *
 * **Gotchas**
 *
 * - Intended to wrap a single assertion, not multi-assertion sequences such as
 *   `a.pipe(Effect.andThen(b))`; use {@link all} to compose multiple
 *   assertions.
 * - Negating strict single-element assertions ({@link text},
 *   {@link textContent}, {@link enabled}, {@link editable}, {@link value},
 *   {@link attribute}, {@link css}, {@link inViewport}, etc.) still fails when
 *   0 or more than 1 element matches; use {@link hidden} or {@link detached} to
 *   assert absence.
 * - Custom non-probe {@link Assertion} effects (or composite assertions such as
 *   {@link all}) fall back to running the full inner `Effect` on each attempt
 *   and invert only {@link AssertionError} failures; other errors, defects, and
 *   interruptions propagate without being inverted.
 *
 * @see {@link hidden} for asserting an element is hidden or absent
 * @see {@link detached} for asserting an element is removed from the DOM
 * @see {@link all} for combining multiple assertions concurrently
 * @see {@link Assertion}
 *
 * @stability experimental
 * @category combinators
 * @since 4.1.6
 */
export const not: {
  (options?: ExpectOptions | undefined): <A, E, R>(
    assertion: NegatableAssertion<A, E, R>
  ) => Assertion<Exclude<E, AssertionError>, R>
  <E, R>(assertion: Assertion<E, R>, options?: ExpectOptions | undefined): Assertion<E, R>
  <A, E, R>(
    assertion: NegatableAssertion<A, E, R>,
    options?: ExpectOptions | undefined
  ): Assertion<Exclude<E, AssertionError>, R>
} = Function.dual(
  (args) => Effect.isEffect(args[0]),
  <E, R>(
    assertion: Effect.Effect<void, AssertionError | E, R>,
    options?: ExpectOptions | undefined
  ): Assertion<E, R> => {
    const innerLabel = Runtime.getStepLabel(assertion)
    const stepLabel = innerLabel !== undefined ? `Expect.not(${innerLabel})` : "Expect.not"

    const effect: Effect.Effect<void, AssertionError | E, R> = Effect.suspend(() =>
      Effect.flatMap(NegationRef, (parent) => {
        const hasParent = parent !== undefined && parent.claim()
        const nextNegated = hasParent ? !parent.negated : true
        const nextTimeoutInput = hasParent ? parent.timeout ?? options?.timeout : options?.timeout
        const nextIntervalInput = hasParent ? parent.interval ?? options?.interval : options?.interval

        return Effect.flatMap(resolveTimeout(nextTimeoutInput), (timeout) => {
          const interval = nextIntervalInput !== undefined
            ? Duration.fromInputUnsafe(nextIntervalInput)
            : DEFAULT_POLL_INTERVAL

          let claimed = false
          let lastActual: string | undefined = undefined
          let lastError: AssertionError | undefined = undefined

          const ctx: NegationContext = {
            negated: nextNegated,
            timeout: nextTimeoutInput,
            interval: nextIntervalInput,
            claim: () => claimed ? false : (claimed = true)
          }

          const evaluateExit = (
            exit: Exit.Exit<void, AssertionError | E>
          ): Effect.Effect<boolean, AssertionError | E> => {
            if (Exit.isSuccess(exit)) {
              lastActual = "assertion succeeded"
              lastError = undefined
              return Effect.succeed(!nextNegated)
            }
            const err = extractAssertionError(exit.cause)
            if (err !== undefined) {
              lastActual = err.actual ?? err.message
              lastError = err
              return Effect.succeed(nextNegated)
            }
            return Effect.failCause(exit.cause)
          }

          const run = Effect.flatMap(
            Effect.exit(Effect.provideService(assertion, NegationRef, ctx)),
            (firstExit) => {
              if (claimed) {
                return Exit.isSuccess(firstExit) ? Effect.void : Effect.failCause(firstExit.cause)
              }
              return Effect.flatMap(evaluateExit(firstExit), (matched) => {
                if (matched) return Effect.void
                if (Duration.isZero(timeout)) {
                  return Effect.fail(
                    makeFallbackAssertionError(nextNegated, lastError, lastActual, Duration.format(timeout))
                  )
                }
                const retry = Effect.exit(Effect.provideService(assertion, NegationRef, undefined)).pipe(
                  Effect.flatMap(evaluateExit)
                )
                return Effect.sleep(interval).pipe(
                  Effect.andThen(retry.pipe(Effect.repeat({ schedule: Schedule.spaced(interval), until: (ok) => ok }))),
                  Effect.asVoid
                )
              })
            }
          )

          if (Duration.isZero(timeout) || Duration.equals(timeout, Duration.infinity)) {
            return run
          }

          // Only fire the fallback timeout if no inner `pollProbe` claimed `NegationRef`,
          // so an inner assertion's explicit timeout (e.g. 10s) isn't cut off by an ambient 5s timeout.
          const guard = Effect.sleep(timeout).pipe(
            Effect.flatMap(() =>
              claimed
                ? Effect.never
                : Effect.fail(makeFallbackAssertionError(nextNegated, lastError, lastActual, Duration.format(timeout)))
            )
          )

          return Effect.raceFirst(run, guard)
        })
      })
    )

    return Runtime.setStepLabel(makeAssertion(effect), stepLabel)
  }
)

type VoidAssertion<T> = T extends Effect.Effect<infer A, any, any> ? [A] extends [void] ? unknown
  : "Expect.all requires assertion Effects returning void"
  : never

type ExtractAssertionError<T> = T extends Assertion<infer E, any> ? E
  : T extends Effect.Effect<any, infer E, any> ? Exclude<E, AssertionError>
  : never

type ExtractAssertionContext<T> = T extends Effect.Effect<any, any, infer R> ? R : never

const formatIndentedFailure = (index: number, error: AssertionError): string => {
  const lines = error.message.split("\n")
  const head = `    ${index + 1}. ${lines[0]}`
  const rest = lines.slice(1).map((line) => `      ${line}`)
  return [head, ...rest].join("\n")
}

/**
 * Runs all `assertions` concurrently and reports every failing
 * {@link AssertionError} together in a single aggregated {@link AssertionError}.
 *
 * **When to use**
 *
 * Use to verify multiple independent assertions together in one step (for
 * example visibility, text, computed styles, and URL) without paying sequential
 * timeouts or stopping at the first assertion failure.
 *
 * **Details**
 *
 * Executes all `assertions` in parallel and aggregates every failed
 * {@link AssertionError} into one formatted error listing each failing
 * assertion's 1-based index and full diagnostic message, attaching the
 * underlying error (or array of errors) to `cause`. Returns an
 * {@link Assertion} with an automatic step label so it composes directly with
 * `play.run(...)` and `play.expect.all(...)`.
 *
 * **Gotchas**
 *
 * - Non-{@link AssertionError} failures (such as closed-page `BrowserError`s or
 *   custom errors), defects, and interruptions fail fast and interrupt the
 *   remaining assertions instead of being aggregated.
 * - Negating `Expect.all(...)` with {@link not} isolates inner assertions so
 *   `Expect.not(Expect.all(a, b))` passes when any inner assertion fails rather
 *   than negating each assertion individually.
 *
 * @see {@link not} for negating assertions
 * @see {@link Assertion}
 *
 * @stability experimental
 * @category combinators
 * @since 4.1.6
 */
export const all: <const Assertions extends ReadonlyArray<Effect.Effect<any, any, any>>>(
  ...assertions: Assertions & { readonly [K in keyof Assertions]: VoidAssertion<Types.NoInfer<Assertions[K]>> }
) => Assertion<ExtractAssertionError<Assertions[number]>, ExtractAssertionContext<Assertions[number]>> = (
  ...assertions: ReadonlyArray<Effect.Effect<any, any, any>>
) => {
  const labels = assertions.map((a, i) => Runtime.getStepLabel(a) ?? `assertion #${i + 1}`)
  const stepLabel = assertions.length === 0
    ? "Expect.all()"
    : labels.length <= 3
    ? `Expect.all(${labels.join(", ")})`
    : `Expect.all(${assertions.length} assertions)`

  type ItemOutcome =
    | { readonly _tag: "Passed" }
    | { readonly _tag: "Failed"; readonly index: number; readonly error: AssertionError }

  const effect = Effect.suspend(() => {
    if (assertions.length === 0) return Effect.void
    return Effect.flatMap(
      Effect.forEach(
        assertions,
        (assertion, index) =>
          Effect.provideService(assertion, NegationRef, undefined).pipe(
            Effect.as<ItemOutcome>({ _tag: "Passed" }),
            Effect.catch((error) =>
              isAssertionError(error)
                ? Effect.succeed<ItemOutcome>({ _tag: "Failed", index, error })
                : Effect.fail(error)
            )
          ),
        { concurrency: "unbounded" }
      ),
      (outcomes) => {
        const failures = outcomes.filter(
          (o): o is { readonly _tag: "Failed"; readonly index: number; readonly error: AssertionError } =>
            o._tag === "Failed"
        )
        if (failures.length === 0) return Effect.void
        const total = assertions.length
        return Effect.fail(
          new AssertionError({
            assertion: "Expect.all",
            expected: `all ${total} assertion${total === 1 ? "" : "s"} to pass`,
            actual: `${failures.length} of ${total} failed:\n${
              failures.map(({ error, index }) => formatIndentedFailure(index, error)).join("\n")
            }`,
            cause: failures.length === 1 ? failures[0].error : failures.map((f) => f.error)
          })
        )
      }
    )
  })

  return Runtime.setStepLabel(makeAssertion(effect), stepLabel)
}

/**
 * Repeatedly executes `effect` and validates its result with `check` until
 * `check` succeeds or the timeout expires.
 *
 * **When to use**
 *
 * Use to turn any `ibsen` query (such as {@link Page.evaluate},
 * `BrowserContext.cookies`, or {@link Locator.boundingBox}) into a web-first
 * auto-retrying assertion compatible with any assertion library (`assert`,
 * Vitest `expect`, or a boolean predicate).
 *
 * **Details**
 *
 * `check` passes when it returns `true` or returns `undefined` without
 * throwing. Returning `false` or throwing an error causes `poll` to retry
 * until the deadline expires, capturing the last error or value in
 * {@link AssertionError}.
 *
 * **Gotchas**
 *
 * - Only retryable errors ({@link Schema.SchemaError}, `TimeoutError`,
 *   `StrictModeError`, and transient execution-context or detached-frame
 *   `EvaluationError`/`ProtocolError`) are retried; all other failures fail
 *   immediately without retrying.
 * - A `check` callback returning `undefined` passes; only throwing or returning
 *   `false` triggers a retry.
 * - `timeout: "0 millis"` executes a single attempt without sleeping;
 *   {@link Duration.infinity} polls indefinitely until `check` passes or the
 *   fiber is interrupted.
 *
 * **Example** (Polling a Schema-decoded DOM snapshot)
 *
 * ```ts
 * import { Page } from "ibsen"
 * import { Expect } from "ibsen/testing"
 * import { Schema } from "effect"
 *
 * const OrderBoard = Schema.Struct({
 *   count: Schema.Int,
 *   status: Schema.String
 * })
 *
 * const assertConfirmed = Page.evaluate(OrderBoard, () => ({
 *   count: Number(document.querySelector("[data-testid='count']")?.textContent),
 *   status: document.querySelector("[role='status']")?.textContent ?? ""
 * })).pipe(
 *   Expect.poll(
 *     (board) => board.count === 1 && board.status === "confirmed",
 *     { label: "order board confirmed" }
 *   )
 * )
 * ```
 *
 * @see {@link not} for negating a polled assertion
 * @see {@link Assertion}
 *
 * @stability experimental
 * @category combinators
 * @since 4.1.6
 */
export const poll: {
  <A>(
    check: (value: A) => boolean | void,
    options?: (ExpectOptions & { readonly label?: string | undefined }) | undefined
  ): <E, R>(effect: Effect.Effect<A, E, R>) => Assertion<E, R>
  <A, E, R>(
    effect: Effect.Effect<A, E, R>,
    check: (value: A) => boolean | void,
    options?: (ExpectOptions & { readonly label?: string | undefined }) | undefined
  ): Assertion<E, R>
} = Function.dual(
  (args) => Effect.isEffect(args[0]),
  <A, E, R>(
    effect: Effect.Effect<A, E, R>,
    check: (value: A) => boolean | void,
    options?: (ExpectOptions & { readonly label?: string | undefined }) | undefined
  ): Assertion<E, R> => {
    const label = options?.label ?? "Expect.poll"
    return pollProbe(
      {
        assertion: label,
        expected: "polled check to pass",
        negatedExpected: "polled check not to pass",
        label,
        probe: Effect.flatMap(effect, (val): Effect.Effect<ProbeOutcome> =>
          Effect.try(() => check(val)).pipe(
            Effect.match({
              onFailure: (err): ProbeOutcome => ({
                _tag: "Mismatch",
                actual: Runtime.formatUnknown(err.cause),
                cause: err.cause
              }),
              onSuccess: (res): ProbeOutcome => ({
                _tag: res === false ? "Mismatch" : "Match",
                actual: Runtime.formatUnknown(val)
              })
            })
          ))
      },
      options
    )
  }
)
